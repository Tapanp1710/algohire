import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EventTypes, Faults, makeEvent, MemoryBroker, type EventEnvelope, type Pool } from '@algohire/shared';
import {
  buildVerificationApp, DEMO_PARTNER_KEY, dispatchWebhooks, Edge, handleCertificateEvent, hashKey, rebuildFromEvents, seedPartners, VERIFICATION_FAULTS,
} from '../../services/verification/src/app.js';
import { freshDb, sleep, testLog } from '../helpers/env.js';

let pool: Pool, redis: Redis, edge: Edge, faults: Faults, server: Server;
let app: ReturnType<typeof buildVerificationApp>;
const log: EventEnvelope[] = [];
let n = 0;
const certId = () => `AH-2026-TEST${String(++n).padStart(4, '0')}`;
async function emit(type: string, payload: any) {
  const e = makeEvent('issuance-service', type, payload.certificateId, payload);
  log.push(e);
  await handleCertificateEvent(pool, edge, e);
  return e;
}
const issue = (id: string, extra: any = {}) => emit(EventTypes.CertificateIssued, {
  certificateId: id, candidateId: 'x', phone: '9876543210', candidateName: 'Asha Rao', enrollmentNo: 'EN-1', courseName: 'Full-Stack Web Development',
  centreName: 'Hyderabad Skill Centre', batchCode: 'B-1', issuedAt: new Date().toISOString(), replaces: null, ...extra,
});

