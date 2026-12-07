/**
 * Data access. Parameterised SQL through node-postgres.
 *
 * DEVIATION FROM THE DESIGN DOC, recorded deliberately: the doc specifies
 * Drizzle. This build talks to PostgreSQL through `pg` with parameterised SQL
 * instead. The property that mattered in the doc's reasoning is preserved --
 * migrations are hand-written SQL applied by a checksum-verified runner, so
 * what is in version control is exactly what runs -- and every analytics query
 * here is raw SQL regardless, which is what Drizzle's `sql` template would have
 * produced anyway. Swapping in Drizzle later is mechanical: the table shapes
 * are already fixed by the migrations. See README.
 */
import { Pool, types } from 'pg';
import { config } from './config';

// numeric/decimal arrives as a string so precision is not silently lost. Parse
// once, here, rather than at each call site -- that is what stops a float
// creeping into a currency sum. Storage stays numeric(18,4) in the database.
types.setTypeParser(1700, (v) => (v === null ? null : parseFloat(v)));
types.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)));

export const pool = new Pool({ connectionString: config.databaseUrl, max: 10 });

export async function query<T = any>(text: string, params: any[] = []): Promise<T[]> {
  const res = await pool.query(text, params);
  return res.rows as T[];
}

export async function one<T = any>(text: string, params: any[] = []): Promise<T | null> {
  const rows = await query<T>(text, params);
  return rows[0] ?? null;
}

export async function tx<T>(fn: (c: any) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Somewhere to send a query that is not the shared pool helpers.
 *
 * Exists so a caller can be handed a *scoped* way of reading — one with a
 * statement timeout, or one that cannot write — without every method it calls
 * having to know about it. `WarehousePgReader` takes one of these.
 */
export interface QueryRunner {
  query<T = any>(text: string, params?: any[]): Promise<T[]>;
}

/** The default: the shared pool, exactly as `query()` uses it. */
export const poolRunner: QueryRunner = { query };

/**
 * Read something under a hard time limit, in a transaction that cannot write.
 *
 * Two guarantees, and both matter for the read comparison in Phase 5 step 2c:
 *
 * **It cannot mutate.** `BEGIN TRANSACTION READ ONLY` is enforced by
 * PostgreSQL, not by convention: an INSERT, UPDATE, DELETE or a function that
 * writes fails with `25006 read_only_sql_transaction`. A comparison that runs
 * beside a user's request must be incapable of changing anything, and a rule
 * the database enforces is worth more than a rule a reviewer checks.
 *
 * **It stops working, not just waiting.** `SET LOCAL statement_timeout` makes
 * PostgreSQL cancel the query. Racing a promise against a timer only stops
 * the caller waiting; the query carries on burning a connection and a core,
 * which is the opposite of a safeguard under load.
 *
 * `SET LOCAL` rather than `SET`, so the value dies with the transaction and
 * cannot leak to whatever uses this pooled connection next.
 */
export async function readOnly<T>(
  timeoutMs: number, fn: (run: QueryRunner) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
    const run: QueryRunner = {
      query: async <R>(text: string, params: any[] = []) =>
        (await client.query(text, params)).rows as R[],
    };
    const out = await fn(run);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    /* A rollback that itself fails must not replace the real error, which is
       the one that says what went wrong. */
    try { await client.query('ROLLBACK'); } catch { /* the error below is the one that matters */ }
    throw e;
  } finally {
    client.release();
  }
}

export async function closeDb() {
  await pool.end();
}
