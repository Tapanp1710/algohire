import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, type Session } from '../api';
import { Alert, Button, Field, Icon } from '../components/ui';

const DEMO_USERS: { group: string; users: [string, string][] }[] = [
  { group: 'Training centres', users: [['centre1', 'Hyderabad Skill Centre'], ['centre2', 'Secunderabad Training Hub'], ['centre3', 'Warangal Tech Institute']] },
  { group: 'District officers', users: [['officer1', 'Priya · Hyderabad'], ['officer2', 'Rahul · Hyderabad'], ['officer3', 'Meena · Hyderabad'], ['officer4', 'Kiran · Warangal'], ['officer5', 'Sana · Warangal']] },
  { group: 'State & administration', users: [['state1', 'State officer'], ['admin1', 'Platform administrator']] },
];

export default function LoginPage({ onLogin }: { onLogin: (s: Session) => void }) {
  const [username, setUsername] = useState('centre1');
  const [password, setPassword] = useState('demo123');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const nav = useNavigate();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) { setError('Enter your password.'); return; }
    setError(''); setBusy(true);
    try { onLogin(await api<Session>('workflow', '/auth/login', { body: { username, password } })); nav('/overview'); }
    catch (err) { setError((err as Error).message === 'invalid credentials' ? 'The username or password is incorrect.' : (err as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <div className="login-page">
      <aside className="login-aside">
        <div className="row" style={{ gap: 10 }}>
          <div className="brand-mark">A</div>
          <div><span className="brand-name">AlgoHire</span><span className="brand-sub">Skills certification</span></div>
        </div>
        <div>
          <h2>Certificate issuance and verification for skills training programmes.</h2>
          <ul>
            <li>Upload and validate training batches</li>
            <li>Two-level district and state approval</li>
            <li>Tamper-evident certificates with QR verification</li>
          </ul>
        </div>
        <p className="small">Verifying a certificate? No account is needed — <Link to="/verify" style={{ color: '#9db8f5' }}>use the public verification page</Link>.</p>
      </aside>
      <main className="login-main">
        <form className="login-card" onSubmit={submit} noValidate>
          <h1 style={{ fontSize: 22, fontWeight: 650 }}>Staff sign in</h1>
          <p className="muted mt-8">Training centres, officers and administrators.</p>
          <div className="divider" />
          {error && <Alert tone="danger">{error}</Alert>}
          <div className="stack" style={{ gap: 14 }}>
            <Field label="Account" htmlFor="username" hint="Demo environment — choose any seeded account.">
              <select id="username" className="select" value={username} onChange={(e) => setUsername(e.target.value)}>
                {DEMO_USERS.map((g) => (
                  <optgroup key={g.group} label={g.group}>
                    {g.users.map(([u, l]) => <option key={u} value={u}>{u} — {l}</option>)}
                  </optgroup>
                ))}
              </select>
            </Field>
            <Field label="Password" htmlFor="password" hint={<>Demo password: <code>demo123</code></>}>
              <input id="password" type="password" className="input" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <Button variant="primary" type="submit" loading={busy} style={{ width: '100%', height: 38 }}>Sign in</Button>
          </div>
          <div className="divider" />
          <Link to="/verify" className="row small"><Icon name="shield" size={14} />Verify a certificate without signing in</Link>
        </form>
      </main>
    </div>
  );
}
