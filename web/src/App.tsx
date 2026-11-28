import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Mail as MailIcon, MessageSquare, Palette, Settings as SettingsIcon, Webhook } from 'lucide-react';
import { createContext, useContext, useEffect, useState } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { ApiError, api } from './api';
import type { Account, SiteInfo, User } from './api';
import { applyAppearance, copyText, dismissToast, toast, useToasts } from './lib';
import { AppearanceDialog } from './components/AppearanceDialog';
import { Admin } from './pages/Admin';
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

/** 订阅服务端事件：数据有变就让对应查询失效，提醒和新邮件弹提示 */
function useServerEvents() {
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
      } else if (ev.type === 'new-mail' && ev.code) {
        // 验证码邮件：提示里直接给出验证码，一点即复制
        toast(`🔑 ${ev.code} · ${ev.from}`, { ms: 30_000, action: { label: '复制', run: () => copyText(ev.code) } });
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
  }, [qc, navigate]);
}

function Shell({ user }: { user: User }) {
  useServerEvents();
  const { data: accounts } = useAccounts();
  const unread = (accounts || []).flatMap((a) => a.folders).filter((f) => f.role === 'inbox').reduce((n, f) => n + f.unread, 0);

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
        <span className="rail-btn soon" title="事件外发 Webhook，即将推出">
          <Webhook size={18} />
          <span>Webhook</span>
          <small>即将推出</small>
        </span>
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
          <Route path="/settings/:section?" element={<Settings />} />
          {user.adminPath && <Route path={`/${user.adminPath}/:section?`} element={<Admin />} />}
          <Route path="*" element={<Navigate to="/mail" replace />} />
        </Routes>
      </main>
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
