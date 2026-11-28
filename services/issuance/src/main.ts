import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AmqpBroker, createLogger, createPool, Faults, migrate, startOutboxRelay } from '@algohire/shared';
import { buildIssuanceApp, startIssuanceConsumers } from './app.js';
import { ISSUANCE_FAULTS, SERVICE, startWorkerLoops } from './worker.js';

/** ROLE=api (HTTP + consumers + outbox relay), worker (job & delivery loops), or all. */
const role = process.env.ROLE ?? 'all';
const log = createLogger(`${SERVICE}:${role}`);
const pool = createPool(process.env.DATABASE_URL ?? 'postgres://algohire:algohire@localhost:55432/algohire_issuance');
const faults = new Faults(ISSUANCE_FAULTS, pool);

await migrate(pool, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations'));
await faults.refresh();
faults.startSync();

if (role === 'api' || role === 'all') {
  const broker = new AmqpBroker(process.env.RABBITMQ_URL ?? 'amqp://algohire:algohire@localhost:55672', log);
  await startIssuanceConsumers(pool, broker);
  startOutboxRelay(pool, broker, faults, log);
  const port = Number(process.env.PORT ?? 4002);
  buildIssuanceApp({ pool, broker, faults, log }).listen(port, () => log.info({ port }, `${SERVICE} api listening`));
}
if (role === 'worker' || role === 'all') {
  const workerId = `${os.hostname()}:${process.pid}`;
  startWorkerLoops({ pool, faults, log, workerId, leaseSeconds: Number(process.env.JOB_LEASE_SECONDS ?? 10) });
  log.info({ workerId }, 'issuance worker started');
}
