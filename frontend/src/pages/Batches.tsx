import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, type Session } from '../api';
import { StatusBadge } from './Verify';

export default function BatchesPage({ session }: { session: Session }) {
  const [batches, setBatches] = useState<any[]>([]);
  const [courses, setCourses] = useState<any[]>([]);
  const [courseId, setCourseId] = useState('WEB101');
  const [escalations, setEscalations] = useState<any[]>([]);
  const [error, setError] = useState('');
  const nav = useNavigate();
  const role = session.user.role;

  const load = () => {
    api('workflow', '/batches').then(setBatches).catch((e) => setError(e.message));
    if (role === 'admin' || role === 'state_officer') api('workflow', '/escalations').then(setEscalations).catch(() => undefined);
  };
  useEffect(() => { load(); api('workflow', '/courses').then(setCourses).catch(() => undefined); }, []);

  const create = async () => {
    try { const b = await api('workflow', '/batches', { body: { courseId } }); nav(`/batches/${b.id}`); }
    catch (e) { setError((e as Error).message); }
  };

  return (
    <>
      <h1>Batches</h1>
      {error && <p className="error">{error}</p>}
      {role === 'centre' && (
        <div className="panel">
          <h2>Create a batch</h2>
          <div className="row">
            <select value={courseId} onChange={(e) => setCourseId(e.target.value)}>
              {courses.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name} (rule v{c.rule_version})</option>)}
            </select>
            <button onClick={create}>Create batch</button>
          </div>
        </div>
      )}
      {escalations.length > 0 && (
        <div className="panel">
          <h2>Awaiting review</h2>
          <table><thead><tr><th>Batch</th><th>Status</th><th>District</th><th>Waiting</th><th></th></tr></thead><tbody>
            {escalations.map((e) => <tr key={e.id}><td><Link to={`/batches/${e.id}`}>{e.code}</Link></td><td><StatusBadge status={e.status} /></td><td>{e.district}</td>
              <td>{e.hours_waiting.toFixed(1)} h</td><td>{e.overdue ? <span className="badge b-bad">overdue (&gt; {e.threshold_hours} h) — escalate</span> : ''}</td></tr>)}
          </tbody></table>
        </div>
      )}
      <div className="panel">
        <table><thead><tr><th>Batch</th><th>Centre</th><th>Course</th><th>Status</th><th>Round</th><th>Candidates</th><th>Eligible</th><th>District approvals</th></tr></thead><tbody>
          {batches.map((b) => (
            <tr key={b.id}>
              <td><Link to={`/batches/${b.id}`}>{b.code}</Link></td><td>{b.centre_name}</td><td>{b.course_name}</td>
              <td><StatusBadge status={b.status} /></td><td>{b.round}</td><td>{b.candidate_count}</td><td>{b.eligible_count}</td><td>{b.district_approvals}/2</td>
            </tr>
          ))}
          {!batches.length && <tr><td colSpan={8} className="muted">No batches yet.</td></tr>}
        </tbody></table>
      </div>
    </>
  );
}
