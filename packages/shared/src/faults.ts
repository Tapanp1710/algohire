import { Router } from 'express';

/**
 * In-process fault injection registry used by the Failure Observatory.
 * A fault is active for `remaining` trips and/or until `until` (epoch ms).
 */
export interface FaultState { remaining?: number; until?: number; armedAt: string }

export class Faults {
  private faults = new Map<string, FaultState>();
  constructor(public readonly known: string[]) {}

  arm(name: string, opts: { count?: number; seconds?: number }) {
    this.faults.set(name, {
      remaining: opts.count,
      until: opts.seconds ? Date.now() + opts.seconds * 1000 : undefined,
      armedAt: new Date().toISOString(),
    });
  }
  clear(name?: string) { name ? this.faults.delete(name) : this.faults.clear(); }

  /** Returns true when the fault should fire now; consumes one count if count-based. */
  trip(name: string): boolean {
    const f = this.faults.get(name);
    if (!f) return false;
    if (f.until !== undefined && Date.now() > f.until) { this.faults.delete(name); return false; }
    if (f.remaining !== undefined) {
      if (f.remaining <= 0) { this.faults.delete(name); return false; }
      f.remaining -= 1;
      if (f.remaining === 0 && f.until === undefined) this.faults.delete(name);
    }
    return true;
  }
  isActive(name: string): boolean {
    const f = this.faults.get(name);
    if (!f) return false;
    if (f.until !== undefined && Date.now() > f.until) { this.faults.delete(name); return false; }
    return f.remaining === undefined || f.remaining > 0;
  }
  snapshot() {
    return this.known.map((name) => ({ name, active: this.isActive(name), ...(this.faults.get(name) ?? {}) }));
  }

  router(): Router {
    const r = Router();
    r.get('/dev/faults', (_req, res) => res.json(this.snapshot()));
    r.post('/dev/faults/:name', (req, res) => {
      if (!this.known.includes(req.params.name)) return res.status(404).json({ error: 'unknown fault' });
      if (req.body?.enabled === false) this.clear(req.params.name);
      else this.arm(req.params.name, { count: req.body?.count, seconds: req.body?.seconds });
      res.json(this.snapshot());
    });
    return r;
  }
}
