import { createServer } from "node:http";
import { createPool } from "./db/pool.js";
import { buildApp } from "./http/app.js";
import { createMetrics } from "./observability/metrics.js";
import { flushSentry, initSentry } from "./observability/sentry.js";

initSentry("api");

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const apiKeys = (process.env.API_KEYS ?? "").split(",").map((k) => k.trim()).filter(Boolean);
const db = createPool(url, Number(process.env.DB_POOL_SIZE ?? 10));
const metrics = createMetrics("api");
const app = buildApp(db, {
  apiKeys,
  metrics,
  logger: { level: process.env.LOG_LEVEL ?? "info" },
  // Behind Nginx / the ingress: trust X-Forwarded-For for the client IP in logs.
  trustProxy: true,
});

if (!apiKeys.length) app.log.warn("API_KEYS is empty: authentication is disabled");

// Prometheus scrapes this port inside the cluster. It is never routed through the ingress.
const metricsServer = createServer(async (req, res) => {
  if (req.url !== "/metrics") return void res.writeHead(404).end();
  res.writeHead(200, { "content-type": metrics.registry.contentType }).end(await metrics.registry.metrics());
}).listen(Number(process.env.METRICS_PORT ?? 9091));

const shutdown = async (signal: string) => {
  app.log.info({ signal }, "shutting down");
  metricsServer.close();
  await app.close();
  await db.end();
  await flushSentry();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
