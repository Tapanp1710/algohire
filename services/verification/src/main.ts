import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import { AmqpBroker, createLogger, createPool, Faults, migrate } from '@algohire/shared';
import { buildVerificationApp, dispatchWebhooks, Edge, SERVICE, seedPartners, startVerificationConsumers, VERIFICATION_FAULTS } from './app.js';

const log = createLogger(SERVICE);
const pool = createPool(process.env.DATABASE_URL ?? 'postgres://algohire:algohire@localhost:55432/algohire_verification');
const broker = new AmqpBroker(process.env.RABBITMQ_URL ?? 'amqp://algohire:algohire@localhost:55672', log);
const faults = new Faults(VERIFICATION_FAULTS, pool);
const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:56379', {
  maxRetriesPerRequest: 1, enableOfflineQueue: false, retryStrategy: (n) => Math.min(n * 250, 2000),
});
redis.on('error', (e) => log.warn({ err: e.message }, 'redis error (falling back to database / in-memory limits)'));
const edge = new Edge(redis, faults, log);
const port = Number(process.env.PORT ?? 4003);

await migrate(pool, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations'));
await seedPartners(pool, process.env.SELF_URL ?? `http://localhost:${port}`);
await faults.refresh();
faults.startSync();
await startVerificationConsumers(pool, broker, edge);

void (async () => {
  for (;;) {
    try { if ((await dispatchWebhooks(pool, log)) === 0) await new Promise((r) => setTimeout(r, 1000)); }
    catch (e) { log.error({ err: (e as Error).message }, 'webhook dispatcher error'); await new Promise((r) => setTimeout(r, 2000)); }
  }
})();

buildVerificationApp({ pool, broker, faults, log, edge, issuanceUrl: process.env.ISSUANCE_URL ?? 'http://localhost:4002' })
  .listen(port, () => log.info({ port }, `${SERVICE} listening`));
