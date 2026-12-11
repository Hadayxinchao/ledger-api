import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { Ledger } from "../src/ledger/ledger.js";
import { WebhookDispatcher, type DispatcherOptions } from "../src/webhooks/dispatcher.js";
import { sign, Webhooks } from "../src/webhooks/webhooks.js";
import { fundedWallet, createWallet, resetData, testPool, transfer } from "./helpers.js";
import { startReceiver } from "./receiver.js";

const db = testPool();
const ledger = new Ledger(db);
const webhooks = new Webhooks(db);
let receiver: Awaited<ReturnType<typeof startReceiver>>;

beforeEach(async () => {
  await resetData(db);
  receiver = await startReceiver();
});
afterEach(() => receiver.close());
afterAll(() => db.end());

// Zero backoff so retries are due immediately in tests.
const dispatcher = (opts: DispatcherOptions = {}) =>
  new WebhookDispatcher(db, { baseDelayMs: 0, maxDelayMs: 0, requestTimeoutMs: 1_000, ...opts });

const delivery = async (id = 1) =>
  (await db.query("select * from webhook_deliveries where id = $1", [id])).rows[0];

describe("transactional outbox", () => {
  it("writes exactly one event per posting, and none for a replay", async () => {
    const { world, wallet } = await fundedWallet(ledger, 1_000n);
    await transfer(ledger, wallet, world, 100n, "same-key");
    await transfer(ledger, wallet, world, 100n, "same-key");

    const { rows } = await db.query("select event_type from outbox_events order by id");
    expect(rows.map((r) => r.event_type)).toEqual(["transaction.posted", "transaction.posted"]);
  });

  it("writes no event when the posting fails", async () => {
    const { wallet } = await fundedWallet(ledger, 0n);
    const other = await createWallet(ledger);
    await expect(transfer(ledger, wallet, other, 1n)).rejects.toThrow();
    expect((await db.query("select count(*)::int as n from outbox_events")).rows[0].n).toBe(0);
  });
});

describe("delivery", () => {
  it("delivers a signed event that the receiver can verify", async () => {
    const endpoint = await webhooks.createEndpoint({ url: receiver.url, eventTypes: ["transaction.posted"] });
    await fundedWallet(ledger, 2_500n);

    await dispatcher({ now: () => 1_700_000_000_000 }).runOnce();

    expect(receiver.received).toHaveLength(1);
    const [req] = receiver.received;
    expect(req!.headers["ledger-event-type"]).toBe("transaction.posted");
    expect(req!.headers["ledger-signature"]).toBe(sign(endpoint.secret, req!.body, 1_700_000_000));
    const event = JSON.parse(req!.body);
    expect(event.data.entries.map((e: { amount: string }) => e.amount)).toEqual(["2500", "2500"]);
    expect((await delivery()).status).toBe("succeeded");
  });

  it("only sends to endpoints subscribed to the event type", async () => {
    await webhooks.createEndpoint({ url: receiver.url, eventTypes: ["reconciliation.failed"] });
    await fundedWallet(ledger, 100n);
    await dispatcher().runOnce();
    expect(receiver.received).toHaveLength(0);
  });

  it("retries failures with backoff and succeeds later", async () => {
    await webhooks.createEndpoint({ url: receiver.url, eventTypes: ["transaction.posted"] });
    await fundedWallet(ledger, 100n);
    receiver.respondWith(500, 503);

    const d = dispatcher();
    await d.runOnce();
    expect((await delivery()).status).toBe("pending");
    expect((await delivery()).last_error).toBe("HTTP 500");
    await d.runOnce();
    await d.runOnce();

    const row = await delivery();
    expect(row.status).toBe("succeeded");
    expect(row.attempts).toBe(3);
    expect(receiver.received).toHaveLength(3);
    // Every retry carries the same event id, so receivers can de-duplicate.
    expect(new Set(receiver.received.map((r) => r.headers["ledger-event-id"])).size).toBe(1);
  });

  it("marks a delivery dead after maxAttempts and allows a manual retry", async () => {
    await webhooks.createEndpoint({ url: receiver.url, eventTypes: ["transaction.posted"] });
    await fundedWallet(ledger, 100n);
    receiver.respondWith(500, 500, 500);

    const d = dispatcher({ maxAttempts: 3 });
    for (let i = 0; i < 5; i++) await d.runOnce();
    expect((await delivery()).status).toBe("dead");
    expect(receiver.received).toHaveLength(3);

    await webhooks.retryDelivery("1");
    await d.runOnce();
    expect((await delivery()).status).toBe("succeeded");
  });

  it("treats a slow receiver as a failed attempt", async () => {
    await webhooks.createEndpoint({ url: receiver.url, eventTypes: ["transaction.posted"] });
    await fundedWallet(ledger, 100n);
    receiver.setDelay(300);

    await dispatcher({ requestTimeoutMs: 50 }).runOnce();
    expect((await delivery()).last_error).toBe("timeout");
    expect((await delivery()).status).toBe("pending");
  });

  it("does not send twice when several workers run at once", async () => {
    await webhooks.createEndpoint({ url: receiver.url, eventTypes: ["transaction.posted"] });
    const { world } = await fundedWallet(ledger, 0n);
    const wallets = await Promise.all(Array.from({ length: 30 }, () => createWallet(ledger)));
    for (const w of wallets) await transfer(ledger, world, w, 1n);

    const workers = Array.from({ length: 4 }, () => dispatcher({ batchSize: 5 }));
    for (let round = 0; round < 10; round++) await Promise.all(workers.map((w) => w.runOnce()));

    const ids = receiver.received.map((r) => r.headers["ledger-event-id"]);
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
  });

  it("picks a delivery up again when the worker that claimed it died", async () => {
    await webhooks.createEndpoint({ url: receiver.url, eventTypes: ["transaction.posted"] });
    await fundedWallet(ledger, 100n);

    const crashed = dispatcher();
    await crashed.fanOut();
    expect(await crashed.claim()).toHaveLength(1); // claimed, then the process "dies"

    await dispatcher().deliverDue();
    expect(receiver.received).toHaveLength(0); // still leased

    await db.query("update webhook_deliveries set locked_until = now() - interval '1 second'");
    await dispatcher().deliverDue();
    expect(receiver.received).toHaveLength(1);
    expect((await delivery()).status).toBe("succeeded");
  });
});
