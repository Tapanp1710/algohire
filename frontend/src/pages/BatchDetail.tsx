import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError, pdfUrl, type Session } from '../api';
import { StatusBadge } from './Verify';

const SAMPLE = `enrollment_no,name,phone,attendance,marks,email
EN-1001,Asha Rao,9876543210,92,81,asha@example.com
EN-1002,Bilal Khan,9876543211,78,64,
EN-1003,Chitra Iyer,9876543212,70,88,
EN-1004,Dev Patel,9876543213,96,59,
EN-1005,Esha Singh,9876543214,85,62,`;

export default function BatchDetailPage({ session }: { session: Session }) {
  const { id } = useParams();
  const [b, setB] = useState<any>(null);
  const [certs, setCerts] = useState<any[]>([]);
  const [csv, setCsv] = useState(SAMPLE);
  const [rowErrors, setRowErrors] = useState<any[]>([]);
  const [msg, setMsg] = useState('');
  const [comment, setComment] = useState('');
  const [officers, setOfficers] = useState<any[]>([]);
  const role = session.user.role;

  const load = async () => {
    try { setB(await api('workflow', `/batches/${id}`)); } catch (e) { setMsg((e as Error).message); }
    api('issuance', `/certificates?batchId=${id}`).then(setCerts).catch(() => setCerts([]));
  };
  useEffect(() => { void load(); if (role === 'admin') api('workflow', '/users?role=district_officer').then(setOfficers).catch(() => undefined); }, [id]);
  useEffect(() => { if (b?.status !== 'approved') return; const t = setInterval(load, 2000); return () => clearInterval(t); }, [b?.status]);

  const act = async (fn: () => Promise<any>, ok: string) => {
    setMsg(''); setRowErrors([]);
    try { const r = await fn(); setMsg(typeof ok === 'string' ? ok + (r?.to ? ` → ${r.to}` : '') : ''); await load(); }
    catch (e) { const err = e as ApiError; setMsg(err.message); if (err.body?.errors || Array.isArray(err.body?.details)) setRowErrors(err.body.errors ?? err.body.details); }
  };
  const onFile = (f: File | undefined) => { if (f) f.text().then(setCsv); };

  if (!b) return <p>{msg || 'Loading…'}</p>;
  const editable = role === 'centre' && ['draft', 'returned'].includes(b.status);
  const canReview = (role === 'district_officer' && b.status === 'pending_district') || (role === 'state_officer' && b.status === 'pending_state');

  return (
    <>
      <h1>{b.code} <StatusBadge status={b.status} /></h1>
      <p className="muted">{b.centre_name} · {b.district} · {b.course_name} · round {b.round} · rule {b.rule ? `v${b.rule.version}: ${b.rule.criteria.map((c: any) => `${c.field} ${c.op} ${c.value}`).join(', ')}` : 'not evaluated yet'}</p>
      {msg && <p className={rowErrors.length ? 'error' : ''}>{msg}</p>}

      {rowErrors.length > 0 && (
        <div className="panel"><h2 className="error">Row-level errors ({rowErrors.length}) — nothing was saved</h2>
          <div className="scroll"><table><thead><tr><th>Row</th><th>Column</th><th>Value</th><th>Problem</th></tr></thead><tbody>
            {rowErrors.map((e, i) => <tr key={i}><td>{e.row}</td><td>{e.column}</td><td><code>{e.value}</code></td><td>{e.message}</td></tr>)}
          </tbody></table></div></div>
      )}

      {editable && (
        <div className="panel">
          <h2>Upload candidates (CSV)</h2>
          <p className="muted">Columns: enrollment_no, name, phone, attendance, marks, optional email, practical. The whole file is rejected if any row is invalid.</p>
          <div className="row"><input type="file" accept=".csv,text/csv" onChange={(e) => onFile(e.target.files?.[0])} /></div>
          <textarea rows={8} value={csv} onChange={(e) => setCsv(e.target.value)} />
          <div className="row">
            <button onClick={() => act(() => api('workflow', `/batches/${id}/candidates`, { method: 'PUT', csv }), 'Candidates uploaded and evaluated')}>Upload &amp; evaluate</button>
            <button className="secondary" disabled={!b.candidates.length} onClick={() => act(() => api('workflow', `/batches/${id}/submit`, { method: 'POST' }), 'Submitted for district review')}>{b.status === 'returned' ? 'Resubmit' : 'Submit for approval'}</button>
          </div>
        </div>
      )}

      {canReview && (
        <div className="panel">
          <h2>{role === 'district_officer' ? 'District review (2 independent approvals needed)' : 'State final approval'}</h2>
          <div className="row">
            <input style={{ flex: 1 }} placeholder="Comment (required to return or reject)" value={comment} onChange={(e) => setComment(e.target.value)} />
            <button onClick={() => act(() => api('workflow', `/batches/${id}/review`, { body: { decision: 'approve', comment } }), 'Approved')}>Approve</button>
            <button className="secondary" onClick={() => act(() => api('workflow', `/batches/${id}/review`, { body: { decision: 'return', comment } }), 'Returned to centre')}>Return</button>
            <button className="danger" onClick={() => act(() => api('workflow', `/batches/${id}/review`, { body: { decision: 'reject', comment } }), 'Rejected')}>Reject</button>
          </div>
        </div>
      )}

      {role === 'admin' && ['pending_district', 'draft', 'returned'].includes(b.status) && (
        <div className="panel"><h2>Reassign district officers</h2>
          <p className="muted">Currently: {b.assigned_officers.length ? b.assigned_officers.join(', ') : 'any officer in the district'}</p>
          <div className="row">{officers.filter((o) => o.district === b.district).map((o) => (
            <button key={o.id} className="secondary" onClick={() => {
              const others = officers.filter((x) => x.district === b.district && x.id !== o.id).map((x) => x.id);
              void act(() => api('workflow', `/batches/${id}/assign`, { body: { officerIds: others, reason: `${o.username} unavailable` } }), `Reassigned away from ${o.username}`);
            }}>Exclude {o.username}</button>))}</div>
        </div>
      )}

      <div className="panel">
        <h2>Candidates &amp; eligibility ({b.candidates.filter((c: any) => c.eligible).length}/{b.candidates.length} eligible)</h2>
        <div className="scroll"><table><thead><tr><th>Enrollment</th><th>Name</th><th>Attendance</th><th>Marks</th><th>Decision</th><th>Reasons</th>{(role === 'state_officer' || role === 'admin') && b.status !== 'approved' && <th>Override</th>}</tr></thead><tbody>
          {b.candidates.map((c: any) => (
            <tr key={c.id}>
              <td>{c.enrollment_no}</td><td>{c.name}</td><td>{Number(c.attendance)}</td><td>{Number(c.marks)}</td>
              <td><StatusBadge status={c.eligible ? 'valid' : 'rejected'} /> <small className="muted">v{c.rule_version}{c.is_override ? ' · override' : ''}</small></td>
              <td className="muted">{c.is_override ? `Override: ${c.override_reason}` : c.reasons?.filter((r: any) => !r.passed).map((r: any) => `${r.field} ${r.actual} < ${r.required}`).join('; ') || 'all criteria met'}</td>
              {(role === 'state_officer' || role === 'admin') && b.status !== 'approved' && <td><button className="link" onClick={() => {
                const reason = window.prompt(`Reason for marking ${c.name} ${c.eligible ? 'INELIGIBLE' : 'ELIGIBLE'}?`);
                if (reason) void act(() => api('workflow', `/candidates/${c.id}/override`, { body: { eligible: !c.eligible, reason } }), 'Override recorded');
              }}>{c.eligible ? 'mark ineligible' : 'mark eligible'}</button></td>}
            </tr>))}
        </tbody></table></div>
      </div>

      {certs.length > 0 && (
        <div className="panel"><h2>Certificates ({certs.length})</h2>
          <table><thead><tr><th>ID</th><th>Candidate</th><th>Status</th><th>Delivery</th><th></th></tr></thead><tbody>
            {certs.map((c) => <tr key={c.id}><td><Link to={`/verify/${c.id}`}>{c.id}</Link></td><td>{c.candidate_name}</td><td><StatusBadge status={c.status} /></td>
              <td>{c.delivery_status ? <><StatusBadge status={c.delivery_status} /> {c.delivery_channel}</> : '-'}</td><td><a href={pdfUrl(c.id)} target="_blank" rel="noreferrer">PDF</a></td></tr>)}
          </tbody></table></div>
      )}

      <div className="grid3">
        <div className="panel"><h2>Approvals</h2>
          <table><tbody>{b.approvals.map((a: any) => <tr key={a.id}><td>R{a.round} {a.stage}</td><td>{a.display_name}</td><td><StatusBadge status={a.decision === 'approve' ? 'approved' : a.decision === 'return' ? 'returned' : 'rejected'} /></td><td className="muted">{a.comment}</td></tr>)}</tbody></table>
        </div>
        <div className="panel"><h2>Audit history</h2>
          <div className="scroll"><table><tbody>{b.audit.map((a: any) => <tr key={a.id}><td className="muted">{new Date(a.created_at).toLocaleTimeString()}</td><td>{a.action}</td><td>{a.actor}</td><td>{a.from_status && a.to_status && a.from_status !== a.to_status ? `${a.from_status} → ${a.to_status}` : ''}</td></tr>)}</tbody></table></div>
        </div>
      </div>
      <p><Link to="/batches">← All batches</Link></p>
    </>
  );
}
