-- Core double-entry ledger.
--
-- Invariants enforced by the database itself (not only by application code):
--   1. Every transaction balances per currency (deferred constraint trigger).
--   2. An entry's currency always matches its account's currency (composite FK).
--   3. Accounts that may not go negative never do (CHECK on the cached balance).
--   4. Transactions and entries are append-only (UPDATE/DELETE are rejected).
--   5. An idempotency key maps to exactly one transaction (UNIQUE).

create type normal_balance as enum ('debit', 'credit');
create type entry_direction as enum ('debit', 'credit');

create table accounts (
  id             uuid primary key default gen_random_uuid(),
  code           text not null unique check (length(code) between 1 and 64),
  name           text not null check (length(name) between 1 and 200),
  currency       char(3) not null check (currency ~ '^[A-Z]{3}$'),
  normal_balance normal_balance not null,
  allow_negative boolean not null default false,
  -- Cached balance in minor units, signed by the account's normal balance.
  -- The entries table is the source of truth; reconciliation checks this cache.
  balance        bigint not null default 0,
  version        bigint not null default 0,
  created_at     timestamptz not null default now(),
  constraint accounts_balance_non_negative check (allow_negative or balance >= 0),
  constraint accounts_id_currency_key unique (id, currency)
);

create table transactions (
  id              uuid primary key default gen_random_uuid(),
  idempotency_key text not null unique check (length(idempotency_key) between 1 and 255),
  -- SHA-256 of the canonical request body; detects a key reused for a different request.
  request_hash    text not null,
  description     text,
  metadata        jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now()
);

create table entries (
  id             bigint generated always as identity primary key,
  transaction_id uuid not null references transactions (id),
  account_id     uuid not null,
  currency       char(3) not null,
  direction      entry_direction not null,
  amount         bigint not null check (amount > 0),
  created_at     timestamptz not null default now(),
  constraint entries_account_currency_fkey
    foreign key (account_id, currency) references accounts (id, currency)
);

create index entries_account_id_id_idx on entries (account_id, id);
create index entries_transaction_id_idx on entries (transaction_id);

-- Invariant 1: checked at COMMIT, after all entries of the transaction are inserted.
create function assert_transaction_balanced() returns trigger
language plpgsql as $$
begin
  if exists (
    select 1
    from entries
    where transaction_id = new.transaction_id
    group by currency
    having sum(case when direction = 'debit' then amount else -amount end) <> 0
  ) then
    raise exception 'transaction % is not balanced', new.transaction_id
      using errcode = 'check_violation';
  end if;
  return null;
end;
$$;

create constraint trigger entries_must_balance
  after insert on entries
  deferrable initially deferred
  for each row execute function assert_transaction_balanced();

-- Invariant 4: history is never rewritten. Corrections are new, reversing transactions.
create function reject_mutation() returns trigger
language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name
    using errcode = 'restrict_violation';
end;
$$;

create trigger transactions_append_only
  before update or delete on transactions
  for each row execute function reject_mutation();

create trigger entries_append_only
  before update or delete on entries
  for each row execute function reject_mutation();
