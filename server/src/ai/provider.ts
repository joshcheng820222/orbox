import { exec } from '../db.js';

// 双协议模型调用层：
// - openai: 兼容 OpenAI /chat/completions 与 /models
// - anthropic: 兼容 Anthropic /v1/messages 与 /v1/models

export type ProviderKind = 'openai' | 'anthropic';

export interface Target {
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  model: string;
  userId: number;
  task: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolStep {
  name: string;
  ok: boolean;
}

export interface Conversation {
  key: string;
  messages: unknown[];
}

export class AiError extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const stripThink = (s: string) => s.replace(/<think>[\s\S]*?<\/think>/g, '').trim();

export function openaiBase(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://api.openai.com/v1';
  const u = new URL(trimmed);
  if (u.pathname === '' || u.pathname === '/') {
    u.pathname = '/v1';
    return u.toString().replace(/\/+$/, '');
  }
  return trimmed;
}

export function anthropicRoot(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return 'https://api.anthropic.com';
  return trimmed.replace(/\/v1$/i, '');
}

async function recordUsage(t: Target, usage: { input?: number; output?: number } | null, failed = false) {
  await exec(
    `INSERT INTO ai_usage (user_id, day, task, model, calls, failures, input_tokens, output_tokens)
     VALUES (?, UTC_DATE(), ?, ?, 1, ?, ?, ?)
     ON DUPLICATE KEY UPDATE calls = calls + 1, failures = failures + VALUES(failures),
       input_tokens = input_tokens + VALUES(input_tokens), output_tokens = output_tokens + VALUES(output_tokens)`,
    [t.userId, t.task, t.model.slice(0, 100), +failed, usage?.input || 0, usage?.output || 0],
  ).catch(() => {});
}

// ---------------- 模型列表拉取 (/models) ----------------

function parseModelsPayload(data: any): string[] {
  const rawList = Array.isArray(data) ? data : data?.data || data?.models || [];
  const names = new Set<string>();
  for (const item of rawList) {
    const id = typeof item === 'string' ? item : item?.id || item?.name;
    if (typeof id === 'string' && id.trim()) names.add(id.trim());
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

export async function listModels(t: Pick<Target, 'kind' | 'baseUrl' | 'apiKey'>): Promise<string[]> {
  if (t.kind === 'anthropic') {
    const root = anthropicRoot(t.baseUrl);
    const url = `${root}/v1/models?limit=100`;
    const isCustom = root !== 'https://api.anthropic.com';
    const send = (useBearer: boolean) =>
      fetch(url, {
        headers: {
          'anthropic-version': '2023-06-01',
          ...(t.apiKey ? (useBearer ? { Authorization: `Bearer ${t.apiKey}` } : { 'x-api-key': t.apiKey }) : {}),
        },
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      }).catch((e: Error) => {
        throw new AiError(`无法连接模型服务：${e.message}`);
      });

    let res = await send(false);
    if (res.status === 401 && isCustom && t.apiKey) {
      res = await send(true);
    }
    const data: any = await res.json().catch(() => ({}));
    if (res.status === 401) throw new AiError('API Key 无效');
    if (!res.ok) throw new AiError(`这个服务不支持 /models 列表（HTTP ${res.status}），可在下方直接手动填写模型名`);
    return parseModelsPayload(data);
  }

  const baseUrl = openaiBase(t.baseUrl);
  const fetchOpenAI = (url: string) =>
    fetch(url, {
      headers: t.apiKey ? { Authorization: `Bearer ${t.apiKey}` } : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    }).catch((e: Error) => {
      throw new AiError(`无法连接模型服务：${e.message}`);
    });

  let res = await fetchOpenAI(`${baseUrl}/models`);
  const rawTrimmed = t.baseUrl.trim().replace(/\/+$/, '');
  if (res.status === 404 && rawTrimmed && !/\/v1$/i.test(rawTrimmed)) {
    const u = new URL(rawTrimmed);
    if (u.pathname && u.pathname !== '/') {
      res = await fetchOpenAI(`${rawTrimmed}/v1/models`);
    }
  }
  const data: any = await res.json().catch(() => ({}));
  if (res.status === 401) throw new AiError('API Key 无效');
  if (!res.ok) throw new AiError(`这个服务不支持 /models 列表（HTTP ${res.status}），可在下方直接手动填写模型名`);
  return parseModelsPayload(data);
}

// ---------------- OpenAI 兼容调用 ----------------

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
  reasoning_content?: string;
}

async function openaiChat(
  t: Target,
  messages: OpenAIMessage[],
  tools: ToolSpec[],
  maxTokens: number,
  overrideLimitKey?: 'max_tokens' | 'max_completion_tokens',
): Promise<OpenAIMessage> {
  const url = `${openaiBase(t.baseUrl)}/chat/completions`;
  const limitKey = overrideLimitKey || (/^(o\d|gpt-5)/i.test(t.model) ? 'max_completion_tokens' : 'max_tokens');
  const defs = tools.map((x) => ({
    type: 'function',
    function: { name: x.name, description: x.description, parameters: x.parameters },
  }));
  const payload = {
    model: t.model,
    messages,
    [limitKey]: maxTokens,
    ...(defs.length ? { tools: defs } : {}),
  };

  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(t.apiKey ? { Authorization: `Bearer ${t.apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      if (attempt < 2) {
        await sleep(1000 * 3 ** attempt);
        continue;
      }
      await recordUsage(t, null, true);
      throw new AiError(`无法连接模型服务：${(e as Error).message}`);
    }
    const data: any = await res.json().catch(() => ({}));
    if (res.ok) {
      const msg = data.choices?.[0]?.message as OpenAIMessage | undefined;
      await recordUsage(t, { input: data.usage?.prompt_tokens, output: data.usage?.completion_tokens });
      if (!msg) throw new AiError('模型服务没有返回内容');
      return msg;
    }
    const detail = data.error?.message || JSON.stringify(data).slice(0, 240);
    if (res.status === 400 && !overrideLimitKey && /max_tokens|max_completion_tokens/i.test(detail)) {
      const alt = limitKey === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens';
      return openaiChat(t, messages, tools, maxTokens, alt);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await sleep(1000 * 3 ** attempt);
      continue;
    }
    await recordUsage(t, null, true);
    if (res.status === 401) throw new AiError('API Key 无效');
    if (res.status === 404) throw new AiError(`接口地址或模型名不对（404）：${detail}`);
    throw new AiError(`模型服务返回 ${res.status}：${detail}`);
  }
}

// ---------------- Anthropic 兼容调用 ----------------

interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicBlock[];
}

interface AnthropicResponse {
  content: AnthropicBlock[];
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

async function anthropicChat(
  t: Target,
  system: string,
  messages: AnthropicMessage[],
  tools: ToolSpec[],
  maxTokens: number,
  useBearer = false,
): Promise<AnthropicResponse> {
  const root = anthropicRoot(t.baseUrl);
  const url = `${root}/v1/messages`;
  const isCustom = root !== 'https://api.anthropic.com';
  const defs = tools.map((x) => ({
    name: x.name,
    description: x.description,
    input_schema: x.parameters,
  }));
  const payload = {
    model: t.model,
    max_tokens: maxTokens,
    system,
    messages,
    ...(defs.length ? { tools: defs } : {}),
  };

  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          ...(t.apiKey ? (useBearer ? { Authorization: `Bearer ${t.apiKey}` } : { 'x-api-key': t.apiKey }) : {}),
        },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(120_000),
      });
    } catch (e) {
      if (attempt < 2) {
        await sleep(1000 * 3 ** attempt);
        continue;
      }
      await recordUsage(t, null, true);
      throw new AiError(`无法连接模型服务：${(e as Error).message}`);
    }
    const data: any = await res.json().catch(() => ({}));
    if (res.ok) {
      const resp = data as AnthropicResponse;
      await recordUsage(t, { input: resp.usage?.input_tokens, output: resp.usage?.output_tokens });
      if (resp.stop_reason === 'refusal') throw new AiError('模型拒绝处理这个请求');
      return resp;
    }
    if (res.status === 401 && isCustom && !useBearer && t.apiKey) {
      return anthropicChat(t, system, messages, tools, maxTokens, true);
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await sleep(1000 * 3 ** attempt);
      continue;
    }
    await recordUsage(t, null, true);
    const detail = data.error?.message || JSON.stringify(data).slice(0, 240);
    if (res.status === 401) throw new AiError('API Key 无效');
    if (res.status === 404) throw new AiError(`接口地址或模型名不对（404）：${detail}`);
    throw new AiError(`模型服务返回 ${res.status}：${detail}`);
  }
}

const anthropicText = (blocks: AnthropicBlock[]) =>
  blocks
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text!)
    .join('')
    .trim();

// ---------------- 连通性测试与多轮工具调用 ----------------

export async function testModel(t: Target): Promise<{ reply: string; ms: number }> {
  const started = Date.now();
  if (t.kind === 'anthropic') {
    const res = await anthropicChat(t, '只回答“连接正常”四个字。', [{ role: 'user', content: '测试连接' }], [], 256);
    const reply = stripThink(anthropicText(res.content || [])).slice(0, 60) || 'OK';
    return { reply, ms: Date.now() - started };
  }
  const msg = await openaiChat(
    t,
    [
      { role: 'system', content: '只回答“连接正常”四个字。' },
      { role: 'user', content: '测试连接' },
    ],
    [],
    256,
  );
  const reply = stripThink(msg.content || '').slice(0, 60) || 'OK';
  return { reply, ms: Date.now() - started };
}

const MAX_STEPS = 8;

export async function runTools(
  t: Target,
  conv: Conversation,
  system: string,
  userText: string,
  tools: ToolSpec[],
  run: (name: string, input: Record<string, unknown>) => Promise<string>,
): Promise<{ text: string; steps: ToolStep[] }> {
  const steps: ToolStep[] = [];

  if (t.kind === 'anthropic') {
    const messages = conv.messages as AnthropicMessage[];
    messages.push({ role: 'user', content: userText });
    for (let step = 0; step < MAX_STEPS; step++) {
      const res = await anthropicChat(t, system, messages, tools, 8192);
      const blocks = Array.isArray(res.content) ? res.content : [];
      messages.push({ role: 'assistant', content: blocks });
      if (res.stop_reason === 'pause_turn') continue;
      const calls = blocks.filter((b) => b.type === 'tool_use' && b.id && b.name);
      if (res.stop_reason !== 'tool_use' || !calls.length) {
        return { text: stripThink(anthropicText(blocks)), steps };
      }
      const results: AnthropicBlock[] = [];
      for (const call of calls) {
        try {
          const out = await run(call.name!, (call.input || {}) as Record<string, unknown>);
          steps.push({ name: call.name!, ok: true });
          results.push({ type: 'tool_result', tool_use_id: call.id!, content: out } as any);
        } catch (e) {
          steps.push({ name: call.name!, ok: false });
          results.push({ type: 'tool_result', tool_use_id: call.id!, content: `出错：${(e as Error).message}`, is_error: true } as any);
        }
      }
      messages.push({ role: 'user', content: results });
    }
    return { text: '调用步骤过多，先停在这里。你可以换个更具体的说法再试一次。', steps };
  }

  const messages = conv.messages as OpenAIMessage[];
  if (!messages.length) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: userText });

  for (let step = 0; step < MAX_STEPS; step++) {
    const msg = await openaiChat(t, messages, tools, 8000);
    messages.push({
      role: 'assistant',
      content: msg.content ?? null,
      ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}),
      ...(msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}),
    });
    if (!msg.tool_calls?.length) {
      return { text: stripThink(msg.content || ''), steps };
    }
    for (const call of msg.tool_calls) {
      let output: string;
      try {
        output = await run(call.function.name, JSON.parse(call.function.arguments || '{}'));
        steps.push({ name: call.function.name, ok: true });
      } catch (e) {
        steps.push({ name: call.function.name, ok: false });
        output = `出错：${(e as Error).message}`;
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
  }
  return { text: '调用步骤过多，先停在这里。你可以换个更具体的说法再试一次。', steps };
}
