# Ledger API

A multi-currency, double-entry ledger service, built the way a payments or settlement platform needs one: every posting is balanced, idempotent, and safe under concurrent writes. Partners are notified through signed webhooks that cannot be lost, and the books are reconciled every night. The whole thing deploys to Kubernetes through GitOps with metrics, logs, alerts and error tracking.

**Stack:** Node.js 24, TypeScript, Fastify 5, PostgreSQL 16, Zod, Vitest · Docker, Nginx, GitHub Actions · k3s, Argo CD, Kustomize · Prometheus, Grafana, Loki, Alloy, Sentry · MCP

```
                         ┌──────────── PostgreSQL ────────────┐
 client ─► Nginx / ─► API ×N ─┤ accounts · transactions · entries    │◄── reconcile CronJob (nightly)
         ingress-nginx   │   │ outbox_events · webhook_deliveries │
 (rate limits,           │   └──────────────▲─────────────────────┘
  request ids)           │                  │ SKIP LOCKED + lease
                         │            webhook worker ×N ─► partner endpoints (HMAC-signed, retried)
 Claude ─► MCP server ───┘ (read-only)
```

## What it guarantees

| Guarantee | How | Proved by |
|---|---|---|
| Debits equal credits in every currency | Service validation and a deferred constraint trigger checked at `COMMIT` | `ledger.test.ts` → "deferred trigger rejects unbalanced entries" |
| No double posting on client retries | `Idempotency-Key` with `UNIQUE` and a request hash ([ADR 0003](docs/adr/0003-idempotency-keys.md)) | 20 identical concurrent requests produce 1 posting |
| No overdraft under concurrency | `SELECT … FOR UPDATE` in id order ([ADR 0002](docs/adr/0002-concurrency-row-locks-in-id-order.md)) and a `CHECK` constraint | 50 concurrent withdrawals: exactly the 10 affordable ones succeed |
| No deadlocks between opposite transfers | Global lock order and bounded retry on `40P01` | 40 interleaved A→B / B→A transfers |
| History cannot be rewritten | Append-only triggers. Corrections are reversals, at most one per transaction | `UPDATE`/`DELETE` rejected; 10 concurrent reversals → 1 succeeds |
| Webhooks are never lost or sent twice by two workers | Transactional outbox, `SKIP LOCKED` claims with a lease ([ADR 0004](docs/adr/0004-transactional-outbox-webhooks.md)) | 4 workers × 30 events → 30 unique deliveries; expired lease is re-delivered |
| Cached balances never drift silently | Same-transaction updates and a nightly reconciliation that alerts ([ADR 0001](docs/adr/0001-double-entry-with-cached-balances.md)) | Tampered balance → run fails and emits `reconciliation.failed` |

Removing `FOR UPDATE` from the posting path makes the concurrency tests fail, so the tests check the real mechanism.

Amounts are integers in minor units (cents), sent as JSON strings, so nothing is lost to floating point or to JavaScript's 2^53 limit.

## API

All endpoints except `/health` need `Authorization: Bearer <API key>` when `API_KEYS` is set.

| Method | Path | Notes |
|---|---|---|
| `POST` | `/accounts` | `{ code, name, currency, normalBalance: "debit" \| "credit", allowNegative? }` |
| `GET` | `/accounts?codePrefix=&limit=` | Search by code |
| `GET` | `/accounts/:id` | Balance in minor units, as a string |
| `GET` | `/accounts/:id/entries?limit=&before=` | Newest first, keyset pagination |
| `POST` | `/transactions` | Requires `Idempotency-Key`. `201` when created, `200` with `Idempotent-Replayed: true` on replay |
| `GET` | `/transactions/:id` | Transaction and its entries |
| `POST` | `/transactions/:id/reversal` | Requires `Idempotency-Key`. Mirror-image transaction, at most once |
| `GET` | `/reconciliation` | Live check: cached balances and per-currency trial balance |
| `GET`/`POST` | `/reconciliation/runs` | History of nightly runs / run one now |
| `POST`/`GET` | `/webhook-endpoints` | Subscribe a URL to `transaction.posted` and/or `reconciliation.failed`. The signing secret is returned once |
| `GET` | `/webhook-deliveries?status=` | Delivery status: `pending`, `succeeded` or `dead` |
| `POST` | `/webhook-deliveries/:id/retry` | Re-queue a dead delivery |
| `GET` | `/health` | Checks the database connection |

Errors use one shape, `{ "error": { "code", "message", "details" } }`: `400 validation_failed`, `401 unauthorized`, `404 not_found`, `409 idempotency_key_reused | duplicate_account_code | invalid_state`, `422 unbalanced_transaction | currency_mismatch | insufficient_funds`.

Example: convert 100.00 USD to 92.00 EUR through FX clearing accounts. Each currency balances on its own.

```bash
curl -X POST localhost:3000/transactions \
  -H 'authorization: Bearer dev-key' \
  -H 'content-type: application/json' \
  -H 'idempotency-key: fx-2026-12-11-0001' \
  -d '{
    "description": "Convert 100.00 USD to 92.00 EUR",
    "metadata": { "rate": "0.92" },
    "entries": [
      { "accountId": "<usd-wallet>", "currency": "USD", "direction": "debit",  "amount": "10000" },
      { "accountId": "<usd-fx>",     "currency": "USD", "direction": "credit", "amount": "10000" },
      { "accountId": "<eur-fx>",     "currency": "EUR", "direction": "debit",  "amount": "9200" },
      { "accountId": "<eur-wallet>", "currency": "EUR", "direction": "credit", "amount": "9200" }
    ]
  }'
```

