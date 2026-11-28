/**
 * [INPUT]: depends on react, react-router-dom, @tanstack/react-query, lucide-react, api/lib, pages
 * [OUTPUT]: exports App root, useUser, useSite, useAccounts, useSaveSettings
 * [POS]: top-level router shell, global SSE listener, and permanent priority alert banner stack in web/src
 * [PROTOCOL]: Update this header on change, then check GEMINI.md
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BellRing, Copy, ExternalLink, Mail as MailIcon, MessageSquare, Palette, Settings as SettingsIcon, X } from 'lucide-react';
import { createContext, useContext, useEffect, useState } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { ALERT_REASON_LABELS, ApiError, api } from './api';
import type { Account, AlertReasonCode, SiteInfo, User } from './api';
import './alerts.css';
import { applyAppearance, copyText, dismissToast, toast, useToasts } from './lib';
import { AppearanceDialog } from './components/AppearanceDialog';
import { Admin } from './pages/Admin';
import { AlertsPage } from './pages/Alerts';
import { ChatPage } from './pages/Chat';
import { Login } from './pages/Login';
import { MailPage } from './pages/Mail';
import { Settings } from './pages/Settings';
import { Setup } from './pages/Setup';

const UserContext = createContext<User>(null!);
export const useUser = () => useContext(UserContext);

/** 登录页和外壳都要用的站点状态；setup 为 true 表示还没有完成首次安装 */
const useAuthStatus = () =>
  useQuery({ queryKey: ['auth-status'], queryFn: () => api<{ site: SiteInfo; setup?: boolean }>('/auth/status'), staleTime: 5 * 60_000 });

/** 站点外观（名称、Logo 等），登录前后都需要 */
export function useSite(): SiteInfo | undefined {
  const status = useAuthStatus();
  const site = status.data?.site;
  useEffect(() => {
    if (!site) return;
    document.title = site.name;
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (icon) icon.href = site.hasLogo ? '/api/site/logo' : '/logo.svg';
  }, [site?.name, site?.hasLogo]);
  return site;
}

export const useAccounts = () => useQuery({ queryKey: ['accounts'], queryFn: () => api<Account[]>('/accounts') });

export function useSaveSettings() {
  const qc = useQueryClient();
  return async (patch: Record<string, unknown>) => {
    const user = await api<User>('/me', { method: 'PATCH', body: patch });
    qc.setQueryData(['me'], user);
    return user;
  };
}

