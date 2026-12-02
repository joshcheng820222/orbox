/**
 * [INPUT]: depends on node:crypto, auth User type, crypto encrypt/decrypt/randomToken, net assertPublicUrl, and alerts types
 * [OUTPUT]: exports Webhook types, header/secret normalization, masking/sanitization, reason filtering, HMAC/Bearer/Header signing, retry delivery, and concurrent dispatch
 * [POS]: outbound priority-alert webhook delivery engine in server/src/mail
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import { createHmac } from 'node:crypto';
import type { User } from '../auth.js';
import { decrypt, encrypt, randomToken } from '../crypto.js';
import { assertPublicUrl } from '../net.js';
import type { AlertReasonCode, PriorityAlertItem } from './alerts.js';

export type WebhookAuthType = 'none' | 'bearer' | 'header' | 'hmac';

export const DEFAULT_WEBHOOK_HEADER = 'X-Webhook-Secret';
export const MAX_WEBHOOKS = 20;

export const WEBHOOK_FILTERABLE_REASONS = [
  'attachment',
  'svip',
  'billing',
  'subjectFuzzy',
  'otp',
  'replyToMe',
  'security',
  'travel',
  'accountError',
] as const;

export type WebhookReasonCode = (typeof WEBHOOK_FILTERABLE_REASONS)[number];

const FILTERABLE_REASON_SET = new Set<string>(WEBHOOK_FILTERABLE_REASONS);

const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
  'user-agent',
  'cookie',
  'origin',
  'referer',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-webhook-event',
  'x-webhook-id',
  'idempotency-key',
  'x-orbox-timestamp',
  'x-orbox-signature',
  'x-hub-signature-256',
]);

export interface WebhookDeliveryStatus {
  ok: boolean;
  statusCode?: number;
  error?: string;
  attempts: number;
  durationMs?: number;
  at: string;
}

export interface WebhookTarget {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  authType: WebhookAuthType;
  headerName?: string;
  secretEnc?: string;
  reasons: AlertReasonCode[];
  lastStatus?: WebhookDeliveryStatus | null;
}

export interface PublicWebhookTarget {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  authType: WebhookAuthType;
  headerName?: string;
  hasSecret: boolean;
  secretHint?: string;
  reasons: AlertReasonCode[];
  lastStatus?: WebhookDeliveryStatus | null;
}

export interface WebhookTargetInput {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  authType: WebhookAuthType;
  headerName?: string;
  secret?: string;
  clearSecret?: boolean;
  reasons?: AlertReasonCode[];
}

export interface WebhookDispatchItemResult {
  id: string;
  name: string;
  ok: boolean;
  statusCode?: number;
  error?: string;
  attempts: number;
  durationMs?: number;
  at: string;
}

export interface WebhookDeliveryOptions {
  event?: 'priority_alert' | 'priority_alert.test';
  webhookIdHeader?: string;
  timeoutMs?: number;
  retryDelaysMs?: number[];
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowImpl?: () => number;
  reasonLabels?: Record<string, string>;
}

const VALID_AUTH_TYPES = new Set<WebhookAuthType>(['none', 'bearer', 'header', 'hmac']);

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function validateWebhookHeaderName(raw?: string): string {
  const name = (raw ?? '').trim();
  if (!name) return DEFAULT_WEBHOOK_HEADER;
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) {
    throw badRequest('自定义请求头名称不合法（仅支持字母、数字、连字符和下划线，长度 1-64）');
  }
  if (FORBIDDEN_HEADERS.has(name.toLowerCase())) {
    throw badRequest(`禁止使用系统保留或危险请求头：${name}`);
  }
  return name;
}

export function maskWebhookSecret(plain: string): string {
  const s = plain.trim();
  if (!s) return '';
  return s.length < 8 ? '****' : `****${s.slice(-4)}`;
}

function normalizeReasons(raw: unknown): AlertReasonCode[] {
  if (!Array.isArray(raw)) return [];
  const out: AlertReasonCode[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const code = String(item || '').trim();
    if (FILTERABLE_REASON_SET.has(code) && !seen.has(code)) {
      seen.add(code);
      out.push(code as AlertReasonCode);
    }
  }
  return out;
}

function normalizeDeliveryStatus(raw: unknown): WebhookDeliveryStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.ok !== 'boolean' || typeof obj.at !== 'string' || !obj.at) return null;
  const attempts = typeof obj.attempts === 'number' && Number.isFinite(obj.attempts) && obj.attempts >= 0
    ? Math.floor(obj.attempts)
    : 1;
  const status: WebhookDeliveryStatus = {
    ok: obj.ok,
    attempts,
    at: obj.at.slice(0, 64),
  };
  if (typeof obj.statusCode === 'number' && Number.isInteger(obj.statusCode)) {
    status.statusCode = obj.statusCode;
  }
  if (typeof obj.error === 'string' && obj.error.trim()) {
    status.error = obj.error.trim().slice(0, 300);
  }
  if (typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs) && obj.durationMs >= 0) {
    status.durationMs = Math.round(obj.durationMs);
  }
  return status;
}

export function sanitizeWebhookTarget(target: WebhookTarget): PublicWebhookTarget {
  const secretEnc = target.authType !== 'none' && typeof target.secretEnc === 'string' && target.secretEnc.trim()
    ? target.secretEnc.trim()
    : '';
  let hasSecret = false;
  let secretHint: string | undefined;
  if (secretEnc) {
    hasSecret = true;
    try {
      secretHint = maskWebhookSecret(decrypt(secretEnc)) || '****';
    } catch {
      secretHint = '****';
    }
  }
  const out: PublicWebhookTarget = {
    id: target.id,
    name: target.name,
    url: target.url,
    enabled: target.enabled,
    authType: target.authType,
    hasSecret,
    reasons: [...target.reasons],
    lastStatus: target.lastStatus ?? null,
  };
  if (target.authType === 'header') {
    out.headerName = target.headerName || DEFAULT_WEBHOOK_HEADER;
  }
  if (hasSecret && secretHint) {
    out.secretHint = secretHint;
  }
  return out;
}

export function normalizeStoredWebhooks(raw: unknown): WebhookTarget[] {
  if (!Array.isArray(raw)) return [];
  const out: WebhookTarget[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim().slice(0, 64) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const authType: WebhookAuthType = VALID_AUTH_TYPES.has(obj.authType as WebhookAuthType)
      ? (obj.authType as WebhookAuthType)
      : 'none';
    const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 80) : '';
    const url = typeof obj.url === 'string' ? obj.url.trim().slice(0, 500) : '';
    const enabled = Boolean(obj.enabled);

    let headerName: string | undefined;
    if (authType === 'header') {
      try {
        headerName = validateWebhookHeaderName(typeof obj.headerName === 'string' ? obj.headerName : undefined);
      } catch {
        headerName = DEFAULT_WEBHOOK_HEADER;
      }
    }

    const secretEnc =
      authType !== 'none' && typeof obj.secretEnc === 'string' && obj.secretEnc.trim()
        ? obj.secretEnc.trim()
        : undefined;

    out.push({
      id,
      name,
      url,
      enabled,
      authType,
      ...(headerName ? { headerName } : {}),
      ...(secretEnc ? { secretEnc } : {}),
      reasons: normalizeReasons(obj.reasons),
      lastStatus: normalizeDeliveryStatus(obj.lastStatus),
    });

    if (out.length >= MAX_WEBHOOKS) break;
  }
  return out;
}

function mergeOneWebhook(item: WebhookTargetInput, prev?: WebhookTarget): WebhookTarget {
  const id = String(item.id || '').trim();
  if (!id || id.length > 64) {
    throw badRequest('Webhook ID 长度必须在 1 到 64 之间');
  }
  const authType: WebhookAuthType = VALID_AUTH_TYPES.has(item.authType) ? item.authType : 'none';
  const name = String(item.name || '').trim().slice(0, 80);
  const url = String(item.url || '').trim().slice(0, 500);
  if (url && !/^https?:\/\//i.test(url)) {
    throw badRequest('Webhook URL 必须以 http:// 或 https:// 开头');
  }
  const headerName = authType === 'header' ? validateWebhookHeaderName(item.headerName) : undefined;

  let secretEnc: string | undefined;
  const rawSecret = typeof item.secret === 'string' ? item.secret.trim() : '';
  if (authType === 'none' || item.clearSecret) {
    secretEnc = undefined;
  } else if (rawSecret) {
    if (/[\r\n]/.test(rawSecret)) {
      throw badRequest('Webhook 密钥不能包含换行符');
    }
    secretEnc = encrypt(rawSecret);
  } else {
    secretEnc = prev?.secretEnc;
  }

  return {
    id,
    name,
    url,
    enabled: Boolean(item.enabled),
    authType,
    ...(headerName ? { headerName } : {}),
    ...(secretEnc ? { secretEnc } : {}),
    reasons: normalizeReasons(item.reasons),
    lastStatus: prev?.lastStatus ?? null,
  };
}

export function mergeWebhookTargets(incoming: WebhookTargetInput[], existing: WebhookTarget[]): WebhookTarget[] {
  if (incoming.length > MAX_WEBHOOKS) {
    throw badRequest(`最多支持配置 ${MAX_WEBHOOKS} 条 Webhook 通道`);
  }
  const prevById = new Map(existing.map((w) => [w.id, w]));
  const seen = new Set<string>();
  const out: WebhookTarget[] = [];
  for (const item of incoming) {
    const id = String(item.id || '').trim();
    if (!id || id.length > 64) {
      throw badRequest('Webhook ID 长度必须在 1 到 64 之间');
    }
    if (seen.has(id)) {
      throw badRequest(`Webhook ID 重复：${id}`);
    }
    seen.add(id);
    out.push(mergeOneWebhook(item, prevById.get(id)));
  }
  return out;
}

export function resolveWebhookForTest(input: WebhookTargetInput, existing?: WebhookTarget): WebhookTarget {
  return mergeOneWebhook(input, existing);
}

export function webhookMatchesReasons(target: Pick<WebhookTarget, 'reasons'>, reasons: AlertReasonCode[]): boolean {
  if (!target.reasons?.length) return true;
  return reasons.some((r) => target.reasons.includes(r));
}

export function selectMatchingWebhooks(
  cfg: { channels: { webhook: boolean }; webhooks: WebhookTarget[] },
  reasons: AlertReasonCode[],
  isTest = false,
): WebhookTarget[] {
  if (!cfg.channels.webhook) return [];
  return cfg.webhooks.filter((w) => w.enabled && !!w.url.trim() && (isTest || webhookMatchesReasons(w, reasons)));
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function deliverWebhook(
  user: User,
  target: WebhookTarget,
  alert: PriorityAlertItem,
  opts: WebhookDeliveryOptions = {},
): Promise<WebhookDeliveryStatus> {
  const now = opts.nowImpl ?? Date.now;
  const sleep = opts.sleepImpl ?? defaultSleep;
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const retryDelaysMs = opts.retryDelaysMs ?? [500, 1500];
  const startedAt = now();
  const finish = (status: Omit<WebhookDeliveryStatus, 'durationMs' | 'at'>): WebhookDeliveryStatus => ({
    ...status,
    durationMs: Math.max(0, Math.round(now() - startedAt)),
    at: new Date(now()).toISOString(),
  });

  const url = (target.url || '').trim();
  if (!url || !/^https?:\/\//i.test(url)) {
    return finish({ ok: false, error: 'Webhook URL 必须以 http:// 或 https:// 开头', attempts: 0 });
  }

  try {
    await assertPublicUrl(user, url, `Webhook「${target.name || target.id}」`);
  } catch (e: any) {
    return finish({ ok: false, error: e?.message || 'Webhook 地址校验失败', attempts: 0 });
  }

  let secret = '';
  if (target.authType !== 'none') {
    if (!target.secretEnc) {
      return finish({ ok: false, error: '未配置鉴权密钥', attempts: 0 });
    }
    try {
      secret = decrypt(target.secretEnc).trim();
    } catch {
      return finish({ ok: false, error: '鉴权密钥解密失败', attempts: 0 });
    }
    if (!secret) {
      return finish({ ok: false, error: '未配置鉴权密钥', attempts: 0 });
    }
  }

  let customHeaderName = '';
  if (target.authType === 'header') {
    try {
      customHeaderName = validateWebhookHeaderName(target.headerName);
    } catch (e: any) {
      return finish({ ok: false, error: e?.message || '自定义请求头不合法', attempts: 0 });
    }
  }

  const event = opts.event ?? (alert.kind === 'test' ? 'priority_alert.test' : 'priority_alert');
  const webhookId =
    opts.webhookIdHeader ??
    (event === 'priority_alert' ? `orbox-alert-${alert.id}-${target.id}` : `orbox-test-${target.id}-${randomToken(8)}`);

  const labelMap = opts.reasonLabels ?? {};
  const reasonLabels = alert.reasons.map((r) => labelMap[r] || r);
  const text = `[Orbox 强提醒 · ${reasonLabels.join('/')}] ${alert.sender}: ${alert.title}${alert.code ? ` (验证码 ${alert.code})` : ''}`;
  const rawBody = JSON.stringify({
    event,
    sentAt: new Date(now()).toISOString(),
    webhook: { id: target.id, name: target.name },
    reasonLabels,
    text,
    alert,
  });

  const maxAttempts = 1 + retryDelaysMs.length;
  let lastStatus: Omit<WebhookDeliveryStatus, 'durationMs' | 'at'> = { ok: false, error: '请求失败', attempts: 0 };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      'User-Agent': 'Orbox-Webhook/1.0',
      'X-Webhook-Event': event,
      'X-Webhook-Id': webhookId,
      'Idempotency-Key': webhookId,
    };

    if (target.authType === 'bearer') {
      headers['Authorization'] = `Bearer ${secret}`;
    } else if (target.authType === 'header') {
      headers[customHeaderName] = secret;
    } else if (target.authType === 'hmac') {
      const ts = String(Math.floor(now() / 1000));
      headers['X-Orbox-Timestamp'] = ts;
      headers['X-Orbox-Signature'] = `sha256=${createHmac('sha256', secret).update(`${ts}.${rawBody}`, 'utf8').digest('hex')}`;
      headers['X-Hub-Signature-256'] = `sha256=${createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let shouldRetry = false;
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: controller.signal,
      });
      await res.text().catch(() => '');
      if (res.ok) {
        return finish({ ok: true, statusCode: res.status, attempts: attempt });
      }
      lastStatus = {
        ok: false,
        statusCode: res.status,
        error: `HTTP ${res.status}`,
        attempts: attempt,
      };
      shouldRetry = isRetryableStatus(res.status);
    } catch (e: any) {
      const isAbort = e?.name === 'AbortError';
      lastStatus = {
        ok: false,
        error: isAbort ? `请求超时（>${timeoutMs}ms）` : e?.message || '网络请求失败',
        attempts: attempt,
      };
      shouldRetry = true;
    } finally {
      clearTimeout(timer);
    }

    if (!shouldRetry || attempt >= maxAttempts) {
      return finish(lastStatus);
    }
    const delay = retryDelaysMs[attempt - 1] ?? 0;
    if (delay > 0) await sleep(delay);
  }

  return finish(lastStatus);
}

export async function dispatchWebhooks(
  user: User,
  cfg: { channels: { webhook: boolean }; webhooks: WebhookTarget[] },
  alert: PriorityAlertItem,
  opts: WebhookDeliveryOptions = {},
): Promise<WebhookDispatchItemResult[]> {
  const isTest = (opts.event ?? (alert.kind === 'test' ? 'priority_alert.test' : 'priority_alert')) === 'priority_alert.test';
  const targets = selectMatchingWebhooks(cfg, alert.reasons, isTest);
  if (!targets.length) return [];

  const settled = await Promise.allSettled(
    targets.map(async (target): Promise<WebhookDispatchItemResult> => {
      const st = await deliverWebhook(user, target, alert, opts);
      return {
        id: target.id,
        name: target.name,
        ...st,
      };
    }),
  );

  return settled.map((item, idx) => {
    const target = targets[idx];
    if (item.status === 'fulfilled') return item.value;
    return {
      id: target.id,
      name: target.name,
      ok: false,
      error: (item.reason as Error)?.message || '推送异常',
      attempts: 1,
      at: new Date((opts.nowImpl ?? Date.now)()).toISOString(),
    };
  });
}
