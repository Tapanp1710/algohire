import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import {
  ah, createApp, errorHandler, EventTypes, handleOnce, HttpError, requireRole, withTx,
  type Broker, type Client, type EventEnvelope, type Faults, type Logger, type Pool,
} from '@algohire/shared';

export const SERVICE = 'verification-service';
export const VERIFICATION_FAULTS = ['partner_webhook_down', 'redis_down'];
export const MAX_BULK = 1000;
export const DEMO_PARTNER_KEY = 'ah_demo_partner_key_123';
export const DEMO_WEBHOOK_SECRET = 'whsec_demo_secret';
const CACHE_TTL_SECONDS = 30;

export const hashKey = (k: string) => createHash('sha256').update(k).digest('hex');
export function sign(secret: string, timestamp: number, body: string) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}
export function verifySignature(secret: string, header: string | undefined, body: string, toleranceSeconds = 300) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m) return false;
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > toleranceSeconds) return false;
  const expected = Buffer.from(sign(secret, Number(m[1]), body), 'hex');
  return timingSafeEqual(expected, Buffer.from(m[2], 'hex'));
}

/** Redis-backed cache + rate limiter that degrades to DB reads / in-memory limits when Redis is unavailable. */
export class Edge {
  stats = { cacheHits: 0, cacheMisses: 0, redisErrors: 0, memoryRateLimited: 0 };
  private memory = new Map<string, { count: number; resetAt: number }>();
  private pendingInvalidations = new Set<string>();
  constructor(private redis: Redis | null, private faults: Faults, private log: Logger) {
    redis?.on('ready', () => { void this.flushInvalidations(); });
  }
  private available() { return !!this.redis && this.redis.status === 'ready' && !this.faults.isActive('redis_down'); }
  status() { return this.faults.isActive('redis_down') ? 'down (simulated)' : this.redis?.status ?? 'not configured'; }

  async get(id: string): Promise<any | null> {
    if (!this.available()) return null;
    try {
      const v = await this.redis!.get(`cert:${id}`);
      v ? this.stats.cacheHits++ : this.stats.cacheMisses++;
      return v ? JSON.parse(v) : null;
    } catch { this.stats.redisErrors++; return null; }
  }
  async set(id: string, v: unknown) {
    if (!this.available() || this.pendingInvalidations.size) return;
    try { await this.redis!.set(`cert:${id}`, JSON.stringify(v), 'EX', CACHE_TTL_SECONDS); } catch { this.stats.redisErrors++; }
  }
  /** Invalidation must never be lost: if Redis is unreachable it is retried on reconnect (and TTL bounds staleness). */
  async invalidate(ids: string[]) {
    for (const id of ids) this.pendingInvalidations.add(id);
    await this.flushInvalidations();
  }
  private async flushInvalidations() {
    if (!this.redis || this.redis.status !== 'ready' || !this.pendingInvalidations.size) return;
    const ids = [...this.pendingInvalidations];
    try { await this.redis.del(...ids.map((i) => `cert:${i}`)); ids.forEach((i) => this.pendingInvalidations.delete(i)); }
    catch (e) { this.stats.redisErrors++; this.log.warn({ err: (e as Error).message }, 'cache invalidation deferred'); }
  }
  async rateLimit(key: string, limit: number): Promise<{ allowed: boolean; remaining: number; resetSeconds: number; backend: string }> {
    const windowStart = Math.floor(Date.now() / 60000);
    const resetSeconds = 60 - Math.floor((Date.now() / 1000) % 60);
    if (this.available()) {
      try {
        const k = `rl:${key}:${windowStart}`;
        const [[, n]] = (await this.redis!.multi().incr(k).expire(k, 61).exec()) as [[unknown, number], unknown];
        return { allowed: n <= limit, remaining: Math.max(0, limit - n), resetSeconds, backend: 'redis' };
      } catch { this.stats.redisErrors++; }
    }
    // Fallback: per-instance in-memory fixed window so partners keep working during a Redis restart.
    const m = this.memory.get(key);
    const entry = m && m.resetAt > Date.now() ? m : { count: 0, resetAt: (windowStart + 1) * 60000 };
    entry.count++;
    this.memory.set(key, entry);
    this.stats.memoryRateLimited++;
    return { allowed: entry.count <= limit, remaining: Math.max(0, limit - entry.count), resetSeconds, backend: 'memory' };
  }
}

