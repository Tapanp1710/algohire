import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const sharedDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations');

/** Applies shared messaging migrations, then the service's own migrations, each exactly once. */
export async function migrate(pool: pg.Pool, serviceMigrationsDir: string): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    const files = [
      ...fs.readdirSync(sharedDir).filter((f) => f.endsWith('.sql')).map((f) => path.join(sharedDir, f)),
      ...fs.readdirSync(serviceMigrationsDir).filter((f) => f.endsWith('.sql')).sort().map((f) => path.join(serviceMigrationsDir, f)),
    ];
    for (const file of files) {
      const name = path.basename(file);
      const { rowCount } = await client.query('SELECT 1 FROM schema_migrations WHERE name=$1', [name]);
      if (rowCount) continue;
      await client.query('BEGIN');
      try {
        await client.query(fs.readFileSync(file, 'utf8'));
        await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [name]);
        await client.query('COMMIT');
        applied.push(name);
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${name} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => undefined);
    client.release();
  }
  return applied;
}
