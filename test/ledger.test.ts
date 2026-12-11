import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { LedgerError } from "../src/ledger/errors.js";
import { Ledger } from "../src/ledger/ledger.js";
import { createWallet, fundedWallet, key, resetData, testPool, transfer } from "./helpers.js";

const db = testPool();
const ledger = new Ledger(db);

beforeEach(() => resetData(db));
afterAll(() => db.end());

const balanceOf = async (id: string) => BigInt((await ledger.getAccount(id)).balance);

async function expectLedgerError(promise: Promise<unknown>, code: string) {
  const err = await promise.then(
    () => null,
    (e) => e,
  );
  expect(err).toBeInstanceOf(LedgerError);
  expect((err as LedgerError).code).toBe(code);
}

describe("posting", () => {
  it("moves value and keeps the cached balances reconciled", async () => {
    const { world, wallet } = await fundedWallet(ledger, 10_000n);
    const merchant = await createWallet(ledger);

    const { transaction, replayed } = await transfer(ledger, wallet, merchant, 2_500n);

    expect(replayed).toBe(false);
    expect(transaction.entries).toHaveLength(2);
    expect(await balanceOf(wallet.id)).toBe(7_500n);
    expect(await balanceOf(merchant.id)).toBe(2_500n);
    expect(await balanceOf(world.id)).toBe(-10_000n);
    expect(await ledger.reconcile()).toEqual([]);
  });

  it("rejects an unbalanced transaction before touching the database", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n);
    const other = await createWallet(ledger);
    await expectLedgerError(
      ledger.postTransaction({
        idempotencyKey: key(),
        entries: [
          { accountId: wallet.id, currency: "USD", direction: "debit", amount: 100n },
          { accountId: other.id, currency: "USD", direction: "credit", amount: 99n },
        ],
      }),
      "unbalanced_transaction",
    );
  });

  it("balances FX transactions per currency", async () => {
    const { wallet: usd } = await fundedWallet(ledger, 10_000n, "USD");
    const usdFx = await createWallet(ledger, "USD", { allowNegative: true });
    const eurFx = await createWallet(ledger, "EUR", { allowNegative: true });
    const eur = await createWallet(ledger, "EUR");

    await ledger.postTransaction({
      idempotencyKey: key("fx"),
      description: "Convert 100.00 USD to 92.00 EUR",
      metadata: { rate: "0.92" },
      entries: [
        { accountId: usd.id, currency: "USD", direction: "debit", amount: 10_000n },
        { accountId: usdFx.id, currency: "USD", direction: "credit", amount: 10_000n },
        { accountId: eurFx.id, currency: "EUR", direction: "debit", amount: 9_200n },
        { accountId: eur.id, currency: "EUR", direction: "credit", amount: 9_200n },
      ],
    });

    expect(await balanceOf(usd.id)).toBe(0n);
    expect(await balanceOf(eur.id)).toBe(9_200n);
  });

  it("rejects an entry whose currency differs from its account", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n, "USD");
    const eur = await createWallet(ledger, "EUR");
    await expectLedgerError(
      ledger.postTransaction({
        idempotencyKey: key(),
        entries: [
          { accountId: wallet.id, currency: "EUR", direction: "debit", amount: 100n },
          { accountId: eur.id, currency: "EUR", direction: "credit", amount: 100n },
        ],
      }),
      "currency_mismatch",
    );
  });

  it("refuses to overdraw and leaves no trace of the failed attempt", async () => {
    const { wallet } = await fundedWallet(ledger, 500n);
    const merchant = await createWallet(ledger);
    const k = key();

    await expectLedgerError(transfer(ledger, wallet, merchant, 501n, k), "insufficient_funds");
    expect(await balanceOf(wallet.id)).toBe(500n);

    // The key was not consumed, so the client can retry once the cause is fixed.
    const retry = await transfer(ledger, wallet, merchant, 500n, k);
    expect(retry.replayed).toBe(false);
  });
});

