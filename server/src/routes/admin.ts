import { randomInt } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import { APP_VERSION, config, normalizeUrl, saveConfig } from '../config.js';
import { hashPassword } from '../crypto.js';
import { exec, one, query } from '../db.js';
import { logFile, recentLogs } from '../log.js';
import { disconnect } from '../events.js';
import { startAccount, stopAccount } from '../mail/manager.js';
import { oauthRedirectUri } from '../mail/oauth.js';
import { mailerReady, sendSystemMail } from '../mailer.js';
import { maskedIntegrations, permsSchema, publicSite, saveIntegration, saveSite, siteConfig, siteSchema } from '../site.js';
import type { Integrations } from '../site.js';
import { restartTelegram, telegramStatus } from '../ai/telegram.js';

const started = Date.now();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const randomCode = (n: number) => Array.from({ length: n }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');

const integrationFields: Partial<Record<keyof Integrations, z.ZodTypeAny>> = {
  telegram: z.object({ token: z.string().max(200), proxy: z.string().max(300) }).partial(),
  microsoft: z.object({ clientId: z.string().max(100), clientSecret: z.string().max(200) }).partial(),
  google: z.object({ clientId: z.string().max(200), clientSecret: z.string().max(200) }).partial(),
  mail: z
    .object({
      mode: z.enum(['off', 'account', 'smtp']),
      accountId: z.string().regex(/^\d*$/),
      host: z.string().trim().max(190),
      port: z.string().regex(/^\d{0,5}$/),
      secure: z.enum(['ssl', 'starttls', 'none']),
      user: z.string().trim().max(190),
      pass: z.string().max(500),
      from: z.string().trim().max(190).refine((v) => v === '' || /^[^\s@]+@[^\s@]+$/.test(v), '发件地址格式不正确'),
      fromName: z.string().trim().max(60),
    })
    .partial(),
};

export async function adminRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireAdmin);

  app.get('/api/admin/overview', async () => {
    const count = async (sql: string) => Number((await one<{ n: number }>(sql))!.n);
    return {
      version: APP_VERSION,
      node: process.version,
      uptime: Math.round((Date.now() - started) / 1000),
      users: await count('SELECT COUNT(*) AS n FROM users'),
      accounts: await count('SELECT COUNT(*) AS n FROM accounts'),
      messages: await count('SELECT COUNT(*) AS n FROM messages'),
      tasks: 0,
      dbSize: Number(
        (await one<{ n: number }>(
          'SELECT COALESCE(SUM(data_length + index_length), 0) AS n FROM information_schema.tables WHERE table_schema = DATABASE()',
        ))!.n,
      ),
      bots: [{ platform: 'telegram', label: 'Telegram', ...telegramStatus(), name: telegramStatus().botUsername }],
      publicUrl: config.publicUrl,
      publicUrlEditable: !config.fromEnv.publicUrl,
    };
  });

  app.put('/api/admin/public-url', async (req, reply) => {
    if (config.fromEnv.publicUrl) return reply.code(400).send({ error: '对外地址来自 .env 的 PUBLIC_URL，请修改 .env 后重启' });
    const { url } = z.object({ url: z.string().trim().min(1).max(200) }).parse(req.body);
    let next: string;
    try {
      next = normalizeUrl(url);
    } catch {
      return reply.code(400).send({ error: '地址格式不对，应该像 https://box.example.com' });
    }
    try {
      saveConfig({ publicUrl: next });
    } catch (e: any) {
      return reply.code(500).send({ error: `无法写入数据目录：${e.message}` });
    }
    return { publicUrl: config.publicUrl };
  });

  app.get('/api/admin/site', async () => siteConfig());

  app.put('/api/admin/site', async (req, reply) => {
    try {
      const patch = siteSchema.partial().parse(req.body);
      if (patch.emailVerification === 'required' && !mailerReady()) return reply.code(400).send({ error: '请先在 集成 → 系统邮件 里配置发信，才能要求验证邮箱' });
      return await saveSite(patch);
    } catch (e: any) {
      return reply.code(400).send({ error: e.issues?.[0]?.message || e.message });
    }
  });

  app.get<{ Querystring: { level?: string; q?: string; limit?: string } }>('/api/admin/logs', async (req) => ({
    lines: recentLogs({ level: req.query.level, q: req.query.q, limit: Math.min(Number(req.query.limit) || 500, 3000) }),
    file: logFile(),
  }));

  app.get('/api/admin/integrations', async () => ({
    values: maskedIntegrations(),
    status: [],
    discordInvite: null,
    microsoftRedirect: oauthRedirectUri('microsoft'),
    googleRedirect: oauthRedirectUri('google'),
    mailReady: mailerReady(),
    slackManifest: {},
  }));

  app.put<{ Params: { platform: string } }>('/api/admin/integrations/:platform', async (req, reply) => {
    const platform = req.params.platform as keyof Integrations;
    const schema = integrationFields[platform];
    if (!schema) return reply.code(404).send({ error: '未知平台' });
    const patch = schema.parse(req.body) as Record<string, string>;
    if (platform === 'mail' && patch.mode === 'account') {
      if (!(await one('SELECT id FROM accounts WHERE id = ? AND user_id = ?', [Number(patch.accountId), req.user.id]))) return reply.code(400).send({ error: '请选择一个你自己的邮箱' });
    }
    await saveIntegration(platform, patch as never);
    if (platform === 'telegram') void restartTelegram();
    if (platform === 'mail' && !mailerReady() && siteConfig().emailVerification === 'required') await saveSite({ emailVerification: 'off' });
    return { ok: true, status: [{ platform: 'telegram', label: 'Telegram', ...telegramStatus(), name: telegramStatus().botUsername }], discordInvite: null, mailReady: mailerReady() };
  });

  app.post('/api/admin/mail/test', async (req) => {
    await sendSystemMail(
      req.user.email,
      `【${siteConfig().name}】测试邮件`,
      `看到这封邮件说明系统发信已经配置好了。\n\n之后用户可以通过邮件验证邮箱、找回密码、接收登录验证码。\n\n—— ${siteConfig().name}`,
    );
    return { ok: true, to: req.user.email };
  });

  app.get('/api/admin/users', async () => {
    const rows = await query<any>(
      `SELECT u.id, u.email, u.name, u.is_admin, u.disabled, u.perms, u.created_at, u.last_login_at,
              u.email_verified_at IS NOT NULL AS verified, u.verify_pending, (u.totp_enabled OR u.email_otp) AS two_factor,
              GREATEST(COALESCE(u.last_seen_at, u.last_login_at), COALESCE(u.last_login_at, u.last_seen_at)) AS last_seen_at,
              (SELECT COUNT(*) FROM accounts a WHERE a.user_id = u.id) AS accounts,
              (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > UTC_TIMESTAMP()) AS sessions,
              0 AS bots,
              (SELECT COUNT(*) FROM api_tokens t WHERE t.user_id = u.id) AS tokens
       FROM users u ORDER BY u.id`,
    );
    return rows.map((r) => ({ ...r, custom: !!r.perms, perms: { ...siteConfig().defaultPerms, ...(r.perms || {}) } }));
  });

  app.patch<{ Params: { id: string } }>('/api/admin/users/:id', async (req, reply) => {
    const id = Number(req.params.id);
    const body = z
      .object({
        isAdmin: z.boolean(),
        disabled: z.boolean(),
        name: z.string().trim().min(1).max(100),
        email: z.string().trim().toLowerCase().email('邮箱格式不正确'),
        perms: permsSchema.nullable(),
        verified: z.boolean(),
        reset2fa: z.literal(true),
      })
      .partial()
      .parse(req.body);
    if (id === req.user.id && (body.isAdmin === false || body.disabled)) return reply.code(400).send({ error: '不能取消自己的管理员身份或停用自己' });
    if (!(await one('SELECT id FROM users WHERE id = ?', [id]))) return reply.code(404).send({ error: '用户不存在' });
    if (body.email && (await one('SELECT id FROM users WHERE email = ? AND id <> ?', [body.email, id]))) return reply.code(400).send({ error: '这个邮箱已被其他用户使用' });
    if (body.isAdmin !== undefined) await exec('UPDATE users SET is_admin = ? WHERE id = ?', [+body.isAdmin, id]);
    if (body.disabled !== undefined) {
      await exec('UPDATE users SET disabled = ? WHERE id = ?', [+body.disabled, id]);
      const accounts = await query<{ id: number }>('SELECT id FROM accounts WHERE user_id = ?', [id]);
      if (body.disabled) {
        await exec('DELETE FROM sessions WHERE user_id = ?', [id]);
        disconnect(id);
        for (const a of accounts) stopAccount(a.id);
      } else {
        for (const a of accounts) await startAccount(a.id);
      }
    }
    if (body.name) await exec('UPDATE users SET name = ? WHERE id = ?', [body.name, id]);
    if (body.email) await exec('UPDATE users SET email_verified_at = IF(email = ?, email_verified_at, NULL), email = ? WHERE id = ?', [body.email, body.email, id]);
    if (body.perms !== undefined) await exec('UPDATE users SET perms = ? WHERE id = ?', [body.perms ? JSON.stringify(body.perms) : null, id]);
    if (body.verified !== undefined)
      await exec('UPDATE users SET email_verified_at = IF(?, COALESCE(email_verified_at, UTC_TIMESTAMP()), NULL), verify_pending = 0 WHERE id = ?', [+body.verified, id]);
    if (body.reset2fa) {
      await exec('UPDATE users SET totp_enabled = 0, totp_secret_enc = NULL, email_otp = 0, recovery_codes = NULL WHERE id = ?', [id]);
      console.log(`[admin] ${req.user.email} 关闭了用户 ${id} 的两步验证`);
    }
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/admin/users/:id/logout', async (req, reply) => {
    if (Number(req.params.id) === req.user.id) return reply.code(400).send({ error: '要退出自己的其他设备，请在 设置 → 安全 里点"退出其他设备"' });
    const res = await exec('DELETE FROM sessions WHERE user_id = ?', [req.params.id]);
    disconnect(Number(req.params.id));
    return { ok: true, count: res.affectedRows };
  });

  app.post<{ Params: { id: string } }>('/api/admin/users/:id/reset-password', async (req) => {
    const password = `${randomCode(4)}-${randomCode(4)}-${randomCode(4)}`;
    await exec('UPDATE users SET password_hash = ? WHERE id = ?', [await hashPassword(password), req.params.id]);
    await exec('DELETE FROM sessions WHERE user_id = ?', [req.params.id]);
    disconnect(Number(req.params.id));
    return { password };
  });

  app.delete<{ Params: { id: string } }>('/api/admin/users/:id', async (req, reply) => {
    const id = Number(req.params.id);
    if (id === req.user.id) return reply.code(400).send({ error: '不能删除自己' });
    for (const a of await query<{ id: number }>('SELECT id FROM accounts WHERE user_id = ?', [id])) stopAccount(a.id);
    await exec('DELETE FROM users WHERE id = ?', [id]);
    disconnect(id);
    return { ok: true };
  });

  app.get('/api/admin/invites', () =>
    query(
      `SELECT i.code, i.note, i.used_at, i.expires_at, i.created_at, u.email AS used_by_email
       FROM invites i LEFT JOIN users u ON u.id = i.used_by ORDER BY i.created_at DESC LIMIT 200`,
    ),
  );

  app.post('/api/admin/invites', async (req) => {
    const body = z.object({ note: z.string().trim().max(100).default(''), days: z.number().int().min(0).max(365).default(7), count: z.number().int().min(1).max(20).default(1) }).parse(req.body ?? {});
    const codes: string[] = [];
    for (let i = 0; i < body.count; i++) {
      const code = randomCode(10);
      await exec(`INSERT INTO invites (code, note, created_by, expires_at) VALUES (?, ?, ?, ${body.days ? 'UTC_TIMESTAMP() + INTERVAL ? DAY' : 'NULL'})`, [
        code,
        body.note,
        req.user.id,
        ...(body.days ? [body.days] : []),
      ]);
      codes.push(code);
    }
    return { codes };
  });

  app.delete<{ Params: { code: string } }>('/api/admin/invites/:code', async (req) => {
    await exec('DELETE FROM invites WHERE code = ?', [req.params.code]);
    return { ok: true };
  });
}

export async function siteRoutes(app: FastifyInstance) {
  app.get('/api/site', async () => publicSite());

  app.get('/api/site/logo', async (_req, reply) => {
    const logo = siteConfig().logo;
    const m = logo.match(/^data:(image\/[a-z+]+);base64,(.*)$/);
    if (!m) return reply.redirect('/logo.svg');
    return reply.header('Content-Type', m[1]).header('Cache-Control', 'public, max-age=300').header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'").send(Buffer.from(m[2], 'base64'));
  });

  app.get('/api/site/manifest.webmanifest', async (_req, reply) => {
    const s = siteConfig();
    const icons = s.logo
      ? [{ src: '/api/site/logo', sizes: 'any', type: s.logo.slice(5, s.logo.indexOf(';')) }]
      : [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icon-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ];
    return reply.type('application/manifest+json').send({
      name: s.name,
      short_name: s.name,
      description: s.subtitle,
      lang: 'zh-CN',
      start_url: '/mail',
      scope: '/',
      display: 'standalone',
      background_color: '#fafbf8',
      theme_color: '#fafbf8',
      icons,
      shortcuts: [
        { name: '写邮件', url: '/mail?compose=1' },
      ],
    });
  });
}
