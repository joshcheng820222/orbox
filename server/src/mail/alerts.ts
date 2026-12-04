/**
 * [INPUT]: depends on auth User types, db helpers, events bus, net SSRF guard, webhooks engine, and mail metadata types
 * [OUTPUT]: exports AlertConfig, PublicAlertConfig, ACCOUNT_ERROR_GRACE_MS, ACCOUNT_ERROR_COOLDOWN_MS, AccountErrorTracker, fuzzyMatchSubject, evaluateMessageRules, handleNewMailAlert, handleAccountErrorAlert, recordAccountOk, forgetAccountError, ack/list/summary/test/webhook-test/config helpers, and MCP alert helpers
 * [POS]: core rule-based priority alert engine in server/src/mail
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import type { User, UserSettings } from '../auth.js';
import { exec, one, query } from '../db.js';
import { emit } from '../events.js';
import { assertPublicUrl } from '../net.js';
import type { LinkInfo } from './links.js';
import type { AccountRow } from './manager.js';
import type { AttachmentMeta } from './parse.js';
import {
  DEFAULT_WEBHOOK_HEADER,
  MAX_WEBHOOKS,
  WEBHOOK_FILTERABLE_REASONS,
  deliverWebhook,
  dispatchWebhooks,
  maskWebhookSecret,
  mergeWebhookTargets,
  normalizeStoredWebhooks,
  resolveWebhookForTest,
  sanitizeWebhookTarget,
  selectMatchingWebhooks,
  validateWebhookHeaderName,
  webhookMatchesReasons,
} from './webhooks.js';
import type {
  PublicWebhookTarget,
  WebhookAuthType,
  WebhookDeliveryOptions,
  WebhookDeliveryStatus,
  WebhookDispatchItemResult,
  WebhookReasonCode,
  WebhookTarget,
  WebhookTargetInput,
} from './webhooks.js';

export {
  DEFAULT_WEBHOOK_HEADER,
  MAX_WEBHOOKS,
  WEBHOOK_FILTERABLE_REASONS,
  deliverWebhook,
  dispatchWebhooks,
  maskWebhookSecret,
  mergeWebhookTargets,
  normalizeStoredWebhooks,
  resolveWebhookForTest,
  sanitizeWebhookTarget,
  selectMatchingWebhooks,
  validateWebhookHeaderName,
  webhookMatchesReasons,
};
export type {
  PublicWebhookTarget,
  WebhookAuthType,
  WebhookDeliveryOptions,
  WebhookDeliveryStatus,
  WebhookDispatchItemResult,
  WebhookReasonCode,
  WebhookTarget,
  WebhookTargetInput,
};

export type AlertReasonCode =
  | 'attachment'
  | 'svip'
  | 'billing'
  | 'subjectFuzzy'
  | 'otp'
  | 'replyToMe'
  | 'security'
  | 'travel'
  | 'accountError'
  | 'test';

export const REASON_LABELS: Record<AlertReasonCode, string> = {
  attachment: '含附件',
  svip: 'SVIP',
  billing: '账单通知',
  subjectFuzzy: '特定标题',
  otp: '验证码',
  replyToMe: '本人回复',
  security: '安全告警',
  travel: '行程动态',
  accountError: '同步异常',
  test: '测试提醒',
};

export interface AlertConfig {
  enabled: boolean;
  channels: {
    web: boolean;
    webSound: boolean;
    telegram: boolean;
    mcp: boolean;
    mcpWakeUrl: string;
    webhook: boolean;
  };
  webhooks: WebhookTarget[];
  rules: {
    attachment: { enabled: boolean; mode: 'docs' | 'all' };
    svip: { enabled: boolean; list: string[] };
    billing: { enabled: boolean; customWords: string[] };
    subjectFuzzy: { enabled: boolean; patterns: string[] };
    otp: { enabled: boolean };
    replyToMe: { enabled: boolean };
    security: { enabled: boolean };
    travel: { enabled: boolean };
    accountError: { enabled: boolean };
  };
  muteList: string[];
}

export type PublicAlertConfig = Omit<AlertConfig, 'webhooks'> & {
  webhooks: PublicWebhookTarget[];
};

export interface PriorityAlertItem {
  id: number;
  kind: 'mail' | 'account_error' | 'test';
  accountId: number | null;
  accountName: string;
  accountColor: string;
  messageId: number | null;
  reasons: AlertReasonCode[];
  title: string;
  sender: string;
  snippet: string;
  code: string | null;
  channels: { web?: boolean; telegram?: boolean; mcp?: boolean; webhook?: boolean };
  status: 'unread' | 'acked';
  ackedAt: string | null;
  createdAt: string;
}

export interface EvaluableMessage {
  subject: string;
  fromAddr: string;
  fromName: string;
  snippet: string;
  bodyText: string | null;
  code: string | null;
  hasAttachments: boolean;
  attachments: AttachmentMeta[];
  links: LinkInfo[];
}

export function defaultAlertConfig(): AlertConfig {
  return {
    enabled: true,
    channels: { web: true, webSound: true, telegram: true, mcp: true, mcpWakeUrl: '', webhook: true },
    webhooks: [],
    rules: {
      attachment: { enabled: true, mode: 'docs' },
      svip: { enabled: true, list: [] },
      billing: { enabled: true, customWords: [] },
      subjectFuzzy: { enabled: true, patterns: [] },
      otp: { enabled: true },
      replyToMe: { enabled: true },
      security: { enabled: true },
      travel: { enabled: false },
      accountError: { enabled: true },
    },
    muteList: [],
  };
}

const cleanList = (arr: unknown): string[] =>
  Array.isArray(arr) ? [...new Set(arr.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 200) : [];

export function normalizeAlertConfig(settings?: Partial<UserSettings> | Record<string, any> | null): AlertConfig {
  const def = defaultAlertConfig();
  const raw = (settings?.alertConfig || {}) as Partial<AlertConfig>;
  const rawCh = (raw.channels || {}) as Partial<AlertConfig['channels']>;
  const rawRules = (raw.rules || {}) as Partial<AlertConfig['rules']>;
  const legacyVip = cleanList(settings?.vipSenders);
  const legacyMute = cleanList(settings?.mutedSenders);
  const svipList = rawRules.svip?.list !== undefined ? cleanList(rawRules.svip.list) : legacyVip;
  const muteList = raw.muteList !== undefined ? cleanList(raw.muteList) : legacyMute;

  return {
    enabled: raw.enabled ?? def.enabled,
    channels: {
      web: rawCh.web ?? def.channels.web,
      webSound: rawCh.webSound ?? def.channels.webSound,
      telegram: rawCh.telegram ?? def.channels.telegram,
      mcp: rawCh.mcp ?? def.channels.mcp,
      mcpWakeUrl: typeof rawCh.mcpWakeUrl === 'string' ? rawCh.mcpWakeUrl.trim().slice(0, 500) : '',
      webhook: rawCh.webhook ?? def.channels.webhook,
    },
    webhooks: normalizeStoredWebhooks(raw.webhooks),
    rules: {
      attachment: {
        enabled: rawRules.attachment?.enabled ?? def.rules.attachment.enabled,
        mode: rawRules.attachment?.mode === 'all' ? 'all' : 'docs',
      },
      svip: { enabled: rawRules.svip?.enabled ?? def.rules.svip.enabled, list: svipList },
      billing: {
        enabled: rawRules.billing?.enabled ?? def.rules.billing.enabled,
        customWords: cleanList(rawRules.billing?.customWords),
      },
      subjectFuzzy: {
        enabled: rawRules.subjectFuzzy?.enabled ?? def.rules.subjectFuzzy.enabled,
        patterns: cleanList(rawRules.subjectFuzzy?.patterns),
      },
      otp: { enabled: rawRules.otp?.enabled ?? def.rules.otp.enabled },
      replyToMe: { enabled: rawRules.replyToMe?.enabled ?? def.rules.replyToMe.enabled },
      security: { enabled: rawRules.security?.enabled ?? def.rules.security.enabled },
      travel: { enabled: rawRules.travel?.enabled ?? def.rules.travel.enabled },
      accountError: { enabled: rawRules.accountError?.enabled ?? def.rules.accountError.enabled },
    },
    muteList,
  };
}

export function sanitizeAlertConfig(cfg: AlertConfig): PublicAlertConfig {
  return {
    enabled: cfg.enabled,
    channels: { ...cfg.channels },
    webhooks: cfg.webhooks.map(sanitizeWebhookTarget),
    rules: {
      attachment: { ...cfg.rules.attachment },
      svip: { enabled: cfg.rules.svip.enabled, list: [...cfg.rules.svip.list] },
      billing: { enabled: cfg.rules.billing.enabled, customWords: [...cfg.rules.billing.customWords] },
      subjectFuzzy: { enabled: cfg.rules.subjectFuzzy.enabled, patterns: [...cfg.rules.subjectFuzzy.patterns] },
      otp: { ...cfg.rules.otp },
      replyToMe: { ...cfg.rules.replyToMe },
      security: { ...cfg.rules.security },
      travel: { ...cfg.rules.travel },
      accountError: { ...cfg.rules.accountError },
    },
    muteList: [...cfg.muteList],
  };
}

// ---------------- 规则匹配纯逻辑（服务端评估 + 测试复用） ----------------

const DOC_EXT = /\.(pdf|docx?|xlsx?|csv|pptx?|zip|rar|7z|tar|gz|ofd|xml|ics|eml|txt|md)$/i;
const DOC_MIME = /(pdf|msword|officedocument|spreadsheet|presentation|zip|compressed|calendar|csv)/i;
const IMAGE_MIME = /^image\//i;

const stripUrls = (s: string) => (s || '').replace(/https?:\/\/\S+/gi, ' ');

const NEWSLETTER_PROMO_RE =
  /substack\.com|newsletter|quailymail|dealmoon|省钱快报|周刊|週報|日报|早报|\bdigest\b|黑五|网一|網一|双十一|双11|满减|滿減|半价|半價|折上折|\b\d{1,2}%\s*off\b|\bblack\s+friday\b|\bcyber\s+(?:monday|week)\b|\bpre-?order\b|\bsale\s+is\s+live\b|\bspecial\s+offer\b|\bflash\s+sale\b|\blimited[- ]time\s+offer\b|\bnews@/i;

const BILLING_SUBJECT_RE =
  /账单|帳單|对账单|對帳單|发票|發票|电子发票|電子發票|收据|收據|扣款|扣费|扣費|自动扣费|自動扣費|自动续费|自動續費|续费提醒|續費提醒|续费通知|續費通知|订阅续期|訂閱續期|续期提醒|續期提醒|即将到期|即將到期|到期提醒|欠费|欠費|逾期|停机通知|停服通知|付款通知|付款提醒|付款确认|付款確認|付款收据|付款收據|支付成功|支付失败|支付失敗|支付提醒|信用卡还款|信用卡還款|还款提醒|還款提醒|出账|(?:订阅|訂閱|服务|服務|会员|會員|套餐|域名|服务器|伺服器|主机|主機).{0,24}(?:到期|续费|續費|续期|續期|扣费|扣費|暂停|暫停|停机|停機|停服)|\binvoice\b|\breceipt\b|\bbilling\s+(?:statement|summary|notice|alert|reminder|notification|invoice)\b|\b(?:account|monthly|card|credit\s+card)\s+statement\b|\bpayment\s+(?:due|reminder|confirmation|confirmed|received|failed|declined|notice|overdue|receipt)\b|\b(?:past\s+due|overdue|balance\s+due|amount\s+due)\b|\b(?:auto-?pay|auto-?renew(?:al)?)\b|\bsubscription\s+(?:renew(?:al|ed)?|expir(?:ing|ed|ation)|billing|payment)\b|\bservice\s+suspension\b|\b(?:order|purchase)\s+(?:#?\d+\s+)?(?:confirmation|receipt)\b/i;

const BILLING_BODY_RE =
  /电子发票|電子發票|电子账单|電子帳單|电子对账单|電子對帳單|信用卡账单|信用卡帳單|本期应还|本期應還|最低还款|最低還款|自动扣款|自動扣款|自动扣费|自動扣費|自动续费|自動續費|扣款成功|扣款失败|扣款失敗|付款提醒|付款通知|付款确认|付款確認|支付成功|支付失败|支付失敗|欠费|欠費|逾期未付|发票已开具|發票已開具|(?:账单金额|帳單金額|应付金额|應付金額|应还金额|應還金額)\s*[:：]?\s*(?:[¥￥$€£]|USD|CNY|RMB|HKD)?\s*\d|(?:即将|即將|将于|將於).{0,24}到期.{0,24}(?:续费|續費|续期|續期|暂停|暫停|回收)|\binvoice\s*(?:#|no\.?|number|id|date|due|amount|payment|overdue|paid|total)\b|\bpayment\s+(?:due|overdue|received|confirmation|confirmed|failed|declined)\b|\b(?:past\s+due|balance\s+due|amount\s+due|total\s+due)\b|\b(?:your|attached)\s+(?:invoice|receipt)\b|\breceipt\s*(?:#|no\.?|number|for\s+your\s+payment)\b|\bsubscription\s+(?:will\s+)?(?:expire|auto-?renew)\b|\bcard\s+(?:was\s+|has\s+been\s+)?charged\b|\bservice\s+(?:will\s+be\s+|has\s+been\s+)?suspend(?:ed)?\b|\boverdue\s+(?:invoice|balance|payment|notice)\b/i;

const SECURITY_RE =
  /异地登录|异常登录|新设备登录|新的登录|安全提醒|安全警报|安全警告|密码已重置|密码修改|两步验证|双重验证|密钥泄露|unusual sign[- ]?in|new sign[- ]?in|new login|new device signed in|unrecognized device signed in|you just signed in|security alert|suspicious activity|password reset|password changed|2fa disabled|unauthorized\s+(?:access|login|sign[- ]?in|activity|attempt)|(?:new|create|created|generated|leaked|exposed|compromised|revoked|rotated)\s+(?:a\s+)?(?:[a-z0-9_-]+\s+){0,2}api[\s-]?key|\bapi[\s-]?key\s+(?:was\s+|has\s+been\s+)?(?:created|generated|added|leaked|exposed|compromised|revoked|deleted|rotated)\b/i;

const TRAVEL_RE =
  /机票|航班|值机|登机牌|延误|取消通知|高铁|火车票|车票订单|行程单|酒店预订|入住确认|flight|boarding pass|itinerary|e-ticket|hotel confirmation|check-in|train ticket/i;

function parseJson<T>(v: unknown, fallback: T): T {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return v as T;
}

/** Damerau-Levenshtein 编辑距离（相邻交换计 1 步，容忍常见英文打字换位如 alhpa/reciept） */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  if (Math.abs(m - n) > 2) return 99;
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
    }
  }
  return dp[m][n];
}