const toView = (r: any) => r && ({
  certificateId: r.certificate_id, status: r.status, valid: r.status === 'valid',
  candidateName: r.candidate_name, courseName: r.course_name, centreName: r.centre_name, issuedAt: r.issued_at,
  replaces: r.replaces, replacedBy: r.replaced_by, revokedReason: r.revoked_reason, revokedAt: r.revoked_at, pdfSha256: r.pdf_sha256,
});

/** Applies one certificate event to the read model. Order-tolerant: a late 'issued' never resurrects a revoked/replaced certificate. */
export async function applyCertificateEvent(c: Client, e: EventEnvelope) {
  const p = e.payload;
  if (e.type === EventTypes.CertificateIssued) {
    await c.query(`INSERT INTO certificate_views(certificate_id,candidate_name,enrollment_no,course_name,centre_name,batch_code,issued_at,status,replaces,pdf_sha256)
      VALUES ($1,$2,$3,$4,$5,$6,$7,'valid',$8,$9)
      ON CONFLICT (certificate_id) DO UPDATE SET candidate_name=EXCLUDED.candidate_name, enrollment_no=EXCLUDED.enrollment_no, course_name=EXCLUDED.course_name,
        centre_name=EXCLUDED.centre_name, batch_code=EXCLUDED.batch_code, issued_at=EXCLUDED.issued_at, replaces=EXCLUDED.replaces, pdf_sha256=EXCLUDED.pdf_sha256, updated_at=now()`,
      [p.certificateId, p.candidateName, p.enrollmentNo, p.courseName, p.centreName, p.batchCode, p.issuedAt, p.replaces ?? null, p.pdfSha256 ?? null]);
    if (p.replaces) {
      await c.query(`INSERT INTO certificate_views(certificate_id,status,replaced_by) VALUES ($1,'replaced',$2)
        ON CONFLICT (certificate_id) DO UPDATE SET status=CASE WHEN certificate_views.status='revoked' THEN 'revoked' ELSE 'replaced' END, replaced_by=$2, updated_at=now()`, [p.replaces, p.certificateId]);
    }
  } else if (e.type === EventTypes.CertificateRevoked) {
    await c.query(`INSERT INTO certificate_views(certificate_id,status,revoked_reason,revoked_at) VALUES ($1,'revoked',$2,$3)
      ON CONFLICT (certificate_id) DO UPDATE SET status='revoked', revoked_reason=$2, revoked_at=$3, updated_at=now()`, [p.certificateId, p.reason, p.at]);
  } else if (e.type === EventTypes.CertificateReplaced) {
    await c.query(`INSERT INTO certificate_views(certificate_id,status,replaced_by) VALUES ($1,'replaced',$2)
      ON CONFLICT (certificate_id) DO UPDATE SET status=CASE WHEN certificate_views.status='revoked' THEN 'revoked' ELSE 'replaced' END, replaced_by=$2, updated_at=now()`, [p.certificateId, p.replacedBy]);
  }
  return [p.certificateId, p.replaces].filter(Boolean) as string[];
}

export async function handleCertificateEvent(pool: Pool, edge: Edge, e: EventEnvelope) {
  let touched: string[] = [];
  await handleOnce(pool, 'verification.certificates', e, async (c) => {
    touched = await applyCertificateEvent(c, e);
    // Fan-out (webhook outbox, same transaction) only to partners that previously checked the affected
    // certificate. certificate.issued notifies nobody: no partner can have checked a brand-new certificate.
    // For certificate.replaced, payload.certificateId is the OLD certificate, so partners who checked it are notified.
    if (e.type === EventTypes.CertificateRevoked || e.type === EventTypes.CertificateReplaced) {
      await c.query(`INSERT INTO webhook_deliveries(partner_id,event_id,event_type,payload)
        SELECT p.id, $1, $2, $3 FROM partners p JOIN partner_checks pc ON pc.partner_id=p.id
        WHERE pc.certificate_id=$4 AND p.active AND p.webhook_url IS NOT NULL ON CONFLICT DO NOTHING`,
        [e.eventId, e.type, JSON.stringify({ id: e.eventId, type: e.type, occurredAt: e.occurredAt, data: publicPayload(e) }), e.payload?.certificateId]);
    }
  });
  if (touched.length) await edge.invalidate(touched);
}
function publicPayload(e: EventEnvelope) {
  const { phone: _phone, candidateId: _cid, ...rest } = e.payload ?? {};
  return rest;
}

