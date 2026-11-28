import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Eraser, Send, Settings } from 'lucide-react';
import { Fragment, useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import type { AiConfigResponse, ChatTurnResponse, PendingMail } from '../api';
import '../chat.css';
import { toast, toastError } from '../lib';

interface Turn {
  role: 'user' | 'assistant';
  text: string;
  model?: string;
  steps?: { name: string; ok: boolean }[];
  pending?: (PendingMail & { state?: 'sent' | 'drafted' | 'dropped' })[];
}

const STORE = 'orbox.chat.turns';

const STARTERS = [
  '总结今天收件箱里需要处理的未读邮件',
  '帮我找一下最近收到的验证码',
  '查一下最近一周关于账单或续费的邮件',
  '列出所有已接入邮箱和当前状态',
];

function renderInline(text: string): ReactNode {
  const out: ReactNode[] = [];
  const re = /\*\*([^*\n]+)\*\*|`([^`\n]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push(text.slice(last, m.index));
    if (m[1] !== undefined) out.push(<b key={m.index}>{m[1]}</b>);
    else if (m[2] !== undefined) out.push(<code key={m.index}>{m[2]}</code>);
    else out.push(<a key={m.index} href={m[4]} target="_blank" rel="noopener noreferrer">{m[3]}</a>);
    last = m.index! + m[0].length;
  }
  out.push(text.slice(last));
  return out.map((n, i) => <Fragment key={i}>{n}</Fragment>);
}

function renderRich(text: string): ReactNode {
  const blocks: ReactNode[] = [];
  const parts = text.split(/```(?:\w+)?\n?([\s\S]*?)```/g);
  parts.forEach((part, idx) => {
    if (idx % 2 === 1) {
      blocks.push(
        <pre key={idx} className="code-block" style={{ margin: '8px 0' }}>
          {part.trimEnd()}
        </pre>,
      );
      return;
    }
    const lines = part.split('\n');
    let list: string[] = [];
    const flushList = (key: string) => {
      if (!list.length) return;
      blocks.push(
        <ul key={key} className="chat-list">
          {list.map((li, j) => (
            <li key={j}>{renderInline(li)}</li>
          ))}
        </ul>,
      );
      list = [];
    };
    lines.forEach((line, i) => {
      const m = line.match(/^\s*[-*•]\s+(.*)$/);
      if (m) {
        list.push(m[1]);
      } else {
        flushList(`${idx}-ul-${i}`);
        if (line.trim()) {
          blocks.push(
            <p key={`${idx}-p-${i}`} style={{ margin: '4px 0' }}>
              {renderInline(line)}
            </p>,
          );
        }
      }
    });
    flushList(`${idx}-ul-end`);
  });
  return blocks;
}

