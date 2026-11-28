import type { ButtonHTMLAttributes, ReactNode } from 'react';

/* ---------- Icons (inline SVG, 1.75 stroke) ---------- */
const PATHS: Record<string, string> = {
  overview: 'M3 3h7v9H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 16h7v5H3z',
  batches: 'M12 2 2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5',
  sliders: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM9 12l2 2 4-4',
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M9 15h6M9 11h2',
  activity: 'M22 12h-4l-3 9L9 3l-3 9H2',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
  menu: 'M3 6h18M3 12h18M3 18h18',
  upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
  check: 'M20 6 9 17l-5-5',
  checkCircle: 'M22 11.1V12a10 10 0 1 1-5.9-9.1M22 4 12 14l-3-3',
  x: 'M18 6 6 18M6 6l12 12',
  xCircle: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM15 9l-6 6M9 9l6 6',
  alert: 'M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0zM12 9v4M12 17h.01',
  info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 16v-4M12 8h.01',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.35-4.35',
  refresh: 'M23 4v6h-6M1 20v-6h6M3.5 9a9 9 0 0 1 14.9-3.4L23 10M1 14l4.6 4.4A9 9 0 0 0 20.5 15',
  external: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3',
  plus: 'M12 5v14M5 12h14',
  clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2',
  replace: 'M17 1l4 4-4 4M3 11V9a4 4 0 0 1 4-4h14M7 23l-4-4 4-4M21 13v2a4 4 0 0 1-4 4H3',
  lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4',
  user: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  arrowLeft: 'M19 12H5M12 19l-7-7 7-7',
  arrowRight: 'M5 12h14M12 5l7 7-7 7',
  zap: 'M13 2 3 14h9l-1 8 10-12h-9l1-8z',
  pause: 'M6 4h4v16H6zM14 4h4v16h-4z',
  play: 'M5 3l14 9-14 9V3z',
  qr: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h-3zM18 18h3v3h-3zM14 20h2M20 14h1',
};
export function Icon({ name, size = 16, className }: { name: keyof typeof PATHS | string; size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name] ?? ''} />
    </svg>
  );
}

/* ---------- Buttons ---------- */
type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-outline';
export function Button({ variant = 'secondary', size, loading, icon, children, className, disabled, ...rest }:
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm'; loading?: boolean; icon?: string }) {
  return (
    <button type="button" {...rest} disabled={disabled || loading}
      className={`btn btn-${variant}${size ? ` btn-${size}` : ''}${className ? ` ${className}` : ''}`}>
      {loading ? <span className="spinner" aria-hidden="true" /> : icon ? <Icon name={icon} size={size === 'sm' ? 14 : 15} /> : null}
      {children}
    </button>
  );
}

/* ---------- Badges ---------- */
export type Tone = 'success' | 'danger' | 'warning' | 'info' | 'neutral';
export function Badge({ tone = 'neutral', children, dot, title }: { tone?: Tone; children: ReactNode; dot?: boolean; title?: string }) {
  return <span className={`badge tone-${tone}`} title={title}>{dot && <span className="dot" />}{children}</span>;
}

const STATUS: Record<string, [Tone, string]> = {
  // batches
  draft: ['neutral', 'Draft'], pending_district: ['info', 'District review'], pending_state: ['info', 'State approval'],
  approved: ['success', 'Approved'], rejected: ['danger', 'Rejected'], returned: ['warning', 'Returned'],
  // certificates
  valid: ['success', 'Valid'], revoked: ['danger', 'Revoked'], replaced: ['warning', 'Replaced'], not_found: ['neutral', 'Not found'], invalid_format: ['neutral', 'Invalid ID'],
  // jobs / deliveries / webhooks / corrections
  pending: ['warning', 'Pending'], processing: ['info', 'Processing'], done: ['success', 'Done'], failed: ['danger', 'Failed'], delivered: ['success', 'Delivered'],
  // eligibility
  eligible: ['success', 'Eligible'], ineligible: ['danger', 'Ineligible'],
};
export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const [tone, text] = STATUS[status] ?? ['neutral', status.replace(/_/g, ' ')];
  return <Badge tone={tone} dot>{label ?? text}</Badge>;
}

