# ADR 0003: Idempotency keys stored on the transaction

- Status: accepted
- Date: 2026-12-11

## Context

Clients retry on timeouts. A retried payment must not be posted twice, and a client that reuses a key by mistake for a different payment must be told, not silently given the old result.

## Decision

- `POST /transactions` requires an `Idempotency-Key` header.
- The key is `UNIQUE` on `transactions`, together with a SHA-256 hash of the canonical (key-sorted) request body.
- The first step of a posting is `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING`. A concurrent request with the same key blocks on that insert until the first request commits or rolls back. It then either:
  - finds a committed transaction with the same hash and returns it with `200` and `Idempotent-Replayed: true`, or
  - finds a different hash and returns `409 idempotency_key_reused`.
- Failed postings (such as insufficient funds) roll back entirely, including the key, so the client can retry with the same key once the cause is fixed.

## Alternatives considered

- **A separate `idempotency_keys` table that also stores error responses** (the Stripe model). It replays failures too, but adds a table and cleanup. This can be added later if clients need failures to be replayed.
- **Redis `SETNX` in front of the database.** It adds a second system that can disagree with the database after a crash. Keeping the key in the same transaction as the entries makes "posted" and "key used" atomic.

## Consequences

- Keys are kept forever, alongside the transactions they created. That is fine at this scale and useful for audit.
- `test/ledger.test.ts` sends the same request 20 times concurrently and asserts exactly one posting.
