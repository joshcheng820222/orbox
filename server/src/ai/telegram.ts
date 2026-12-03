/**
 * [INPUT]: depends on node crypto/http/https/tls, auth, db, site integrations, agent/tools, mail/alerts, routes/mail
 * [OUTPUT]: exports Telegram bot lifecycle, binding helpers, test sender, pushTelegramAlert, and alert card callback helpers
 * [POS]: Telegram Bot long-polling conversation & priority alert push delivery in server/src/ai
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import { randomInt } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { getUser } from '../auth.js';
import { exec, one, query } from '../db.js';
import { ackAlertsByIds, listPriorityAlerts, REASON_LABELS } from '../mail/alerts.js';
import type { PriorityAlertItem } from '../mail/alerts.js';
import { moveMessages, setFlag } from '../routes/mail.js';
import { integration } from '../site.js';
import { askAssistant, getUserAiProvider, resetSession } from './agent.js';
import { resolvePending } from './tools.js';

// 纯 Node 原生 Telegram Bot 客户端（不依赖第三方库，支持可选 HTTP 代理）

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const randomCode = (n: number) => Array.from({ length: n }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');

interface BotRuntime {
  running: boolean;
  botUsername: string | null;
  error: string | null;
  abort: AbortController | null;
  loop: Promise<void> | null;
}

const runtime: BotRuntime = {
  running: false,
  botUsername: null,
  error: null,
  abort: null,
  loop: null,
};

export interface TelegramStatus {
  enabled: boolean;
  running: boolean;
  botUsername: string | null;
  error: string | null;
}

export function telegramStatus(): TelegramStatus {
  const { token } = integration('telegram');
  return {
    enabled: !!token,
    running: runtime.running,
    botUsername: runtime.botUsername,
    error: runtime.error,
  };
}

function requestViaProxy(
  proxyUrl: string,
  targetUrl: string,
  payload: string | null,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const proxy = new URL(proxyUrl);
    const targetPort = Number(target.port || 443);
    const proxyPort = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80));
    const proxyHeaders: Record<string, string> = { Host: `${target.hostname}:${targetPort}` };
    if (proxy.username || proxy.password) {
      const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
      proxyHeaders['Proxy-Authorization'] = `Basic ${auth}`;
    }

    let settled = false;
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: proxyHeaders,
      timeout: timeoutMs,
    });

    const onAbort = () => {
      connectReq.destroy(new Error('Aborted'));
      finishErr(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        signal?.removeEventListener('abort', onAbort);
        return finishErr(new Error(`代理 CONNECT 失败：HTTP ${res.statusCode}`));
      }
      const tlsSocket = tls.connect({ socket, servername: target.hostname });
      const req = https.request(
        {
          host: target.hostname,
          port: targetPort,
          path: target.pathname + target.search,
          method: payload !== null ? 'POST' : 'GET',
          agent: false,
          createConnection: () => tlsSocket,
          timeout: timeoutMs,
          headers:
            payload !== null
              ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
              : undefined,
        },
        (resp) => {
          const chunks: Buffer[] = [];
          resp.on('data', (c) => chunks.push(Buffer.from(c)));
          resp.on('end', () => {
            signal?.removeEventListener('abort', onAbort);
            socket.destroy();
            if (!settled) {
              settled = true;
              resolve({ status: resp.statusCode || 500, body: Buffer.concat(chunks).toString('utf8') });
            }
          });
        },
      );
      req.on('error', (e) => {
        signal?.removeEventListener('abort', onAbort);
        socket.destroy();
        finishErr(e);
      });
      req.on('timeout', () => {
        req.destroy(new Error('请求超时'));
      });
      if (payload !== null) req.write(payload);
      req.end();
    });

    connectReq.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      finishErr(e);
    });
    connectReq.on('timeout', () => connectReq.destroy(new Error('连接代理超时')));
    connectReq.end();
  });
}

async function tgCall<T = any>(
  token: string,
  proxy: string,
  method: string,
  body?: Record<string, unknown>,
  timeoutMs = 20_000,
  signal?: AbortSignal,
): Promise<T> {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const jsonBody = body ? JSON.stringify(body) : null;
  let status: number;
  let raw: string;

  if (proxy.trim()) {
    const out = await requestViaProxy(proxy.trim(), url, jsonBody, timeoutMs, signal);
    status = out.status;
    raw = out.body;
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const forwardAbort = () => controller.abort();
    signal?.addEventListener('abort', forwardAbort, { once: true });
    try {
      const res = await fetch(url, {
        method: jsonBody !== null ? 'POST' : 'GET',
        headers: jsonBody !== null ? { 'Content-Type': 'application/json' } : undefined,
        body: jsonBody ?? undefined,
        signal: controller.signal,
      });
      status = res.status;
      raw = await res.text();
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forwardAbort);
    }
  }

  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Telegram 返回了非 JSON 响应（HTTP ${status}）`);
  }
  if (!data?.ok) {
    const code = data?.error_code || status;
    const desc = data?.description || `HTTP ${status}`;
    const err = new Error(code === 401 || code === 404 ? 'Bot Token 无效，请到 @BotFather 检查' : desc);
    (err as any).code = code;
    throw err;
  }
  return data.result as T;
}

// ---------------- 文本格式化与拆分 ----------------

const escHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function mdToTgHtml(md: string): string {
  // 先保护行内代码和代码块，其余再转义并渲染粗体与链接
  const tokens: string[] = [];
  const stash = (html: string) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\u0000TG${idx}\u0000`;
  };
  let out = md.replace(/```(?:\w+)?\n?([\s\S]*?)```/g, (_m, code) => stash(`<pre>${escHtml(code.trimEnd())}</pre>`));
  out = out.replace(/`([^`\n]+)`/g, (_m, code) => stash(`<code>${escHtml(code)}</code>`));
  out = escHtml(out);
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label, url) => `<a href="${url.replace(/"/g, '&quot;')}">${label}</a>`);
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  return out.replace(/\u0000TG(\d+)\u0000/g, (_m, idx) => tokens[Number(idx)] || '');
}

function splitText(text: string, maxLen = 3800): string[] {
  if (text.length <= maxLen) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > maxLen) {
    let cut = rest.lastIndexOf('\n', maxLen);
    if (cut < maxLen * 0.4) cut = maxLen;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest) parts.push(rest);
  return parts;
}

async function sendMessageSafe(
  token: string,
  proxy: string,
  chatId: string | number,
  text: string,
  replyMarkup?: Record<string, unknown>,
) {
  const chunks = splitText(text, 3800);
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const markup = isLast ? replyMarkup : undefined;
    try {
      await tgCall(token, proxy, 'sendMessage', {
        chat_id: chatId,
        text: mdToTgHtml(chunks[i]),
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...(markup ? { reply_markup: markup } : {}),
      });
    } catch {
      await tgCall(token, proxy, 'sendMessage', {
        chat_id: chatId,
        text: chunks[i],
        link_preview_options: { is_disabled: true },
        ...(markup ? { reply_markup: markup } : {}),
      });
    }
  }
}

// ---------------- 账号绑定与管理接口 ----------------

export async function getBoundTelegram(userId: number): Promise<{ chatId: string; username: string; linkedAt: string } | null> {
  const row = await one<{ chat_id: string; username: string; linked_at: string }>(
    `SELECT chat_id, username, linked_at FROM bot_links WHERE user_id = ? AND platform = 'telegram'`,
    [userId],
  );
  return row ? { chatId: row.chat_id, username: row.username || '', linkedAt: row.linked_at } : null;
}

export async function createBindCode(userId: number): Promise<{ code: string; botUsername: string | null; deepLink: string | null }> {
  const code = randomCode(8);
  await exec('DELETE FROM bot_link_codes WHERE user_id = ? OR expires_at < UTC_TIMESTAMP()', [userId]);
  await exec('INSERT INTO bot_link_codes (code, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL 10 MINUTE)', [code, userId]);
  const botUsername = runtime.botUsername;
  return {
    code,
    botUsername,
    deepLink: botUsername ? `https://t.me/${botUsername}?start=${code}` : null,
  };
}

export async function bindTelegramChat(userId: number, chatId: string, username = ''): Promise<void> {
  await exec(
    `DELETE FROM bot_links WHERE (user_id = ? OR chat_id = ?) AND platform = 'telegram'`,
    [userId, chatId],
  );
  await exec(
    `INSERT INTO bot_links (user_id, platform, chat_id, username) VALUES (?, 'telegram', ?, ?)`,
    [userId, chatId, username.slice(0, 100)],
  );
}

export async function unbindTelegram(userId: number): Promise<void> {
  await exec(`DELETE FROM bot_links WHERE user_id = ? AND platform = 'telegram'`, [userId]);
  resetSession(userId, 'telegram');
}

export async function sendTelegramTest(userId: number): Promise<void> {
  const { token, proxy } = integration('telegram');
  if (!token) throw new Error('尚未配置 Telegram Bot Token');
  const bound = await getBoundTelegram(userId);
  if (!bound) throw new Error('当前账号尚未绑定 Telegram');
  await sendMessageSafe(token, proxy, bound.chatId, 'Orbox 测试消息：Telegram 对话通道已连通，你可以直接在这里查询或处理邮件。');
}

export type TelegramAlertAction = 'ack' | 'read' | 'arch' | 'del';

export interface TelegramInlineButton {
  text: string;
  callback_data: string;
}

export interface AlertActionDeps {
  getAlertMessageId: (alertId: number, userId: number) => Promise<number | null | undefined>;
  markSeen: (userId: number, messageId: number) => Promise<void>;
  archiveMessage: (userId: number, messageId: number) => Promise<void>;
  deleteMessage: (userId: number, messageId: number) => Promise<void>;
  ackAlert: (userId: number, alertId: number) => Promise<unknown>;
}

export function buildAlertButtons(alert: Pick<PriorityAlertItem, 'id' | 'kind' | 'messageId'>): TelegramInlineButton[][] {
  if (alert.kind === 'mail' && alert.messageId) {
    return [
      [
        { text: '标为已读', callback_data: `alert_read:${alert.id}` },
        { text: '归档', callback_data: `alert_arch:${alert.id}` },
        { text: '删除', callback_data: `alert_del:${alert.id}` },
      ],
    ];
  }
  return [[{ text: '确认收到', callback_data: `alert_ack:${alert.id}` }]];
}

export function parseAlertCallbackData(data: string): { action: TelegramAlertAction; alertId: number } | null {
  const m = data.match(/^alert_(ack|read|arch|del):(\d+)$/);
  if (!m) return null;
  const alertId = Number(m[2]);
  if (!Number.isSafeInteger(alertId) || alertId <= 0) return null;
  return { action: m[1] as TelegramAlertAction, alertId };
}

const defaultAlertActionDeps: AlertActionDeps = {
  getAlertMessageId: async (alertId, userId) => {
    const row = await one<{ message_id: number | null }>(
      'SELECT message_id FROM priority_alerts WHERE id = ? AND user_id = ?',
      [alertId, userId],
    );
    return row ? (row.message_id === null ? null : Number(row.message_id)) : undefined;
  },
  markSeen: (userId, messageId) => setFlag(userId, [messageId], 'seen', true),
  archiveMessage: (userId, messageId) => moveMessages(userId, [messageId], 'archive'),
  deleteMessage: (userId, messageId) => moveMessages(userId, [messageId], 'trash'),
  ackAlert: (userId, alertId) => ackAlertsByIds(userId, [alertId]),
};

export async function executeAlertAction(
  userId: number,
  action: TelegramAlertAction,
  alertId: number,
  deps: AlertActionDeps = defaultAlertActionDeps,
): Promise<string> {
  if (action === 'ack') {
    await deps.ackAlert(userId, alertId);
    return '已确认';
  }
  const messageId = await deps.getAlertMessageId(alertId, userId);
  if (!messageId) {
    await deps.ackAlert(userId, alertId);
    return '原邮件已移动或删除';
  }
  if (action === 'read') {
    await deps.markSeen(userId, messageId);
    await deps.ackAlert(userId, alertId);
    return '已标为已读';
  }
  if (action === 'arch') {
    await deps.archiveMessage(userId, messageId);
    await deps.ackAlert(userId, alertId);
    return '已归档';
  }
  await deps.deleteMessage(userId, messageId);
  await deps.ackAlert(userId, alertId);
  return '已删除';
}

export async function pushTelegramAlert(userId: number, alert: PriorityAlertItem): Promise<{ sent: boolean; detail: string }> {
  const { token, proxy } = integration('telegram');
  if (!token) return { sent: false, detail: '未配置 Bot Token' };
  const bound = await getBoundTelegram(userId);
  if (!bound) return { sent: false, detail: '尚未绑定 Telegram Chat' };

  const tags = alert.reasons.map((r) => REASON_LABELS[r] || r).join(' · ');
  const lines = [
    `**[强提醒 · ${tags}]**（${alert.accountName}）`,
    `发件人：${alert.sender}`,
    `主题：**${alert.title || '(无主题)'}**`,
  ];
  if (alert.code) lines.push(`验证码：\`${alert.code}\``);
  if (alert.snippet) lines.push('', alert.snippet.slice(0, 260));

  const buttons = buildAlertButtons(alert);

  await sendMessageSafe(token, proxy, bound.chatId, lines.join('\n'), { inline_keyboard: buttons });
  return { sent: true, detail: bound.username || bound.chatId };
}

// ---------------- 入站消息与按钮处理 ----------------

async function handleText(token: string, proxy: string, msg: any) {
  const chatId = String(msg.chat?.id ?? '');
  const text = String(msg.text || '').trim();
  if (!chatId || !text) return;
  const username = msg.from?.username ? `@${msg.from.username}` : msg.from?.first_name || '';

  // 1. 绑定指令：/start <CODE> 或 /bind <CODE>
  const bindMatch = text.match(/^\/(?:start|bind)(?:@\w+)?\s+([A-Z0-9]{6,12})$/i);
  if (bindMatch) {
    const code = bindMatch[1].toUpperCase();
    const row = await one<{ user_id: number }>(
      'SELECT user_id FROM bot_link_codes WHERE code = ? AND expires_at > UTC_TIMESTAMP()',
      [code],
    );
    if (!row) {
      await sendMessageSafe(token, proxy, chatId, '绑定码无效或已过期，请回到 Orbox 网页端重新生成。');
      return;
    }
    const user = await getUser(Number(row.user_id));
    if (!user) {
      await sendMessageSafe(token, proxy, chatId, '关联的账号不存在或已停用。');
      return;
    }
    await bindTelegramChat(user.id, chatId, username);
    await exec('DELETE FROM bot_link_codes WHERE code = ?', [code]);
    await sendMessageSafe(
      token,
      proxy,
      chatId,
      `已绑定 Orbox 账号：**${user.email}**\n直接发送消息即可与 AI 邮箱助手对话。\n常用指令：/inbox 未读邮件 · /model 查看或切换模型 · /reset 清空上下文`,
    );
    return;
  }

  // 2. 校验绑定关系
  const link = await one<{ user_id: number }>(
    `SELECT user_id FROM bot_links WHERE platform = 'telegram' AND chat_id = ?`,
    [chatId],
  );
  const user = link ? await getUser(Number(link.user_id)) : undefined;
  if (!user) {
    await sendMessageSafe(
      token,
      proxy,
      chatId,
      `此机器人仅限已绑定账号使用。\n请在 Orbox 网页端「设置 → AI 与机器人」生成绑定链接，或直接填入你的 Chat ID：\`${chatId}\``,
    );
    return;
  }

  // 3. 内置快捷指令
  if (/^\/(reset|new)(?:@\w+)?$/i.test(text)) {
    resetSession(user.id, 'telegram');
    await sendMessageSafe(token, proxy, chatId, '已清空上下文，开始新对话。');
    return;
  }

  if (/^\/(help|start)(?:@\w+)?$/i.test(text)) {
    await sendMessageSafe(
      token,
      proxy,
      chatId,
      [
        '**Orbox 邮件 AI 助手**',
        '直接发送自然语言即可查信、总结、搜索、标已读/星标、归档或起草回复（发信需点击确认按钮）。',
        '',
        '• `/inbox` 查看最近未读邮件',
        '• `/alerts` 查看待处理强提醒',
        '• `/model` 查看当前模型，`/model 模型名` 快速切换',
        '• `/reset` 清空当前对话上下文',
      ].join('\n'),
    );
    return;
  }

  if (/^\/alerts(?:@\w+)?$/i.test(text)) {
    const items = await listPriorityAlerts(user.id, { status: 'unread', limit: 8 });
    if (!items.length) {
      await sendMessageSafe(token, proxy, chatId, '目前没有待处理的强提醒。');
      return;
    }
    const lines = items.map((a, idx) => {
      const tags = a.reasons.map((r) => REASON_LABELS[r] || r).join('/');
      return `${idx + 1}. **[${tags}]** ${a.sender}（${a.accountName}）\n   ${a.title}${a.code ? ` · 验证码 \`${a.code}\`` : ''}`;
    });
    await sendMessageSafe(token, proxy, chatId, `**待处理强提醒（${items.length} 条）**\n\n${lines.join('\n')}`);
    return;
  }

  const modelMatch = text.match(/^\/model(?:@\w+)?(?:\s+(.+))?$/i);
  if (modelMatch) {
    const provider = await getUserAiProvider(user.id);
    if (!provider) {
      await sendMessageSafe(token, proxy, chatId, '尚未配置 AI 模型，请先到网页端「设置 → AI 与机器人」配置 Base URL 与 API Key。');
      return;
    }
    const nextModel = modelMatch[1]?.trim();
    if (!nextModel) {
      await sendMessageSafe(
        token,
        proxy,
        chatId,
        `当前模型：\`${provider.default_model}\`（${provider.kind === 'anthropic' ? 'Anthropic 兼容' : 'OpenAI 兼容'}）\n发送 \`/model 模型名\` 可直接切换。`,
      );
      return;
    }
    await exec('UPDATE ai_providers SET default_model = ? WHERE id = ?', [nextModel.slice(0, 100), provider.id]);
    resetSession(user.id, 'telegram');
    await sendMessageSafe(token, proxy, chatId, `已切换对话模型为 \`${nextModel}\`，并开启新对话。`);
    return;
  }

  if (/^\/inbox(?:@\w+)?$/i.test(text)) {
    const rows = await query<any>(
      `SELECT m.from_name, m.from_addr, m.subject, m.code, m.date, a.name AS acct
       FROM messages m JOIN folders f ON f.id = m.folder_id JOIN accounts a ON a.id = m.account_id
       WHERE m.user_id = ? AND a.ai_enabled = 1 AND f.role = 'inbox' AND m.seen = 0
       ORDER BY m.date DESC LIMIT 8`,
      [user.id],
    );
    if (!rows.length) {
      await sendMessageSafe(token, proxy, chatId, '收件箱目前没有未读邮件。');
      return;
    }
    const lines = rows.map(
      (r, idx) =>
        `${idx + 1}. **${r.from_name || r.from_addr}**（${r.acct}）\n   ${r.subject || '(无主题)'}${r.code ? ` · 验证码 \`${r.code}\`` : ''}`,
    );
    await sendMessageSafe(token, proxy, chatId, `**最近未读邮件（${rows.length} 封）**\n\n${lines.join('\n')}`);
    return;
  }

  // 4. 正常对话：持续发送 typing 提示
  const typing = setInterval(() => {
    void tgCall(token, proxy, 'sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  }, 4000);
  void tgCall(token, proxy, 'sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});

  try {
    const reply = await askAssistant(user, 'telegram', text);
    await sendMessageSafe(token, proxy, chatId, reply.text);
    for (const p of reply.pending) {
      await sendMessageSafe(token, proxy, chatId, `**待确认发出的邮件**\n\n${p.summary}`, {
        inline_keyboard: [
          [
            { text: '确认发送', callback_data: `send:${p.id}` },
            { text: '存为草稿', callback_data: `draft:${p.id}` },
            { text: '取消', callback_data: `drop:${p.id}` },
          ],
        ],
      });
    }
  } catch (e: any) {
    await sendMessageSafe(token, proxy, chatId, `处理失败：${e.message || '未知错误'}`);
  } finally {
    clearInterval(typing);
  }
}

async function handleCallback(token: string, proxy: string, cb: any) {
  const cbId = String(cb.id || '');
  const data = String(cb.data || '');
  const msg = cb.message;
  const chatId = String(msg?.chat?.id ?? '');
  if (!cbId || !chatId) return;

  const link = await one<{ user_id: number }>(
    `SELECT user_id FROM bot_links WHERE platform = 'telegram' AND chat_id = ?`,
    [chatId],
  );
  const user = link ? await getUser(Number(link.user_id)) : undefined;
  if (!user) {
    await tgCall(token, proxy, 'answerCallbackQuery', { callback_query_id: cbId, text: '账号未绑定或已停用', show_alert: true }).catch(() => {});
    return;
  }

  const alertAction = parseAlertCallbackData(data);
  if (alertAction) {
    try {
      const label = await executeAlertAction(user.id, alertAction.action, alertAction.alertId);
      await tgCall(token, proxy, 'answerCallbackQuery', { callback_query_id: cbId, text: label }).catch(() => {});
      if (msg?.message_id) {
        await tgCall(token, proxy, 'editMessageText', {
          chat_id: chatId,
          message_id: msg.message_id,
          text: `${msg.text || ''}\n\n— ${label}`,
        }).catch(() => {});
      }
    } catch (e: any) {
      await tgCall(token, proxy, 'answerCallbackQuery', {
        callback_query_id: cbId,
        text: (e.message || '操作失败').slice(0, 180),
        show_alert: true,
      }).catch(() => {});
    }
    return;
  }

  const m = data.match(/^(send|draft|drop):([a-f0-9]+)$/);
  if (!m) return;

  const verb = m[1] as 'send' | 'draft' | 'drop';
  const draftId = m[2];
  try {
    await resolvePending(user.id, draftId, verb);
    const label = verb === 'send' ? '已发送' : verb === 'draft' ? '已存入草稿箱' : '已取消';
    await tgCall(token, proxy, 'answerCallbackQuery', { callback_query_id: cbId, text: label }).catch(() => {});
    if (msg?.message_id) {
      await tgCall(token, proxy, 'editMessageText', {
        chat_id: chatId,
        message_id: msg.message_id,
        text: `${msg.text || ''}\n\n— ${label}`,
      }).catch(() => {});
    }
  } catch (e: any) {
    await tgCall(token, proxy, 'answerCallbackQuery', {
      callback_query_id: cbId,
      text: (e.message || '操作失败').slice(0, 180),
      show_alert: true,
    }).catch(() => {});
  }
}

// ---------------- 生命周期管理 ----------------

export async function startTelegram(): Promise<void> {
  await stopTelegram();
  const { token, proxy } = integration('telegram');
  if (!token) {
    runtime.running = false;
    runtime.botUsername = null;
    runtime.error = null;
    return;
  }

  const abort = new AbortController();
  runtime.abort = abort;
  runtime.error = null;

  try {
    const me = await tgCall<{ username?: string }>(token, proxy, 'getMe', undefined, 15_000, abort.signal);
    if (runtime.abort !== abort) return;
    runtime.botUsername = me.username || null;
    runtime.running = true;
    console.log(`[telegram] @${runtime.botUsername || 'bot'} 已启动`);
    void tgCall(
      token,
      proxy,
      'setMyCommands',
      {
        commands: [
          { command: 'inbox', description: '查看最近未读邮件' },
          { command: 'alerts', description: '查看待处理强提醒' },
          { command: 'model', description: '查看或切换 AI 模型' },
          { command: 'reset', description: '清空上下文开始新对话' },
          { command: 'help', description: '使用说明' },
        ],
      },
      10_000,
      abort.signal,
    ).catch(() => {});
  } catch (e: any) {
    if (abort.signal.aborted) return;
    runtime.running = false;
    runtime.botUsername = null;
    runtime.error = e.message || '连接 Telegram 失败';
    console.error(`[telegram] 启动失败：${runtime.error}`);
    return;
  }

  runtime.loop = (async () => {
    let offset = 0;
    while (!abort.signal.aborted && runtime.abort === abort) {
      try {
        const updates = await tgCall<any[]>(
          token,
          proxy,
          'getUpdates',
          { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] },
          35_000,
          abort.signal,
        );
        runtime.error = null;
        for (const u of updates) {
          offset = Math.max(offset, Number(u.update_id) + 1);
          if (u.message?.text) {
            void handleText(token, proxy, u.message).catch((e) => console.error('[telegram] msg:', e));
          } else if (u.callback_query) {
            void handleCallback(token, proxy, u.callback_query).catch((e) => console.error('[telegram] cb:', e));
          }
        }
      } catch (e: any) {
        if (abort.signal.aborted || runtime.abort !== abort) break;
        const msg = e?.code === 409 ? '该 Bot Token 正被另一个实例轮询（409 冲突）' : e?.message || '轮询异常';
        runtime.error = msg;
        console.error(`[telegram] ${msg}，10s 后重试`);
        await new Promise((r) => setTimeout(r, 10_000));
      }
    }
  })();
}

export async function stopTelegram(): Promise<void> {
  const prevAbort = runtime.abort;
  const prevLoop = runtime.loop;
  runtime.abort = null;
  runtime.loop = null;
  runtime.running = false;
  prevAbort?.abort();
  await prevLoop?.catch(() => {});
}

export async function restartTelegram(): Promise<TelegramStatus> {
  await startTelegram();
  return telegramStatus();
}
