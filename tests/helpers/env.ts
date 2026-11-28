import path from 'node:path';
import pg from 'pg';
import { createLogger, createPool, migrate, type Pool } from '@algohire/shared';

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://algohire:algohire@localhost:55432/algohire';
const base = (db: string) => ADMIN_URL.replace(/\/[^/]+$/, `/${db}`);
export const root = path.resolve(__dirname, '../..');
export const testLog = createLogger('test');

/** Creates a brand-new database, runs the service's migrations and returns a pool. */
export async function freshDb(name: string, service: 'workflow' | 'issuance' | 'verification'): Promise<Pool> {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const pool = createPool(base(name));
  await migrate(pool, path.join(root, 'services', service, 'migrations'));
  return pool;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