export async function startVerificationConsumers(pool: Pool, broker: Broker, edge: Edge) {
  await broker.subscribe('verification.certificates', [EventTypes.CertificateIssued, EventTypes.CertificateRevoked, EventTypes.CertificateReplaced],
    (e) => handleCertificateEvent(pool, edge, e));
}

/** How long a delivery keeps retrying before it is marked failed (covers a partner portal being offline for hours). */
export const WEBHOOK_RETRY_WINDOW_HOURS = 24;
export const WEBHOOK_MAX_BACKOFF_SECONDS = 600;

/** Sends due webhooks with HMAC signatures; failures retry with exponential backoff (2^n s, capped at 600 s)
 *  for 24 hours from the delivery's creation, after which it is marked failed. */
export async function dispatchWebhooks(pool: Pool, log: Logger, fetchImpl: typeof fetch = fetch): Promise<number> {
  return withTx(pool, async (c) => {
    const { rows } = await c.query(`SELECT d.*, p.webhook_url, p.webhook_secret FROM webhook_deliveries d JOIN partners p ON p.id=d.partner_id
      WHERE d.status='pending' AND d.next_run_at<=now() ORDER BY d.id LIMIT 20 FOR UPDATE OF d SKIP LOCKED`);
    for (const d of rows) {
      const body = JSON.stringify(d.payload);
      const ts = Math.floor(Date.now() / 1000);
      let code: number | null = null, error: string | null = null;
      try {
        const r = await fetchImpl(d.webhook_url, { method: 'POST', body, signal: AbortSignal.timeout(5000), headers: {
          'Content-Type': 'application/json', 'X-AlgoHire-Event': d.event_type, 'X-AlgoHire-Delivery': String(d.id),
          'X-AlgoHire-Signature': `t=${ts},v1=${sign(d.webhook_secret, ts, body)}` } });
        code = r.status;
        if (!r.ok) error = `HTTP ${r.status}`;
      } catch (e) { error = (e as Error).message; }
      const attempts = d.attempts + 1;
      if (!error) {
        await c.query(`UPDATE webhook_deliveries SET status='delivered', attempts=$2, last_status_code=$3, last_error=NULL, delivered_at=now() WHERE id=$1`, [d.id, attempts, code]);
      } else {
        await c.query(`UPDATE webhook_deliveries SET
            status=CASE WHEN created_at < now() - make_interval(hours => $6) THEN 'failed' ELSE 'pending' END,
            attempts=$2, last_status_code=$3, last_error=$4, next_run_at=now() + make_interval(secs => $5) WHERE id=$1`,
          [d.id, attempts, code, error, Math.min(WEBHOOK_MAX_BACKOFF_SECONDS, 2 ** Math.min(attempts, 30)), WEBHOOK_RETRY_WINDOW_HOURS]);
        log.warn({ deliveryId: d.id, attempts, error }, 'webhook delivery failed; will retry');
      }
    }
    return rows.length;
  });
}

export async function seedPartners(pool: Pool, selfUrl: string) {
  await pool.query(`INSERT INTO partners(id,name,api_key_hash,webhook_url,webhook_secret,rate_limit_per_minute)
    VALUES ('p-demo','Demo Employer Portal',$1,$2,$3,120) ON CONFLICT (id) DO NOTHING`, [hashKey(DEMO_PARTNER_KEY), `${selfUrl}/dev/mock-partner/webhook`, DEMO_WEBHOOK_SECRET]);
}

/** Replays the issuance event log into a fresh read model (rebuildable state). */
export async function rebuildFromEvents(pool: Pool, edge: Edge, fetchPage: (afterId: number) => Promise<{ events: EventEnvelope[]; nextAfterId: number }>) {
  let after = 0, applied = 0;
  const all: EventEnvelope[] = [];
  for (;;) {
    const page = await fetchPage(after);
    all.push(...page.events);
    if (!page.events.length || page.nextAfterId === after) break;
    after = page.nextAfterId;
  }
  const touched = await withTx(pool, async (c) => {
    await c.query(`DELETE FROM certificate_views`);
    const ids = new Set<string>();
    for (const e of all) { (await applyCertificateEvent(c, e)).forEach((i) => ids.add(i)); applied++; }
    return [...ids];
  });
  await edge.invalidate(touched);
  return { applied, certificates: touched.length };
}

