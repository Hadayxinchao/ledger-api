import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/http/app.js";
import { createMetrics } from "../src/observability/metrics.js";
import { key, resetData, testPool } from "./helpers.js";

const db = testPool();
const app = buildApp(db);

beforeEach(() => resetData(db));
afterAll(async () => {
  await app.close();
  await db.end();
});

async function account(code: string, allowNegative = false) {
  const res = await app.inject({
    method: "POST",
    url: "/accounts",
    payload: { code, name: code, currency: "USD", normalBalance: "credit", allowNegative },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; balance: string };
}

const post = (idempotencyKey: string | undefined, payload: unknown) =>
  app.inject({
    method: "POST",
    url: "/transactions",
    headers: idempotencyKey ? { "idempotency-key": idempotencyKey } : {},
    payload: payload as object,
  });

const move = (from: string, to: string, amount: string) => ({
  entries: [
    { accountId: from, currency: "USD", direction: "debit", amount },
    { accountId: to, currency: "USD", direction: "credit", amount },
  ],
});

describe("HTTP API", () => {
  it("creates a transaction, replays it, and exposes balances as strings", async () => {
    const world = await account("world", true);
    const wallet = await account("wallet");
    const k = key();

    const first = await post(k, move(world.id, wallet.id, "12345"));
    expect(first.statusCode).toBe(201);

    const replay = await post(k, move(world.id, wallet.id, "12345"));
    expect(replay.statusCode).toBe(200);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.json().id).toBe(first.json().id);

    const acc = await app.inject({ url: `/accounts/${wallet.id}` });
    expect(acc.json().balance).toBe("12345");

    const recon = await app.inject({ url: "/reconciliation" });
    expect(recon.json()).toEqual({
      ok: true,
      mismatches: [],
      trialBalance: [{ currency: "USD", debits: "12345", credits: "12345", balanced: true }],
    });
  });

  it("requires an Idempotency-Key header", async () => {
    const res = await post(undefined, move(crypto.randomUUID(), crypto.randomUUID(), "1"));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("validation_failed");
  });

  it("rejects float and negative amounts", async () => {
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    for (const amount of ["1.5", "-1", "0", 100]) {
      const res = await post(key(), move(a, b, amount as string));
      expect(res.statusCode).toBe(400);
    }
  });

  it("maps domain errors to status codes", async () => {
    const world = await account("world", true);
    const wallet = await account("wallet");
    const merchant = await account("merchant");
    await post(key(), move(world.id, wallet.id, "100"));

    const overdraft = await post(key(), move(wallet.id, merchant.id, "101"));
    expect(overdraft.statusCode).toBe(422);
    expect(overdraft.json().error.code).toBe("insufficient_funds");

    const k = key();
    await post(k, move(wallet.id, merchant.id, "10"));
    const reused = await post(k, move(wallet.id, merchant.id, "11"));
    expect(reused.statusCode).toBe(409);

    const missing = await app.inject({ url: `/accounts/${crypto.randomUUID()}` });
    expect(missing.statusCode).toBe(404);

    const dup = await app.inject({
      method: "POST",
      url: "/accounts",
      payload: { code: "wallet", name: "x", currency: "USD", normalBalance: "credit" },
    });
    expect(dup.statusCode).toBe(409);
  });

  it("requires a valid bearer token when API keys are configured", async () => {
    const secured = buildApp(db, { apiKeys: ["k1", "k2"] });
    try {
      expect((await secured.inject({ url: "/health" })).statusCode).toBe(200);
      expect((await secured.inject({ url: "/webhook-endpoints" })).statusCode).toBe(401);
      expect(
        (await secured.inject({ url: "/webhook-endpoints", headers: { authorization: "Bearer wrong" } })).statusCode,
      ).toBe(401);
      expect(
        (await secured.inject({ url: "/webhook-endpoints", headers: { authorization: "Bearer k2" } })).statusCode,
      ).toBe(200);
    } finally {
      await secured.close();
    }
  });

  it("exposes Prometheus metrics with route templates and posting outcomes", async () => {
    // A fresh app, so counters only reflect this test.
    const metrics = createMetrics("api");
    const fresh = buildApp(db, { metrics });
    const call = (idem: string, payload: object) =>
      fresh.inject({ method: "POST", url: "/transactions", headers: { "idempotency-key": idem }, payload });
    const world = await account("world", true);
    const wallet = await account("wallet");
    await call(key(), move(world.id, wallet.id, "5"));
    await call(key(), move(wallet.id, world.id, "6")); // insufficient funds
    await fresh.inject({ url: `/accounts/${wallet.id}` });

    const text = await metrics.registry.metrics();
    await fresh.close();
    expect((await app.inject({ url: "/metrics" })).statusCode).toBe(404); // not on the public port

    /** Value of the sample whose name matches and whose labels include all of `labels`. */
    const sample = (name: string, labels: Record<string, string>) => {
      const line = text
        .split("\n")
        .find(
          (l) =>
            l.startsWith(`${name}{`) && Object.entries(labels).every(([k, v]) => l.includes(`${k}="${v}"`)),
        );
      return line ? Number(line.split(" ").pop()) : undefined;
    };
    expect(sample("ledger_postings_total", { outcome: "created" })).toBe(1);
    expect(sample("ledger_postings_total", { outcome: "insufficient_funds" })).toBe(1);
    expect(sample("http_request_duration_seconds_count", { route: "/accounts/:id", status: "200" })).toBe(1);
    expect(sample("ledger_outbox_unprocessed_events", { component: "api" })).toBe(1);
    expect(text).not.toContain(wallet.id);
  });

  it("paginates entries newest first with a cursor", async () => {
    const world = await account("world", true);
    const wallet = await account("wallet");
    for (let i = 1; i <= 5; i++) await post(key(), move(world.id, wallet.id, String(i)));

    const page1 = (await app.inject({ url: `/accounts/${wallet.id}/entries?limit=2` })).json();
    expect(page1.entries.map((e: { amount: string }) => e.amount)).toEqual(["5", "4"]);

    const page2 = (await app.inject({ url: `/accounts/${wallet.id}/entries?limit=2&before=${page1.nextCursor}` })).json();
    expect(page2.entries.map((e: { amount: string }) => e.amount)).toEqual(["3", "2"]);

    const page3 = (await app.inject({ url: `/accounts/${wallet.id}/entries?limit=2&before=${page2.nextCursor}` })).json();
    expect(page3.entries.map((e: { amount: string }) => e.amount)).toEqual(["1"]);
    expect(page3.nextCursor).toBeNull();
  });
});
