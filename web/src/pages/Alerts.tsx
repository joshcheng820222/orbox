/**
 * [INPUT]: depends on react, @tanstack/react-query, lucide-react icons, api types, App hooks, lib utilities, alerts.css
 * [OUTPUT]: exports AlertsPage workspace component (/alerts) with multi-webhook channel management and per-webhook test
 * [POS]: standalone priority alerts feed and rule/channel/webhook configuration console in web/src/pages
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing, Check, CheckCheck, Copy, ExternalLink, Plus, RotateCcw, Save, Send, SlidersHorizontal, Trash2, Webhook, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { dismissAlertBanners } from '../App';
import { api, ALERT_REASON_LABELS, WEBHOOK_FILTERABLE_REASONS } from '../api';
import type {
  AlertConfig,
  AlertReasonCode,
  AlertSummary,
  AlertTestResult,
  AlertsResponse,
  PriorityAlertItem,
  WebhookAuthType,
  WebhookDeliveryStatus,
  WebhookTarget,
  WebhookTargetPayload,
} from '../api';
import '../alerts.css';
import { copyText, fullDate, shortDate, toast, toastError } from '../lib';

function ChipEditor({
  items,
  placeholder,
  addLabel = '添加',
  onChange,
}: {
  items: string[];
  placeholder: string;
  addLabel?: string;
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const parts = draft
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parts.length) return;
    onChange([...new Set([...items, ...parts])]);
    setDraft('');
  };
  return (
    <div className="chip-box">
      <div className="row">
        <input
          className="input grow"
          placeholder={placeholder}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
        />
        <button type="button" className="btn sm" onClick={add} disabled={!draft.trim()}>
          <Plus size={14} /> {addLabel}
        </button>
      </div>
      {items.length > 0 && (
        <div className="chip-list">
          {items.map((item) => (
            <span key={item} className="chip-rm">
              <span>{item}</span>
              <button type="button" aria-label={`移除 ${item}`} onClick={() => onChange(items.filter((x) => x !== item))}>
                <X size={13} />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

interface WebhookDraft {
  secret?: string;
  clearSecret?: boolean;
  customReasons?: boolean;
}

const MAX_WEBHOOKS = 20;

function createWebhookTarget(index: number): WebhookTarget {
  const id =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `wh_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`
      : `wh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  return {
    id,
    name: `Webhook ${index + 1}`,
    url: '',
    enabled: true,
    authType: 'bearer',
    hasSecret: false,
    reasons: [],
    lastStatus: null,
  };
}

function buildWebhookPayload(w: WebhookTarget, draft?: WebhookDraft): WebhookTargetPayload {
  const payload: WebhookTargetPayload = {
    id: w.id,
    name: w.name,
    url: w.url,
    enabled: w.enabled,
    authType: w.authType,
    reasons: w.reasons,
  };
  if (w.authType === 'header') {
    payload.headerName = w.headerName || 'X-Webhook-Secret';
  }
  if (w.authType !== 'none') {
    if (draft?.clearSecret) {
      payload.clearSecret = true;
    } else if (draft?.secret && draft.secret.trim()) {
      payload.secret = draft.secret.trim();
    }
  }
  return payload;
}

function countActiveRules(cfg: AlertConfig): number {
  return [
    cfg.rules.attachment.enabled,
    cfg.rules.svip.enabled,
    cfg.rules.billing.enabled,
    cfg.rules.subjectFuzzy.enabled,
    cfg.rules.otp.enabled,
    cfg.rules.replyToMe.enabled,
    cfg.rules.security.enabled,
    cfg.rules.travel.enabled,
    cfg.rules.accountError.enabled,
  ].filter(Boolean).length;
}

export function AlertsPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'rules' ? 'rules' : 'feed';
  const [filter, setFilter] = useState<'unread' | 'all'>('unread');

  const data = useQuery({
    queryKey: ['alerts', filter],
    queryFn: () => api<AlertsResponse>(`/alerts?status=${filter}&limit=80`),
  });

  const [cfg, setCfg] = useState<AlertConfig | null>(null);
  const [webhookDrafts, setWebhookDrafts] = useState<Record<string, WebhookDraft>>({});
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testingWebhookIds, setTestingWebhookIds] = useState<Set<string>>(() => new Set());
  const [ackingIds, setAckingIds] = useState<Set<number>>(() => new Set());
  const [ackingAll, setAckingAll] = useState(false);
  const [fuzzyInput, setFuzzyInput] = useState('');
  const [fuzzyRes, setFuzzyRes] = useState<{ hit: boolean; matched: string[] } | null>(null);
  const [notifPerm, setNotifPerm] = useState<string>(() => ('Notification' in window ? Notification.permission : 'unsupported'));

  useEffect(() => {
    if (data.data?.config && !dirty) {
      setCfg(data.data.config);
      setWebhookDrafts({});
    }
  }, [data.data?.config, dirty]);

  useEffect(() => {
    const q = fuzzyInput.trim();
    if (!q || !cfg?.rules.subjectFuzzy.patterns.length) {
      setFuzzyRes(null);
      return;
    }
    const timer = setTimeout(() => {
      void api<{ hit: boolean; matched: string[] }>('/alerts/fuzzy-check', {
        body: { subject: q, patterns: cfg.rules.subjectFuzzy.patterns },
      })
        .then(setFuzzyRes)
        .catch(() => setFuzzyRes(null));
    }, 180);
    return () => clearTimeout(timer);
  }, [fuzzyInput, cfg?.rules.subjectFuzzy.patterns]);

  const setTab = (next: 'feed' | 'rules') => {
    const p = new URLSearchParams(params);
    next === 'rules' ? p.set('tab', 'rules') : p.delete('tab');
    setParams(p);
  };

  const patchCfg = (updater: (prev: AlertConfig) => AlertConfig) => {
    setCfg((prev) => (prev ? updater(prev) : prev));
    setDirty(true);
  };

  const patchWebhook = (id: string, updater: (prev: WebhookTarget) => WebhookTarget) => {
    patchCfg((prev) => ({
      ...prev,
      webhooks: prev.webhooks.map((w) => (w.id === id ? updater(w) : w)),
    }));
  };

  const patchWebhookDraft = (id: string, patch: Partial<WebhookDraft>, markDirty = true) => {
    setWebhookDrafts((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
    if (markDirty) setDirty(true);
  };

  function addWebhook() {
    if (!cfg || cfg.webhooks.length >= MAX_WEBHOOKS) return;
    const item = createWebhookTarget(cfg.webhooks.length);
    patchCfg((prev) => ({ ...prev, webhooks: [...prev.webhooks, item] }));
  }

  function removeWebhook(id: string) {
    patchCfg((prev) => ({ ...prev, webhooks: prev.webhooks.filter((w) => w.id !== id) }));
    setWebhookDrafts((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  function toggleWebhookReason(w: WebhookTarget, reason: AlertReasonCode) {
    const exists = w.reasons.includes(reason);
    const nextReasons = exists ? w.reasons.filter((r) => r !== reason) : [...w.reasons, reason];
    patchWebhook(w.id, (prev) => ({ ...prev, reasons: nextReasons }));
  }

  async function saveConfig() {
    if (!cfg) return;
    setSaving(true);
    try {
      const payload = {
        ...cfg,
        webhooks: cfg.webhooks.map((w) => buildWebhookPayload(w, webhookDrafts[w.id])),
      };
      const res = await api<{ ok: boolean; config: AlertConfig }>('/alerts/config', { method: 'PUT', body: payload });
      setCfg(res.config);
      setWebhookDrafts({});
      setDirty(false);
      qc.invalidateQueries({ queryKey: ['alerts'] });
      qc.invalidateQueries({ queryKey: ['me'] });
      toast('强提醒规则与通道已保存');
    } catch (e) {
      toastError(e);
    } finally {
      setSaving(false);
    }
  }

  async function testOneWebhook(w: WebhookTarget) {
    if (testingWebhookIds.has(w.id)) return;
    setTestingWebhookIds((prev) => new Set(prev).add(w.id));
    try {
      const status = await api<WebhookDeliveryStatus>('/alerts/webhooks/test', {
        body: {
          webhookId: w.id,
          webhook: buildWebhookPayload(w, webhookDrafts[w.id]),
        },
      });
      setCfg((prev) =>
        prev
          ? {
              ...prev,
              webhooks: prev.webhooks.map((item) => (item.id === w.id ? { ...item, lastStatus: status } : item)),
            }
          : prev,
      );
      qc.invalidateQueries({ queryKey: ['alerts'] });
      if (status.ok) {
        toast(`Webhook「${w.name || w.id}」测试成功（HTTP ${status.statusCode ?? 200}，${status.attempts} 次尝试）`);
      } else {
        toast(`Webhook「${w.name || w.id}」测试失败：${status.error || '未知错误'}`, { kind: 'error', ms: 6000 });
      }
    } catch (e) {
      toastError(e);
    } finally {
      setTestingWebhookIds((prev) => {
        const next = new Set(prev);
        next.delete(w.id);
        return next;
      });
    }
  }

  async function runTest() {
    setTesting(true);
    try {
      const body = cfg
        ? {
            config: {
              ...cfg,
              webhooks: cfg.webhooks.map((w) => buildWebhookPayload(w, webhookDrafts[w.id])),
            },
          }
        : {};
      const res = await api<AlertTestResult>('/alerts/test', { body });
      qc.invalidateQueries({ queryKey: ['alerts'] });
      qc.invalidateQueries({ queryKey: ['alerts-summary'] });
      const parts = [
        res.web ? '网页已弹窗' : '网页未开启',
        res.telegram.sent ? `TG 已推送（${res.telegram.detail}）` : `TG 未推（${res.telegram.detail}）`,
        res.mcp.queued ? (res.mcp.wakeSent ? 'MCP 已入队并唤醒' : 'MCP 已入队') : 'MCP 未开启',
      ];
      if (res.webhooks?.length) {
        const okCount = res.webhooks.filter((w) => w.ok).length;
        parts.push(`Webhook ${okCount}/${res.webhooks.length} 成功`);
      }
      toast(`测试已发出：${parts.join(' · ')}`, { ms: 6000 });
    } catch (e) {
      toastError(e);
    } finally {
      setTesting(false);
    }
  }

  async function ack(payload: { ids?: number[]; all?: boolean }) {
    let targetIds: number[] = [];
    if (payload.all) {
      if (ackingAll) return;
      setAckingAll(true);
    } else {
      targetIds = (payload.ids || []).filter((id) => !ackingIds.has(id));
      if (!targetIds.length) return;
      setAckingIds((prev) => {
        const next = new Set(prev);
        for (const id of targetIds) next.add(id);
        return next;
      });
    }

    dismissAlertBanners({ ids: targetIds.length ? targetIds : payload.ids, all: payload.all });
    const prevUnread = qc.getQueryData<AlertsResponse>(['alerts', 'unread']);
    const prevAll = qc.getQueryData<AlertsResponse>(['alerts', 'all']);
    const prevSummary = qc.getQueryData<AlertSummary>(['alerts-summary']);
    const nowIso = new Date().toISOString();

    if (payload.all) {
      qc.setQueryData<AlertsResponse>(['alerts', 'unread'], (old) => (old ? { ...old, unread: 0, items: [] } : old));
      qc.setQueryData<AlertsResponse>(['alerts', 'all'], (old) =>
        old
          ? {
              ...old,
              unread: 0,
              items: old.items.map((x) => (x.status === 'unread' ? { ...x, status: 'acked' as const, ackedAt: nowIso } : x)),
            }
          : old,
      );
      qc.setQueryData<AlertSummary>(['alerts-summary'], (old) => (old ? { ...old, unread: 0, unreadIds: [] } : old));
    } else {
      const dead = new Set(targetIds);
      qc.setQueryData<AlertsResponse>(['alerts', 'unread'], (old) => {
        if (!old) return old;
        const removed = old.items.filter((x) => dead.has(x.id) && x.status === 'unread').length;
        return { ...old, unread: Math.max(0, old.unread - removed), items: old.items.filter((x) => !dead.has(x.id)) };
      });
      qc.setQueryData<AlertsResponse>(['alerts', 'all'], (old) => {
        if (!old) return old;
        const removed = old.items.filter((x) => dead.has(x.id) && x.status === 'unread').length;
        return {
          ...old,
          unread: Math.max(0, old.unread - removed),
          items: old.items.map((x) => (dead.has(x.id) ? { ...x, status: 'acked' as const, ackedAt: nowIso } : x)),
        };
      });
      qc.setQueryData<AlertSummary>(['alerts-summary'], (old) => {
        if (!old) return old;
        const removed = old.unreadIds.filter((x) => dead.has(x)).length;
        return {
          ...old,
          unread: Math.max(0, old.unread - removed),
          unreadIds: old.unreadIds.filter((x) => !dead.has(x)),
        };
      });
    }

    try {
      const res = await api<AlertSummary & { ok: boolean; count: number }>('/alerts/ack', {
        body: payload.all ? { all: true } : { ids: targetIds },
      });
      qc.setQueryData<AlertSummary>(['alerts-summary'], {
        unread: res.unread,
        unreadIds: res.unreadIds,
        maxId: res.maxId,
      });
      qc.invalidateQueries({ queryKey: ['alerts'] });
    } catch (e) {
      if (prevUnread !== undefined) qc.setQueryData(['alerts', 'unread'], prevUnread);
      if (prevAll !== undefined) qc.setQueryData(['alerts', 'all'], prevAll);
      if (prevSummary !== undefined) qc.setQueryData(['alerts-summary'], prevSummary);
      toastError(e);
      qc.invalidateQueries({ queryKey: ['alerts'] });
      qc.invalidateQueries({ queryKey: ['alerts-summary'] });
    } finally {
      if (payload.all) {
        setAckingAll(false);
      } else {
        setAckingIds((prev) => {
          const next = new Set(prev);
          for (const id of targetIds) next.delete(id);
          return next;
        });
      }
    }
  }

  async function readAndAck(item: PriorityAlertItem) {
    if (ackingIds.has(item.id) || ackingAll) return;
    setAckingIds((prev) => new Set(prev).add(item.id));
    dismissAlertBanners({ ids: [item.id], messageIds: item.messageId ? [item.messageId] : undefined });
    let flagError = '';
    try {
      if (item.messageId) {
        try {
          await api('/messages/flags', { body: { ids: [item.messageId], seen: true } });
        } catch (e: any) {
          flagError = e?.message || '同步已读状态失败';
        }
      }
      const res = await api<AlertSummary & { ok: boolean; count: number }>('/alerts/ack', { body: { ids: [item.id] } });
      qc.setQueryData<AlertSummary>(['alerts-summary'], {
        unread: res.unread,
        unreadIds: res.unreadIds,
        maxId: res.maxId,
      });
      qc.invalidateQueries({ queryKey: ['alerts'] });
      qc.invalidateQueries({ queryKey: ['messages'] });
      qc.invalidateQueries({ queryKey: ['accounts'] });
      if (flagError) toast(`强提醒已确认，但邮件已读同步失败：${flagError}`, { kind: 'error', ms: 6000 });
      else toast('已标为已读并确认');
    } catch (e) {
      toastError(e);
      qc.invalidateQueries({ queryKey: ['alerts'] });
      qc.invalidateQueries({ queryKey: ['alerts-summary'] });
    } finally {
      setAckingIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  }

  async function askBrowserNotify() {
    if (!('Notification' in window)) return;
    const res = await Notification.requestPermission();
    setNotifPerm(res);
    toast(res === 'granted' ? '已开启系统桌面强提醒权限' : '浏览器未授予通知权限');
  }

  const unread = data.data?.unread ?? 0;
  const items = data.data?.items ?? [];
  const tg = data.data?.telegram;
  const activeRuleCount = useMemo(() => (cfg ? countActiveRules(cfg) : 0), [cfg]);
  const enabledWebhookCount = useMemo(() => (cfg ? cfg.webhooks.filter((w) => w.enabled).length : 0), [cfg]);

  return (
    <div className="alerts-layout">
      <aside className="alerts-side">
        <button className="side-hero" onClick={() => setTab('feed')} title="查看待处理强提醒">
          <b className={unread ? '' : 'zero'}>{unread > 99 ? '99+' : unread}</b>
          <span>
            待处理强提醒
            <em>{unread ? '点击查看命中记录' : '当前全部已处理'}</em>
          </span>
        </button>

        <button className={`side-item${tab === 'feed' ? ' active' : ''}`} onClick={() => setTab('feed')}>
          <BellRing size={16} />
          提醒动态
          {unread > 0 && <span className="count">{unread}</span>}
        </button>
        <button className={`side-item${tab === 'rules' ? ' active' : ''}`} onClick={() => setTab('rules')}>
          <SlidersHorizontal size={16} />
          规则与通道
          {cfg && <span className="count">{activeRuleCount}</span>}
        </button>

        <div className="alerts-side-foot">
          <div className="alerts-ch-status">
            <span className={`chip${cfg?.channels.web ? ' accent' : ''}`}>网页{cfg?.channels.web ? '开' : '关'}</span>
            <span className={`chip${cfg?.channels.telegram && tg?.bound ? ' accent' : ''}`}>
              TG {cfg?.channels.telegram ? (tg?.bound ? '就绪' : '待绑') : '关'}
            </span>
            <span className={`chip${cfg?.channels.mcp ? ' accent' : ''}`}>MCP{cfg?.channels.mcp ? '开' : '关'}</span>
            <span className={`chip${cfg?.channels.webhook && enabledWebhookCount > 0 ? ' accent' : ''}`}>
              Webhook {cfg?.channels.webhook ? `${enabledWebhookCount}条` : '关'}
            </span>
          </div>
          <button className="btn sm block" onClick={runTest} disabled={testing}>
            <Send size={14} /> {testing ? '正在推送…' : '发送测试提醒'}
          </button>
        </div>
      </aside>

      <div className="alerts-main">
        <div className="alerts-mobile-bar only-mobile">
          <button className={`btn sm${tab === 'feed' ? ' primary' : ' ghost'}`} onClick={() => setTab('feed')}>
            动态 {unread > 0 ? `(${unread})` : ''}
          </button>
          <button className={`btn sm${tab === 'rules' ? ' primary' : ' ghost'}`} onClick={() => setTab('rules')}>
            规则与通道
          </button>
          <div className="grow" />
          <button className="btn sm" onClick={runTest} disabled={testing}>
            {testing ? '发送中' : '测试'}
          </button>
        </div>

        <div className="alerts-scroll">
          <div className="alerts-inner">
            {tab === 'feed' ? (
              <>
                <div className="alerts-head">
                  <h1>强提醒动态</h1>
                  <div className="alerts-tabs">
                    <button className={`alerts-tab${filter === 'unread' ? ' active' : ''}`} onClick={() => setFilter('unread')}>
                      待处理 ({unread})
                    </button>
                    <button className={`alerts-tab${filter === 'all' ? ' active' : ''}`} onClick={() => setFilter('all')}>
                      全部记录
                    </button>
                  </div>
                  {unread > 0 && (
                    <button className="btn sm" disabled={ackingAll} onClick={() => ack({ all: true })}>
                      <CheckCheck size={14} /> 全部标为已处理
                    </button>
                  )}
                </div>

                {data.isLoading ? (
                  <div className="muted">正在加载…</div>
                ) : !items.length ? (
                  <div className="empty" style={{ height: 'auto', padding: '56px 20px' }}>
                    <BellRing size={28} />
                    <div>{filter === 'unread' ? '目前没有待处理的强提醒' : '还没有命中过强提醒记录'}</div>
                    <button className="btn sm" onClick={() => setTab('rules')}>
                      去配置触发规则与通道
                    </button>
                  </div>
                ) : (
                  <div className="alert-feed">
                    {items.map((item) => (
                      <div key={item.id} className={`alert-item${item.status === 'unread' ? ' unread' : ''}`}>
                        <div className="alert-item-main">
                          <div className="alert-item-top">
                            <span className="alert-acct">
                              <i style={{ background: item.accountColor }} />
                              {item.accountName}
                            </span>
                            {item.reasons.map((r) => (
                              <span key={r} className={`chip${item.status === 'unread' ? ' accent' : ''}`}>
                                {ALERT_REASON_LABELS[r] || r}
                              </span>
                            ))}
                            {item.channels?.webhook && (
                              <span className="chip" title="已通过 Webhook 通道推送">
                                Webhook
                              </span>
                            )}
                            <span className="muted small" title={fullDate(item.createdAt)}>
                              {shortDate(item.createdAt)}
                            </span>
                          </div>
                          <div className="alert-title">{item.title || '(无主题)'}</div>
                          <div className="alert-item-top small muted">
                            <span>{item.sender}</span>
                            {item.code && (
                              <button
                                type="button"
                                className="chip accent"
                                style={{ border: 0, cursor: 'pointer', fontWeight: 750 }}
                                onClick={() => copyText(item.code!, '已复制验证码')}
                              >
                                <Copy size={12} /> 验证码 {item.code}
                              </button>
                            )}
                          </div>
                          {item.snippet && <div className="alert-snippet">{item.snippet}</div>}
                        </div>
                        <div className="alert-actions">
                          {item.messageId && (
                            <button className="btn sm" onClick={() => navigate(`/mail?open=${item.messageId}`)}>
                              <ExternalLink size={13} /> 打开
                            </button>
                          )}
                          {item.status === 'unread' && item.messageId && (
                            <button className="btn sm" disabled={ackingAll || ackingIds.has(item.id)} onClick={() => readAndAck(item)}>
                              已读并确认
                            </button>
                          )}
                          {item.status === 'unread' ? (
                            <button className="btn sm primary" disabled={ackingAll || ackingIds.has(item.id)} onClick={() => ack({ ids: [item.id] })}>
                              <Check size={13} /> 确认
                            </button>
                          ) : (
                            <span className="chip">已处理</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : cfg ? (
              <>
                <div className="alerts-head">
                  <h1>规则与通道</h1>
                  <label className="row small" title="总开关">
                    <span>启用强提醒</span>
                    <span className="switch">
                      <input type="checkbox" checked={cfg.enabled} onChange={(e) => patchCfg((p) => ({ ...p, enabled: e.target.checked }))} />
                      <i />
                    </span>
                  </label>
                  <button className="btn sm" onClick={runTest} disabled={testing}>
                    <Send size={14} /> {testing ? '发送中…' : '测试强提醒'}
                  </button>
                  <button className={`btn sm${dirty ? ' accent' : ' primary'}`} onClick={saveConfig} disabled={saving}>
                    <Save size={14} /> {saving ? '保存中…' : '保存规则与通道'}
                  </button>
                </div>

                {/* 一、通知通道 */}
                <section className="alert-section">
                  <div className="alert-section-title">
                    <span>一、通知出口（命中后同时推送到勾选的通道）</span>
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>网页 Orbox 强通知</b>
                        <small>页面内弹出不自动消失的常驻强提醒卡（支持验证码一键复制），并在后台时推送系统桌面通知</small>
                      </div>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.channels.web}
                          onChange={(e) => patchCfg((p) => ({ ...p, channels: { ...p.channels, web: e.target.checked } }))}
                        />
                        <i />
                      </span>
                    </div>
                    {cfg.channels.web && (
                      <div className="row" style={{ flexWrap: 'wrap' }}>
                        <label className="row small">
                          <input
                            type="checkbox"
                            checked={cfg.channels.webSound}
                            onChange={(e) => patchCfg((p) => ({ ...p, channels: { ...p.channels, webSound: e.target.checked } }))}
                          />
                          命中时播放清脆提示音
                        </label>
                        {notifPerm !== 'granted' && notifPerm !== 'unsupported' && (
                          <button type="button" className="btn sm" onClick={askBrowserNotify}>
                            授予浏览器系统通知权限
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>Telegram 机器人直推</b>
                        <small>
                          {tg?.enabled
                            ? tg.bound
                              ? `已连通 @${tg.botUsername || 'bot'}：命中后发送带 [标为已读 / 归档 / 确认] 按钮的卡片`
                              : `Bot (@${tg.botUsername || '已启用'}) 尚未绑定你的 Chat ID，先去「设置 → AI 与机器人」完成绑定`
                            : '尚未配置 Telegram Bot Token，请先到「设置 → AI 与机器人」配置'}
                        </small>
                      </div>
                      <Link className="btn sm ghost" to="/settings/ai">
                        Bot 设置
                      </Link>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.channels.telegram}
                          onChange={(e) => patchCfg((p) => ({ ...p, channels: { ...p.channels, telegram: e.target.checked } }))}
                        />
                        <i />
                      </span>
                    </div>
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>MCP 强通知</b>
                        <small>
                          外部 AI 调用任意 MCP 工具时在结果顶部置顶注入未确认强提醒，开放 list_priority_alerts / ack_priority_alerts 工具及 SSE 通知流
                        </small>
                      </div>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.channels.mcp}
                          onChange={(e) => patchCfg((p) => ({ ...p, channels: { ...p.channels, mcp: e.target.checked } }))}
                        />
                        <i />
                      </span>
                    </div>
                    {cfg.channels.mcp && (
                      <label className="field">
                        <span>可选：外部 Agent 唤醒地址（如 OpenClaw / dsh-im 入口，留空则仅走 MCP 拉取与 SSE）</span>
                        <input
                          className="input"
                          placeholder="https://example.com/hook/orbox"
                          value={cfg.channels.mcpWakeUrl}
                          onChange={(e) => patchCfg((p) => ({ ...p, channels: { ...p.channels, mcpWakeUrl: e.target.value } }))}
                        />
                      </label>
                    )}
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>Webhook 推送</b>
                        <small>
                          并发推送至外部 AI 助理（如 OpenMausBot）或自定义 HTTP 接口，支持鉴权、HMAC 签名与自动重试（当前已启用 {enabledWebhookCount} / {cfg.webhooks.length} 条）
                        </small>
                      </div>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.channels.webhook}
                          onChange={(e) => patchCfg((p) => ({ ...p, channels: { ...p.channels, webhook: e.target.checked } }))}
                        />
                        <i />
                      </span>
                    </div>
                  </div>
                </section>

                {/* Webhook 通道管理 */}
                <section className="alert-section">
                  <div className="alert-section-title">
                    <span className="row" style={{ gap: 8 }}>
                      <Webhook size={15} />
                      <span>Webhook 通道</span>
                      <span className="muted small">
                        {cfg.webhooks.length} / {MAX_WEBHOOKS}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="btn sm"
                      onClick={addWebhook}
                      disabled={cfg.webhooks.length >= MAX_WEBHOOKS}
                    >
                      <Plus size={14} /> 添加 Webhook
                    </button>
                  </div>

                  {!cfg.webhooks.length ? (
                    <div className="webhook-empty">
                      <div className="muted small">
                        尚未配置任何 Webhook 通道。点击「添加 Webhook」可接入 OpenMausBot Webhook 或其他 HTTP 回调服务。
                      </div>
                    </div>
                  ) : (
                    <div className="webhook-list">
                      {cfg.webhooks.map((w, idx) => {
                        const draft = webhookDrafts[w.id] || {};
                        const isCustomReasons = draft.customReasons ?? w.reasons.length > 0;
                        const isTesting = testingWebhookIds.has(w.id);
                        const secretPlaceholder =
                          w.hasSecret && !draft.clearSecret
                            ? `已保存密钥（${w.secretHint || '****'}），留空保持不变`
                            : w.authType === 'hmac'
                              ? '输入用于计算 HMAC-SHA256 签名的密钥'
                              : '输入鉴权 Token 或密钥';

                        return (
                          <div key={w.id} className="webhook-card">
                            <div className="webhook-card-head">
                              <span className="webhook-idx">#{String(idx + 1).padStart(2, '0')}</span>
                              <input
                                className="input grow"
                                placeholder="通道名称（如 小也）"
                                maxLength={80}
                                value={w.name}
                                onChange={(e) => patchWebhook(w.id, (prev) => ({ ...prev, name: e.target.value }))}
                              />
                              <label className="row small" title="启用此通道">
                                <span>{w.enabled ? '启用' : '停用'}</span>
                                <span className="switch">
                                  <input
                                    type="checkbox"
                                    checked={w.enabled}
                                    onChange={(e) => patchWebhook(w.id, (prev) => ({ ...prev, enabled: e.target.checked }))}
                                  />
                                  <i />
                                </span>
                              </label>
                              <button
                                type="button"
                                className="btn sm ghost danger"
                                title="删除该 Webhook"
                                onClick={() => removeWebhook(w.id)}
                              >
                                <Trash2 size={14} /> 删除
                              </button>
                            </div>

                            <div className="webhook-grid">
                              <label className="field">
                                <span>Webhook URL</span>
                                <input
                                  className="input"
                                  placeholder="https://example.com/webhook/orbox"
                                  maxLength={500}
                                  value={w.url}
                                  onChange={(e) => patchWebhook(w.id, (prev) => ({ ...prev, url: e.target.value }))}
                                />
                              </label>

                              <label className="field">
                                <span>鉴权方式</span>
                                <select
                                  className="select"
                                  value={w.authType}
                                  onChange={(e) => {
                                    const nextAuth = e.target.value as WebhookAuthType;
                                    patchWebhook(w.id, (prev) => ({
                                      ...prev,
                                      authType: nextAuth,
                                      ...(nextAuth === 'header' && !prev.headerName ? { headerName: 'X-Webhook-Secret' } : {}),
                                    }));
                                    if (nextAuth === 'none') {
                                      patchWebhookDraft(w.id, { secret: '', clearSecret: false }, false);
                                    }
                                  }}
                                >
                                  <option value="none">无鉴权</option>
                                  <option value="bearer">Bearer Token（兼容 OpenMausBot）</option>
                                  <option value="header">自定义请求头</option>
                                  <option value="hmac">HMAC-SHA256 签名</option>
                                </select>
                              </label>
                            </div>

                            {w.authType !== 'none' && (
                              <div className={w.authType === 'header' ? 'webhook-grid' : ''}>
                                {w.authType === 'header' && (
                                  <label className="field">
                                    <span>自定义请求头名称</span>
                                    <input
                                      className="input"
                                      placeholder="X-Webhook-Secret"
                                      maxLength={64}
                                      value={w.headerName ?? 'X-Webhook-Secret'}
                                      onChange={(e) => patchWebhook(w.id, (prev) => ({ ...prev, headerName: e.target.value }))}
                                    />
                                  </label>
                                )}

                                <div className="field">
                                  <span>{w.authType === 'hmac' ? '签名密钥（Secret）' : '鉴权密钥 / Token'}</span>
                                  <div className="row">
                                    <input
                                      type="password"
                                      autoComplete="new-password"
                                      className="input grow"
                                      placeholder={secretPlaceholder}
                                      disabled={!!draft.clearSecret}
                                      value={draft.secret ?? ''}
                                      onChange={(e) => patchWebhookDraft(w.id, { secret: e.target.value, clearSecret: false })}
                                    />
                                    {w.hasSecret &&
                                      (draft.clearSecret ? (
                                        <button
                                          type="button"
                                          className="btn sm"
                                          onClick={() => patchWebhookDraft(w.id, { clearSecret: false })}
                                        >
                                          <RotateCcw size={13} /> 撤销清除
                                        </button>
                                      ) : (
                                        <button
                                          type="button"
                                          className="btn sm ghost danger"
                                          onClick={() => patchWebhookDraft(w.id, { secret: '', clearSecret: true })}
                                        >
                                          清除密钥
                                        </button>
                                      ))}
                                  </div>
                                  {draft.clearSecret && (
                                    <small className="muted">保存后将清空已存储密钥，或点击「撤销清除」保留原密钥。</small>
                                  )}
                                </div>
                              </div>
                            )}

                            <div className="field">
                              <span>推送筛选</span>
                              <div className="mode-pills">
                                <button
                                  type="button"
                                  className={`mode-pill${!isCustomReasons ? ' on' : ''}`}
                                  onClick={() => {
                                    patchWebhook(w.id, (prev) => ({ ...prev, reasons: [] }));
                                    patchWebhookDraft(w.id, { customReasons: false });
                                  }}
                                >
                                  全部重要邮件
                                </button>
                                <button
                                  type="button"
                                  className={`mode-pill${isCustomReasons ? ' on' : ''}`}
                                  onClick={() => patchWebhookDraft(w.id, { customReasons: true })}
                                >
                                  仅指定规则类型
                                </button>
                              </div>
                              {isCustomReasons && (
                                <div className="webhook-reasons">
                                  {WEBHOOK_FILTERABLE_REASONS.map((reason) => {
                                    const active = w.reasons.includes(reason);
                                    return (
                                      <button
                                        key={reason}
                                        type="button"
                                        className={`webhook-reason-chip${active ? ' on' : ''}`}
                                        onClick={() => toggleWebhookReason(w, reason)}
                                      >
                                        {ALERT_REASON_LABELS[reason]}
                                      </button>
                                    );
                                  })}
                                  {!w.reasons.length && (
                                    <span className="muted small" style={{ alignSelf: 'center' }}>
                                      未勾选任何规则时默认推送全部重要邮件
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>

                            <div className="webhook-foot">
                              <div className="webhook-status">
                                {w.lastStatus ? (
                                  <>
                                    <span className={`chip${w.lastStatus.ok ? ' accent' : ' danger'}`}>
                                      {w.lastStatus.ok ? '推送成功' : '推送失败'}
                                    </span>
                                    <span className="small muted">
                                      {w.lastStatus.statusCode ? `HTTP ${w.lastStatus.statusCode}` : w.lastStatus.error || '请求异常'}
                                      {w.lastStatus.error && w.lastStatus.statusCode ? ` · ${w.lastStatus.error}` : ''}
                                      {` · ${w.lastStatus.attempts} 次尝试`}
                                      {w.lastStatus.durationMs !== undefined ? ` · ${w.lastStatus.durationMs}ms` : ''}
                                      {` · `}
                                      <span title={fullDate(w.lastStatus.at)}>{shortDate(w.lastStatus.at)}</span>
                                    </span>
                                  </>
                                ) : (
                                  <span className="small muted">尚未推送</span>
                                )}
                              </div>
                              <button
                                type="button"
                                className="btn sm"
                                onClick={() => testOneWebhook(w)}
                                disabled={isTesting || !w.url.trim()}
                              >
                                <Send size={13} /> {isTesting ? '测试中…' : '一键测试'}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>

                {/* 二、触发规则 */}
                <section className="alert-section">
                  <div className="alert-section-title">
                    <span>二、触发规则（命中任一条即触发强提醒）</span>
                    <span className="muted small">已启用 {activeRuleCount} / 9</span>
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>1. 含有附件的邮件</b>
                        <small>可过滤签名档里的公司 Logo 等内联小图，仅对正式文件触发</small>
                      </div>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.rules.attachment.enabled}
                          onChange={(e) =>
                            patchCfg((p) => ({ ...p, rules: { ...p.rules, attachment: { ...p.rules.attachment, enabled: e.target.checked } } }))
                          }
                        />
                        <i />
                      </span>
                    </div>
                    {cfg.rules.attachment.enabled && (
                      <div className="mode-pills">
                        <label className={`mode-pill${cfg.rules.attachment.mode === 'docs' ? ' on' : ''}`}>
                          <input
                            type="radio"
                            name="att-mode"
                            checked={cfg.rules.attachment.mode === 'docs'}
                            onChange={() =>
                              patchCfg((p) => ({ ...p, rules: { ...p.rules, attachment: { ...p.rules.attachment, mode: 'docs' } } }))
                            }
                          />
                          仅正式文档 / 压缩包 / 发票（推荐）
                        </label>
                        <label className={`mode-pill${cfg.rules.attachment.mode === 'all' ? ' on' : ''}`}>
                          <input
                            type="radio"
                            name="att-mode"
                            checked={cfg.rules.attachment.mode === 'all'}
                            onChange={() =>
                              patchCfg((p) => ({ ...p, rules: { ...p.rules, attachment: { ...p.rules.attachment, mode: 'all' } } }))
                            }
                          />
                          所有附件
                        </label>
                      </div>
                    )}
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>2. SVIP 重点名单</b>
                        <small>支持完整邮箱、@域名（如 @stripe.com）或发件人名称，并与邮件右键「设为重点发件人」同步</small>
                      </div>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.rules.svip.enabled}
                          onChange={(e) =>
                            patchCfg((p) => ({ ...p, rules: { ...p.rules, svip: { ...p.rules.svip, enabled: e.target.checked } } }))
                          }
                        />
                        <i />
                      </span>
                    </div>
                    {cfg.rules.svip.enabled && (
                      <ChipEditor
                        items={cfg.rules.svip.list}
                        placeholder="输入邮箱或 @域名，回车添加（如 boss@company.com、@bank.com）"
                        onChange={(list) => patchCfg((p) => ({ ...p, rules: { ...p.rules, svip: { ...p.rules.svip, list } } }))}
                      />
                    )}
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>3. 账单与续费通知</b>
                        <small>内置识别账单、发票、扣款、续费、欠费、Invoice、Receipt、Payment due 及账单链接，也可追加补充词</small>
                      </div>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.rules.billing.enabled}
                          onChange={(e) =>
                            patchCfg((p) => ({ ...p, rules: { ...p.rules, billing: { ...p.rules.billing, enabled: e.target.checked } } }))
                          }
                        />
                        <i />
                      </span>
                    </div>
                    {cfg.rules.billing.enabled && (
                      <ChipEditor
                        items={cfg.rules.billing.customWords}
                        placeholder="可选：补充自己的账单关键词（如 对公转账、腾讯云费用），回车添加"
                        onChange={(customWords) =>
                          patchCfg((p) => ({ ...p, rules: { ...p.rules, billing: { ...p.rules.billing, customWords } } }))
                        }
                      />
                    )}
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>4. 特定标题（Fuzzy 模糊匹配）</b>
                        <small>自动忽略大小写、容忍英文拼写微差（如 invoce 命中 invoice）及多词跨距（如「合同 盖章」命中「关于合同请尽快盖章」）</small>
                      </div>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.rules.subjectFuzzy.enabled}
                          onChange={(e) =>
                            patchCfg((p) => ({ ...p, rules: { ...p.rules, subjectFuzzy: { ...p.rules.subjectFuzzy, enabled: e.target.checked } } }))
                          }
                        />
                        <i />
                      </span>
                    </div>
                    {cfg.rules.subjectFuzzy.enabled && (
                      <div className="rule-sub">
                        <ChipEditor
                          items={cfg.rules.subjectFuzzy.patterns}
                          placeholder="输入标题关键词短语（如 urgent invoice、合同 盖章），回车添加"
                          onChange={(patterns) =>
                            patchCfg((p) => ({ ...p, rules: { ...p.rules, subjectFuzzy: { ...p.rules.subjectFuzzy, patterns } } }))
                          }
                        />
                        <div className="fuzzy-tester">
                          <div className="row">
                            <input
                              className="input grow"
                              placeholder="模糊匹配试算：输入一条模拟邮件标题，实时测试是否命中上方关键词…"
                              value={fuzzyInput}
                              onChange={(e) => setFuzzyInput(e.target.value)}
                            />
                            {fuzzyRes && (
                              <span className={`chip${fuzzyRes.hit ? ' accent' : ''}`}>
                                {fuzzyRes.hit ? `命中：${fuzzyRes.matched.join('、')}` : '未命中'}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>5. 验证码 / 动态口令</b>
                        <small>自动提取的 4–8 位验证码或 OTP 一到来立即推送并支持一键复制</small>
                      </div>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.rules.otp.enabled}
                          onChange={(e) => patchCfg((p) => ({ ...p, rules: { ...p.rules, otp: { enabled: e.target.checked } } }))}
                        />
                        <i />
                      </span>
                    </div>
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>6. 我发出邮件的「本人回复」</b>
                        <small>当对方直接回复你曾发出的邮件线程时立即提醒，零名单维护</small>
                      </div>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.rules.replyToMe.enabled}
                          onChange={(e) => patchCfg((p) => ({ ...p, rules: { ...p.rules, replyToMe: { enabled: e.target.checked } } }))}
                        />
                        <i />
                      </span>
                    </div>
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>7. 账号与安全告警</b>
                        <small>命中异地/新设备登录、密码变更、2FA 告警或可疑钓鱼链接时立刻推送</small>
                      </div>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.rules.security.enabled}
                          onChange={(e) => patchCfg((p) => ({ ...p, rules: { ...p.rules, security: { enabled: e.target.checked } } }))}
                        />
                        <i />
                      </span>
                    </div>
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>8. 行程与出票动态</b>
                        <small>机票、高铁、酒店确认单或航变延误提醒</small>
                      </div>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.rules.travel.enabled}
                          onChange={(e) => patchCfg((p) => ({ ...p, rules: { ...p.rules, travel: { enabled: e.target.checked } } }))}
                        />
                        <i />
                      </span>
                    </div>
                  </div>

                  <div className="rule-row">
                    <div className="rule-row-head">
                      <div className="rule-row-title">
                        <b>9. 邮箱同步掉线告警</b>
                        <small>Gmail / Outlook OAuth 授权过期或 IMAP 连续断开超过 30 分钟后触发强提醒，避免偶发网络波动误报（同一邮箱 6 小时内不重复刷屏）</small>
                      </div>
                      <span className="switch">
                        <input
                          type="checkbox"
                          checked={cfg.rules.accountError.enabled}
                          onChange={(e) => patchCfg((p) => ({ ...p, rules: { ...p.rules, accountError: { enabled: e.target.checked } } }))}
                        />
                        <i />
                      </span>
                    </div>
                  </div>
                </section>

                {/* 三、静音排除黑名单 */}
                <section className="alert-section">
                  <div className="alert-section-title">
                    <span>三、静音排除黑名单（防误报兜底）</span>
                  </div>
                  <div className="rule-row" style={{ borderBottom: 0 }}>
                    <div className="rule-row-title">
                      <small>
                        命中以下发件人、@域名或关键词（例如已弃用不续费的 VPS 催缴、某银行广告账单）将一律静默，不触发任何强提醒；与邮件右键「不再推送这个发件人」同步。
                      </small>
                    </div>
                    <ChipEditor
                      items={cfg.muteList}
                      placeholder="输入发件人、@域名或排除关键词，回车添加"
                      onChange={(muteList) => patchCfg((p) => ({ ...p, muteList }))}
                    />
                  </div>
                </section>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
