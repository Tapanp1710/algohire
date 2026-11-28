import { enqueueEvent, EventTypes, makeEvent, withTx, type Faults, type Logger, type Pool } from '@algohire/shared';
import { newCertificateId, renderCertificatePdf } from './pdf.js';

export const SERVICE = 'issuance-service';
export const ISSUANCE_FAULTS = ['worker_crash_pdf', 'whatsapp_down', 'sms_down', 'broker_down'];

export class SimulatedCrash extends Error { constructor() { super('simulated worker crash'); } }
class LostLease extends Error {}
class NonRetryable extends Error {}

export interface WorkerDeps {
  pool: Pool; faults: Faults; log: Logger; workerId: string;
  leaseSeconds?: number;
  /** What a crash does. Production: kill the process. Tests: throw SimulatedCrash. */
  onCrash?: () => void;
  verifyBaseUrl?: string;
}

const backoffSeconds = (attempt: number) => Math.min(60, 2 ** attempt);

/** Claims one runnable job: pending & due, or processing with an expired lease (crashed worker). */
export async function claimJob(pool: Pool, workerId: string, leaseSeconds: number) {
  const { rows } = await pool.query(
    `UPDATE issuance_jobs SET status='processing', locked_by=$1, locked_until=now() + make_interval(secs => $2),
            attempts=attempts+1, updated_at=now()
      WHERE id = (SELECT id FROM issuance_jobs
                   WHERE (status='pending' AND next_run_at<=now()) OR (status='processing' AND locked_until<now())
                   ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [workerId, leaseSeconds]);
  return rows[0] as any | undefined;
}

async function recordAttempt(pool: Pool, jobId: string, attempt: number, worker: string, outcome: string, error?: string) {
  await pool.query(`INSERT INTO job_attempts(job_id,attempt,worker,outcome,error) VALUES ($1,$2,$3,$4,$5)`, [jobId, attempt, worker, outcome, error ?? null]);
}

/** Processes at most one job. Returns the outcome, or null when no work is available. */
export async function processNextJob(d: WorkerDeps): Promise<string | null> {
  const { pool, faults, log, workerId } = d;
  const job = await claimJob(pool, workerId, d.leaseSeconds ?? 15);
  if (!job) return null;
  const jlog = log.child({ jobId: job.id, correlationId: job.correlation_id, attempt: job.attempts });
  if (job.attempts > 1) await recordAttempt(pool, job.id, job.attempts, workerId, 'retry_claimed', job.last_error ?? 'previous attempt did not complete (lease expired or error)');
  if (job.attempts > job.max_attempts) {
    await pool.query(`UPDATE issuance_jobs SET status='failed', locked_by=NULL, updated_at=now(), last_error=COALESCE(last_error,'max attempts exceeded') WHERE id=$1`, [job.id]);
    await recordAttempt(pool, job.id, job.attempts, workerId, 'failed_permanently');
    return 'failed';
  }
  try {
    const p = job.payload;
    let content: any;
    let oldCert: any = null;
    if (job.kind === 'reissue') {
      oldCert = (await pool.query(`SELECT * FROM certificates WHERE id=$1`, [p.certificateId])).rows[0];
      if (!oldCert) throw new NonRetryable(`certificate ${p.certificateId} not found`);
      content = { candidateId: oldCert.candidate_id, batchId: oldCert.batch_id, batchCode: oldCert.batch_code, enrollmentNo: oldCert.enrollment_no,
        name: p.changes?.name ?? oldCert.candidate_name, phone: oldCert.phone, email: oldCert.email, courseId: oldCert.course_id, courseName: oldCert.course_name,
        centreName: oldCert.centre_name, marks: oldCert.marks === null ? null : Number(oldCert.marks), attendance: oldCert.attendance === null ? null : Number(oldCert.attendance) };
    } else {
      content = { ...p.candidate, batchId: p.batchId, batchCode: p.batchCode, courseId: p.courseId, courseName: p.courseName, centreName: p.centreName };
    }
    const certificateId = newCertificateId();
    const issuedAt = new Date();
    const verifyUrl = `${d.verifyBaseUrl ?? process.env.PUBLIC_VERIFY_BASE_URL ?? 'http://localhost:5173'}/verify/${certificateId}`;
    const { pdf, sha256 } = await renderCertificatePdf({
      certificateId, candidateName: content.name, enrollmentNo: content.enrollmentNo, courseName: content.courseName, centreName: content.centreName,
      marks: content.marks, issuedAt, replaces: oldCert?.id ?? null, verifyUrl,
    }, async () => {
      if (await faults.trip('worker_crash_pdf')) {
        await recordAttempt(pool, job.id, job.attempts, workerId, 'crashed', 'worker process died during PDF generation (injected)');
        jlog.error('INJECTED CRASH during PDF generation');
        (d.onCrash ?? (() => process.exit(137)))();
      }
    });

    const outcome = await withTx(pool, async (c) => {
      const cur = (await c.query(`SELECT * FROM issuance_jobs WHERE id=$1 FOR UPDATE`, [job.id])).rows[0];
      if (cur.status !== 'processing' || cur.locked_by !== workerId) throw new LostLease('lease lost to another worker');
      const existing = await c.query(`SELECT id FROM certificates WHERE job_id=$1`, [job.id]);
      if (existing.rowCount) {
        await c.query(`UPDATE issuance_jobs SET status='done', certificate_id=$2, completed_at=now(), locked_by=NULL WHERE id=$1`, [job.id, existing.rows[0].id]);
        await c.query(`INSERT INTO dedupe_log(kind,key) VALUES ('duplicate_issuance_prevented',$1)`, [`job:${job.id}`]);
        return 'already_issued';
      }
      if (oldCert) {
        const o = (await c.query(`SELECT * FROM certificates WHERE id=$1 FOR UPDATE`, [oldCert.id])).rows[0];
        if (o.status !== 'valid') throw new NonRetryable(`certificate ${o.id} is ${o.status}; cannot replace`);
        await c.query(`UPDATE certificates SET status='replaced', replaced_by=$2 WHERE id=$1`, [o.id, certificateId]);
      } else {
        const valid = await c.query(`SELECT id FROM certificates WHERE candidate_id=$1 AND status='valid'`, [content.candidateId]);
        if (valid.rowCount) {
          await c.query(`UPDATE issuance_jobs SET status='done', certificate_id=$2, completed_at=now(), locked_by=NULL, last_error='candidate already holds a valid certificate' WHERE id=$1`, [job.id, valid.rows[0].id]);
          await c.query(`INSERT INTO dedupe_log(kind,key) VALUES ('duplicate_issuance_prevented',$1)`, [`candidate:${content.candidateId}`]);
          return 'already_issued';
        }
      }
      await c.query(`INSERT INTO certificates(id,job_id,candidate_id,batch_id,batch_code,enrollment_no,candidate_name,phone,email,course_id,course_name,centre_name,marks,attendance,replaces,issued_at,pdf,pdf_sha256)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
        [certificateId, job.id, content.candidateId, content.batchId, content.batchCode, content.enrollmentNo, content.name, content.phone, content.email ?? null,
          content.courseId, content.courseName, content.centreName, content.marks ?? null, content.attendance ?? null, oldCert?.id ?? null, issuedAt, pdf, sha256]);
      await c.query(`INSERT INTO deliveries(certificate_id) VALUES ($1)`, [certificateId]);
      if (oldCert) {
        await enqueueEvent(c, makeEvent(SERVICE, EventTypes.CertificateReplaced, oldCert.id, { certificateId: oldCert.id, replacedBy: certificateId, at: issuedAt.toISOString() }, job.correlation_id));
      }
      await enqueueEvent(c, makeEvent(SERVICE, EventTypes.CertificateIssued, certificateId, {
        certificateId, candidateId: content.candidateId, batchId: content.batchId, batchCode: content.batchCode, enrollmentNo: content.enrollmentNo,
        candidateName: content.name, phone: content.phone, courseId: content.courseId, courseName: content.courseName, centreName: content.centreName,
        issuedAt: issuedAt.toISOString(), replaces: oldCert?.id ?? null, pdfSha256: sha256,
      }, job.correlation_id));
      await c.query(`UPDATE issuance_jobs SET status='done', certificate_id=$2, completed_at=now(), locked_by=NULL, updated_at=now() WHERE id=$1`, [job.id, certificateId]);
      return 'issued';
    });
    await recordAttempt(pool, job.id, job.attempts, workerId, outcome);
    jlog.info({ outcome }, 'job processed');
    return outcome;
  } catch (err) {
    if (err instanceof SimulatedCrash) throw err; // the "process" is dead: leave the lease to expire
    if (err instanceof LostLease) { await recordAttempt(pool, job.id, job.attempts, workerId, 'lost_lease'); return 'lost_lease'; }
    const msg = (err as Error).message;
    const permanent = err instanceof NonRetryable || job.attempts >= job.max_attempts;
    await pool.query(`UPDATE issuance_jobs SET status=$2, last_error=$3, locked_by=NULL, locked_until=NULL, next_run_at=now() + make_interval(secs => $4), updated_at=now() WHERE id=$1`,
      [job.id, permanent ? 'failed' : 'pending', msg, backoffSeconds(job.attempts)]);
    await recordAttempt(pool, job.id, job.attempts, workerId, permanent ? 'failed_permanently' : 'error_will_retry', msg);
    jlog.warn({ err: msg, permanent }, 'job failed');
    return permanent ? 'failed' : 'retry';
  }
}

