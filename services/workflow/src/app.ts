import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import {
  ah, cid, createApp, enqueueEvent, errorHandler, EventTypes, Faults, handleOnce, HttpError, makeEvent,
  requireRole, rowToEvent, signToken, userOf, withTx, type Broker, type Client, type Logger, type Pool,
} from '@algohire/shared';
import { validateCandidateCsv } from './csv.js';
import { evaluate, validateCriteria, type Criterion } from './eligibility.js';

export const SERVICE = 'workflow-service';
export const WORKFLOW_FAULTS = ['approval_outage', 'broker_down'];
export const DISTRICT_APPROVALS_REQUIRED = 2;
const ESCALATION_HOURS = Number(process.env.ESCALATION_HOURS ?? 48);

export function hashPassword(p: string) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(p, salt, 32).toString('hex')}`;
}
function checkPassword(p: string, stored: string) {
  const [salt, hash] = stored.split(':');
  const a = scryptSync(p, salt, 32);
  return timingSafeEqual(a, Buffer.from(hash, 'hex'));
}

/** Idempotent reference-data seed (centres, courses, rule v1, demo users). */
export async function seed(pool: Pool) {
  const { rowCount } = await pool.query('SELECT 1 FROM users LIMIT 1');
  if (rowCount) return;
  await withTx(pool, async (c) => {
    await c.query(`INSERT INTO centres(id,name,district) VALUES
      ('C1','Hyderabad Skill Centre','Hyderabad'),('C2','Secunderabad Training Hub','Hyderabad'),('C3','Warangal Tech Institute','Warangal')`);
    await c.query(`INSERT INTO courses(id,code,name) VALUES ('WEB101','WEB101','Full-Stack Web Development'),('DATA201','DATA201','Data Analytics Foundations')`);
    await c.query(`INSERT INTO rule_versions(course_id,version,criteria,notes,created_by) VALUES
      ('WEB101',1,$1,'Initial rule','system'),('DATA201',1,$2,'Initial rule','system')`, [
      JSON.stringify([{ field: 'attendance', op: '>=', value: 75 }, { field: 'marks', op: '>=', value: 60 }]),
      JSON.stringify([{ field: 'attendance', op: '>=', value: 80 }, { field: 'marks', op: '>=', value: 65 }]),
    ]);
    const users: [string, string, string, string, string | null, string | null][] = [
      ['u-centre1', 'centre1', 'Hyderabad Skill Centre Admin', 'centre', 'C1', 'Hyderabad'],
      ['u-centre2', 'centre2', 'Secunderabad Hub Admin', 'centre', 'C2', 'Hyderabad'],
      ['u-centre3', 'centre3', 'Warangal Institute Admin', 'centre', 'C3', 'Warangal'],
      ['u-officer1', 'officer1', 'District Officer Priya', 'district_officer', null, 'Hyderabad'],
      ['u-officer2', 'officer2', 'District Officer Rahul', 'district_officer', null, 'Hyderabad'],
      ['u-officer3', 'officer3', 'District Officer Meena', 'district_officer', null, 'Hyderabad'],
      ['u-officer4', 'officer4', 'District Officer Kiran', 'district_officer', null, 'Warangal'],
      ['u-officer5', 'officer5', 'District Officer Sana', 'district_officer', null, 'Warangal'],
      ['u-state1', 'state1', 'State Officer Anand', 'state_officer', null, null],
      ['u-admin1', 'admin1', 'Platform Administrator', 'admin', null, null],
    ];
    const pw = hashPassword('demo123');
    for (const [id, username, name, role, centre, district] of users) {
      await c.query(`INSERT INTO users(id,username,display_name,password_hash,role,centre_id,district) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, username, name, pw, role, centre, district]);
    }
  });
}

