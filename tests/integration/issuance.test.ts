import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EventTypes, Faults, makeEvent, MemoryBroker, signToken, type Pool } from '@algohire/shared';
import { buildIssuanceApp, handleIssuanceEvent } from '../../services/issuance/src/app.js';
import { ISSUANCE_FAULTS, processDeliveries, processNextJob, SimulatedCrash } from '../../services/issuance/src/worker.js';
import { freshDb, sleep, testLog } from '../helpers/env.js';

let pool: Pool;
let faults: Faults;
const admin = `Bearer ${signToken({ sub: 'u-admin1', username: 'admin1', role: 'admin' })}`;
const crash = () => { throw new SimulatedCrash(); };
const worker = (id: string, leaseSeconds = 1) => ({ pool, faults, log: testLog, workerId: id, leaseSeconds, onCrash: crash, verifyBaseUrl: 'http://verify.test' });

function batchApproved(n: number) {
  const batchId = randomUUID();
  return makeEvent('workflow-service', EventTypes.BatchApproved, batchId, {
    batchId, batchCode: 'B-TEST', courseId: 'WEB101', courseName: 'Full-Stack Web Development', centreId: 'C1', centreName: 'Hyderabad Skill Centre',
    candidates: Array.from({ length: n }, (_, i) => ({ candidateId: randomUUID(), enrollmentNo: `EN-${i}`, name: `Candidate ${i}`, phone: '9876543210', attendance: 90, marks: 80, decisionId: String(i), ruleVersion: 1 })),
  }, 'corr-test');
}
async function drain(workerId = 'w-main') {
  const outcomes: string[] = [];
  for (;;) { const o = await processNextJob(worker(workerId)); if (o === null) break; outcomes.push(o); }
  return outcomes;
}
const count = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0].n as number;

beforeAll(async () => {
  pool = await freshDb('algohire_test_issuance', 'issuance');
  faults = new Faults(ISSUANCE_FAULTS, pool);
});
afterAll(async () => { await pool.end(); });