/** Simulated providers. */
async function sendWhatsApp(faults: Faults) { if (faults.isActive('whatsapp_down')) throw new Error('WhatsApp provider 503 (simulated outage)'); }
async function sendSms(faults: Faults) { if (faults.isActive('sms_down')) throw new Error('SMS gateway timeout (simulated outage)'); }

/** Delivers certificate links: WhatsApp first, SMS fallback, retried with backoff when both fail. */
export async function processDeliveries(pool: Pool, faults: Faults, log: Logger, limit = 20): Promise<number> {
  return withTx(pool, async (c) => {
    const { rows } = await c.query(`SELECT * FROM deliveries WHERE status='pending' AND next_run_at<=now() ORDER BY next_run_at LIMIT $1 FOR UPDATE SKIP LOCKED`, [limit]);
    for (const d of rows) {
      const attempt = d.attempts + 1;
      let channel: string | null = null;
      const errors: string[] = [];
      for (const [name, send] of [['whatsapp', sendWhatsApp], ['sms', sendSms]] as const) {
        try {
          await send(faults);
          await c.query(`INSERT INTO notification_attempts(certificate_id,channel,success) VALUES ($1,$2,true)`, [d.certificate_id, name]);
          channel = name; break;
        } catch (e) {
          errors.push(`${name}: ${(e as Error).message}`);
          await c.query(`INSERT INTO notification_attempts(certificate_id,channel,success,error) VALUES ($1,$2,false,$3)`, [d.certificate_id, name, (e as Error).message]);
        }
      }
      if (channel) {
        await c.query(`UPDATE deliveries SET status='delivered', channel=$2, attempts=$3, last_error=$4, updated_at=now() WHERE certificate_id=$1`, [d.certificate_id, channel, attempt, errors.join('; ') || null]);
      } else {
        await c.query(`UPDATE deliveries SET status=$2, attempts=$3, last_error=$4, next_run_at=now() + make_interval(secs => $5), updated_at=now() WHERE certificate_id=$1`,
          [d.certificate_id, attempt >= 8 ? 'failed' : 'pending', attempt, errors.join('; '), backoffSeconds(attempt)]);
        log.warn({ certificateId: d.certificate_id, attempt }, 'delivery failed on all channels; will retry');
      }
    }
    return rows.length;
  });
}

export function startWorkerLoops(d: WorkerDeps) {
  let stopped = false;
  void (async () => {
    while (!stopped) {
      try { if ((await processNextJob(d)) === null) await new Promise((r) => setTimeout(r, 500)); }
      catch (e) { d.log.error({ err: (e as Error).message }, 'job loop error'); await new Promise((r) => setTimeout(r, 1000)); }
    }
  })();
  void (async () => {
    while (!stopped) {
      try { if ((await processDeliveries(d.pool, d.faults, d.log)) === 0) await new Promise((r) => setTimeout(r, 1000)); }
      catch (e) { d.log.error({ err: (e as Error).message }, 'delivery loop error'); await new Promise((r) => setTimeout(r, 1000)); }
    }
  })();
  return () => { stopped = true; };
}