export function ChatPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const cfg = useQuery({ queryKey: ['ai-config'], queryFn: () => api<AiConfigResponse>('/ai/config') });
  const provider = cfg.data?.provider;
  const tg = cfg.data?.telegram;

  const [turns, setTurns] = useState<Turn[]>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(STORE) || '[]');
    } catch {
      return [];
    }
  });
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      sessionStorage.setItem(STORE, JSON.stringify(turns.slice(-50)));
    } catch {}
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
  }, [turns]);

  async function send(q: string) {
    const prompt = q.trim();
    if (!prompt || busy) return;
    setText('');
    setTurns((t) => [...t, { role: 'user', text: prompt }]);
    setBusy(true);
    try {
      const r = await api<ChatTurnResponse>('/ai/chat', { body: { text: prompt } });
      setTurns((t) => [
        ...t,
        { role: 'assistant', text: r.text, model: r.model, steps: r.steps, pending: r.pending },
      ]);
    } catch (e: any) {
      setTurns((t) => [...t, { role: 'assistant', text: `请求失败：${e.message}` }]);
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    await api('/ai/reset', { method: 'POST' }).catch(() => {});
    setTurns([]);
    toast('已开启新对话');
  }

  async function switchModel(next: string) {
    try {
      await api('/ai/model', { method: 'PATCH', body: { model: next } });
      await qc.invalidateQueries({ queryKey: ['ai-config'] });
      toast(`已切换模型：${next}`);
    } catch (err) {
      toastError(err);
    }
  }

  async function decide(turnIdx: number, id: string, verb: 'send' | 'draft' | 'drop') {
    try {
      await api(`/ai/pending/${id}/${verb}`, { method: 'POST' });
      const state = verb === 'send' ? 'sent' : verb === 'draft' ? 'drafted' : 'dropped';
      toast(verb === 'send' ? '邮件已发出' : verb === 'draft' ? '已存入草稿箱' : '已取消草稿');
      setTurns((t) =>
        t.map((x, i) =>
          i === turnIdx
            ? { ...x, pending: x.pending?.map((p) => (p.id === id ? { ...p, state } : p)) }
            : x,
        ),
      );
    } catch (err) {
      toastError(err);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send(text);
    }
  }

  const configured = !!provider?.model;
  const modelOptions = provider?.models?.length
    ? provider.models.includes(provider.model)
      ? provider.models
      : [provider.model, ...provider.models]
    : [];

  return (
    <div className="chat-layout">
      <aside className="chat-side">
        <div className="chat-model-box">
          <div className="small muted">{provider ? (provider.kind === 'anthropic' ? 'Anthropic 兼容' : 'OpenAI 兼容') : '未配置模型'}</div>
          <div className="chat-model-name truncate" title={provider?.model || ''}>
            {provider?.model || '请先配置'}
          </div>
          {modelOptions.length > 1 && (
            <select
              className="select"
              style={{ height: 32, marginTop: 8 }}
              value={provider!.model}
              onChange={(e) => void switchModel(e.target.value)}
            >
              {modelOptions.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          )}
          <Link to="/settings/ai" className="chat-cfg-link">
            <Settings size={13} /> 模型与机器人设置
          </Link>
        </div>

        <div className="lbl" style={{ padding: '14px 0 6px', fontSize: 12, color: 'var(--muted)', fontWeight: 650 }}>
          常用指令
        </div>
        {STARTERS.map((s) => (
          <button key={s} className="side-item" style={{ height: 'auto', padding: '8px 6px', lineHeight: 1.4 }} disabled={!configured || busy} onClick={() => void send(s)}>
            <span style={{ whiteSpace: 'normal' }}>{s}</span>
          </button>
        ))}

        <div className="chat-side-foot">
          <div className="small muted" style={{ marginBottom: 10 }}>
            Telegram：{tg?.running ? `@${tg.botUsername} 运行中` : tg?.enabled ? '未连接' : '未配置'}
            {tg?.bound ? ' · 已绑定' : ''}
          </div>
          <button className="btn block sm" disabled={!turns.length || busy} onClick={() => void reset()}>
            <Eraser size={14} /> 清空对话上下文
          </button>
        </div>
      </aside>

      <section className="chat-main">
        <div className="chat-mobile-bar only-mobile">
          <b className="truncate grow">{provider?.model || 'AI 对话'}</b>
          <button className="icon-btn" title="清空对话" onClick={() => void reset()}><Eraser size={17} /></button>
          <button className="icon-btn" title="AI 设置" onClick={() => navigate('/settings/ai')}><Settings size={17} /></button>
        </div>

        <div className="chat-scroll" ref={scroller}>
          <div className="chat-inner">
            {!configured && !cfg.isLoading ? (
              <div className="empty" style={{ minHeight: 360 }}>
                <Bot size={42} />
                <div style={{ fontWeight: 700, color: 'var(--ink)' }}>还没有配置 AI 对话模型</div>
                <div className="small muted">前往「设置 → AI 与机器人」选择 OpenAI 或 Anthropic 兼容接口，填写 Base URL、API Key 并拉取模型即可使用。</div>
                <Link to="/settings/ai" className="btn primary" style={{ textDecoration: 'none', marginTop: 6 }}>
                  前往配置 AI 模型
                </Link>
              </div>
            ) : !turns.length ? (
              <div className="chat-welcome">
                <h2>邮箱 AI 会话</h2>
                <p className="muted">
                  可直接用自然语言查询、汇总、标已读、归档、删除或起草邮件。起草的邮件会以确认卡片呈现在下方，只有你点击「确认发送」才会发出。
                </p>
                <div className="chat-starters">
                  {STARTERS.map((s) => (
                    <button key={s} className="btn sm" onClick={() => void send(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              turns.map((t, i) => (
                <div key={i} className={`chat-turn ${t.role}`}>
                  <div className="chat-turn-head">
                    <b>{t.role === 'user' ? '你' : 'Orbox AI'}</b>
                    {t.model && <span className="muted small">{t.model}</span>}
                    {t.steps?.length ? (
                      <div className="chat-tools">
                        {t.steps.map((s, j) => (
                          <span key={j} className={`chip${s.ok ? '' : ' danger'}`}>
                            {s.name}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <div className="chat-turn-body">{renderRich(t.text)}</div>
                  {t.pending?.map((p) => (
                    <div key={p.id} className="pending-mail">
                      <div className="small muted" style={{ fontWeight: 700 }}>待确认邮件</div>
                      <pre>{p.summary}</pre>
                      {p.state ? (
                        <div className="small" style={{ fontWeight: 700, color: 'var(--accent-ink)' }}>
                          {p.state === 'sent' ? '已发送' : p.state === 'drafted' ? '已存入草稿箱' : '已取消'}
                        </div>
                      ) : (
                        <div className="row">
                          <button className="btn accent sm" onClick={() => void decide(i, p.id, 'send')}>
                            确认发送
                          </button>
                          <button className="btn sm" onClick={() => void decide(i, p.id, 'draft')}>
                            存为草稿
                          </button>
                          <button className="btn ghost sm" onClick={() => void decide(i, p.id, 'drop')}>
                            取消
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ))
            )}
            {busy && (
              <div className="chat-turn assistant">
                <div className="chat-turn-head">
                  <b>Orbox AI</b>
                </div>
                <div className="muted small">正在查阅邮箱并思考…</div>
              </div>
            )}
          </div>
        </div>

        <form
          className="chat-compose"
          onSubmit={(e) => {
            e.preventDefault();
            void send(text);
          }}
        >
          <textarea
            className="textarea grow"
            rows={2}
            disabled={!configured || busy}
            placeholder={configured ? '问点什么，例如：今天有哪些验证码或账单邮件？按 Enter 发送，Shift+Enter 换行' : '请先到 设置 → AI 与机器人 配置模型'}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <button className="btn primary" disabled={!configured || busy || !text.trim()}>
            <Send size={15} /> 发送
          </button>
        </form>
      </section>
    </div>
  );
}