/* ---------- Layout primitives ---------- */
export function PageHeader({ title, description, actions, crumb, meta }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; crumb?: ReactNode; meta?: ReactNode }) {
  return (
    <div className="page-header">
      <div style={{ minWidth: 0 }}>
        {crumb && <div className="crumb">{crumb}</div>}
        <h1>{title}</h1>
        {description && <p className="desc">{description}</p>}
        {meta && <div className="meta-line">{meta}</div>}
      </div>
      {actions && <div className="actions">{actions}</div>}
    </div>
  );
}

export function Card({ title, sub, actions, children, flush, footer, className, id }: { title?: ReactNode; sub?: ReactNode; actions?: ReactNode; children?: ReactNode; flush?: boolean; footer?: ReactNode; className?: string; id?: string }) {
  return (
    <section className={`card${className ? ` ${className}` : ''}`} id={id}>
      {(title || actions) && (
        <div className="card-head">
          <div style={{ minWidth: 0 }}>{title && <h2>{title}</h2>}{sub && <p className="sub">{sub}</p>}</div>
          {actions && <div className="row">{actions}</div>}
        </div>
      )}
      <div className={`card-body${flush ? ' flush' : ''}`}>{children}</div>
      {footer && <div className="card-foot">{footer}</div>}
    </section>
  );
}

export function Stat({ label, value, hint, tone }: { label: ReactNode; value: ReactNode; hint?: ReactNode; tone?: 'success' | 'danger' | 'warning' | 'accent' }) {
  return (
    <div className={`stat${tone ? ` stat-${tone}` : ''}`}>
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}

export function EmptyState({ icon = 'info', title, description, action }: { icon?: string; title: ReactNode; description?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="icon"><Icon name={icon} size={20} /></div>
      <div className="t">{title}</div>
      {description && <div className="d">{description}</div>}
      {action && <div className="a">{action}</div>}
    </div>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return <div className="loading-block" role="status"><span className="spinner" />{label}</div>;
}

export function Alert({ tone = 'info', title, children, inline, action }: { tone?: Tone; title?: ReactNode; children?: ReactNode; inline?: boolean; action?: ReactNode }) {
  const icon = tone === 'success' ? 'checkCircle' : tone === 'danger' ? 'xCircle' : tone === 'warning' ? 'alert' : 'info';
  return (
    <div className={`alert tone-${tone}${inline ? ' inline' : ''}`} role={tone === 'danger' ? 'alert' : 'status'}>
      <Icon name={icon} size={17} />
      <div style={{ flex: 1, color: 'var(--text)' }}>{title && <div className="title">{title}</div>}{children && <div>{children}</div>}</div>
      {action}
    </div>
  );
}

export function Field({ label, hint, error, children, htmlFor }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; children: ReactNode; htmlFor?: string }) {
  return (
    <div className="field">
      <label htmlFor={htmlFor}>{label}</label>
      {children}
      {error ? <span className="err" role="alert">{error}</span> : hint ? <span className="hint">{hint}</span> : null}
    </div>
  );
}

export function SearchInput({ value, onChange, placeholder, label }: { value: string; onChange: (v: string) => void; placeholder: string; label: string }) {
  return (
    <div className="search grow">
      <Icon name="search" size={15} />
      <input className="input" aria-label={label} placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

export function Segmented<T extends string>({ options, value, onChange, label }: { options: { value: T; label: string; count?: number }[]; value: T; onChange: (v: T) => void; label: string }) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" className={o.value === value ? 'on' : ''} aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}{o.count !== undefined && <span className="count">{o.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Meter({ pct, tone }: { pct: number; tone?: 'success' | 'muted' }) {
  const w = Math.max(0, Math.min(100, pct));
  return <div className={`meter${tone ? ` ${tone}` : ''}`} role="img" aria-label={`${w}%`}><span style={{ width: `${w}%` }} /></div>;
}

export const fmtDate = (d?: string | null) => (d ? new Date(d).toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
export const fmtDateTime = (d?: string | null) => (d ? new Date(d).toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
export const fmtTime = (d?: string | null) => (d ? new Date(d).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—');
export function relTime(d?: string | null) {
  if (!d) return '—';
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return fmtDate(d);
}
export const ROLE_LABEL: Record<string, string> = { centre: 'Training centre', district_officer: 'District officer', state_officer: 'State officer', admin: 'Administrator' };
export const criterionText = (c: { field: string; op: string; value: number }) => `${c.field[0].toUpperCase()}${c.field.slice(1)} ${c.op.replace('>=', '≥').replace('<=', '≤')} ${c.value}${c.field === 'attendance' || c.field === 'marks' || c.field === 'practical' ? '%' : ''}`;
