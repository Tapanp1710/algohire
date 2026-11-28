import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AmqpBroker, createLogger, createPool, Faults, migrate, startOutboxRelay } from '@algohire/shared';
import { buildWorkflowApp, seed, SERVICE, startEscalationLoop, startWorkflowConsumers, WORKFLOW_FAULTS } from './app.js';

const log = createLogger(SERVICE);
const pool = createPool(process.env.DATABASE_URL ?? 'postgres://algohire:algohire@localhost:55432/algohire_workflow');
const broker = new AmqpBroker(process.env.RABBITMQ_URL ?? 'amqp://algohire:algohire@localhost:55672', log);
const faults = new Faults(WORKFLOW_FAULTS);

const applied = await migrate(pool, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations'));
log.info({ applied }, 'migrations complete');
await seed(pool);
await startWorkflowConsumers(pool, broker);
startOutboxRelay(pool, broker, faults, log);
startEscalationLoop(pool, log);

const port = Number(process.env.PORT ?? 4001);
buildWorkflowApp({ pool, broker, faults, log }).listen(port, () => log.info({ port }, `${SERVICE} listening`));
