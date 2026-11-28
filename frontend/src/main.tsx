import React, { useState } from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { getSession, setSession, type Session } from './api';
import './styles.css';
import LoginPage from './pages/Login';
import VerifyPage from './pages/Verify';
import BatchesPage from './pages/Batches';
import BatchDetailPage from './pages/BatchDetail';
import SimulatorPage from './pages/Simulator';
import AdminPage from './pages/Admin';
import ObservatoryPage from './pages/Observatory';

function App() {
  const [session, setS] = useState<Session | null>(getSession());
  const update = (s: Session | null) => { setSession(s); setS(s); };
  const role = session?.user.role;
  return (
    <BrowserRouter>
      <header className="topbar">
        <span className="brand">AlgoHire</span>
        <nav>
          <NavLink to="/verify">Verify</NavLink>
          {session && <NavLink to="/batches">Batches</NavLink>}
          {(role === 'admin' || role === 'state_officer') && <NavLink to="/simulator">Policy Simulator</NavLink>}
          {role === 'admin' && <NavLink to="/admin">Corrections &amp; Revocation</NavLink>}
          <NavLink to="/observatory">Failure Observatory</NavLink>
        </nav>
        <span className="who">
          {session ? <>{session.user.displayName} <small>({role})</small> <button className="link" onClick={() => update(null)}>Sign out</button></> : <NavLink to="/login">Sign in</NavLink>}
        </span>
      </header>
      <main>
        <Routes>
          <Route path="/" element={<Navigate to={session ? '/batches' : '/verify'} />} />
          <Route path="/login" element={<LoginPage onLogin={update} />} />
          <Route path="/verify" element={<VerifyPage />} />
          <Route path="/verify/:id" element={<VerifyPage />} />
          <Route path="/batches" element={session ? <BatchesPage session={session} /> : <Navigate to="/login" />} />
          <Route path="/batches/:id" element={session ? <BatchDetailPage session={session} /> : <Navigate to="/login" />} />
          <Route path="/simulator" element={session ? <SimulatorPage session={session} /> : <Navigate to="/login" />} />
          <Route path="/admin" element={session ? <AdminPage /> : <Navigate to="/login" />} />
          <Route path="/observatory" element={<ObservatoryPage />} />
        </Routes>
      </main>
    </BrowserRouter>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
