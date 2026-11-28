import { useEffect, useRef, useState } from 'react';
import { api, type Service } from '../api';
import { useConfirm, useToast } from '../components/feedback';
import { Alert, Badge, Button, Card, EmptyState, Icon, PageHeader, Stat, StatusBadge, fmtTime } from '../components/ui';

interface Scenario { service: Service; fault: string; title: string; opts: { count?: number; seconds?: number }; effect: string; recovery: string; real?: string }
const SCENARIOS: Scenario[] = [
  { service: 'issuance', fault: 'worker_crash_pdf', title: 'Worker crash during PDF generation', opts: { count: 1 },
    effect: 'The next worker that renders a PDF exits mid-render.', recovery: 'Docker restarts the worker; the job lease expires and another worker retries it. Database constraints prevent a duplicate certificate.' },
  { service: 'workflow', fault: 'broker_down', title: 'RabbitMQ interruption — workflow publisher', opts: { seconds: 30 },
    effect: 'For 30 s, workflow cannot publish events.', recovery: 'Approvals still commit. Events wait in the outbox and are published, in order, when the broker returns.', real: 'docker compose stop rabbitmq' },
  { service: 'issuance', fault: 'broker_down', title: 'RabbitMQ interruption — issuance publisher', opts: { seconds: 30 },
    effect: 'For 30 s, certificate events are held back.', recovery: 'Certificates are still issued; verification catches up once the outbox drains.' },
  { service: 'verification', fault: 'redis_down', title: 'Redis restart', opts: { seconds: 30 },
    effect: 'For 30 s, the cache and rate-limit store are unavailable.', recovery: 'Verification reads PostgreSQL directly and rate limits fall back to in-memory counters. Pending cache invalidations are replayed on reconnect.', real: 'docker compose restart redis' },
  { service: 'issuance', fault: 'whatsapp_down', title: 'WhatsApp provider failure', opts: { seconds: 60 },
    effect: 'For 60 s, WhatsApp delivery fails.', recovery: 'Deliveries fall back to SMS automatically.' },
  { service: 'issuance', fault: 'sms_down', title: 'SMS gateway failure', opts: { seconds: 60 },
    effect: 'For 60 s, SMS delivery fails.', recovery: 'Combined with a WhatsApp failure, deliveries stay pending and retry with backoff.' },
  { service: 'workflow', fault: 'approval_outage', title: 'Approval service outage', opts: { seconds: 60 },
    effect: 'For 60 s, workflow-service answers every request with 503.', recovery: 'Public and partner verification keep working from their own read model. Use the verification probe to confirm.', real: 'docker compose stop workflow' },
  { service: 'verification', fault: 'partner_webhook_down', title: 'Partner webhook downtime', opts: { seconds: 60 },
    effect: 'For 60 s, the partner endpoint returns 503.', recovery: 'Signed webhook deliveries retry with exponential backoff and complete after recovery.' },
];
const SERVICES: Service[] = ['workflow', 'issuance', 'verification'];

