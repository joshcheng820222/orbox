import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin, requirePerm, requireUser } from '../auth.js';
import { config } from '../config.js';
import { decrypt, encrypt, randomToken, sha256 } from '../crypto.js';
import { exec, one, query } from '../db.js';
import { assertPublicUrl } from '../net.js';
import { integration, saveIntegration } from '../site.js';
import { askAssistant, getUserAiProvider, resetSession } from '../ai/agent.js';
import { AiError, listModels, testModel } from '../ai/provider.js';
import {
  bindTelegramChat,
  createBindCode,
  getBoundTelegram,
  restartTelegram,
  sendTelegramTest,
  telegramStatus,
  unbindTelegram,
} from '../ai/telegram.js';
import { resolvePending } from '../ai/tools.js';

type IdParams = { Params: { id: string } };

const kindSchema = z.enum(['openai', 'anthropic']);

export async function aiRoutes(app: FastifyInstance) {
  app.addHook('preHandler', requireUser);

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof AiError) return reply.code(400).send({ error: err.message });
    if (err?.issues) return reply.code(400).send({ error: err.issues[0]?.message || '参数不正确' });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    console.error('[ai]', err);
    return reply.code(500).send({ error: err.message || '服务器内部错误' });
  });

  // ---- 模型配置与会话 ----

  app.get('/api/ai/config', async (req) => {
    const p = await getUserAiProvider(req.user.id);
    const tg = integration('telegram');
    const bound = await getBoundTelegram(req.user.id);
    const rawKey = p?.api_key_enc ? decrypt(p.api_key_enc) : '';
    return {
      provider: p
        ? {
            id: p.id,
            name: p.name,
            kind: (p.kind === 'anthropic' ? 'anthropic' : 'openai') as 'openai' | 'anthropic',
            baseUrl: p.base_url || '',
            hasKey: !!rawKey,
            keyHint: rawKey ? `••••${rawKey.slice(-4)}` : '',
            model: p.default_model || '',
            models: Array.isArray(p.models) ? p.models : [],
            isShared: p.user_id === null,
          }
        : null,
      telegram: {
        ...telegramStatus(),
        tokenHint: tg.token ? `••••${tg.token.slice(-4)}` : '',
        proxy: tg.proxy || '',
        canConfigure: req.user.isAdmin,
        bound,
      },
    };
  });

  app.put('/api/ai/config', async (req) => {
    requirePerm(req.user, 'ownAi', '配置 AI 模型服务');
    const body = z
      .object({
        name: z.string().trim().max(60).optional(),
        kind: kindSchema,
        baseUrl: z.string().trim().max(300).default(''),
        apiKey: z.string().trim().max(500).optional(),
        model: z.string().trim().min(1, '请选择或填写对话模型').max(100),
        models: z.array(z.string().max(150)).max(1000).optional(),
      })
      .parse(req.body);
    await assertPublicUrl(req.user, body.baseUrl, '接口地址');

    const existing = await one<{ id: number; api_key_enc: string; models: string[] | null }>(
      'SELECT id, api_key_enc, models FROM ai_providers WHERE user_id = ? ORDER BY id DESC LIMIT 1',
      [req.user.id],
    );
    const keyEnc = body.apiKey ? encrypt(body.apiKey) : existing?.api_key_enc || '';
    const modelsJson = JSON.stringify(body.models ?? existing?.models ?? []);
    const label = body.name || (body.kind === 'anthropic' ? 'Anthropic 兼容' : 'OpenAI 兼容');

    if (existing) {
      await exec(
        `UPDATE ai_providers SET name = ?, kind = ?, base_url = ?, api_key_enc = ?, default_model = ?, models = ? WHERE id = ?`,
        [label, body.kind, body.baseUrl, keyEnc, body.model, modelsJson, existing.id],
      );
    } else {
      await exec(
        `INSERT INTO ai_providers (user_id, name, kind, base_url, api_key_enc, default_model, models) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [req.user.id, label, body.kind, body.baseUrl, keyEnc, body.model, modelsJson],
      );
    }
    resetSession(req.user.id);
    return { ok: true };
  });

  app.patch('/api/ai/model', async (req) => {
    const { model } = z.object({ model: z.string().trim().min(1).max(100) }).parse(req.body);
    const existing = await one<{ id: number }>('SELECT id FROM ai_providers WHERE user_id = ? ORDER BY id DESC LIMIT 1', [req.user.id]);
    if (!existing) throw new AiError('请先配置并保存模型服务');
    await exec('UPDATE ai_providers SET default_model = ? WHERE id = ?', [model, existing.id]);
    resetSession(req.user.id);
    return { ok: true, model };
  });

  app.post('/api/ai/models', async (req) => {
    requirePerm(req.user, 'ownAi', '配置 AI 模型服务');
    const body = z
      .object({
        kind: kindSchema,
        baseUrl: z.string().trim().max(300).default(''),
        apiKey: z.string().trim().max(500).optional(),
      })
      .parse(req.body);
    await assertPublicUrl(req.user, body.baseUrl, '接口地址');

    const existing = await getUserAiProvider(req.user.id);
    const savedKey = existing?.api_key_enc ? decrypt(existing.api_key_enc) : '';
    const apiKey = body.apiKey || savedKey;
    const models = await listModels({ kind: body.kind, baseUrl: body.baseUrl, apiKey });

    if (existing && existing.user_id === req.user.id && existing.kind === body.kind && (existing.base_url || '') === body.baseUrl) {
      await exec('UPDATE ai_providers SET models = ? WHERE id = ?', [JSON.stringify(models), existing.id]);
    }
    return { models };
  });

  app.post('/api/ai/test', async (req) => {
    requirePerm(req.user, 'ownAi', '配置 AI 模型服务');
    const body = z
      .object({
        kind: kindSchema,
        baseUrl: z.string().trim().max(300).default(''),
        apiKey: z.string().trim().max(500).optional(),
        model: z.string().trim().min(1, '请先选择或填写模型名').max(100),
      })
      .parse(req.body);
    await assertPublicUrl(req.user, body.baseUrl, '接口地址');

    const existing = await getUserAiProvider(req.user.id);
    const savedKey = existing?.api_key_enc ? decrypt(existing.api_key_enc) : '';
    const apiKey = body.apiKey || savedKey;
    const res = await testModel({
      kind: body.kind,
      baseUrl: body.baseUrl,
      apiKey,
      model: body.model,
      userId: req.user.id,
      task: 'test',
    });
    return { ok: true, ...res };
  });

  app.post('/api/ai/chat', async (req) => {
    const body = z
      .object({
        text: z.string().trim().min(1, '请输入内容').max(8000),
        model: z.string().trim().max(100).optional(),
      })
      .parse(req.body);
    return askAssistant(req.user, 'web', body.text, body.model || undefined);
  });

  app.post('/api/ai/reset', async (req) => {
    resetSession(req.user.id, 'web');
    return { ok: true };
  });

  app.post<{ Params: { id: string; verb: string } }>('/api/ai/pending/:id/:verb', async (req, reply) => {
    const verb = req.params.verb;
    if (verb !== 'send' && verb !== 'draft' && verb !== 'drop') {
      return reply.code(400).send({ error: '未知操作' });
    }
    await resolvePending(req.user.id, req.params.id, verb);
    return { ok: true };
  });

  // ---- Telegram Bot 配置与绑定 ----

  app.put('/api/ai/telegram', { preHandler: requireAdmin }, async (req) => {
    const body = z
      .object({
        token: z.string().trim().max(200).optional(),
        proxy: z.string().trim().max(300).optional(),
        clear: z.boolean().optional(),
      })
      .parse(req.body);
    await saveIntegration('telegram', {
      ...(body.clear ? { token: '' } : body.token ? { token: body.token } : {}),
      ...(body.proxy !== undefined ? { proxy: body.proxy } : {}),
    });
    return restartTelegram();
  });

  app.post('/api/ai/telegram/bind-code', async (req) => {
    requirePerm(req.user, 'bots', '绑定 Telegram 机器人');
    return createBindCode(req.user.id);
  });

  app.post('/api/ai/telegram/bind-chat', async (req) => {
    requirePerm(req.user, 'bots', '绑定 Telegram 机器人');
    const { chatId } = z
      .object({ chatId: z.string().trim().regex(/^-?\d+$/, 'Chat ID 必须是数字') })
      .parse(req.body);
    await bindTelegramChat(req.user.id, chatId);
    return { ok: true };
  });

  app.delete('/api/ai/telegram/bind', async (req) => {
    await unbindTelegram(req.user.id);
    return { ok: true };
  });

  app.post('/api/ai/telegram/test', async (req) => {
    await sendTelegramTest(req.user.id);
    return { ok: true };
  });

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
    return { token, mcpUrl: `${config.publicUrl}/mcp`, mcpDirectUrl: `${config.publicUrl}/mcp/${token}` };
  });

  app.delete<IdParams>('/api/tokens/:id', async (req) => {
    await exec('DELETE FROM api_tokens WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    return { ok: true };
  });
}
