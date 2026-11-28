/**
 * Records genuine AlgoHire footage from the running stack (http://localhost:8080) using headless Chrome
 * via the DevTools protocol. Every action goes through the real UI or API with disposable demo data.
 * Overlays (cursor, role label, zoom) are visual only.
 *
 * Usage: node --experimental-websocket scripts/video/record.mjs <buildDir>
 * Env:   FFMPEG (path to ffmpeg), CHROME (path to chrome)
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BUILD = path.resolve(process.argv[2] ?? 'artifacts/video/build');
const CLIPS = path.join(BUILD, 'clips');
const BASE = process.env.BASE ?? 'http://localhost:8080';
const FFMPEG = process.env.FFMPEG ?? 'ffmpeg';
const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const RUN = Date.now().toString(36).toUpperCase().slice(-4);
fs.mkdirSync(CLIPS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const facts = { run: RUN, clips: {}, problems: [] };

/* ---------------- API helpers (disposable data) ---------------- */
const tok = {};
async function call(svc, p, { as, body, csv, method } = {}) {
  const headers = {}; if (as) headers.Authorization = `Bearer ${tok[as]}`;
  let b; if (csv !== undefined) { headers['Content-Type'] = 'text/csv'; b = csv; } else if (body !== undefined) { headers['Content-Type'] = 'application/json'; b = JSON.stringify(body); }
  const r = await fetch(`${BASE}/api/${svc}${p}`, { method: method ?? (b !== undefined ? 'POST' : 'GET'), headers, body: b });
  const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = t; }
  if (!r.ok) throw new Error(`${svc}${p} -> ${r.status} ${t.slice(0, 200)}`);
  return d;
}
const sessions = {};
for (const u of ['centre1', 'officer1', 'officer2', 'state1', 'admin1']) {
  sessions[u] = await call('workflow', '/auth/login', { body: { username: u, password: 'demo123' } });
  tok[u] = sessions[u].token;
}
const P = `DEMO${RUN}`;
const header = 'enrollment_no,name,phone,attendance,marks';
const GOOD = [header,
  `${P}-01,Aarav Sharma,9810010001,92,84`, `${P}-02,Kavya Menon,9810010002,72,81`, `${P}-03,Rohit Verma,9810010003,88,54`,
  `${P}-04,Sneha Pillai,9810010004,68,52`, `${P}-05,Arjun Nair,9810010005,95,91`, `${P}-06,Fatima Shaikh,9810010006,81,77`,
  `${P}-07,Vikram Joshi,9810010007,79,66`, `${P}-08,Ananya Iyer,9810010008,76,60`].join('\n');
const BAD = [header,
  `${P}-01,Aarav Sharma,9810010001,92,84`, `${P}-02,Kavya Menon,98765,72,81`, `${P}-03,Rohit Verma,9810010003,88,105`,
  `${P}-01,Sneha Pillai,9810010004,68,52`].join('\n');
fs.writeFileSync(path.join(BUILD, 'candidates-draft.csv'), BAD);
fs.writeFileSync(path.join(BUILD, 'candidates.csv'), GOOD);

// small batch used only to demonstrate crash recovery (scene 8): taken to pending_state up front
const tiny = await call('workflow', '/batches', { as: 'centre1', body: { courseId: 'WEB101' } });
await call('workflow', `/batches/${tiny.id}/candidates`, { as: 'centre1', method: 'PUT', csv: `${header}\n${P}-90,Neha Kulkarni,9810010090,90,88` });
await call('workflow', `/batches/${tiny.id}/submit`, { as: 'centre1', method: 'POST' });
await call('workflow', `/batches/${tiny.id}/review`, { as: 'officer1', body: { decision: 'approve' } });
await call('workflow', `/batches/${tiny.id}/review`, { as: 'officer2', body: { decision: 'approve' } });
facts.tinyBatch = tiny.code;

