import type pg from 'pg';
import type { Broker } from './broker.js';
import type { EventEnvelope } from './events.js';
import type { Faults } from './faults.js';
import type { Logger } from './logger.js';

/** Writes an event to the outbox inside the caller's transaction (transactional outbox pattern). */
export async function enqueueEvent(client: pg.PoolClient, e: EventEnvelope) {
  await client.query(
    `INSERT INTO outbox(event_id,type,aggregate_id,payload,correlation_id,source) VALUES ($1,$2,$3,$4,$5,$6)`,
    [e.eventId, e.type, e.aggregateId, JSON.stringify(e.payload), e.correlationId ?? null, e.source],
  );
}

export function rowToEvent(r: any): EventEnvelope {
  return {
    eventId: r.event_id, type: r.type, aggregateId: r.aggregate_id, payload: r.payload,
    correlationId: r.correlation_id ?? undefined, source: r.source, occurredAt: new Date(r.created_at).toISOString(),
  };
}

/** Publishes pending outbox rows. At-least-once: consumers deduplicate by eventId. */
export async function relayOutboxOnce(pool: pg.Pool, broker: Broker, faults?: Faults, log?: Logger): Promise<number> {
  let client: pg.PoolClient;
  try { client = await pool.connect(); } catch (err) {
    log?.error({ err: (err as Error).message }, 'outbox relay cannot reach database');
    return 0;
  }
  let published = 0;
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED`);
    for (const row of rows) {
      try {
        if (faults?.isActive('broker_down')) throw new Error('Simulated RabbitMQ interruption');
        await broker.publish(rowToEvent(row));
        await client.query(`UPDATE outbox SET published_at=now(), attempts=attempts+1, last_error=NULL WHERE id=$1`, [row.id]);
        published++;
      } catch (err) {
        await client.query(`UPDATE outbox SET attempts=attempts+1, last_error=$2 WHERE id=$1`, [row.id, (err as Error).message]);
        log?.warn({ err: (err as Error).message, eventId: row.event_id }, 'outbox publish failed; will retry');
        break; // preserve ordering: stop at first failure, retry next tick
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    log?.error({ err: (err as Error).message }, 'outbox relay error');
  } finally {
    client.release();
  }
  return published;
}

export function startOutboxRelay(pool: pg.Pool, broker: Broker, faults: Faults, log: Logger, intervalMs = 500) {
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      const n = await relayOutboxOnce(pool, broker, faults, log);
      if (n === 0) await new Promise((r) => setTimeout(r, intervalMs));
    }
  };
  void loop();
  return () => { stopped = true; };
}
