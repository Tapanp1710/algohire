import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, pdfUrl } from '../api';
import { useConfirm, useToast } from '../components/feedback';
import { useLoad } from '../components/useLoad';
import { Alert, Button, Card, EmptyState, Field, Icon, Loading, PageHeader, SearchInput, Segmented, StatusBadge, fmtDateTime, fmtTime, relTime } from '../components/ui';

const ID_RE = /^AH-\d{4}-[0-9A-Z]{8}$/;

export default function AdminPage() {
  const toast = useToast();
  const confirm = useConfirm();
  const corr = useLoad(() => api<any[]>('workflow', '/corrections'), [], { intervalMs: 5000 });
  const certs = useLoad(() => api<any[]>('issuance', '/certificates'), [], { intervalMs: 5000 });
  const [cFilter, setCFilter] = useState<'pending' | 'all'>('pending');
  const [q, setQ] = useState('');
  const [sFilter, setSFilter] = useState<'all' | 'valid' | 'revoked' | 'replaced'>('all');
  const [revokeId, setRevokeId] = useState('');
  const [revokeErr, setRevokeErr] = useState('');

  const refresh = () => { void corr.reload(); void certs.reload(); setTimeout(() => { void certs.reload(); }, 2500); };
  const pending = (corr.data ?? []).filter((c) => c.status === 'pending');
  const corrRows = cFilter === 'pending' ? pending : corr.data ?? [];
  const certRows = useMemo(() => (certs.data ?? []).filter((c) => (sFilter === 'all' || c.status === sFilter)
    && (!q || `${c.id} ${c.candidate_name} ${c.course_name} ${c.batch_code}`.toLowerCase().includes(q.toLowerCase()))), [certs.data, q, sFilter]);
  const count = (s: string) => (certs.data ?? []).filter((c) => c.status === s).length;

  const decide = async (c: any, decision: 'approve' | 'reject') => {
    const r = await confirm(decision === 'approve'
      ? { title: 'Approve this correction?', confirmLabel: 'Approve & re-issue', message: <>A new certificate will be issued in the name <b>{c.changes.name}</b>. Certificate <span className="mono">{c.certificate_id}</span> will be marked <b>replaced</b>.</>, input: { label: 'Comment (optional)' } }
      : { title: 'Reject this correction?', tone: 'danger', confirmLabel: 'Reject request', message: 'The certificate stays unchanged.', input: { label: 'Reason for rejection', minLength: 5, multiline: true } });
    if (!r.ok) return;
    try {
      await api('workflow', `/corrections/${c.id}/decision`, { body: { decision, comment: r.value || undefined } });
      toast.success(decision === 'approve' ? 'Correction approved' : 'Correction rejected', decision === 'approve' ? 'The corrected certificate is being issued.' : undefined);
      refresh();
    } catch (e) { toast.error('Action failed', (e as Error).message); }
  };

  const revoke = async (id: string) => {
    const r = await confirm({ title: `Revoke ${id}?`, tone: 'danger', confirmLabel: 'Revoke certificate',
      message: 'Verification will immediately report this certificate as revoked, and partners are notified by webhook. This cannot be undone.',
      input: { label: 'Reason for revocation', minLength: 5, multiline: true, placeholder: 'e.g. Attendance records found to be falsified' } });
    if (!r.ok) return;
    try {
      await api('issuance', `/certificates/${id}/revoke`, { body: { reason: r.value } });
      toast.success('Certificate revoked', id); setRevokeId(''); refresh();
    } catch (e) { toast.error('Revocation failed', (e as Error).message); }
  };
  const revokeById = () => {
    const id = revokeId.trim().toUpperCase();
    if (!ID_RE.test(id)) { setRevokeErr('Enter a full certificate ID, e.g. AH-2026-7Q3KX9ZB.'); return; }
    setRevokeErr(''); void revoke(id);
  };

  return (
    <>
      <PageHeader title="Corrections & revocation" description="Name-correction requests and certificate revocation. All decisions are recorded in the audit log."
        actions={<span className="small muted row" style={{ gap: 6 }}><span className="health-dot ok" />Live · updated {fmtTime([certs.updatedAt, corr.updatedAt].filter(Boolean).sort().pop())}</span>} />

      <Card title="Correction requests" sub={`${pending.length} awaiting decision`}
        actions={<Segmented label="Filter corrections" value={cFilter} onChange={setCFilter} options={[{ value: 'pending', label: 'Pending', count: pending.length }, { value: 'all', label: 'All', count: corr.data?.length ?? 0 }]} />} flush>
        {corr.loading ? <Loading /> : corr.error ? <div className="card-body"><Alert tone="danger" inline>{corr.error}</Alert></div> : corrRows.length ? (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Certificate</th><th>Requested change</th><th>Reason</th><th>Status</th><th>Requested</th><th /></tr></thead>
            <tbody>{corrRows.map((c) => (
              <tr key={c.id}>
                <td><Link className="mono strong" to={`/verify/${c.certificate_id}`}>{c.certificate_id}</Link></td>
                <td><span className="muted" style={{ textDecoration: 'line-through' }}>{c.changes.previousName}</span> <Icon name="arrowRight" size={12} /> <b>{c.changes.name}</b></td>
                <td className="small">{c.reason}{c.review_comment && <div className="cell-sub">Review: {c.review_comment}</div>}</td>
                <td><StatusBadge status={c.status === 'pending' ? 'pending' : c.status === 'approved' ? 'approved' : 'rejected'} /></td>
                <td className="muted nowrap">{relTime(c.created_at)}</td>
                <td className="actions">{c.status === 'pending' && <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <Button size="sm" variant="danger-outline" onClick={() => decide(c, 'reject')}>Reject</Button>
                  <Button size="sm" variant="primary" onClick={() => decide(c, 'approve')}>Approve</Button>
                </div>}</td>
              </tr>))}
            </tbody>
          </table></div>
        ) : <EmptyState icon="checkCircle" title={cFilter === 'pending' ? 'No pending correction requests' : 'No correction requests yet'} description="Candidates submit corrections from the public verification page." />}
      </Card>

      <Card title="Revoke by certificate ID" sub="Use this when you have an ID from a report or complaint.">
        <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
          <div style={{ flex: 1, maxWidth: 420 }}>
            <Field label="Certificate ID" htmlFor="revoke-id" error={revokeErr}>
              <input id="revoke-id" className={`input mono${revokeErr ? ' invalid' : ''}`} placeholder="AH-2026-XXXXXXXX" value={revokeId} onChange={(e) => setRevokeId(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && revokeById()} />
            </Field>
          </div>
          <Button variant="danger-outline" style={{ marginTop: 24 }} onClick={revokeById}>Revoke…</Button>
        </div>
      </Card>

      <Card title="Certificate register" sub={`${count('valid')} valid · ${count('revoked')} revoked · ${count('replaced')} replaced`} actions={<Button size="sm" icon="refresh" onClick={() => certs.reload()}>Refresh</Button>} flush>
        <div className="card-body" style={{ borderBottom: '1px solid var(--border)' }}>
          <div className="toolbar">
            <SearchInput label="Search certificates" value={q} onChange={setQ} placeholder="Search ID, candidate, course or batch" />
            <Segmented label="Filter by status" value={sFilter} onChange={setSFilter} options={[{ value: 'all', label: 'All' }, { value: 'valid', label: 'Valid' }, { value: 'revoked', label: 'Revoked' }, { value: 'replaced', label: 'Replaced' }]} />
          </div>
        </div>
        {certs.loading ? <Loading /> : certs.error ? <div className="card-body"><Alert tone="danger" inline>{certs.error}</Alert></div> : certRows.length ? (
          <div className="table-wrap scroll" style={{ maxHeight: 520 }}><table className="table">
            <thead><tr><th>Certificate</th><th>Candidate</th><th>Course</th><th>Status</th><th>Lineage</th><th>Issued</th><th /></tr></thead>
            <tbody>{certRows.map((c) => (
              <tr key={c.id}>
                <td><Link className="mono strong" to={`/verify/${c.id}`}>{c.id}</Link><div className="cell-sub">{c.batch_code}</div></td>
                <td>{c.candidate_name}</td>
                <td>{c.course_name}</td>
                <td><StatusBadge status={c.status} />{c.revoked_reason && <div className="cell-sub">{c.revoked_reason}</div>}</td>
                <td className="small">{c.replaces && <div className="muted">Replaces <Link className="mono" to={`/verify/${c.replaces}`}>{c.replaces}</Link></div>}{c.replaced_by && <div className="muted">Replaced by <Link className="mono" to={`/verify/${c.replaced_by}`}>{c.replaced_by}</Link></div>}{!c.replaces && !c.replaced_by && <span className="muted">—</span>}</td>
                <td className="muted nowrap">{fmtDateTime(c.issued_at)}</td>
                <td className="actions">
                  <a className="btn btn-ghost btn-sm" href={pdfUrl(c.id)} target="_blank" rel="noreferrer" aria-label={`Open PDF for ${c.id}`}><Icon name="download" size={14} />PDF</a>
                  {c.status === 'valid' && <Button size="sm" variant="danger-outline" onClick={() => revoke(c.id)}>Revoke…</Button>}
                </td>
              </tr>))}
            </tbody>
          </table></div>
        ) : <EmptyState icon="search" title={certs.data?.length ? 'No certificates match' : 'No certificates issued yet'} />}
      </Card>
    </>
  );
}
