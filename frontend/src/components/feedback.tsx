import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Icon } from './ui';

/* ---------- Toasts ---------- */
interface ToastItem { id: number; kind: 'success' | 'error' | 'info'; title: string; detail?: string }
interface ToastApi { success: (title: string, detail?: string) => void; error: (title: string, detail?: string) => void; info: (title: string, detail?: string) => void }
const ToastCtx = createContext<ToastApi | null>(null);

/* ---------- Confirm dialog ---------- */
export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  tone?: 'danger' | 'primary';
  /** Ask for a text value (reason/comment) before confirming. */
  input?: { label: string; placeholder?: string; minLength?: number; required?: boolean; multiline?: boolean; initial?: string };
}
type ConfirmResult = { ok: boolean; value: string };
const ConfirmCtx = createContext<((o: ConfirmOptions) => Promise<ConfirmResult>) | null>(null);

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const push = useCallback((kind: ToastItem['kind'], title: string, detail?: string) => {
    const id = ++seq.current;
    setToasts((t) => [...t, { id, kind, title, detail }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'error' ? 7000 : 4500);
  }, []);
  const api = useRef<ToastApi>({
    success: (t, d) => push('success', t, d), error: (t, d) => push('error', t, d), info: (t, d) => push('info', t, d),
  }).current;

  const [dialog, setDialog] = useState<(ConfirmOptions & { resolve: (r: ConfirmResult) => void }) | null>(null);
  const confirm = useCallback((o: ConfirmOptions) => new Promise<ConfirmResult>((resolve) => setDialog({ ...o, resolve })), []);

  return (
    <ToastCtx.Provider value={api}>
      <ConfirmCtx.Provider value={confirm}>
        {children}
        {dialog && <ConfirmDialog {...dialog} onClose={(r) => { dialog.resolve(r); setDialog(null); }} />}
        <div className="toasts" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`toast ${t.kind}`} role={t.kind === 'error' ? 'alert' : 'status'}>
              <span className={t.kind === 'success' ? 't-success' : t.kind === 'error' ? 't-danger' : 't-accent'}>
                <Icon name={t.kind === 'success' ? 'checkCircle' : t.kind === 'error' ? 'xCircle' : 'info'} size={17} />
              </span>
              <div className="msg"><b>{t.title}</b>{t.detail && <span className="muted">{t.detail}</span>}</div>
              <button aria-label="Dismiss" onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))}><Icon name="x" size={15} /></button>
            </div>
          ))}
        </div>
      </ConfirmCtx.Provider>
    </ToastCtx.Provider>
  );
}

function ConfirmDialog({ title, message, confirmLabel = 'Confirm', tone = 'primary', input, onClose }: ConfirmOptions & { onClose: (r: ConfirmResult) => void }) {
  const [value, setValue] = useState(input?.initial ?? '');
  const [touched, setTouched] = useState(false);
  const firstRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const min = input?.minLength ?? (input?.required ? 1 : 0);
  const invalid = !!input && value.trim().length < min;
  useEffect(() => {
    (input ? firstRef.current : cancelRef.current)?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose({ ok: false, value: '' }); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const submit = () => { setTouched(true); if (!invalid) onClose({ ok: true, value: value.trim() }); };
  const danger = tone === 'danger';
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose({ ok: false, value: '' })}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
        <div className="modal-head">
          <div className={`modal-icon ${danger ? 'tone-danger' : 'tone-info'}`} style={{ border: 0 }}><Icon name={danger ? 'alert' : 'info'} size={18} /></div>
          <h2 id="confirm-title" style={{ paddingTop: 6 }}>{title}</h2>
        </div>
        <div className="modal-body">
          {message}
          {input && (
            <div className="field">
              <label htmlFor="confirm-input">{input.label}</label>
              {input.multiline
                ? <textarea id="confirm-input" ref={firstRef} className={`textarea${touched && invalid ? ' invalid' : ''}`} rows={3} placeholder={input.placeholder} value={value} onChange={(e) => setValue(e.target.value)} />
                : <input id="confirm-input" ref={firstRef} className={`input${touched && invalid ? ' invalid' : ''}`} placeholder={input.placeholder} value={value}
                    onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} />}
              {touched && invalid ? <span className="err">{min > 1 ? `Enter at least ${min} characters.` : 'This field is required.'}</span>
                : min > 1 ? <span className="hint">At least {min} characters. This is recorded in the audit history.</span> : null}
            </div>
          )}
        </div>
        <div className="modal-foot">
          <button type="button" ref={cancelRef} className="btn btn-secondary" onClick={() => onClose({ ok: false, value: '' })}>Cancel</button>
          <Button variant={danger ? 'danger' : 'primary'} onClick={submit}>{confirmLabel}</Button>
        </div>
      </div>
    </div>
  );
}

export function useToast() { const c = useContext(ToastCtx); if (!c) throw new Error('FeedbackProvider missing'); return c; }
export function useConfirm() { const c = useContext(ConfirmCtx); if (!c) throw new Error('FeedbackProvider missing'); return c; }
