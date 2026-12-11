import { fileURLToPath } from "node:url";
import { createPool, waitForDatabase, withTransaction, type Db } from "../db/pool.js";
import { Ledger } from "../ledger/ledger.js";
import type { BalanceMismatch, TrialBalanceLine } from "../ledger/types.js";

export interface ReconciliationRun {
  id: string;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  accountsChecked: number;
  trialBalance: TrialBalanceLine[];
  mismatches: BalanceMismatch[];
}

/**
 * Nightly check that the books are sound:
 *  - every account's cached balance equals the sum of its entries, and
 *  - total debits equal total credits in every currency.
 * Each run is stored for audit. A failed run also emits `reconciliation.failed`
 * through the outbox, so subscribed webhooks (on-call, chat bridge) get alerted.
 */
export async function runReconciliation(db: Db): Promise<ReconciliationRun> {
  const startedAt = new Date();
  const ledger = new Ledger(db);

  // Read everything from one snapshot, so postings that land mid-run cannot cause false alarms.
  const check = await withTransaction(db, async (tx) => {
    await tx.query("set transaction isolation level repeatable read read only");
    const mismatches = await ledger.reconcile(tx);
    const trialBalance = await ledger.trialBalance(tx);
    const { rows } = await tx.query<{ n: number }>("select count(*)::int as n from accounts");
    return { mismatches, trialBalance, accountsChecked: rows[0]!.n };
  });
  const ok = check.mismatches.length === 0 && check.trialBalance.every((l) => l.balanced);

  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query(
      `insert into reconciliation_runs (started_at, ok, accounts_checked, trial_balance, mismatches)
       values ($1, $2, $3, $4, $5)
       returning id, finished_at`,
      [startedAt, ok, check.accountsChecked, JSON.stringify(check.trialBalance), JSON.stringify(check.mismatches)],
    );
    const run = rows[0]!;
    if (!ok) {
      await tx.query(
        "insert into outbox_events (event_type, aggregate_id, payload) values ('reconciliation.failed', $1, $2)",
        [run.id, { runId: run.id, trialBalance: check.trialBalance, mismatches: check.mismatches }],
      );
    }
    return {
      id: run.id,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date(run.finished_at).toISOString(),
      ok,
      ...check,
    };
  });
}

export async function listReconciliationRuns(db: Db, limit: number): Promise<ReconciliationRun[]> {
  const { rows } = await db.query("select * from reconciliation_runs order by started_at desc limit $1", [limit]);
  return rows.map((r) => ({
    id: r.id,
    startedAt: new Date(r.started_at).toISOString(),
    finishedAt: new Date(r.finished_at).toISOString(),
    ok: r.ok,
    accountsChecked: r.accounts_checked,
    trialBalance: r.trial_balance,
    mismatches: r.mismatches,
  }));
}

// CLI entry point, run by the Kubernetes CronJob. Exit code 1 marks the Job as failed.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const db = createPool(url, 2);
  try {
    await waitForDatabase(db, {
      log: (msg) => console.log(JSON.stringify({ level: "warn", component: "reconciliation", msg })),
    });
    const run = await runReconciliation(db);
    console.log(
      JSON.stringify({ level: run.ok ? "info" : "error", component: "reconciliation", msg: "run finished", ...run }),
    );
    process.exitCode = run.ok ? 0 : 1;
  } finally {
    await db.end();
  }
}
