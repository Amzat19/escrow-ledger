import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

// bigint arrives as a string by default. The schema keeps balances in the safe integer range.
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export const createPool = (connectionString: string) => new pg.Pool({ connectionString, max: 10 });

export async function withTransaction<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  let broken: Error | undefined;
  try {
    await tx.query('BEGIN');
    const result = await fn(tx);
    await tx.query('COMMIT');
    return result;
  } catch (err) {
    await tx.query('ROLLBACK').catch((e: Error) => {
      broken = e;
    });
    throw err;
  } finally {
    // Passing an error makes the pool drop the connection instead of reusing it.
    tx.release(broken);
  }
}

const MIGRATIONS = new URL('../migrations/', import.meta.url);

export async function migrate(db: Db): Promise<void> {
  await withTransaction(db, async (tx) => {
    // Only one instance migrates at a time when several start together.
    await tx.query('SELECT pg_advisory_xact_lock(727001)');
    await tx.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const { rows } = await tx.query<{ name: string }>('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.name));
    const files = (await readdir(MIGRATIONS)).filter((f) => f.endsWith('.sql')).sort();
    for (const name of files) {
      if (applied.has(name)) continue;
      await tx.query(await readFile(new URL(name, MIGRATIONS), 'utf8'));
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    }
  });
}