// existing revoked / replaced certificates for the verification scene
const allCerts = await call('issuance', '/certificates', { as: 'admin1' });
const revokedCert = allCerts.find((c) => c.status === 'revoked')?.id;
const replacedCert = allCerts.find((c) => c.status === 'replaced')?.id;

/* ---------------- browser ---------------- */
const port = 9335;
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(BUILD, 'chrome-profile')}`,
  '--no-first-run', '--hide-scrollbars', '--window-size=1440,810', '--force-device-scale-factor=1.3333333', '--force-color-profile=srgb', 'about:blank'], { stdio: 'ignore' });
let target;
for (let i = 0; i < 160; i++) { try { const l = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); target = l.find((t) => t.type === 'page'); if (target) break; } catch { /* starting */ } await sleep(250); }
if (!target) throw new Error('Chrome did not start');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let seq = 0; const pending = new Map();
let frames = null; let clipErrors = [];
ws.addEventListener('message', (m) => {
  const msg = JSON.parse(m.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
  if (msg.method === 'Page.screencastFrame') {
    const { data, metadata, sessionId } = msg.params;
    if (frames) frames.push({ t: metadata.timestamp, data });
    ws.send(JSON.stringify({ id: ++seq, method: 'Page.screencastFrameAck', params: { sessionId } }));
  }
  if (msg.method === 'Runtime.exceptionThrown') clipErrors.push(`exception ${msg.params.exceptionDetails.text}`);
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') clipErrors.push(`console.error ${msg.params.args.map((a) => a.value ?? a.description).join(' ')}`);
  if (msg.method === 'Network.responseReceived' && msg.params.response.status >= 400) clipErrors.push(`HTTP ${msg.params.response.status} ${msg.params.response.url.replace(BASE, '')}`);
});
const send = (method, params = {}) => new Promise((r) => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(`evaluate failed: ${r.result.exceptionDetails.text} :: ${expr.slice(0, 120)}`);
  return r.result?.result?.value;
};
await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
// CSS viewport 1440x810 at device scale 4/3 => 1920x1080 frames with comfortably large text
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 810, deviceScaleFactor: 0, mobile: false });

// visual-only overlays: cursor, click ripple, role label, dragged-file token, zoom helper
const OVERLAY = `(() => {
  if (window.__demo) return;
  const store = { get() { try { return JSON.parse(sessionStorage.getItem('__demo') || '{}'); } catch { return {}; } }, set(v) { try { sessionStorage.setItem('__demo', JSON.stringify(v)); } catch { /* opaque origin */ } } };
  const css = document.createElement('style');
  css.textContent = \`
    #demo-cursor{position:fixed;left:0;top:0;width:22px;height:22px;z-index:2147483647;pointer-events:none;transform:translate(var(--x,720px),var(--y,420px));transition:transform var(--d,700ms) cubic-bezier(.45,0,.2,1)}
    #demo-ripple{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2px solid rgba(36,87,197,.75);z-index:2147483646;pointer-events:none;opacity:0}
    #demo-ripple.on{animation:demoRipple .45s ease-out}
    @keyframes demoRipple{from{opacity:1;transform:scale(.4)}to{opacity:0;transform:scale(1.3)}}
    #demo-chip{position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483645;pointer-events:none;background:#0f1b2d;color:#fff;font:600 13px/1 "Segoe UI",system-ui,sans-serif;letter-spacing:.04em;padding:9px 16px;border-radius:6px;box-shadow:0 6px 18px rgba(15,27,45,.25);opacity:0;transition:opacity .35s}
    #demo-chip.on{opacity:1}
    #demo-chip b{color:#9db8f5;font-weight:600;margin-right:8px;text-transform:uppercase;letter-spacing:.08em;font-size:11.5px}
    #demo-file{position:fixed;z-index:2147483646;pointer-events:none;display:flex;align-items:center;gap:8px;background:#fff;border:1px solid #cbd3de;border-radius:6px;padding:8px 12px;font:600 13px "Segoe UI",system-ui;color:#0f1b2d;box-shadow:0 10px 24px rgba(15,27,45,.18);transform:translate(var(--fx,1300px),var(--fy,600px));transition:transform 1100ms cubic-bezier(.45,0,.2,1),opacity .3s;opacity:0}
    #root{transition:transform 850ms cubic-bezier(.45,0,.2,1)}
  \`;
  const cur = document.createElement('div'); cur.id = 'demo-cursor';
  cur.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M4 2l14 9.5-6.3 1.3L15.6 21l-3.1 1.4-3.8-8.3L4 18.6z" fill="#0f1b2d" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>';
  const rip = document.createElement('div'); rip.id = 'demo-ripple';
  const chip = document.createElement('div'); chip.id = 'demo-chip';
  const file = document.createElement('div'); file.id = 'demo-file';
  file.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#2457c5" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6"/></svg><span></span>';
  const add = () => { for (const e of [css, cur, rip, chip, file]) document.documentElement.appendChild(e); };
  if (document.body) add(); else document.addEventListener('DOMContentLoaded', add);
  const st = store.get();
  if (st.x !== undefined) { cur.style.setProperty('--d','0ms'); cur.style.setProperty('--x', st.x + 'px'); cur.style.setProperty('--y', st.y + 'px'); }
  if (st.hide) cur.style.display = 'none';
  if (st.chip) { chip.innerHTML = st.chip; chip.classList.add('on'); }
  window.__demo = {
    move(x, y, d) { cur.style.setProperty('--d', d + 'ms'); cur.style.setProperty('--x', x + 'px'); cur.style.setProperty('--y', y + 'px'); const s = store.get(); s.x = x; s.y = y; store.set(s); },
    ripple(x, y) { rip.style.left = x + 'px'; rip.style.top = y + 'px'; rip.classList.remove('on'); void rip.offsetWidth; rip.classList.add('on'); },
    chip(html) { const s = store.get(); s.chip = html; store.set(s); if (html) { chip.innerHTML = html; chip.classList.add('on'); } else chip.classList.remove('on'); },
    cursor(show) { cur.style.display = show ? '' : 'none'; const s = store.get(); s.hide = !show; store.set(s); },
    file(name, x, y, show) { file.querySelector('span').textContent = name; file.style.setProperty('--fx', x + 'px'); file.style.setProperty('--fy', y + 'px'); file.style.opacity = show ? '1' : '0'; },
  };
})();`;
await send('Page.addScriptToEvaluateOnNewDocument', { source: OVERLAY });

let cx = 720, cy = 420;
async function go(url, wait = 1600) { await send('Page.navigate', { url: url.startsWith('http') || url.startsWith('file') ? url : BASE + url }); await sleep(wait); }
async function login(user) {
  await go('/verify', 600);
  await ev(user ? `localStorage.setItem('algohire.session', ${JSON.stringify(JSON.stringify(sessions[user]))})` : `localStorage.removeItem('algohire.session')`);
}
async function chip(role, what) { await ev(`window.__demo?.chip(${JSON.stringify(role ? `<b>${role}</b>${what}` : '')})`); }
// locate an element: {sel} css selector, or {text} button/link text prefix, optionally {within} containing text for a row/container
async function locate(t) {
  const r = await ev(`(() => {
    const t = ${JSON.stringify(t)};
    let scope = document;
    if (t.within) scope = [...document.querySelectorAll(t.withinSel || 'tr, .scenario, .modal, .card, .step')].filter(e => e.textContent.includes(t.within)).sort((a,b)=>a.textContent.length-b.textContent.length)[0];
    if (!scope) return null;
    let el = t.sel ? scope.querySelector(t.sel) : [...scope.querySelectorAll(t.tags || 'button, a, [role=button]')].find(b => b.textContent.trim().startsWith(t.text) && b.offsetParent !== null);
    if (!el) return null;
    if (t.scroll !== false) el.scrollIntoView({ block: 'nearest' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
  })()`);
  if (!r) throw new Error(`element not found: ${JSON.stringify(t)}`);
  return r;
}
async function moveTo(t, d = 750) {
  const r = typeof t.x === 'number' && !t.sel && !t.text ? t : await locate(t);
  cx = r.x; cy = r.y;
  await ev(`window.__demo?.move(${r.x}, ${r.y}, ${d})`);
  await sleep(d + 80);
  return r;
}
async function click(t, { d = 750, after = 500 } = {}) {
  await moveTo(t, d);
  await ev(`window.__demo?.ripple(${cx}, ${cy})`);
  await sleep(140);
  await ev(`(() => { const el = document.elementFromPoint(${cx}, ${cy}); const b = el && (el.closest('button, a, [role=button], input, select, textarea, label') || el); b.click(); if (b.focus) b.focus(); })()`);
  await sleep(after);
}
async function typeText(text, perChar = 45) {
  for (const ch of text) { await send('Input.insertText', { text: ch }); await sleep(perChar); }
}
async function selectAllAndType(t, text) {
  await click(t, { after: 150 });
  await ev(`document.activeElement.select && document.activeElement.select()`);
  await typeText(String(text), 90);
}
async function scrollToEl(t, offset = 90, wait = 1000) {
  await ev(`(() => { const t = ${JSON.stringify(t)}; const el = t.sel ? document.querySelector(t.sel) : [...document.querySelectorAll('h2, h1, .card-head, th, td, div')].find(e => e.textContent.trim().startsWith(t.text)); if (!el) throw new Error('scroll target missing'); window.scrollTo({ top: el.getBoundingClientRect().top + scrollY - ${offset}, behavior: 'smooth' }); })()`);
  await sleep(wait);
}
async function scrollTop(wait = 900) { await ev(`window.scrollTo({ top: 0, behavior: 'smooth' })`); await sleep(wait); }
async function zoom(t, scale = 1.3, hold = 1600) {
  const r = await locate({ ...t, scroll: false });
  await ev(`(() => { const root = document.getElementById('root'); const rr = root.getBoundingClientRect(); root.style.transformOrigin = (${r.x} - rr.left) + 'px ' + (${r.y} - rr.top) + 'px'; root.style.transform = 'scale(${scale})'; })()`);
  await sleep(850 + hold);
  await ev(`document.getElementById('root').style.transform = ''`);
  await sleep(850);
}
async function dropFile(file, t, label) {
  const r = await locate(t);
  await ev(`window.__demo?.file(${JSON.stringify(label)}, 1180, 640, false)`); await sleep(50);
  await ev(`window.__demo?.file(${JSON.stringify(label)}, 1180, 640, true)`); await sleep(350);
  await ev(`window.__demo?.move(1200, 655, 0)`);
  await ev(`window.__demo?.file(${JSON.stringify(label)}, ${r.x - 70}, ${r.y - 18}, true); window.__demo?.move(${r.x - 50}, ${r.y - 3}, 1100)`);
  const data = { items: [], files: [file], dragOperationsMask: 1 };
  await send('Input.dispatchDragEvent', { type: 'dragEnter', x: r.x, y: r.y, data });
  await sleep(600);
  await send('Input.dispatchDragEvent', { type: 'dragOver', x: r.x, y: r.y, data });
  await sleep(600);
  await send('Input.dispatchDragEvent', { type: 'drop', x: r.x, y: r.y, data });
  await ev(`window.__demo?.file(${JSON.stringify(label)}, ${r.x - 70}, ${r.y - 18}, false)`);
  cx = r.x - 50; cy = r.y - 3;
  await sleep(700);
}

/* ---------------- clip recording ---------------- */
async function startClip() {
  frames = []; clipErrors = [];
  await send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
  await ev(`window.__demo?.move(${cx + 0.01}, ${cy}, 0)`); // force an initial frame
  await sleep(120);
}
async function endClip(name, { allow = [] } = {}) {
  const tEnd = Date.now() / 1000;
  await ev(`window.__demo?.move(${cx}, ${cy + 0.01}, 0)`); await sleep(120);
  await send('Page.stopScreencast');
  let fr = frames; frames = null;
  if (!fr.length) { const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 92 }); fr = [{ t: tEnd - 0.1, data: shot.result.data }]; }
  const dir = path.join(CLIPS, name); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  const end = Math.max(tEnd, fr[fr.length - 1].t + 0.1);
  let list = '';
  fr.forEach((f, i) => {
    const fn = `f${String(i).padStart(5, '0')}.jpg`;
    fs.writeFileSync(path.join(dir, fn), Buffer.from(f.data, 'base64'));
    const dur = Math.max(0.001, (i + 1 < fr.length ? fr[i + 1].t : end) - f.t);
    list += `file '${fn}'\nduration ${dur.toFixed(4)}\n`;
  });
  list += `file 'f${String(fr.length - 1).padStart(5, '0')}.jpg'\n`;
  fs.writeFileSync(path.join(dir, 'list.txt'), list);
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'list.txt'),
    '-vf', 'fps=30,scale=1920:1080:flags=lanczos,format=yuv420p', '-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-an', path.join(CLIPS, `${name}.mp4`)]);
  const dur = end - fr[0].t;
  const errs = clipErrors.filter((e) => !allow.some((a) => e.includes(a)));
  facts.clips[name] = { seconds: Number(dur.toFixed(2)), frames: fr.length, unexpectedErrors: errs };
  if (errs.length) facts.problems.push(`${name}: ${errs.join(' | ')}`);
  console.log(`clip ${name}: ${dur.toFixed(1)}s, ${fr.length} frames${errs.length ? `, ERRORS: ${errs.join(' | ')}` : ''}`);
}