function hasCjk(s: string): boolean {
  return /[\u4e00-\u9fff]/.test(s);
}

/** 有序子序列匹配，允许字符之间存在少量插词 */
function orderedMatchRatio(haystack: string, needle: string): number {
  let i = 0;
  let first = -1;
  let last = -1;
  for (let p = 0; p < haystack.length && i < needle.length; p++) {
    if (haystack[p] === needle[i]) {
      if (first === -1) first = p;
      last = p;
      i++;
    }
  }
  if (i === 0) return 0;
  // 跨度太散则不当成同一个短语
  if (last - first > needle.length * 3 + 4) return 0;
  return i / needle.length;
}

function matchFuzzyToken(subjectNorm: string, subjectCompact: string, words: string[], token: string): boolean {
  if (subjectNorm.includes(token) || subjectCompact.includes(token)) return true;

  if (hasCjk(token)) {
    if (token.length < 3) return false;
    const minRatio = token.length === 3 ? 0.99 : 0.72;
    return orderedMatchRatio(subjectCompact, token) >= minRatio;
  }

  if (token.length >= 4) {
    const maxDist = token.length >= 8 ? 2 : 1;
    for (const w of words) {
      if (w.includes(token) || (w.length >= 5 && token.includes(w))) return true;
      if (editDistance(w, token) <= maxDist) return true;
    }
  }
  return false;
}

