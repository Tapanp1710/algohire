import { useEffect, useState } from 'react';
import { api, type Service } from '../api';
import { StatusBadge } from './Verify';

const SCENARIOS: { service: Service; fault: string; title: string; opts: Record<string, number>; explain: string }[] = [
  { service: 'issuance', fault: 'worker_crash_pdf', title: 'Worker crash during PDF generation', opts: { count: 1 },
    explain: 'The next worker to render a PDF exits the process mid-render. Docker restarts it; the job lease expires and the job is retried. The unique job_id and one-valid-cert-per-candidate constraints prevent a duplicate.' },
  { service: 'workflow', fault: 'broker_down', title: 'RabbitMQ interruption (workflow publisher)', opts: { seconds: 30 },
    explain: 'For 30 s the outbox relay cannot publish. Approvals still commit; events wait in the outbox and are published on recovery. Use `docker compose stop rabbitmq` for a real outage.' },
  { service: 'issuance', fault: 'broker_down', title: 'RabbitMQ interruption (issuance publisher)', opts: { seconds: 30 },
    explain: 'Certificates are issued, but certificate.* events queue in the issuance outbox until the broker returns; verification catches up.' },
  { service: 'verification', fault: 'redis_down', title: 'Redis restart', opts: { seconds: 30 },
    explain: 'Cache and rate-limit store unavailable: verification reads the database directly and partner rate limits fall back to in-memory counters. Cache invalidations are retried on reconnect. Real test: `docker compose restart redis`.' },
  { service: 'issuance', fault: 'whatsapp_down', title: 'WhatsApp provider failure', opts: { seconds: 60 },
    explain: 'Deliveries fall back to SMS. Arm SMS failure as well to see retries with backoff until a provider recovers.' },
  { service: 'issuance', fault: 'sms_down', title: 'SMS gateway failure', opts: { seconds: 60 }, explain: 'Combined with WhatsApp failure: deliveries stay pending and retry.' },
  { service: 'workflow', fault: 'approval_outage', title: 'Approval service outage', opts: { seconds: 60 },
    explain: 'workflow-service answers 503 for 60 s. Use the probe below: public and partner verification keep working because verification-service owns its own read model. Real test: `docker compose stop workflow`.' },
  { service: 'verification', fault: 'partner_webhook_down', title: 'Partner webhook downtime', opts: { seconds: 60 },
    explain: 'The partner endpoint returns 503. Signed webhook deliveries are retried with exponential backoff and delivered after recovery.' },
];

