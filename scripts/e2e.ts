/**
 * End-to-end acceptance run against the live docker-compose stack (through the nginx gateway).
 * Usage: npx tsx scripts/e2e.ts   (BASE=http://localhost:8080/api by default)
 * Every check prints PASS/FAIL; exit code is non-zero if anything fails.
 */
const BASE = process.env.BASE ?? 'http://localhost:8080/api';
const RUN = Date.now().toString(36).toUpperCase().slice(-5);
let failures = 0;
const tokens: Record<string, string> = {};

function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
}
async function call(svc: string, path: string, opts: { method?: string; body?: unknown; csv?: string; as?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.as) headers.Authorization = `Bearer ${tokens[opts.as]}`;
  let body: string | undefined;
  if (opts.csv !== undefined) { headers['Content-Type'] = 'text/csv'; body = opts.csv; }
  else if (opts.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.body); }
  const r = await fetch(`${BASE}/${svc}${path}`, { method: opts.method ?? (body !== undefined ? 'POST' : 'GET'), headers, body });
  const text = await r.text();
  let data: any; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, timeoutMs = 60000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let v = await fn();
  while (!ok(v) && Date.now() < end) { await sleep(1000); v = await fn(); }
  return v;
}
const csv = (prefix: string) => [
  'enrollment_no,name,phone,attendance,marks',
  `${prefix}-01,Asha Rao,9876543210,92,81`,
  `${prefix}-02,Bilal Khan,9876543211,78,62`,
  `${prefix}-03,Chitra Iyer,9876543212,70,88`,
  `${prefix}-04,Dev Patel,9876543213,96,59`,
].join('\n');

async function approvedBatch(prefix: string) {
  const b = await call('workflow', '/batches', { body: { courseId: 'DATA201' }, as: 'centre1' });
  const up = await call('workflow', `/batches/${b.data.id}/candidates`, { method: 'PUT', csv: csv(prefix), as: 'centre1' });
  await call('workflow', `/batches/${b.data.id}/submit`, { method: 'POST', as: 'centre1' });
  const reviews = await Promise.all([
    call('workflow', `/batches/${b.data.id}/review`, { body: { decision: 'approve' }, as: 'officer1' }),
    call('workflow', `/batches/${b.data.id}/review`, { body: { decision: 'approve' }, as: 'officer1' }),
    call('workflow', `/batches/${b.data.id}/review`, { body: { decision: 'approve' }, as: 'officer2' }),
  ]);
  const state = await call('workflow', `/batches/${b.data.id}/review`, { body: { decision: 'approve' }, as: 'state1' });
  return { id: b.data.id as string, upload: up.data, reviews, state };
}

