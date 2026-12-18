import pg from 'pg';

/**
 * Tiny DB port. Production = `pg` Pool; tests = PGlite (real Postgres engine, in-process) running the real migrations.
 * Runtime code uses plain SQL; Prisma is used only to author/apply migrations.
 */
export interface Db {
  query<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Runs fn in a transaction (BEGIN/COMMIT, ROLLBACK on throw). Nested calls join the outer transaction. */
  tx<R>(fn: (db: Db) => Promise<R>): Promise<R>;
}

export class PgDb implements Db {
  constructor(private readonly pool: pg.Pool | pg.PoolClient, private readonly inTx = false) {}

  static fromUrl(url: string): PgDb {
    // Statement timeout = every query is bounded (spec: timeouts for every external call).
    return new PgDb(new pg.Pool({ connectionString: url, max: 20, statement_timeout: 10_000, idleTimeoutMillis: 30_000 }));
  }

  async query<T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const r = await this.pool.query(sql, params as any[]);
    return r.rows as T[];
  }

  async tx<R>(fn: (db: Db) => Promise<R>): Promise<R> {
    if (this.inTx) return fn(this);
    const client = await (this.pool as pg.Pool).connect();
    try {
      await client.query('BEGIN');
      const out = await fn(new PgDb(client, true));
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  async end(): Promise<void> { await (this.pool as pg.Pool).end(); }
}
