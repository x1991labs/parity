-- x1991 Labs shared platform schema.
--
-- Reused by every x1991 product: a display mirror of Clerk organisations,
-- users and memberships, billing customers, one subscription per
-- (organisation, product), webhook idempotency and the transactional email
-- outbox. Identity itself lives in Clerk; no credentials are stored here.
--
-- Nothing is created in `public` (exposed by the Supabase Data API).
-- Timestamps are `bigint` milliseconds since the Unix epoch, everywhere.
--
-- Safe to apply with any tool and safe to re-apply: every statement is
-- idempotent and the file records itself in x1991.schema_migrations.

create schema if not exists x1991;

create table if not exists x1991.schema_migrations (
  name       text primary key,
  applied_at timestamptz not null default now()
);

-- ---- identity mirror --------------------------------------------------------

-- id = Clerk organisation id (org_...). Soft-deleted when Clerk deletes it.
create table if not exists x1991.organizations (
  id         text primary key,
  slug       text not null,
  name       text not null,
  created_at bigint not null,
  updated_at bigint not null,
  deleted_at bigint
);
create index if not exists organizations_slug_idx on x1991.organizations (slug);

-- id = Clerk user id (user_...). Display mirror for audit trails and email.
create table if not exists x1991.users (
  id         text primary key,
  email      text not null default '',
  name       text not null default '',
  created_at bigint not null,
  updated_at bigint not null
);

-- Members seen in an organisation (from sessions and Clerk webhooks) with
-- their Clerk role. Clerk stays the source of truth; this is only a mirror
-- used to list people and count seats.
create table if not exists x1991.memberships (
  org_id     text not null references x1991.organizations (id) on delete cascade,
  user_id    text not null references x1991.users (id) on delete cascade,
  role       text not null,
  created_at bigint not null,
  updated_at bigint not null,
  primary key (org_id, user_id)
);
create index if not exists memberships_user_id_idx on x1991.memberships (user_id);

-- ---- billing ----------------------------------------------------------------

-- One provider customer per organisation, shared by all products.
create table if not exists x1991.billing_customers (
  org_id               text not null references x1991.organizations (id) on delete cascade,
  provider             text not null,
  provider_customer_id text not null,
  created_at           bigint not null,
  primary key (org_id, provider),
  constraint billing_customers_provider_customer_key unique (provider, provider_customer_id)
);

-- One subscription per (organisation, product). Plan names are the product's.
create table if not exists x1991.subscriptions (
  org_id                   text not null references x1991.organizations (id) on delete cascade,
  product                  text not null,
  plan                     text not null,
  status                   text,
  seats                    integer,
  provider                 text,
  provider_subscription_id text,
  current_period_end       bigint,
  cancel_at_period_end     boolean not null default false,
  -- Timestamp of the newest provider event applied (out-of-order protection).
  last_event_at            bigint not null default 0,
  created_at               bigint not null,
  updated_at               bigint not null,
  primary key (org_id, product)
);
create index if not exists subscriptions_provider_subscription_idx
  on x1991.subscriptions (provider, provider_subscription_id);

-- ---- webhooks ---------------------------------------------------------------

-- Processed webhook deliveries (Stripe, Clerk, Resend): idempotency.
create table if not exists x1991.webhook_events (
  provider    text not null,
  event_id    text not null,
  type        text not null default '',
  received_at bigint not null,
  primary key (provider, event_id)
);
create index if not exists webhook_events_received_at_idx on x1991.webhook_events (received_at);

-- ---- email outbox -----------------------------------------------------------

create table if not exists x1991.email_outbox (
  id                  text primary key,
  product             text not null,
  template            text not null,
  to_email            text not null,
  payload             jsonb not null default '{}'::jsonb,
  idempotency_key     text not null,
  status              text not null default 'queued'
    check (status in ('queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'failed')),
  attempts            integer not null default 0,
  next_attempt_at     bigint not null,
  provider            text,
  provider_message_id text,
  last_error          text,
  created_at          bigint not null,
  updated_at          bigint not null,
  constraint email_outbox_idempotency_key_key unique (idempotency_key)
);
create index if not exists email_outbox_due_idx on x1991.email_outbox (product, next_attempt_at)
  where status in ('queued', 'sending');
create index if not exists email_outbox_provider_message_idx on x1991.email_outbox (provider_message_id);

-- ---- lock the schema away from the Supabase Data API ---------------------------
--
-- Row level security on every table with NO policies: `anon` and
-- `authenticated` can read or write nothing even if the schema were exposed.
-- The application connects as a privileged server role; tenancy is enforced in
-- application code. This is a backstop, not the tenancy mechanism.

do $$
declare
  t record;
  r text;
begin
  for t in select tablename from pg_tables where schemaname = 'x1991' loop
    execute format('alter table x1991.%I enable row level security', t.tablename);
  end loop;
  -- Supabase API roles. Guarded: they do not exist on plain Postgres / PGlite.
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on schema x1991 from %I', r);
      execute format('revoke all on all tables in schema x1991 from %I', r);
      execute format('revoke all on all sequences in schema x1991 from %I', r);
      execute format('revoke all on all functions in schema x1991 from %I', r);
      execute format('alter default privileges in schema x1991 revoke all on tables from %I', r);
      execute format('alter default privileges in schema x1991 revoke all on sequences from %I', r);
      execute format('alter default privileges in schema x1991 revoke all on functions from %I', r);
    end if;
  end loop;
end;
$$;

revoke all on schema x1991 from public;
revoke all on all tables in schema x1991 from public;
revoke all on all sequences in schema x1991 from public;

insert into x1991.schema_migrations (name) values ('20261128170000_x1991_platform')
on conflict (name) do nothing;