beforeAll(async () => {
  pool = await freshDb('algohire_test_verification', 'verification');
  redis = new Redis(process.env.TEST_REDIS_URL ?? 'redis://localhost:56379/15', { maxRetriesPerRequest: 1, enableOfflineQueue: false });
  await new Promise((r) => redis.once('ready', r));
  await redis.flushdb();
  faults = new Faults(VERIFICATION_FAULTS, pool);
  edge = new Edge(redis, faults, testLog);
  app = buildVerificationApp({ pool, broker: new MemoryBroker(), faults, log: testLog, edge });
  server = app.listen(0);
  await seedPartners(pool, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
});
afterAll(async () => { server.close(); redis.disconnect(); await pool.end(); });

describe('public verification', () => {
  it('verifies a valid certificate without login, then serves it from cache', async () => {
    const id = certId();
    await issue(id);
    const r1 = await request(app).get(`/verify/${id.toLowerCase()}`);
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({ certificateId: id, status: 'valid', valid: true, candidateName: 'Asha Rao', source: 'database' });
    expect(r1.body.phone).toBeUndefined();
    const r2 = await request(app).get(`/verify/${id}`);
    expect(r2.body.source).toBe('cache');
    expect((await request(app).get('/verify/AH-2026-NOPE0000')).status).toBe(404);
    expect((await request(app).get('/verify/garbage')).status).toBe(400);
  });

  it('never reports a revoked certificate as valid, even when it was cached as valid', async () => {
    const id = certId();
    await issue(id);
    expect((await request(app).get(`/verify/${id}`)).body.valid).toBe(true);
    expect((await request(app).get(`/verify/${id}`)).body.source).toBe('cache');
    await emit(EventTypes.CertificateRevoked, { certificateId: id, reason: 'Fraud', at: new Date().toISOString() });
    const r = await request(app).get(`/verify/${id}`);
    expect(r.body).toMatchObject({ status: 'revoked', valid: false, revokedReason: 'Fraud' });
  });

  it('shows replaced certificates with a pointer to the replacement', async () => {
    const oldId = certId(), newId = certId();
    await issue(oldId);
    await emit(EventTypes.CertificateReplaced, { certificateId: oldId, replacedBy: newId, at: new Date().toISOString() });
    await issue(newId, { candidateName: 'Asha R. Rao', replaces: oldId });
    expect((await request(app).get(`/verify/${oldId}`)).body).toMatchObject({ status: 'replaced', valid: false, replacedBy: newId });
    expect((await request(app).get(`/verify/${newId}`)).body).toMatchObject({ status: 'valid', replaces: oldId, candidateName: 'Asha R. Rao' });
  });

  it('is order tolerant: a late issued event cannot resurrect a revoked certificate', async () => {
    const id = certId();
    await emit(EventTypes.CertificateRevoked, { certificateId: id, reason: 'Revoked early', at: new Date().toISOString() });
    await issue(id);
    expect((await request(app).get(`/verify/${id}`)).body.status).toBe('revoked');
  });

  it('keeps working with Redis down (falls back to the database and in-memory rate limits)', async () => {
    const id = certId();
    await issue(id);
    await faults.arm('redis_down', { seconds: 30 });
    const r = await request(app).get(`/verify/${id}`);
    expect(r.body).toMatchObject({ valid: true, source: 'database' });
    const b = await request(app).post('/partner/v1/verify/bulk').set('X-API-Key', DEMO_PARTNER_KEY).send({ certificateIds: [id] });
    expect(b.status).toBe(200);
    expect(b.headers['x-ratelimit-backend']).toBe('memory');
    await faults.clear('redis_down');
  });
});

describe('partner API', () => {
  it('authenticates by API key and bulk-verifies up to 1000 ids', async () => {
    expect((await request(app).post('/partner/v1/verify/bulk').send({ certificateIds: ['x'] })).status).toBe(401);
    expect((await request(app).post('/partner/v1/verify/bulk').set('X-API-Key', 'wrong').send({ certificateIds: ['x'] })).status).toBe(401);
    const ids = Array.from({ length: 1000 }, (_, i) => `AH-2026-BULK${String(i).padStart(4, '0')}`);
    ids[0] = 'AH-2026-TEST0001';
    ids[1] = 'AH-2026-TEST0002';
    const r = await request(app).post('/partner/v1/verify/bulk').set('X-API-Key', DEMO_PARTNER_KEY).send({ certificateIds: ids });
    expect(r.status).toBe(200);
    expect(r.body.count).toBe(1000);
    expect(r.body.summary).toMatchObject({ valid: 1, revoked: 1, not_found: 998 });
    const tooMany = await request(app).post('/partner/v1/verify/bulk').set('X-API-Key', DEMO_PARTNER_KEY).send({ certificateIds: [...ids, 'AH-2026-EXTRA001'] });
    expect(tooMany.status).toBe(413);
  });

  it('rate limits per partner', async () => {
    await pool.query(`INSERT INTO partners(id,name,api_key_hash,webhook_secret,rate_limit_per_minute) VALUES ('p-tiny','Tiny',$1,'s',3)`, [hashKey('tiny-key')]);
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await request(app).post('/partner/v1/verify/bulk').set('X-API-Key', 'tiny-key').send({ certificateIds: ['AH-2026-TEST0001'] })).status);
    expect(codes).toEqual([200, 200, 200, 429, 429]);
  });

  it('sends signed webhooks and retries while the partner endpoint is down', async () => {
    await pool.query(`UPDATE webhook_deliveries SET status='delivered'`);
    const id = certId();
    await issue(id);
    // issued events notify nobody; the partner must check the certificate first
    expect((await pool.query(`SELECT * FROM webhook_deliveries WHERE status='pending'`)).rows).toHaveLength(0);
    expect((await request(app).post('/partner/v1/verify/bulk').set('X-API-Key', DEMO_PARTNER_KEY).send({ certificateIds: [id] })).status).toBe(200);
    await faults.arm('partner_webhook_down', { seconds: 30 });
    await emit(EventTypes.CertificateRevoked, { certificateId: id, reason: 'Fraud', at: new Date().toISOString() });
    await dispatchWebhooks(pool, testLog);
    const d1 = (await pool.query(`SELECT * FROM webhook_deliveries WHERE partner_id='p-demo' AND status='pending'`)).rows;
    expect(d1).toHaveLength(1);
    expect(d1[0]).toMatchObject({ attempts: 1, last_status_code: 503 });
    await faults.clear('partner_webhook_down');
    await pool.query(`UPDATE webhook_deliveries SET next_run_at=now() WHERE status='pending'`);
    await dispatchWebhooks(pool, testLog);
    const d2 = (await pool.query(`SELECT * FROM webhook_deliveries WHERE id=$1`, [d1[0].id])).rows[0];
    expect(d2).toMatchObject({ status: 'delivered', attempts: 2, last_status_code: 200 });
    const inbox = (await pool.query(`SELECT * FROM mock_partner_inbox ORDER BY id DESC LIMIT 1`)).rows[0];
    expect(inbox.signature_valid).toBe(true);
    expect(inbox.body.data.certificateId).toBe(id);
    expect(inbox.body.data.phone).toBeUndefined();
  });

  it('notifies only partners that previously checked the certificate (revoked and replaced)', async () => {
    await pool.query(`INSERT INTO partners(id,name,api_key_hash,webhook_url,webhook_secret) VALUES ('p-other','Other',$1,'http://127.0.0.1:1/hook','s2')`, [hashKey('other-key')]);
    await pool.query(`UPDATE webhook_deliveries SET status='delivered'`);
    const id = certId(), oldId = certId(), newId = certId();
    await issue(id);
    await issue(oldId);
    // demo checks via bulk (incl. an unknown id, which must not be recorded); other checks only via single lookup of oldId
    await request(app).post('/partner/v1/verify/bulk').set('X-API-Key', DEMO_PARTNER_KEY).send({ certificateIds: [id, 'AH-2026-NOPE9999'] });
    expect((await request(app).get(`/partner/v1/certificates/${oldId}`).set('X-API-Key', 'other-key')).status).toBe(200);
    expect((await request(app).get(`/partner/v1/certificates/AH-2026-NOPE9998`).set('X-API-Key', 'other-key')).status).toBe(404);
    const checks = (await pool.query(`SELECT partner_id, certificate_id FROM partner_checks WHERE certificate_id LIKE 'AH-2026-NOPE%'`)).rows;
    expect(checks).toHaveLength(0);

    const rev = await emit(EventTypes.CertificateRevoked, { certificateId: id, reason: 'Fraud', at: new Date().toISOString() });
    const revRows = (await pool.query(`SELECT partner_id FROM webhook_deliveries WHERE event_id=$1`, [rev.eventId])).rows;
    expect(revRows.map((r) => r.partner_id)).toEqual(['p-demo']);

    const rep = await emit(EventTypes.CertificateReplaced, { certificateId: oldId, replacedBy: newId, at: new Date().toISOString() });
    const newIssue = await issue(newId, { replaces: oldId });
    const repRows = (await pool.query(`SELECT partner_id FROM webhook_deliveries WHERE event_id=$1`, [rep.eventId])).rows;
    expect(repRows.map((r) => r.partner_id)).toEqual(['p-other']);
    expect((await pool.query(`SELECT * FROM webhook_deliveries WHERE event_id=$1`, [newIssue.eventId])).rows).toHaveLength(0);
    // keep later dispatches from hitting the unreachable p-other endpoint
    await pool.query(`UPDATE webhook_deliveries SET status='delivered' WHERE partner_id='p-other'`);
  });

  it('keeps retrying a down endpoint for 24h (not a fixed attempt count), then delivers on recovery', async () => {
    await pool.query(`UPDATE webhook_deliveries SET status='delivered'`);
    const id = certId();
    await issue(id);
    await request(app).post('/partner/v1/verify/bulk').set('X-API-Key', DEMO_PARTNER_KEY).send({ certificateIds: [id] });
    await faults.arm('partner_webhook_down', { seconds: 30 });
    const e = await emit(EventTypes.CertificateRevoked, { certificateId: id, reason: 'Fraud', at: new Date().toISOString() });
    await pool.query(`UPDATE webhook_deliveries SET attempts=50, next_run_at=now(), created_at=now() - interval '23 hours' WHERE event_id=$1`, [e.eventId]);
    await dispatchWebhooks(pool, testLog);
    const d1 = (await pool.query(`SELECT *, extract(epoch from next_run_at - now())::int AS wait FROM webhook_deliveries WHERE event_id=$1`, [e.eventId])).rows[0];
    expect(d1).toMatchObject({ status: 'pending', attempts: 51, last_status_code: 503 });
    expect(d1.wait).toBeGreaterThan(590);
    expect(d1.wait).toBeLessThanOrEqual(600);

    await faults.clear('partner_webhook_down');
    await pool.query(`UPDATE webhook_deliveries SET next_run_at=now() WHERE event_id=$1`, [e.eventId]);
    await dispatchWebhooks(pool, testLog);
    expect((await pool.query(`SELECT * FROM webhook_deliveries WHERE event_id=$1`, [e.eventId])).rows[0]).toMatchObject({ status: 'delivered', attempts: 52, last_status_code: 200 });
  });

  it('marks a delivery failed only once it is older than 24h', async () => {
    await pool.query(`UPDATE webhook_deliveries SET status='delivered'`);
    const id = certId();
    await issue(id);
    await request(app).post('/partner/v1/verify/bulk').set('X-API-Key', DEMO_PARTNER_KEY).send({ certificateIds: [id] });
    await faults.arm('partner_webhook_down', { seconds: 30 });
    const e = await emit(EventTypes.CertificateRevoked, { certificateId: id, reason: 'Fraud', at: new Date().toISOString() });
    await pool.query(`UPDATE webhook_deliveries SET created_at=now() - interval '25 hours' WHERE event_id=$1`, [e.eventId]);
    await dispatchWebhooks(pool, testLog);
    expect((await pool.query(`SELECT status FROM webhook_deliveries WHERE event_id=$1`, [e.eventId])).rows[0].status).toBe('failed');
    await faults.clear('partner_webhook_down');
  });
});

describe('rebuildable state', () => {
  it('rebuilds the read model from the event log to an identical state', async () => {
    const snapshot = async () => (await pool.query(`SELECT certificate_id,status,candidate_name,replaced_by,revoked_reason FROM certificate_views ORDER BY certificate_id`)).rows;
    const before = await snapshot();
    await pool.query(`UPDATE certificate_views SET status='valid', revoked_reason=NULL`); // corrupt it
    const out = await rebuildFromEvents(pool, edge, async (after) => after === 0 ? { events: log, nextAfterId: log.length } : { events: [], nextAfterId: after });
    expect(out.applied).toBe(log.length);
    expect(await snapshot()).toEqual(before);
    await sleep(10);
  });
});
