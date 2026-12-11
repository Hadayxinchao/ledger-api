# Ledger API

A multi-currency, double-entry ledger service, built the way a payments or settlement platform needs one: every posting is balanced, idempotent, and safe under concurrent writes. The database enforces the invariants too, not only the application code.

**Stack:** Node.js 24, TypeScript, Fastify 5, PostgreSQL 16, Zod, Vitest.

## What it guarantees

| Guarantee | How | Proved by |
|---|---|---|
| Debits equal credits in every currency | Validation in the service and a deferred constraint trigger checked at `COMMIT` | `ledger.test.ts` → "deferred trigger rejects unbalanced entries" |
| No double posting on client retries | `Idempotency-Key` with `UNIQUE` and a request hash ([ADR 0003](docs/adr/0003-idempotency-keys.md)) | 20 identical concurrent requests produce one posting |
| No overdraft under concurrency | `SELECT … FOR UPDATE` in id order ([ADR 0002](docs/adr/0002-concurrency-row-locks-in-id-order.md)) and a `CHECK` constraint | 50 concurrent withdrawals: exactly 10 of 10 affordable succeed |
| No deadlocks between opposite transfers | Global lock order and bounded retry on `40P01` | 40 interleaved A→B / B→A transfers |
| History cannot be rewritten | Append-only triggers on `entries` and `transactions` | `UPDATE`/`DELETE` are rejected |
| Cached balances never drift | Same-transaction updates and `GET /reconciliation` ([ADR 0001](docs/adr/0001-double-entry-with-cached-balances.md)) | Reconciliation is empty after every concurrency test |

Amounts are integers in minor units (cents), sent as JSON strings, so nothing is lost to floating point or to JavaScript's 2^53 limit.

## API

| Method | Path | Notes |
|---|---|---|
| `POST` | `/accounts` | `{ code, name, currency, normalBalance: "debit" \| "credit", allowNegative? }` |
| `GET` | `/accounts/:id` | Balance in minor units, as a string |
| `GET` | `/accounts/:id/entries?limit=&before=` | Newest first, keyset pagination |
| `POST` | `/transactions` | Requires the `Idempotency-Key` header. `201` when created, `200` with `Idempotent-Replayed: true` on replay |
| `GET` | `/transactions/:id` | Transaction and its entries |
| `GET` | `/reconciliation` | `{ ok, mismatches[] }` |
| `GET` | `/health` | Checks the database connection |

Errors use one shape, `{ "error": { "code", "message", "details" } }`: `400 validation_failed`, `404 not_found`, `409 idempotency_key_reused | duplicate_account_code`, `422 unbalanced_transaction | currency_mismatch | insufficient_funds`.

Example: convert 100.00 USD to 92.00 EUR through FX clearing accounts. Each currency balances on its own.

```bash
curl -X POST localhost:3000/transactions \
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

## Running locally

Requires Node.js 22 or later and PostgreSQL 14 or later.

```bash
npm install
createdb ledger_dev && createdb ledger_test
cp .env.example .env          # adjust DATABASE_URL if you don't use the local socket
export $(grep -v '^#' .env | xargs)
npm run migrate
npm run dev                   # http://localhost:3000
npm test                      # runs against ledger_test (refuses any DB without "test" in its name)
```

## Project layout

```
migrations/          SQL migrations: schema, constraints, triggers
src/db/              connection pool, transaction helper with deadlock retry, migration runner
src/ledger/          domain: posting, locking, idempotency, reconciliation
src/http/app.ts      Fastify routes, Zod validation, error mapping
test/                integration tests against real PostgreSQL
docs/adr/            architecture decision records
```

## Roadmap

- [x] Ledger core: balanced, idempotent, concurrency-safe postings
- [ ] Transactional outbox and webhooks with retry and backoff
- [ ] Nightly reconciliation job, plus a reversal endpoint for corrections
- [ ] Docker image, Nginx reverse proxy with rate limiting, GitHub Actions CI
- [ ] k3s deployment managed by Argo CD (GitOps), with Sentry, Loki and Grafana
- [ ] Read-only MCP server so an AI assistant can query balances and transactions