describe("database invariants (defence in depth)", () => {
  it("the deferred trigger rejects unbalanced entries written around the service", async () => {
    const a = await createWallet(ledger, "USD", { allowNegative: true });
    const client = await db.connect();
    try {
      await client.query("begin");
      const { rows } = await client.query(
        "insert into transactions (idempotency_key, request_hash) values ($1, 'x') returning id",
        [key()],
      );
      await client.query(
        "insert into entries (transaction_id, account_id, currency, direction, amount) values ($1, $2, 'USD', 'debit', 100)",
        [rows[0].id, a.id],
      );
      await expect(client.query("commit")).rejects.toThrow(/not balanced/);
    } finally {
      client.release();
    }
  });

  it("entries are append-only", async () => {
    const { wallet } = await fundedWallet(ledger, 100n);
    await expect(db.query("update entries set amount = 1 where account_id = $1", [wallet.id])).rejects.toThrow(
      /append-only/,
    );
    await expect(db.query("delete from transactions")).rejects.toThrow(/append-only/);
  });

  it("the CHECK constraint blocks a negative balance even if the service is bypassed", async () => {
    const { wallet } = await fundedWallet(ledger, 100n);
    await expect(db.query("update accounts set balance = -1 where id = $1", [wallet.id])).rejects.toThrow(
      /accounts_balance_non_negative/,
    );
  });
});

describe("idempotency", () => {
  it("replays an identical request instead of posting twice", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n);
    const merchant = await createWallet(ledger);
    const k = key();

    const first = await transfer(ledger, wallet, merchant, 300n, k);
    const second = await transfer(ledger, wallet, merchant, 300n, k);

    expect(second.replayed).toBe(true);
    expect(second.transaction.id).toBe(first.transaction.id);
    expect(await balanceOf(wallet.id)).toBe(700n);
  });

  it("rejects the same key with a different body", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n);
    const merchant = await createWallet(ledger);
    const k = key();
    await transfer(ledger, wallet, merchant, 300n, k);
    await expectLedgerError(transfer(ledger, wallet, merchant, 301n, k), "idempotency_key_reused");
  });

  it("posts exactly once when the same request arrives 20 times at once", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n);
    const merchant = await createWallet(ledger);
    const k = key();

    const results = await Promise.all(Array.from({ length: 20 }, () => transfer(ledger, wallet, merchant, 100n, k)));

    expect(new Set(results.map((r) => r.transaction.id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await balanceOf(wallet.id)).toBe(900n);
  });
});

describe("concurrency", () => {
  it("never overdraws under 50 concurrent withdrawals", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n);
    const merchant = await createWallet(ledger);

    const outcomes = await Promise.allSettled(
      Array.from({ length: 50 }, () => transfer(ledger, wallet, merchant, 100n)),
    );

    const ok = outcomes.filter((o) => o.status === "fulfilled");
    const failed = outcomes.filter((o) => o.status === "rejected") as PromiseRejectedResult[];
    expect(ok).toHaveLength(10);
    expect(failed.every((f) => f.reason instanceof LedgerError && f.reason.code === "insufficient_funds")).toBe(true);
    expect(await balanceOf(wallet.id)).toBe(0n);
    expect(await balanceOf(merchant.id)).toBe(1_000n);
    expect(await ledger.reconcile()).toEqual([]);
  });

  it("does not deadlock when transfers run in opposite directions", async () => {
    const { wallet: a } = await fundedWallet(ledger, 10_000n);
    const { wallet: b } = await fundedWallet(ledger, 10_000n);

    await Promise.all(
      Array.from({ length: 40 }, (_, i) => (i % 2 ? transfer(ledger, a, b, 7n) : transfer(ledger, b, a, 7n))),
    );

    expect((await balanceOf(a.id)) + (await balanceOf(b.id))).toBe(20_000n);
    expect(await ledger.reconcile()).toEqual([]);
  });
});
