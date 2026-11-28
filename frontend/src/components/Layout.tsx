import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import type { Session } from '../api';
import { useConfirm } from './feedback';
import { Icon, ROLE_LABEL } from './ui';

interface NavItem { to: string; label: string; icon: string; show: boolean }

export function Layout({ session, onSignOut, children }: { session: Session | null; onSignOut: () => void; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  const nav = useNavigate();
  const confirm = useConfirm();
  useEffect(() => setOpen(false), [loc.pathname]);
  const role = session?.user.role;

  const sections: { label: string; items: NavItem[] }[] = [
    { label: 'Workspace', items: [
      { to: '/overview', label: 'Overview', icon: 'overview', show: !!session },
      { to: '/batches', label: 'Batches', icon: 'batches', show: !!session },
    ] },
    { label: 'Policy & records', items: [
      { to: '/simulator', label: 'Policy simulator', icon: 'sliders', show: role === 'admin' || role === 'state_officer' },
      { to: '/admin', label: 'Corrections & revocation', icon: 'file', show: role === 'admin' },
    ] },
    { label: 'Public', items: [{ to: '/verify', label: 'Verify a certificate', icon: 'shield', show: true }] },
    { label: 'Developer', items: [{ to: '/observatory', label: 'Failure observatory', icon: 'activity', show: true }] },
  ];
  const current = sections.flatMap((s) => s.items).find((i) => loc.pathname.startsWith(i.to));
  const initials = session?.user.displayName.split(' ').filter(Boolean).slice(-2).map((w) => w[0]).join('').toUpperCase() ?? '';

  const signOut = async () => {
    const r = await confirm({ title: 'Sign out?', message: 'You will need to sign in again to manage batches.', confirmLabel: 'Sign out' });
    if (r.ok) { onSignOut(); nav('/verify'); }
  };

  return (
    <div className={`shell${open ? ' nav-open' : ''}`}>
      <aside className="sidebar" aria-label="Main navigation">
        <div className="sidebar-brand">
          <div className="brand-mark" aria-hidden="true">A</div>
          <div><span className="brand-name">AlgoHire</span><span className="brand-sub">Skills certification</span></div>
        </div>
        <nav className="nav">
          {sections.map((s) => {
            const items = s.items.filter((i) => i.show);
            if (!items.length) return null;
            return (
              <div className="nav-section" key={s.label}>
                <div className="nav-label">{s.label}</div>
                {items.map((i) => <NavLink key={i.to} to={i.to}><Icon name={i.icon} />{i.label}</NavLink>)}
              </div>
            );
          })}
        </nav>
        <div className="sidebar-foot">{session ? `Signed in as ${session.user.username}` : 'Public access'}</div>
      </aside>
      <div className="scrim" onClick={() => setOpen(false)} />
      <div className="main-col">
        <header className="topbar">
          <button className="icon-btn menu-btn" aria-label="Open navigation" onClick={() => setOpen(true)}><Icon name="menu" /></button>
          <span className="topbar-title">{current?.label ?? 'AlgoHire'}</span>
          <div className="spacer" />
          {session ? (
            <div className="user-chip">
              <div className="avatar" aria-hidden="true">{initials}</div>
              <div className="user-meta">
                <div className="n">{session.user.displayName}</div>
                <div className="r">{ROLE_LABEL[session.user.role] ?? session.user.role}{session.user.district ? ` · ${session.user.district}` : ''}</div>
              </div>
              <button className="btn btn-ghost btn-sm" onClick={signOut}><Icon name="logout" size={14} />Sign out</button>
            </div>
          ) : (
            <NavLink className="btn btn-secondary btn-sm" to="/login"><Icon name="user" size={14} />Staff sign in</NavLink>
          )}
        </header>
        <main className="content">{children}</main>
      </div>
    </div>
  );
}
