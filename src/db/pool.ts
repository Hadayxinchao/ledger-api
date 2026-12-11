import pg from "pg";

export type Db = pg.Pool;
export type Tx = pg.PoolClient;

export function createPool(connectionString: string, max = 10): Db {
  return new pg.Pool({ connectionString, max });
}

/**
 * Waits until the database accepts a connection, for one-shot jobs (migrations, reconciliation)
 * that would otherwise fail on their first query. Covers a database that is still starting and,
 * on k3s, a NetworkPolicy that admits a brand-new pod a moment after it starts.
 */
export async function waitForDatabase(
  db: Db,
  { timeoutMs = 60_000, log = (_msg: string) => {} }: { timeoutMs?: number; log?: (msg: string) => void } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 1, delay = 250; ; attempt++, delay = Math.min(delay * 2, 5_000)) {
    try {
      await db.query("select 1");
      return;
    } catch (err) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw err;
      log(`database not reachable yet (attempt ${attempt}: ${(err as Error).message}), retrying`);
      await new Promise((r) => setTimeout(r, Math.min(delay, remaining)));
    }
  }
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