async function audit(c: Client, entityType: string, entityId: string, action: string, actor: string | null,
  from: string | null, to: string | null, details: unknown, correlationId?: string) {
  await c.query(`INSERT INTO audit_log(entity_type,entity_id,action,actor,from_status,to_status,details,correlation_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [entityType, entityId, action, actor, from, to, details ? JSON.stringify(details) : null, correlationId ?? null]);
}

async function currentRule(c: Client | Pool, courseId: string) {
  const { rows } = await c.query(`SELECT * FROM rule_versions WHERE course_id=$1 ORDER BY version DESC LIMIT 1`, [courseId]);
  if (!rows[0]) throw new HttpError(404, 'course has no rules');
  return rows[0] as { id: string; version: number; criteria: Criterion[] };
}

async function loadBatch(c: Client | Pool, id: string, lock = false) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError(404, 'batch not found');
  const { rows } = await c.query(
    `SELECT b.*, ce.name AS centre_name, ce.district, co.name AS course_name, co.code AS course_code
       FROM batches b JOIN centres ce ON ce.id=b.centre_id JOIN courses co ON co.id=b.course_id
      WHERE b.id=$1 ${lock ? 'FOR UPDATE OF b' : ''}`, [id]);
  if (!rows[0]) throw new HttpError(404, 'batch not found');
  return rows[0];
}

export function buildWorkflowApp(deps: { pool: Pool; broker: Broker; faults: Faults; log: Logger }) {
  const { pool, broker, faults, log } = deps;
  const app = createApp(log);

  // ---- developer / observability endpoints (never affected by simulated outage) ----
  app.use(faults.router());
  app.get('/health', ah(async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ service: SERVICE, status: faults.isActive('approval_outage') ? 'degraded' : 'ok', broker: broker.status() });
  }));
  app.get('/dev/observatory', ah(async (_req, res) => {
    const [outbox, pending, processed, failures, statuses] = await Promise.all([
      pool.query(`SELECT id,event_id,type,aggregate_id,correlation_id,created_at,published_at,attempts,last_error FROM outbox ORDER BY id DESC LIMIT 30`),
      pool.query(`SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL`),
      pool.query(`SELECT count(*)::int AS n FROM processed_events`),
      pool.query(`SELECT * FROM consumer_failures ORDER BY id DESC LIMIT 20`),
      pool.query(`SELECT status, count(*)::int AS n FROM batches GROUP BY status`),
    ]);
    res.json({ service: SERVICE, broker: broker.status(), faults: faults.snapshot(), outbox: outbox.rows, outboxPending: pending.rows[0].n,
      processedEvents: processed.rows[0].n, consumerFailures: failures.rows, batchStatus: statuses.rows });
  }));

  /** Re-publishes an already-published event to demonstrate idempotent consumers (duplicate delivery). */
  app.post('/dev/replay/:eventId', ah(async (req, res) => {
    const { rows } = await pool.query(`SELECT * FROM outbox WHERE event_id::text=$1`, [req.params.eventId]);
    if (!rows[0]) throw new HttpError(404, 'event not found');
    await broker.publish(rowToEvent(rows[0]));
    res.json({ replayed: rows[0].event_id, type: rows[0].type });
  }));

  // ---- simulated approval-service outage ----
  app.use((req, res, next) => {
    if (faults.isActive('approval_outage')) return res.status(503).json({ error: 'approval service unavailable (simulated outage)' });
    next();
  });

  // ---- auth ----
  app.post('/auth/login', ah(async (req, res) => {
    const { username, password } = req.body ?? {};
    const { rows } = await pool.query(`SELECT * FROM users WHERE username=$1`, [String(username ?? '')]);
    const u = rows[0];
    if (!u || !checkPassword(String(password ?? ''), u.password_hash)) throw new HttpError(401, 'invalid credentials');
    const claims = { sub: u.id, username: u.username, role: u.role, centreId: u.centre_id, district: u.district };
    res.json({ token: signToken(claims), user: { ...claims, displayName: u.display_name } });
  }));
  app.get('/auth/me', requireRole(), (req, res) => res.json(userOf(req)));
  app.get('/users', requireRole('admin', 'state_officer'), ah(async (req, res) => {
    const { rows } = await pool.query(`SELECT id,username,display_name,role,centre_id,district FROM users WHERE ($1::text IS NULL OR role=$1) ORDER BY username`, [req.query.role ?? null]);
    res.json(rows);
  }));

  // ---- reference data & versioned rules ----
  app.get('/centres', ah(async (_req, res) => res.json((await pool.query(`SELECT * FROM centres ORDER BY id`)).rows)));
  app.get('/courses', ah(async (_req, res) => {
    const { rows } = await pool.query(`SELECT co.*, rv.version AS rule_version, rv.criteria FROM courses co
      JOIN LATERAL (SELECT * FROM rule_versions WHERE course_id=co.id ORDER BY version DESC LIMIT 1) rv ON true ORDER BY co.id`);
    res.json(rows);
  }));
  app.get('/courses/:id/rules', ah(async (req, res) => {
    res.json((await pool.query(`SELECT * FROM rule_versions WHERE course_id=$1 ORDER BY version DESC`, [req.params.id])).rows);
  }));
  app.post('/courses/:id/rules', requireRole('admin', 'state_officer'), ah(async (req, res) => {
    const v = validateCriteria(req.body?.criteria);
    if (!v.ok) throw new HttpError(400, 'invalid criteria', v.errors);
    const row = await withTx(pool, async (c) => {
      const course = await c.query(`SELECT id FROM courses WHERE id=$1 FOR UPDATE`, [req.params.id]);
      if (!course.rowCount) throw new HttpError(404, 'course not found');
      const { rows } = await c.query(`INSERT INTO rule_versions(course_id,version,criteria,notes,created_by)
        SELECT $1, COALESCE(MAX(version),0)+1, $2, $3, $4 FROM rule_versions WHERE course_id=$1 RETURNING *`,
        [req.params.id, JSON.stringify(v.criteria), req.body?.notes ?? null, userOf(req).sub]);
      await audit(c, 'course', req.params.id, 'rule.published', userOf(req).sub, null, null, rows[0], cid(req));
      return rows[0];
    });
    res.status(201).json(row);
  }));

  // ---- batches ----
  app.post('/batches', requireRole('centre'), ah(async (req, res) => {
    const u = userOf(req);
    const courseId = String(req.body?.courseId ?? '');
    const course = await pool.query(`SELECT * FROM courses WHERE id=$1`, [courseId]);
    if (!course.rowCount) throw new HttpError(400, 'unknown courseId');
    const code = `B-${courseId}-${u.centreId}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(2).toString('hex').toUpperCase()}`;
    const batch = await withTx(pool, async (c) => {
      const { rows } = await c.query(`INSERT INTO batches(code,centre_id,course_id,created_by) VALUES ($1,$2,$3,$4) RETURNING *`, [code, u.centreId, courseId, u.sub]);
      await audit(c, 'batch', rows[0].id, 'batch.created', u.sub, null, 'draft', { courseId }, cid(req));
      return rows[0];
    });
    res.status(201).json(batch);
  }));

  app.get('/batches', requireRole(), ah(async (req, res) => {
    const u = userOf(req);
    const { rows } = await pool.query(`
      SELECT b.*, ce.name AS centre_name, ce.district, co.name AS course_name,
             (SELECT count(*)::int FROM candidates WHERE batch_id=b.id AND active) AS candidate_count,
             (SELECT count(*)::int FROM candidates ca JOIN eligibility_decisions d ON d.candidate_id=ca.id AND d.superseded_at IS NULL
               WHERE ca.batch_id=b.id AND ca.active AND d.eligible) AS eligible_count,
             (SELECT count(*)::int FROM approvals a WHERE a.batch_id=b.id AND a.round=b.round AND a.stage='district' AND a.decision='approve') AS district_approvals
        FROM batches b JOIN centres ce ON ce.id=b.centre_id JOIN courses co ON co.id=b.course_id
       WHERE ($1::text IS NULL OR b.centre_id=$1) AND ($2::text IS NULL OR ce.district=$2)
       ORDER BY b.created_at DESC`,
      [u.role === 'centre' ? u.centreId : null, u.role === 'district_officer' ? u.district : null]);
    res.json(rows);
  }));

  app.get('/batches/:id', requireRole(), ah(async (req, res) => {
    const u = userOf(req);
    const b = await loadBatch(pool, req.params.id);
    if (u.role === 'centre' && b.centre_id !== u.centreId) throw new HttpError(403, 'not your batch');
    const [cands, approvals, auditRows, rule] = await Promise.all([
      pool.query(`SELECT ca.*, d.id AS decision_id, d.eligible, d.reasons, d.is_override, d.override_reason, rv.version AS rule_version
          FROM candidates ca LEFT JOIN eligibility_decisions d ON d.candidate_id=ca.id AND d.superseded_at IS NULL
          LEFT JOIN rule_versions rv ON rv.id=d.rule_version_id
         WHERE ca.batch_id=$1 AND ca.active ORDER BY ca.enrollment_no`, [b.id]),
      pool.query(`SELECT a.*, us.display_name FROM approvals a JOIN users us ON us.id=a.officer_id WHERE batch_id=$1 ORDER BY a.id`, [b.id]),
      pool.query(`SELECT * FROM audit_log WHERE entity_type='batch' AND entity_id=$1 ORDER BY id`, [b.id]),
      b.rule_version_id ? pool.query(`SELECT * FROM rule_versions WHERE id=$1`, [b.rule_version_id]) : Promise.resolve({ rows: [] as any[] }),
    ]);
    res.json({ ...b, rule: rule.rows[0] ?? null, candidates: cands.rows, approvals: approvals.rows, audit: auditRows.rows });
  }));

  /** CSV upload: all-or-nothing. Any invalid row => 422 with row-level errors and nothing saved. */
  app.put('/batches/:id/candidates', requireRole('centre'), ah(async (req, res) => {
    const u = userOf(req);
    const csv = typeof req.body === 'string' ? req.body : String(req.body?.csv ?? '');
    const { rows, errors } = validateCandidateCsv(csv);
    if (errors.length) return res.status(422).json({ error: 'CSV validation failed; nothing was saved', errors });
    const result = await withTx(pool, async (c) => {
      const b = await loadBatch(c, req.params.id, true);
      if (b.centre_id !== u.centreId) throw new HttpError(403, 'not your batch');
      if (!['draft', 'returned'].includes(b.status)) throw new HttpError(409, `cannot upload candidates while batch is ${b.status}`);
      // cross-batch duplicate check: same enrollment in another live batch of this course
      const dup = await c.query(`SELECT ca.enrollment_no, b2.code FROM candidates ca JOIN batches b2 ON b2.id=ca.batch_id
         WHERE ca.active AND b2.course_id=$1 AND b2.id<>$2 AND b2.status<>'rejected' AND ca.enrollment_no = ANY($3)`,
        [b.course_id, b.id, rows.map((r) => r.enrollment_no)]);
      if (dup.rowCount) {
        const byEnrollment = new Map(dup.rows.map((d) => [d.enrollment_no, d.code]));
        const dupErrors = rows.map((r, i) => byEnrollment.has(r.enrollment_no) ? { row: i + 2, column: 'enrollment_no', value: r.enrollment_no, message: `already enrolled in batch ${byEnrollment.get(r.enrollment_no)}` } : null).filter(Boolean);
        throw new HttpError(422, 'CSV validation failed; nothing was saved', dupErrors);
      }
      const rule = await currentRule(c, b.course_id);
      // supersede previous upload (kept for history)
      await c.query(`UPDATE eligibility_decisions SET superseded_at=now() WHERE superseded_at IS NULL AND candidate_id IN (SELECT id FROM candidates WHERE batch_id=$1 AND active)`, [b.id]);
      await c.query(`UPDATE candidates SET active=false WHERE batch_id=$1 AND active`, [b.id]);
      let eligible = 0;
      for (const r of rows) {
        const ins = await c.query(`INSERT INTO candidates(batch_id,enrollment_no,name,phone,email,attendance,marks,practical) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
          [b.id, r.enrollment_no, r.name, r.phone, r.email, r.attendance, r.marks, r.practical]);
        const ev = evaluate(r, rule.criteria);
        if (ev.eligible) eligible++;
        await c.query(`INSERT INTO eligibility_decisions(candidate_id,rule_version_id,eligible,reasons,decided_by) VALUES ($1,$2,$3,$4,'engine')`,
          [ins.rows[0].id, rule.id, ev.eligible, JSON.stringify(ev.reasons)]);
      }
      await c.query(`UPDATE batches SET rule_version_id=$2, updated_at=now() WHERE id=$1`, [b.id, rule.id]);
      await audit(c, 'batch', b.id, 'candidates.uploaded', u.sub, b.status, b.status, { count: rows.length, eligible, ruleVersion: rule.version }, cid(req));
      return { count: rows.length, eligible, ineligible: rows.length - eligible, ruleVersion: rule.version };
    }).catch((e) => {
      if (e instanceof HttpError && e.status === 422) return { validationErrors: e.details };
      throw e;
    });
    if ('validationErrors' in result) return res.status(422).json({ error: 'CSV validation failed; nothing was saved', errors: result.validationErrors });
    res.json(result);
  }));

  app.post('/batches/:id/submit', requireRole('centre'), ah(async (req, res) => {
    const u = userOf(req);
    const out = await withTx(pool, async (c) => {
      const b = await loadBatch(c, req.params.id, true);
      if (b.centre_id !== u.centreId) throw new HttpError(403, 'not your batch');
      if (!['draft', 'returned'].includes(b.status)) throw new HttpError(409, `cannot submit a batch that is ${b.status}`);
      const n = await c.query(`SELECT count(*)::int AS n FROM candidates WHERE batch_id=$1 AND active`, [b.id]);
      if (!n.rows[0].n) throw new HttpError(409, 'upload candidates before submitting');
      const round = b.status === 'returned' ? b.round + 1 : b.round;
      const { rows } = await c.query(`UPDATE batches SET status='pending_district', round=$2, submitted_at=now(), updated_at=now() WHERE id=$1 RETURNING *`, [b.id, round]);
      await audit(c, 'batch', b.id, b.status === 'returned' ? 'batch.resubmitted' : 'batch.submitted', u.sub, b.status, 'pending_district', { round }, cid(req));
      return rows[0];
    });
    res.json(out);
  }));

  /**
   * Review. The batch row is locked (SELECT ... FOR UPDATE) and approvals have a unique
   * (batch, stage, round, officer) constraint, so concurrent approvals serialise and a
   * status transition happens exactly once.
   */
  app.post('/batches/:id/review', requireRole('district_officer', 'state_officer'), ah(async (req, res) => {
    const u = userOf(req);
    const decision = String(req.body?.decision ?? '');
    const comment = req.body?.comment ? String(req.body.comment) : null;
    if (!['approve', 'reject', 'return'].includes(decision)) throw new HttpError(400, 'decision must be approve, reject or return');
    if (decision !== 'approve' && !comment) throw new HttpError(400, 'a comment is required to reject or return');
    try {
      const out = await withTx(pool, async (c) => {
        const b = await loadBatch(c, req.params.id, true);
        const stage = u.role === 'district_officer' ? 'district' : 'state';
        let onBehalfOf: string | null = null;
        let delegationId: string | null = null;
        const expected = stage === 'district' ? 'pending_district' : 'pending_state';
        if (b.status !== expected) throw new HttpError(409, `batch is ${b.status}; ${stage} review not possible`);
        if (stage === 'district') {
          if (u.district !== b.district) throw new HttpError(403, `batch belongs to district ${b.district}`);
          if (b.assigned_officers.length && !b.assigned_officers.includes(u.sub)) {
            // allowed only through an active (started, not ended, not revoked) delegation from an assigned officer
            const del = await c.query(`SELECT id, from_officer FROM delegations
                WHERE to_officer=$1 AND from_officer = ANY($2) AND revoked_at IS NULL AND starts_at <= now() AND ends_at > now()
                ORDER BY created_at LIMIT 1`, [u.sub, b.assigned_officers]);
            if (!del.rowCount) throw new HttpError(403, 'you are not assigned to this batch and hold no active delegation');
            onBehalfOf = del.rows[0].from_officer;
            delegationId = del.rows[0].id;
          }
        }
        const prior = await c.query(`SELECT 1 FROM approvals WHERE batch_id=$1 AND stage=$2 AND round=$3 AND officer_id=$4`, [b.id, stage, b.round, u.sub]);
        if (prior.rowCount) throw new HttpError(409, 'you have already reviewed this batch in this round');
        await c.query(`INSERT INTO approvals(batch_id,stage,round,officer_id,decision,comment) VALUES ($1,$2,$3,$4,$5,$6)`, [b.id, stage, b.round, u.sub, decision, comment]);

        let next = b.status as string;
        if (decision === 'reject') next = 'rejected';
        else if (decision === 'return') next = 'returned';
        else if (stage === 'district') {
          const { rows } = await c.query(`SELECT count(DISTINCT officer_id)::int AS n FROM approvals WHERE batch_id=$1 AND stage='district' AND round=$2 AND decision='approve'`, [b.id, b.round]);
          if (rows[0].n >= DISTRICT_APPROVALS_REQUIRED) next = 'pending_state';
        } else next = 'approved';

        if (next !== b.status) {
          await c.query(`UPDATE batches SET status=$2, updated_at=now(), approved_at=CASE WHEN $2='approved' THEN now() ELSE approved_at END WHERE id=$1`, [b.id, next]);
        }
        await audit(c, 'batch', b.id, `review.${stage}.${decision}`, u.sub, b.status, next,
          { comment, round: b.round, ...(onBehalfOf ? { onBehalfOf, delegationId } : {}) }, cid(req));

        if (next === 'approved') {
          const cands = await c.query(`SELECT ca.id, ca.enrollment_no, ca.name, ca.phone, ca.email, ca.attendance, ca.marks, d.id AS decision_id, d.is_override, rv.version
              FROM candidates ca JOIN eligibility_decisions d ON d.candidate_id=ca.id AND d.superseded_at IS NULL
              JOIN rule_versions rv ON rv.id=d.rule_version_id WHERE ca.batch_id=$1 AND ca.active AND d.eligible ORDER BY ca.enrollment_no`, [b.id]);
          await enqueueEvent(c, makeEvent(SERVICE, EventTypes.BatchApproved, b.id, {
            batchId: b.id, batchCode: b.code, courseId: b.course_id, courseName: b.course_name, centreId: b.centre_id, centreName: b.centre_name,
            candidates: cands.rows.map((r) => ({ candidateId: r.id, enrollmentNo: r.enrollment_no, name: r.name, phone: r.phone, email: r.email,
              attendance: Number(r.attendance), marks: Number(r.marks), decisionId: String(r.decision_id), ruleVersion: r.version, override: r.is_override })),
          }, cid(req)));
        }
        return { batchId: b.id, from: b.status, to: next, transitioned: next !== b.status };
      });
      res.json(out);
    } catch (e: any) {
      if (e?.code === '23505') throw new HttpError(409, 'you have already reviewed this batch in this round');
      throw e;
    }
  }));

  app.post('/batches/:id/assign', requireRole('admin'), ah(async (req, res) => {
    const ids: string[] = Array.isArray(req.body?.officerIds) ? req.body.officerIds.map(String) : [];
    const out = await withTx(pool, async (c) => {
      const b = await loadBatch(c, req.params.id, true);
      const off = await c.query(`SELECT id FROM users WHERE role='district_officer' AND district=$2 AND id = ANY($1)`, [ids, b.district]);
      if (off.rowCount !== ids.length || ids.length < DISTRICT_APPROVALS_REQUIRED) throw new HttpError(400, `assign at least ${DISTRICT_APPROVALS_REQUIRED} district officers from ${b.district}`);
      await c.query(`UPDATE batches SET assigned_officers=$2, updated_at=now() WHERE id=$1`, [b.id, ids]);
      await audit(c, 'batch', b.id, 'officers.reassigned', userOf(req).sub, b.status, b.status, { from: b.assigned_officers, to: ids, reason: req.body?.reason ?? null }, cid(req));
      return { batchId: b.id, assignedOfficers: ids };
    });
    res.json(out);
  }));

  // ---- officer hand-over (delegation while on leave) ----
  app.post('/delegations', requireRole('district_officer'), ah(async (req, res) => {
    const u = userOf(req);
    const to = String(req.body?.toOfficerId ?? req.body?.to_officer ?? '');
    if (!to) throw new HttpError(400, 'toOfficerId is required');
    if (to === u.sub) throw new HttpError(400, 'you cannot delegate to yourself');
    const startsAt = req.body?.startsAt ? new Date(String(req.body.startsAt)) : new Date();
    const endsAt = new Date(String(req.body?.endsAt ?? ''));
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) throw new HttpError(400, 'startsAt/endsAt must be valid dates');
    if (endsAt.getTime() <= Date.now()) throw new HttpError(400, 'endsAt must be in the future');
    if (endsAt <= startsAt) throw new HttpError(400, 'endsAt must be after startsAt');
    const colleague = await pool.query(`SELECT id FROM users WHERE id=$1 AND role='district_officer' AND district=$2`, [to, u.district]);
    if (!colleague.rowCount) throw new HttpError(400, `delegate must be a district officer in ${u.district}`);
    const row = await withTx(pool, async (c) => {
      const { rows } = await c.query(`INSERT INTO delegations(from_officer,to_officer,starts_at,ends_at) VALUES ($1,$2,$3,$4) RETURNING *`,
        [u.sub, to, startsAt, endsAt]);
      await audit(c, 'delegation', rows[0].id, 'delegation.created', u.sub, null, 'active', { to, startsAt, endsAt }, cid(req));
      return rows[0];
    });
    res.status(201).json(row);
  }));
  app.get('/delegations', requireRole('district_officer', 'state_officer', 'admin'), ah(async (req, res) => {
    const u = userOf(req);
    const all = u.role !== 'district_officer';
    const { rows } = await pool.query(`SELECT d.*, (d.revoked_at IS NULL AND d.starts_at <= now() AND d.ends_at > now()) AS active
        FROM delegations d WHERE $1 OR d.from_officer=$2 OR d.to_officer=$2 ORDER BY d.created_at DESC`, [all, u.sub]);
    res.json(rows);
  }));
  app.post('/delegations/:id/revoke', requireRole('district_officer', 'admin'), ah(async (req, res) => {
    const u = userOf(req);
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) throw new HttpError(404, 'delegation not found');
    const out = await withTx(pool, async (c) => {
      const { rows } = await c.query(`SELECT * FROM delegations WHERE id=$1 FOR UPDATE`, [req.params.id]);
      const d = rows[0];
      if (!d) throw new HttpError(404, 'delegation not found');
      if (u.role !== 'admin' && d.from_officer !== u.sub) throw new HttpError(403, 'only the delegating officer can revoke');
      if (d.revoked_at) throw new HttpError(409, 'delegation already revoked');
      const upd = await c.query(`UPDATE delegations SET revoked_at=now() WHERE id=$1 RETURNING *`, [d.id]);
      await audit(c, 'delegation', d.id, 'delegation.revoked', u.sub, 'active', 'revoked', null, cid(req));
      return upd.rows[0];
    });
    res.json(out);
  }));

  app.get('/escalations', requireRole('admin', 'state_officer'), ah(async (_req, res) => {
    const { rows } = await pool.query(`SELECT b.id, b.code, b.status, b.assigned_officers, ce.district, ce.name AS centre_name,
        EXTRACT(EPOCH FROM (now()-b.updated_at))/3600 AS hours_waiting,
        EXISTS (SELECT 1 FROM audit_log a WHERE a.entity_type='batch' AND a.entity_id=b.id::text AND a.action='batch.escalated' AND a.from_status=b.status AND a.details->>'round'=b.round::text) AS escalated
        FROM batches b JOIN centres ce ON ce.id=b.centre_id WHERE b.status IN ('pending_district','pending_state') ORDER BY b.updated_at`);
    res.json(rows.map((r) => ({ ...r, hours_waiting: Number(r.hours_waiting), overdue: Number(r.hours_waiting) >= ESCALATION_HOURS, threshold_hours: ESCALATION_HOURS })));
  }));

  /** Explicit override: recorded as a new decision with reason; previous decision is superseded, not altered. */
  app.post('/candidates/:id/override', requireRole('state_officer', 'admin'), ah(async (req, res) => {
    const reason = String(req.body?.reason ?? '').trim();
    if (typeof req.body?.eligible !== 'boolean') throw new HttpError(400, 'eligible (boolean) is required');
    if (reason.length < 5) throw new HttpError(400, 'a reason of at least 5 characters is required');
    const out = await withTx(pool, async (c) => {
      const cand = await c.query(`SELECT ca.*, b.status AS batch_status FROM candidates ca JOIN batches b ON b.id=ca.batch_id WHERE ca.id=$1 AND ca.active FOR UPDATE OF b`, [req.params.id]);
      if (!cand.rowCount) throw new HttpError(404, 'candidate not found');
      if (['approved', 'rejected'].includes(cand.rows[0].batch_status)) throw new HttpError(409, `batch is ${cand.rows[0].batch_status}; decisions are frozen`);
      const prev = await c.query(`UPDATE eligibility_decisions SET superseded_at=now() WHERE candidate_id=$1 AND superseded_at IS NULL RETURNING *`, [req.params.id]);
      const p = prev.rows[0];
      const { rows } = await c.query(`INSERT INTO eligibility_decisions(candidate_id,rule_version_id,eligible,reasons,is_override,override_reason,decided_by)
        VALUES ($1,$2,$3,$4,true,$5,$6) RETURNING *`, [req.params.id, p.rule_version_id, req.body.eligible, JSON.stringify(p.reasons), reason, userOf(req).sub]);
      await audit(c, 'candidate', req.params.id, 'eligibility.overridden', userOf(req).sub, String(p.eligible), String(req.body.eligible), { reason, previousDecisionId: p.id }, cid(req));
      await audit(c, 'batch', cand.rows[0].batch_id, 'eligibility.overridden', userOf(req).sub, null, null, { candidateId: req.params.id, eligible: req.body.eligible, reason }, cid(req));
      return rows[0];
    });
    res.json(out);
  }));

  // ---- Policy Impact Simulator (read-only) ----
  app.post('/simulator/run', requireRole('admin', 'state_officer'), ah(async (req, res) => {
    const courseId = String(req.body?.courseId ?? '');
    const v = validateCriteria(req.body?.criteria);
    if (!v.ok) throw new HttpError(400, 'invalid criteria', v.errors);
    const result = await withTx(pool, (c) => simulate(c, courseId, v.criteria), { readOnly: true });
    res.json(result);
  }));

  // ---- corrections ----
  app.post('/corrections', ah(async (req, res) => {
    const u = userOf(req);
    const certificateId = String(req.body?.certificateId ?? '').trim().toUpperCase();
    const reason = String(req.body?.reason ?? '').trim();
    const newName = String(req.body?.changes?.name ?? '').trim();
    if (newName.length < 2 || newName.length > 100) throw new HttpError(400, 'changes.name must be 2-100 characters');
    if (reason.length < 5) throw new HttpError(400, 'reason must be at least 5 characters');
    const cert = await pool.query(`SELECT * FROM candidate_certificates WHERE certificate_id=$1`, [certificateId]);
    if (!cert.rowCount) throw new HttpError(404, 'certificate not found');
    const cc = cert.rows[0];
    if (cc.status !== 'valid') throw new HttpError(409, `certificate is ${cc.status}; only valid certificates can be corrected`);
    if (!u && String(req.body?.phone ?? '').replace(/\D/g, '').slice(-10) !== cc.phone) throw new HttpError(403, 'phone number does not match certificate holder');
    try {
      const row = await withTx(pool, async (c) => {
        const { rows } = await c.query(`INSERT INTO corrections(certificate_id,candidate_id,changes,reason,requested_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
          [certificateId, cc.candidate_id, JSON.stringify({ name: newName, previousName: cc.candidate_name }), reason, u?.sub ?? 'candidate']);
        await audit(c, 'correction', rows[0].id, 'correction.requested', u?.sub ?? 'candidate', null, 'pending', { certificateId }, cid(req));
        return rows[0];
      });
      res.status(201).json(row);
    } catch (e: any) {
      if (e?.code === '23505') throw new HttpError(409, 'a correction for this certificate is already pending');
      throw e;
    }
  }));
  app.get('/corrections', requireRole('admin', 'state_officer'), ah(async (_req, res) => {
    res.json((await pool.query(`SELECT * FROM corrections ORDER BY created_at DESC LIMIT 200`)).rows);
  }));
  app.post('/corrections/:id/decision', requireRole('admin', 'state_officer'), ah(async (req, res) => {
    const decision = String(req.body?.decision ?? '');
    if (!['approve', 'reject'].includes(decision)) throw new HttpError(400, 'decision must be approve or reject');
    const out = await withTx(pool, async (c) => {
      const { rows } = await c.query(`SELECT * FROM corrections WHERE id=$1 FOR UPDATE`, [req.params.id]);
      const corr = rows[0];
      if (!corr) throw new HttpError(404, 'correction not found');
      if (corr.status !== 'pending') throw new HttpError(409, `correction already ${corr.status}`);
      const status = decision === 'approve' ? 'approved' : 'rejected';
      const upd = await c.query(`UPDATE corrections SET status=$2, reviewed_by=$3, review_comment=$4, reviewed_at=now() WHERE id=$1 RETURNING *`,
        [corr.id, status, userOf(req).sub, req.body?.comment ?? null]);
      if (status === 'approved') {
        await enqueueEvent(c, makeEvent(SERVICE, EventTypes.CorrectionApproved, corr.certificate_id, {
          correctionId: corr.id, certificateId: corr.certificate_id, candidateId: corr.candidate_id, changes: { name: corr.changes.name }, reason: corr.reason,
        }, cid(req)));
      }
      await audit(c, 'correction', corr.id, `correction.${status}`, userOf(req).sub, 'pending', status, { comment: req.body?.comment ?? null }, cid(req));
      return upd.rows[0];
    });
    res.json(out);
  }));

  app.get('/audit', requireRole('admin', 'state_officer'), ah(async (req, res) => {
    const { rows } = await pool.query(`SELECT * FROM audit_log WHERE ($1::text IS NULL OR entity_id=$1) ORDER BY id DESC LIMIT 300`, [req.query.entityId ?? null]);
    res.json(rows);
  }));

  app.use(errorHandler(log));
  return app;
}

/**
 * Automatic escalation of overdue reviews. A pending_district batch whose assigned officers
 * are all on leave (active outgoing delegation) is reassigned to their delegates; anything
 * else overdue gets one `batch.escalated` audit row per batch, status and round.
 */
export async function runEscalations(pool: Pool, hours = Number(process.env.ESCALATION_HOURS ?? 48)) {
  const overdue = await pool.query(`SELECT id FROM batches WHERE status IN ('pending_district','pending_state')
      AND updated_at < now() - make_interval(secs => $1::double precision * 3600) ORDER BY updated_at`, [hours]);
  const result = { escalated: [] as string[], reassigned: [] as string[] };
  for (const { id } of overdue.rows) {
    await withTx(pool, async (c) => {
      const b = await loadBatch(c, id, true);
      if (!['pending_district', 'pending_state'].includes(b.status)) return;
      if (b.status === 'pending_district' && b.assigned_officers.length) {
        const dels = await c.query(`SELECT DISTINCT ON (from_officer) from_officer, to_officer FROM delegations
            WHERE from_officer = ANY($1) AND revoked_at IS NULL AND starts_at <= now() AND ends_at > now()
            ORDER BY from_officer, created_at DESC`, [b.assigned_officers]);
        const delegates = [...new Set(dels.rows.map((d) => d.to_officer as string))];
        if (dels.rowCount === b.assigned_officers.length && delegates.length >= DISTRICT_APPROVALS_REQUIRED) {
          await c.query(`UPDATE batches SET assigned_officers=$2, updated_at=now() WHERE id=$1`, [b.id, delegates]);
          await audit(c, 'batch', b.id, 'officers.reassigned', 'system', b.status, b.status,
            { from: b.assigned_officers, to: delegates, reason: 'auto: officer on leave' });
          result.reassigned.push(b.id);
          return;
        }
      }
      const seen = await c.query(`SELECT 1 FROM audit_log WHERE entity_type='batch' AND entity_id=$1 AND action='batch.escalated'
          AND from_status=$2 AND details->>'round'=$3`, [b.id, b.status, String(b.round)]);
      if (seen.rowCount) return;
      await audit(c, 'batch', b.id, 'batch.escalated', 'system', b.status, b.status,
        { round: b.round, thresholdHours: hours, assignedOfficers: b.assigned_officers });
      result.escalated.push(b.id);
    });
  }
  return result;
}

export function startEscalationLoop(pool: Pool, log?: Logger, intervalMs = 60_000) {
  const tick = () => runEscalations(pool).catch((e) => log?.error({ err: e }, 'escalation run failed'));
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return timer;
}

/** Read-only what-if analysis of a proposed rule against every live candidate of a course. */
export async function simulate(c: Client, courseId: string, proposed: Criterion[]) {
  const course = await c.query(`SELECT * FROM courses WHERE id=$1`, [courseId]);
  if (!course.rowCount) throw new HttpError(404, 'course not found');
  const current = await currentRule(c, courseId);
  const versions = (await c.query(`SELECT * FROM rule_versions WHERE course_id=$1 ORDER BY version`, [courseId])).rows;
  const { rows } = await c.query(`
    SELECT ca.id, ca.enrollment_no, ca.name, ca.attendance, ca.marks, ca.practical,
           b.id AS batch_id, b.code AS batch_code, b.status AS batch_status, b.centre_id, ce.name AS centre_name,
           d.eligible AS recorded_eligible, d.is_override, rv.version AS decided_under
      FROM candidates ca JOIN batches b ON b.id=ca.batch_id JOIN centres ce ON ce.id=b.centre_id
      LEFT JOIN eligibility_decisions d ON d.candidate_id=ca.id AND d.superseded_at IS NULL
      LEFT JOIN rule_versions rv ON rv.id=d.rule_version_id
     WHERE b.course_id=$1 AND ca.active AND b.status <> 'rejected'`, [courseId]);

  const centres = new Map<string, { centreId: string; centreName: string; total: number; current: number; proposed: number }>();
  const affected: any[] = [];
  let currentEligible = 0, proposedEligible = 0, becomeIneligible = 0, becomeEligible = 0, frozenAffected = 0;
  for (const r of rows) {
    const scores = { attendance: Number(r.attendance), marks: Number(r.marks), practical: r.practical === null ? null : Number(r.practical) };
    const cur = r.recorded_eligible ?? evaluate(scores, current.criteria).eligible;
    const ev = evaluate(scores, proposed);
    const prop = r.is_override ? cur : ev.eligible; // explicit overrides are preserved
    const frozen = r.batch_status === 'approved';
    if (cur) currentEligible++;
    if (prop) proposedEligible++;
    const ce = centres.get(r.centre_id) ?? { centreId: r.centre_id, centreName: r.centre_name, total: 0, current: 0, proposed: 0 };
    ce.total++; if (cur) ce.current++; if (prop) ce.proposed++;
    centres.set(r.centre_id, ce);
    if (cur !== prop) {
      if (cur) becomeIneligible++; else becomeEligible++;
      if (frozen) frozenAffected++;
      affected.push({ candidateId: r.id, enrollmentNo: r.enrollment_no, name: r.name, centre: r.centre_name, batchCode: r.batch_code, batchStatus: r.batch_status,
        attendance: scores.attendance, marks: scores.marks, current: cur, proposed: prop, change: cur ? 'becomes_ineligible' : 'becomes_eligible',
        frozen, failedCriteria: ev.reasons.filter((x) => !x.passed).map((x) => `${x.field} ${x.actual ?? 'n/a'} (needs ${x.op} ${x.required})`) });
    }
  }
  const rate = (n: number, d: number) => (d ? Math.round((n / d) * 10000) / 100 : 0);
  const cohort = rows.map((r) => ({ attendance: Number(r.attendance), marks: Number(r.marks), practical: r.practical === null ? null : Number(r.practical) }));
  const recorded = (await c.query(`SELECT rule_version_id, count(*)::int AS n, count(*) FILTER (WHERE eligible)::int AS passed
      FROM eligibility_decisions d JOIN rule_versions rv ON rv.id=d.rule_version_id WHERE rv.course_id=$1 AND NOT d.is_override GROUP BY rule_version_id`, [courseId])).rows;
  const history = [
    ...versions.map((v) => {
      const rec = recorded.find((x) => String(x.rule_version_id) === String(v.id));
      const passed = cohort.filter((s) => evaluate(s, v.criteria).eligible).length;
      return { label: `v${v.version}${String(v.id) === String(current.id) ? ' (current)' : ''}`, version: v.version, criteria: v.criteria, publishedAt: v.published_at,
        cohortPassRate: rate(passed, cohort.length), recordedDecisions: rec?.n ?? 0, recordedPassRate: rec ? rate(rec.passed, rec.n) : null };
    }),
    { label: 'proposed', version: null, criteria: proposed, publishedAt: null, cohortPassRate: rate(cohort.filter((s) => evaluate(s, proposed).eligible).length, cohort.length), recordedDecisions: 0, recordedPassRate: null },
  ];
  return {
    readOnly: true,
    course: course.rows[0], currentRule: { version: current.version, criteria: current.criteria }, proposedRule: proposed,
    summary: { totalCandidates: rows.length, currentEligible, proposedEligible, becomeIneligible, becomeEligible,
      currentPassRate: rate(currentEligible, rows.length), proposedPassRate: rate(proposedEligible, rows.length), frozenAffected },
    centres: [...centres.values()].map((x) => ({ ...x, currentPassRate: rate(x.current, x.total), proposedPassRate: rate(x.proposed, x.total),
      delta: Math.round((rate(x.proposed, x.total) - rate(x.current, x.total)) * 100) / 100 })),
    affected: affected.slice(0, 500), affectedTotal: affected.length,
    history,
    note: 'Simulation ran in a READ ONLY transaction. Approved batches (frozen) and issued certificates are never changed; a published rule applies only to future evaluations.',
  };
}

/** workflow-service keeps a projection of certificates for correction requests. */
export async function startWorkflowConsumers(pool: Pool, broker: Broker) {
  await broker.subscribe('workflow.certificates', [EventTypes.CertificateIssued, EventTypes.CertificateRevoked, EventTypes.CertificateReplaced], async (e) => {
    await handleOnce(pool, 'workflow.certificates', e, async (c) => {
      const p = e.payload;
      if (e.type === EventTypes.CertificateIssued) {
        await c.query(`INSERT INTO candidate_certificates(certificate_id,candidate_id,batch_id,candidate_name,phone,status) VALUES ($1,$2,$3,$4,$5,'valid')
          ON CONFLICT (certificate_id) DO NOTHING`, [p.certificateId, p.candidateId, p.batchId, p.candidateName, p.phone ?? null]);
      } else {
        await c.query(`UPDATE candidate_certificates SET status=$2, updated_at=now() WHERE certificate_id=$1`,
          [p.certificateId, e.type === EventTypes.CertificateRevoked ? 'revoked' : 'replaced']);
      }
    });
  });
}
