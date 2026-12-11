# ADR 0002: Pessimistic row locks, taken in id order

- Status: accepted
- Date: 2026-12-11

## Context

Many requests can debit the same wallet at once. Without coordination, two requests can both read a balance of 100, both decide 100 is available, and overdraw the account. Transfers in opposite directions (A→B and B→A) can also deadlock if each locks its own source first.

## Options

1. **`SERIALIZABLE` isolation with retries.** Correct, but under contention on a hot wallet most attempts abort and retry, which wastes work and adds tail latency.
2. **Optimistic locking with `version`.** Same retry storm on hot accounts, and every caller needs retry logic.
3. **`SELECT ... FOR UPDATE` on the touched accounts at `READ COMMITTED`**, always locking in ascending id order.

## Decision

Option 3. Requests for the same account queue on the row lock instead of failing. Locking in a single global order (by id) removes the lock-order inversion that causes deadlocks. As a safety net, `withTransaction` retries deadlock (`40P01`) and serialization (`40001`) errors up to three times.

## Consequences

- Throughput on a single hot account is bounded by how fast one transaction can commit. That is acceptable for wallets. If a platform-wide fee or omnibus account becomes a bottleneck, the next step is to shard it into sub-accounts or batch its postings.
- `test/ledger.test.ts` proves the behaviour: 50 concurrent withdrawals from a wallet that can afford 10 produce exactly 10 successes, and 40 opposite-direction transfers finish without deadlock. Removing `FOR UPDATE` makes both tests fail.