/**
 * 标题 Fuzzy 模糊匹配：
 * 1) NFKC + 小写子串直接命中；
 * 2) 按空白/分隔符分词，要求每个词条都命中；
 * 3) 英文词容忍 1~2 位拼写误差（edit distance）；中文 >=3 字支持跨词有序子序列。
 */
export function fuzzyMatchSubject(subject: string, pattern: string): boolean {
  const s = (subject || '').normalize('NFKC').toLowerCase().trim();
  const p = (pattern || '').normalize('NFKC').toLowerCase().trim();
  if (!s || !p) return false;
  if (s.includes(p)) return true;

  const compact = s.replace(/\s+/g, '');
  if (compact.includes(p.replace(/\s+/g, ''))) return true;

  const tokens = p.split(/[\s,，、/|;；]+/).filter(Boolean);
  if (!tokens.length) return false;

  const words = s.match(/[a-z0-9_-]{2,}/g) || [];
  return tokens.every((tok) => matchFuzzyToken(s, compact, words, tok));
}

function matchSenderPattern(fromAddr: string, fromName: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase();
  if (!p) return false;
  const addr = fromAddr.trim().toLowerCase();
  const name = fromName.trim().toLowerCase();
  const domain = addr.includes('@') ? addr.split('@')[1] : '';
  if (p.startsWith('@')) return domain === p.slice(1) || domain.endsWith(`.${p.slice(1)}`);
  if (p.includes('@')) return addr === p;
  if (domain && (domain === p || domain.endsWith(`.${p}`))) return true;
  return addr.includes(p) || name.includes(p);
}

