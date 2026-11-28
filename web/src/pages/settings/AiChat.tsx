import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Check, Copy, ExternalLink, RefreshCw, Send, Unlink, Zap } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../../api';
import type { AiConfigResponse } from '../../api';
import { copyText, toast, toastError } from '../../lib';
import { Section } from './ui';

export function AiChatPage() {
  const qc = useQueryClient();
  const cfg = useQuery({ queryKey: ['ai-config'], queryFn: () => api<AiConfigResponse>('/ai/config') });
  const data = cfg.data;

  // ---- 模型接入表单状态 ----
  const [kind, setKind] = useState<'openai' | 'anthropic'>('openai');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [filter, setFilter] = useState('');
  const [manualModel, setManualModel] = useState(false);
  const [inited, setInited] = useState(false);
  const [busy, setBusy] = useState<'' | 'models' | 'test' | 'save'>('');
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  // ---- Telegram 状态 ----
  const [tgToken, setTgToken] = useState('');
  const [tgProxy, setTgProxy] = useState('');
  const [tgInited, setTgInited] = useState(false);
  const [tgBusy, setTgBusy] = useState<'' | 'save' | 'clear' | 'code' | 'chat' | 'unbind' | 'test'>('');
  const [bindInfo, setBindInfo] = useState<{ code: string; botUsername: string | null; deepLink: string | null } | null>(null);
  const [chatIdInput, setChatIdInput] = useState('');

  useEffect(() => {
    if (!data || inited) return;
    if (data.provider) {
      setKind(data.provider.kind);
      setBaseUrl(data.provider.baseUrl);
      setModel(data.provider.model);
      setModels(data.provider.models || []);
      if (data.provider.model && !(data.provider.models || []).includes(data.provider.model)) {
        setManualModel((data.provider.models || []).length === 0);
      }
    }
    setInited(true);
  }, [data, inited]);

  useEffect(() => {
    if (!data || tgInited) return;
    setTgProxy(data.telegram.proxy || '');
    setTgInited(true);
  }, [data, tgInited]);

  // 展示绑定码期间自动轮询是否已在 Telegram 里点过 Start
  useEffect(() => {
    if (!bindInfo || data?.telegram.bound) return;
    const t = setInterval(() => void cfg.refetch(), 3000);
    return () => clearInterval(t);
  }, [bindInfo, data?.telegram.bound, cfg]);

  useEffect(() => {
    if (data?.telegram.bound && bindInfo) {
      setBindInfo(null);
      toast('Telegram 账号已绑定');
    }
  }, [data?.telegram.bound, bindInfo]);

  const filteredModels = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = q ? models.filter((m) => m.toLowerCase().includes(q)) : models;
    if (model && !list.includes(model)) return [model, ...list];
    return list;
  }, [models, filter, model]);

  async function fetchModels() {
    setBusy('models');
    setTestResult(null);
    try {
      const r = await api<{ models: string[] }>('/ai/models', {
        body: { kind, baseUrl: baseUrl.trim(), apiKey: apiKey.trim() || undefined },
      });
      setModels(r.models);
      setManualModel(false);
      if (r.models.length && (!model || !r.models.includes(model))) {
        setModel(r.models[0]);
      }
      toast(`已拉取 ${r.models.length} 个模型`);
    } catch (e: any) {
      setTestResult({ ok: false, text: e.message });
    } finally {
      setBusy('');
    }
  }

  async function testConnection() {
    if (!model.trim()) return toast('请先选择或填写对话模型', { kind: 'error' });
    setBusy('test');
    setTestResult(null);
    try {
      const r = await api<{ reply: string; ms: number }>('/ai/test', {
        body: { kind, baseUrl: baseUrl.trim(), apiKey: apiKey.trim() || undefined, model: model.trim() },
      });
      setTestResult({ ok: true, text: `连通正常（${r.ms} ms）：${r.reply}` });
    } catch (e: any) {
      setTestResult({ ok: false, text: e.message });
    } finally {
      setBusy('');
    }
  }

  async function saveProvider(e: FormEvent) {
    e.preventDefault();
    if (!model.trim()) return toast('请选择或填写对话模型', { kind: 'error' });
    setBusy('save');
    try {
      await api('/ai/config', {
        method: 'PUT',
        body: {
          kind,
          baseUrl: baseUrl.trim(),
          apiKey: apiKey.trim() || undefined,
          model: model.trim(),
          models,
        },
      });
      setApiKey('');
      await qc.invalidateQueries({ queryKey: ['ai-config'] });
      toast('AI 模型配置已保存');
    } catch (err) {
      toastError(err);
    } finally {
      setBusy('');
    }
  }

  async function saveTelegram(e: FormEvent) {
    e.preventDefault();
    setTgBusy('save');
    try {
      const st = await api<AiConfigResponse['telegram']>('/ai/telegram', {
        method: 'PUT',
        body: {
          ...(tgToken.trim() ? { token: tgToken.trim() } : {}),
          proxy: tgProxy.trim(),
        },
      });
      setTgToken('');
      await qc.invalidateQueries({ queryKey: ['ai-config'] });
      toast(st.running ? `@${st.botUsername || 'bot'} 已启动` : st.error || '已保存 Telegram 配置', {
        kind: st.error ? 'error' : 'info',
      });
    } catch (err) {
      toastError(err);
    } finally {
      setTgBusy('');
    }
  }

  async function clearTelegram() {
    if (!confirm('停用并清除 Telegram Bot Token？')) return;
    setTgBusy('clear');
    try {
      await api('/ai/telegram', { method: 'PUT', body: { clear: true, proxy: '' } });
      setTgToken('');
      setTgProxy('');
      setBindInfo(null);
      await qc.invalidateQueries({ queryKey: ['ai-config'] });
      toast('Telegram 机器人已停用');
    } catch (err) {
      toastError(err);
    } finally {
      setTgBusy('');
    }
  }

  async function genBindCode() {
    setTgBusy('code');
    try {
      const r = await api<{ code: string; botUsername: string | null; deepLink: string | null }>('/ai/telegram/bind-code', { method: 'POST' });
      setBindInfo(r);
    } catch (err) {
      toastError(err);
    } finally {
      setTgBusy('');
    }
  }

  async function manualBind(e: FormEvent) {
    e.preventDefault();
    if (!chatIdInput.trim()) return;
    setTgBusy('chat');
    try {
      await api('/ai/telegram/bind-chat', { body: { chatId: chatIdInput.trim() } });
      setChatIdInput('');
      await qc.invalidateQueries({ queryKey: ['ai-config'] });
      toast('已绑定 Telegram Chat ID');
    } catch (err) {
      toastError(err);
    } finally {
      setTgBusy('');
    }
  }

  async function unbind() {
    setTgBusy('unbind');
    try {
      await api('/ai/telegram/bind', { method: 'DELETE' });
      await qc.invalidateQueries({ queryKey: ['ai-config'] });
      toast('已解除绑定');
    } catch (err) {
      toastError(err);
    } finally {
      setTgBusy('');
    }
  }

  async function testTelegramMsg() {
    setTgBusy('test');
    try {
      await api('/ai/telegram/test', { method: 'POST' });
      toast('已发送测试消息到你的 Telegram');
    } catch (err) {
      toastError(err);
    } finally {
      setTgBusy('');
    }
  }

  const tg = data?.telegram;
  const tgStatusColor = !tg?.enabled ? 'var(--muted)' : tg.running ? '#1d9a5b' : 'var(--danger)';
  const tgStatusLabel = !tg?.enabled
    ? '未配置'
    : tg.running
      ? `运行中 · @${tg.botUsername || 'bot'}`
      : tg.error || '未连接';

  return (
    <>
      <Section
        id="ai-model"
        icon={Bot}
        defaultOpen
        title="AI 对话模型"
        summary={data?.provider?.model ? `${data.provider.kind === 'anthropic' ? 'Anthropic' : 'OpenAI'} · ${data.provider.model}` : '未配置'}
        hint="支持 OpenAI 兼容与 Anthropic 兼容两种接口。填写 Base URL 与 API Key 后可点击 /models 拉取模型列表。"
      >
        <form className="card" style={{ padding: 16, display: 'grid', gap: 14, minWidth: 0 }} onSubmit={saveProvider}>
          <div className="field">
            <span>模型接入方式</span>
            <div className="tabs" style={{ justifySelf: 'start', flexWrap: 'wrap' }}>
              <button
                type="button"
                className={kind === 'openai' ? 'active' : ''}
                onClick={() => {
                  setKind('openai');
                  setTestResult(null);
                }}
              >
                OpenAI 兼容
              </button>
              <button
                type="button"
                className={kind === 'anthropic' ? 'active' : ''}
                onClick={() => {
                  setKind('anthropic');
                  setTestResult(null);
                }}
              >
                Anthropic 兼容
              </button>
            </div>
            <div className="muted small">
              {kind === 'anthropic' ? '协议路径：/v1/messages 与 /v1/models' : '协议路径：/chat/completions 与 /models'}
            </div>
          </div>

          <div className="grid2">
            <label className="field">
              <span>Base URL</span>
              <input
                className="input"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder={kind === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'}
              />
            </label>
            <label className="field">
              <span>API Key</span>
              <input
                className="input"
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={data?.provider?.hasKey ? `已保存（${data.provider.keyHint}），留空不修改` : 'sk-...'}
              />
            </label>
          </div>

          <div className="field">
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span style={{ fontSize: 12, color: 'var(--muted)', fontWeight: 650 }}>
                对话模型 {models.length > 0 ? `（已拉取 ${models.length} 个）` : ''}
              </span>
              {models.length > 0 && (
                <button type="button" className="link-btn small" onClick={() => setManualModel(!manualModel)}>
                  {manualModel ? '改回下拉选择' : '手动输入模型名'}
                </button>
              )}
            </div>

            {models.length > 10 && !manualModel && (
              <input
                className="input"
                style={{ height: 32, marginBottom: 6 }}
                placeholder={`搜索筛选 ${models.length} 个模型…`}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            )}

            <div className="row">
              {models.length > 0 && !manualModel ? (
                <select className="select grow" value={model} onChange={(e) => setModel(e.target.value)} required>
                  {!model && <option value="">请选择一个模型…</option>}
                  {filteredModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  className="input grow"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  required
                  placeholder="填写模型 ID，或点击右侧拉取 /models"
                />
              )}
              <button type="button" className="btn" disabled={!!busy} onClick={fetchModels}>
                <RefreshCw size={14} className={busy === 'models' ? 'spin' : ''} /> 拉取模型 (/models)
              </button>
            </div>
          </div>

          {testResult && <div className={testResult.ok ? 'banner' : 'banner warn'}>{testResult.text}</div>}

          <div className="row" style={{ justifyContent: 'flex-end', gap: 10 }}>
            <button type="button" className="btn" disabled={!!busy || !model.trim()} onClick={testConnection}>
              <Zap size={14} /> {busy === 'test' ? '测试中…' : '测试连接'}
            </button>
            <button className="btn primary" disabled={!!busy}>
              <Check size={14} /> {busy === 'save' ? '保存中…' : '保存配置'}
            </button>
          </div>
        </form>
      </Section>

      <Section
        id="ai-telegram"
        icon={Send}
        defaultOpen
        title="Telegram 机器人对话"
        summary={tgStatusLabel}
        hint="配置并绑定后，可直接在 Telegram 里向机器人提问查信、总结验证码、归档或起草回复（发信前会弹出确认按钮）。"
      >
        <div className="card" style={{ padding: 18, display: 'grid', gap: 16 }}>
          <div className="row" style={{ paddingBottom: 12, borderBottom: '1px solid var(--line)' }}>
            <span className="dot" style={{ width: 10, height: 10, borderRadius: 0, background: tgStatusColor }} />
            <div className="grow">
              <div style={{ fontWeight: 700 }}>机器人运行状态</div>
              <div className="small" style={{ color: tg?.error ? 'var(--danger)' : 'var(--muted)' }}>{tgStatusLabel}</div>
            </div>
          </div>

          {tg?.canConfigure && (
            <form onSubmit={saveTelegram} style={{ display: 'grid', gap: 12, paddingBottom: 14, borderBottom: '1px solid var(--line)' }}>
              <div className="grid2">
                <label className="field">
                  <span>Bot Token（来自 @BotFather）</span>
                  <input
                    className="input"
                    type="password"
                    autoComplete="off"
                    value={tgToken}
                    onChange={(e) => setTgToken(e.target.value)}
                    placeholder={tg.tokenHint ? `已保存（${tg.tokenHint}），留空不修改` : '123456:ABC-DEF...'}
                  />
                </label>
                <label className="field">
                  <span>HTTP 代理（可选）</span>
                  <input
                    className="input"
                    value={tgProxy}
                    onChange={(e) => setTgProxy(e.target.value)}
                    placeholder="服务器可直连 Telegram 时留空"
                  />
                </label>
              </div>
              <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
                {tg.enabled && (
                  <button type="button" className="btn ghost danger" disabled={!!tgBusy} onClick={clearTelegram}>
                    停用机器人
                  </button>
                )}
                <button className="btn primary" disabled={!!tgBusy || (!tgToken.trim() && !tg.enabled)}>
                  {tgBusy === 'save' ? '连接中…' : '保存并启动'}
                </button>
              </div>
            </form>
          )}

          <div style={{ display: 'grid', gap: 12 }}>
            <div className="row">
              <div className="grow">
                <div style={{ fontWeight: 700 }}>账号绑定（安全白名单）</div>
                <div className="muted small">只有绑定的 Telegram 账号能通过机器人读取你的邮箱</div>
              </div>
              {tg?.bound ? (
                <div className="row">
                  <button type="button" className="btn sm" disabled={!!tgBusy || !tg.running} onClick={testTelegramMsg}>
                    发测试消息
                  </button>
                  <button type="button" className="btn sm danger" disabled={!!tgBusy} onClick={unbind}>
                    <Unlink size={14} /> 解绑
                  </button>
                </div>
              ) : (
                <button type="button" className="btn sm accent" disabled={!!tgBusy || !tg?.enabled} onClick={genBindCode}>
                  生成绑定链接
                </button>
              )}
            </div>

            {tg?.bound && (
              <div className="banner">
                已绑定：<b>{tg.bound.username || `Chat ${tg.bound.chatId}`}</b>
                <span className="muted">（Chat ID: {tg.bound.chatId}）</span>
              </div>
            )}

            {bindInfo && !tg?.bound && (
              <div style={{ display: 'grid', gap: 10, padding: 14, border: '1px solid var(--rule)', background: 'var(--page)' }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span>
                    绑定码（10 分钟有效）：<b style={{ fontSize: 18, letterSpacing: '0.08em' }}>{bindInfo.code}</b>
                  </span>
                  <button type="button" className="btn sm" onClick={() => copyText(`/start ${bindInfo.code}`, '已复制绑定指令')}>
                    <Copy size={13} /> 复制 /start 指令
                  </button>
                </div>
                {bindInfo.deepLink ? (
                  <div className="row">
                    <a className="btn primary sm" href={bindInfo.deepLink} target="_blank" rel="noopener noreferrer">
                      <ExternalLink size={14} /> 打开 Telegram 一键绑定
                    </a>
                    <span className="muted small">点开后在 Telegram 点击 Start 即可自动完成</span>
                  </div>
                ) : (
                  <div className="muted small">请在 Telegram 向机器人发送：<code>/start {bindInfo.code}</code></div>
                )}
              </div>
            )}

            {!tg?.bound && (
              <form className="row" onSubmit={manualBind}>
                <input
                  className="input grow"
                  placeholder="或直接输入你的 Telegram Chat ID（先给机器人发任意消息即可看到 ID）"
                  value={chatIdInput}
                  onChange={(e) => setChatIdInput(e.target.value)}
                />
                <button className="btn sm" disabled={!!tgBusy || !chatIdInput.trim()}>
                  绑定 Chat ID
                </button>
              </form>
            )}
          </div>
        </div>
      </Section>
    </>
  );
}