function Toasts() {
  const toasts = useToasts();
  return (
    <div className="toasts" role="status">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          <span>{t.text}</span>
          {t.action && (
            <button
              onClick={() => {
                t.action!.run();
                dismissToast(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

interface LivePriorityBanner {
  id: number;
  kind: string;
  messageId: number | null;
  reasons: AlertReasonCode[];
  title: string;
  sender: string;
  snippet: string;
  code: string | null;
}

function playAlertChime() {
  try {
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const now = ctx.currentTime;
    [880, 1174.66].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.06, now + i * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.11 + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.11);
      osc.stop(now + i * 0.11 + 0.24);
    });
  } catch {}
}

/** 订阅服务端事件：数据有变就让对应查询失效，强提醒常驻弹窗 */
function useServerEvents(onPriorityAlert: (b: LivePriorityBanner) => void) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  useEffect(() => {
    const es = new EventSource('/api/events');
    const desktop = (title: string, body: string) => {
      if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
        new Notification(title, { body, icon: '/logo.svg' });
      }
    };
    es.onmessage = (e) => {
      const ev = JSON.parse(e.data);
      if (ev.type === 'mail') {
        qc.invalidateQueries({ queryKey: ['messages'] });
        qc.invalidateQueries({ queryKey: ['accounts'] });
      } else if (ev.type === 'accounts') {
        qc.invalidateQueries({ queryKey: ['accounts'] });
      } else if (ev.type === 'outbox') {
        qc.invalidateQueries({ queryKey: ['outbox'] });
      } else if (ev.type === 'alerts') {
        qc.invalidateQueries({ queryKey: ['alerts'] });
        qc.invalidateQueries({ queryKey: ['alerts-summary'] });
      } else if (ev.type === 'priority-alert' && ev.alert) {
        const a = ev.alert;
        onPriorityAlert({
          id: a.id,
          kind: a.kind,
          messageId: a.messageId,
          reasons: a.reasons || [],
          title: a.title,
          sender: a.sender,
          snippet: a.snippet,
          code: a.code,
        });
        if (a.sound) playAlertChime();
        const tag = (a.reasons || []).map((r: AlertReasonCode) => ALERT_REASON_LABELS[r] || r).join(' / ');
        desktop(a.code ? `验证码 ${a.code} · ${a.title}` : `[${tag}] ${a.title}`, a.sender);
        qc.invalidateQueries({ queryKey: ['alerts'] });
        qc.invalidateQueries({ queryKey: ['alerts-summary'] });
      } else if (ev.type === 'new-mail' && ev.code) {
        toast(`验证码 ${ev.code} · ${ev.from}`, { ms: 30_000, action: { label: '复制', run: () => copyText(ev.code) } });
        desktop(`验证码 ${ev.code}`, `${ev.from} · ${ev.subject}`);
      } else if (ev.type === 'new-mail') {
        toast(`${ev.from}：${ev.subject || '(无主题)'}`, {
          ms: 8000,
          action: { label: '打开', run: () => navigate(`/mail?open=${ev.id}`) },
        });
        desktop(ev.from, ev.subject);
      }
    };
    return () => es.close();
  }, [qc, navigate, onPriorityAlert]);
}

function PriorityBannerStack({
  banners,
  onAck,
  onOpen,
}: {
  banners: LivePriorityBanner[];
  onAck: (id: number) => void;
  onOpen: (b: LivePriorityBanner) => void;
}) {
  if (!banners.length) return null;
  return (
    <div className="alert-stack" role="alert">
      {banners.map((b) => (
        <div key={b.id} className="alert-banner">
          <div className="alert-banner-top">
            <BellRing size={15} style={{ color: 'var(--accent)' }} />
            {b.reasons.map((r) => (
              <span key={r} className="chip accent">
                {ALERT_REASON_LABELS[r] || r}
              </span>
            ))}
            <div className="grow" />
            <button className="icon-btn" style={{ width: 26, height: 26 }} aria-label="确认强提醒" onClick={() => onAck(b.id)}>
              <X size={15} />
            </button>
          </div>
          <div className="alert-banner-title">{b.title || '(无主题)'}</div>
          <div className="alert-banner-meta">{b.sender}</div>
          {b.code && (
            <button type="button" className="alert-banner-code" onClick={() => copyText(b.code!, '已复制验证码')}>
              <span>{b.code}</span>
              <Copy size={15} />
            </button>
          )}
          <div className="alert-banner-actions">
            {b.messageId && (
              <button type="button" className="btn sm" onClick={() => onOpen(b)}>
                <ExternalLink size={13} /> 打开邮件
              </button>
            )}
            <button type="button" className="btn sm primary" onClick={() => onAck(b.id)}>
              知道了
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

function Shell({ user }: { user: User }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [banners, setBanners] = useState<LivePriorityBanner[]>([]);
  const pushBanner = useState(() => (b: LivePriorityBanner) => setBanners((prev) => [b, ...prev.filter((x) => x.id !== b.id)].slice(0, 4)))[0];

  useServerEvents(pushBanner);
  const { data: accounts } = useAccounts();
  const alertSummary = useQuery({ queryKey: ['alerts-summary'], queryFn: () => api<{ unread: number }>('/alerts/summary') });
  const unread = (accounts || []).flatMap((a) => a.folders).filter((f) => f.role === 'inbox').reduce((n, f) => n + f.unread, 0);
  const alertUnread = alertSummary.data?.unread ?? 0;

  useEffect(() => {
    if (alertSummary.data && alertSummary.data.unread === 0) setBanners([]);
  }, [alertSummary.data]);

  const ackBanner = (id: number) => {
    setBanners((prev) => prev.filter((b) => b.id !== id));
    void api('/alerts/ack', { body: { ids: [id] } })
      .then(() => {
        qc.invalidateQueries({ queryKey: ['alerts'] });
        qc.invalidateQueries({ queryKey: ['alerts-summary'] });
      })
      .catch(() => {});
  };

  const openBanner = (b: LivePriorityBanner) => {
    ackBanner(b.id);
    navigate(b.messageId ? `/mail?open=${b.messageId}` : '/alerts');
  };

  const site = useSite();
  const location = useLocation();
  const [look, setLook] = useState(false);
  const link = ({ isActive }: { isActive: boolean }) => `rail-btn${isActive ? ' active' : ''}`;

  return (
    <div className="app">
      <nav className="rail">
        <NavLink to="/mail" className="rail-brand" title={site?.name}>
          <img className="rail-logo" src={site?.hasLogo ? '/api/site/logo' : '/logo.svg'} alt="" />
          <b className="truncate">{site?.name || 'Orbox'}</b>
          {site?.subtitle && <span className="truncate">{site.subtitle}</span>}
        </NavLink>
        <NavLink to="/mail" className={link} title="邮件">
          <MailIcon size={18} />
          <span>邮件</span>
          {unread > 0 && <span className="badge">{unread > 99 ? '99+' : unread}</span>}
        </NavLink>
        <NavLink to="/chat" className={link} title="AI 对话">
          <MessageSquare size={18} />
          <span>AI 对话</span>
        </NavLink>
        <NavLink to="/alerts" className={link} title="强提醒">
          <BellRing size={18} />
          <span>强提醒</span>
          {alertUnread > 0 && <span className="badge">{alertUnread > 99 ? '99+' : alertUnread}</span>}
        </NavLink>
        <NavLink to="/settings/mailboxes" className={() => link({ isActive: location.pathname.startsWith('/settings') || (!!user.adminPath && location.pathname.startsWith(`/${user.adminPath}`)) })} title="设置">
          <SettingsIcon size={18} />
          <span>设置</span>
        </NavLink>
        <div className="rail-spacer" />
        <button className={`rail-btn rail-tool${look ? ' active' : ''}`} title="外观设置" aria-label="外观设置" onClick={() => setLook(true)}>
          <Palette size={18} />
          <span className="only-mobile">外观</span>
        </button>
      </nav>
      <main className="main">
        <Routes>
          <Route path="/mail" element={<MailPage />} />
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/alerts" element={<AlertsPage />} />
          <Route path="/settings/:section?" element={<Settings />} />
          {user.adminPath && <Route path={`/${user.adminPath}/:section?`} element={<Admin />} />}
          <Route path="*" element={<Navigate to="/mail" replace />} />
        </Routes>
      </main>
      <PriorityBannerStack banners={banners} onAck={ackBanner} onOpen={openBanner} />
      {look && <AppearanceDialog onClose={() => setLook(false)} />}
    </div>
  );
}

export function App() {
  const me = useQuery({
    queryKey: ['me'],
    // 503 是首次安装还没完成，由下面的安装向导接手
    queryFn: () => api<User>('/me').catch((e) => (e instanceof ApiError && (e.status === 401 || e.status === 503) ? null : Promise.reject(e))),
    staleTime: Infinity,
  });
  const user = me.data;
  const siteAccent = useSite()?.accent;
  const needSetup = !!useAuthStatus().data?.setup;

  useEffect(() => {
    if (!user) return;
    applyAppearance(user.settings, siteAccent);
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyAppearance(user.settings, siteAccent);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [user, siteAccent]);

  if (needSetup)
    return (
      <>
        <Setup />
        <Toasts />
      </>
    );
  if (me.isLoading) return <div className="empty" style={{ height: '100dvh' }}>正在加载…</div>;
  return (
    <>
      {user ? (
        <UserContext.Provider value={user}>
          <Shell user={user} />
        </UserContext.Provider>
      ) : me.isError ? (
        <div className="empty">
          无法连接服务器
          <button className="btn" onClick={() => me.refetch()}>
            重试
          </button>
        </div>
      ) : (
        <Login />
      )}
      <Toasts />
    </>
  );
}