function matchMute(msg: EvaluableMessage, muteList: string[]): boolean {
  if (!muteList.length) return false;
  const hay = `${msg.subject}\n${msg.fromName}\n${msg.fromAddr}\n${msg.snippet}`.toLowerCase();
  return muteList.some((entry) => {
    const p = entry.trim().toLowerCase();
    if (!p) return false;
    if (p.startsWith('@') || p.includes('@')) return matchSenderPattern(msg.fromAddr, msg.fromName, p);
    return hay.includes(p);
  });
}

function hasQualifyingAttachment(msg: EvaluableMessage, mode: 'docs' | 'all'): boolean {
  const visible = msg.attachments.filter((a) => !a.inline);
  if (!visible.length) return msg.hasAttachments && mode === 'all';
  if (mode === 'all') return true;
  return visible.some((a) => {
    if (DOC_EXT.test(a.filename) || DOC_MIME.test(a.contentType)) return true;
    // 无常见后缀但明显不是小图标的图片（例如未知 MIME 但体积 > 32KB）也放行
    if (!IMAGE_MIME.test(a.contentType) && a.size > 0) return true;
    return IMAGE_MIME.test(a.contentType) && a.size >= 80 * 1024;
  });
}

export function evaluateMessageRules(
  msg: EvaluableMessage,
  cfg: AlertConfig,
  ctx: { isReplyToMe?: boolean } = {},
): AlertReasonCode[] {
  if (!cfg.enabled) return [];
  if (matchMute(msg, cfg.muteList)) return [];

  const reasons: AlertReasonCode[] = [];
  const bodySample = `${stripUrls(msg.snippet)}\n${stripUrls((msg.bodyText || '').slice(0, 2000))}`;
  const textSample = `${msg.subject}\n${bodySample}`;
  const isPromo = NEWSLETTER_PROMO_RE.test(`${msg.fromName} <${msg.fromAddr}>\n${msg.subject}`);

  if (cfg.rules.otp.enabled && msg.code) {
    reasons.push('otp');
  }
  if (cfg.rules.svip.enabled && cfg.rules.svip.list.some((p) => matchSenderPattern(msg.fromAddr, msg.fromName, p))) {
    reasons.push('svip');
  }
  if (cfg.rules.replyToMe.enabled && ctx.isReplyToMe) {
    reasons.push('replyToMe');
  }
  if (cfg.rules.subjectFuzzy.enabled && cfg.rules.subjectFuzzy.patterns.some((p) => fuzzyMatchSubject(msg.subject, p))) {
    reasons.push('subjectFuzzy');
  }
  if (cfg.rules.billing.enabled) {
    const customHit = cfg.rules.billing.customWords.some((w) => {
      const needle = w.trim().toLowerCase();
      return !!needle && textSample.toLowerCase().includes(needle);
    });
    if (BILLING_SUBJECT_RE.test(msg.subject) || (!isPromo && BILLING_BODY_RE.test(bodySample)) || customHit) {
      reasons.push('billing');
    }
  }
  if (cfg.rules.attachment.enabled && hasQualifyingAttachment(msg, cfg.rules.attachment.mode)) {
    reasons.push('attachment');
  }
  if (
    cfg.rules.security.enabled &&
    (SECURITY_RE.test(msg.subject) || (!isPromo && (SECURITY_RE.test(bodySample) || msg.links.some((l) => l.suspicious))))
  ) {
    reasons.push('security');
  }
  if (cfg.rules.travel.enabled && TRAVEL_RE.test(textSample)) {
    reasons.push('travel');
  }

  return reasons;
}

// ---------------- 分发回调注册（避免与 telegram / mcp 循环引用） ----------------

type TelegramAlertFn = (userId: number, alert: PriorityAlertItem) => Promise<{ sent: boolean; detail: string }>;
type McpAlertFn = (userId: number, alert: PriorityAlertItem) => void;

let sendTelegramHook: TelegramAlertFn = async () => ({ sent: false, detail: 'Telegram 通道未就绪' });
let sendMcpHook: McpAlertFn = () => {};

export function setAlertNotifiers(hooks: { telegram?: TelegramAlertFn; mcp?: McpAlertFn }) {
  if (hooks.telegram) sendTelegramHook = hooks.telegram;
  if (hooks.mcp) sendMcpHook = hooks.mcp;
}

const userSettingsLocks = new Map<number, Promise<void>>();

