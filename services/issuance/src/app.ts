import {
  ah, cid, createApp, enqueueEvent, errorHandler, EventTypes, handleOnce, HttpError, makeEvent, requireRole, rowToEvent,
  userOf, withTx, type Broker, type Faults, type Logger, type Pool,
} from '@algohire/shared';
import { SERVICE } from './worker.js';

const PUBLIC_COLUMNS = `id, job_id, candidate_id, batch_id, batch_code, enrollment_no, candidate_name, course_id, course_name, centre_name,
  marks, status, replaces, replaced_by, revoked_reason, revoked_at, issued_at, pdf_sha256`;
const cols = (alias: string) => PUBLIC_COLUMNS.split(',').map((c) => `${alias}.${c.trim()}`).join(', ');

export function buildIssuanceApp(deps: { pool: Pool; broker: Broker; faults: Faults; log: Logger }) {
  const { pool, broker, faults, log } = deps;
  const app = createApp(log);
  app.use(faults.router());

  app.get('/health', ah(async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ service: SERVICE, status: 'ok', broker: broker.status() });
  }));

  app.get('/dev/observatory', ah(async (_req, res) => {
    const q = (sql: string) => pool.query(sql).then((r) => r.rows);
    const [jobs, attempts, jobStatus, certStatus, dupes, dedupe, deliveries, notif, outbox, pending, failures] = await Promise.all([
      q(`SELECT id, kind, idempotency_key, status, attempts, locked_by, locked_until, last_error, certificate_id, created_at, completed_at FROM issuance_jobs ORDER BY id DESC LIMIT 40`),
      q(`SELECT * FROM job_attempts ORDER BY id DESC LIMIT 60`),
      q(`SELECT status, count(*)::int AS n FROM issuance_jobs GROUP BY status`),
      q(`SELECT status, count(*)::int AS n FROM certificates GROUP BY status`),
      q(`SELECT candidate_id, count(*)::int AS n FROM certificates WHERE status='valid' GROUP BY candidate_id HAVING count(*)>1`),
      q(`SELECT kind, count(*)::int AS n FROM dedupe_log GROUP BY kind`),
      q(`SELECT status, channel, count(*)::int AS n FROM deliveries GROUP BY status, channel`),
      q(`SELECT * FROM notification_attempts ORDER BY id DESC LIMIT 30`),
      q(`SELECT id,event_id,type,aggregate_id,correlation_id,created_at,published_at,attempts,last_error FROM outbox ORDER BY id DESC LIMIT 30`),
      q(`SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL`),
      q(`SELECT * FROM consumer_failures ORDER BY id DESC LIMIT 20`),
    ]);
    res.json({ service: SERVICE, broker: broker.status(), faults: faults.snapshot(), jobs, jobAttempts: attempts, jobStatus, certificateStatus: certStatus,
      candidatesWithMultipleValidCertificates: dupes, dedupe, deliveries, notificationAttempts: notif, outbox, outboxPending: pending[0].n, consumerFailures: failures });
  }));

  /** Public: the PDF is retrievable by anyone holding the certificate id (it is printed on the certificate). */
  app.get('/certificates/:id/pdf', ah(async (req, res) => {
    const { rows } = await pool.query(`SELECT pdf, status FROM certificates WHERE id=$1`, [req.params.id.toUpperCase()]);
    if (!rows[0]) throw new HttpError(404, 'certificate not found');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${req.params.id.toUpperCase()}.pdf"`);
    res.setHeader('X-Certificate-Status', rows[0].status);
    res.send(rows[0].pdf);
  }));

  app.get('/certificates', requireRole(), ah(async (req, res) => {
    const { rows } = await pool.query(`SELECT ${cols('c')}, d.status AS delivery_status, d.channel AS delivery_channel
        FROM certificates c LEFT JOIN deliveries d ON d.certificate_id=c.id
       WHERE ($1::uuid IS NULL OR c.batch_id=$1) ORDER BY c.issued_at DESC LIMIT 500`, [req.query.batchId ?? null]);
    res.json(rows);
  }));

  app.get('/certificates/:id', requireRole(), ah(async (req, res) => {
    const { rows } = await pool.query(`SELECT ${PUBLIC_COLUMNS} FROM certificates WHERE id=$1`, [req.params.id.toUpperCase()]);
    if (!rows[0]) throw new HttpError(404, 'certificate not found');
    res.json(rows[0]);
  }));

  app.post('/certificates/:id/revoke', requireRole('admin'), ah(async (req, res) => {
    const reason = String(req.body?.reason ?? '').trim();
    if (reason.length < 5) throw new HttpError(400, 'reason must be at least 5 characters');
    const out = await withTx(pool, async (c) => {
      const { rows } = await c.query(`SELECT id, status FROM certificates WHERE id=$1 FOR UPDATE`, [req.params.id.toUpperCase()]);
      if (!rows[0]) throw new HttpError(404, 'certificate not found');
      if (rows[0].status !== 'valid') throw new HttpError(409, `certificate is already ${rows[0].status}`);
      const at = new Date().toISOString();
      await c.query(`UPDATE certificates SET status='revoked', revoked_reason=$2, revoked_at=$3 WHERE id=$1`, [rows[0].id, reason, at]);
      await enqueueEvent(c, makeEvent(SERVICE, EventTypes.CertificateRevoked, rows[0].id, { certificateId: rows[0].id, reason, at, by: userOf(req).sub }, cid(req)));
      return { certificateId: rows[0].id, status: 'revoked', reason, at };
    });
    res.json(out);
  }));

  /** Certificate event log (from the outbox, which is append-only) used to rebuild read models. */
  app.get('/events', ah(async (req, res) => {
    const after = Number(req.query.afterId ?? 0);
    const limit = Math.min(1000, Number(req.query.limit ?? 500));
    const { rows } = await pool.query(`SELECT * FROM outbox WHERE id > $1 AND type LIKE 'certificate.%' ORDER BY id LIMIT $2`, [after, limit]);
    res.json({ events: rows.map((r) => ({ id: Number(r.id), ...rowToEvent(r) })), nextAfterId: rows.length ? Number(rows[rows.length - 1].id) : after });
  }));

  app.use(errorHandler(log));
  return app;
}

