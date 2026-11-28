import { useEffect, useMemo, useState } from 'react';
import { api, type Session } from '../api';
import { useConfirm, useToast } from '../components/feedback';
import { useLoad } from '../components/useLoad';
import {
  Alert, Badge, Button, Card, EmptyState, Field, Icon, Loading, Meter, PageHeader, SearchInput, Segmented, Stat, StatusBadge, criterionText, fmtDate,
} from '../components/ui';

interface Criterion { field: string; op: string; value: number }
const FIELDS = ['attendance', 'marks', 'practical'];
const OPS = ['>=', '>', '<=', '<', '=='];
const key = (c: Criterion[]) => JSON.stringify(c);

export default function SimulatorPage({ session }: { session: Session }) {
  const toast = useToast();
  const confirm = useConfirm();
  const { data: courses } = useLoad(() => api<any[]>('workflow', '/courses'), []);
  const [courseId, setCourseId] = useState('WEB101');
  const [versions, setVersions] = useState<any[] | null>(null);
  const [criteria, setCriteria] = useState<Criterion[]>([]);
  const [result, setResult] = useState<any>(null);
  const [resultKey, setResultKey] = useState('');
  const [running, setRunning] = useState(false);
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');

  const loadCourse = async (cid: string) => {
    setVersions(null); setResult(null); setError('');
    try {
      const v = await api<any[]>('workflow', `/courses/${cid}/rules`);
      setVersions(v); setCriteria(v[0].criteria.map((c: Criterion) => ({ ...c })));
    } catch (e) { setError((e as Error).message); }
  };
  useEffect(() => { void loadCourse(courseId); }, [courseId]);

  const current: Criterion[] = versions?.[0]?.criteria ?? [];
  const changes = useMemo(() => {
    const out: string[] = [];
    criteria.forEach((c) => {
      const m = current.find((x) => x.field === c.field);
      if (!m) out.push(`Add ${criterionText(c)}`);
      else if (m.op !== c.op || m.value !== c.value) out.push(`${criterionText(m)} → ${criterionText(c)}`);
    });
    current.forEach((m) => { if (!criteria.some((c) => c.field === m.field)) out.push(`Remove ${criterionText(m)}`); });
    return out;
  }, [criteria, current]);
  const duplicateField = new Set(criteria.map((c) => c.field)).size !== criteria.length;
  const invalidValue = criteria.some((c) => !Number.isFinite(c.value) || c.value < 0 || c.value > 100);
  const stale = !!result && resultKey !== `${courseId}:${key(criteria)}`;

  const run = async () => {
    setRunning(true); setError('');
    try { setResult(await api('workflow', '/simulator/run', { body: { courseId, criteria } })); setResultKey(`${courseId}:${key(criteria)}`); }
    catch (e) { setError((e as Error).message); }
    finally { setRunning(false); }
  };
  const publish = async () => {
    const nextV = (versions?.[0]?.version ?? 0) + 1;
    const r = await confirm({ title: `Publish rule v${nextV} for ${courseId}?`, tone: 'danger', confirmLabel: `Publish v${nextV}`,
      message: <>New uploads will be evaluated with <b>{criteria.map(criterionText).join(', ')}</b>. Existing decisions, approved batches and issued certificates keep the version they were decided under.</>,
      input: { label: 'Change notes', initial: notes, minLength: 5, placeholder: 'e.g. Raise pass mark to 65% from the next cohort' } });
    if (!r.ok) return;
    try {
      const v = await api('workflow', `/courses/${courseId}/rules`, { body: { criteria, notes: r.value } });
      toast.success(`Rule v${v.version} published`, 'It applies to future evaluations only.');
      setNotes(''); await loadCourse(courseId);
    } catch (e) { toast.error('Publish failed', (e as Error).message); }
  };
  const setC = (i: number, patch: Partial<Criterion>) => setCriteria(criteria.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const course = courses?.find((c) => c.id === courseId);

  return (
    <>
      <PageHeader title="Policy impact simulator"
        description="Test a change to a course’s qualifying rule against every live candidate before publishing it."
        actions={<select className="select" style={{ width: 340 }} aria-label="Course" value={courseId} onChange={(e) => setCourseId(e.target.value)}>
          {(courses ?? []).map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
        </select>} />

      <Alert tone="info" title="Simulations are read-only">
        Each run executes in a read-only database transaction. It never changes batches, eligibility decisions or issued certificates. Publishing creates a new rule version that applies only to future evaluations.
      </Alert>
      {error && <Alert tone="danger" title="Simulation failed">{error}</Alert>}

      {!versions ? <Loading /> : (
        <div className="cols-2" style={{ marginBottom: 20 }}>
          <Card title={<>Current rule <span className="chip">v{versions[0].version}</span></>} sub={`${course?.name ?? courseId} · published ${fmtDate(versions[0].published_at)}${versions[0].notes ? ` · “${versions[0].notes}”` : ''}`}>
            <ul className="rule-list">{current.map((c) => <li key={c.field}><span className="rule-field">{c.field}</span><span>{c.op.replace('>=', '≥').replace('<=', '≤')} {c.value}%</span></li>)}</ul>
            {versions.length > 1 && (
              <>
                <div className="field-label mt-16" style={{ marginBottom: 6 }}>Earlier versions</div>
                <ul className="rule-list">{versions.slice(1).map((v) => (
                  <li key={v.id}><span className="chip">v{v.version}</span><span className="muted small">{v.criteria.map(criterionText).join(' · ')}</span><span className="muted small" style={{ marginLeft: 'auto' }}>{fmtDate(v.published_at)}</span></li>))}
                </ul>
              </>
            )}
          </Card>

          <Card title="Proposed rule" sub={changes.length ? `${changes.length} change${changes.length > 1 ? 's' : ''} from v${versions[0].version}` : 'Identical to the current rule — adjust a threshold to compare'}
            footer={<>
              <Button variant="ghost" disabled={!changes.length} onClick={() => setCriteria(current.map((c) => ({ ...c })))}>Reset</Button>
              <Button variant="primary" icon="play" loading={running} disabled={!criteria.length || duplicateField || invalidValue} onClick={run}>Run simulation</Button>
            </>}>
            {criteria.map((c, i) => {
              const base = current.find((x) => x.field === c.field);
              const changed = !base || base.value !== c.value || base.op !== c.op;
              return (
                <div className="criterion-row" key={i}>
                  <select className="select input-sm" aria-label="Field" value={c.field} onChange={(e) => setC(i, { field: e.target.value })}>{FIELDS.map((f) => <option key={f} value={f}>{f[0].toUpperCase() + f.slice(1)}</option>)}</select>
                  <select className="select input-sm" aria-label="Operator" value={c.op} onChange={(e) => setC(i, { op: e.target.value })}>{OPS.map((o) => <option key={o} value={o}>{o.replace('>=', '≥').replace('<=', '≤')}</option>)}</select>
                  <input className={`input input-sm${c.value < 0 || c.value > 100 ? ' invalid' : ''}`} type="number" min={0} max={100} aria-label="Threshold" value={c.value} onChange={(e) => setC(i, { value: Number(e.target.value) })} />
                  <input type="range" min={0} max={100} aria-label={`${c.field} threshold slider`} value={c.value} onChange={(e) => setC(i, { value: Number(e.target.value) })} />
                  <div className="row" style={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                    {changed && <Badge tone="info">{base ? `was ${base.value}` : 'new'}</Badge>}
                    <button className="icon-btn" style={{ width: 28, height: 28 }} aria-label={`Remove ${c.field} criterion`} disabled={criteria.length === 1} onClick={() => setCriteria(criteria.filter((_, j) => j !== i))}><Icon name="x" size={14} /></button>
                  </div>
                </div>
              );
            })}
            {duplicateField && <p className="small t-danger mt-8">Each field can appear only once.</p>}
            {invalidValue && <p className="small t-danger mt-8">Thresholds must be between 0 and 100.</p>}
            <div className="row mt-12">
              <Button size="sm" variant="ghost" icon="plus" disabled={criteria.length >= FIELDS.length}
                onClick={() => setCriteria([...criteria, { field: FIELDS.find((f) => !criteria.some((c) => c.field === f)) ?? 'practical', op: '>=', value: 50 }])}>Add criterion</Button>
            </div>
          </Card>
        </div>
      )}

      {!result && versions && !running && (
        <Card><EmptyState icon="sliders" title="Run a simulation to see its impact" description="Adjust the proposed rule, then run the simulation to compare eligibility, centre pass rates and affected candidates." /></Card>
      )}
      {result && <Results result={result} stale={stale} />}

      {result && session.user.role === 'admin' && (
        <Card title="Publish this rule" sub="Creates an immutable new version. Only future CSV uploads and re-uploads use it."
          footer={<Button variant="danger" disabled={stale || !changes.length} onClick={publish}>Publish as v{(versions?.[0]?.version ?? 0) + 1}…</Button>}>
          <Field label="Change notes" htmlFor="notes" hint={stale ? 'The proposal changed after the last run — run the simulation again before publishing.' : !changes.length ? 'The proposal is identical to the current rule.' : 'You can edit these notes in the confirmation step.'}>
            <input id="notes" className="input" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Why is this rule changing?" />
          </Field>
        </Card>
      )}
    </>
  );
}

function Results({ result, stale }: { result: any; stale: boolean }) {
  const s = result.summary;
  const [filter, setFilter] = useState<'all' | 'becomes_ineligible' | 'becomes_eligible'>('all');
  const [q, setQ] = useState('');
  const delta = Math.round((s.proposedPassRate - s.currentPassRate) * 100) / 100;
  const affected = (result.affected as any[]).filter((a) => (filter === 'all' || a.change === filter) && (!q || `${a.name} ${a.enrollmentNo} ${a.centre}`.toLowerCase().includes(q.toLowerCase())));
  const cls = (d: number) => (d > 0 ? 'delta-up' : d < 0 ? 'delta-down' : 'delta-flat');
  return (
    <>
      {stale && <Alert tone="warning" title="These results are out of date">The proposed rule has changed since this simulation ran. Run it again to refresh.</Alert>}
      <div style={{ opacity: stale ? 0.6 : 1 }}>
        <div className="stats">
          <Stat label="Eligible today" value={<>{s.currentEligible} <span className="small muted">{s.currentPassRate}%</span></>} hint={`of ${s.totalCandidates} candidates · rule v${result.currentRule.version}`} />
          <Stat label="Eligible under proposal" value={<>{s.proposedEligible} <span className="small muted">{s.proposedPassRate}%</span></>} hint={<span className={cls(delta)}>{delta > 0 ? '+' : ''}{delta} percentage points</span>} tone="accent" />
          <Stat label="Would become ineligible" value={<span className={s.becomeIneligible ? 't-danger' : ''}>{s.becomeIneligible}</span>} tone={s.becomeIneligible ? 'danger' : undefined} />
          <Stat label="Would become eligible" value={<span className={s.becomeEligible ? 't-success' : ''}>{s.becomeEligible}</span>} tone={s.becomeEligible ? 'success' : undefined} />
          <Stat label="In approved batches" value={s.frozenAffected} hint="protected — decisions stay unchanged" />
        </div>

        <div className="cols-main" style={{ marginBottom: 20 }}>
          <Card title="Centre-wise pass rate" sub="Current recorded outcome vs. outcome under the proposal" flush>
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Centre</th><th className="num">Candidates</th><th style={{ minWidth: 150 }}>Current</th><th style={{ minWidth: 150 }}>Proposed</th><th className="num">Change</th></tr></thead>
              <tbody>{result.centres.map((c: any) => (
                <tr key={c.centreId}>
                  <td className="cell-primary">{c.centreName}</td>
                  <td className="num">{c.total}</td>
                  <td><div className="meter-row"><Meter pct={c.currentPassRate} tone="muted" /><span className="v">{c.currentPassRate}%</span></div></td>
                  <td><div className="meter-row"><Meter pct={c.proposedPassRate} /><span className="v">{c.proposedPassRate}%</span></div></td>
                  <td className={`num ${cls(c.delta)}`}>{c.delta > 0 ? '+' : ''}{c.delta} pts</td>
                </tr>))}
              </tbody>
            </table></div>
          </Card>
          <Card title="Historical comparison" sub="The same cohort under every published version" flush>
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Version</th><th className="num">Cohort pass</th><th className="num">Recorded</th></tr></thead>
              <tbody>{result.history.map((h: any) => (
                <tr key={h.label}>
                  <td>{h.label === 'proposed' ? <Badge tone="info">Proposed</Badge> : <span className="chip">{h.label}</span>}<div className="cell-sub">{h.criteria.map(criterionText).join(' · ')}</div></td>
                  <td className="num strong">{h.cohortPassRate}%</td>
                  <td className="num muted">{h.recordedDecisions ? <>{h.recordedPassRate}%<div className="cell-sub">{h.recordedDecisions} decisions</div></> : '—'}</td>
                </tr>))}
              </tbody>
            </table></div>
          </Card>
        </div>

        <Card title="Affected candidates" sub={`${result.affectedTotal} candidate${result.affectedTotal === 1 ? '' : 's'} would change outcome${result.affectedTotal > result.affected.length ? ` (showing first ${result.affected.length})` : ''}`} flush>
          {result.affectedTotal === 0 ? <EmptyState icon="checkCircle" title="No candidate changes outcome" description="Every candidate keeps the same eligibility under the proposal." /> : (
            <>
              <div className="card-body" style={{ borderBottom: '1px solid var(--border)' }}>
                <div className="toolbar">
                  <Segmented label="Filter affected candidates" value={filter} onChange={setFilter} options={[
                    { value: 'all', label: 'All', count: result.affected.length },
                    { value: 'becomes_ineligible', label: 'Become ineligible', count: s.becomeIneligible },
                    { value: 'becomes_eligible', label: 'Become eligible', count: s.becomeEligible }]} />
                  <SearchInput label="Search affected candidates" value={q} onChange={setQ} placeholder="Search name, enrollment or centre" />
                </div>
              </div>
              <div className="table-wrap scroll">
                <table className="table">
                  <thead><tr><th>Candidate</th><th>Centre / batch</th><th className="num">Attendance</th><th className="num">Marks</th><th>Change</th><th>Reason</th></tr></thead>
                  <tbody>{affected.map((a) => (
                    <tr key={a.candidateId}>
                      <td><div className="cell-primary">{a.name}</div><div className="cell-sub mono">{a.enrollmentNo}</div></td>
                      <td>{a.centre}<div className="cell-sub">{a.batchCode} · <StatusBadge status={a.batchStatus} /></div></td>
                      <td className="num">{a.attendance}%</td><td className="num">{a.marks}%</td>
                      <td className="nowrap">{a.change === 'becomes_ineligible' ? <Badge tone="danger">Becomes ineligible</Badge> : <Badge tone="success">Becomes eligible</Badge>}
                        {a.frozen && <div className="cell-sub"><Icon name="lock" size={12} /> Protected — batch approved</div>}</td>
                      <td className="small muted">{a.failedCriteria.length ? a.failedCriteria.map((f: string) => f.replace('>=', '≥').replace('<=', '≤').replace(/^w/, (ch) => ch.toUpperCase())).join('; ') : 'Meets all proposed criteria'}</td>
                    </tr>))}
                    {!affected.length && <tr><td colSpan={6}><EmptyState icon="search" title="No candidates match" /></td></tr>}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </Card>
      </div>
    </>
  );
}
