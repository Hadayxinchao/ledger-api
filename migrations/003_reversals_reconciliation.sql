-- Corrections are new transactions that mirror the original, never edits.
-- UNIQUE means a transaction can be reversed at most once.
alter table transactions
  add column reverses_transaction_id uuid unique references transactions (id);

-- History of reconciliation job runs, kept for audit.
create table reconciliation_runs (
  id             uuid primary key default gen_random_uuid(),
  started_at     timestamptz not null,
  finished_at    timestamptz not null default now(),
  ok             boolean not null,
  accounts_checked integer not null,
  -- Per currency: total debits and credits across all entries. They must be equal.
  trial_balance  jsonb not null,
  mismatches     jsonb not null default '[]'::jsonb
);

create index reconciliation_runs_started_at_idx on reconciliation_runs (started_at desc);