async function withUserSettingsLock<T>(userId: number, fn: () => Promise<T>): Promise<T> {
  const prev = userSettingsLocks.get(userId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  userSettingsLocks.set(userId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (userSettingsLocks.get(userId) === tail) {
      userSettingsLocks.delete(userId);
    }
  }
}

export async function getUserAlertConfig(userId: number): Promise<AlertConfig> {
  const row = await one<{ settings: any }>('SELECT settings FROM users WHERE id = ?', [userId]);
  return normalizeAlertConfig(parseJson<Record<string, any>>(row?.settings, {}));
}

export async function persistWebhookStatuses(userId: number, updates: Map<string, WebhookDeliveryStatus>): Promise<void> {
  if (!updates.size) return;
  await withUserSettingsLock(userId, async () => {
    const row = await one<{ settings: any }>('SELECT settings FROM users WHERE id = ?', [userId]);
    if (!row) return;
    const settings = parseJson<Record<string, any>>(row.settings, {});
    const cfg = normalizeAlertConfig(settings);
    let changed = false;
    const nextWebhooks = cfg.webhooks.map((w) => {
      const nextStatus = updates.get(w.id);
      if (!nextStatus) return w;
      changed = true;
      return { ...w, lastStatus: nextStatus };
    });
    if (!changed) return;
    const nextSettings = {
      ...settings,
      alertConfig: { ...cfg, webhooks: nextWebhooks },
    };
    await exec('UPDATE users SET settings = ? WHERE id = ?', [JSON.stringify(nextSettings), userId]);
  });
}

export async function saveUserAlertConfig(
  userId: number,
  input: Omit<AlertConfig, 'webhooks'> & { webhooks: WebhookTargetInput[] },
): Promise<AlertConfig> {
  return withUserSettingsLock(userId, async () => {
    const row = await one<{ settings: any }>('SELECT settings FROM users WHERE id = ?', [userId]);
    const settings = parseJson<Record<string, any>>(row?.settings, {});
    const existingCfg = normalizeAlertConfig(settings);
    const mergedWebhooks = mergeWebhookTargets(input.webhooks, existingCfg.webhooks);
    const clean = normalizeAlertConfig({
      alertConfig: {
        ...input,
        webhooks: mergedWebhooks,
      },
    });
    const nextSettings = {
      ...settings,
      vipSenders: clean.rules.svip.list,
      mutedSenders: clean.muteList,
      alertConfig: clean,
    };
    await exec('UPDATE users SET settings = ? WHERE id = ?', [JSON.stringify(nextSettings), userId]);
    return clean;
  });
}

async function isReplyToUserMail(userId: number, fromAddr: string, inReplyTo: string | null, refsText: string | null): Promise<boolean> {
  const own = await query<{ email: string }>('SELECT email FROM accounts WHERE user_id = ?', [userId]);
  const normalizedFrom = fromAddr.trim().toLowerCase();
  if (own.some((a) => a.email.trim().toLowerCase() === normalizedFrom)) return false;

  const ids = [inReplyTo, ...(refsText ? refsText.split(/\s+/) : [])]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .slice(0, 20);
  if (!ids.length) return false;

  const hit = await one<{ id: number }>(
    `SELECT m.id FROM messages m JOIN folders f ON f.id = m.folder_id
     WHERE m.user_id = ? AND f.role = 'sent' AND m.message_id IN (?) LIMIT 1`,
    [userId, ids],
  );
  return !!hit;
}

async function fireWakeUrl(user: User, url: string, alert: PriorityAlertItem): Promise<{ sent: boolean; error?: string }> {
  if (!url) return { sent: false };
  await assertPublicUrl(user, url, 'MCP 唤醒地址');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'priority_alert',
        reasonLabels: alert.reasons.map((r) => REASON_LABELS[r] || r),
        alert,
        text: `[Orbox 强提醒 · ${alert.reasons.map((r) => REASON_LABELS[r] || r).join('/')}] ${alert.sender}: ${alert.title}${alert.code ? ` (验证码 ${alert.code})` : ''}`,
      }),
      signal: controller.signal,
    });
    if (!res.ok) return { sent: false, error: `HTTP ${res.status}` };
    return { sent: true };
  } catch (e: any) {
    return { sent: false, error: e?.message || '请求失败' };
  } finally {
    clearTimeout(timer);
  }
}

