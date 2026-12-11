import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { z } from "zod";
import type { Db } from "../db/pool.js";
import { LedgerError } from "../ledger/errors.js";
import { listReconciliationRuns, runReconciliation } from "../jobs/reconcile.js";
import { Ledger } from "../ledger/ledger.js";
import { EVENT_TYPES, Webhooks } from "../webhooks/webhooks.js";
import { createMetrics, registerBacklogGauges, type Metrics } from "../observability/metrics.js";
import { reportError } from "../observability/sentry.js";
import { requireApiKey } from "./auth.js";

const PUBLIC_PATHS = new Set(["/health"]);

const uuid = z.uuid();
const currency = z.string().regex(/^[A-Z]{3}$/, "ISO 4217 code, e.g. USD");
// Minor units as a string: JSON numbers lose precision past 2^53. 18 digits fits in a bigint.
const amount = z.string().regex(/^[1-9]\d{0,17}$/, "positive integer in minor units, as a string");
const direction = z.enum(["debit", "credit"]);

const createAccountBody = z.object({
  code: z.string().min(1).max(64),
  name: z.string().min(1).max(200),
  currency,
  normalBalance: direction,
  allowNegative: z.boolean().optional(),
});

const postTransactionBody = z.object({
  description: z.string().max(500).nullish(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  entries: z
    .array(z.object({ accountId: uuid, currency, direction, amount }))
    .min(2)
    .max(100),
});

const idempotencyKey = z.string().min(1).max(255);
const idParams = z.object({ id: uuid });
const entriesQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.string().regex(/^\d{1,19}$/).optional(),
});

const createEndpointBody = z.object({
  url: z.url({ protocol: /^https?$/ }),
  eventTypes: z.array(z.enum(EVENT_TYPES)).min(1),
});
const deliveriesQuery = z.object({
  status: z.enum(["pending", "succeeded", "dead"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new LedgerError(
      "validation_failed",
      "request is invalid",
      result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    );
  }
  return result.data;
}

export interface AppOptions extends FastifyServerOptions {
  /** Bearer tokens accepted by the API. Empty or unset disables auth (local development only). */
  apiKeys?: string[];
  /** Served on a separate, cluster-internal port by server.ts, never through the public ingress. */
  metrics?: Metrics;
}

export function buildApp(
  db: Db,
  { apiKeys = [], metrics = createMetrics("api"), ...fastifyOpts }: AppOptions = {},
): FastifyInstance {
  const app = Fastify({ requestIdHeader: "x-request-id", ...fastifyOpts });
  if (apiKeys.length) app.addHook("onRequest", requireApiKey(apiKeys, PUBLIC_PATHS));
  const ledger = new Ledger(db);
  const webhooks = new Webhooks(db);
  registerBacklogGauges(metrics, db);

  app.addHook("onResponse", async (req, reply) => {
    // Route template (e.g. /accounts/:id), not the raw URL, to keep label cardinality bounded.
    const route = req.routeOptions.url ?? "unmatched";
    metrics.httpDuration.observe(
      { method: req.method, route, status: String(reply.statusCode) },
      reply.elapsedTime / 1000,
    );
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof LedgerError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.status(status).send({ error: { code: "bad_request", message: (err as Error).message } });
    }
    req.log.error({ err }, "unhandled error");
    reportError(err, { requestId: req.id, route: req.routeOptions.url });
    return reply.status(500).send({ error: { code: "internal", message: "internal server error" } });
  });

  app.get("/health", async () => {
    await db.query("select 1");
    return { status: "ok" };
  });

  app.post("/accounts", async (req, reply) => {
    const body = parse(createAccountBody, req.body);
    return reply.status(201).send(await ledger.createAccount(body));
  });

  app.get("/accounts", async (req) => {
    const query = parse(
      z.object({
        codePrefix: z.string().min(1).max(64).optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
      req.query,
    );
    return { accounts: await ledger.listAccounts(query) };
  });

  app.get("/accounts/:id", async (req) => {
    const { id } = parse(idParams, req.params);
    return ledger.getAccount(id);
  });

  app.get("/accounts/:id/entries", async (req) => {
    const { id } = parse(idParams, req.params);
    const query = parse(entriesQuery, req.query);
    return ledger.listEntries(id, query);
  });

  app.post("/transactions", async (req, reply) => {
    const key = parse(idempotencyKey, req.headers["idempotency-key"]);
    const body = parse(postTransactionBody, req.body);
    const { transaction, replayed } = await ledger
      .postTransaction({
        idempotencyKey: key,
        description: body.description ?? null,
        metadata: body.metadata ?? {},
        entries: body.entries.map((e) => ({ ...e, amount: BigInt(e.amount) })),
      })
      .catch((err) => {
        metrics.postings.inc({ outcome: err instanceof LedgerError ? err.code : "error" });
        throw err;
      });
    metrics.postings.inc({ outcome: replayed ? "replayed" : "created" });
    if (replayed) reply.header("idempotent-replayed", "true");
    return reply.status(replayed ? 200 : 201).send(transaction);
  });

  app.get("/transactions/:id", async (req) => {
    const { id } = parse(idParams, req.params);
    return ledger.getTransaction(id);
  });

  app.post("/transactions/:id/reversal", async (req, reply) => {
    const { id } = parse(idParams, req.params);
    const key = parse(idempotencyKey, req.headers["idempotency-key"]);
    const body = parse(z.object({ description: z.string().max(500).nullish() }).optional(), req.body) ?? {};
    const { transaction, replayed } = await ledger.reverseTransaction({
      transactionId: id,
      idempotencyKey: key,
      description: body.description ?? null,
    });
    if (replayed) reply.header("idempotent-replayed", "true");
    return reply.status(replayed ? 200 : 201).send(transaction);
  });

  app.get("/reconciliation", async () => {
    const mismatches = await ledger.reconcile();
    const trialBalance = await ledger.trialBalance();
    return { ok: mismatches.length === 0 && trialBalance.every((l) => l.balanced), mismatches, trialBalance };
  });

  app.get("/reconciliation/runs", async (req) => {
    const { limit } = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }), req.query);
    return { runs: await listReconciliationRuns(db, limit) };
  });

  app.post("/reconciliation/runs", async (_req, reply) => reply.status(201).send(await runReconciliation(db)));

  app.post("/webhook-endpoints", async (req, reply) => {
    const body = parse(createEndpointBody, req.body);
    return reply.status(201).send(await webhooks.createEndpoint(body));
  });

  app.get("/webhook-endpoints", async () => ({ endpoints: await webhooks.listEndpoints() }));

  app.get("/webhook-deliveries", async (req) => {
    const query = parse(deliveriesQuery, req.query);
    return { deliveries: await webhooks.listDeliveries(query) };
  });

  app.post("/webhook-deliveries/:id/retry", async (req) => {
    const { id } = parse(z.object({ id: z.string().regex(/^\d{1,19}$/) }), req.params);
    return webhooks.retryDelivery(id);
  });

  return app;
}