/* ---------------- title cards ---------------- */
function titleHtml(kind) {
  const base = `<!doctype html><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;background:#0f1b2d;color:#fff;font-family:"Segoe UI",system-ui,sans-serif;overflow:hidden}
  .wrap{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center}
  .in{opacity:0;transform:translateY(10px);animation:in .9s cubic-bezier(.2,0,.2,1) forwards}
  @keyframes in{to{opacity:1;transform:none}}
  .mark{width:64px;height:64px;border-radius:12px;background:#2457c5;display:grid;place-items:center;font-weight:700;font-size:32px;margin-bottom:22px}
  .name{font-size:76px;font-weight:650;letter-spacing:-.5px}
  .sub{font-size:26px;color:#b9c3d3;margin-top:10px;font-weight:400}
  .rule{width:72px;height:2px;background:#2457c5;margin:34px auto}
  .roles{display:flex;gap:14px;flex-wrap:wrap;justify-content:center;max-width:1000px}
  .role{border:1px solid #2b3c5a;color:#c9d2e0;padding:9px 16px;border-radius:6px;font-size:17px}
  .tag{font-size:30px;color:#dfe6f1;margin-top:18px;font-weight:400}
  .caps{font-size:84px;font-weight:650;letter-spacing:.18em}
  </style>`;
  if (kind === 'open') return `${base}<div class="wrap">
    <div class="mark in">A</div>
    <div class="name in" style="animation-delay:.15s">AlgoHire</div>
    <div class="sub in" style="animation-delay:.35s">Certificate Issuance and Verification Platform</div>
    <div class="rule in" style="animation-delay:.6s"></div>
    <div class="roles in" style="animation-delay:.8s">
      <span class="role">Training centres</span><span class="role">District officers</span><span class="role">State officers</span><span class="role">Administrators</span><span class="role">Public verification</span>
    </div></div>`;
  return `${base}<div class="wrap">
    <div class="mark in">A</div>
    <div class="caps in" style="animation-delay:.15s">ALGOHIRE</div>
    <div class="tag in" style="animation-delay:.45s">From candidate assessment to trusted credentials.</div>
    <div class="rule in" style="animation-delay:.7s"></div>
    <div class="sub in" style="animation-delay:.9s;font-size:20px;color:#7d8aa0">Accountable approvals · Reliable issuance · Verifiable credentials</div></div>`;
}
async function titleClip(name, kind, seconds) {
  const f = path.join(BUILD, `${name}.html`); fs.writeFileSync(f, titleHtml(kind));
  await go('about:blank', 200);
  await startClip();
  await go('file:///' + f.replace(/\\/g, '/'), 200);
  await ev(`window.__demo && window.__demo?.cursor(false)`);
  await sleep(seconds * 1000);
  await endClip(name);
}