async function dispatchAlert(
  user: User,
  cfg: AlertConfig,
  input: {
    kind: PriorityAlertItem['kind'];
    accountId: number | null;
    accountName: string;
    accountColor: string;
    messageId: number | null;
    reasons: AlertReasonCode[];
    title: string;
    sender: string;
    snippet: string;
    code: string | null;
  },
): Promise<{
  alert: PriorityAlertItem | null;
  web: boolean;
  telegram: { sent: boolean; detail: string };
  mcp: { queued: boolean; wakeSent: boolean; wakeError?: string };
  webhooks: Array<{ id: string; name: string; ok: boolean; statusCode?: number; error?: string; attempts: number }>;
}> {
  const isTest = input.kind === 'test';
  const matchedWebhooks = selectMatchingWebhooks(cfg, input.reasons, isTest);
  const chMeta = {
    web: cfg.channels.web,
    telegram: cfg.channels.telegram,
    mcp: cfg.channels.mcp,
    webhook: matchedWebhooks.length > 0,
  };
  let alertId = 0;
  if (input.messageId !== null) {
    const res = await exec(
      `INSERT IGNORE INTO priority_alerts
       (user_id, account_id, message_id, kind, reasons, title, sender, snippet, code, channels)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        user.id,
        input.accountId,
        input.messageId,
        input.kind,
        JSON.stringify(input.reasons),
        input.title.slice(0, 500),
        input.sender.slice(0, 255),
        input.snippet.slice(0, 400),
        input.code,
        JSON.stringify(chMeta),
      ],
    );
    if (!res.affectedRows) {
      return {
        alert: null,
        web: false,
        telegram: { sent: false, detail: '重复邮件已跳过' },
        mcp: { queued: false, wakeSent: false },
        webhooks: [],
      };
    }
    alertId = Number(res.insertId);
  } else {
    const res = await exec(
      `INSERT INTO priority_alerts
       (user_id, account_id, message_id, kind, reasons, title, sender, snippet, code, channels)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      [
        user.id,
        input.accountId,
        input.kind,
        JSON.stringify(input.reasons),
        input.title.slice(0, 500),
        input.sender.slice(0, 255),
        input.snippet.slice(0, 400),
        input.code,
        JSON.stringify(chMeta),
      ],
    );
    alertId = Number(res.insertId);
  }

  const alert: PriorityAlertItem = {
    id: alertId,
    kind: input.kind,
    accountId: input.accountId,
    accountName: input.accountName,
    accountColor: input.accountColor,
    messageId: input.messageId,
    reasons: input.reasons,
    title: input.title,
    sender: input.sender,
    snippet: input.snippet,
    code: input.code,
    channels: chMeta,
    status: 'unread',
    ackedAt: null,
    createdAt: new Date().toISOString(),
  };

  let web = false;
  if (cfg.channels.web) {
    web = true;
    emit(user.id, {
      type: 'priority-alert',
      alert: {
        id: alert.id,
        kind: alert.kind,
        messageId: alert.messageId,
        accountId: alert.accountId,
        reasons: alert.reasons,
        title: alert.title,
        sender: alert.sender,
        snippet: alert.snippet,
        code: alert.code,
        sound: cfg.channels.webSound,
        createdAt: alert.createdAt,
      },
    });
  }
  emit(user.id, { type: 'alerts' });

  const telegramPromise = cfg.channels.telegram
    ? sendTelegramHook(user.id, alert).catch((e: any) => ({ sent: false, detail: e?.message || '发送失败' }))
    : Promise.resolve({ sent: false, detail: '未开启 Telegram 通知' });

  const mcpPromise = (async (): Promise<{ queued: boolean; wakeSent: boolean; wakeError?: string }> => {
    if (!cfg.channels.mcp) return { queued: false, wakeSent: false };
    try {
      sendMcpHook(user.id, alert);
    } catch {
      // MCP 内部通知失败不影响其他通道
    }
    if (!cfg.channels.mcpWakeUrl) return { queued: true, wakeSent: false };
    const wake = await fireWakeUrl(user, cfg.channels.mcpWakeUrl, alert).catch((e: any) => ({
      sent: false,
      error: e?.message || '唤醒失败',
    }));
    return { queued: true, wakeSent: wake.sent, wakeError: wake.error };
  })();

  const webhooksPromise: Promise<WebhookDispatchItemResult[]> = matchedWebhooks.length
    ? dispatchWebhooks(
        user,
        { channels: { webhook: cfg.channels.webhook }, webhooks: matchedWebhooks },
        alert,
        {
          event: isTest ? 'priority_alert.test' : 'priority_alert',
          reasonLabels: REASON_LABELS,
        },
      ).catch(() => [])
    : Promise.resolve([]);

  const [telegram, mcp, webhookResults] = await Promise.all([telegramPromise, mcpPromise, webhooksPromise]);

  if (webhookResults.length > 0) {
    const statusMap = new Map<string, WebhookDeliveryStatus>();
    for (const r of webhookResults) {
      statusMap.set(r.id, {
        ok: r.ok,
        ...(r.statusCode !== undefined ? { statusCode: r.statusCode } : {}),
        ...(r.error ? { error: r.error } : {}),
        attempts: r.attempts,
        ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}),
        at: r.at,
      });
    }
    await persistWebhookStatuses(user.id, statusMap).catch(() => {});
  }

  const webhooks = webhookResults.map((r) => ({
    id: r.id,
    name: r.name,
    ok: r.ok,
    ...(r.statusCode !== undefined ? { statusCode: r.statusCode } : {}),
    ...(r.error ? { error: r.error } : {}),
    attempts: r.attempts,
  }));

  return { alert, web, telegram, mcp, webhooks };
}

export async function handleNewMailAlert(
  account: AccountRow,
  messageId: number,
  user: User,
): Promise<{ matched: boolean; webNotified: boolean }> {
  const cfg = normalizeAlertConfig(user.settings);
  if (!cfg.enabled) return { matched: false, webNotified: false };

  const m = await one<any>(
    `SELECT id, subject, from_name, from_addr, in_reply_to, refs, snippet, body_text, code,
            has_attachments, attachments, links
     FROM messages WHERE id = ? AND user_id = ?`,
    [messageId, account.user_id],
  );
  if (!m) return { matched: false, webNotified: false };

  const replyToMe = cfg.rules.replyToMe.enabled
    ? await isReplyToUserMail(account.user_id, m.from_addr || '', m.in_reply_to, m.refs)
    : false;

  const reasons = evaluateMessageRules(
    {
      subject: m.subject || '',
      fromAddr: m.from_addr || '',
      fromName: m.from_name || '',
      snippet: m.snippet || '',
      bodyText: m.body_text || null,
      code: m.code || null,
      hasAttachments: !!m.has_attachments,
      attachments: parseJson<AttachmentMeta[]>(m.attachments, []),
      links: parseJson<LinkInfo[]>(m.links, []),
    },
    cfg,
    { isReplyToMe: replyToMe },
  );

  if (!reasons.length) return { matched: false, webNotified: false };

  const sender = m.from_name ? `${m.from_name} <${m.from_addr}>` : m.from_addr || account.email;
  const result = await dispatchAlert(user, cfg, {
    kind: 'mail',
    accountId: account.id,
    accountName: account.name,
    accountColor: account.color,
    messageId: m.id,
    reasons,
    title: m.subject || '(无主题)',
    sender,
    snippet: m.snippet || '',
    code: m.code || null,
  });

  return { matched: true, webNotified: result.web };
}

