import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import type { Db } from "../db/pool.js";

/**
 * Prometheus metrics. Each process (API, worker) owns one registry and serves it on /metrics.
 * Label values are bounded (route templates, outcome enums), never ids or amounts.
 */
export function createMetrics(component: "api" | "worker") {
  const registry = new Registry();
  registry.setDefaultLabels({ component });
  collectDefaultMetrics({ register: registry });

  return {
    registry,
    httpDuration: new Histogram({
      name: "http_request_duration_seconds",
      help: "HTTP request latency by route template and status code",
      labelNames: ["method", "route", "status"] as const,
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
      registers: [registry],
    }),
    postings: new Counter({
      name: "ledger_postings_total",
      help: "Transaction posting attempts by outcome (created, replayed, or the error code)",
      labelNames: ["outcome"] as const,
      registers: [registry],
    }),
    webhookDeliveries: new Counter({
      name: "ledger_webhook_deliveries_total",
      help: "Webhook delivery attempts by outcome",
      labelNames: ["outcome"] as const,
      registers: [registry],
    }),
  };
}

export type Metrics = ReturnType<typeof createMetrics>;

/** Queue depths read from the database at scrape time. Registered by the API only (one scraper target). */
export function registerBacklogGauges(metrics: Metrics, db: Db): void {
  new Gauge({
    name: "ledger_outbox_unprocessed_events",
    help: "Outbox events not yet fanned out to webhook deliveries",
    registers: [metrics.registry],
    async collect() {
      const { rows } = await db.query("select count(*)::int as n from outbox_events where fanned_out_at is null");
      this.set(rows[0].n);
    },
  });
  new Gauge({
    name: "ledger_webhook_deliveries",
    help: "Webhook deliveries by status",
    labelNames: ["status"] as const,
    registers: [metrics.registry],
    async collect() {
      const { rows } = await db.query("select status::text, count(*)::int as n from webhook_deliveries group by status");
      this.reset();
      for (const r of rows) this.set({ status: r.status }, r.n);
    },
  });
  new Gauge({
    name: "ledger_last_reconciliation_ok",
    help: "1 if the most recent reconciliation run passed, 0 if it failed, -1 if none has run",
    registers: [metrics.registry],
    async collect() {
      const { rows } = await db.query("select ok from reconciliation_runs order by started_at desc limit 1");
      this.set(rows[0] ? (rows[0].ok ? 1 : 0) : -1);
    },
  });
}