/** Consumers: turn approvals and corrections into durable, idempotent issuance jobs. */
export async function startIssuanceConsumers(pool: Pool, broker: Broker) {
  await broker.subscribe('issuance.requests', [EventTypes.BatchApproved, EventTypes.CorrectionApproved], (e) => handleIssuanceEvent(pool, e));
}

export async function handleIssuanceEvent(pool: Pool, e: any) {
  await handleOnce(pool, 'issuance.requests', e, async (c) => {
    const p = e.payload;
    if (e.type === EventTypes.BatchApproved) {
      for (const cand of p.candidates) {
        const key = `batch:${p.batchId}:candidate:${cand.candidateId}`;
        const r = await c.query(`INSERT INTO issuance_jobs(idempotency_key,kind,batch_id,candidate_id,payload,correlation_id) VALUES ($1,'issue',$2,$3,$4,$5)
          ON CONFLICT (idempotency_key) DO NOTHING`, [key, p.batchId, cand.candidateId,
          JSON.stringify({ batchId: p.batchId, batchCode: p.batchCode, courseId: p.courseId, courseName: p.courseName, centreName: p.centreName, candidate: cand }), e.correlationId ?? null]);
        if (r.rowCount === 0) await c.query(`INSERT INTO dedupe_log(kind,key) VALUES ('duplicate_job_prevented',$1)`, [key]);
      }
    } else if (e.type === EventTypes.CorrectionApproved) {
      const key = `correction:${p.correctionId}`;
      const r = await c.query(`INSERT INTO issuance_jobs(idempotency_key,kind,candidate_id,payload,correlation_id)
          SELECT $1,'reissue',candidate_id,$2,$3 FROM certificates WHERE id=$4 ON CONFLICT (idempotency_key) DO NOTHING`,
        [key, JSON.stringify({ certificateId: p.certificateId, changes: p.changes, correctionId: p.correctionId }), e.correlationId ?? null, p.certificateId]);
      if (r.rowCount === 0) await c.query(`INSERT INTO dedupe_log(kind,key) VALUES ('duplicate_job_prevented',$1)`, [key]);
    }
  });
}