export const ACCOUNT_ERROR_GRACE_MS = 30 * 60_000;
export const ACCOUNT_ERROR_COOLDOWN_MS = 6 * 3600_000;

/** 仅在邮箱连续异常超过宽限期（默认 30 分钟）后才触发强制提醒，并按冷却窗口去重 */
export class AccountErrorTracker {
  private errorSince = new Map<number, number>();
  private lastAlertedAt = new Map<number, number>();

  constructor(
    private readonly graceMs = ACCOUNT_ERROR_GRACE_MS,
    private readonly cooldownMs = ACCOUNT_ERROR_COOLDOWN_MS,
  ) {}

  recordError(accountId: number, now = Date.now()): { shouldAlert: boolean; downMs: number } {
    if (!this.errorSince.has(accountId)) {
      this.errorSince.set(accountId, now);
    }
    const downMs = Math.max(0, now - this.errorSince.get(accountId)!);
    if (downMs < this.graceMs) return { shouldAlert: false, downMs };
    if (now - (this.lastAlertedAt.get(accountId) || 0) < this.cooldownMs) return { shouldAlert: false, downMs };
    return { shouldAlert: true, downMs };
  }

  markAlerted(accountId: number, now = Date.now()): void {
    this.lastAlertedAt.set(accountId, now);
  }

  recordOk(accountId: number): void {
    this.errorSince.delete(accountId);
  }

  forget(accountId: number): void {
    this.errorSince.delete(accountId);
    this.lastAlertedAt.delete(accountId);
  }
}

const accountErrorTracker = new AccountErrorTracker();
const accountAlertInFlight = new Set<number>();

export const recordAccountOk = (accountId: number) => accountErrorTracker.recordOk(accountId);
export const forgetAccountError = (accountId: number) => accountErrorTracker.forget(accountId);

export async function handleAccountErrorAlert(account: AccountRow, error: string, user: User): Promise<void> {
  const now = Date.now();
  const { shouldAlert, downMs } = accountErrorTracker.recordError(account.id, now);
  const cfg = normalizeAlertConfig(user.settings);
  if (!cfg.enabled || !cfg.rules.accountError.enabled) return;
  if (!shouldAlert || accountAlertInFlight.has(account.id)) return;

  accountAlertInFlight.add(account.id);
  try {
    const downMins = Math.max(1, Math.round(downMs / 60_000));
    const res = await dispatchAlert(user, cfg, {
      kind: 'account_error',
      accountId: account.id,
      accountName: account.name,
      accountColor: account.color,
      messageId: null,
      reasons: ['accountError'],
      title: `邮箱「${account.name}」同步异常`,
      sender: account.email,
      snippet: `已持续异常 ${downMins} 分钟：${error}`.slice(0, 380),
      code: null,
    });
    if (res.alert) accountErrorTracker.markAlerted(account.id, now);
  } finally {
    accountAlertInFlight.delete(account.id);
  }
}

export async function sendTestAlert(
  user: User,
  overrideCfg?: AlertConfig,
): Promise<{
  alertId: number;
  web: boolean;
  telegram: { sent: boolean; detail: string };
  mcp: { queued: boolean; wakeSent: boolean; wakeError?: string };
  webhooks: Array<{ id: string; name: string; ok: boolean; statusCode?: number; error?: string; attempts: number }>;
}> {
  const cfg = overrideCfg || normalizeAlertConfig(user.settings);
  const firstAcct = await one<{ id: number; name: string; color: string }>(
    'SELECT id, name, color FROM accounts WHERE user_id = ? ORDER BY sort, id LIMIT 1',
    [user.id],
  );
  const res = await dispatchAlert(user, cfg, {
    kind: 'test',
    accountId: firstAcct?.id ?? null,
    accountName: firstAcct?.name || 'Orbox',
    accountColor: firstAcct?.color || '#e2231a',
    messageId: null,
    reasons: ['test'],
    title: 'Orbox 强提醒测试通知',
    sender: 'system@orbox',
    snippet: '命中规则后，你将在此选择的网页、Telegram、MCP 或 Webhook 通道中收到即时强通知。',
    code: '839201',
  });
  return { alertId: res.alert?.id || 0, web: res.web, telegram: res.telegram, mcp: res.mcp, webhooks: res.webhooks };
}

export async function testSingleWebhook(
  user: User,
  input: { webhookId?: string; webhook?: WebhookTargetInput },
): Promise<WebhookDeliveryStatus> {
  const existingCfg = await getUserAlertConfig(user.id);
  const lookupId = (input.webhookId || input.webhook?.id || '').trim();
  const existing = lookupId ? existingCfg.webhooks.find((w) => w.id === lookupId) : undefined;

  let target: WebhookTarget;
  if (input.webhook) {
    target = resolveWebhookForTest(input.webhook, existing);
  } else if (lookupId) {
    if (!existing) {
      throw Object.assign(new Error('未找到对应的 Webhook 通道'), { statusCode: 404 });
    }
    target = existing;
  } else {
    throw Object.assign(new Error('请提供 webhookId 或 webhook 配置'), { statusCode: 400 });
  }

  const url = target.url.trim();
  if (!url) {
    throw Object.assign(new Error('请先填写 Webhook URL'), { statusCode: 400 });
  }
  await assertPublicUrl(user, url, `Webhook「${target.name || target.id}」`);

  const firstAcct = await one<{ id: number; name: string; color: string }>(
    'SELECT id, name, color FROM accounts WHERE user_id = ? ORDER BY sort, id LIMIT 1',
    [user.id],
  );
  const testAlert: PriorityAlertItem = {
    id: 0,
    kind: 'test',
    accountId: firstAcct?.id ?? null,
    accountName: firstAcct?.name || 'Orbox',
    accountColor: firstAcct?.color || '#e2231a',
    messageId: null,
    reasons: ['test'],
    title: 'Orbox Webhook 测试通知',
    sender: 'system@orbox',
    snippet: '这是一条来自 Orbox 的单通道 Webhook 测试推送。',
    code: '839201',
    channels: { webhook: true },
    status: 'unread',
    ackedAt: null,
    createdAt: new Date().toISOString(),
  };

  const status = await deliverWebhook(user, target, testAlert, {
    event: 'priority_alert.test',
    reasonLabels: REASON_LABELS,
  });

  if (existingCfg.webhooks.some((w) => w.id === target.id)) {
    await persistWebhookStatuses(user.id, new Map([[target.id, status]])).catch(() => {});
  }
  return status;
}

