import type pg from 'pg';
import { withTx } from './db.js';
import type { EventEnvelope } from './events.js';

/**
 * Idempotent consumer: the processed_events insert and the handler's writes commit atomically,
 * so a redelivered event is skipped and a crash mid-handler leaves no partial state.
 * Returns false when the event was already processed.
 */
export async function handleOnce(pool: pg.Pool, consumer: string, e: EventEnvelope, fn: (c: pg.PoolClient) => Promise<void>): Promise<boolean> {
  try {
    return await withTx(pool, async (c) => {
      const r = await c.query(
        `INSERT INTO processed_events(consumer,event_id,event_type) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [consumer, e.eventId, e.type]);
      if (r.rowCount === 0) {
        await c.query(`INSERT INTO dedupe_log(kind,key) VALUES ('duplicate_event',$1)`, [`${consumer}:${e.type}:${e.eventId}`]);
        return false;
      }
      await fn(c);
      return true;
    });
  } catch (err) {
    await pool.query(`INSERT INTO consumer_failures(consumer,event_id,event_type,error) VALUES ($1,$2,$3,$4)`,
      [consumer, e.eventId, e.type, (err as Error).message]).catch(() => undefined);
    throw err;
  }
}
