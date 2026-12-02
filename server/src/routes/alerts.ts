/**
 * [INPUT]: depends on fastify, zod, auth, net SSRF guard, mail alerts/webhooks engine, and telegram runtime status
 * [OUTPUT]: exports alertsRoutes (/api/alerts/* including /api/alerts/webhooks/test)
 * [POS]: HTTP API for priority alert feed, rule/webhook configuration, fuzzy matching preview, and channel testing
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getUser, requireUser } from '../auth.js';
import { assertPublicUrl } from '../net.js';
import {
  MAX_WEBHOOKS,
  WEBHOOK_FILTERABLE_REASONS,
  ackAlertsByIds,
  fuzzyMatchSubject,
  getAlertSummary,
  listPriorityAlerts,
  mergeWebhookTargets,
  normalizeAlertConfig,
  sanitizeAlertConfig,
  saveUserAlertConfig,
  sendTestAlert,
  testSingleWebhook,
  validateWebhookHeaderName,
} from '../mail/alerts.js';
import type { AlertConfig } from '../mail/alerts.js';
import { getBoundTelegram, telegramStatus } from '../ai/telegram.js';

const shortStrings = z.array(z.string().trim().min(1).max(200)).max(200);

const webhookReasonSchema = z.enum(WEBHOOK_FILTERABLE_REASONS);

const webhookInputSchema = z.object({
  id: z.string().trim().min(1, 'Webhook ID 不能为空').max(64, 'Webhook ID 最多 64 字符'),
  name: z.string().trim().max(80, 'Webhook 名称最多 80 字'),
  url: z
    .string()
    .trim()
    .max(500, 'Webhook URL 最多 500 字符')
    .refine((v) => v === '' || /^https?:\/\//i.test(v), 'Webhook URL 必须以 http:// 或 https:// 开头'),
  enabled: z.boolean(),
  authType: z.enum(['none', 'bearer', 'header', 'hmac']),
  headerName: z.string().trim().max(64).optional(),
  secret: z
    .string()
    .max(500)
    .refine((v) => !/[\r\n]/.test(v), 'Webhook 密钥不能包含换行符')
    .optional(),
  clearSecret: z.boolean().optional(),
  reasons: z.array(webhookReasonSchema).max(9).default([]),
});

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
    webhook: z.boolean().default(true),
  }),
  webhooks: z.array(webhookInputSchema).max(MAX_WEBHOOKS, `最多支持 ${MAX_WEBHOOKS} 条 Webhook 通道`).default([]),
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

  app.get('/api/alerts/summary', async (req) => getAlertSummary(req.user.id));

  app.get('/api/alerts', async (req) => {
    const q = z
      .object({
        status: z.enum(['unread', 'all']).default('all'),
        limit: z.coerce.number().int().min(1).max(100).default(50),
      })
      .parse(req.query);
    const [summary, items, bound] = await Promise.all([
      getAlertSummary(req.user.id),
      listPriorityAlerts(req.user.id, { status: q.status, limit: q.limit }),
      getBoundTelegram(req.user.id),
    ]);
    const tg = telegramStatus();
    return {
      unread: summary.unread,
      items,
      config: sanitizeAlertConfig(normalizeAlertConfig(req.user.settings)),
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
    const seenIds = new Set<string>();
    for (const w of body.webhooks) {
      if (seenIds.has(w.id)) {
        throw Object.assign(new Error(`Webhook ID 重复：${w.id}`), { statusCode: 400 });
      }
      seenIds.add(w.id);
      if (w.authType === 'header') {
        validateWebhookHeaderName(w.headerName);
      }
      if (w.url) {
        await assertPublicUrl(req.user, w.url, `Webhook「${w.name || w.id}」`);
      }
    }
    const saved = await saveUserAlertConfig(req.user.id, body);
    await getUser(req.user.id);
    return { ok: true, config: sanitizeAlertConfig(saved) };
  });

  app.post('/api/alerts/webhooks/test', async (req) => {
    const body = z
      .object({
        webhookId: z.string().trim().min(1).max(64).optional(),
        webhook: webhookInputSchema.optional(),
      })
      .refine((v) => !!(v.webhookId || v.webhook), '请提供 webhookId 或 webhook 配置')
      .parse(req.body ?? {});
    return testSingleWebhook(req.user, body);
  });

  app.post('/api/alerts/ack', async (req) => {
    const body = z
      .object({
        ids: z.array(z.number().int()).max(200).optional(),
        all: z.boolean().optional(),
      })
      .parse(req.body ?? {});
    const count = await ackAlertsByIds(req.user.id, body.ids, body.all);
    return { ok: true, count, ...(await getAlertSummary(req.user.id)) };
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
    let cfg: AlertConfig | undefined;
    if (raw.config) {
      const parsed = alertConfigSchema.parse(raw.config);
      if (parsed.channels.mcpWakeUrl) {
        await assertPublicUrl(req.user, parsed.channels.mcpWakeUrl, 'MCP 唤醒地址');
      }
      const existing = normalizeAlertConfig(req.user.settings);
      const mergedWebhooks = mergeWebhookTargets(parsed.webhooks, existing.webhooks);
      cfg = normalizeAlertConfig({ alertConfig: { ...parsed, webhooks: mergedWebhooks } });
    }
    return sendTestAlert(req.user, cfg);
  });
}
