import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api, type Session } from '../api';
import { useToast } from '../components/feedback';
import { useLoad } from '../components/useLoad';
import { Alert, Button, Card, EmptyState, Field, Icon, Loading, Meter, PageHeader, SearchInput, StatusBadge, fmtDate } from '../components/ui';

const STATUSES = [
  ['all', 'All statuses'], ['draft', 'Draft'], ['returned', 'Returned'], ['pending_district', 'District review'],
  ['pending_state', 'State approval'], ['approved', 'Approved'], ['rejected', 'Rejected'],
] as const;

export default function BatchesPage({ session }: { session: Session }) {
  const role = session.user.role;
  const [params, setParams] = useSearchParams();
  const status = params.get('status') ?? 'all';
  const [q, setQ] = useState('');
  const [course, setCourse] = useState('all');
  const [showCreate, setShowCreate] = useState(params.get('new') === '1');
  const [newCourse, setNewCourse] = useState('WEB101');
  const [creating, setCreating] = useState(false);
  const toast = useToast();
  const nav = useNavigate();

  const { data, loading, error, reload } = useLoad(async () => {
    const [batches, courses] = await Promise.all([api<any[]>('workflow', '/batches'), api<any[]>('workflow', '/courses')]);
    return { batches, courses };
  }, []);

  const rows = useMemo(() => {
    const term = q.trim().toLowerCase();
    return (data?.batches ?? []).filter((b) =>
      (status === 'all' || b.status === status) && (course === 'all' || b.course_id === course) &&
      (!term || [b.code, b.centre_name, b.course_name, b.district].some((v: string) => v?.toLowerCase().includes(term))));
  }, [data, q, status, course]);

  const create = async () => {
    setCreating(true);
    try {
      const b = await api('workflow', '/batches', { body: { courseId: newCourse } });
      toast.success('Batch created', `${b.code} — upload the candidate CSV next.`);
      nav(`/batches/${b.id}`);
    } catch (e) { toast.error('Could not create batch', (e as Error).message); }
    finally { setCreating(false); }
  };
  const setStatus = (s: string) => { const p = new URLSearchParams(params); s === 'all' ? p.delete('status') : p.set('status', s); p.delete('new'); setParams(p, { replace: true }); };
  const filtered = q || status !== 'all' || course !== 'all';

  return (
    <>
      <PageHeader
        title="Batches"
        description={role === 'centre' ? 'Training batches from your centre, from CSV upload through approval and certificate issuance.'
          : role === 'district_officer' ? `Batches submitted by training centres in ${session.user.district} district.` : 'All training batches across centres and districts.'}
        actions={<>
          <Button icon="refresh" onClick={() => reload()}>Refresh</Button>
          {role === 'centre' && <Button variant="primary" icon="plus" onClick={() => setShowCreate((v) => !v)}>New batch</Button>}
        </>}
      />

      {role === 'centre' && showCreate && (
        <Card title="Create a batch" sub="A batch groups the candidates of one course cohort. You can upload and correct the CSV until you submit it."
          footer={<><Button variant="ghost" onClick={() => setShowCreate(false)}>Cancel</Button><Button variant="primary" loading={creating} onClick={create}>Create batch</Button></>}>
          <div className="form-grid" style={{ maxWidth: 560 }}>
            <Field label="Course" htmlFor="course" hint="Eligibility is evaluated against this course's current rule version.">
              <select id="course" className="select" value={newCourse} onChange={(e) => setNewCourse(e.target.value)}>
                {(data?.courses ?? []).map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name} (rule v{c.rule_version})</option>)}
              </select>
            </Field>
          </div>
        </Card>
      )}

      {error && <Alert tone="danger" title="Could not load batches">{error}</Alert>}

      <Card flush>
        <div className="card-body" style={{ borderBottom: '1px solid var(--border)' }}>
          <div className="toolbar">
            <SearchInput label="Search batches" value={q} onChange={setQ} placeholder="Search by batch code, centre or course" />
            <select className="select" style={{ width: 180 }} aria-label="Filter by status" value={status} onChange={(e) => setStatus(e.target.value)}>
              {STATUSES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
            <select className="select" style={{ width: 200 }} aria-label="Filter by course" value={course} onChange={(e) => setCourse(e.target.value)}>
              <option value="all">All courses</option>
              {(data?.courses ?? []).map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
            </select>
            {filtered && <Button variant="ghost" size="sm" onClick={() => { setQ(''); setCourse('all'); setStatus('all'); }}>Clear filters</Button>}
          </div>
        </div>
        {loading ? <Loading label="Loading batches…" /> : rows.length ? (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Batch</th><th>Course</th><th>Status</th><th className="num">Round</th><th>Eligible</th><th>District approvals</th><th>Created</th><th /></tr></thead>
            <tbody>{rows.map((b) => (
              <tr key={b.id}>
                <td><Link className="cell-primary" to={`/batches/${b.id}`}>{b.code}</Link><div className="cell-sub">{b.centre_name} · {b.district}</div></td>
                <td>{b.course_name}</td>
                <td><StatusBadge status={b.status} /></td>
                <td className="num">{b.round}</td>
                <td style={{ minWidth: 140 }}>{b.candidate_count
                  ? <div className="meter-row"><Meter pct={(b.eligible_count / b.candidate_count) * 100} tone="success" /><span className="v">{b.eligible_count}/{b.candidate_count}</span></div>
                  : <span className="muted">No candidates</span>}</td>
                <td className="nowrap">{['pending_district', 'pending_state', 'approved'].includes(b.status)
                  ? <span className={b.status === 'pending_district' ? '' : 't-success'}>{b.status === 'pending_district' ? `${b.district_approvals} of 2` : 'Complete'}</span>
                  : <span className="muted">—</span>}</td>
                <td className="muted nowrap">{fmtDate(b.created_at)}</td>
                <td className="actions"><Link className="btn btn-ghost btn-sm" to={`/batches/${b.id}`}>Open<Icon name="arrowRight" size={14} /></Link></td>
              </tr>))}
            </tbody>
          </table></div>
        ) : filtered
          ? <EmptyState icon="search" title="No batches match these filters" action={<Button size="sm" onClick={() => { setQ(''); setCourse('all'); setStatus('all'); }}>Clear filters</Button>} />
          : <EmptyState icon="batches" title="No batches yet" description={role === 'centre' ? 'Create a batch, then upload a CSV of candidates.' : 'Batches will appear here once training centres submit them.'}
              action={role === 'centre' ? <Button variant="primary" icon="plus" onClick={() => setShowCreate(true)}>New batch</Button> : undefined} />}
        {!loading && rows.length > 0 && <div className="card-foot" style={{ justifyContent: 'flex-start' }}><span className="small muted">{rows.length} of {data?.batches.length} batches</span></div>}
      </Card>
    </>
  );
}
