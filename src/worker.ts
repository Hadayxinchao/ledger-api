import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { createPool } from "./db/pool.js";
import { createMetrics } from "./observability/metrics.js";
import { flushSentry, initSentry, reportError } from "./observability/sentry.js";
import { WebhookDispatcher } from "./webhooks/dispatcher.js";

/**
 * Webhook worker. Safe to run several replicas: deliveries are claimed with
 * FOR UPDATE SKIP LOCKED and a lease, so no two workers send the same delivery.
 */
initSentry("worker");

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const pollMs = Number(process.env.WORKER_POLL_MS ?? 1000);
const db = createPool(url, Number(process.env.DB_POOL_SIZE ?? 5));
const metrics = createMetrics("worker");
const log = (level: string, msg: string, extra: object = {}) =>
  console.log(JSON.stringify({ level, time: new Date().toISOString(), component: "webhook-worker", msg, ...extra }));

const dispatcher = new WebhookDispatcher(db, {
  onResult: (r) => {
    metrics.webhookDeliveries.inc({ outcome: r.outcome });
    log(r.outcome === "succeeded" ? "info" : "warn", "webhook delivery", r);
  },
});

// /metrics for Prometheus and /health for the liveness probe. The loop updates lastCycleAt,
// so a worker stuck in a cycle fails its probe and gets restarted.
let lastCycleAt = Date.now();
const probe = createServer(async (req, res) => {
  if (req.url === "/metrics") {
    res.writeHead(200, { "content-type": metrics.registry.contentType }).end(await metrics.registry.metrics());
  } else if (req.url === "/health") {
    const healthy = Date.now() - lastCycleAt < Math.max(60_000, pollMs * 10);
    res.writeHead(healthy ? 200 : 503).end(healthy ? "ok" : "stalled");
  } else {
    res.writeHead(404).end();
  }
});
probe.listen(Number(process.env.WORKER_METRICS_PORT ?? 9091));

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
    lastCycleAt = Date.now();
    // Keep draining while there is work; sleep only when idle.
    if (fannedOut === 0 && delivered === 0) await sleep(pollMs);
  } catch (err) {
    log("error", "cycle failed", { error: String(err) });
    reportError(err);
    await sleep(pollMs * 5);
  }
}
probe.close();
await db.end();
await flushSentry();
log("info", "stopped");