/* ================= SCENES ================= */
// 1 — opening title
await titleClip('s1-title', 'open', 9);

// 2 — training centre: create batch, drag in a CSV, row-level validation
await login('centre1');
await go('/batches', 1800);
await ev(`window.__demo?.cursor(true)`);
await chip('Training centre', 'Hyderabad Skill Centre');
cx = 900; cy = 380;
await startClip();
await sleep(500);
await click({ text: 'New batch' }, { after: 700 });
await click({ text: 'Create batch' }, { after: 1800 });
const batchId = await ev(`location.pathname.split('/').pop()`);
facts.demoBatchId = batchId;
await dropFile(path.join(BUILD, 'candidates-draft.csv'), { sel: '.dropzone' }, 'candidates-draft.csv');
await click({ text: 'Validate & upload' }, { after: 1500 });
await scrollToEl({ sel: '.alert.tone-danger' }, 170, 900);
await zoom({ sel: '.table-wrap.scroll' }, 1.25, 1800);
await endClip('s2-upload-errors', { allow: ['HTTP 422'] });

// 3 — fix the file, eligibility results, rule version
await startClip();
await scrollToEl({ sel: '.file-pill' }, 260, 700);
await click({ text: 'Remove' }, { after: 600 });
await dropFile(path.join(BUILD, 'candidates.csv'), { sel: '.dropzone' }, 'candidates.csv');
await click({ text: 'Validate & upload' }, { after: 2200 });
await scrollTop(700);
await zoom({ sel: '.meta-line' }, 1.35, 1300);
await scrollToEl({ text: 'Eligibility' }, 70, 1100);
await zoom({ text: 'Sneha Pillai', tags: 'td', within: 'Sneha Pillai', withinSel: 'tr' }, 1.3, 2400);
await endClip('s3-eligibility');
const detail = await call('workflow', `/batches/${batchId}`, { as: 'centre1' });
facts.demoBatchCode = detail.code;
facts.eligibleAfterUpload = detail.candidates.filter((c) => c.eligible).length;
facts.ruleVersion = detail.rule?.version;
await call('workflow', `/batches/${batchId}/submit`, { as: 'centre1', method: 'POST' });

