import { Link } from 'react-router-dom';
import { api, type Session } from '../api';
import { useLoad } from '../components/useLoad';
import { Alert, Card, EmptyState, Icon, Loading, Meter, PageHeader, ROLE_LABEL, Stat, StatusBadge, fmtTime, relTime } from '../components/ui';

export const AUDIT_LABEL: Record<string, string> = {
  'batch.created': 'Batch created', 'candidates.uploaded': 'Candidates uploaded', 'batch.submitted': 'Submitted for review', 'batch.resubmitted': 'Resubmitted',
  'review.district.approve': 'District approval', 'review.district.return': 'Returned by district', 'review.district.reject': 'Rejected by district',
  'review.state.approve': 'State approval', 'review.state.return': 'Returned by state', 'review.state.reject': 'Rejected by state',
  'officers.reassigned': 'Officers reassigned', 'eligibility.overridden': 'Eligibility overridden', 'rule.published': 'Rule version published',
  'correction.requested': 'Correction requested', 'correction.approved': 'Correction approved', 'correction.rejected': 'Correction rejected',
};

interface Todo { id: string; title: string; detail: string; to: string; cta: string; tone: 'warning' | 'info' | 'danger' }

export default function OverviewPage({ session }: { session: Session }) {
  const role = session.user.role;
  const elevated = role === 'admin' || role === 'state_officer';
  const { data, loading, error, updatedAt } = useLoad(async () => {
    const [batches, escalations, audit, corrections] = await Promise.all([
      api<any[]>('workflow', '/batches'),
      elevated ? api<any[]>('workflow', '/escalations') : Promise.resolve([]),
      elevated ? api<any[]>('workflow', '/audit') : Promise.resolve([]),
      role === 'admin' ? api<any[]>('workflow', '/corrections') : Promise.resolve([]),
    ]);
    return { batches, escalations, audit, corrections };
  }, [], { intervalMs: 5000 });

  if (loading) return <Loading />;
  if (error || !data) return <Alert tone="danger" title="Could not load the overview">{error}</Alert>;
  const { batches, escalations, audit, corrections } = data;
  const by = (s: string) => batches.filter((b) => b.status === s);
  const candidates = batches.reduce((a, b) => a + b.candidate_count, 0);
  const eligible = batches.reduce((a, b) => a + b.eligible_count, 0);

  const todos: Todo[] = [];
  if (role === 'centre') {
    for (const b of by('returned')) todos.push({ id: b.id, title: b.code, detail: 'Returned by a reviewer — correct the data and resubmit.', to: `/batches/${b.id}`, cta: 'Review & resubmit', tone: 'warning' });
    for (const b of by('draft')) todos.push({ id: b.id, title: b.code, detail: b.candidate_count ? `${b.candidate_count} candidates uploaded — ready to submit.` : 'No candidates uploaded yet.', to: `/batches/${b.id}`, cta: b.candidate_count ? 'Submit for approval' : 'Upload CSV', tone: 'info' });
  }
  if (role === 'district_officer') {
    for (const b of by('pending_district')) todos.push({ id: b.id, title: b.code, detail: `${b.centre_name} · ${b.district_approvals} of 2 district approvals recorded`, to: `/batches/${b.id}`, cta: 'Review', tone: 'info' });
  }
  if (role === 'state_officer' || role === 'admin') {
    for (const e of escalations.filter((x) => x.overdue)) todos.push({ id: `e${e.id}`, title: e.code, detail: `Waiting ${Math.round(e.hours_waiting)} h at ${e.status === 'pending_state' ? 'state approval' : 'district review'} — over the ${e.threshold_hours} h target.`, to: `/batches/${e.id}`, cta: role === 'admin' ? 'Reassign' : 'Open', tone: 'danger' });
  }
  if (role === 'state_officer') {
    for (const b of by('pending_state')) todos.push({ id: b.id, title: b.code, detail: `${b.centre_name} · ${b.eligible_count} eligible of ${b.candidate_count} — district approvals complete.`, to: `/batches/${b.id}`, cta: 'Final review', tone: 'info' });
  }
  if (role === 'admin') {
    const pend = corrections.filter((c) => c.status === 'pending').length;
    if (pend) todos.push({ id: 'corr', title: `${pend} correction request${pend > 1 ? 's' : ''}`, detail: 'Candidates are waiting for a decision on certificate corrections.', to: '/admin', cta: 'Review corrections', tone: 'warning' });
  }

  const statusOrder = ['draft', 'returned', 'pending_district', 'pending_state', 'approved', 'rejected'];
  const recent = [...batches].sort((a, b) => +new Date(b.updated_at) - +new Date(a.updated_at)).slice(0, 6);

  return (
    <>
      <PageHeader
        title="Overview"
        description={`${session.user.displayName} · ${ROLE_LABEL[role]}${session.user.district ? `, ${session.user.district} district` : ''}`}
        actions={<>
          <span className="small muted row" style={{ gap: 6 }}><span className="health-dot ok" />Live · updated {fmtTime(updatedAt)}</span>
          {role === 'centre' ? <Link className="btn btn-primary" to="/batches?new=1"><Icon name="plus" size={15} />New batch</Link> : <Link className="btn btn-secondary" to="/batches">All batches</Link>}
        </>}
      />

      <div className="stats">
        <Stat label="Batches" value={batches.length} hint={role === 'centre' ? 'at your centre' : role === 'district_officer' ? `in ${session.user.district}` : 'across all centres'} />
        <Stat label="Awaiting review" value={by('pending_district').length + by('pending_state').length} hint={`${by('pending_district').length} district · ${by('pending_state').length} state`} tone="accent" />
        <Stat label="Approved" value={by('approved').length} hint="certificates issued" tone="success" />
        <Stat label="Candidates eligible" value={candidates ? `${Math.round((eligible / candidates) * 100)}%` : '—'} hint={`${eligible} of ${candidates} candidates`} />
      </div>

      <div className="cols-main">
        <div>
          <Card title="Needs your attention" sub={todos.length ? `${todos.length} item${todos.length > 1 ? 's' : ''}` : undefined} flush>
            {todos.length ? (
              <ul className="list-plain">
                {todos.slice(0, 8).map((t) => (
                  <li key={t.id}>
                    <div className="row" style={{ gap: 12, flexWrap: 'nowrap', minWidth: 0 }}>
                      <span className={`t-${t.tone === 'info' ? 'accent' : t.tone}`}><Icon name={t.tone === 'danger' ? 'clock' : t.tone === 'warning' ? 'alert' : 'arrowRight'} size={17} /></span>
                      <div style={{ minWidth: 0 }}><div className="cell-primary">{t.title}</div><div className="cell-sub">{t.detail}</div></div>
                    </div>
                    <Link className="btn btn-secondary btn-sm" to={t.to}>{t.cta}</Link>
                  </li>
                ))}
              </ul>
            ) : <EmptyState icon="checkCircle" title="You're all caught up" description="Nothing is waiting for you right now." />}
          </Card>

          <Card title="Recently updated batches" actions={<Link to="/batches" className="small">View all</Link>} flush>
            {recent.length ? (
              <div className="table-wrap"><table className="table">
                <thead><tr><th>Batch</th><th>Course</th><th>Status</th><th>Eligible</th><th>Updated</th></tr></thead>
                <tbody>{recent.map((b) => (
                  <tr key={b.id}>
                    <td><Link to={`/batches/${b.id}`} className="cell-primary">{b.code}</Link><div className="cell-sub">{b.centre_name}</div></td>
                    <td>{b.course_name}</td>
                    <td><StatusBadge status={b.status} /></td>
                    <td style={{ minWidth: 120 }}><div className="meter-row"><Meter pct={b.candidate_count ? (b.eligible_count / b.candidate_count) * 100 : 0} tone="success" /><span className="v">{b.eligible_count}/{b.candidate_count}</span></div></td>
                    <td className="muted nowrap">{relTime(b.updated_at)}</td>
                  </tr>))}
                </tbody>
              </table></div>
            ) : <EmptyState icon="batches" title="No batches yet" description={role === 'centre' ? 'Create a batch and upload a candidate CSV to get started.' : 'Batches appear here once training centres submit them.'} />}
          </Card>
        </div>

        <div>
          <Card title="Batch pipeline" flush>
            <ul className="list-plain">
              {statusOrder.map((s) => (
                <li key={s}><Link to={`/batches?status=${s}`}><StatusBadge status={s} /></Link><span className="strong" style={{ fontVariantNumeric: 'tabular-nums' }}>{by(s).length}</span></li>
              ))}
            </ul>
          </Card>
          {elevated && (
            <Card title="Recent activity" flush>
              {audit.length ? (
                <div className="card-body">
                  <ul className="timeline">
                    {audit.slice(0, 8).map((a) => (
                      <li key={a.id}>
                        <span className={`pip ${a.action.endsWith('approve') || a.action.endsWith('approved') ? 'success' : a.action.endsWith('reject') || a.action.endsWith('rejected') ? 'danger' : a.action.endsWith('return') || a.action.includes('override') ? 'warning' : 'accent'}`} />
                        <div><div className="what">{AUDIT_LABEL[a.action] ?? a.action}</div><div className="when">{a.actor ?? 'system'} · {relTime(a.created_at)}</div></div>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : <EmptyState title="No activity recorded yet" />}
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
