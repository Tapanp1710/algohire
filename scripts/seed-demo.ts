/**
 * Populates the running stack with realistic demo data through the public APIs:
 * three centres, WEB101 + DATA201 batches, ~30 candidates each, a mix of approved / pending / draft.
 * Usage: npx tsx scripts/seed-demo.ts
 */
const BASE = process.env.BASE ?? 'http://localhost:8080/api';
const RUN = Date.now().toString(36).toUpperCase().slice(-4);
const tokens: Record<string, string> = {};
let seed = 42;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const FIRST = ['Asha', 'Bilal', 'Chitra', 'Dev', 'Esha', 'Farhan', 'Gita', 'Hari', 'Isha', 'Jay', 'Kavya', 'Lokesh', 'Meera', 'Nikhil', 'Pooja', 'Rohan', 'Sana', 'Tarun', 'Uma', 'Vikram'];
const LAST = ['Rao', 'Khan', 'Iyer', 'Patel', 'Singh', 'Reddy', 'Naidu', 'Sharma', 'Das', 'Varma'];

async function call(svc: string, path: string, opts: { body?: unknown; csv?: string; as?: string; method?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.as) headers.Authorization = `Bearer ${tokens[opts.as]}`;
  let body: string | undefined;
  if (opts.csv !== undefined) { headers['Content-Type'] = 'text/csv'; body = opts.csv; }
  else if (opts.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(opts.body); }
  const r = await fetch(`${BASE}/${svc}${path}`, { method: opts.method ?? (body !== undefined ? 'POST' : 'GET'), headers, body });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${path}: ${r.status} ${JSON.stringify(data)}`);
  return data;
}

/** Centre quality shifts the score distribution so pass rates differ by centre. */
function makeCsv(prefix: string, n: number, quality: number) {
  const rows = ['enrollment_no,name,phone,attendance,marks'];
  for (let i = 1; i <= n; i++) {
    const att = Math.min(100, Math.round(62 + quality * 10 + rand() * 30));
    const marks = Math.min(100, Math.round(48 + quality * 8 + rand() * 40));
    rows.push(`${prefix}-${String(i).padStart(3, '0')},${FIRST[Math.floor(rand() * FIRST.length)]} ${LAST[Math.floor(rand() * LAST.length)]},9${String(800000000 + Math.floor(rand() * 99999999)).padStart(9, '0')},${att},${marks}`);
  }
  return rows.join('\n');
}

async function batch(centre: string, officers: [string, string] | null, course: string, n: number, quality: number, stage: 'draft' | 'pending' | 'approved') {
  const b = await call('workflow', '/batches', { body: { courseId: course }, as: centre });
  const up = await call('workflow', `/batches/${b.id}/candidates`, { method: 'PUT', csv: makeCsv(`D${RUN}${centre.slice(-1)}${course.slice(0, 1)}${Math.floor(rand() * 900 + 100)}`, n, quality), as: centre });
  if (stage !== 'draft') await call('workflow', `/batches/${b.id}/submit`, { method: 'POST', as: centre });
  if (stage === 'approved' && officers) {
    await call('workflow', `/batches/${b.id}/review`, { body: { decision: 'approve' }, as: officers[0] });
    await call('workflow', `/batches/${b.id}/review`, { body: { decision: 'approve' }, as: officers[1] });
    await call('workflow', `/batches/${b.id}/review`, { body: { decision: 'approve' }, as: 'state1' });
  }
  console.log(`${b.code}: ${up.count} candidates, ${up.eligible} eligible, ${stage}`);
}

async function main() {
  for (const u of ['centre1', 'centre2', 'centre3', 'officer1', 'officer2', 'officer4', 'officer5', 'state1']) {
    tokens[u] = (await call('workflow', '/auth/login', { body: { username: u, password: 'demo123' } })).token;
  }
  const hyd: [string, string] = ['officer1', 'officer2'];
  const wgl: [string, string] = ['officer4', 'officer5'];
  await batch('centre1', hyd, 'WEB101', 30, 1.0, 'approved');
  await batch('centre1', hyd, 'WEB101', 25, 0.9, 'pending');
  await batch('centre2', hyd, 'WEB101', 30, 0.4, 'approved');
  await batch('centre2', hyd, 'DATA201', 20, 0.6, 'pending');
  await batch('centre3', wgl, 'WEB101', 30, 0.0, 'pending');
  await batch('centre3', wgl, 'DATA201', 25, 0.3, 'approved');
  await batch('centre3', wgl, 'WEB101', 15, 0.5, 'draft');
  console.log('Demo data seeded. Certificates for approved batches are being issued by the workers.');
}
main().catch((e) => { console.error(e.message); process.exit(1); });
