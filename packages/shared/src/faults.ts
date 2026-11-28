import { Router } from 'express';
import type pg from 'pg';

/**
 * Fault injection registry used by the Failure Observatory.
 * A fault is active for `remaining` trips and/or until `until` (epoch ms).
 * When constructed with a pool, state lives in the service's `fault_flags` table so that
 * separate processes of one service (API + workers) share it.
 */
export interface FaultState { remaining?: number | null; until?: number | null; armedAt: string }

export class Faults {
  private faults = new Map<string, FaultState>();
  private timer: NodeJS.Timeout | null = null;
  constructor(public readonly known: string[], private pool?: pg.Pool) {}

  async arm(name: string, opts: { count?: number; seconds?: number }) {
    const st: FaultState = { remaining: opts.count ?? null, until: opts.seconds ? Date.now() + opts.seconds * 1000 : null, armedAt: new Date().toISOString() };
    this.faults.set(name, st);
    if (this.pool) {
      await this.pool.query(`INSERT INTO fault_flags(name,remaining,until) VALUES ($1,$2,$3)
        ON CONFLICT (name) DO UPDATE SET remaining=EXCLUDED.remaining, until=EXCLUDED.until, armed_at=now()`,
        [name, st.remaining, st.until ? new Date(st.until) : null]);
    }
  }
  async clear(name?: string) {
    name ? this.faults.delete(name) : this.faults.clear();
    if (this.pool) await this.pool.query(name ? `DELETE FROM fault_flags WHERE name=$1` : `DELETE FROM fault_flags`, name ? [name] : []);
  }

  private live(name: string): FaultState | undefined {
    const f = this.faults.get(name);
    if (!f) return undefined;
    if (f.until && Date.now() > f.until) { this.faults.delete(name); return undefined; }
    if (f.remaining !== null && f.remaining !== undefined && f.remaining <= 0) { this.faults.delete(name); return undefined; }
    return f;
  }
  isActive(name: string): boolean { return !!this.live(name); }

  /** Returns true when the fault should fire now; consumes one count (atomically in the DB when shared). */
  async trip(name: string): Promise<boolean> {
    if (this.pool) {
      const r = await this.pool.query(`UPDATE fault_flags SET remaining = CASE WHEN remaining IS NULL THEN NULL ELSE remaining-1 END
         WHERE name=$1 AND (until IS NULL OR until > now()) AND (remaining IS NULL OR remaining > 0) RETURNING remaining`, [name]);
      if (r.rows[0]?.remaining === 0) await this.pool.query(`DELETE FROM fault_flags WHERE name=$1 AND remaining=0`, [name]);
      await this.refresh();
      return (r.rowCount ?? 0) > 0;
    }
    const f = this.live(name);
    if (!f) return false;
    if (f.remaining !== null && f.remaining !== undefined) f.remaining -= 1;
    return true;
  }

  async refresh() {
    if (!this.pool) return;
    const { rows } = await this.pool.query(`SELECT * FROM fault_flags`);
    this.faults = new Map(rows.map((r) => [r.name, { remaining: r.remaining, until: r.until ? new Date(r.until).getTime() : null, armedAt: new Date(r.armed_at).toISOString() }]));
  }
  startSync(ms = 500) {
    if (!this.pool || this.timer) return;
    this.timer = setInterval(() => { this.refresh().catch(() => undefined); }, ms);
    this.timer.unref();
  }

  snapshot() {
    return this.known.map((name) => {
      const f = this.live(name);
      return { name, active: !!f, remaining: f?.remaining ?? null, until: f?.until ? new Date(f.until).toISOString() : null };
    });
  }

  router(): Router {
    const r = Router();
    r.get('/dev/faults', async (_req, res) => { await this.refresh().catch(() => undefined); res.json(this.snapshot()); });
    r.post('/dev/faults/:name', async (req, res) => {
      if (!this.known.includes(req.params.name)) return res.status(404).json({ error: 'unknown fault', known: this.known });
      try {
        if (req.body?.enabled === false) await this.clear(req.params.name);
        else await this.arm(req.params.name, { count: req.body?.count, seconds: req.body?.seconds });
        res.json(this.snapshot());
      } catch (e) { res.status(500).json({ error: (e as Error).message }); }
    });
    return r;
  }
}
