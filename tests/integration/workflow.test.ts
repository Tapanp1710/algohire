import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Faults, MemoryBroker, relayOutboxOnce, type Pool } from '@algohire/shared';
import { buildWorkflowApp, runEscalations, seed, WORKFLOW_FAULTS } from '../../services/workflow/src/app.js';
import { freshDb, testLog } from '../helpers/env.js';

let pool: Pool;
let app: ReturnType<typeof buildWorkflowApp>;
const faults = new Faults(WORKFLOW_FAULTS);
const broker = new MemoryBroker();
const tokens: Record<string, string> = {};

const CSV = [
  'enrollment_no,name,phone,attendance,marks',
  'WF-001,Asha Rao,9876543210,90,85',
  'WF-002,Bilal Khan,9876543211,80,62',
  'WF-003,Chitra Iyer,9876543212,70,90',
  'WF-004,Dev Patel,9876543213,95,58',
].join('\n');

async function login(u: string) {
  const r = await request(app).post('/auth/login').send({ username: u, password: 'demo123' });
  expect(r.status).toBe(200);
  tokens[u] = r.body.token;
}
const as = (u: string) => ({ Authorization: `Bearer ${tokens[u]}` });

async function newBatch(csv = CSV) {
  const b = await request(app).post('/batches').set(as('centre1')).send({ courseId: 'WEB101' });
  expect(b.status).toBe(201);
  const up = await request(app).put(`/batches/${b.body.id}/candidates`).set(as('centre1')).set('Content-Type', 'text/csv').send(csv);
  expect(up.status).toBe(200);
  return { id: b.body.id as string, upload: up.body };
}

beforeAll(async () => {
  pool = await freshDb('algohire_test_workflow', 'workflow');
  await seed(pool);
  app = buildWorkflowApp({ pool, broker, faults, log: testLog });
  for (const u of ['centre1', 'officer1', 'officer2', 'officer3', 'officer4', 'state1', 'admin1']) await login(u);
});
afterAll(async () => { await pool.end(); });

describe('eligibility + CSV upload', () => {
  it('calculates eligibility against the current rule version and links decisions to it', async () => {
    const { id, upload } = await newBatch();
    expect(upload).toMatchObject({ count: 4, eligible: 2, ineligible: 2, ruleVersion: 1 });
    const d = await request(app).get(`/batches/${id}`).set(as('centre1'));
    const byEn = Object.fromEntries(d.body.candidates.map((c: any) => [c.enrollment_no, c]));
    expect(byEn['WF-001'].eligible).toBe(true);
    expect(byEn['WF-002'].eligible).toBe(true);
    expect(byEn['WF-003'].eligible).toBe(false); // attendance 70 < 75
    expect(byEn['WF-004'].eligible).toBe(false); // marks 58 < 60
    expect(byEn['WF-003'].rule_version).toBe(1);
  });

  it('rejects an invalid CSV with row-level errors and saves nothing', async () => {
    const b = await request(app).post('/batches').set(as('centre1')).send({ courseId: 'DATA201' });
    const bad = 'enrollment_no,name,phone,attendance,marks\nOK-001,Good Row,9876543210,90,90\nBAD-1,X,123,150,70\n';
    const r = await request(app).put(`/batches/${b.body.id}/candidates`).set(as('centre1')).set('Content-Type', 'text/csv').send(bad);
    expect(r.status).toBe(422);
    expect(r.body.errors.filter((e: any) => e.row === 3).length).toBe(3);
    const n = await pool.query(`SELECT count(*)::int AS n FROM candidates WHERE batch_id=$1`, [b.body.id]);
    expect(n.rows[0].n).toBe(0);
  });
});

