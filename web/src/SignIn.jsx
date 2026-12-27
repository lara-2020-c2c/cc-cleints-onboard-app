import { useState } from 'react';
import { ErrorBox, Field, LogoMark, PasswordField, jsonOptions, request } from './ui.jsx';

export const PASSWORD_HINT = 'At least 12 characters, without the username';

function AuthPage({ title, text, action, busyText, onSubmit, children }) {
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
    <main className="auth">
      <div className="auth-title"><LogoMark size={64} /><h1>{title}</h1><p>{text}</p></div>
      <form onSubmit={submit} onChange={() => setError('')}>
        <ErrorBox>{error}</ErrorBox>
        {children}
        <button type="submit" className="primary" disabled={busy}>{busy ? busyText : action}</button>
      </form>
    </main>
  );
}

export function Login({ onDone }) {
  return (
    <AuthPage
      title="Client onboarding" text="Servers, domains and new clients" action="Sign in" busyText="Signing in…"
      onSubmit={async (values) => onDone((await request('/api/login', jsonOptions('POST', values))).user)}
    >
      <Field label="Username"><input name="username" autoComplete="username" autoCapitalize="none" autoFocus required /></Field>
      <PasswordField label="Password" name="password" autoComplete="current-password" />
    </AuthPage>
  );
}

export function Setup({ onDone }) {
  return (
    <AuthPage
      title="Create the first admin" text="This page appears only until the first admin exists." action="Create admin" busyText="Creating…"
      onSubmit={async (values) => onDone((await request('/api/setup', jsonOptions('POST', values))).user)}
    >
      <Field label="Setup code" hint="Shown in the app's log: docker logs cc_onboard_app"><input name="code" autoComplete="off" autoFocus required /></Field>
      <Field label="Full name"><input name="fullName" autoComplete="name" maxLength={100} required /></Field>
      <Field label="Username"><input name="username" autoComplete="username" autoCapitalize="none" required /></Field>
      <PasswordField label="Password" name="password" hint={PASSWORD_HINT} />
    </AuthPage>
  );
}

export function ChooseOwnPassword({ onDone }) {
  return (
    <AuthPage
      title="Choose your password" text="An admin created your current password. Replace it with one only you know." action="Save password" busyText="Saving…"
      onSubmit={async (values) => { await request('/api/password', jsonOptions('POST', values)); await onDone(); }}
    >
      <PasswordField label="Current password" name="current" autoComplete="current-password" autoFocus />
      <PasswordField label="New password" name="next" hint={PASSWORD_HINT} />
    </AuthPage>
  );
}
