import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requirePerm, requireUser } from '../auth.js';
import { config } from '../config.js';
import { randomToken, sha256 } from '../crypto.js';
import { exec, query } from '../db.js';

type IdParams = { Params: { id: string } };

export async function aiRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser);

  app.get('/api/ai', async () => ({
    providers: [],
    tasks: {},
    meta: {},
    active: {},
    shareAi: false,
  }));

  // ---- 给外部 AI（Grok Bot、Hermes 等）用的 MCP 访问令牌 ----

  app.get('/api/tokens', (req) =>
    query('SELECT id, name, allow_send, last_used_at, created_at FROM api_tokens WHERE user_id = ? ORDER BY id DESC', [req.user.id]),
  );

  app.post('/api/tokens', async (req) => {
    requirePerm(req.user, 'mcp', ' MCP 外部连接');
    const body = z.object({ name: z.string().trim().min(1, '请填写名称').max(100), allowSend: z.boolean().default(false) }).parse(req.body);
    const token = `orbox_${randomToken(24)}`;
    await exec('INSERT INTO api_tokens (user_id, name, token_hash, allow_send) VALUES (?, ?, ?, ?)', [
      req.user.id,
      body.name,
      sha256(token),
      +body.allowSend,
    ]);
    // 明文令牌只在创建时返回这一次
    return { token, mcpUrl: `${config.publicUrl}/mcp`, mcpDirectUrl: `${config.publicUrl}/mcp/${token}` };
  });

  app.delete<IdParams>('/api/tokens/:id', async (req) => {
    await exec('DELETE FROM api_tokens WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    return { ok: true };
  });
}