describe('approval workflow', () => {
  it('two concurrent district approvals cause exactly one transition; state approval emits one event', async () => {
    const { id } = await newBatch(CSV.replace(/WF-/g, 'AP-'));
    expect((await request(app).post(`/batches/${id}/submit`).set(as('centre1'))).status).toBe(200);

    // officer1 double-submits while officer2 approves at the same time
    const results = await Promise.all([
      request(app).post(`/batches/${id}/review`).set(as('officer1')).send({ decision: 'approve' }),
      request(app).post(`/batches/${id}/review`).set(as('officer1')).send({ decision: 'approve' }),
      request(app).post(`/batches/${id}/review`).set(as('officer2')).send({ decision: 'approve' }),
    ]);
    const ok = results.filter((r) => r.status === 200);
    expect(ok).toHaveLength(2);
    expect(results.filter((r) => r.status === 409)).toHaveLength(1);
    expect(ok.filter((r) => r.body.transitioned && r.body.to === 'pending_state')).toHaveLength(1);

    // a third district officer is now too late
    expect((await request(app).post(`/batches/${id}/review`).set(as('officer3')).send({ decision: 'approve' })).status).toBe(409);
    // wrong district officer is forbidden at the right stage
    const audit = await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE entity_id=$1 AND to_status='pending_state' AND from_status='pending_district'`, [id]);
    expect(audit.rows[0].n).toBe(1);

    const [s1, s2] = await Promise.all([
      request(app).post(`/batches/${id}/review`).set(as('state1')).send({ decision: 'approve' }),
      request(app).post(`/batches/${id}/review`).set(as('state1')).send({ decision: 'approve' }),
    ]);
    expect([s1.status, s2.status].sort()).toEqual([200, 409]);
    const ev = await pool.query(`SELECT * FROM outbox WHERE type='batch.approved' AND aggregate_id=$1`, [id]);
    expect(ev.rowCount).toBe(1);
    expect(ev.rows[0].payload.candidates.map((c: any) => c.enrollmentNo).sort()).toEqual(['AP-001', 'AP-002']);

    await relayOutboxOnce(pool, broker);
    expect(broker.published.filter((e) => e.aggregateId === id)).toHaveLength(1);
  });

  it('enforces role, district and assignment rules', async () => {
    const { id } = await newBatch(CSV.replace(/WF-/g, 'RB-'));
    expect((await request(app).post(`/batches/${id}/review`).set(as('centre1')).send({ decision: 'approve' })).status).toBe(403);
    await request(app).post(`/batches/${id}/submit`).set(as('centre1'));
    expect((await request(app).post(`/batches/${id}/review`).set(as('officer4')).send({ decision: 'approve' })).status).toBe(403); // Warangal officer
    expect((await request(app).post(`/batches/${id}/review`).set(as('state1')).send({ decision: 'approve' })).status).toBe(409); // not at state stage
    const asg = await request(app).post(`/batches/${id}/assign`).set(as('admin1')).send({ officerIds: ['u-officer2', 'u-officer3'], reason: 'officer1 on leave' });
    expect(asg.status).toBe(200);
    expect((await request(app).post(`/batches/${id}/review`).set(as('officer1')).send({ decision: 'approve' })).status).toBe(403);
  });

  it('supports return -> re-upload -> resubmit with a fresh approval round', async () => {
    const { id } = await newBatch(CSV.replace(/WF-/g, 'RT-'));
    await request(app).post(`/batches/${id}/submit`).set(as('centre1'));
    await request(app).post(`/batches/${id}/review`).set(as('officer1')).send({ decision: 'approve' });
    const ret = await request(app).post(`/batches/${id}/review`).set(as('officer2')).send({ decision: 'return', comment: 'Fix marks for RT-004' });
    expect(ret.body.to).toBe('returned');
    const fixed = CSV.replace(/WF-/g, 'RT-').replace('95,58', '95,61');
    const up = await request(app).put(`/batches/${id}/candidates`).set(as('centre1')).set('Content-Type', 'text/csv').send(fixed);
    expect(up.body.eligible).toBe(3);
    const sub = await request(app).post(`/batches/${id}/submit`).set(as('centre1'));
    expect(sub.body).toMatchObject({ status: 'pending_district', round: 2 });
    // officer1 may approve again in the new round
    expect((await request(app).post(`/batches/${id}/review`).set(as('officer1')).send({ decision: 'approve' })).status).toBe(200);
    // history kept: superseded decisions still exist
    const hist = await pool.query(`SELECT count(*)::int AS n FROM eligibility_decisions d JOIN candidates c ON c.id=d.candidate_id WHERE c.batch_id=$1`, [id]);
    expect(hist.rows[0].n).toBe(8);
  });

  it('records explicit overrides with reasons without altering the original decision', async () => {
    const { id } = await newBatch(CSV.replace(/WF-/g, 'OV-'));
    const d = await request(app).get(`/batches/${id}`).set(as('centre1'));
    const c3 = d.body.candidates.find((c: any) => c.enrollment_no === 'OV-003');
    expect((await request(app).post(`/candidates/${c3.id}/override`).set(as('state1')).send({ eligible: true })).status).toBe(400);
    const ov = await request(app).post(`/candidates/${c3.id}/override`).set(as('state1')).send({ eligible: true, reason: 'Medical leave documented' });
    expect(ov.status).toBe(200);
    const rows = (await pool.query(`SELECT eligible,is_override,superseded_at FROM eligibility_decisions WHERE candidate_id=$1 ORDER BY id`, [c3.id])).rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ eligible: false, is_override: false });
    expect(rows[0].superseded_at).not.toBeNull();
    expect(rows[1]).toMatchObject({ eligible: true, is_override: true });
  });
});

describe('Policy Impact Simulator', () => {
  it('simulates a stricter pass mark without modifying any record', async () => {
    const fingerprint = async () => (await pool.query(`SELECT md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM (
        SELECT id::text, eligible::text, superseded_at::text FROM eligibility_decisions UNION ALL SELECT id::text, status, round::text FROM batches
        UNION ALL SELECT id::text, version::text, criteria::text FROM rule_versions) t`)).rows[0].h;
    const before = await fingerprint();
    const r = await request(app).post('/simulator/run').set(as('admin1')).send({
      courseId: 'WEB101', criteria: [{ field: 'attendance', op: '>=', value: 75 }, { field: 'marks', op: '>=', value: 65 }],
    });
    expect(r.status).toBe(200);
    expect(r.body.readOnly).toBe(true);
    // every batch has a candidate with marks 62 (eligible at 60, not at 65)
    expect(r.body.summary.becomeIneligible).toBeGreaterThan(0);
    expect(r.body.affected.every((a: any) => a.marks < 65 || a.change === 'becomes_eligible')).toBe(true);
    expect(r.body.centres[0]).toHaveProperty('proposedPassRate');
    expect(r.body.history.at(-1).label).toBe('proposed');
    expect(r.body.summary.frozenAffected).toBeGreaterThan(0); // approved batch candidates flagged, not changed
    expect(await fingerprint()).toBe(before);
  });

  it('publishing a new rule version does not touch historical decisions', async () => {
    const before = (await pool.query(`SELECT count(*)::int AS n FROM eligibility_decisions WHERE rule_version_id=(SELECT id FROM rule_versions WHERE course_id='WEB101' AND version=1)`)).rows[0].n;
    const pub = await request(app).post('/courses/WEB101/rules').set(as('admin1')).send({ criteria: [{ field: 'attendance', op: '>=', value: 75 }, { field: 'marks', op: '>=', value: 65 }], notes: 'Raise pass mark' });
    expect(pub.status).toBe(201);
    expect(pub.body.version).toBe(2);
    const after = (await pool.query(`SELECT count(*)::int AS n FROM eligibility_decisions WHERE rule_version_id=(SELECT id FROM rule_versions WHERE course_id='WEB101' AND version=1)`)).rows[0].n;
    expect(after).toBe(before);
    const { upload } = await newBatch(CSV.replace(/WF-/g, 'V2-'));
    expect(upload).toMatchObject({ ruleVersion: 2, eligible: 1 });
  });
});

describe('state office powers', () => {
  it('lets a state officer publish a course rule', async () => {
    const pub = await request(app).post('/courses/DATA201/rules').set(as('state1')).send({ criteria: [{ field: 'attendance', op: '>=', value: 80 }, { field: 'marks', op: '>=', value: 70 }], notes: 'State office revision' });
    expect(pub.status).toBe(201);
    expect(pub.body).toMatchObject({ version: 2, created_by: 'u-state1' });
    expect((await request(app).post('/courses/DATA201/rules').set(as('officer1')).send({ criteria: [{ field: 'marks', op: '>=', value: 50 }] })).status).toBe(403);
  });
});

describe('officer hand-over (delegation)', () => {
  const inADay = () => new Date(Date.now() + 86_400_000).toISOString();
  let delegationId = '';

  async function assignedBatch(prefix: string) {
    const { id } = await newBatch(CSV.replace(/WF-/g, `${prefix}-`));
    expect((await request(app).post(`/batches/${id}/submit`).set(as('centre1'))).status).toBe(200);
    expect((await request(app).post(`/batches/${id}/assign`).set(as('admin1')).send({ officerIds: ['u-officer1', 'u-officer2'] })).status).toBe(200);
    return id;
  }

  it('lets a same-district colleague approve an assigned batch through an active delegation', async () => {
    const id = await assignedBatch('DG');
    expect((await request(app).post(`/batches/${id}/review`).set(as('officer3')).send({ decision: 'approve' })).status).toBe(403);
    expect((await request(app).post('/delegations').set(as('officer1')).send({ toOfficerId: 'u-officer1', endsAt: inADay() })).status).toBe(400);
    expect((await request(app).post('/delegations').set(as('officer1')).send({ toOfficerId: 'u-officer4', endsAt: inADay() })).status).toBe(400);
    expect((await request(app).post('/delegations').set(as('officer1')).send({ toOfficerId: 'u-officer3', endsAt: new Date(Date.now() - 1000).toISOString() })).status).toBe(400);
    const del = await request(app).post('/delegations').set(as('officer1')).send({ toOfficerId: 'u-officer3', endsAt: inADay() });
    expect(del.status).toBe(201);
    delegationId = del.body.id;
    const received = await request(app).get('/delegations').set(as('officer3'));
    expect(received.body.some((d: any) => d.id === delegationId && d.active)).toBe(true);

    const r = await request(app).post(`/batches/${id}/review`).set(as('officer3')).send({ decision: 'approve' });
    expect(r.status).toBe(200);
    const appr = await pool.query(`SELECT officer_id FROM approvals WHERE batch_id=$1`, [id]);
    expect(appr.rows.map((x) => x.officer_id)).toEqual(['u-officer3']);
    const au = await pool.query(`SELECT actor, details FROM audit_log WHERE entity_id=$1 AND action='review.district.approve'`, [id]);
    expect(au.rows[0]).toMatchObject({ actor: 'u-officer3', details: { onBehalfOf: 'u-officer1' } });
    // the delegate cannot approve twice in the same round
    expect((await request(app).post(`/batches/${id}/review`).set(as('officer3')).send({ decision: 'approve' })).status).toBe(409);
  });

  it('refuses revoked or expired delegations with 403', async () => {
    const id = await assignedBatch('DX');
    expect((await request(app).post(`/delegations/${delegationId}/revoke`).set(as('officer2'))).status).toBe(403);
    expect((await request(app).post(`/delegations/${delegationId}/revoke`).set(as('officer1'))).status).toBe(200);
    expect((await request(app).post(`/batches/${id}/review`).set(as('officer3')).send({ decision: 'approve' })).status).toBe(403);
    await pool.query(`INSERT INTO delegations(from_officer,to_officer,starts_at,ends_at) VALUES ('u-officer2','u-officer3',now()-interval '3 days',now()-interval '1 day')`);
    expect((await request(app).post(`/batches/${id}/review`).set(as('officer3')).send({ decision: 'approve' })).status).toBe(403);
    expect((await pool.query(`SELECT count(*)::int AS n FROM approvals WHERE batch_id=$1`, [id])).rows[0].n).toBe(0);
  });
});

describe('automatic escalation', () => {
  it('records batch.escalated exactly once for an overdue batch', async () => {
    const { id } = await newBatch(CSV.replace(/WF-/g, 'ES-'));
    expect((await request(app).post(`/batches/${id}/submit`).set(as('centre1'))).status).toBe(200);
    await pool.query(`UPDATE batches SET updated_at=now()-interval '72 hours' WHERE id=$1`, [id]);
    const first = await runEscalations(pool);
    expect(first.escalated).toContain(id);
    const second = await runEscalations(pool);
    expect(second.escalated).not.toContain(id);
    const n = await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE entity_id=$1 AND action='batch.escalated'`, [id]);
    expect(n.rows[0].n).toBe(1);
    const esc = await request(app).get('/escalations').set(as('state1'));
    expect(esc.body.find((e: any) => e.id === id)).toMatchObject({ overdue: true, escalated: true });
  });
});

describe('outage simulation', () => {
  it('returns 503 while the approval outage fault is armed', async () => {
    faults.arm('approval_outage', {});
    expect((await request(app).get('/courses')).status).toBe(503);
    faults.clear('approval_outage');
    expect((await request(app).get('/courses')).status).toBe(200);
  });
});
