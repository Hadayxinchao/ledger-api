-- Transactional outbox and webhook delivery.
--
-- An event row is written in the same database transaction as the change it describes,
-- so "posted" and "will be announced" can never disagree. A worker then fans each event
-- out to subscribed endpoints and delivers it with retries.

create table outbox_events (
  id            bigint generated always as identity primary key,
  event_type    text not null,
  aggregate_id  uuid not null,
  payload       jsonb not null,
  created_at    timestamptz not null default now(),
  fanned_out_at timestamptz
);

create index outbox_events_pending_idx on outbox_events (id) where fanned_out_at is null;

create table webhook_endpoints (
  id          uuid primary key default gen_random_uuid(),
  url         text not null check (url ~ '^https?://'),
  -- HMAC-SHA256 signing secret. Returned once on creation, never again.
  secret      text not null,
  event_types text[] not null check (cardinality(event_types) > 0),
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

create type delivery_status as enum ('pending', 'succeeded', 'dead');

create table webhook_deliveries (
  id               bigint generated always as identity primary key,
  event_id         bigint not null references outbox_events (id),
  endpoint_id      uuid not null references webhook_endpoints (id),
  status           delivery_status not null default 'pending',
  attempts         integer not null default 0,
  next_attempt_at  timestamptz not null default now(),
  -- Lease: a worker that claims a delivery owns it until this time. If the worker
  -- crashes, the lease expires and another worker picks the delivery up again.
  locked_until     timestamptz,
  last_status_code integer,
  last_error       text,
  delivered_at     timestamptz,
  created_at       timestamptz not null default now(),
  constraint webhook_deliveries_event_endpoint_key unique (event_id, endpoint_id)
);

create index webhook_deliveries_due_idx on webhook_deliveries (next_attempt_at) where status = 'pending';
