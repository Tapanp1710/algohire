import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enqueueEvent, Faults, handleOnce, makeEvent, MemoryBroker, relayOutboxOnce, withTx, type Pool } from '@algohire/shared';
import { freshDb, testLog } from '../helpers/env.js';

let pool: Pool;
beforeAll(async () => { pool = await freshDb('algohire_test_outbox', 'workflow'); });
afterAll(async () => { await pool.end(); });

describe('transactional outbox', () => {
  it('an event is only written if the business transaction commits', async () => {
    await expect(withTx(pool, async (c) => {
      await enqueueEvent(c, makeEvent('test', 'x.happened', 'agg-1', {}));
      throw new Error('business rule failed');
    })).rejects.toThrow();
    expect((await pool.query(`SELECT count(*)::int AS n FROM outbox`)).rows[0].n).toBe(0);
  });

  it('keeps events through a broker outage and publishes them in order on recovery', async () => {
    const broker = new MemoryBroker();
    for (let i = 0; i < 5; i++) await withTx(pool, (c) => enqueueEvent(c, makeEvent('test', 'x.happened', `agg-${i}`, { i })));
    broker.down = true;
    expect(await relayOutboxOnce(pool, broker, undefined, testLog)).toBe(0);
    const pending = (await pool.query(`SELECT attempts, last_error FROM outbox WHERE published_at IS NULL ORDER BY id`)).rows;
    expect(pending).toHaveLength(5);
    expect(pending[0]).toMatchObject({ attempts: 1, last_error: 'broker unavailable' });
    broker.down = false;
    expect(await relayOutboxOnce(pool, broker, undefined, testLog)).toBe(5);
    expect(broker.published.map((e) => e.payload.i)).toEqual([0, 1, 2, 3, 4]);
    expect((await pool.query(`SELECT count(*)::int AS n FROM outbox WHERE published_at IS NULL`)).rows[0].n).toBe(0);
  });

  it('honours the injected broker_down fault', async () => {
    const broker = new MemoryBroker();
    const faults = new Faults(['broker_down']);
    await withTx(pool, (c) => enqueueEvent(c, makeEvent('test', 'y.happened', 'agg-y', {})));
    await faults.arm('broker_down', { seconds: 5 });
    expect(await relayOutboxOnce(pool, broker, faults, testLog)).toBe(0);
    await faults.clear('broker_down');
    expect(await relayOutboxOnce(pool, broker, faults, testLog)).toBe(1);
  });

  it('concurrent relays never publish the same row twice', async () => {
    const broker = new MemoryBroker();
    for (let i = 0; i < 50; i++) await withTx(pool, (c) => enqueueEvent(c, makeEvent('test', 'z.happened', `z-${i}`, { i })));
    await Promise.all([1, 2, 3, 4].map(() => relayOutboxOnce(pool, broker, undefined, testLog)));
    await relayOutboxOnce(pool, broker, undefined, testLog);
    const ids = broker.published.map((e) => e.eventId);
    expect(ids).toHaveLength(50);
    expect(new Set(ids).size).toBe(50);
  });
});

describe('idempotent consumer (inbox)', () => {
  it('processes an event once even when delivered concurrently and repeatedly', async () => {
    const e = makeEvent('test', 'once.only', 'agg', {});
    let effects = 0;
    const results = await Promise.all(Array.from({ length: 5 }, () => handleOnce(pool, 'tester', e, async () => { effects++; })));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(effects).toBe(1);
    expect((await pool.query(`SELECT count(*)::int AS n FROM dedupe_log WHERE kind='duplicate_event'`)).rows[0].n).toBe(4);
  });

  it('a handler failure rolls back the inbox entry so the retry runs the handler again', async () => {
    const e = makeEvent('test', 'retry.me', 'agg', {});
    await expect(handleOnce(pool, 'tester', e, async () => { throw new Error('transient'); })).rejects.toThrow('transient');
    expect((await pool.query(`SELECT count(*)::int AS n FROM consumer_failures WHERE event_id=$1`, [e.eventId])).rows[0].n).toBe(1);
    expect(await handleOnce(pool, 'tester', e, async () => undefined)).toBe(true);
  });
});
