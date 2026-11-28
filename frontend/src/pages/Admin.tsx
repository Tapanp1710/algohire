import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { StatusBadge } from './Verify';

export default function AdminPage() {
  const [corrections, setCorrections] = useState<any[]>([]);
  const [certs, setCerts] = useState<any[]>([]);
  const [msg, setMsg] = useState('');
  const [revokeId, setRevokeId] = useState('');
  const [reason, setReason] = useState('');
  const load = () => {
    api('workflow', '/corrections').then(setCorrections).catch((e) => setMsg(e.message));
    api('issuance', '/certificates').then(setCerts).catch(() => undefined);
  };
  useEffect(load, []);
  const act = async (fn: () => Promise<any>, ok: string) => { try { await fn(); setMsg(ok); setTimeout(load, 1500); load(); } catch (e) { setMsg((e as Error).message); } };

  return (
    <>
      <h1>Corrections &amp; revocation</h1>
      {msg && <p>{msg}</p>}
      <div className="panel"><h2>Correction requests</h2>
        <table><thead><tr><th>Certificate</th><th>Change</th><th>Reason</th><th>Status</th><th></th></tr></thead><tbody>
          {corrections.map((c) => <tr key={c.id}><td><Link to={`/verify/${c.certificate_id}`}>{c.certificate_id}</Link></td>
            <td>{c.changes.previousName} → <b>{c.changes.name}</b></td><td>{c.reason}</td><td><StatusBadge status={c.status} /></td>
            <td>{c.status === 'pending' && <div className="row">
              <button onClick={() => act(() => api('workflow', `/corrections/${c.id}/decision`, { body: { decision: 'approve' } }), 'Approved — a corrected certificate is being issued')}>Approve</button>
              <button className="danger" onClick={() => act(() => api('workflow', `/corrections/${c.id}/decision`, { body: { decision: 'reject', comment: 'Not supported by records' } }), 'Rejected')}>Reject</button>
            </div>}</td></tr>)}
          {!corrections.length && <tr><td colSpan={5} className="muted">No correction requests.</td></tr>}
        </tbody></table>
      </div>
      <div className="panel"><h2>Revoke a certificate</h2>
        <div className="row">
          <input placeholder="Certificate ID" value={revokeId} onChange={(e) => setRevokeId(e.target.value)} />
          <input style={{ flex: 1 }} placeholder="Reason" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button className="danger" onClick={() => act(() => api('issuance', `/certificates/${revokeId.trim()}/revoke`, { body: { reason } }), `Revoked ${revokeId}`)}>Revoke</button>
        </div>
      </div>
      <div className="panel"><h2>Issued certificates</h2>
        <div className="scroll"><table><thead><tr><th>ID</th><th>Candidate</th><th>Course</th><th>Status</th><th>Lineage</th><th></th></tr></thead><tbody>
          {certs.map((c) => <tr key={c.id}><td><Link to={`/verify/${c.id}`}>{c.id}</Link></td><td>{c.candidate_name}</td><td>{c.course_name}</td><td><StatusBadge status={c.status} /></td>
            <td className="muted">{c.replaces ? `replaces ${c.replaces}` : ''}{c.replaced_by ? `replaced by ${c.replaced_by}` : ''}</td>
            <td>{c.status === 'valid' && <button className="link" onClick={() => setRevokeId(c.id)}>select</button>}</td></tr>)}
        </tbody></table></div>
      </div>
    </>
  );
}