export default function ObservatoryPage() {
  const toast = useToast();
  const confirm = useConfirm();
  const [data, setData] = useState<Record<string, any>>({});
  const [health, setHealth] = useState<Record<string, any>>({});
  const [updated, setUpdated] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [probe, setProbe] = useState<any>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  const poll = async () => {
    const next: Record<string, any> = {}, h: Record<string, any> = {};
    await Promise.all(SERVICES.map(async (s) => {
      try { next[s] = await api(s, '/dev/observatory'); } catch (e) { next[s] = { error: (e as Error).message }; }
      try { h[s] = await api(s, '/health'); } catch (e) { h[s] = { status: 'unreachable', error: (e as Error).message }; }
    }));
    setData(next); setHealth(h); setUpdated(new Date().toISOString());
  };
  useEffect(() => { void poll(); const t = setInterval(() => { if (!pausedRef.current) void poll(); }, 2000); return () => clearInterval(t); }, []);

  const faultOf = (s: Service, f: string) => data[s]?.faults?.find((x: any) => x.name === f);
  const inject = async (sc: Scenario) => {
    const r = await confirm({ title: `Inject: ${sc.title}?`, tone: 'danger', confirmLabel: 'Inject failure',
      message: <><p>{sc.effect}</p><p className="mt-8"><b>Expected recovery:</b> {sc.recovery}</p><p className="mt-8 muted small">This affects the running system for everyone using it.</p></> });
    if (!r.ok) return;
    setBusy(sc.service + sc.fault);
    try { await api(sc.service, `/dev/faults/${sc.fault}`, { body: sc.opts }); toast.info('Failure injected', sc.title); await poll(); }
    catch (e) { toast.error('Could not inject failure', (e as Error).message); }
    finally { setBusy(null); }
  };
  const recover = async (sc: Scenario) => {
    setBusy(sc.service + sc.fault);
    try { await api(sc.service, `/dev/faults/${sc.fault}`, { body: { enabled: false } }); toast.success('Fault cleared', sc.title); await poll(); }
    catch (e) { toast.error('Could not clear fault', (e as Error).message); }
    finally { setBusy(null); }
  };
  const runProbe = async () => {
    const id = data.issuance?.jobs?.find((j: any) => j.certificate_id)?.certificate_id;
    if (!id) { setProbe({ error: 'No certificate has been issued yet.' }); return; }
    const t0 = performance.now();
    try { const r = await api('verification', `/verify/${id}`); setProbe({ ...r, ms: Math.round(performance.now() - t0), at: new Date().toISOString() }); }
    catch (e) { setProbe({ error: (e as Error).message, at: new Date().toISOString() }); }
  };
  const replay = async () => {
    const ev = data.workflow?.outbox?.find((o: any) => o.type === 'batch.approved' && o.published_at);
    if (!ev) { toast.error('Nothing to replay', 'No published batch.approved event yet.'); return; }
    const r = await confirm({ title: 'Re-deliver the last batch.approved event?', confirmLabel: 'Replay event',
      message: 'The event is published to RabbitMQ again. Consumers should recognise it as a duplicate: the certificate count must not change and the duplicate counter should increase.' });
    if (!r.ok) return;
    try { await api('workflow', `/dev/replay/${ev.event_id}`, { method: 'POST' }); toast.success('Event re-delivered', 'Watch the duplicate counters.'); }
    catch (e) { toast.error('Replay failed', (e as Error).message); }
  };

  const iss = data.issuance ?? {}, ver = data.verification ?? {}, wf = data.workflow ?? {};
  const certN = (st: string) => iss.certificateStatus?.find((x: any) => x.status === st)?.n ?? 0;
  const jobN = (st: string) => iss.jobStatus?.find((x: any) => x.status === st)?.n ?? 0;
  const dupes = iss.candidatesWithMultipleValidCertificates?.length ?? 0;
  const suppressed = (iss.dedupe ?? []).reduce((a: number, d: any) => a + d.n, 0);
  const outboxPending = (wf.outboxPending ?? 0) + (iss.outboxPending ?? 0);
  const active = SCENARIOS.filter((sc) => faultOf(sc.service, sc.fault)?.active);
  const crashes = (iss.jobAttempts ?? []).filter((a: any) => a.outcome === 'crashed').length;

  return (
    <>
      <PageHeader title="Failure observatory"
        description="Developer console for injecting real failures into the running system and watching it recover."
        actions={<>
          <span className="small muted row" style={{ gap: 6 }}><span className={`health-dot ${paused ? 'warn' : 'ok'}`} />{paused ? 'Paused' : 'Live'} · updated {fmtTime(updated)}</span>
          <Button icon={paused ? 'play' : 'pause'} onClick={() => setPaused((p) => !p)}>{paused ? 'Resume' : 'Pause'}</Button>
        </>} />

      {active.length > 0 && (
        <Alert tone="warning" title={`${active.length} injected failure${active.length > 1 ? 's' : ''} active`}>
          {active.map((a) => a.title).join(' · ')}
        </Alert>
      )}

      <div className="stats">
        {SERVICES.map((s) => {
          const h = health[s];
          const st = h?.status === 'ok' ? 'ok' : h?.status === 'degraded' ? 'warn' : 'bad';
          return (
            <div className="stat" key={s}>
              <div className="label">{s}-service</div>
              <div className="value" style={{ fontSize: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
                <span className={`health-dot ${h ? st : 'warn'}`} />{h ? (h.status === 'ok' ? 'Healthy' : h.status === 'degraded' ? 'Degraded' : 'Unreachable') : 'Checking…'}
              </div>
              <div className="hint">Broker {h?.broker ?? '—'}{s === 'verification' ? ` · Redis ${h?.redis ?? '—'}` : ''}</div>
            </div>
          );
        })}
      </div>

      <div className="stats">
        <Stat label="Valid certificates" value={certN('valid')} hint={`${certN('revoked')} revoked · ${certN('replaced')} replaced`} tone="success" />
        <Stat label="Candidates with >1 valid certificate" value={<span className={dupes ? 't-danger' : 't-success'}>{dupes}</span>} hint={dupes ? 'Integrity violation' : 'Must always be 0'} tone={dupes ? 'danger' : 'success'} />
        <Stat label="Duplicates suppressed" value={suppressed} hint="Repeated events & jobs safely ignored" />
        <Stat label="Issuance jobs" value={`${jobN('done')} done`} hint={`${jobN('pending')} pending · ${jobN('processing')} processing · ${jobN('failed')} failed`} tone={jobN('failed') ? 'danger' : undefined} />
        <Stat label="Worker crashes recovered" value={crashes} hint="in recent attempt log" tone={crashes ? 'warning' : undefined} />
        <Stat label="Events waiting in outboxes" value={outboxPending} hint={outboxPending ? 'Will publish when the broker is reachable' : 'All events published'} tone={outboxPending ? 'warning' : undefined} />
      </div>

      <div className="cols-main" style={{ marginBottom: 20 }}>
        <Card title="Failure scenarios" sub="Each injection asks for confirmation and affects the live system. Faults expire automatically." flush>
          {SCENARIOS.map((sc) => {
            const f = faultOf(sc.service, sc.fault);
            const isActive = !!f?.active;
            return (
              <div key={sc.service + sc.fault} className={`scenario${isActive ? ' active' : ''}`}>
                <div>
                  <div className="st">{sc.title} <span className="chip">{sc.service}</span>
                    {isActive && <Badge tone="warning" dot>Active{f.until ? ` until ${fmtTime(f.until)}` : f.remaining ? ` · ${f.remaining} trip left` : ''}</Badge>}</div>
                  <div className="sd">{sc.effect} {sc.recovery}</div>
                  {sc.real && <div className="sd">Real outage: <code>{sc.real}</code></div>}
                </div>
                <div className="row" style={{ flexWrap: 'nowrap' }}>
                  <Button size="sm" disabled={!isActive} loading={busy === sc.service + sc.fault && isActive} onClick={() => recover(sc)}>Recover now</Button>
                  <Button size="sm" variant="danger-outline" icon="zap" disabled={isActive} loading={busy === sc.service + sc.fault && !isActive} onClick={() => inject(sc)}>Inject</Button>
                </div>
              </div>
            );
          })}
        </Card>
        <div>
          <Card title="Verification probe" sub="Verifies a real certificate directly from verification-service. Run it during an approval outage."
            footer={<Button variant="primary" icon="shield" onClick={runProbe}>Run probe</Button>}>
            {probe ? (probe.error ? <Alert tone="danger" inline title="Probe failed">{probe.error}</Alert> : (
              <div className="kv">
                <div className="k">Certificate</div><div className="mono">{probe.certificateId}</div>
                <div className="k">Result</div><div><StatusBadge status={probe.status} /></div>
                <div className="k">Latency</div><div>{probe.ms} ms · {probe.source}</div>
                <div className="k">Workflow at the time</div><div>{health.workflow?.status === 'ok' ? 'healthy' : <span className="t-warning">{health.workflow?.status ?? 'unknown'}</span>}</div>
              </div>)) : <p className="muted small">No probe run yet.</p>}
          </Card>
          <Card title="Duplicate delivery" sub="Re-publish the last batch.approved event. The certificate count must not change."
            footer={<Button icon="refresh" onClick={replay}>Replay event…</Button>}>
            <ul className="list-plain" style={{ margin: '-16px -18px' }}>
              {(iss.dedupe ?? []).length ? iss.dedupe.map((d: any) => <li key={d.kind}><span>{d.kind.replace(/_/g, ' ')}</span><b>{d.n}</b></li>)
                : <li className="muted">No duplicates seen yet.</li>}
            </ul>
          </Card>
        </div>
      </div>

      <div className="cols-2" style={{ marginBottom: 20 }}>
        <Card title="Issuance jobs" sub="Durable job queue, leased by background workers" flush>
          <Table empty="No jobs yet" head={['Job', 'Status', 'Attempts', 'Worker', 'Result']} rows={(iss.jobs ?? []).map((j: any) => [
            <span key="a">#{j.id} <span className="muted">{j.kind}</span></span>, <StatusBadge key="b" status={j.status} />,
            <span key="c" className={j.attempts > 1 ? 't-warning strong' : ''}>{j.attempts}</span>,
            <span key="d" className="muted mono small">{j.locked_by ?? '—'}</span>,
            j.certificate_id ? <span key="e" className="mono">{j.certificate_id}</span> : <span key="e" className="t-danger small">{j.last_error ?? '—'}</span>])} />
        </Card>
        <Card title="Retry & recovery log" sub="Every job attempt, including crashes and retries" flush>
          <Table empty="No attempts yet" head={['Job', 'Try', 'Outcome', 'Worker', 'Detail']} rows={(iss.jobAttempts ?? []).map((a: any) => [
            `#${a.job_id}`, a.attempt,
            <Badge key="o" tone={a.outcome === 'issued' ? 'success' : a.outcome === 'crashed' || a.outcome.startsWith('failed') ? 'danger' : a.outcome === 'already_issued' ? 'info' : 'warning'}>{a.outcome.replace(/_/g, ' ')}</Badge>,
            <span key="w" className="muted mono small">{a.worker}</span>, <span key="e" className="small muted">{a.error ?? ''}</span>])} />
        </Card>
        <Card title="Event history" sub="Latest events in the workflow and issuance outboxes" flush>
          <Table empty="No events yet" head={['Service', 'Event', 'Aggregate', 'Published', 'Tries']} rows={[
            ...(wf.outbox ?? []).map((o: any) => ({ ...o, svc: 'workflow' })), ...(iss.outbox ?? []).map((o: any) => ({ ...o, svc: 'issuance' }))]
            .sort((a, b) => +new Date(b.created_at) - +new Date(a.created_at)).slice(0, 40)
            .map((o: any) => [o.svc, <span key="t" className="mono small">{o.type}</span>, <span key="g" className="muted mono small">{String(o.aggregate_id).slice(0, 18)}</span>,
              o.published_at ? <span key="p" className="t-success row nowrap" style={{ gap: 4, flexWrap: 'nowrap', whiteSpace: 'nowrap' }}><Icon name="check" size={13} />{fmtTime(o.published_at)}</span>
                : <span key="p" className="t-warning small" title={o.last_error ?? ''}>Waiting{o.last_error ? ` — ${o.last_error}` : ''}</span>, o.attempts])} />
        </Card>
        <Card title="Notifications" sub={(iss.deliveries ?? []).map((d: any) => `${d.n} ${d.status}${d.channel ? ` via ${d.channel === 'sms' ? 'SMS' : 'WhatsApp'}` : ''}`).join(' · ') || 'No deliveries yet'} flush>
          <Table empty="No notification attempts yet" head={['Certificate', 'Channel', 'Result', 'Time']} rows={(iss.notificationAttempts ?? []).map((n: any) => [
            <span key="c" className="mono small">{n.certificate_id}</span>, n.channel === 'sms' ? 'SMS' : 'WhatsApp',
            n.success ? <Badge key="r" tone="success">Sent</Badge> : <span key="r" className="t-danger small">{n.error}</span>, <span key="t" className="muted">{fmtTime(n.at)}</span>])} />
        </Card>
        <Card title="Partner webhooks" sub={(ver.webhookStatus ?? []).map((s: any) => `${s.n} ${s.status}`).join(' · ') || 'No deliveries yet'} flush>
          <Table empty="No webhook deliveries yet" head={['#', 'Event', 'Status', 'Tries', 'Last response']} rows={(ver.webhooks ?? []).map((w: any) => [
            w.id, <span key="e" className="mono small">{w.event_type}</span>, <StatusBadge key="s" status={w.status} />,
            <span key="a" className={w.attempts > 1 ? 't-warning strong' : ''}>{w.attempts}</span>, <span key="l" className="muted small">{[w.last_status_code, w.last_error].filter(Boolean).join(' ') || '—'}</span>])} />
          {(ver.mockPartnerInbox ?? []).length > 0 && (
            <div className="card-foot" style={{ justifyContent: 'flex-start' }}>
              <span className="small muted">Mock partner received {ver.mockPartnerInbox.length} recent deliveries · {ver.mockPartnerInbox.filter((m: any) => m.signature_valid).length} with a valid HMAC signature</span>
            </div>
          )}
        </Card>
        <Card title="Verification read model" sub="Projection owned by verification-service">
          <div className="kv">
            <div className="k">Certificates</div><div>{(ver.certificateViews ?? []).map((v: any) => `${v.n} ${v.status}`).join(' · ') || 'empty'}</div>
            <div className="k">Cache</div><div>{ver.edgeStats?.cacheHits ?? 0} hits · {ver.edgeStats?.cacheMisses ?? 0} misses</div>
            <div className="k">Redis errors</div><div>{ver.edgeStats?.redisErrors ?? 0}</div>
            <div className="k">Fallback rate limiting</div><div>{ver.edgeStats?.memoryRateLimited ?? 0} decisions made in memory</div>
            <div className="k">Consumer failures</div><div>{[...(wf.consumerFailures ?? []), ...(iss.consumerFailures ?? []), ...(ver.consumerFailures ?? [])].length || 'none'} <span className="muted small">(retried automatically)</span></div>
          </div>
        </Card>
      </div>
    </>
  );
}

function Table({ head, rows, empty }: { head: string[]; rows: React.ReactNode[][]; empty: string }) {
  if (!rows.length) return <EmptyState title={empty} />;
  return (
    <div className="table-wrap scroll" style={{ maxHeight: 320 }}>
      <table className="table">
        <thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}