// 4 — state officer override with mandatory reason
await login('state1');
await go(`/batches/${batchId}`, 2000);
await chip('State officer', 'Eligibility override');
await scrollToEl({ text: 'Eligibility' }, 70, 300);
cx = 1000; cy = 300;
await startClip();
await sleep(400);
await click({ text: 'Mark eligible', within: 'Kavya Menon', withinSel: 'tr' }, { after: 700 });
await click({ sel: '.modal .btn-danger, .modal .btn-primary' }, { after: 500 }); // try to confirm without a reason
await click({ sel: '#confirm-input' }, { after: 200 });
await typeText('Medical leave certified by the district hospital', 32);
await sleep(300);
await click({ text: 'Record override', within: 'Record override', withinSel: '.modal' }, { after: 1800 });
await zoom({ text: 'Kavya Menon', tags: 'td', within: 'Kavya Menon', withinSel: 'tr' }, 1.3, 1600);
await scrollToEl({ text: 'Audit history' }, 80, 1100);
await zoom({ text: 'Eligibility overridden', tags: '.what', within: 'Eligibility overridden', withinSel: 'li' }, 1.35, 1400);
await endClip('s4-override');
const afterOverride = await call('workflow', `/batches/${batchId}`, { as: 'state1' });
const kav = afterOverride.candidates.find((c) => c.name === 'Kavya Menon');
facts.override = { candidate: 'Kavya Menon', eligible: kav.eligible, isOverride: kav.is_override, reason: kav.override_reason };
if (!kav.eligible || !kav.is_override) throw new Error('override did not take effect');

