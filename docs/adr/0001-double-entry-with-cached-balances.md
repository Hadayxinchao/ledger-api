# ADR 0001: Double-entry entries as the source of truth, with cached balances

- Status: accepted
- Date: 2026-12-11

## Context

A settlement ledger has to answer two questions quickly and correctly: "what is this account's balance right now?" and "how did it get there?". Money must never be created or destroyed by a bug, and history must be auditable.

## Options

1. **Balance column only.** Fast reads, but no audit trail, and a bad update silently loses money.
2. **Entries only, balance computed with `SUM()` on read.** Always correct, but reads get slower as history grows, and funds checks need a `SUM` under lock on every write.
3. **Entries as the source of truth plus a cached `balance` on the account row**, updated in the same database transaction as the entries.

## Decision

Option 3.

- `entries` is append-only (triggers reject `UPDATE`/`DELETE`). A correction is a new reversing transaction.
- `accounts.balance` is a cache, updated in the same transaction while the account row is locked.
- `GET /reconciliation` compares every cached balance with the sum of its entries. It should always return an empty list. A scheduled job will run it nightly and alert on any mismatch.

## Consequences

- Balance reads are a primary-key lookup.
- The account row lock is also the natural place to check funds (see ADR 0002).
- There are now two representations of a balance. The trade-off is accepted because reconciliation can detect drift, and both are written in one transaction, so they cannot diverge unless something bypasses the service.
- Invariants are enforced in the database as well as in code: balanced transactions (deferred constraint trigger), entry currency equals account currency (composite foreign key), and no negative balance where disallowed (`CHECK`). A bug in the service, or a manual SQL fix, cannot break them.
