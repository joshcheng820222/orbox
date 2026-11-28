/**
 * [INPUT]: depends on fastify, zod, auth, db, net SSRF guard, mail alerts engine, and telegram runtime status
 * [OUTPUT]: exports alertsRoutes (/api/alerts/*)
 * [POS]: HTTP API for priority alert feed, rule configuration, fuzzy matching preview, and channel testing
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getUser, requireUser } from '../auth.js';
import { exec } from '../db.js';
import { assertPublicUrl } from '../net.js';
import {
  ackAlertsByIds,
  fuzzyMatchSubject,
  listPriorityAlerts,
  normalizeAlertConfig,
  sendTestAlert,
  unreadAlertCount,
} from '../mail/alerts.js';
import { getBoundTelegram, telegramStatus } from '../ai/telegram.js';

const shortStrings = z.array(z.string().trim().min(1).max(200)).max(200);

const alertConfigSchema = z.object({
  enabled: z.boolean(),
  channels: z.object({
    web: z.boolean(),
    webSound: z.boolean(),
    telegram: z.boolean(),
    mcp: z.boolean(),
    mcpWakeUrl: z
      .string()
      .trim()
      .max(500)
      .refine((v) => v === '' || /^https?:\/\//i.test(v), '唤醒 URL 必须以 http:// 或 https:// 开头'),
  }),
  rules: z.object({
    attachment: z.object({ enabled: z.boolean(), mode: z.enum(['docs', 'all']) }),
    svip: z.object({ enabled: z.boolean(), list: shortStrings }),
    billing: z.object({ enabled: z.boolean(), customWords: shortStrings }),
    subjectFuzzy: z.object({ enabled: z.boolean(), patterns: shortStrings }),
    otp: z.object({ enabled: z.boolean() }),
    replyToMe: z.object({ enabled: z.boolean() }),
    security: z.object({ enabled: z.boolean() }),
    travel: z.object({ enabled: z.boolean() }),
    accountError: z.object({ enabled: z.boolean() }),
  }),
  muteList: shortStrings,
});

export async function alertsRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser);

  app.get('/api/alerts/summary', async (req) => ({
    unread: await unreadAlertCount(req.user.id),
  }));

  app.get('/api/alerts', async (req) => {
    const q = z
      .object({
        status: z.enum(['unread', 'all']).default('all'),
        limit: z.coerce.number().int().min(1).max(100).default(50),
      })
      .parse(req.query);
    const [unread, items, bound] = await Promise.all([
      unreadAlertCount(req.user.id),
      listPriorityAlerts(req.user.id, { status: q.status, limit: q.limit }),
      getBoundTelegram(req.user.id),
    ]);
    const tg = telegramStatus();
    return {
      unread,
      items,
      config: normalizeAlertConfig(req.user.settings),
      telegram: {
        enabled: tg.enabled,
        running: tg.running,
        botUsername: tg.botUsername,
        bound: !!bound,
      },
    };
  });

  app.put('/api/alerts/config', async (req) => {
    const body = alertConfigSchema.parse(req.body);
    if (body.channels.mcpWakeUrl) {
      await assertPublicUrl(req.user, body.channels.mcpWakeUrl, 'MCP 唤醒地址');
    }
    const clean = normalizeAlertConfig({ alertConfig: body });
    const nextSettings = {
      ...req.user.settings,
      vipSenders: clean.rules.svip.list,
      mutedSenders: clean.muteList,
      alertConfig: clean,
    };
    await exec('UPDATE users SET settings = ? WHERE id = ?', [JSON.stringify(nextSettings), req.user.id]);
    await getUser(req.user.id);
    return { ok: true, config: clean };
  });

  app.post('/api/alerts/ack', async (req) => {
    const body = z
      .object({
        ids: z.array(z.number().int()).max(200).optional(),
        all: z.boolean().optional(),
      })
      .parse(req.body ?? {});
    const count = await ackAlertsByIds(req.user.id, body.ids, body.all);
    return { ok: true, count, unread: await unreadAlertCount(req.user.id) };
  });

  app.post('/api/alerts/fuzzy-check', async (req) => {
    const body = z
      .object({
        subject: z.string().max(500),
        patterns: z.array(z.string().max(200)).max(200).optional(),
      })
      .parse(req.body ?? {});
    const patterns = body.patterns ?? normalizeAlertConfig(req.user.settings).rules.subjectFuzzy.patterns;
    const matched = patterns.filter((p) => fuzzyMatchSubject(body.subject, p));
    return { matched, hit: matched.length > 0 };
  });

  app.post('/api/alerts/test', async (req) => {
    const raw = (req.body || {}) as { config?: unknown };
    const cfg = raw.config ? normalizeAlertConfig({ alertConfig: alertConfigSchema.parse(raw.config) }) : undefined;
    if (cfg?.channels.mcpWakeUrl) {
      await assertPublicUrl(req.user, cfg.channels.mcpWakeUrl, 'MCP 唤醒地址');
    }
    return sendTestAlert(req.user, cfg);
  });
}