// 5 — two distinct district approvals, final state approval, certificates, PDF with QR
await call('workflow', `/batches/${batchId}/review`, { as: 'officer1', body: { decision: 'approve' } });
await login('officer2');
await go(`/batches/${batchId}`, 2000);
await chip('District officer', 'Second independent approval');
cx = 1000; cy = 250;
await startClip();
await sleep(500);
await moveTo({ text: 'District Officer Priya', tags: 'span', within: 'District review', withinSel: '.step' }, 700);
await sleep(500);
await click({ text: 'Approve', within: 'Your district review', withinSel: '.card' }, { after: 900 });
await click({ text: 'Approve', within: 'Approve', withinSel: '.modal' }, { after: 2000 });
await endClip('s5a-district');
await login('state1');
await go(`/batches/${batchId}`, 2000);
await chip('State officer', 'Final approval');
await startClip();
await sleep(400);
await click({ text: 'Approve', within: 'Final state approval', withinSel: '.card' }, { after: 1200 });
await sleep(400);
await click({ text: 'Approve', within: 'Approve', withinSel: '.modal' }, { after: 1500 });
await endClip('s5b-state');
let certs = [];
for (let i = 0; i < 60; i++) { certs = await call('issuance', `/certificates?batchId=${batchId}`, { as: 'admin1' }); if (certs.length >= 6) break; await sleep(1000); }
facts.certificatesIssued = certs.length;
await go(`/batches/${batchId}`, 2200);
await chip('State officer', 'Certificates issued');
await scrollToEl({ text: 'Certificate ID', sel: null }, 150, 400);
const aaravId = certs.find((c) => c.candidate_name === 'Aarav Sharma').id;
cx = 1100; cy = 500;
await startClip();
await sleep(900);
await moveTo({ text: 'PDF', within: aaravId, withinSel: 'tr' }, 800);
await sleep(700);
await endClip('s5c-certificates');
const aarav = certs.find((c) => c.candidate_name === 'Aarav Sharma');
facts.verifyCert = aarav.id;
await go(`${BASE}/api/issuance/certificates/${aarav.id}/pdf`, 2500);
await chip('Certificate', `${aarav.id} · PDF with QR code`);
await startClip();
await sleep(1500);
await endClip('s5d-pdf');

