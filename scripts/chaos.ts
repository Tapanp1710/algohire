/**
 * Real infrastructure chaos against the docker-compose stack:
 *  1. Stop RabbitMQ, approve a batch (approval commits, event waits in the outbox), start RabbitMQ,
 *     and confirm the certificate is issued and becomes verifiable.
 *  2. Restart Redis while verifying; verification keeps answering from PostgreSQL.
 *  3. Stop workflow-service (approval service) entirely; verification keeps answering.
 * Usage: npx tsx scripts/chaos.ts
 */
import { execSync } from 'node:child_process';

const BASE = process.env.BASE ?? 'http://localhost:8080/api';
const RUN = Date.now().toString(36).toUpperCase().slice(-5);
let failures = 0;
const tokens: Record<string, string> = {};
const sh = (cmd: string) => { console.log(`  $ ${cmd}`); execSync(cmd, { stdio: 'ignore' }); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function check(name: string, ok: boolean, detail?: unknown) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  ${JSON.stringify(detail)}` : ''}`);
  if (!ok) failures++;
}
async function call(svc: string, path: string, opts: { body?: unknown; csv?: string; as?: string; method?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.as) headers.Authorization = `Bearer ${tokens[opts.as]}`;
  let body: string | undefined;
  if (opts.csv !== undefined) { headers['Content-Type'] = 'text/csv'; body = opts.csv; }
  else if (opts.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.body); }
  try {
    const r = await fetch(`${BASE}/${svc}${path}`, { method: opts.method ?? (body !== undefined ? 'POST' : 'GET'), headers, body });
    const t = await r.text();
    try { return { status: r.status, data: JSON.parse(t) }; } catch { return { status: r.status, data: t as any }; }
  } catch (e) { return { status: 0, data: { error: (e as Error).message } }; }
}
async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 60000) {
  const end = Date.now() + ms; let v = await fn();
  while (!ok(v) && Date.now() < end) { await sleep(1000); v = await fn(); }
  return v;
}

async function main() {
  for (const u of ['centre1', 'officer1', 'officer2', 'state1', 'admin1']) tokens[u] = (await call('workflow', '/auth/login', { body: { username: u, password: 'demo123' } })).data.token;

  console.log('\n[1] RabbitMQ outage during approval');
  const b = await call('workflow', '/batches', { body: { courseId: 'WEB101' }, as: 'centre1' });
  await call('workflow', `/batches/${b.data.id}/candidates`, { method: 'PUT', csv: `enrollment_no,name,phone,attendance,marks\nC${RUN}-1,Ravi Teja,9876500001,90,90`, as: 'centre1' });
  await call('workflow', `/batches/${b.data.id}/submit`, { method: 'POST', as: 'centre1' });
  await call('workflow', `/batches/${b.data.id}/review`, { body: { decision: 'approve' }, as: 'officer1' });
  await call('workflow', `/batches/${b.data.id}/review`, { body: { decision: 'approve' }, as: 'officer2' });
  sh('docker compose stop rabbitmq');
  const st = await call('workflow', `/batches/${b.data.id}/review`, { body: { decision: 'approve' }, as: 'state1' });
  await sleep(2000);
  const obs = await call('workflow', '/dev/observatory');
  const pendingEvt = obs.data.outbox.find((o: any) => o.aggregate_id === b.data.id && o.type === 'batch.approved');
  check('approval commits while RabbitMQ is down; event held in outbox', st.data.to === 'approved' && pendingEvt && !pendingEvt.published_at, { to: st.data.to, published: pendingEvt?.published_at ?? null, lastError: pendingEvt?.last_error });
  sh('docker compose start rabbitmq');
  const certs = await waitFor(() => call('issuance', `/certificates?batchId=${b.data.id}`, { as: 'admin1' }), (r) => Array.isArray(r.data) && r.data.length === 1, 120000);
  check('after RabbitMQ recovers the event is delivered and the certificate issued', Array.isArray(certs.data) && certs.data.length === 1);
  const certId = certs.data[0]?.id;
  const v = await waitFor(() => call('verification', `/verify/${certId}`), (r) => r.status === 200, 60000);
  check('certificate reaches the verification read model', v.data.valid === true, v.data.status);

  console.log('\n[2] Redis restart');
  sh('docker compose restart redis');
  const codes: string[] = [];
  for (let i = 0; i < 5; i++) { const r = await call('verification', `/verify/${certId}`); codes.push(`${r.status}:${r.data.source}`); await sleep(300); }
  check('verification keeps answering through a Redis restart', codes.every((c) => c.startsWith('200')), codes);

  console.log('\n[3] Approval service (workflow) stopped');
  sh('docker compose stop workflow');
  const wf = await call('workflow', '/health');
  const vv = await call('verification', `/verify/${certId}`);
  const pdf = await fetch(`${BASE}/issuance/certificates/${certId}/pdf`).then((r) => r.status).catch(() => 0);
  sh('docker compose start workflow');
  check('verification works while workflow-service is stopped', wf.status !== 200 && vv.data.valid === true, { workflow: wf.status, verify: vv.data.status, pdf });

  console.log(`\n${failures === 0 ? 'ALL CHAOS CHECKS PASSED' : `${failures} CHAOS CHECK(S) FAILED`}`);
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); try { execSync('docker compose start rabbitmq workflow redis'); } catch { /* */ } process.exit(1); });