### Webhooks

Each delivery is a `POST` with this body: `{ id, type, createdAt, data }`. It carries these headers:

- `Ledger-Event-Id`: the same on every retry. De-duplicate on it, because delivery is at-least-once.
- `Ledger-Signature: t=<unix>,v1=<hex>`: HMAC-SHA256 of `"<t>.<raw body>"` with the endpoint secret. Reject stale `t`.

Failed deliveries are retried with exponential backoff and full jitter (5 s doubling, capped at 6 h). After 8 attempts a delivery is marked `dead`.

## Running locally

**With Docker Compose** (Postgres, migrations, API, worker and Nginx on :8080):

```bash
docker compose up --build
curl -H 'authorization: Bearer dev-key' localhost:8080/health
```

**Without Docker** (Node.js 22+ and a local PostgreSQL 14+):

```bash
npm install
createdb ledger_dev && createdb ledger_test
cp .env.example .env && export $(grep -v '^#' .env | xargs)
npm run migrate
npm run dev            # API on :3000, metrics on :9091
npm run worker         # webhook worker (another terminal)
npm test               # 40 integration tests against ledger_test
```

Other scripts: `npm run reconcile` (one reconciliation run), `npm run typecheck`, `npm run check:manifests`, `npm run mcp`.

## Deployment (k3s + Argo CD)

`deploy/k8s` holds a Kustomize base and a `dev` overlay, and `deploy/argocd` holds an app-of-apps. Together they install ingress-nginx, kube-prometheus-stack, Loki, Alloy and the ledger itself. CI builds the image, then **commits the new tag to Git**. Argo CD does the rollout; CI never touches the cluster. Migrations run as an Argo CD Sync hook in wave 1, after Postgres and config and before the Deployments, so a failed migration stops the rollout.

Pods run under the `restricted` Pod Security Standard: non-root, read-only root filesystem, all capabilities dropped. NetworkPolicies let only the ingress controller reach the API port and only Prometheus reach the metrics port. Metrics live on a separate port that the ingress never routes to.

Step-by-step guide, alert list and rollback: **[docs/deploy-k3s.md](docs/deploy-k3s.md)**.

## Observability

- **Metrics** (`:9091/metrics`, Prometheus): request latency by route template, posting outcomes by error code, outbox backlog, webhook deliveries by status, and last reconciliation result. Label values are bounded: no ids, no amounts.
- **Logs:** JSON to stdout from the API (pino), worker, jobs and Nginx, collected into Loki by Alloy. Nginx sets an `X-Request-ID`, which the API uses as its request id.
- **Alerts:** reconciliation failure, failed nightly job, 5xx rate, slow postings (p99), outbox backlog, and dead webhooks.
- **Dashboard:** a Grafana "Ledger API" dashboard, provisioned from `deploy/k8s/base/dashboards/ledger.json`.
- **Errors:** Sentry when `SENTRY_DSN` is set. Request bodies, headers and cookies are never sent.

## MCP server (for AI assistants)

`src/mcp/server.ts` exposes six **read-only** tools over the HTTP API: `find_accounts`, `get_account`, `list_account_entries`, `get_transaction`, `reconciliation_status` and `list_webhook_deliveries`. An assistant can then answer questions like "why did this wallet drop yesterday?" from real data. It has no tool that moves money. Writes stay behind the API and its own auth.

```bash
npm run build
claude mcp add ledger -e LEDGER_API_URL=http://localhost:3000 -e LEDGER_API_KEY=dev-key -- node dist/mcp/server.js
```

## Project layout

```
migrations/              SQL: schema, constraints, triggers, outbox, reconciliation runs
src/ledger/              posting, locking, idempotency, reversals, reconciliation queries
src/webhooks/            endpoints, outbox fan-out, delivery with lease/backoff/signatures
src/jobs/reconcile.ts    nightly reconciliation (CLI for the CronJob)
src/http/                Fastify routes, Zod validation, auth, error mapping
src/observability/       Prometheus metrics, Sentry
src/mcp/                 read-only MCP server
src/server.ts, worker.ts process entry points with graceful shutdown
test/                    integration tests against real PostgreSQL
deploy/nginx/            reverse proxy config for Compose
deploy/k8s/              Kustomize base + dev overlay, alerts, Grafana dashboard
deploy/argocd/           app-of-apps: platform add-ons and the ledger
docs/adr/                architecture decision records
```

## Known limits and next steps

- Delivery is at-least-once, and per-endpoint ordering is not guaranteed (see ADR 0004).
- Webhook URLs are not yet checked against private address ranges (SSRF). This must be fixed before letting untrusted users register endpoints.
- API keys are static bearer tokens. Per-client keys with scopes, or mTLS, would be the next step.
- A single hot account serialises on its row lock. Shard it, or batch its postings, if that becomes the bottleneck.
- The Docker Compose stack has been run end to end: Nginx rate limiting (80 parallel writes → 21 accepted, 59 × 429, reads unaffected), signed webhook delivery to a real receiver, outbox drained to zero, reconciliation job, non-root image (89 MB), graceful worker shutdown. The k3s and Argo CD setup has also been bootstrapped end to end on k3s (k3d): all applications Synced / Healthy, API checks through ingress-nginx, Prometheus targets and alerts, Grafana dashboard and Loki logs. That run found and fixed three issues; see [docs/deploy-k3s.md](docs/deploy-k3s.md#what-a-real-run-showed).
