import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getUser } from '../auth.js';
import { APP_VERSION } from '../config.js';
import { sha256 } from '../crypto.js';
import { one } from '../db.js';
import { runTool, toolsFor, touchToken } from '../ai/tools.js';
import type { ToolContext } from '../ai/tools.js';

// MCP（Model Context Protocol）服务端：供 Grok Bot 等外部 AI 读写与处理邮件。
// 无状态模式：每个请求独立建一个 MCP 实例，支持 Bearer、Basic 或 URL 路径令牌鉴权。

function buildServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: 'orbox', version: APP_VERSION });
  for (const t of toolsFor(ctx)) {
    server.registerTool(t.name, { description: t.description, inputSchema: t.schema }, async (args: unknown) => {
      try {
        return { content: [{ type: 'text' as const, text: await runTool(t.name, args, ctx) }] };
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

async function handleMcp(req: FastifyRequest, reply: FastifyReply, pathToken?: string) {
  const token = extractToken(req, pathToken);
  const row = token
    ? await one<{ id: number; user_id: number; allow_send: number }>(
        'SELECT id, user_id, allow_send FROM api_tokens WHERE token_hash = ?',
        [sha256(token)],
      )
    : undefined;
  const user = row && (await getUser(Number(row.user_id)));
  if (user && !user.perms.mcp) {
    return reply.code(403).send({ jsonrpc: '2.0', error: { code: -32001, message: '管理员没有给你开放 MCP 外部连接' }, id: null });
  }
  if (!row || !user) {
    return reply.code(401).send({ jsonrpc: '2.0', error: { code: -32001, message: '令牌无效，请在 Orbox 设置 → MCP 连接里生成' }, id: null });
  }
  void touchToken(row.id);

  const server = buildServer({ user, allowSend: !!row.allow_send });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  reply.hijack();
  reply.raw.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req.raw, reply.raw, req.body);
}

export async function mcpRoutes(app: FastifyInstance) {
  app.post('/mcp', (req, reply) => handleMcp(req, reply));
  app.post<{ Params: { token: string } }>('/mcp/:token', (req, reply) => handleMcp(req, reply, req.params.token));

  // 无状态模式不提供服务端推送流和会话删除
  const notAllowed = async (_req: unknown, reply: FastifyReply) =>
    reply.code(405).header('Allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
  app.get('/mcp/:token', notAllowed);
  app.delete('/mcp/:token', notAllowed);
}