export async function listPriorityAlerts(
  userId: number,
  opts: { status?: 'unread' | 'all'; limit?: number } = {},
): Promise<PriorityAlertItem[]> {
  const where = ['p.user_id = ?'];
  const params: unknown[] = [userId];
  if (opts.status === 'unread') where.push(`p.status = 'unread'`);
  const limit = Math.min(100, Math.max(1, opts.limit ?? 50));
  const rows = await query<any>(
    `SELECT p.*, a.name AS acct_name, a.color AS acct_color
     FROM priority_alerts p LEFT JOIN accounts a ON a.id = p.account_id
     WHERE ${where.join(' AND ')} ORDER BY p.created_at DESC, p.id DESC LIMIT ?`,
    [...params, limit],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    kind: r.kind || 'mail',
    accountId: r.account_id ? Number(r.account_id) : null,
    accountName: r.acct_name || '系统',
    accountColor: r.acct_color || '#6b6b66',
    messageId: r.message_id ? Number(r.message_id) : null,
    reasons: parseJson<AlertReasonCode[]>(r.reasons, []),
    title: r.title || '',
    sender: r.sender || '',
    snippet: r.snippet || '',
    code: r.code || null,
    channels: parseJson(r.channels, {}),
    status: r.status === 'acked' ? 'acked' : 'unread',
    ackedAt: r.acked_at ? new Date(r.acked_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

export async function unreadAlertCount(userId: number): Promise<number> {
  const row = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM priority_alerts WHERE user_id = ? AND status = 'unread'`, [userId]);
  return Number(row?.n || 0);
}

export async function getAlertSummary(userId: number): Promise<{ unread: number; unreadIds: number[]; maxId: number }> {
  const [stat, rows] = await Promise.all([
    one<{ unread: number | string | null; max_id: number | string | null }>(
      `SELECT SUM(CASE WHEN status = 'unread' THEN 1 ELSE 0 END) AS unread, COALESCE(MAX(id), 0) AS max_id
       FROM priority_alerts WHERE user_id = ?`,
      [userId],
    ),
    query<{ id: number }>(
      `SELECT id FROM priority_alerts WHERE user_id = ? AND status = 'unread' ORDER BY created_at DESC, id DESC LIMIT 200`,
      [userId],
    ),
  ]);
  return {
    unread: Number(stat?.unread || 0),
    unreadIds: rows.map((r) => Number(r.id)),
    maxId: Number(stat?.max_id || 0),
  };
}

export async function ackAlertsByIds(userId: number, ids?: number[], all?: boolean): Promise<number> {
  const cleanIds = ids?.length ? [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))] : [];
  const res = all
    ? await exec(`UPDATE priority_alerts SET status = 'acked', acked_at = UTC_TIMESTAMP() WHERE user_id = ? AND status = 'unread'`, [userId])
    : cleanIds.length
      ? await exec(
          `UPDATE priority_alerts SET status = 'acked', acked_at = UTC_TIMESTAMP() WHERE user_id = ? AND id IN (?) AND status = 'unread'`,
          [userId, cleanIds],
        )
      : { affectedRows: 0 };
  if (res.affectedRows) emit(userId, { type: 'alerts', ...(all ? { all: true } : { ackedIds: cleanIds }) });
  return res.affectedRows;
}

export async function ackAlertsByMessageIds(userId: number, messageIds: number[]): Promise<void> {
  const cleanMsgIds = [...new Set(messageIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!cleanMsgIds.length) return;
  const rows = await query<{ id: number }>(
    `SELECT id FROM priority_alerts WHERE user_id = ? AND message_id IN (?) AND status = 'unread'`,
    [userId, cleanMsgIds],
  );
  if (!rows.length) return;
  const ackedIds = rows.map((r) => Number(r.id));
  const res = await exec(
    `UPDATE priority_alerts SET status = 'acked', acked_at = UTC_TIMESTAMP() WHERE user_id = ? AND id IN (?) AND status = 'unread'`,
    [userId, ackedIds],
  );
  if (res.affectedRows) emit(userId, { type: 'alerts', ackedIds });
}

export async function buildMcpAlertBanner(userId: number): Promise<string | null> {
  const cfg = await getUserAlertConfig(userId);
  if (!cfg.enabled || !cfg.channels.mcp) return null;
  const unread = await listPriorityAlerts(userId, { status: 'unread', limit: 5 });
  if (!unread.length) return null;
  const total = await unreadAlertCount(userId);
  const lines = unread.map((a) => {
    const tags = a.reasons.map((r) => REASON_LABELS[r] || r).join('/');
    return `- [alert_id=${a.id}${a.messageId ? `, message_id=${a.messageId}` : ''}] (${tags}) ${a.sender}: ${a.title}${a.code ? ` [验证码: ${a.code}]` : ''}`;
  });
  return `[Orbox 强提醒] 当前有 ${total} 条未确认强提醒（请优先向用户汇报或处理，并在汇报后调用 ack_priority_alerts）：\n${lines.join('\n')}`;
}
