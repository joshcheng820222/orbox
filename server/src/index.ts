/**
 * [INPUT]: depends on config, db, events, auth, mail manager/alerts/send, telegram, routes/*
 * [OUTPUT]: application entrypoint booting HTTP/MCP/IMAP/Telegram workers and alert hooks
 * [POS]: server bootstrap in server/src
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import './log.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { ZodError } from 'zod';
import { authRoutes, getUser } from './auth.js';
import { config, isConfigured } from './config.js';
import { closePool, dbHint, getPool, one, exec, query } from './db.js';
import { emit } from './events.js';
import { runSetup } from './setup.js';
import { forgetAccountError, handleAccountErrorAlert, handleNewMailAlert, recordAccountOk, setAlertNotifiers } from './mail/alerts.js';
import { isTestFlightUpdateMail } from './mail/filters.js';
import { setAccountErrorHandler, setAccountOkHandler, setAccountRemovedHandler, setNewMailHandler, startAllAccounts, stopAllAccounts } from './mail/manager.js';
import { flushOutbox } from './mail/send.js';
import { migrate } from './migrate.js';
import { loadSite } from './site.js';
import { accountRoutes } from './routes/accounts.js';
import { alertsRoutes } from './routes/alerts.js';
import { cleanupTestFlightUpdates, mailRoutes, moveMessages, setFlag } from './routes/mail.js';
import { securityRoutes } from './routes/security.js';
import { aiRoutes } from './routes/ai.js';
import { mcpRoutes, pushMcpAlertNotification } from './routes/mcp.js';
import { adminRoutes, siteRoutes } from './routes/admin.js';
import { pushTelegramAlert, startTelegram, stopTelegram } from './ai/telegram.js';

process.on('unhandledRejection', (reason) => console.error('[orbox] 未处理的异步错误：', (reason as Error)?.stack || reason));

const webDist = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web', 'dist');

if (!isConfigured()) await runSetup(webDist);

for (;;) {
  try {
    await getPool().query('SELECT 1');
    break;
  } catch (e: any) {
    const { host, port } = config.db;
    const hint = dbHint(e);
    console.error(`[db] 无法连接 ${host}:${port}（${e.code || e.message}）${hint ? '。' + hint : ''}，5s 后重试`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}
await migrate();
await loadSite();
if (!(await one<{ n: number }>('SELECT COUNT(*) AS n FROM users'))!.n) await runSetup(webDist);

const app = Fastify({ logger: { level: 'warn' }, bodyLimit: 10 * 1024 * 1024, trustProxy: true, forceCloseConnections: true });

app.setErrorHandler((err: any, _req, reply) => {
  if (err instanceof ZodError) {
    return reply.code(400).send({ error: err.issues[0]?.message || '参数不正确' });
  }
  if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
  console.error('[http]', err?.stack || err);
  return reply.code(500).send({ error: err.message || '服务器内部错误' });
});

app.addHook('onSend', async (_req, reply) => {
  if (!reply.hasHeader('X-Content-Type-Options')) reply.header('X-Content-Type-Options', 'nosniff');
  if (!reply.hasHeader('X-Frame-Options')) reply.header('X-Frame-Options', 'SAMEORIGIN');
  if (!reply.hasHeader('Referrer-Policy')) reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
});

app.addHook('onRequest', async (req, reply) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || !req.url.startsWith('/api/')) return;
  const origin = req.headers.origin;
  if (!origin) return;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = req.headers['x-forwarded-proto'] || req.protocol;
  if (origin === config.publicUrl || origin === `${proto}://${host}`) return;
  return reply.code(403).send({ error: '跨站请求被拒绝' });
});

await app.register(cookie);
await app.register(multipart, { limits: { fileSize: 25 * 1024 * 1024, files: 20 } });
await app.register(authRoutes);
await app.register(securityRoutes);
await app.register(accountRoutes);
await app.register(mailRoutes);
await app.register(alertsRoutes);
await app.register(aiRoutes);
await app.register(mcpRoutes);
await app.register(adminRoutes);
await app.register(siteRoutes);

if (existsSync(webDist)) {
  await app.register(fastifyStatic, { root: webDist });
  app.setNotFoundHandler((req, reply) =>
    req.url.startsWith('/api/') || req.url.startsWith('/mcp') ? reply.code(404).send({ error: 'Not found' }) : reply.sendFile('index.html'),
  );
}

// 轻量后台调度：定时发信、稍后处理邮件唤醒、TestFlight 更新清理、会话与验证码清理
function startMailMaintenance(): () => void {
  let running = false;
  let lastCleanup = 0;
  let lastTestFlightSweep = 0;
  void exec(`UPDATE outbox SET status = 'failed', error = '服务重启时正在发送，请确认是否已发出' WHERE status = 'sending'`).catch(() => {});
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await flushOutbox().catch((e) => console.error('[outbox]', e?.message || e));
      const snoozed = await query<{ id: number; user_id: number }>('SELECT id, user_id FROM messages WHERE snoozed_until <= UTC_TIMESTAMP() LIMIT 20');
      for (const m of snoozed) {
        const claimed = await exec('UPDATE messages SET snoozed_until = NULL WHERE id = ? AND snoozed_until IS NOT NULL', [m.id]);
        if (claimed.affectedRows) await setFlag(m.user_id, [m.id], 'seen', false).catch((e) => console.error('[snooze]', e?.message || e));
      }
      if (Date.now() - lastTestFlightSweep >= 5 * 60_000) {
        lastTestFlightSweep = Date.now();
        const users = await query<{ id: number; settings: unknown }>('SELECT id, settings FROM users WHERE disabled = 0');
        for (const u of users) {
          let parsed: Record<string, any> | null = null;
          if (typeof u.settings === 'string') {
            try {
              parsed = JSON.parse(u.settings) as Record<string, any>;
            } catch {
              parsed = null;
            }
          } else if (u.settings && typeof u.settings === 'object') {
            parsed = u.settings as Record<string, any>;
          }
          if (parsed?.autoDeleteTestFlightUpdates === true) {
            await cleanupTestFlightUpdates(Number(u.id), { limit: 100 }).catch((e) =>
              console.error('[auto-delete-testflight]', e?.message || e),
            );
          }
        }
      }
      if (Date.now() - lastCleanup >= 3600_000) {
        lastCleanup = Date.now();
        await exec('DELETE FROM sessions WHERE expires_at < UTC_TIMESTAMP()');
        await exec('DELETE FROM auth_codes WHERE created_at < UTC_TIMESTAMP() - INTERVAL 2 HOUR');
        await exec('DELETE FROM bot_link_codes WHERE expires_at < UTC_TIMESTAMP()');
        await exec(`DELETE FROM priority_alerts WHERE status = 'acked' AND created_at < UTC_TIMESTAMP() - INTERVAL 90 DAY`);
      }
    } catch (e: any) {
      console.error('[maintenance]', e?.message || e);
    } finally {
      running = false;
    }
  }, 30_000);
  return () => clearInterval(timer);
}

setAlertNotifiers({ telegram: pushTelegramAlert, mcp: pushMcpAlertNotification });

setNewMailHandler(async (account, messageId) => {
  const m = await one<{ id: number; from_name: string; from_addr: string; subject: string; code: string | null }>(
    'SELECT id, from_name, from_addr, subject, code FROM messages WHERE id = ? AND user_id = ?',
    [messageId, account.user_id],
  );
  if (!m) return;
  const user = await getUser(account.user_id);
  if (user?.settings.autoDeleteTestFlightUpdates && isTestFlightUpdateMail(m)) {
    await moveMessages(account.user_id, [m.id], 'trash').catch((e) =>
      console.error('[auto-delete-testflight]', e?.message || e),
    );
    return;
  }
  const alertRes = user
    ? await handleNewMailAlert(account, messageId, user).catch((e) => {
        console.error('[priority-alert]', e?.message || e);
        return { matched: false, webNotified: false };
      })
    : { matched: false, webNotified: false };
  if (!alertRes.webNotified) {
    emit(account.user_id, { type: 'new-mail', id: m.id, from: m.from_name || m.from_addr, subject: m.subject, code: m.code });
  }
});

setAccountErrorHandler(async (account, error) => {
  const user = await getUser(account.user_id);
  if (user) await handleAccountErrorAlert(account, error, user);
});
setAccountOkHandler((accountId) => recordAccountOk(accountId));
setAccountRemovedHandler((accountId) => forgetAccountError(accountId));

await startAllAccounts();
void startTelegram();
const stopMaintenance = startMailMaintenance();

await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`[orbox] listening on :${config.port}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    stopMaintenance();
    await stopTelegram();
    stopAllAccounts();
    await app.close();
    await closePool();
    process.exit(0);
  });
}
