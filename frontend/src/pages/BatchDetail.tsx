import { useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, ApiError, pdfUrl, type Session } from '../api';
import { useConfirm, useToast } from '../components/feedback';
import { useLoad } from '../components/useLoad';
import {
  Alert, Badge, Button, Card, EmptyState, Field, Icon, Loading, PageHeader, SearchInput, Segmented, StatusBadge,
  criterionText, fmtDateTime, fmtTime, relTime,
} from '../components/ui';
import { AUDIT_LABEL } from './Overview';

const TEMPLATE = `enrollment_no,name,phone,attendance,marks,email
EN-1001,Asha Rao,9876543210,92,81,asha@example.com
EN-1002,Bilal Khan,9876543211,78,64,
`;
const actorName = (a?: string | null) => (a ? a.replace(/^u-/, '') : 'system');

export default function BatchDetailPage({ session }: { session: Session }) {
  const { id } = useParams();
  const role = session.user.role;
  const toast = useToast();
  const confirm = useConfirm();
  const { data, loading, error, reload, updatedAt } = useLoad(async () => {
    const [b, certs] = await Promise.all([
      api('workflow', `/batches/${id}`),
      api<any[]>('issuance', `/certificates?batchId=${id}`).catch(() => [] as any[]),
    ]);
    return { b, certs };
  }, [id], { intervalMs: 5000 });
  const b = data?.b;
  const certs = data?.certs ?? [];
  // a corrected certificate replaces an earlier one for the same candidate: count each candidate once
  const current = certs.filter((c: any) => c.status !== 'replaced');
  const eligibleCount = b?.candidates.filter((c: any) => c.eligible).length ?? 0;
  const issuing = b?.status === 'approved' && current.length < eligibleCount;

  if (loading) return <Loading label="Loading batch…" />;
  if (error || !b) return <Alert tone="danger" title="Could not load this batch">{error}</Alert>;

  const editable = role === 'centre' && ['draft', 'returned'].includes(b.status);
  const lastHalt = [...b.approvals].reverse().find((a: any) => a.decision !== 'approve');

  const run = async (fn: () => Promise<any>, ok: string, detail?: (r: any) => string | undefined) => {
    try { const r = await fn(); toast.success(ok, detail?.(r)); await reload(); return r; }
    catch (e) { toast.error('Action failed', (e as Error).message); return null; }
  };

  return (
    <>
      <PageHeader
        crumb={<Link to="/batches" className="row" style={{ gap: 4 }}><Icon name="arrowLeft" size={14} />Batches</Link>}
        title={<>{b.code} <StatusBadge status={b.status} /></>}
        meta={<>
          <span><b>{b.centre_name}</b></span><span>{b.district} district</span><span>{b.course_name}</span>
          <span>Review round {b.round}</span>
          <span>{b.rule ? <>Rule <span className="chip">v{b.rule.version}</span> {b.rule.criteria.map(criterionText).join(' · ')}</> : 'Not evaluated yet'}</span>
        </>}
        actions={<>
          <span className="small muted row" style={{ gap: 6 }}><span className="health-dot ok" />Live · updated {fmtTime(updatedAt)}</span>
          <Button icon="refresh" onClick={() => reload()}>Refresh</Button>
        </>}
      />

      <Stepper b={b} issued={current.length} eligible={eligibleCount} />

      {b.status === 'returned' && lastHalt && (
        <Alert tone="warning" title={`Returned by ${lastHalt.display_name}`}>
          “{lastHalt.comment}” {role === 'centre' ? '— correct the candidate data below and resubmit. A new review round starts with fresh approvals.' : ''}
        </Alert>
      )}
      {b.status === 'rejected' && lastHalt && <Alert tone="danger" title={`Rejected by ${lastHalt.display_name}`}>“{lastHalt.comment}” This batch is closed.</Alert>}

      {editable && <UploadCard b={b} onDone={reload} />}
      {editable && b.candidates.length > 0 && (
        <Alert tone="info" title={`${b.candidates.length} candidates ready · ${eligibleCount} eligible`}
          action={<Button variant="primary" icon="arrowRight" onClick={async () => {
            const r = await confirm({ title: b.status === 'returned' ? 'Resubmit this batch?' : 'Submit for district review?',
              message: 'Candidate data is locked while the batch is under review. Two district officers must approve before state approval.', confirmLabel: b.status === 'returned' ? 'Resubmit' : 'Submit' });
            if (r.ok) await run(() => api('workflow', `/batches/${id}/submit`, { method: 'POST' }), 'Submitted for district review');
          }}>{b.status === 'returned' ? 'Resubmit' : 'Submit for approval'}</Button>}>
          Check the eligibility results below, then submit the batch for approval.
        </Alert>
      )}

      <ReviewCard b={b} session={session} run={run} />
      {role === 'admin' && ['draft', 'returned', 'pending_district'].includes(b.status) && <AssignCard b={b} run={run} />}

      <EligibilityCard b={b} role={role} run={run} />

      {b.status === 'approved' && (
        <Card title="Certificates" sub={issuing ? `Issuing… ${current.length} of ${eligibleCount} generated` : `${current.length} current certificate${current.length === 1 ? '' : 's'} for ${eligibleCount} eligible candidates${certs.length > current.length ? ` · ${certs.length - current.length} replaced after correction` : ''}`}
          actions={issuing ? <span className="row small muted"><span className="spinner" />Background workers are generating PDFs</span> : undefined} flush>
          {certs.length ? (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Certificate ID</th><th>Candidate</th><th>Status</th><th>Delivery</th><th>Issued</th><th /></tr></thead>
              <tbody>{certs.map((c) => (
                <tr key={c.id}>
                  <td><Link to={`/verify/${c.id}`} className="mono strong">{c.id}</Link>{c.replaces && <div className="cell-sub">replaces {c.replaces}</div>}</td>
                  <td>{c.candidate_name}<div className="cell-sub">{c.enrollment_no}</div></td>
                  <td><StatusBadge status={c.status} /></td>
                  <td>{c.delivery_status ? <><StatusBadge status={c.delivery_status} /> {c.delivery_channel && <span className="cell-sub">via {c.delivery_channel === 'sms' ? 'SMS' : 'WhatsApp'}</span>}</> : <span className="muted">—</span>}</td>
                  <td className="muted nowrap">{fmtDateTime(c.issued_at)}</td>
                  <td className="actions">
                    <Link className="btn btn-ghost btn-sm" to={`/verify/${c.id}`}>Verify</Link>
                    <a className="btn btn-secondary btn-sm" href={pdfUrl(c.id)} target="_blank" rel="noreferrer"><Icon name="download" size={14} />PDF</a>
                  </td>
                </tr>))}
              </tbody>
            </table></div>
          ) : <Loading label="Waiting for the first certificate…" />}
        </Card>
      )}

      <div className="cols-2">
        <Card title="Approvals" flush>
          {b.approvals.length ? (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Round</th><th>Stage</th><th>Officer</th><th>Decision</th><th>When</th></tr></thead>
              <tbody>{b.approvals.map((a: any) => (
                <tr key={a.id}>
                  <td className="num" style={{ textAlign: 'left' }}>{a.round}</td>
                  <td style={{ textTransform: 'capitalize' }}>{a.stage}</td>
                  <td>{a.display_name}{a.comment && <div className="cell-sub">“{a.comment}”</div>}</td>
                  <td><StatusBadge status={a.decision === 'approve' ? 'approved' : a.decision === 'return' ? 'returned' : 'rejected'} /></td>
                  <td className="muted nowrap">{relTime(a.created_at)}</td>
                </tr>))}
              </tbody>
            </table></div>
          ) : <EmptyState icon="clock" title="No review decisions yet" description={b.status === 'draft' ? 'Reviews start once the centre submits the batch.' : 'Decisions appear here as officers review the batch.'} />}
        </Card>
        <Card title="Audit history">
          <ul className="timeline" style={{ maxHeight: 340, overflowY: 'auto' }}>
            {[...b.audit].reverse().map((a: any) => (
              <li key={a.id}>
                <span className={`pip ${a.action.endsWith('approve') ? 'success' : a.action.endsWith('reject') ? 'danger' : a.action.endsWith('return') || a.action.includes('overrid') ? 'warning' : 'accent'}`} />
                <div>
                  <div className="what">{AUDIT_LABEL[a.action] ?? a.action}</div>
                  <div className="when">{actorName(a.actor)} · {fmtDateTime(a.created_at)}{a.from_status && a.to_status && a.from_status !== a.to_status ? ` · ${a.from_status.replace('_', ' ')} → ${a.to_status.replace('_', ' ')}` : ''}</div>
                  {a.details?.comment && <div className="note">“{a.details.comment}”</div>}
                  {a.details?.reason && <div className="note">Reason: {a.details.reason}</div>}
                  {a.action === 'candidates.uploaded' && <div className="note">{a.details.count} candidates · {a.details.eligible} eligible · rule v{a.details.ruleVersion}</div>}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </>
  );
}

/* ---------- Approval stage stepper ---------- */
function Stepper({ b, issued, eligible }: { b: any; issued: number; eligible: number }) {
  const s = b.status;
  const districtVotes = b.approvals.filter((a: any) => a.stage === 'district' && a.round === b.round && a.decision === 'approve');
  const districtRound = b.approvals.filter((a: any) => a.stage === 'district' && a.round === b.round);
  const stateVote = b.approvals.find((a: any) => a.stage === 'state' && a.round === b.round && a.decision === 'approve');
  const haltStage = ['rejected', 'returned'].includes(s) ? [...b.approvals].reverse().find((a: any) => a.decision !== 'approve')?.stage : null;
  const halted = s === 'rejected' ? 'failed' : 'halted';
  const steps = [
    { k: 'Step 1', t: 'Candidate upload', d: b.candidates.length ? `${b.candidates.length} candidates · ${eligible} eligible` : 'Waiting for CSV upload',
      st: ['draft', 'returned'].includes(s) ? 'current' : 'done' },
    { k: 'Step 2', t: 'District review', d: 'Two independent district officers',
      st: haltStage === 'district' ? halted : ['pending_state', 'approved'].includes(s) ? 'done' : s === 'pending_district' ? 'current' : '',
      who: s === 'pending_district'
        ? [0, 1].map((i) => districtVotes[i] ? { ok: true, name: districtVotes[i].display_name } : { ok: false, name: `Approval ${i + 1} pending` })
        : s === 'draft' ? undefined
        : districtRound.map((a: any): { ok: boolean; name: string } => ({ ok: a.decision === 'approve', name: `${a.display_name}${a.decision === 'approve' ? '' : a.decision === 'return' ? ' — returned' : ' — rejected'}` })) },
    { k: 'Step 3', t: 'State approval', d: 'Final sign-off by the state officer',
      st: haltStage === 'state' ? halted : s === 'approved' ? 'done' : s === 'pending_state' ? 'current' : '',
      who: s === 'approved' || s === 'pending_state' ? [stateVote ? { ok: true, name: stateVote.display_name } : { ok: false, name: 'Awaiting state officer' }] : undefined },
    { k: 'Step 4', t: 'Certificates', d: s === 'approved' ? `${issued} of ${eligible} issued` : 'Issued automatically after approval',
      st: s === 'approved' ? (issued >= eligible ? 'done' : 'current') : '' },
  ];
  return (
    <section className="card" aria-label="Approval progress">
      <div className="stepper">
        {steps.map((x) => (
          <div key={x.k} className={`step ${x.st}`} aria-current={x.st === 'current' ? 'step' : undefined}>
            <div className="bar" />
            <div className="k">{x.st === 'done' ? <span className="t-success"><Icon name="checkCircle" size={13} /></span> : x.st === 'failed' ? <span className="t-danger"><Icon name="xCircle" size={13} /></span> : x.st === 'halted' ? <span className="t-warning"><Icon name="alert" size={13} /></span> : null}{x.k}</div>
            <div className="t">{x.t}</div>
            <div className="d">{x.d}</div>
            {x.who && <div className="who">{x.who.map((w: { ok: boolean; name: string }, i: number) => <span key={i} className={w.ok ? '' : 'muted'}>{w.ok ? <span className="t-success"><Icon name="check" size={13} /></span> : w.name.includes(' — ') ? <span className="t-danger"><Icon name="x" size={13} /></span> : <Icon name="clock" size={13} />}{w.name}</span>)}</div>}
          </div>
        ))}
      </div>
    </section>
  );
}

/* ---------- CSV upload ---------- */
function UploadCard({ b, onDone }: { b: any; onDone: () => Promise<void> }) {
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [mode, setMode] = useState<'file' | 'text'>('file');
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<any[] | null>(null);
  const [failMsg, setFailMsg] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const rowsInFile = csv.trim() ? csv.trim().split(/\r?\n/).length - 1 : 0;

  const load = (f?: File) => {
    if (!f) return;
    if (!/\.csv$/i.test(f.name) && f.type !== 'text/csv') { toast.error('Unsupported file', 'Choose a .csv file.'); return; }
    f.text().then((t) => { setCsv(t); setFileName(f.name); setErrors(null); });
  };
  const upload = async () => {
    setBusy(true); setErrors(null); setFailMsg('');
    try {
      const r = await api('workflow', `/batches/${b.id}/candidates`, { method: 'PUT', csv });
      toast.success('Candidates uploaded', `${r.count} candidates evaluated against rule v${r.ruleVersion}: ${r.eligible} eligible, ${r.ineligible} not eligible.`);
      setCsv(''); setFileName(null);
      await onDone();
    } catch (e) {
      const err = e as ApiError;
      const list = err.body?.errors ?? (Array.isArray(err.body?.details) ? err.body.details : null);
      if (list) setErrors(list); else setFailMsg(err.message);
    } finally { setBusy(false); }
  };
  const template = useMemo(() => URL.createObjectURL(new Blob([TEMPLATE], { type: 'text/csv' })), []);
  const byColumn = useMemo(() => {
    const m = new Map<string, number>();
    (errors ?? []).forEach((e) => m.set(e.column ?? 'row', (m.get(e.column ?? 'row') ?? 0) + 1));
    return [...m.entries()];
  }, [errors]);

  return (
    <Card title={b.candidates.length ? 'Replace candidate list' : 'Upload candidates'}
      sub="Required columns: enrollment_no, name, phone, attendance, marks. Optional: email, practical. Up to 5,000 rows."
      actions={<a className="btn btn-ghost btn-sm" href={template} download="algohire-candidates-template.csv"><Icon name="download" size={14} />Template</a>}
      footer={<>
        <span className="small muted" style={{ marginRight: 'auto' }}>The whole file is rejected if any row is invalid — nothing is saved partially.</span>
        <Button variant="primary" icon="upload" loading={busy} disabled={!csv.trim()} onClick={upload}>Validate &amp; upload{rowsInFile ? ` ${rowsInFile} rows` : ''}</Button>
      </>}>
      <div className="row" style={{ marginBottom: 12 }}>
        <Segmented label="Input method" value={mode} onChange={setMode} options={[{ value: 'file', label: 'Upload file' }, { value: 'text', label: 'Paste CSV' }]} />
      </div>
      {mode === 'file' ? (
        fileName ? (
          <div className="row">
            <span className="file-pill"><Icon name="file" size={15} />{fileName}<span className="muted">· {rowsInFile} rows</span></span>
            <Button size="sm" variant="ghost" onClick={() => { setCsv(''); setFileName(null); setErrors(null); }}>Remove</Button>
            <Button size="sm" variant="ghost" onClick={() => setMode('text')}>Edit as text</Button>
          </div>
        ) : (
          <div className={`dropzone${over ? ' over' : ''}`} role="button" tabIndex={0} onClick={() => input.current?.click()}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && input.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); load(e.dataTransfer.files?.[0]); }}>
            <Icon name="upload" size={22} />
            <div className="big">Drop a CSV file here, or click to browse</div>
            <div className="small">UTF-8 CSV with a header row</div>
            <input ref={input} type="file" accept=".csv,text/csv" hidden onChange={(e) => { load(e.target.files?.[0]); e.target.value = ''; }} />
          </div>
        )
      ) : (
        <Field label="CSV content" htmlFor="csv" hint="First line must be the header row.">
          <textarea id="csv" className="textarea mono" rows={8} value={csv} placeholder={TEMPLATE} onChange={(e) => { setCsv(e.target.value); setErrors(null); }} />
        </Field>
      )}

      {failMsg && <div className="mt-12"><Alert tone="danger" inline title="Upload failed">{failMsg}</Alert></div>}
      {errors && (
        <div className="mt-16">
          <Alert tone="danger" title={`${errors.length} problem${errors.length > 1 ? 's' : ''} found — nothing was saved`}>
            Fix the rows below and upload again. {byColumn.map(([c, n]) => <span key={c} className="chip" style={{ marginRight: 4 }}>{c}: {n}</span>)}
          </Alert>
          <div className="table-wrap scroll" style={{ border: '1px solid var(--border)', borderRadius: 6 }}>
            <table className="table">
              <thead><tr><th className="num">Row</th><th>Column</th><th>Value</th><th>Problem</th></tr></thead>
              <tbody>{errors.map((e, i) => (
                <tr key={i} className="row-danger">
                  <td className="num">{e.row}</td><td><span className="chip">{e.column ?? '—'}</span></td>
                  <td className="mono">{e.value === '' ? <span className="muted">(empty)</span> : e.value ?? '—'}</td><td>{e.message}</td>
                </tr>))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Card>
  );
}

/* ---------- Review actions ---------- */
function ReviewCard({ b, session, run }: { b: any; session: Session; run: (fn: () => Promise<any>, ok: string, d?: (r: any) => string | undefined) => Promise<any> }) {
  const confirm = useConfirm();
  const role = session.user.role;
  const stage = role === 'district_officer' ? 'district' : role === 'state_officer' ? 'state' : null;
  if (!stage) return null;
  const expected = stage === 'district' ? 'pending_district' : 'pending_state';
  if (b.status !== expected) return null;

  const mine = b.approvals.find((a: any) => a.officer_id === session.user.sub && a.round === b.round && a.stage === stage);
  const wrongDistrict = stage === 'district' && session.user.district !== b.district;
  const notAssigned = stage === 'district' && b.assigned_officers.length > 0 && !b.assigned_officers.includes(session.user.sub);
  const votes = b.approvals.filter((a: any) => a.stage === 'district' && a.round === b.round && a.decision === 'approve').length;
  const blocked = mine ? 'You have already reviewed this batch in this round.' : wrongDistrict ? `This batch belongs to ${b.district} district.` : notAssigned ? 'An administrator has assigned this batch to other officers.' : null;
  const eligible = b.candidates.filter((c: any) => c.eligible).length;

  const decide = async (decision: 'approve' | 'return' | 'reject') => {
    const r = await confirm(decision === 'approve'
      ? { title: stage === 'district' ? `Record district approval ${votes + 1} of 2?` : 'Give final state approval?',
          message: stage === 'state' ? `Certificates will be issued automatically to ${eligible} eligible candidates. This cannot be undone from this screen.` : votes === 1 ? 'This is the second approval — the batch moves to state approval.' : 'A second, independent district officer must also approve.',
          confirmLabel: 'Approve', input: { label: 'Comment (optional)', placeholder: 'e.g. Attendance registers checked' } }
      : { title: decision === 'return' ? 'Return to training centre?' : 'Reject this batch?', tone: decision === 'reject' ? 'danger' : 'primary',
          message: decision === 'return' ? 'The centre can correct the data and resubmit. A new review round starts.' : 'Rejection is final. The centre will need to create a new batch.',
          confirmLabel: decision === 'return' ? 'Return batch' : 'Reject batch', input: { label: decision === 'return' ? 'What must the centre fix?' : 'Reason for rejection', minLength: 5, multiline: true } });
    if (!r.ok) return;
    await run(() => api('workflow', `/batches/${b.id}/review`, { body: { decision, comment: r.value || undefined } }),
      decision === 'approve' ? 'Approval recorded' : decision === 'return' ? 'Batch returned to centre' : 'Batch rejected',
      (res) => res?.transitioned ? `Batch moved to ${res.to.replace('_', ' ')}.` : 'Waiting for the second district approval.');
  };

  return (
    <Card title={stage === 'district' ? 'Your district review' : 'Final state approval'}
      sub={stage === 'district' ? `${votes} of 2 independent approvals recorded for round ${b.round}.` : 'District review is complete. Your approval triggers certificate issuance.'}
      footer={<>
        {blocked && <span className="small muted" style={{ marginRight: 'auto' }}>{blocked}</span>}
        <Button variant="danger-outline" disabled={!!blocked} onClick={() => decide('reject')}>Reject</Button>
        <Button disabled={!!blocked} onClick={() => decide('return')}>Return for correction</Button>
        <Button variant="primary" icon="check" disabled={!!blocked} onClick={() => decide('approve')}>Approve</Button>
      </>}>
      <div className="row" style={{ gap: 24 }}>
        <div><div className="small muted">Candidates</div><div className="strong">{b.candidates.length}</div></div>
        <div><div className="small muted">Eligible</div><div className="strong t-success">{eligible}</div></div>
        <div><div className="small muted">Overrides</div><div className="strong">{b.candidates.filter((c: any) => c.is_override).length}</div></div>
        <div><div className="small muted">Rule</div><div className="strong">v{b.rule?.version ?? '—'}</div></div>
        {mine && <Badge tone="success" dot>You {mine.decision === 'approve' ? 'approved' : mine.decision === 'return' ? 'returned' : 'rejected'} this batch</Badge>}
      </div>
    </Card>
  );
}

/* ---------- Officer reassignment (admin) ---------- */
function AssignCard({ b, run }: { b: any; run: (fn: () => Promise<any>, ok: string) => Promise<any> }) {
  const { data: officers } = useLoad(() => api<any[]>('workflow', '/users?role=district_officer'), []);
  const inDistrict = (officers ?? []).filter((o) => o.district === b.district);
  const [sel, setSel] = useState<string[]>(b.assigned_officers);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const changed = [...sel].sort().join() !== [...b.assigned_officers].sort().join();
  const toggle = (id: string) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  return (
    <Card title="Reviewer assignment" sub={b.assigned_officers.length ? `Restricted to ${b.assigned_officers.length} assigned officers.` : `Any district officer in ${b.district} may review.`}
      footer={<Button variant="primary" loading={busy} disabled={!changed || sel.length < 2} onClick={async () => { setBusy(true); await run(() => api('workflow', `/batches/${b.id}/assign`, { body: { officerIds: sel, reason: reason || null } }), 'Reviewers reassigned'); setBusy(false); }}>Save assignment</Button>}>
      <div className="form-grid">
        <div className="field">
          <span className="field-label">District officers ({b.district})</span>
          {inDistrict.map((o) => (
            <label key={o.id} className="checkbox"><input type="checkbox" checked={sel.includes(o.id)} onChange={() => toggle(o.id)} />{o.display_name} <span className="muted">({o.username})</span></label>
          ))}
          <span className={sel.length < 2 ? 'err' : 'hint'}>Select at least two officers.</span>
        </div>
        <Field label="Reason (recorded in audit log)" htmlFor="assign-reason">
          <input id="assign-reason" className="input" placeholder="e.g. Officer on leave" value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </div>
    </Card>
  );
}

/* ---------- Eligibility ---------- */
function EligibilityCard({ b, role, run }: { b: any; role: string; run: (fn: () => Promise<any>, ok: string) => Promise<any> }) {
  const confirm = useConfirm();
  const [filter, setFilter] = useState<'all' | 'eligible' | 'ineligible' | 'override'>('all');
  const [q, setQ] = useState('');
  const c = b.candidates as any[];
  const canOverride = (role === 'state_officer' || role === 'admin') && !['approved', 'rejected'].includes(b.status);
  const hasPractical = c.some((x) => x.practical !== null);
  const rows = c.filter((x) => (filter === 'all' || (filter === 'eligible' && x.eligible) || (filter === 'ineligible' && !x.eligible) || (filter === 'override' && x.is_override))
    && (!q || `${x.name} ${x.enrollment_no}`.toLowerCase().includes(q.toLowerCase())));
  const eligible = c.filter((x) => x.eligible).length;

  const override = async (x: any) => {
    const r = await confirm({ title: `Mark ${x.name} as ${x.eligible ? 'not eligible' : 'eligible'}?`, tone: 'primary',
      message: 'The rule engine’s original decision is kept in history; this override is recorded as a new decision with your reason.',
      confirmLabel: 'Record override', input: { label: 'Reason for override', minLength: 5, multiline: true, placeholder: 'e.g. Medical leave documented by centre' } });
    if (r.ok) await run(() => api('workflow', `/candidates/${x.id}/override`, { body: { eligible: !x.eligible, reason: r.value } }), 'Override recorded');
  };

  return (
    <Card title="Eligibility" sub={c.length ? `${eligible} of ${c.length} candidates eligible under rule v${b.rule?.version}${b.rule ? ` — ${b.rule.criteria.map(criterionText).join(', ')}` : ''}` : undefined} flush>
      {c.length === 0 ? <EmptyState icon="file" title="No candidates yet" description={role === 'centre' ? 'Upload a CSV above to evaluate eligibility.' : 'The centre has not uploaded candidates.'} /> : (
        <>
          <div className="card-body" style={{ borderBottom: '1px solid var(--border)' }}>
            <div className="toolbar">
              <Segmented label="Filter candidates" value={filter} onChange={setFilter} options={[
                { value: 'all', label: 'All', count: c.length }, { value: 'eligible', label: 'Eligible', count: eligible },
                { value: 'ineligible', label: 'Not eligible', count: c.length - eligible }, { value: 'override', label: 'Overridden', count: c.filter((x) => x.is_override).length }]} />
              <SearchInput label="Search candidates" value={q} onChange={setQ} placeholder="Search name or enrollment number" />
            </div>
          </div>
          <div className="table-wrap scroll" style={{ maxHeight: 520 }}>
            <table className="table">
              <thead><tr><th>Candidate</th><th className="num">Attendance</th><th className="num">Marks</th>{hasPractical && <th className="num">Practical</th>}<th>Result</th><th>Reasons</th>{canOverride && <th />}</tr></thead>
              <tbody>
                {rows.map((x) => (
                  <tr key={x.id}>
                    <td><div className="cell-primary">{x.name}</div><div className="cell-sub mono">{x.enrollment_no}</div></td>
                    <td className="num">{Number(x.attendance)}%</td><td className="num">{Number(x.marks)}%</td>
                    {hasPractical && <td className="num">{x.practical === null ? '—' : `${Number(x.practical)}%`}</td>}
                    <td className="nowrap">
                      <StatusBadge status={x.eligible ? 'eligible' : 'ineligible'} />{' '}
                      {x.is_override && <Badge tone="warning">Override</Badge>}{' '}
                      <span className="chip" title="Rule version used for this decision">v{x.rule_version}</span>
                    </td>
                    <td className="small">
                      {x.is_override ? <span>Overridden: “{x.override_reason}”</span>
                        : (x.reasons ?? []).filter((r: any) => !r.passed).length === 0 ? <span className="t-success">Meets all criteria</span>
                        : (x.reasons ?? []).filter((r: any) => !r.passed).map((r: any) => (
                          <div key={r.field} className="t-danger">{r.field[0].toUpperCase() + r.field.slice(1)} {r.actual ?? 'missing'}{r.actual !== null ? '%' : ''} — needs {r.op.replace('>=', '≥')} {r.required}%</div>))}
                    </td>
                    {canOverride && <td className="actions"><button className="link-btn" onClick={() => override(x)}>{x.eligible ? 'Mark not eligible' : 'Mark eligible'}</button></td>}
                  </tr>
                ))}
                {!rows.length && <tr><td colSpan={7}><EmptyState icon="search" title="No candidates match" /></td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Card>
  );
}
