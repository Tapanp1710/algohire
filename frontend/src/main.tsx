import React, { useState } from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { getSession, setSession, type Session } from './api';
import { FeedbackProvider } from './components/feedback';
import { Layout } from './components/Layout';
import './styles.css';
import LoginPage from './pages/Login';
import OverviewPage from './pages/Overview';
import VerifyPage from './pages/Verify';
import BatchesPage from './pages/Batches';
import BatchDetailPage from './pages/BatchDetail';
import SimulatorPage from './pages/Simulator';
import AdminPage from './pages/Admin';
import ObservatoryPage from './pages/Observatory';

function App() {
  const [session, setS] = useState<Session | null>(getSession());
  const update = (s: Session | null) => { setSession(s); setS(s); };
  const guard = (el: JSX.Element) => (session ? el : <Navigate to="/login" replace />);
  return (
    <BrowserRouter>
      <FeedbackProvider>
        <Routes>
          <Route path="/login" element={session ? <Navigate to="/overview" replace /> : <LoginPage onLogin={update} />} />
          <Route path="*" element={
            <Layout session={session} onSignOut={() => update(null)}>
              <Routes>
                <Route path="/" element={<Navigate to={session ? '/overview' : '/verify'} replace />} />
                <Route path="/overview" element={guard(<OverviewPage session={session!} />)} />
                <Route path="/verify" element={<VerifyPage />} />
                <Route path="/verify/:id" element={<VerifyPage />} />
                <Route path="/batches" element={guard(<BatchesPage session={session!} />)} />
                <Route path="/batches/:id" element={guard(<BatchDetailPage session={session!} />)} />
                <Route path="/simulator" element={guard(<SimulatorPage session={session!} />)} />
                <Route path="/admin" element={guard(<AdminPage />)} />
                <Route path="/observatory" element={<ObservatoryPage />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </Layout>
          } />
        </Routes>
      </FeedbackProvider>
    </BrowserRouter>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
