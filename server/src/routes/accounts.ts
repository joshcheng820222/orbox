/**
 * [INPUT]: depends on fastify, zod, auth, net SSRF guard, config, crypto, db, events bus, mail manager/oauth/sieve
 * [OUTPUT]: exports accountRoutes (/api/accounts, /api/accounts/reorder, /api/oauth/*, /api/accounts/:id/sieve)
 * [POS]: mailbox account CRUD, ordering, OAuth onboarding, and ManageSieve rules API in server/src/routes
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import type { User } from '../auth.js';
import { assertPublicHost } from '../net.js';
import { config } from '../config.js';
import { decrypt, encrypt, randomToken } from '../crypto.js';
import { exec, one, query } from '../db.js';
import { emit } from '../events.js';
import { connParams, startAccount, stopAccount, testConnection, worker } from '../mail/manager.js';
import { SCRIPT_NAME, SieveClient, buildScript, parseScript, ruleSchema } from '../mail/sieve.js';
import type { AccountRow } from '../mail/manager.js';
import {
  encodeRefreshToken,
  exchangeOAuthCode,
  forgetAccessToken,
  isOAuthProvider,
  oauthAuthUrl,
  oauthEnabled,
  oauthLabel,
  oauthMode,
} from '../mail/oauth.js';
import type { OAuthGrant, OAuthProvider } from '../mail/oauth.js';

const host = z.string().trim().min(1).max(190);
const port = z.number().int().min(1).max(65535);

const accountBody = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().email(),
  from_name: z.string().trim().max(100).default(''),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#498a97'),
  imap_host: host,
  imap_port: port.default(993),
  imap_secure: z.boolean().default(true),
  smtp_host: host,
  smtp_port: port.default(465),
  smtp_secure: z.boolean().default(true),
  username: z.string().trim().min(1).max(190),
  password: z.string().min(1).max(500),
  signature: z.string().max(5000).default(''),
  notify: z.boolean().default(true),
  save_sent: z.boolean().default(true),
  /** 允许 AI（MCP 外部连接）读取这个邮箱，默认开启 */
  ai_enabled: z.boolean().default(true),
});

const COLUMNS = [
  'name', 'email', 'from_name', 'color', 'imap_host', 'imap_port', 'imap_secure',
  'smtp_host', 'smtp_port', 'smtp_secure', 'username', 'signature', 'notify', 'save_sent', 'ai_enabled',
] as const;
const OAUTH_COOKIE = 'orbox_oauth_state';
const CONN_FIELDS = ['imap_host', 'imap_port', 'imap_secure', 'smtp_host', 'smtp_port', 'smtp_secure', 'username'] as const;

async function nextAccountSort(userId: number): Promise<number> {
  const row = await one<{ next_sort: number }>('SELECT COALESCE(MAX(sort), -1) + 1 AS next_sort FROM accounts WHERE user_id = ?', [userId]);
  return Number(row?.next_sort ?? 0);
}

async function checkHosts(user: User, b: { imap_host: string; smtp_host: string }) {
  await assertPublicHost(user, b.imap_host, 'IMAP 服务器');
  await assertPublicHost(user, b.smtp_host, 'SMTP 服务器');
}

