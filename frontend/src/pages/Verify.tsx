import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError, pdfUrl } from '../api';

export function StatusBadge({ status }: { status: string }) {
  const cls = status === 'valid' || status === 'approved' || status === 'delivered' || status === 'done' ? 'b-ok'
    : ['revoked', 'rejected', 'failed', 'not_found', 'invalid_format'].includes(status) ? 'b-bad'
    : ['replaced', 'returned', 'pending', 'processing'].includes(status) ? 'b-warn' : 'b-muted';
  return <span className={`badge ${cls}`}>{status.replace(/_/g, ' ')}</span>;
}

export default function VerifyPage() {
  const { id } = useParams();
  const nav = useNavigate();
  const [input, setInput] = useState(id ?? '');
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState('');
  const [corr, setCorr] = useState({ phone: '', name: '', reason: '' });
  const [corrMsg, setCorrMsg] = useState('');

  useEffect(() => {
    if (!id) return;
    setInput(id); setResult(null); setError('');
    api('verification', `/verify/${encodeURIComponent(id)}`).then(setResult).catch((e: ApiError) => (e.body?.status ? setResult(e.body) : setError(e.message)));
  }, [id]);

  const requestCorrection = async () => {
    setCorrMsg('');
    try {
      await api('workflow', '/corrections', { body: { certificateId: result.certificateId, phone: corr.phone, changes: { name: corr.name }, reason: corr.reason } });
      setCorrMsg('Correction request submitted for administrative review.');
    } catch (e) { setCorrMsg((e as Error).message); }
  };

  return (
    <>
      <div className="panel">
        <h1>Verify a certificate</h1>
        <p className="muted">Public — no login needed. Scan the QR code on a certificate or type its ID.</p>
        <div className="row">
          <input style={{ minWidth: 260 }} placeholder="AH-2026-XXXXXXXX" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && nav(`/verify/${input.trim()}`)} />
          <button onClick={() => nav(`/verify/${input.trim()}`)}>Verify</button>
        </div>
        {error && <p className="error">{error}</p>}
      </div>
      {result && (
        <div className="panel">
          <div className="verdict">
            {result.status === 'valid' && <span className="ok">✓ Valid certificate</span>}
            {result.status === 'revoked' && <span className="error">✗ Revoked — not valid</span>}
            {result.status === 'replaced' && <span style={{ color: 'var(--warn)' }}>⟳ Replaced — not valid</span>}
            {result.status === 'not_found' && <span className="error">✗ No such certificate</span>}
            {result.status === 'invalid_format' && <span className="error">✗ Invalid certificate ID format</span>}
          </div>
          <table><tbody>
            <tr><th>Certificate ID</th><td><code>{result.certificateId}</code> <StatusBadge status={result.status} /></td></tr>
            {result.candidateName && <tr><th>Candidate</th><td>{result.candidateName}</td></tr>}
            {result.courseName && <tr><th>Course</th><td>{result.courseName}</td></tr>}
            {result.centreName && <tr><th>Training centre</th><td>{result.centreName}</td></tr>}
            {result.issuedAt && <tr><th>Issued</th><td>{new Date(result.issuedAt).toLocaleString()}</td></tr>}
            {result.revokedReason && <tr><th>Revocation reason</th><td>{result.revokedReason} ({new Date(result.revokedAt).toLocaleDateString()})</td></tr>}
            {result.replacedBy && <tr><th>Replaced by</th><td><Link to={`/verify/${result.replacedBy}`}>{result.replacedBy}</Link></td></tr>}
            {result.replaces && <tr><th>Replaces</th><td><Link to={`/verify/${result.replaces}`}>{result.replaces}</Link></td></tr>}
            {result.pdfSha256 && <tr><th>PDF SHA-256</th><td><code>{result.pdfSha256.slice(0, 24)}…</code></td></tr>}
            <tr><th>Answered from</th><td className="muted">verification-service {result.source}</td></tr>
          </tbody></table>
          {result.status !== 'not_found' && result.status !== 'invalid_format' && <p><a href={pdfUrl(result.certificateId)} target="_blank" rel="noreferrer">Download PDF</a> <span className="muted">(served by issuance-service)</span></p>}
        </div>
      )}
      {result?.status === 'valid' && (
        <div className="panel">
          <h2>Request a correction</h2>
          <p className="muted">Spot a mistake in your name? Confirm with the mobile number you registered with. An administrator reviews every request; approved corrections issue a new certificate and mark this one replaced.</p>
          <div className="row">
            <input placeholder="Registered mobile number" value={corr.phone} onChange={(e) => setCorr({ ...corr, phone: e.target.value })} />
            <input placeholder="Corrected full name" value={corr.name} onChange={(e) => setCorr({ ...corr, name: e.target.value })} />
            <input style={{ flex: 1 }} placeholder="Reason" value={corr.reason} onChange={(e) => setCorr({ ...corr, reason: e.target.value })} />
            <button onClick={requestCorrection}>Submit</button>
          </div>
          {corrMsg && <p>{corrMsg}</p>}
        </div>
      )}
    </>
  );
}