describe('idempotent issuance', () => {
  it('a duplicated batch.approved event creates one job per candidate and one certificate each', async () => {
    const e = batchApproved(3);
    await handleIssuanceEvent(pool, e);
    await handleIssuanceEvent(pool, e); // redelivery (same eventId)
    await handleIssuanceEvent(pool, { ...e, eventId: randomUUID() }); // same content, re-published with a new id
    expect(await count(`SELECT count(*)::int AS n FROM issuance_jobs WHERE batch_id=$1`, [e.payload.batchId])).toBe(3);
    expect(await count(`SELECT count(*)::int AS n FROM dedupe_log`)).toBeGreaterThanOrEqual(4);
    await drain();
    expect(await count(`SELECT count(*)::int AS n FROM certificates WHERE batch_id=$1`, [e.payload.batchId])).toBe(3);
    const events = await pool.query(`SELECT * FROM outbox WHERE type='certificate.issued'`);
    expect(events.rowCount).toBe(3);
    const pdf = await pool.query(`SELECT pdf FROM certificates LIMIT 1`);
    expect(pdf.rows[0].pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('a worker crash during PDF generation is recovered by another worker with no duplicate', async () => {
    const e = batchApproved(1);
    await handleIssuanceEvent(pool, e);
    await faults.arm('worker_crash_pdf', { count: 1 });
    await expect(processNextJob(worker('w-crashy'))).rejects.toBeInstanceOf(SimulatedCrash);
    const job = (await pool.query(`SELECT * FROM issuance_jobs WHERE batch_id=$1`, [e.payload.batchId])).rows[0];
    expect(job.status).toBe('processing');
    expect(job.locked_by).toBe('w-crashy');
    // lease still held: nobody can take it yet
    expect(await processNextJob(worker('w-rescue'))).toBeNull();
    await sleep(1200);
    expect(await processNextJob(worker('w-rescue'))).toBe('issued');
    expect(await count(`SELECT count(*)::int AS n FROM certificates WHERE batch_id=$1`, [e.payload.batchId])).toBe(1);
    const attempts = (await pool.query(`SELECT outcome FROM job_attempts WHERE job_id=$1 ORDER BY id`, [job.id])).rows.map((r) => r.outcome);
    expect(attempts).toEqual(['crashed', 'retry_claimed', 'issued']);
  });

  it('a stalled worker expired lease is taken over and only one certificate is issued', async () => {
    const e = batchApproved(1);
    await handleIssuanceEvent(pool, e);
    // worker A claims and stalls past its lease; worker B takes over and issues
    const { claimJob } = await import('../../services/issuance/src/worker.js');
    const a = await claimJob(pool, 'w-slow', 1);
    expect(a).toBeTruthy();
    await sleep(1200);
    expect(await processNextJob(worker('w-fast'))).toBe('issued');
    // A's stale lease cannot be used: the job is no longer locked by it
    const job = (await pool.query(`SELECT status, locked_by FROM issuance_jobs WHERE id=$1`, [a.id])).rows[0];
    expect(job).toMatchObject({ status: 'done', locked_by: null });
    expect(await count(`SELECT count(*)::int AS n FROM certificates WHERE batch_id=$1`, [e.payload.batchId])).toBe(1);
  });

  it('many concurrent workers never issue duplicates', async () => {
    const e = batchApproved(25);
    await handleIssuanceEvent(pool, e);
    await Promise.all(['w1', 'w2', 'w3', 'w4', 'w5'].map((w) => drain(w)));
    expect(await count(`SELECT count(*)::int AS n FROM certificates WHERE batch_id=$1`, [e.payload.batchId])).toBe(25);
    expect(await count(`SELECT count(*)::int AS n FROM (SELECT candidate_id FROM certificates WHERE status='valid' GROUP BY candidate_id HAVING count(*)>1) x`)).toBe(0);
  });
});

describe('delivery with fallback', () => {
  it('falls back to SMS when WhatsApp is down and retries when both are down', async () => {
    await pool.query(`UPDATE deliveries SET status='delivered' WHERE status='pending'`);
    const e = batchApproved(2);
    await handleIssuanceEvent(pool, e);
    await drain();
    await faults.arm('whatsapp_down', { seconds: 30 });
    await faults.arm('sms_down', { seconds: 30 });
    await processDeliveries(pool, faults, testLog);
    expect(await count(`SELECT count(*)::int AS n FROM deliveries WHERE status='pending' AND attempts=1`)).toBe(2);
    await faults.clear('sms_down');
    await pool.query(`UPDATE deliveries SET next_run_at=now() WHERE status='pending'`);
    await processDeliveries(pool, faults, testLog);
    expect(await count(`SELECT count(*)::int AS n FROM deliveries WHERE status='delivered' AND channel='sms' AND attempts=2`)).toBe(2);
    await faults.clear();
  });
});

describe('revocation and correction re-issue', () => {
  it('revokes a certificate and re-issues a corrected one, marking the old one replaced', async () => {
    const app = buildIssuanceApp({ pool, broker: new MemoryBroker(), faults, log: testLog });
    const [c1, c2] = (await pool.query(`SELECT id FROM certificates WHERE status='valid' ORDER BY issued_at LIMIT 2`)).rows.map((r) => r.id);
    const rv = await request(app).post(`/certificates/${c1}/revoke`).set('Authorization', admin).send({ reason: 'Fraudulent attendance records' });
    expect(rv.status).toBe(200);
    expect((await request(app).post(`/certificates/${c1}/revoke`).set('Authorization', admin).send({ reason: 'again again' })).status).toBe(409);

    const corr = makeEvent('workflow-service', EventTypes.CorrectionApproved, c2, { correctionId: randomUUID(), certificateId: c2, changes: { name: 'Corrected Name' } });
    await handleIssuanceEvent(pool, corr);
    await handleIssuanceEvent(pool, corr);
    await drain();
    const old = (await pool.query(`SELECT * FROM certificates WHERE id=$1`, [c2])).rows[0];
    expect(old.status).toBe('replaced');
    const fresh = (await pool.query(`SELECT * FROM certificates WHERE replaces=$1`, [c2])).rows;
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ status: 'valid', candidate_name: 'Corrected Name', replaced_by: null });
    expect(old.replaced_by).toBe(fresh[0].id);
    const types = (await pool.query(`SELECT type FROM outbox WHERE aggregate_id IN ($1,$2,$3) ORDER BY id`, [c1, c2, fresh[0].id])).rows.map((r) => r.type);
    expect(types).toEqual(expect.arrayContaining(['certificate.revoked', 'certificate.replaced', 'certificate.issued']));

    const pdf = await request(app).get(`/certificates/${fresh[0].id}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    const list = await request(app).get(`/certificates?batchId=${old.batch_id}`).set('Authorization', admin);
    expect(list.status).toBe(200);
    expect(list.body.map((c: any) => c.id)).toEqual(expect.arrayContaining([c2, fresh[0].id]));
    expect(list.body[0]).toHaveProperty('delivery_status');
    expect((await request(app).get('/certificates').set('Authorization', admin)).status).toBe(200);
    const log = await request(app).get('/events?afterId=0');
    expect(log.body.events.length).toBeGreaterThan(30);
  });
});
