import { useEffect, useState } from 'react';
import { api, type Session } from '../api';
import { StatusBadge } from './Verify';

interface Criterion { field: string; op: string; value: number }

export default function SimulatorPage({ session }: { session: Session }) {
  const [courses, setCourses] = useState<any[]>([]);
  const [courseId, setCourseId] = useState('WEB101');
  const [versions, setVersions] = useState<any[]>([]);
  const [criteria, setCriteria] = useState<Criterion[]>([]);
  const [result, setResult] = useState<any>(null);
  const [msg, setMsg] = useState('');
  const [notes, setNotes] = useState('');

  const loadCourse = async (cid: string) => {
    const v = await api('workflow', `/courses/${cid}/rules`);
    setVersions(v);
    setCriteria(v[0].criteria.map((c: Criterion) => ({ ...c })));
    setResult(null);
  };
  useEffect(() => { api('workflow', '/courses').then(setCourses); }, []);
  useEffect(() => { void loadCourse(courseId); }, [courseId]);

  const run = async () => {
    setMsg('');
    try { setResult(await api('workflow', '/simulator/run', { body: { courseId, criteria } })); } catch (e) { setMsg((e as Error).message); }
  };
  const publish = async () => {
    if (!window.confirm('Publish as a new rule version? It applies to future evaluations only; existing decisions keep their version.')) return;
    try { const r = await api('workflow', `/courses/${courseId}/rules`, { body: { criteria, notes } }); setMsg(`Published v${r.version}`); await loadCourse(courseId); }
    catch (e) { setMsg((e as Error).message); }
  };
  const setC = (i: number, patch: Partial<Criterion>) => setCriteria(criteria.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const s = result?.summary;

  return (
    <>
      <h1>Policy Impact Simulator</h1>
      <p className="muted">Change a course's qualifying rule and see who it affects before you publish. Simulations run in a read-only database transaction and never change batches, decisions or certificates.</p>
      <div className="panel">
        <div className="row">
          <select value={courseId} onChange={(e) => setCourseId(e.target.value)}>{courses.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}</select>
          <span className="muted">Current: v{versions[0]?.version} — {versions[0]?.criteria.map((c: Criterion) => `${c.field} ${c.op} ${c.value}`).join(', ')}</span>
        </div>
        <h3>Proposed rule</h3>
        {criteria.map((c, i) => (
          <div className="row" key={i}>
            <select value={c.field} onChange={(e) => setC(i, { field: e.target.value })}>{['attendance', 'marks', 'practical'].map((f) => <option key={f}>{f}</option>)}</select>
            <select value={c.op} onChange={(e) => setC(i, { op: e.target.value })}>{['>=', '>', '<=', '<', '=='].map((o) => <option key={o}>{o}</option>)}</select>
            <input type="number" min={0} max={100} value={c.value} onChange={(e) => setC(i, { value: Number(e.target.value) })} style={{ width: 90 }} />
            <input type="range" min={0} max={100} value={c.value} onChange={(e) => setC(i, { value: Number(e.target.value) })} />
            <button className="link" onClick={() => setCriteria(criteria.filter((_, j) => j !== i))}>remove</button>
          </div>
        ))}
        <div className="row">
          <button className="secondary" onClick={() => setCriteria([...criteria, { field: 'practical', op: '>=', value: 50 }])}>+ criterion</button>
          <button onClick={run}>Simulate impact</button>
          {session.user.role === 'admin' && result && <><input placeholder="Change notes" value={notes} onChange={(e) => setNotes(e.target.value)} /><button className="danger" onClick={publish}>Publish as new version</button></>}
        </div>
        {msg && <p>{msg}</p>}
      </div>

      {result && (
        <>
          <div className="grid">
            <div className="stat"><div className="v">{s.totalCandidates}</div><div className="l">candidates evaluated</div></div>
            <div className="stat"><div className="v">{s.currentEligible} <small className="muted">({s.currentPassRate}%)</small></div><div className="l">eligible today</div></div>
            <div className="stat"><div className="v">{s.proposedEligible} <small className="muted">({s.proposedPassRate}%)</small></div><div className="l">eligible under proposal</div></div>
            <div className="stat"><div className="v error">{s.becomeIneligible}</div><div className="l">would become ineligible</div></div>
            <div className="stat"><div className="v ok">{s.becomeEligible}</div><div className="l">would become eligible</div></div>
            <div className="stat"><div className="v">{s.frozenAffected}</div><div className="l">in approved batches (protected, unchanged)</div></div>
          </div>
          <div className="grid3" style={{ marginTop: 16 }}>
            <div className="panel"><h2>Centre-wise pass rate</h2>
              <table><thead><tr><th>Centre</th><th>Now</th><th>Proposed</th><th>Change</th></tr></thead><tbody>
                {result.centres.map((c: any) => <tr key={c.centreId}><td>{c.centreName}<br /><small className="muted">{c.total} candidates</small></td>
                  <td>{c.currentPassRate}%<div className="bar"><span style={{ width: `${c.currentPassRate}%` }} /></div></td>
                  <td>{c.proposedPassRate}%<div className="bar"><span style={{ width: `${c.proposedPassRate}%` }} /></div></td>
                  <td className={c.delta < 0 ? 'error' : c.delta > 0 ? 'ok' : 'muted'}>{c.delta > 0 ? '+' : ''}{c.delta} pts</td></tr>)}
              </tbody></table>
            </div>
            <div className="panel"><h2>Historical comparison</h2>
              <p className="muted">The same cohort evaluated under every published version and the proposal, alongside the pass rate actually recorded under each version.</p>
              <table><thead><tr><th>Version</th><th>Rule</th><th>Cohort pass rate</th><th>Recorded decisions</th></tr></thead><tbody>
                {result.history.map((h: any) => <tr key={h.label}><td>{h.label}</td><td className="muted">{h.criteria.map((c: Criterion) => `${c.field}${c.op}${c.value}`).join(', ')}</td>
                  <td>{h.cohortPassRate}%</td><td>{h.recordedDecisions ? `${h.recordedDecisions} @ ${h.recordedPassRate}%` : '-'}</td></tr>)}
              </tbody></table>
            </div>
          </div>
          <div className="panel"><h2>Candidates affected ({result.affectedTotal})</h2>
            <div className="scroll"><table><thead><tr><th>Enrollment</th><th>Name</th><th>Centre</th><th>Batch</th><th>Att.</th><th>Marks</th><th>Change</th><th>Why</th></tr></thead><tbody>
              {result.affected.map((a: any) => <tr key={a.candidateId}><td>{a.enrollmentNo}</td><td>{a.name}</td><td>{a.centre}</td><td>{a.batchCode} <StatusBadge status={a.batchStatus} />{a.frozen && <small className="muted"> protected</small>}</td>
                <td>{a.attendance}</td><td>{a.marks}</td><td>{a.change === 'becomes_ineligible' ? <span className="badge b-bad">becomes ineligible</span> : <span className="badge b-ok">becomes eligible</span>}</td>
                <td className="muted">{a.failedCriteria.join('; ')}</td></tr>)}
              {!result.affected.length && <tr><td colSpan={8} className="muted">No candidate changes outcome.</td></tr>}
            </tbody></table></div>
            <p className="muted">{result.note}</p>
          </div>
        </>
      )}
    </>
  );
}