export default function ObservatoryPage() {
  const [data, setData] = useState<Record<string, any>>({});
  const [health, setHealth] = useState<Record<string, any>>({});
  const [probe, setProbe] = useState<any>(null);
  const [msg, setMsg] = useState('');

  const poll = async () => {
    const next: Record<string, any> = {}, h: Record<string, any> = {};
    await Promise.all((['workflow', 'issuance', 'verification'] as Service[]).map(async (s) => {
      try { next[s] = await api(s, '/dev/observatory'); } catch (e) { next[s] = { error: (e as Error).message }; }
      try { h[s] = await api(s, '/health'); } catch (e) { h[s] = { status: 'unreachable', error: (e as Error).message }; }
    }));
    setData(next); setHealth(h);
  };
  useEffect(() => { void poll(); const t = setInterval(poll, 2000); return () => clearInterval(t); }, []);

  const arm = async (s: Service, fault: string, opts: Record<string, number>, enabled = true) => {
    try { await api(s, `/dev/faults/${fault}`, { body: enabled ? opts : { enabled: false } }); setMsg(`${enabled ? 'Armed' : 'Cleared'} ${s}:${fault}`); void poll(); }
    catch (e) { setMsg((e as Error).message); }
  };
  const runProbe = async () => {
    const id = data.issuance?.jobs?.find((j: any) => j.certificate_id)?.certificate_id;
    if (!id) return setProbe({ error: 'no certificate issued yet' });
    const started = performance.now();
    try { const r = await api('verification', `/verify/${id}`); setProbe({ ...r, ms: Math.round(performance.now() - started) }); }
    catch (e) { setProbe({ error: (e as Error).message }); }
  };
  const replay = async () => {
    const ev = data.workflow?.outbox?.find((o: any) => o.type === 'batch.approved' && o.published_at);
    if (!ev) return setMsg('no published batch.approved event yet');
    try { await api('workflow', `/dev/replay/${ev.event_id}`, { method: 'POST' }); setMsg(`Re-delivered event ${ev.event_id} — watch duplicate counters`); } catch (e) { setMsg((e as Error).message); }
  };
  const active = (s: Service, f: string) => data[s]?.faults?.find((x: any) => x.name === f)?.active;
  const iss = data.issuance ?? {}, ver = data.verification ?? {}, wf = data.workflow ?? {};
  const certCount = (st: string) => iss.certificateStatus?.find((x: any) => x.status === st)?.n ?? 0;
  const dupes = iss.candidatesWithMultipleValidCertificates?.length ?? 0;

  return (
    <>
      <h1>Failure Observatory</h1>
      <p className="muted">A developer console for injecting real failures into the running system and watching it recover. Refreshes every 2 s.</p>
      {msg && <p>{msg}</p>}
      <div className="grid">
        {(['workflow', 'issuance', 'verification'] as const).map((s) => (
          <div className="stat" key={s}><div className="l">{s}-service</div>
            <div className="v" style={{ fontSize: 16 }}><StatusBadge status={health[s]?.status === 'ok' ? 'valid' : health[s]?.status === 'degraded' ? 'pending' : 'failed'} /> {health[s]?.status}</div>
            <div className="l">broker: {health[s]?.broker ?? '?'}{s === 'verification' ? ` · redis: ${health[s]?.redis ?? '?'}` : ''}</div></div>
        ))}
        <div className="stat"><div className="v ok">{certCount('valid')}</div><div className="l">valid certificates</div></div>
        <div className="stat"><div className="v">{certCount('revoked')} / {certCount('replaced')}</div><div className="l">revoked / replaced</div></div>
        <div className={`stat`}><div className={`v ${dupes ? 'error' : 'ok'}`}>{dupes}</div><div className="l">candidates with &gt;1 valid certificate (must be 0)</div></div>
        <div className="stat"><div className="v">{(iss.dedupe ?? []).reduce((a: number, d: any) => a + d.n, 0)}</div><div className="l">duplicates suppressed (issuance)</div></div>
        <div className="stat"><div className="v">{(wf.outboxPending ?? 0) + (iss.outboxPending ?? 0)}</div><div className="l">events waiting in outboxes</div></div>
      </div>

      <h2>Inject a failure</h2>
      <div className="grid3">
        {SCENARIOS.map((sc) => (
          <div className="panel" key={sc.service + sc.fault}>
            <div className="row"><b>{sc.title}</b> {active(sc.service, sc.fault) && <span className="badge b-bad">ACTIVE</span>}</div>
            <p className="muted" style={{ margin: '4px 0 8px' }}>{sc.explain}</p>
            <div className="row">
              <button className="danger" onClick={() => arm(sc.service, sc.fault, sc.opts)}>Inject</button>
              <button className="secondary" onClick={() => arm(sc.service, sc.fault, sc.opts, false)}>Recover now</button>
            </div>
          </div>
        ))}
        <div className="panel">
          <b>Duplicate event delivery</b>
          <p className="muted">Re-publishes the last batch.approved event. Consumers deduplicate by event ID and job idempotency key, so the certificate count must not change.</p>
          <button onClick={replay}>Replay event</button>
        </div>
        <div className="panel">
          <b>Verification probe</b>
          <p className="muted">Verifies a real certificate straight from verification-service. Run it during an approval outage.</p>
          <button onClick={runProbe}>Probe verification</button>
          {probe && <p>{probe.error ? <span className="error">{probe.error}</span> : <>{probe.certificateId}: <StatusBadge status={probe.status} /> in {probe.ms} ms from {probe.source}</>}</p>}
        </div>
      </div>

      <div className="grid3">
        <div className="panel"><h2>Issuance jobs</h2>
          <p className="muted">{(iss.jobStatus ?? []).map((s: any) => `${s.status}: ${s.n}`).join(' · ')}</p>
          <div className="scroll"><table><thead><tr><th>Job</th><th>Status</th><th>Attempts</th><th>Worker</th><th>Certificate / error</th></tr></thead><tbody>
            {(iss.jobs ?? []).map((j: any) => <tr key={j.id}><td>#{j.id} {j.kind}</td><td><StatusBadge status={j.status} /></td><td>{j.attempts}</td><td className="muted">{j.locked_by ?? ''}</td>
              <td>{j.certificate_id ?? <span className="error">{j.last_error}</span>}</td></tr>)}
          </tbody></table></div>
        </div>
        <div className="panel"><h2>Retry &amp; recovery log</h2>
          <div className="scroll"><table><thead><tr><th>Job</th><th>Try</th><th>Outcome</th><th>Worker</th><th>Detail</th></tr></thead><tbody>
            {(iss.jobAttempts ?? []).map((a: any) => <tr key={a.id}><td>#{a.job_id}</td><td>{a.attempt}</td>
              <td><span className={`badge ${a.outcome === 'issued' ? 'b-ok' : a.outcome === 'crashed' || a.outcome.startsWith('failed') ? 'b-bad' : 'b-warn'}`}>{a.outcome}</span></td>
              <td className="muted">{a.worker}</td><td className="muted">{a.error}</td></tr>)}
          </tbody></table></div>
        </div>
        <div className="panel"><h2>Duplicate prevention</h2>
          <table><tbody>{(iss.dedupe ?? []).map((d: any) => <tr key={d.kind}><td>{d.kind.replace(/_/g, ' ')}</td><td>{d.n}</td></tr>)}
            {!(iss.dedupe ?? []).length && <tr><td className="muted">No duplicates seen yet.</td></tr>}</tbody></table>
          <h3>Notifications</h3>
          <p className="muted">{(iss.deliveries ?? []).map((d: any) => `${d.status}${d.channel ? ` via ${d.channel}` : ''}: ${d.n}`).join(' · ') || 'none'}</p>
          <div className="scroll" style={{ maxHeight: 160 }}><table><tbody>{(iss.notificationAttempts ?? []).slice(0, 12).map((n: any) => <tr key={n.id}><td>{n.certificate_id}</td><td>{n.channel}</td><td>{n.success ? <span className="ok">sent</span> : <span className="error">{n.error}</span>}</td></tr>)}</tbody></table></div>
        </div>
        <div className="panel"><h2>Event history (outboxes)</h2>
          <div className="scroll"><table><thead><tr><th>Service</th><th>Event</th><th>Aggregate</th><th>Published</th><th>Tries</th></tr></thead><tbody>
            {[...(wf.outbox ?? []).map((o: any) => ({ ...o, svc: 'workflow' })), ...(iss.outbox ?? []).map((o: any) => ({ ...o, svc: 'issuance' }))]
              .sort((a, b) => +new Date(b.created_at) - +new Date(a.created_at)).slice(0, 40)
              .map((o: any) => <tr key={o.svc + o.id}><td>{o.svc}</td><td>{o.type}</td><td className="muted">{String(o.aggregate_id).slice(0, 16)}</td>
                <td>{o.published_at ? <span className="ok">✓</span> : <span className="error" title={o.last_error}>pending{o.last_error ? ` (${o.last_error})` : ''}</span>}</td><td>{o.attempts}</td></tr>)}
          </tbody></table></div>
        </div>
        <div className="panel"><h2>Partner webhooks</h2>
          <p className="muted">{(ver.webhookStatus ?? []).map((s: any) => `${s.status}: ${s.n}`).join(' · ') || 'none yet'}</p>
          <div className="scroll"><table><thead><tr><th>#</th><th>Event</th><th>Status</th><th>Tries</th><th>Last</th></tr></thead><tbody>
            {(ver.webhooks ?? []).map((w: any) => <tr key={w.id}><td>{w.id}</td><td>{w.event_type}</td><td><StatusBadge status={w.status} /></td><td>{w.attempts}</td><td className="muted">{w.last_status_code ?? ''} {w.last_error ?? ''}</td></tr>)}
          </tbody></table></div>
          <h3>Mock partner inbox (signature check)</h3>
          <table><tbody>{(ver.mockPartnerInbox ?? []).slice(0, 6).map((m: any) => <tr key={m.id}><td>{m.event_type}</td><td>{m.signature_valid ? <span className="ok">signature valid</span> : <span className="error">bad signature</span>}</td></tr>)}</tbody></table>
        </div>
        <div className="panel"><h2>Verification read model</h2>
          <p>{(ver.certificateViews ?? []).map((v: any) => `${v.status}: ${v.n}`).join(' · ') || 'empty'}</p>
          <p className="muted">Cache hits {ver.edgeStats?.cacheHits ?? 0} · misses {ver.edgeStats?.cacheMisses ?? 0} · Redis errors {ver.edgeStats?.redisErrors ?? 0} · in-memory rate-limit decisions {ver.edgeStats?.memoryRateLimited ?? 0}</p>
          <h3>Consumer failures (retried)</h3>
          <table><tbody>{[...(wf.consumerFailures ?? []), ...(iss.consumerFailures ?? []), ...(ver.consumerFailures ?? [])].slice(0, 8).map((f: any) => <tr key={f.consumer + f.id}><td>{f.consumer}</td><td className="muted">{f.error}</td></tr>)}</tbody></table>
        </div>
      </div>
    </>
  );
}