async function saveOAuthAccount(userId: number, maxAccounts: number, provider: OAuthProvider, grant: OAuthGrant) {
  const conn = {
    imap_host: grant.imapHost, imap_port: 993, imap_secure: 1,
    smtp_host: grant.smtpHost, smtp_port: grant.smtpPort, smtp_secure: +grant.smtpSecure,
    username: grant.email,
  };
  await testConnection({ ...conn, accessToken: grant.accessToken });
  const refresh = encodeRefreshToken(grant.refreshToken, grant.mode);
  const existing = await one<{ id: number }>(
    `SELECT id FROM accounts WHERE user_id = ? AND email = ? AND auth_type = 'oauth'`,
    [userId, grant.email],
  );
  let id = existing?.id;
  if (!id && maxAccounts && (await one<{ n: number }>('SELECT COUNT(*) AS n FROM accounts WHERE user_id = ?', [userId]))!.n >= maxAccounts) {
    throw new Error(`最多只能添加 ${maxAccounts} 个邮箱，需要更多请联系管理员`);
  }
  if (id) {
    forgetAccessToken(id);
    await exec('UPDATE accounts SET oauth_refresh_enc = ?, oauth_provider = ?, smtp_host = ?, smtp_port = ?, smtp_secure = ?, last_error = NULL WHERE id = ?', [
      refresh, provider, grant.smtpHost, conn.smtp_port, conn.smtp_secure, id,
    ]);
  } else {
    const sort = await nextAccountSort(userId);
    const res = await exec(
      `INSERT INTO accounts (user_id, name, email, from_name, color, imap_host, imap_port, imap_secure,
         smtp_host, smtp_port, smtp_secure, username, auth_type, oauth_provider, password_enc, oauth_refresh_enc, save_sent, ai_enabled, sort)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'oauth', ?, '', ?, 0, 1, ?)`,
      [userId, provider === 'google' ? 'Gmail' : 'Outlook', grant.email, grant.name, provider === 'google' ? '#e55c60' : '#3985ee',
       conn.imap_host, conn.imap_port, conn.imap_secure, conn.smtp_host, conn.smtp_port, conn.smtp_secure, conn.username, provider, refresh, sort],
    );
    id = res.insertId;
  }
  await startAccount(id);
  emit(userId, { type: 'accounts' });
}