export function buildVerificationApp(deps: { pool: Pool; broker: Broker; faults: Faults; log: Logger; edge: Edge; issuanceUrl?: string }) {
  const { pool, broker, faults, log, edge } = deps;
  const app = createApp(log);
  app.use(faults.router());

  app.get('/health', ah(async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ service: SERVICE, status: 'ok', redis: edge.status(), broker: broker.status(), dependsOn: ['own PostgreSQL database'] });
  }));

  async function lookup(id: string) {
    const cached = await edge.get(id);
    if (cached) return { ...cached, source: 'cache' };
    const { rows } = await pool.query(`SELECT * FROM certificate_views WHERE certificate_id=$1`, [id]);
    const v = toView(rows[0]) ?? { certificateId: id, status: 'not_found', valid: false };
    if (rows[0]) await edge.set(id, v);
    return { ...v, source: 'database' };
  }

  // ---- public verification (no login) ----
  app.get('/verify/:id', ah(async (req, res) => {
    const id = String(req.params.id).trim().toUpperCase();
    if (!/^AH-\d{4}-[0-9A-Z]{8}$/.test(id)) return res.status(400).json({ certificateId: id, status: 'invalid_format', valid: false });
    const v = await lookup(id);
    res.status(v.status === 'not_found' ? 404 : 200).json(v);
  }));

  // ---- partner API ----
  /** API-key auth (keys stored as SHA-256 hashes) + per-partner rate limiting. */
  const withPartner = (req: any, res: any, next: (err?: unknown) => void) => {
    (async () => {
      const key = req.header('x-api-key');
      if (!key) throw new HttpError(401, 'X-API-Key header required');
      const { rows } = await pool.query(`SELECT * FROM partners WHERE api_key_hash=$1 AND active`, [hashKey(key)]);
      if (!rows[0]) throw new HttpError(401, 'invalid API key');
      const rl = await edge.rateLimit(rows[0].id, rows[0].rate_limit_per_minute);
      res.setHeader('X-RateLimit-Limit', rows[0].rate_limit_per_minute);
      res.setHeader('X-RateLimit-Remaining', rl.remaining);
      res.setHeader('X-RateLimit-Backend', rl.backend);
      if (!rl.allowed) { res.setHeader('Retry-After', rl.resetSeconds); throw new HttpError(429, 'rate limit exceeded'); }
      req.partner = rows[0];
    })().then(() => next(), next);
  };

  /** Remembers which partner checked which (existing) certificates, in one multi-row upsert, so they can be notified later. */
  async function recordChecks(partnerId: string, certificateIds: string[]) {
    if (!certificateIds.length) return;
    await pool.query(`INSERT INTO partner_checks(partner_id,certificate_id) SELECT $1, unnest($2::text[])
      ON CONFLICT (partner_id,certificate_id) DO UPDATE SET last_checked_at=now()`, [partnerId, certificateIds]);
  }

  app.post('/partner/v1/verify/bulk', withPartner, ah(async (req, res) => {
    const ids = req.body?.certificateIds;
    if (!Array.isArray(ids) || ids.length === 0) throw new HttpError(400, 'certificateIds must be a non-empty array');
    if (ids.length > MAX_BULK) throw new HttpError(413, `at most ${MAX_BULK} certificate ids per request`);
    const norm = [...new Set(ids.map((i: unknown) => String(i).trim().toUpperCase()))];
    const { rows } = await pool.query(`SELECT * FROM certificate_views WHERE certificate_id = ANY($1)`, [norm]);
    const byId = new Map(rows.map((r) => [r.certificate_id, toView(r)]));
    await recordChecks((req as any).partner.id, rows.map((r) => r.certificate_id));
    const results = norm.map((id) => byId.get(id) ?? { certificateId: id, status: 'not_found', valid: false });
    res.json({ count: results.length, summary: results.reduce((a: any, r: any) => ({ ...a, [r.status]: (a[r.status] ?? 0) + 1 }), {}), results });
  }));
  app.get('/partner/v1/certificates/:id', withPartner, ah(async (req, res) => {
    const v = await lookup(String(req.params.id).toUpperCase());
    if (v.status !== 'not_found') await recordChecks((req as any).partner.id, [v.certificateId]);
    res.status(v.status === 'not_found' ? 404 : 200).json(v);
  }));
  app.put('/partner/v1/webhook', withPartner, ah(async (req, res) => {
    const url = String(req.body?.url ?? '');
    if (!/^https?:\/\//.test(url)) throw new HttpError(400, 'url must be http(s)');
    await pool.query(`UPDATE partners SET webhook_url=$2 WHERE id=$1`, [(req as any).partner.id, url]);
    res.json({ webhookUrl: url });
  }));

  // ---- admin ----
  app.post('/admin/partners', requireRole('admin'), ah(async (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    if (name.length < 2) throw new HttpError(400, 'name required');
    const apiKey = `ah_live_${randomBytes(18).toString('hex')}`;
    const secret = `whsec_${randomBytes(18).toString('hex')}`;
    const id = `p-${randomBytes(4).toString('hex')}`;
    await pool.query(`INSERT INTO partners(id,name,api_key_hash,webhook_url,webhook_secret,rate_limit_per_minute) VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, name, hashKey(apiKey), req.body?.webhookUrl ?? null, secret, Number(req.body?.rateLimitPerMinute ?? 60)]);
    res.status(201).json({ id, name, apiKey, webhookSecret: secret, note: 'store the API key now; only its hash is kept' });
  }));
  app.get('/admin/partners', requireRole('admin'), ah(async (_req, res) => {
    res.json((await pool.query(`SELECT id,name,webhook_url,rate_limit_per_minute,active,created_at FROM partners ORDER BY created_at`)).rows);
  }));
  app.post('/admin/rebuild', requireRole('admin'), ah(async (_req, res) => {
    if (!deps.issuanceUrl) throw new HttpError(500, 'ISSUANCE_URL not configured');
    const out = await rebuildFromEvents(pool, edge, async (after) => {
      const r = await fetch(`${deps.issuanceUrl}/events?afterId=${after}&limit=1000`);
      if (!r.ok) throw new HttpError(502, `issuance event log unavailable (HTTP ${r.status})`);
      return r.json() as any;
    });
    res.json(out);
  }));

  // ---- mock partner receiver + observatory ----
  app.post('/dev/mock-partner/webhook', ah(async (req, res) => {
    if (faults.isActive('partner_webhook_down')) return res.status(503).json({ error: 'partner endpoint down (simulated)' });
    const raw = JSON.stringify(req.body);
    const ok = verifySignature(DEMO_WEBHOOK_SECRET, req.header('x-algohire-signature'), raw);
    await pool.query(`INSERT INTO mock_partner_inbox(delivery_id,event_type,signature_valid,body) VALUES ($1,$2,$3,$4)`,
      [req.header('x-algohire-delivery') ?? null, req.header('x-algohire-event') ?? null, ok, raw]);
    res.status(ok ? 200 : 401).json({ received: true, signatureValid: ok });
  }));
  app.get('/dev/observatory', ah(async (_req, res) => {
    const q = (sql: string) => pool.query(sql).then((r) => r.rows);
    const [views, webhooks, whStatus, inbox, processed, failures] = await Promise.all([
      q(`SELECT status, count(*)::int AS n FROM certificate_views GROUP BY status`),
      q(`SELECT id, partner_id, event_type, status, attempts, last_status_code, last_error, next_run_at, delivered_at FROM webhook_deliveries ORDER BY id DESC LIMIT 30`),
      q(`SELECT status, count(*)::int AS n FROM webhook_deliveries GROUP BY status`),
      q(`SELECT id, delivery_id, event_type, signature_valid, received_at FROM mock_partner_inbox ORDER BY id DESC LIMIT 15`),
      q(`SELECT count(*)::int AS n FROM processed_events`),
      q(`SELECT * FROM consumer_failures ORDER BY id DESC LIMIT 20`),
    ]);
    res.json({ service: SERVICE, redis: edge.status(), broker: broker.status(), faults: faults.snapshot(), edgeStats: edge.stats, certificateViews: views,
      webhooks, webhookStatus: whStatus, mockPartnerInbox: inbox, processedEvents: processed[0].n, consumerFailures: failures });
  }));

  app.use(errorHandler(log));
  return app;
}
