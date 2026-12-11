import pg from "pg";

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(connectionString: string, max = 10): Db {
  return new pg.Pool({ connectionString, max });
}

// Deadlocks and serialization failures are safe to retry: the whole transaction rolled back.
const RETRYABLE = new Set(["40P01", "40001"]);
const MAX_ATTEMPTS = 3;

export async function withTransaction<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const tx = await db.connect();
    try {
      await tx.query("begin");
      const result = await fn(tx);
      await tx.query("commit");
      return result;
    } catch (err) {
      await tx.query("rollback").catch(() => {});
      const code = (err as { code?: string }).code;
      if (code && RETRYABLE.has(code) && attempt < MAX_ATTEMPTS) continue;
      throw err;
    } finally {
      tx.release();
    }
  }
}