async function main() {
  console.log(`AlgoHire E2E acceptance run ${RUN} against ${BASE}\n`);
  for (const u of ['centre1', 'officer1', 'officer2', 'state1', 'admin1']) {
    const r = await call('workflow', '/auth/login', { body: { username: u, password: 'demo123' } });
    tokens[u] = r.data.token;
  }
  // make sure no faults linger from manual demos
  for (const [s, f] of [['workflow', 'approval_outage'], ['workflow', 'broker_down'], ['issuance', 'worker_crash_pdf'], ['issuance', 'broker_down'], ['issuance', 'whatsapp_down'], ['issuance', 'sms_down'], ['verification', 'redis_down'], ['verification', 'partner_webhook_down']]) {
    await call(s, `/dev/faults/${f}`, { body: { enabled: false } });
  }

  // 1. eligibility (DATA201: attendance >= 80, marks >= 65)
  const a = await approvedBatch(`E${RUN}A`);
  check('1. eligibility calculated against versioned rule', a.upload.eligible === 1 && a.upload.ineligible === 3, a.upload);

  // 2. two officers approve concurrently, duplicate click rejected, one transition
  const okReviews = a.reviews.filter((r) => r.status === 200);
  check('2. two officer approvals, duplicate rejected, exactly one transition',
    okReviews.length === 2 && a.reviews.filter((r) => r.status === 409).length === 1 && okReviews.filter((r) => r.data.to === 'pending_state').length === 1 && a.state.data.to === 'approved',
    a.reviews.map((r) => `${r.status}:${r.data.to ?? r.data.error}`));

  // 3. exactly one certificate per eligible candidate
  const certs = await waitFor(() => call('issuance', `/certificates?batchId=${a.id}`, { as: 'admin1' }), (r) => r.data.length >= 1);
  await sleep(3000);
  const certs2 = await call('issuance', `/certificates?batchId=${a.id}`, { as: 'admin1' });
  check('3. one eligible candidate receives exactly one certificate', certs2.data.length === 1, certs.data.map((c: any) => c.id));
  const certId: string = certs2.data[0]?.id;

  // duplicate delivery of batch.approved
  const wfObs = await call('workflow', '/dev/observatory');
  const ev = wfObs.data.outbox.find((o: any) => o.type === 'batch.approved' && o.aggregate_id === a.id);
  await call('workflow', `/dev/replay/${ev.event_id}`, { method: 'POST' });
  await sleep(3000);
  const afterReplay = await call('issuance', `/certificates?batchId=${a.id}`, { as: 'admin1' });
  check('   replayed batch.approved event does not duplicate certificates', afterReplay.data.length === 1);

  // 4. worker crash during PDF generation
  await call('issuance', '/dev/faults/worker_crash_pdf', { body: { count: 1 } });
  const b = await approvedBatch(`E${RUN}B`);
  const bCerts = await waitFor(() => call('issuance', `/certificates?batchId=${b.id}`, { as: 'admin1' }), (r) => r.data.length >= 1, 90000);
  const obs = await call('issuance', '/dev/observatory');
  const crashed = obs.data.jobAttempts.some((x: any) => x.outcome === 'crashed');
  await sleep(3000);
  const bCerts2 = await call('issuance', `/certificates?batchId=${b.id}`, { as: 'admin1' });
  check('4. worker crash mid-PDF is recovered without duplicate issuance',
    crashed && bCerts2.data.length === 1 && obs.data.candidatesWithMultipleValidCertificates.length === 0,
    { crashedAttemptLogged: crashed, certificates: bCerts2.data.length, firstSeen: bCerts.data.length });

  // 5. public QR verification served by the independent verification service
  const v = await waitFor(() => call('verification', `/verify/${certId}`), (r) => r.status === 200);
  check('5. QR/ID verification works without login', v.data.valid === true && v.data.status === 'valid', { status: v.data.status, name: v.data.candidateName });

  // 6. revoked certificate is never reported valid
  const bId: string = bCerts2.data[0].id;
  await call('verification', `/verify/${bId}`); await call('verification', `/verify/${bId}`); // warm the cache as "valid"
  await call('issuance', `/certificates/${bId}/revoke`, { body: { reason: 'Attendance records falsified' }, as: 'admin1' });
  const rv = await waitFor(() => call('verification', `/verify/${bId}`), (r) => r.data.status === 'revoked', 20000);
  check('6. revoked certificate is reported revoked, not valid', rv.data.status === 'revoked' && rv.data.valid === false, rv.data.status);

  // 7. verification continues during an approval-service outage
  await call('workflow', '/dev/faults/approval_outage', { body: { seconds: 30 } });
  const down = await call('workflow', '/batches', { as: 'admin1' });
  const during = await call('verification', `/verify/${certId}`);
  const bulk = await call('verification', '/partner/v1/verify/bulk', { body: { certificateIds: [certId, bId, 'AH-2026-NOPE0000'] }, headers: { 'X-API-Key': 'ah_demo_partner_key_123' } });
  await call('workflow', '/dev/faults/approval_outage', { body: { enabled: false } });
  check('7. verification stays up while approval service is down', down.status === 503 && during.data.valid === true && bulk.status === 200,
    { workflow: down.status, verify: during.data.status, bulk: bulk.data.summary });

  // 8. simulation does not change history
  const before = await call('workflow', `/batches/${a.id}`, { as: 'admin1' });
  const sim = await call('workflow', '/simulator/run', { body: { courseId: 'DATA201', criteria: [{ field: 'attendance', op: '>=', value: 80 }, { field: 'marks', op: '>=', value: 85 }] }, as: 'admin1' });
  const after = await call('workflow', `/batches/${a.id}`, { as: 'admin1' });
  const strip = (x: any) => JSON.stringify(x.data.candidates.map((c: any) => [c.id, c.eligible, c.decision_id, c.rule_version]));
  check('8. policy simulation is read-only and leaves historical decisions untouched',
    sim.status === 200 && sim.data.readOnly && strip(before) === strip(after) && before.data.status === after.data.status,
    sim.data.summary);

  // correction -> new certificate, old replaced
  const corr = await call('workflow', '/corrections', { body: { certificateId: certId, phone: '9876543210', changes: { name: 'Asha R. Rao' }, reason: 'Middle initial missing' } });
  const dec = await call('workflow', `/corrections/${corr.data.id}/decision`, { body: { decision: 'approve' }, as: 'admin1' });
  const old = await waitFor(() => call('verification', `/verify/${certId}`), (r) => r.data.status === 'replaced', 30000);
  const repl = old.data.replacedBy ? await waitFor(() => call('verification', `/verify/${old.data.replacedBy}`), (r) => r.status === 200, 15000) : null;
  check('   approved correction issues a new certificate and marks the old one replaced',
    dec.status === 200 && old.data.status === 'replaced' && repl?.data.valid === true && repl?.data.candidateName === 'Asha R. Rao', { old: old.data.status, new: repl?.data.certificateId });

  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
