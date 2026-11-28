import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, type Session } from '../api';

const DEMO_USERS = [
  ['centre1', 'Training centre (Hyderabad Skill Centre)'], ['centre3', 'Training centre (Warangal)'],
  ['officer1', 'District officer, Hyderabad'], ['officer2', 'District officer, Hyderabad'], ['officer3', 'District officer, Hyderabad'],
  ['state1', 'State officer'], ['admin1', 'Administrator'],
];

export default function LoginPage({ onLogin }: { onLogin: (s: Session) => void }) {
  const [username, setUsername] = useState('centre1');
  const [password, setPassword] = useState('demo123');
  const [error, setError] = useState('');
  const nav = useNavigate();
  const submit = async () => {
    setError('');
    try { onLogin(await api<Session>('workflow', '/auth/login', { body: { username, password } })); nav('/batches'); }
    catch (e) { setError((e as Error).message); }
  };
  return (
    <div className="panel" style={{ maxWidth: 460 }}>
      <h1>Sign in</h1>
      <p className="muted">Demo accounts use the password <code>demo123</code>.</p>
      <div className="row"><select value={username} onChange={(e) => setUsername(e.target.value)}>
        {DEMO_USERS.map(([u, l]) => <option key={u} value={u}>{u} — {l}</option>)}
      </select></div>
      <div className="row"><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></div>
      <div className="row"><button onClick={submit}>Sign in</button></div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
