import { useEffect, useId, useRef, useState } from 'react';
import { CircleAlert, Eye, EyeOff, ServerCog, X } from 'lucide-react';

export async function request(path, options) {
  const response = await fetch(path, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(body.error || 'The server did not answer properly'), { status: response.status });
  }
  return body;
}

export const jsonOptions = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const LogoMark = ({ size = 32 }) => (
  <span className="logo-mark" style={{ width: size, height: size }} aria-hidden="true"><ServerCog size={size * 0.58} strokeWidth={2} /></span>
);

export const Pill = ({ tone = '', children }) => <span className={`tag ${tone}`}>{children}</span>;

export function PageHeader({ title, description, children }) {
  return (
    <header className="page-header">
      <div><h1>{title}</h1><p>{description}</p></div>
      {children && <div className="actions">{children}</div>}
    </header>
  );
}

export const ErrorBox = ({ children }) => (children ? (
  <div className="error-box" role="alert"><CircleAlert size={18} aria-hidden="true" /><span>{children}</span></div>
) : null);

export function Field({ label, hint, children }) {
  return <label className="field"><span className="label">{label}</span>{children}{hint && <span className="hint">{hint}</span>}</label>;
}

export function PasswordField({ label, hint, name, autoComplete = 'new-password', ...props }) {
  const [shown, setShown] = useState(false);
  const [caps, setCaps] = useState(false);
  const id = useId();
  const watchCaps = (event) => setCaps(event.getModifierState?.('CapsLock') ?? false);
  return (
    <div className="field">
      <label className="label" htmlFor={id}>{label}</label>
      <span className="with-button">
        <input id={id} name={name} type={shown ? 'text' : 'password'} autoComplete={autoComplete} required onKeyDown={watchCaps} onKeyUp={watchCaps} {...props} />
        <button type="button" className="icon" aria-label={shown ? 'Hide password' : 'Show password'} onClick={() => setShown(!shown)}>
          {shown ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
        </button>
      </span>
      {hint && <span className="hint">{hint}</span>}
      {caps && <span className="hint warn" role="status">Caps Lock is on</span>}
    </div>
  );
}

/** Slides in from the right. The browser's dialog element handles focus and the Escape key. */
export function SidePanel({ title, onClose, children }) {
  const ref = useRef(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} className="side-panel" aria-labelledby={id} onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <div className="side-panel-head">
        <h2 id={id}>{title}</h2>
        <button type="button" className="icon" aria-label="Close" onClick={onClose}><X size={18} aria-hidden="true" /></button>
      </div>
      {children}
    </dialog>
  );
}

/** A form that shows the server's message when saving fails. */
export function PanelForm({ submitLabel, busyLabel = 'Saving…', tone = 'primary', onSubmit, onClose, children }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      await onSubmit(Object.fromEntries(new FormData(event.currentTarget)));
    } catch (failure) {
      setError(failure.message);
      setBusy(false);
    }
  }
  return (
    <form className="panel-form" onSubmit={submit}>
      <div className="panel-body">{children}<ErrorBox>{error}</ErrorBox></div>
      <div className="panel-foot">
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="submit" className={tone} disabled={busy}>{busy ? busyLabel : submitLabel}</button>
      </div>
    </form>
  );
}