export async function accountRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser);

  app.get('/api/accounts', async (req) => {
    const accounts = await query(
      `SELECT id, ${COLUMNS.join(', ')}, auth_type, oauth_provider, sync_state, last_error, last_sync_at
       FROM accounts WHERE user_id = ? ORDER BY sort, id`,
      [req.user.id],
    );
    const folders = await query(
      `SELECT f.id, f.account_id, f.path, f.name, f.role, f.total, f.unread
       FROM folders f JOIN accounts a ON a.id = f.account_id WHERE a.user_id = ? ORDER BY f.path`,
      [req.user.id],
    );
    return accounts.map((a) => ({ ...a, folders: folders.filter((f) => f.account_id === a.id) }));
  });

  app.post('/api/accounts', async (req, reply) => {
    const body = accountBody.parse(req.body);
    const max = req.user.perms.maxAccounts;
    if (max && (await one<{ n: number }>('SELECT COUNT(*) AS n FROM accounts WHERE user_id = ?', [req.user.id]))!.n >= max)
      return reply.code(403).send({ error: `最多只能添加 ${max} 个邮箱，需要更多请联系管理员` });
    await checkHosts(req.user, body);
    try {
      await testConnection(body);
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
    const sort = await nextAccountSort(req.user.id);
    const res = await exec(
      `INSERT INTO accounts (user_id, ${COLUMNS.join(', ')}, password_enc, sort) VALUES (?, ${COLUMNS.map(() => '?').join(', ')}, ?, ?)`,
      [req.user.id, ...COLUMNS.map((c) => body[c]), encrypt(body.password), sort],
    );
    await startAccount(res.insertId);
    emit(req.user.id, { type: 'accounts' });
    return { id: res.insertId };
  });

  app.put('/api/accounts/reorder', async (req) => {
    const body = z.object({ ids: z.array(z.number().int()).min(1).max(100) }).parse(req.body);
    const rows = await query<{ id: number }>('SELECT id FROM accounts WHERE user_id = ? ORDER BY sort, id', [req.user.id]);
    const existing = rows.map((r) => Number(r.id));
    const existingSet = new Set(existing);
    const ordered: number[] = [];
    for (const id of body.ids) {
      if (existingSet.has(id) && !ordered.includes(id)) ordered.push(id);
    }
    for (const id of existing) {
      if (!ordered.includes(id)) ordered.push(id);
    }
    for (let i = 0; i < ordered.length; i++) {
      await exec('UPDATE accounts SET sort = ? WHERE id = ? AND user_id = ?', [i, ordered[i], req.user.id]);
    }
    emit(req.user.id, { type: 'accounts' });
    return { ok: true, ids: ordered };
  });

  app.patch<{ Params: { id: string } }>('/api/accounts/:id', async (req, reply) => {
    const current = await one<AccountRow>('SELECT * FROM accounts WHERE id = ? AND user_id = ?', [
      req.params.id,
      req.user.id,
    ]);
    if (!current) return reply.code(404).send({ error: '邮箱不存在' });
    const parsed = accountBody.partial().parse(req.body);
    const sent = new Set(Object.keys((req.body as object) || {}));
    const body = Object.fromEntries(Object.entries(parsed).filter(([k]) => sent.has(k))) as typeof parsed;
    if (current.auth_type === 'oauth') {
      const editable = ['name', 'from_name', 'color', 'signature', 'notify', 'save_sent', 'ai_enabled'] as const;
      const next = { ...current, ...Object.fromEntries(editable.filter((k) => k in body).map((k) => [k, body[k]])) };
      await exec(`UPDATE accounts SET ${editable.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [
        ...editable.map((c) => next[c]),
        current.id,
      ]);
      await startAccount(current.id);
      emit(req.user.id, { type: 'accounts' });
      return { ok: true };
    }
    const password = body.password || decrypt(current.password_enc);
    const next = { ...current, ...body, password };
    const norm = (v: unknown) => (typeof v === 'boolean' ? +v : v);
    const connChanged = !!body.password || CONN_FIELDS.some((f) => f in body && norm(body[f]) !== current[f]);
    if (connChanged) {
      await checkHosts(req.user, next);
      try {
        await testConnection(next);
      } catch (e: any) {
        return reply.code(400).send({ error: e.message });
      }
    }
    await exec(`UPDATE accounts SET ${COLUMNS.map((c) => `${c} = ?`).join(', ')}, password_enc = ? WHERE id = ?`, [
      ...COLUMNS.map((c) => next[c]),
      body.password ? encrypt(body.password) : current.password_enc,
      current.id,
    ]);
    await startAccount(current.id);
    emit(req.user.id, { type: 'accounts' });
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>('/api/accounts/:id', async (req, reply) => {
    const row = await one<{ id: number }>('SELECT id FROM accounts WHERE id = ? AND user_id = ?', [
      req.params.id,
      req.user.id,
    ]);
    if (!row) return reply.code(404).send({ error: '邮箱不存在' });
    stopAccount(row.id);
    await exec('DELETE FROM accounts WHERE id = ?', [row.id]);
    emit(req.user.id, { type: 'accounts' });
    return { ok: true };
  });

  async function withSieve<T>(account: AccountRow, fn: (c: SieveClient) => Promise<T>): Promise<T> {
    if (account.auth_type === 'oauth') throw new Error('Outlook 邮箱不支持 ManageSieve，请在 Outlook 网页版里设置规则');
    const p = await connParams(account);
    const c = new SieveClient(account.imap_host, account.sieve_port);
    try {
      await c.connect(p.username, p.password!, !!account.imap_secure);
      return await fn(c);
    } finally {
      await c.close();
    }
  }

  const ownAccount = (req: { params: { id: string }; user: { id: number } }) =>
    one<AccountRow>('SELECT * FROM accounts WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);

  app.get<{ Params: { id: string } }>('/api/accounts/:id/sieve', async (req, reply) => {
    const account = await ownAccount(req);
    if (!account) return reply.code(404).send({ error: '邮箱不存在' });
    try {
      return await withSieve(account, async (c) => {
        const scripts = await c.list();
        const mine = scripts.some((s) => s.name === SCRIPT_NAME) ? await c.get(SCRIPT_NAME) : null;
        const set = parseScript(mine);
        const otherActive = scripts.find((s) => s.active && s.name !== SCRIPT_NAME)?.name ?? null;
        return {
          supported: true,
          rules: set?.rules ?? [],
          base: set?.base ?? otherActive,
          active: scripts.some((s) => s.active && s.name === SCRIPT_NAME),
          script: mine,
          extensions: (c.capabilities.get('SIEVE') || '').split(' ').filter(Boolean),
        };
      });
    } catch (e: any) {
      return { supported: false, error: e.message };
    }
  });

  app.put<{ Params: { id: string } }>('/api/accounts/:id/sieve', async (req, reply) => {
    const account = await ownAccount(req);
    if (!account) return reply.code(404).send({ error: '邮箱不存在' });
    const body = z.object({ rules: z.array(ruleSchema).max(100) }).parse(req.body);
    try {
      return await withSieve(account, async (c) => {
        const scripts = await c.list();
        const previous = parseScript(scripts.some((s) => s.name === SCRIPT_NAME) ? await c.get(SCRIPT_NAME) : null);
        const base = previous?.base ?? scripts.find((s) => s.active && s.name !== SCRIPT_NAME)?.name ?? null;
        const script = buildScript({ rules: body.rules, base });
        await c.check(script);
        await c.put(SCRIPT_NAME, script);
        await c.activate(SCRIPT_NAME);
        return { ok: true, script };
      });
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
  });

  app.get('/api/oauth/providers', async () => ({
    microsoft: oauthEnabled('microsoft'),
    google: oauthEnabled('google'),
    microsoftMode: oauthMode('microsoft'),
    googleMode: oauthMode('google'),
  }));

  app.get<{ Params: { provider: string }; Querystring: { hint?: string } }>('/api/oauth/:provider/url', async (req, reply) => {
    const provider = req.params.provider;
    if (!isOAuthProvider(provider)) return reply.code(404).send({ error: '未知的登录方式' });
    if (!oauthEnabled(provider)) return reply.code(400).send({ error: `服务器未配置 ${oauthLabel(provider)} 登录` });
    const state = randomToken(16);
    return { url: oauthAuthUrl(provider, state, req.query.hint), mode: oauthMode(provider) };
  });

  app.post<{ Params: { provider: string } }>('/api/oauth/:provider/exchange', async (req, reply) => {
    const provider = req.params.provider;
    if (!isOAuthProvider(provider)) return reply.code(404).send({ error: '未知的登录方式' });
    if (!oauthEnabled(provider)) return reply.code(400).send({ error: `服务器未配置 ${oauthLabel(provider)} 登录` });
    const { callbackUrl } = z.object({ callbackUrl: z.string().trim().min(1, '请粘贴授权后的回调地址') }).parse(req.body);
    try {
      const grant = await exchangeOAuthCode(provider, callbackUrl, 'paste');
      await saveOAuthAccount(req.user.id, req.user.perms.maxAccounts, provider, grant);
      return { ok: true, email: grant.email };
    } catch (e: any) {
      return reply.code(400).send({ error: e.message });
    }
  });

  app.get<{ Params: { provider: string }; Querystring: { hint?: string } }>('/api/oauth/:provider/start', async (req, reply) => {
    const provider = req.params.provider;
    if (!isOAuthProvider(provider)) return reply.code(404).send({ error: '未知的登录方式' });
    if (!oauthEnabled(provider)) return reply.code(400).send({ error: `服务器未配置 ${oauthLabel(provider)} 登录` });
    const state = randomToken(16);
    reply.setCookie(OAUTH_COOKIE, state, {
      path: '/api/oauth',
      httpOnly: true,
      sameSite: 'lax',
      secure: config.publicUrl.startsWith('https://'),
      maxAge: 600,
    });
    return reply.redirect(oauthAuthUrl(provider, state, req.query.hint));
  });

  app.get<{ Params: { provider: string }; Querystring: { code?: string; state?: string; error?: string; error_description?: string } }>(
    '/api/oauth/:provider/callback',
    async (req, reply) => {
      const provider = req.params.provider;
      const done = (params: Record<string, string>) =>
        reply.clearCookie(OAUTH_COOKIE, { path: '/api/oauth' }).redirect(`/settings/mailboxes?${new URLSearchParams(params)}`);
      if (!isOAuthProvider(provider)) return done({ oauth_error: '未知的登录方式' });
      const q = req.query;
      if (q.error) return done({ oauth_error: q.error_description?.split('\n')[0] || (q.error === 'access_denied' ? '你取消了授权' : q.error) });
      if (!q.code || !q.state || q.state !== req.cookies[OAUTH_COOKIE]) return done({ oauth_error: '授权已过期，请重试' });
      try {
        const grant = await exchangeOAuthCode(provider, q.code, 'redirect');
        await saveOAuthAccount(req.user.id, req.user.perms.maxAccounts, provider, grant);
        return done({ oauth: provider });
      } catch (e: any) {
        return done({ oauth_error: e.message });
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/accounts/:id/sync', async (req, reply) => {
    const row = await one<{ id: number }>('SELECT id FROM accounts WHERE id = ? AND user_id = ?', [
      req.params.id,
      req.user.id,
    ]);
    if (!row) return reply.code(404).send({ error: '邮箱不存在' });
    void worker(row.id).requestSync().catch(() => {});
    return { ok: true };
  });
}