// 6 — public verification without login
await login(null);
await go('/verify', 1500);
await chip('Public', 'No login required');
cx = 700; cy = 300;
await startClip();
await sleep(300);
await click({ sel: '#cert-id' }, { after: 200 });
await typeText(aarav.id, 40);
await click({ text: 'Verify' }, { after: 1800 });
await endClip('s6a-valid');
if (revokedCert) {
  await go(`/verify/${revokedCert}`, 1800);
  await startClip(); await sleep(1700); await endClip('s6b-revoked');
}
if (replacedCert) {
  await go(`/verify/${replacedCert}`, 1800);
  await startClip(); await sleep(1500); await endClip('s6c-replaced');
}

// 7 — policy impact simulator (read-only)
await login('admin1');
await go('/simulator', 2000);
await chip('Administrator', 'Policy Impact Simulator');
cx = 900; cy = 400;
await startClip();
await sleep(500);
await selectAllAndType({ sel: '.criterion-row:nth-of-type(2) input[aria-label="Threshold"]' }, 65).catch(async () => {
  await selectAllAndType({ text: '', tags: 'input[aria-label="Threshold"]' }, 65);
});
await sleep(300);
await click({ text: 'Run simulation' }, { after: 2200 });
await scrollToEl({ text: 'Eligible today' }, 120, 1200);
await zoom({ sel: '.stats' }, 1.2, 1800);
await scrollToEl({ text: 'Centre-wise pass rate' }, 80, 1100);
await sleep(1200);
await scrollToEl({ text: 'Affected candidates' }, 80, 1200);
await sleep(1000);
await scrollTop(1000);
await zoom({ sel: '.alert.tone-info' }, 1.25, 1500);
await endClip('s7-simulator');
const sim = await call('workflow', '/simulator/run', { as: 'admin1', body: { courseId: 'WEB101', criteria: [{ field: 'attendance', op: '>=', value: 75 }, { field: 'marks', op: '>=', value: 65 }] } });
facts.simulator = sim.summary;

