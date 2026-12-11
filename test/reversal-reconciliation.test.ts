import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/http/app.js";
import { runReconciliation } from "../src/jobs/reconcile.js";
import { LedgerError } from "../src/ledger/errors.js";
import { Ledger } from "../src/ledger/ledger.js";
import { createWallet, fundedWallet, key, resetData, testPool, transfer } from "./helpers.js";

const db = testPool();
const ledger = new Ledger(db);

beforeEach(() => resetData(db));
afterAll(() => db.end());

const balanceOf = async (id: string) => BigInt((await ledger.getAccount(id)).balance);

describe("reversals", () => {
  it("posts the mirror image and restores both balances", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n);
    const merchant = await createWallet(ledger);
    const { transaction: payment } = await transfer(ledger, wallet, merchant, 400n);

    const { transaction: reversal } = await ledger.reverseTransaction({ transactionId: payment.id, idempotencyKey: key() });

    expect(reversal.reversesTransactionId).toBe(payment.id);
    expect(reversal.entries.map((e) => e.direction)).toEqual(["credit", "debit"]);
    expect(await balanceOf(wallet.id)).toBe(1_000n);
    expect(await balanceOf(merchant.id)).toBe(0n);
    // The original is untouched: history is append-only.
    expect((await ledger.getTransaction(payment.id)).entries).toEqual(payment.entries);
  });

  it("cannot reverse the same transaction twice, even with a new key", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n);
    const merchant = await createWallet(ledger);
    const { transaction: payment } = await transfer(ledger, wallet, merchant, 400n);

    await ledger.reverseTransaction({ transactionId: payment.id, idempotencyKey: key() });
    const err = await ledger.reverseTransaction({ transactionId: payment.id, idempotencyKey: key() }).catch((e) => e);
    expect(err).toBeInstanceOf(LedgerError);
    expect(err.code).toBe("invalid_state");
  });

  it("allows only one of many concurrent reversal attempts", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n);
    const merchant = await createWallet(ledger);
    const { transaction: payment } = await transfer(ledger, wallet, merchant, 400n);

    const outcomes = await Promise.allSettled(
      Array.from({ length: 10 }, () => ledger.reverseTransaction({ transactionId: payment.id, idempotencyKey: key() })),
    );
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(await balanceOf(wallet.id)).toBe(1_000n);
  });

  it("refuses a reversal that would overdraw the receiver", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n);
    const merchant = await createWallet(ledger);
    const supplier = await createWallet(ledger);
    const { transaction: payment } = await transfer(ledger, wallet, merchant, 400n);
    await transfer(ledger, merchant, supplier, 300n); // merchant spent most of it

    const err = await ledger.reverseTransaction({ transactionId: payment.id, idempotencyKey: key() }).catch((e) => e);
    expect(err.code).toBe("insufficient_funds");
  });

  it("is exposed over HTTP with idempotent replay", async () => {
    const app = buildApp(db);
    const { wallet } = await fundedWallet(ledger, 1_000n);
    const merchant = await createWallet(ledger);
    const { transaction: payment } = await transfer(ledger, wallet, merchant, 400n);
    const k = key();

    const first = await app.inject({ method: "POST", url: `/transactions/${payment.id}/reversal`, headers: { "idempotency-key": k } });
    const again = await app.inject({ method: "POST", url: `/transactions/${payment.id}/reversal`, headers: { "idempotency-key": k } });

    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(first.json().id);
    await app.close();
  });
});

describe("reconciliation job", () => {
  it("records a clean run with a balanced trial balance per currency", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n, "USD");
    await fundedWallet(ledger, 500n, "EUR");
    await transfer(ledger, wallet, await createWallet(ledger), 250n);

    const run = await runReconciliation(db);

    expect(run.ok).toBe(true);
    expect(run.accountsChecked).toBe(5);
    expect(run.trialBalance).toEqual([
      { currency: "EUR", debits: "500", credits: "500", balanced: true },
      { currency: "USD", debits: "1250", credits: "1250", balanced: true },
    ]);
    const { rows } = await db.query("select count(*)::int as n from outbox_events where event_type = 'reconciliation.failed'");
    expect(rows[0].n).toBe(0);
  });

  it("detects a drifted cached balance and raises reconciliation.failed", async () => {
    const { wallet } = await fundedWallet(ledger, 1_000n);
    // Simulate a bad manual fix that bypassed the service.
    await db.query("update accounts set balance = 999 where id = $1", [wallet.id]);

    const run = await runReconciliation(db);

    expect(run.ok).toBe(false);
    expect(run.mismatches).toEqual([
      { accountId: wallet.id, code: wallet.code, cachedBalance: "999", computedBalance: "1000" },
    ]);
    const { rows } = await db.query("select aggregate_id from outbox_events where event_type = 'reconciliation.failed'");
    expect(rows).toEqual([{ aggregate_id: run.id }]);
  });
});
