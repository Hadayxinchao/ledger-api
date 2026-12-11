# ADR 0004: Transactional outbox for webhooks

- Status: accepted
- Date: 2026-12-11

## Context

Partners need to know when a transaction posts. Sending the HTTP call inside the posting request is wrong in both directions: if the call succeeds and the database commit fails, the partner hears about money that never moved. If the commit succeeds and the call fails, they never hear about money that did move.

## Options

1. **Send inline after commit.** Loses events whenever the process dies between commit and send.
2. **A message broker (Kafka, SQS)** written after commit. Same dual-write problem, plus another system to run.
3. **Transactional outbox:** write the event to an `outbox_events` table in the same database transaction as the entries. A separate worker delivers it.

## Decision

Option 3.

- `transaction.posted` is inserted into `outbox_events` inside `postTransaction`. It commits or rolls back with the posting. Replays and failed postings write nothing.
- The worker (`src/worker.ts`) runs two steps in a loop:
  - **Fan-out:** for each new event, one `webhook_deliveries` row per active endpoint subscribed to that event type. Endpoints created later do not receive older events.
  - **Delivery:** claims due rows with `FOR UPDATE SKIP LOCKED` and sets a **lease** (`locked_until`). The HTTP call happens outside any database transaction, so a slow receiver never holds locks. If a worker dies mid-send, the lease expires and another worker retries.
- **Retries:** exponential backoff with full jitter (5 s doubling, capped at 6 h). After 8 attempts the delivery is `dead` and can be re-queued with `POST /webhook-deliveries/:id/retry`.
- **Security:** every request carries `Ledger-Signature: t=<unix>,v1=<HMAC-SHA256(secret, "t.body")>`. The secret is shown once, at creation. Receivers should reject timestamps older than a few minutes.

## Consequences

- Delivery is **at-least-once**. A receiver can see the same event twice, for example when it processed the request but the response timed out. Every attempt sends the same `Ledger-Event-Id`, so receivers de-duplicate on it.
- Events for one endpoint are not strictly ordered across retries. Receivers that need ordering should re-read the transaction from the API.
- Several worker replicas can run safely. `test/webhooks.test.ts` runs 4 workers over 30 events and asserts 30 unique deliveries. It also checks that an expired lease is picked up again.
- Not done yet: endpoint URLs are not checked against private address ranges. Before exposing endpoint registration to untrusted users, add an egress allowlist or SSRF guard.
