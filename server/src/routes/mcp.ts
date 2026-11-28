/**
 * [INPUT]: depends on fastify, MCP SDK, auth, config, crypto, db, alerts helper, and ai/tools
 * [OUTPUT]: exports mcpRoutes (POST/GET /mcp) and pushMcpAlertNotification
 * [POS]: stateless Streamable HTTP MCP server plus real-time priority alert SSE & tool-banner injection
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import type { ServerResponse } from 'node:http';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getUser } from '../auth.js';
import type { User } from '../auth.js';
import { APP_VERSION } from '../config.js';
import { sha256 } from '../crypto.js';
import { one } from '../db.js';
import { buildMcpAlertBanner, REASON_LABELS } from '../mail/alerts.js';
import type { PriorityAlertItem } from '../mail/alerts.js';
import { runTool, toolsFor, touchToken } from '../ai/tools.js';
import type { ToolContext } from '../ai/tools.js';

// MCP（Model Context Protocol）服务端：供 Grok Bot / OpenClaw 等外部 AI 读写与处理邮件，
// 并支持按规则触发强提醒（在工具响应置顶注入摘要 + SSE 通知流）。

const mcpStreams = new Map<number, Set<ServerResponse>>();

export function pushMcpAlertNotification(userId: number, alert: PriorityAlertItem): void {
  const set = mcpStreams.get(userId);
  if (!set?.size) return;
  const payload = {
    jsonrpc: '2.0',
    method: 'notifications/message',
    params: {
      level: 'warning',
      logger: 'orbox.priority_alerts',
      data: {
        alert_id: alert.id,
        kind: alert.kind,
        message_id: alert.messageId,
        reasons: alert.reasons.map((r) => REASON_LABELS[r] || r),
        sender: alert.sender,
        title: alert.title,
        snippet: alert.snippet,
        code: alert.code,
        created_at: alert.createdAt,
      },
    },
  };
  const frame = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of set) res.write(frame);
}

setInterval(() => {
  for (const set of mcpStreams.values()) {
    for (const res of set) res.write(': ping\n\n');
  }
}, 25_000).unref();

function buildServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: 'orbox', version: APP_VERSION });
  for (const t of toolsFor(ctx)) {
    server.registerTool(t.name, { description: t.description, inputSchema: t.schema }, async (args: unknown) => {
      try {
        const result = await runTool(t.name, args, ctx);
        const content: { type: 'text'; text: string }[] = [];
        if (t.name !== 'ack_priority_alerts' && t.name !== 'list_priority_alerts') {
          const banner = await buildMcpAlertBanner(ctx.user.id).catch(() => null);
          if (banner) content.push({ type: 'text' as const, text: banner });
        }
        content.push({ type: 'text' as const, text: result });
        return { content };
      } catch (e) {
        return { isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] };
      }
    });
  }
  return server;
}

function extractToken(req: FastifyRequest, pathToken?: string): string {
  if (pathToken) return pathToken.trim();
  const auth = String(req.headers.authorization || '').trim();
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  if (/^Basic\s+/i.test(auth)) {
    const raw = Buffer.from(auth.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8');
    const idx = raw.indexOf(':');
    return (idx >= 0 ? raw.slice(idx + 1) : raw).trim();
  }
  return '';
}

async function authenticateMcp(
  req: FastifyRequest,
  reply: FastifyReply,
  pathToken?: string,
): Promise<{ tokenId: number; user: User; allowSend: boolean } | null> {
  const token = extractToken(req, pathToken);
  const row = token
    ? await one<{ id: number; user_id: number; allow_send: number }>(
        'SELECT id, user_id, allow_send FROM api_tokens WHERE token_hash = ?',
        [sha256(token)],
      )
    : undefined;
  const user = row && (await getUser(Number(row.user_id)));
  if (user && !user.perms.mcp) {
    await reply.code(403).send({ jsonrpc: '2.0', error: { code: -32001, message: '管理员没有给你开放 MCP 外部连接' }, id: null });
    return null;
  }
  if (!row || !user) {
    await reply.code(401).send({ jsonrpc: '2.0', error: { code: -32001, message: '令牌无效，请在 Orbox 设置 → MCP 连接里生成' }, id: null });
    return null;
  }
  void touchToken(row.id);
  return { tokenId: row.id, user, allowSend: !!row.allow_send };
}

async function handleMcp(req: FastifyRequest, reply: FastifyReply, pathToken?: string) {
  const auth = await authenticateMcp(req, reply, pathToken);
  if (!auth) return;

  const server = buildServer({ user: auth.user, allowSend: auth.allowSend });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  reply.hijack();
  reply.raw.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req.raw, reply.raw, req.body);
}

async function handleMcpStream(req: FastifyRequest, reply: FastifyReply, pathToken?: string) {
  const accept = String(req.headers.accept || '');
  if (!accept.includes('text/event-stream')) {
    return reply.code(405).header('Allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  }
  const auth = await authenticateMcp(req, reply, pathToken);
  if (!auth) return;

  reply.hijack();
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  reply.raw.write(': connected\n\n');

  let set = mcpStreams.get(auth.user.id);
  if (!set) mcpStreams.set(auth.user.id, (set = new Set()));
  set.add(reply.raw);
  req.raw.on('close', () => {
    set!.delete(reply.raw);
    if (!set!.size) mcpStreams.delete(auth.user.id);
  });
}

export async function mcpRoutes(app: FastifyInstance) {
  app.post('/mcp', (req, reply) => handleMcp(req, reply));
  app.post<{ Params: { token: string } }>('/mcp/:token', (req, reply) => handleMcp(req, reply, req.params.token));

  app.get('/mcp', (req, reply) => handleMcpStream(req, reply));
  app.get<{ Params: { token: string } }>('/mcp/:token', (req, reply) => handleMcpStream(req, reply, req.params.token));

  const notAllowed = async (_req: unknown, reply: FastifyReply) =>
    reply.code(405).header('Allow', 'POST, GET').send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  app.delete('/mcp', notAllowed);
  app.delete('/mcp/:token', notAllowed);
}