// 8 — failure observatory: real worker crash, retry, no duplicate
await go('/observatory', 3000);
await chip('Developer', 'Failure Observatory · live system');
cx = 900; cy = 300;
await startClip();
await sleep(1200);
await scrollToEl({ text: 'Failure scenarios' }, 80, 900);
await click({ text: 'Inject', within: 'Worker crash during PDF generation', withinSel: '.scenario' }, { after: 900 });
await click({ text: 'Inject failure', within: 'Inject failure', withinSel: '.modal' }, { after: 2200 });
await endClip('s8a-inject');
const before = await call('issuance', '/dev/observatory');
await call('workflow', `/batches/${tiny.id}/review`, { as: 'state1', body: { decision: 'approve' } });
let tinyCerts = [];
for (let i = 0; i < 90; i++) { await sleep(1000); tinyCerts = await call('issuance', `/certificates?batchId=${tiny.id}`, { as: 'admin1' }); if (tinyCerts.length) break; }
await sleep(4000);
const after = await call('issuance', '/dev/observatory');
const tinyJob = after.jobs.find((j) => tinyCerts[0] && j.certificate_id === tinyCerts[0].id);
const attempts = after.jobAttempts.filter((a) => tinyJob && String(a.job_id) === String(tinyJob.id)).map((a) => a.outcome).reverse();
facts.crashRecovery = {
  tinyBatchCertificates: tinyCerts.length, jobAttempts: attempts, jobAttemptsCount: tinyJob?.attempts,
  candidatesWithMultipleValidCertificates: after.candidatesWithMultipleValidCertificates.length,
  duplicatesSuppressedBefore: before.dedupe, duplicatesSuppressedAfter: after.dedupe,
};
await go('/observatory', 3000);
await scrollToEl({ text: 'Retry & recovery log' }, 90, 300);
cx = 1000; cy = 400;
await startClip();
await sleep(900);
await zoom({ sel: '.cols-2 > .card:nth-child(2)' }, 1.3, 2200);
await scrollTop(1100);
await zoom({ sel: '.stats + .stats' }, 1.2, 2200);
await endClip('s8b-recovered');
const health = await Promise.all(['workflow', 'issuance', 'verification'].map((s) => call(s, '/health').then((h) => h.status).catch(() => 'down')));
facts.healthAfter = health;

// 9 — closing title
await titleClip('s9-closing', 'close', 10);

fs.writeFileSync(path.join(BUILD, 'facts.json'), JSON.stringify(facts, null, 2));
console.log(JSON.stringify({ ...facts, clips: undefined }, null, 2));
ws.close(); chrome.kill();
process.exit(facts.problems.length ? 3 : 0);
