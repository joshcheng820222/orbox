import { useQuery } from '@tanstack/react-query';
import { Copy, KeyRound, PlugZap, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { useUser } from '../../App';
import { api } from '../../api';
import { copyText, toastError } from '../../lib';
import { Section, Setting as Row } from './ui';

interface TokenRow {
  id: number;
  name: string;
  allow_send: number;
  last_used_at: string | null;
  created_at: string;
}

export function ConnectModule() {
  const user = useUser();
  return user.perms.mcp ? <ConnectInner /> : <div className="muted">管理员没有开放 MCP 外部连接权限。</div>;
}

function ConnectInner() {
  const tokens = useQuery({ queryKey: ['tokens'], queryFn: () => api<TokenRow[]>('/tokens') });
  const [name, setName] = useState('');
  const [allowSend, setAllowSend] = useState(true);
  const [created, setCreated] = useState<{ token: string; mcpUrl: string; mcpDirectUrl?: string } | null>(null);

  async function create(e: FormEvent) {
    e.preventDefault();
    try {
      setCreated(await api('/tokens', { body: { name: name || 'Grok Bot', allowSend } }));
      setName('');
      setAllowSend(true);
      tokens.refetch();
    } catch (err) {
      toastError(err);
    }
  }

  const snippet = created
    ? JSON.stringify({ mcpServers: { orbox: { type: 'http', url: created.mcpUrl, headers: { Authorization: `Bearer ${created.token}` } } } }, null, 2)
    : '';

  return (
    <Section
      id="ai-mcp"
      icon={PlugZap}
      defaultOpen
      title="外部 AI 连接（MCP）"
      summary={tokens.data?.length ? `${tokens.data.length} 个令牌` : '让 Grok Bot、Hermes、Claude Desktop 等使用 Orbox'}
      hint={'让 Grok Bot 等支持 MCP 的 AI 工具直接查邮件、读邮件、标记、归档、删除、起草或发送邮件。支持 Bearer Token、Basic Auth 或免 Header 专属地址三种方式连接。'}
    >
      <div className="card">
        {(tokens.data || []).map((t) => (
          <Row
            key={t.id}
            title={<><KeyRound size={14} style={{ verticalAlign: -2 }} /> {t.name}</>}
            hint={`${t.allow_send ? '可直接发信' : '只能起草，不能发信'} · ${t.last_used_at ? `最近使用 ${new Date(t.last_used_at).toLocaleString()}` : '尚未使用'}`}
          >
            <button className="icon-btn" title="撤销" onClick={() => confirm(`撤销「${t.name}」？使用它的 AI 工具将无法再连接。`) && api(`/tokens/${t.id}`, { method: 'DELETE' }).then(() => tokens.refetch())}>
              <Trash2 size={16} />
            </button>
          </Row>
        ))}
        <form className="setting" onSubmit={create}>
          <input className="input grow" placeholder="名称，例如 Grok Bot" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
          <label className="row small" title="开启后外部 AI 可以不经确认直接发出邮件">
            <input type="checkbox" checked={allowSend} onChange={(e) => setAllowSend(e.target.checked)} /> 允许直接发信
          </label>
          <button className="btn sm accent">生成令牌</button>
        </form>
      </div>
      {created && (
        <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && setCreated(null)}>
          <div className="dialog">
            <div className="row">
              <h2 className="grow">令牌已生成</h2>
              <button className="icon-btn" onClick={() => setCreated(null)}><X size={18} /></button>
            </div>
            <div className="banner warn">令牌只显示这一次，请现在复制保存。泄露后在这里撤销即可。</div>
            <label className="field">
              <span>标准 MCP 地址（带 Authorization: Bearer 或 Basic 头）</span>
              <div className="row"><input className="input grow" readOnly value={created.mcpUrl} /><button className="btn sm" onClick={() => copyText(created.mcpUrl, '已复制')}><Copy size={14} /></button></div>
            </label>
            {created.mcpDirectUrl && (
              <label className="field">
                <span>免 Header 专属地址（客户端无法填请求头时直接填这个 URL）</span>
                <div className="row"><input className="input grow" readOnly value={created.mcpDirectUrl} /><button className="btn sm" onClick={() => copyText(created.mcpDirectUrl!, '已复制')}><Copy size={14} /></button></div>
              </label>
            )}
            <label className="field">
              <span>令牌（Bearer Token）</span>
              <div className="row"><input className="input grow" readOnly value={created.token} /><button className="btn sm" onClick={() => copyText(created.token, '已复制')}><Copy size={14} /></button></div>
            </label>
            <label className="field">
              <span>通用 JSON 配置（HTTP 传输）</span>
              <pre className="code-block">{snippet}</pre>
            </label>
            <div className="dialog-foot">
              <button className="btn" onClick={() => copyText(snippet, '已复制配置')}><Copy size={14} /> 复制配置</button>
              <button className="btn primary" onClick={() => setCreated(null)}>完成</button>
            </div>
          </div>
        </div>
      )}
    </Section>
  );
}
