import { createPool, type Db } from "../src/db/pool.js";
import { Ledger } from "../src/ledger/ledger.js";
import type { Account } from "../src/ledger/types.js";

export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL ?? "postgres:///ledger_test?host=/var/run/postgresql";
  if (!/test/.test(url)) throw new Error(`refusing to run tests against a non-test database: ${url}`);
  return url;
}

export function testPool(): Db {
  return createPool(testDatabaseUrl(), 20);
}

export async function resetData(db: Db): Promise<void> {
  // TRUNCATE does not fire the row-level append-only triggers.
  await db.query(
    `truncate reconciliation_runs, webhook_deliveries, webhook_endpoints, outbox_events, entries, transactions, accounts
     restart identity cascade`,
  );
}

let seq = 0;
export const key = (label = "k") => `${label}-${process.pid}-${++seq}`;

/**
 * Credit-normal accounts only, to keep transfers easy to read:
 * debiting an account takes value out, crediting puts value in.
 * `world` stands for money outside the ledger and may go negative.
 */
export async function createWallet(ledger: Ledger, currency = "USD", opts: { allowNegative?: boolean } = {}) {
  return ledger.createAccount({
    code: `${currency.toLowerCase()}-${++seq}`,
    name: `Account ${seq}`,
    currency,
    normalBalance: "credit",
    allowNegative: opts.allowNegative ?? false,
  });
}

export function transfer(ledger: Ledger, from: Account, to: Account, amount: bigint, idempotencyKey = key("xfer")) {
  return ledger.postTransaction({
    idempotencyKey,
    entries: [
      { accountId: from.id, currency: from.currency, direction: "debit", amount },
      { accountId: to.id, currency: to.currency, direction: "credit", amount },
    ],
  });
}

export async function fundedWallet(ledger: Ledger, amount: bigint, currency = "USD") {
  const world = await createWallet(ledger, currency, { allowNegative: true });
  const wallet = await createWallet(ledger, currency);
  if (amount > 0n) await transfer(ledger, world, wallet, amount);
  return { world, wallet };
}
