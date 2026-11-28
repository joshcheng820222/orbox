import { Bot, Mail, PlugZap, Shield, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { NavLink, Navigate, useParams } from 'react-router-dom';
import { useUser } from '../App';
import { AiChatPage } from './settings/AiChat';
import { ConnectModule } from './settings/Connect';
import { GeneralPage } from './settings/General';
import { MailboxesPage } from './settings/Mailboxes';
import { SecurityPage } from './settings/Security';

const SECTIONS = [
  { id: 'mailboxes', label: '邮箱', icon: Mail, page: MailboxesPage },
  { id: 'ai', label: 'AI 与机器人', icon: Bot, page: AiChatPage },
  { id: 'mcp', label: 'MCP 连接', icon: PlugZap, page: ConnectModule },
  { id: 'security', label: '安全', icon: ShieldCheck, page: SecurityPage },
  { id: 'general', label: '通用', icon: SlidersHorizontal, page: GeneralPage },
];
const MOVED: Record<string, string> = { connect: 'mcp', appearance: 'general', account: 'general', notify: 'mailboxes', telegram: 'ai' };

export function Settings() {
  const user = useUser();
  const { section } = useParams();
  const current = SECTIONS.find((s) => s.id === section);
  if (!current) return <Navigate to={`/settings/${MOVED[section || ''] || 'mailboxes'}${location.search}`} replace />;
  const Page = current.page;
  return (
    <div className="settings-layout">
      <nav className="settings-nav">
        <h1>设置</h1>
        {SECTIONS.map((s) => (
          <NavLink key={s.id} to={`/settings/${s.id}`} className={({ isActive }) => `side-item${isActive ? ' active' : ''}`}>
            <s.icon size={16} />
            {s.label}
            {s.id === 'security' && !user.twoFactor && <span className="nav-dot" title="还没有开启两步验证" />}
          </NavLink>
        ))}
        {user.adminPath && (
          <NavLink to={`/${user.adminPath}`} className="side-item admin-link">
            <Shield size={16} />
            后台管理
          </NavLink>
        )}
      </nav>
      <div className="settings">
        <div className="settings-inner">
          <Page />
        </div>
      </div>
    </div>
  );
}
