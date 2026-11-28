/**
 * [INPUT]: depends on zod, auth, db, mail manager/links/send/alerts, routes/mail actions
 * [OUTPUT]: exports ToolContext, mail & priority-alert MCP/assistant tools, toolSpecs, runTool, touchToken, pending draft helpers
 * [POS]: shared tool execution layer for MCP external clients and built-in Web/Telegram AI chat
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import { randomBytes } from 'node:crypto';
import { DateTime } from 'luxon';
import { z } from 'zod';
import { getUser } from '../auth.js';
import type { User } from '../auth.js';
import { exec, one, query } from '../db.js';
import { ackAlertsByIds, listPriorityAlerts, REASON_LABELS } from '../mail/alerts.js';
import { worker } from '../mail/manager.js';
import { LINK_LABELS } from '../mail/links.js';
import type { LinkInfo } from '../mail/links.js';
import { saveDraft, sendMail } from '../mail/send.js';
import type { SendInput } from '../mail/send.js';
import { destroyMessages, moveMessages, setFlag } from '../routes/mail.js';
import type { ToolSpec } from './provider.js';

// 邮件工具集：供 MCP 外部客户端与内置网页/Telegram AI 会话共用，仅操作当前用户允许 AI 读取的邮箱。

export interface ToolContext {
  user: User;
  allowSend: boolean;
  mode?: 'mcp' | 'assistant';
}

interface PendingDraft {
  userId: number;
  input: SendInput;
  summary: string;
  expires: number;
}

const pendingDrafts = new Map<string, PendingDraft>();

function prunePending() {
  const now = Date.now();
  for (const [id, p] of pendingDrafts) {
    if (p.expires <= now) pendingDrafts.delete(id);
  }
}

export function peekPending(userId: number, id: string): { id: string; summary: string } | null {
  prunePending();
  const p = pendingDrafts.get(id);
  if (!p || p.userId !== userId) return null;
  return { id, summary: p.summary };
}

export async function resolvePending(userId: number, id: string, verb: 'send' | 'draft' | 'drop'): Promise<void> {
  prunePending();
  const p = pendingDrafts.get(id);
  if (!p || p.userId !== userId) throw new Error('这封待确认邮件已过期或已处理');
  pendingDrafts.delete(id);
  if (verb === 'drop') return;
  const user = await getUser(userId);
  if (!user) throw new Error('用户不存在或已停用');
  if (verb === 'send') await sendMail(user, p.input, []);
  else await saveDraft(user, p.input, []);
}

interface Tool<S extends z.ZodTypeAny> {
  name: string;
  description: string;
  schema: S;
  run: (input: z.infer<S>, ctx: ToolContext) => Promise<unknown>;
  sendOnly?: boolean;
}

const tool = <S extends z.ZodTypeAny>(t: Tool<S>) => t;

const allowedAccounts = (userId: number) =>
  query<{ id: number; name: string; email: string }>(
    'SELECT id, name, email FROM accounts WHERE user_id = ? AND ai_enabled = 1 ORDER BY sort, id',
    [userId],
  );

async function accountIds(userId: number): Promise<number[]> {
  const ids = (await allowedAccounts(userId)).map((a) => a.id);
  if (!ids.length) throw new Error('用户没有为任何邮箱开启 AI 访问（设置 → 邮箱 → 允许 AI 读取）');
  return ids;
}

async function ensureAllowedMessages(userId: number, ids: number[]): Promise<number[]> {
  const allowed = await accountIds(userId);
  const rows = await query<{ id: number }>(
    'SELECT id FROM messages WHERE user_id = ? AND account_id IN (?) AND id IN (?)',
    [userId, allowed, ids],
  );
  const valid = rows.map((r) => r.id);
  if (!valid.length) throw new Error('指定的邮件不存在或未开启 AI 访问');
  return valid;
}

const when = (d: Date | string, tz: string) => DateTime.fromJSDate(new Date(d), { zone: tz }).toFormat('yyyy-LL-dd HH:mm');
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const textToHtml = (s: string) => s.split(/\n{2,}/).map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');

const emailInput = z.object({
  to: z.array(z.string().email()).min(1).max(20).describe('收件人邮箱地址'),
  cc: z.array(z.string().email()).max(20).optional(),
  subject: z.string().max(500),
  body: z.string().max(50_000).describe('纯文本正文，段落之间空一行'),
  reply_to_id: z.number().int().optional().describe('回复某封邮件时填它的 id，会自动带上引用关系'),
  account_id: z.number().int().optional().describe('用哪个邮箱发出，默认与被回复的邮件相同或第一个邮箱'),
});

async function toSendInput(input: z.infer<typeof emailInput>, ctx: ToolContext): Promise<{ send: SendInput; from: string }> {
  const ids = await accountIds(ctx.user.id);
  let accountId = input.account_id;
  if (!accountId && input.reply_to_id) {
    accountId = (await one<{ account_id: number }>('SELECT account_id FROM messages WHERE id = ? AND user_id = ?', [input.reply_to_id, ctx.user.id]))?.account_id;
  }
  accountId ||= ids[0];
  if (!ids.includes(accountId)) throw new Error('不能使用这个邮箱发信');
  const account = (await one<{ email: string; signature: string | null }>('SELECT email, signature FROM accounts WHERE id = ?', [accountId]))!;
  const text = account.signature ? `${input.body}\n\n-- \n${account.signature}` : input.body;
  return {
    from: account.email,
    send: {
      accountId,
      to: input.to,
      cc: input.cc || [],
      bcc: [],
      subject: input.subject,
      html: textToHtml(text),
      text,
      replyTo: input.reply_to_id,
    },
  };
}

const TOOLS = [
  tool({
    name: 'list_accounts',
    description: '列出可以访问的邮箱账号（返回 id、名称、邮箱地址）',
    schema: z.object({}),
    run: async (_i, ctx) => allowedAccounts(ctx.user.id),
  }),
  tool({
    name: 'search_mail',
    description: '搜索或列出邮件。不给 query 时按时间倒序列出。返回 id、发件人、主题、时间、摘要和验证码，需要完整正文时再用 read_mail。',
    schema: z.object({
      query: z.string().max(200).optional().describe('全文搜索关键词，匹配主题、发件人和正文'),
      box: z.enum(['inbox', 'sent', 'archive', 'drafts', 'trash', 'junk', 'all']).default('inbox'),
      account_id: z.number().int().optional().describe('只看指定邮箱 id 的邮件'),
      unread_only: z.boolean().default(false),
      from: z.string().max(200).optional().describe('发件人地址或名字的一部分'),
      since_days: z.number().int().min(1).max(3650).optional().describe('只看最近多少天'),
      limit: z.number().int().min(1).max(50).default(10),
    }),
    run: async (i, ctx) => {
      const allowed = await accountIds(ctx.user.id);
      if (i.account_id !== undefined && !allowed.includes(i.account_id)) {
        throw new Error('该邮箱不存在或未开启 AI 访问');
      }
      const targetIds = i.account_id !== undefined ? [i.account_id] : allowed;
      const where = ['m.account_id IN (?)'];
      const params: unknown[] = [targetIds];
      if (i.box !== 'all') {
        where.push('f.role = ?');
        params.push(i.box);
      } else {
        where.push(`(f.role IS NULL OR f.role NOT IN ('trash', 'junk'))`);
      }
      if (i.unread_only) where.push('m.seen = 0');
      if (i.from) {
        where.push('(m.from_addr LIKE ? OR m.from_name LIKE ?)');
        params.push(`%${i.from}%`, `%${i.from}%`);
      }
      if (i.since_days) {
        where.push('m.date >= UTC_TIMESTAMP() - INTERVAL ? DAY');
        params.push(i.since_days);
      }
      const words = (i.query || '').split(/\s+/).map((w) => w.replace(/[+\-<>()~*"@]/g, '')).filter((w) => w.length >= 2);
      if (words.length) {
        where.push('MATCH(m.subject, m.from_name, m.from_addr, m.body_text) AGAINST (? IN BOOLEAN MODE)');
        params.push(words.map((w) => `+"${w}"`).join(' '));
      } else if (i.query?.trim()) {
        const like = `%${i.query.trim().replace(/[%_\\]/g, '\\$&')}%`;
        where.push('(m.subject LIKE ? OR m.from_name LIKE ? OR m.from_addr LIKE ?)');
        params.push(like, like, like);
      }
      const rows = await query(
        `SELECT m.id, m.from_name, m.from_addr, m.subject, m.date, m.seen, m.snippet, m.code, f.role AS box, a.id AS account_id, a.email AS account
         FROM messages m JOIN folders f ON f.id = m.folder_id JOIN accounts a ON a.id = m.account_id
         WHERE ${where.join(' AND ')} ORDER BY m.date DESC LIMIT ?`,
        [...params, i.limit],
      );
      return rows.map((r) => ({
        id: r.id,
        account_id: r.account_id,
        account: r.account,
        box: r.box,
        from: r.from_name ? `${r.from_name} <${r.from_addr}>` : r.from_addr,
        subject: r.subject,
        date: when(r.date, ctx.user.timezone),
        unread: !r.seen,
        snippet: r.snippet.slice(0, 160),
        ...(r.code ? { code: r.code } : {}),
      }));
    },
  }),
  tool({
    name: 'read_mail',
    description: '读取一封邮件的完整内容（正文、收件人、附件名、链接、验证码）',
    schema: z.object({ id: z.number().int() }),
    run: async (i, ctx) => {
      const ids = await accountIds(ctx.user.id);
      let m = await one('SELECT * FROM messages WHERE id = ? AND user_id = ?', [i.id, ctx.user.id]);
      if (!m || !ids.includes(m.account_id)) throw new Error('邮件不存在或未开启 AI 访问');
      if (!m.body_fetched) {
        await worker(m.account_id).loadBody(m.id);
        m = await one('SELECT * FROM messages WHERE id = ?', [i.id]);
      }
      const body: string = m.body_text || '';
      return {
        id: m.id,
        account_id: m.account_id,
        from: m.from_name ? `${m.from_name} <${m.from_addr}>` : m.from_addr,
        to: (m.to_json || []).map((a: any) => a.address),
        cc: (m.cc_json || []).map((a: any) => a.address),
        date: when(m.date, ctx.user.timezone),
        subject: m.subject,
        ...(m.code ? { verification_code: m.code } : {}),
        attachments: (m.attachments || []).filter((a: any) => !a.inline).map((a: any) => a.filename),
        links: ((m.links || []) as LinkInfo[]).slice(0, 15).map((l) => ({
          kind: LINK_LABELS[l.kind],
          text: l.text,
          url: l.url,
          ...(l.suspicious ? { suspicious: true } : {}),
        })),
        body: body.length > 30_000 ? `${body.slice(0, 30_000)}\n[正文过长，已截取前 30000 字]` : body,
      };
    },
  }),
  tool({
    name: 'mark_mail',
    description: '把邮件标为已读/未读或加/去星标',
    schema: z.object({
      ids: z.array(z.number().int()).min(1).max(100),
      read: z.boolean().optional(),
      starred: z.boolean().optional(),
    }),
    run: async (i, ctx) => {
      const valid = await ensureAllowedMessages(ctx.user.id, i.ids);
      if (i.read !== undefined) await setFlag(ctx.user.id, valid, 'seen', i.read);
      if (i.starred !== undefined) await setFlag(ctx.user.id, valid, 'flagged', i.starred);
      return `已完成（处理 ${valid.length} 封邮件）`;
    },
  }),
  tool({
    name: 'archive_mail',
    description: '把邮件移到归档文件夹',
    schema: z.object({ ids: z.array(z.number().int()).min(1).max(100) }),
    run: async (i, ctx) => {
      const valid = await ensureAllowedMessages(ctx.user.id, i.ids);
      await moveMessages(ctx.user.id, valid, 'archive');
      return `已归档 ${valid.length} 封邮件`;
    },
  }),
  tool({
    name: 'delete_mail',
    description: '删除邮件。默认移入废纸篓（如已在废纸篓则彻底删除）；permanent=true 时直接从邮件服务器彻底删除。',
    schema: z.object({
      ids: z.array(z.number().int()).min(1).max(100),
      permanent: z.boolean().default(false).describe('是否跳过废纸篓直接彻底删除'),
    }),
    run: async (i, ctx) => {
      const valid = await ensureAllowedMessages(ctx.user.id, i.ids);
      if (i.permanent && ctx.mode !== 'assistant') {
        await destroyMessages(ctx.user.id, valid);
        return `已彻底删除 ${valid.length} 封邮件`;
      }
      await moveMessages(ctx.user.id, valid, 'trash');
      return `已删除 ${valid.length} 封邮件`;
    },
  }),
  tool({
    name: 'draft_email',
    description: '起草一封邮件（新邮件或回复）。在内置 AI 对话里会生成待确认卡片供用户确认发送或存草稿；在 MCP 调用里存入邮箱草稿箱。',
    schema: emailInput,
    run: async (i, ctx) => {
      const { send, from } = await toSendInput(i, ctx);
      if (ctx.mode === 'assistant') {
        prunePending();
        const id = randomBytes(4).toString('hex');
        const summary = [
          `发件人：${from}`,
          `收件人：${send.to.join(', ')}`,
          ...(send.cc.length ? [`抄送：${send.cc.join(', ')}`] : []),
          `主题：${send.subject || '(无主题)'}`,
          '',
          send.text,
        ].join('\n');
        pendingDrafts.set(id, { userId: ctx.user.id, input: send, summary, expires: Date.now() + 30 * 60_000 });
        return { pending_id: id, note: '草稿已生成，等待用户点击“确认发送”或“存为草稿”。请不要说邮件已经发出。' };
      }
      await saveDraft(ctx.user, send, []);
      return '已存入草稿箱';
    },
  }),
  tool({
    name: 'send_email',
    description: '直接发送邮件（仅在用户为这个连接授予了发信权限时可用）',
    schema: emailInput,
    sendOnly: true,
    run: async (i, ctx) => {
      if (!ctx.allowSend) throw new Error('没有发信权限');
      const { send } = await toSendInput(i, ctx);
      await sendMail(ctx.user, send, []);
      return '已发送';
    },
  }),
  tool({
    name: 'list_priority_alerts',
    description: '查看命中强提醒规则的重点邮件与系统告警（默认只看未确认的）',
    schema: z.object({
      status: z.enum(['unread', 'all']).default('unread'),
      limit: z.number().int().min(1).max(50).default(20),
    }),
    run: async (i, ctx) => {
      const items = await listPriorityAlerts(ctx.user.id, { status: i.status, limit: i.limit });
      return items.map((a) => ({
        alert_id: a.id,
        kind: a.kind,
        message_id: a.messageId,
        account: a.accountName,
        reasons: a.reasons.map((r) => REASON_LABELS[r] || r),
        sender: a.sender,
        title: a.title,
        snippet: a.snippet,
        ...(a.code ? { verification_code: a.code } : {}),
        status: a.status,
        date: when(a.createdAt, ctx.user.timezone),
      }));
    },
  }),
  tool({
    name: 'ack_priority_alerts',
    description: '确认并消除强提醒（向用户汇报完重点邮件或告警后调用）',
    schema: z.object({
      ids: z.array(z.number().int()).max(100).optional().describe('要确认的 alert_id 列表'),
      all: z.boolean().default(false).describe('是否确认全部未处理强提醒'),
    }),
    run: async (i, ctx) => {
      const count = await ackAlertsByIds(ctx.user.id, i.ids, i.all);
      return `已确认 ${count} 条强提醒`;
    },
  }),
];

export function toolsFor(ctx: Pick<ToolContext, 'allowSend' | 'mode'>) {
  return TOOLS.filter((t) => !t.sendOnly || (ctx.mode !== 'assistant' && ctx.allowSend));
}

function jsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const { $schema, ...rest } = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  return rest;
}

export function toolSpecs(ctx: Pick<ToolContext, 'allowSend' | 'mode'>): ToolSpec[] {
  return toolsFor(ctx).map((t) => ({
    name: t.name,
    description: t.description,
    parameters: jsonSchema(t.schema),
  }));
}

export async function runTool(name: string, input: unknown, ctx: ToolContext): Promise<string> {
  const t = toolsFor(ctx).find((x) => x.name === name);
  if (!t) throw new Error(`未知工具 ${name}`);
  const parsed = t.schema.safeParse(input ?? {});
  if (!parsed.success) throw new Error(`参数不正确：${parsed.error.issues.map((x) => `${x.path.join('.')} ${x.message}`).join('; ')}`);
  const out = await t.run(parsed.data as never, ctx);
  return typeof out === 'string' ? out : JSON.stringify(out);
}

export const touchToken = (id: number) => exec('UPDATE api_tokens SET last_used_at = UTC_TIMESTAMP() WHERE id = ?', [id]);
