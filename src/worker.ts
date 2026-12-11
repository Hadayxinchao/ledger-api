import { setTimeout as sleep } from "node:timers/promises";
import { createPool } from "./db/pool.js";
import { WebhookDispatcher } from "./webhooks/dispatcher.js";

/**
 * Webhook worker. Safe to run several replicas: deliveries are claimed with
 * FOR UPDATE SKIP LOCKED and a lease, so no two workers send the same delivery.
 */
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const pollMs = Number(process.env.WORKER_POLL_MS ?? 1000);
const db = createPool(url, Number(process.env.DB_POOL_SIZE ?? 5));
const log = (level: string, msg: string, extra: object = {}) =>
  console.log(JSON.stringify({ level, time: new Date().toISOString(), component: "webhook-worker", msg, ...extra }));

const dispatcher = new WebhookDispatcher(db, {
  onResult: (r) => log(r.outcome === "succeeded" ? "info" : "warn", "webhook delivery", r),
});

let stopping = false;
const stop = (signal: string) => {
  log("info", "stopping after the current cycle", { signal });
  stopping = true;
};
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

log("info", "started", { pollMs });
while (!stopping) {
  try {
    const { fannedOut, delivered } = await dispatcher.runOnce();
    // Keep draining while there is work; sleep only when idle.
    if (fannedOut === 0 && delivered === 0) await sleep(pollMs);
  } catch (err) {
    log("error", "cycle failed", { error: String(err) });
    await sleep(pollMs * 5);
  }
}
await db.end();
log("info", "stopped");
