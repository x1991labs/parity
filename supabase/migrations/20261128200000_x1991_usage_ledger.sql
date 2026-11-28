-- x1991 Labs usage ledger: metered usage for every x1991 product.
-- Requires 20261128170000_x1991_platform.
--
-- Shared, like billing customers and subscriptions: each row carries a
-- `product` ('parity' is the first of six) and a `meter` (for Parity managed
-- execution: 'runner_second'). Nothing here knows about Stripe or any other
-- billing provider. A billing adapter may read statements computed from this
-- ledger; the ledger never reads from a provider.
--
-- Money is integer micro-dollars (1 USD = 1,000,000) in `bigint`. There is no
-- floating point and no `numeric` anywhere in usage accounting.
--
--   x1991.usage_rates              price of one unit of a meter, by effective date. Append-only.
--   x1991.usage_accounts           one row per (organisation, product): the hard monthly
--                                  spending limit the customer chose. It is also the row a
--                                  reservation locks, which is what makes reservations atomic.
--   x1991.usage_ledger             the audit trail. Append-only: UPDATE and DELETE raise.
--                                  A correction is a new entry that names the one it corrects.
--   x1991.usage_open_reservations  reservations not yet settled or released. A working set
--                                  derived from the ledger (insert on reserve, delete on
--                                  close) so that "how much is held" never scans history.
--
-- No foreign keys to x1991.organizations: financial records outlive the
-- organisation row (which is deleted when a workspace is purged).
-- Timestamps are `bigint` milliseconds since the Unix epoch.
--
-- Idempotent and self-recording (x1991.schema_migrations).
-- Rollback: supabase/rollbacks/20261128200000_x1991_usage_ledger.down.sql, which refuses to
-- run once the ledger holds an entry. See docs/operations/rollback.md.

-- ---- rates ----------------------------------------------------------------------------

create table if not exists x1991.usage_rates (
  product        text not null,
  meter          text not null,
  -- What one unit is, for display ('second').
  unit           text not null,
  -- Price of one unit in micro-dollars.
  rate_micro_usd bigint not null check (rate_micro_usd >= 0),
  -- The rate applies to reservations made at or after this time.
  effective_from bigint not null,
  note           text not null default '',
  created_by     text,
  created_at     bigint not null,
  primary key (product, meter, effective_from)
);

-- Provisional reference rate (owner, 28 November 2026): $0.00005 per runner-second,
-- which is $0.18 an hour. To be benchmarked before it is final; a new rate is a new row.
insert into x1991.usage_rates (product, meter, unit, rate_micro_usd, effective_from, note, created_by, created_at)
values ('parity', 'runner_second', 'second', 50, 0,
        'Provisional reference rate: $0.00005 per runner-second ($0.18 per hour). Benchmark costs before finalising.',
        'migration', (extract(epoch from now()) * 1000)::bigint)
on conflict (product, meter, effective_from) do nothing;

-- ---- accounts ---------------------------------------------------------------------------

create table if not exists x1991.usage_accounts (
  org_id               text not null,
  product              text not null,
  -- Hard spending limit per UTC calendar month. null = the plan's default. 0 = off.
  hard_limit_micro_usd bigint check (hard_limit_micro_usd is null or hard_limit_micro_usd >= 0),
  updated_by           text,
  created_at           bigint not null,
  updated_at           bigint not null,
  primary key (org_id, product)
);

-- ---- the ledger ---------------------------------------------------------------------------

-- kind:
--   reservation     an estimated maximum held before work starts          held_micro_usd
--   settlement      closes a reservation with what was actually used     units, amount = credit + billable
--   release         closes a reservation with nothing used               (all zero)
--   credit_grant    promotional credit                                   amount_micro_usd, expires_at, credit_id = id
--   credit_applied  part of a settlement paid by one credit              credit_micro_usd, credit_id, reservation_id
--   credit_void     takes back what is left of a credit (a correction)    amount_micro_usd, credit_id
--   adjustment      corrects an earlier entry; signed                    billable_micro_usd, corrects_id
--   limit_change    the customer changed the hard limit                  metadata.before / metadata.after
create table if not exists x1991.usage_ledger (
  seq                bigint generated always as identity primary key,
  id                 text not null,
  org_id             text not null,
  product            text not null,
  meter              text,
  kind               text not null check (kind in
    ('reservation', 'settlement', 'release', 'credit_grant', 'credit_applied', 'credit_void', 'adjustment', 'limit_change')),
  -- UTC month ('YYYY-MM') in which the entry was recorded. An entry is only ever added to the
  -- current month, so a past month's statement never changes.
  period             text not null check (period ~ '^[0-9]{4}-[0-9]{2}$'),
  -- The reservation entry this one belongs to (settlement, release, credit_applied).
  reservation_id     text,
  -- What was metered, e.g. ('run', <run id>).
  subject_type       text,
  subject_id         text,
  -- Units billed, and units measured (they differ when a run is waived or capped).
  units              bigint not null default 0 check (units >= 0),
  measured_units     bigint not null default 0 check (measured_units >= 0),
  rate_micro_usd     bigint not null default 0 check (rate_micro_usd >= 0),
  held_micro_usd     bigint not null default 0 check (held_micro_usd >= 0),
  amount_micro_usd   bigint not null default 0,
  credit_micro_usd   bigint not null default 0 check (credit_micro_usd >= 0),
  billable_micro_usd bigint not null default 0,
  credit_id          text,
  expires_at         bigint,
  corrects_id        text,
  reason             text not null default '',
  -- Never secrets or report content.
  metadata           jsonb not null default '{}'::jsonb,
  actor              text,
  created_at         bigint not null,
  constraint usage_ledger_id_key unique (id),
  -- What was used is paid by credits and by the customer, and by nothing else.
  constraint usage_ledger_settlement_adds_up check
    (kind <> 'settlement' or (amount_micro_usd = units * rate_micro_usd and amount_micro_usd = credit_micro_usd + billable_micro_usd and billable_micro_usd >= 0)),
  constraint usage_ledger_release_is_zero check
    (kind <> 'release' or (units = 0 and amount_micro_usd = 0 and credit_micro_usd = 0 and billable_micro_usd = 0)),
  constraint usage_ledger_closing_names_reservation check
    (kind not in ('settlement', 'release', 'credit_applied') or reservation_id is not null),
  constraint usage_ledger_credit_names_credit check
    (kind not in ('credit_grant', 'credit_applied', 'credit_void') or credit_id is not null),
  constraint usage_ledger_grant_is_positive check
    (kind not in ('credit_grant', 'credit_void') or amount_micro_usd > 0),
  constraint usage_ledger_adjustment_names_entry check
    (kind <> 'adjustment' or (corrects_id is not null and reason <> ''))
);

-- One reservation per metered subject: reserving the same run twice finds the first.
create unique index if not exists usage_ledger_reservation_subject_key
  on x1991.usage_ledger (org_id, product, subject_type, subject_id) where kind = 'reservation';
-- A reservation is closed once: settling the same run twice bills once.
create unique index if not exists usage_ledger_closing_key
  on x1991.usage_ledger (reservation_id) where kind in ('settlement', 'release');
-- Statements and "spent this month".
create index if not exists usage_ledger_org_period_idx on x1991.usage_ledger (org_id, product, period, kind);
-- Credit balances; credit_applied rows of a settlement.
create index if not exists usage_ledger_credit_idx on x1991.usage_ledger (org_id, product, credit_id) where credit_id is not null;
create index if not exists usage_ledger_reservation_idx on x1991.usage_ledger (reservation_id) where reservation_id is not null;
create index if not exists usage_ledger_corrects_idx on x1991.usage_ledger (corrects_id) where corrects_id is not null;

create or replace function x1991.usage_reject_change() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  raise exception '%.% is append-only: record a correcting entry instead', tg_table_schema, tg_table_name
    using errcode = 'restrict_violation';
end;
$$;

drop trigger if exists usage_ledger_append_only on x1991.usage_ledger;
create trigger usage_ledger_append_only
  before update or delete on x1991.usage_ledger
  for each row execute function x1991.usage_reject_change();

drop trigger if exists usage_rates_append_only on x1991.usage_rates;
create trigger usage_rates_append_only
  before update or delete on x1991.usage_rates
  for each row execute function x1991.usage_reject_change();

-- ---- open reservations (working set) --------------------------------------------------------

create table if not exists x1991.usage_open_reservations (
  reservation_id text primary key,
  org_id         text not null,
  product        text not null,
  held_micro_usd bigint not null check (held_micro_usd >= 0),
  -- After this the reservation is released by the sweep: whatever was running was lost by us.
  expires_at     bigint not null,
  created_at     bigint not null
);
create index if not exists usage_open_reservations_org_idx on x1991.usage_open_reservations (org_id, product);
create index if not exists usage_open_reservations_expiry_idx on x1991.usage_open_reservations (expires_at);

-- ---- lock the new tables away from the Supabase Data API ------------------------------------
-- Same rule as the rest of the schema: RLS on, no policies, nothing granted. Tenancy is
-- enforced in application code (every read is scoped by the caller's organisation).

alter table x1991.usage_rates enable row level security;
alter table x1991.usage_accounts enable row level security;
alter table x1991.usage_ledger enable row level security;
alter table x1991.usage_open_reservations enable row level security;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on all tables in schema x1991 from %I', r);
      execute format('revoke all on all sequences in schema x1991 from %I', r);
      execute format('revoke all on all functions in schema x1991 from %I', r);
    end if;
  end loop;
end;
$$;

revoke all on all tables in schema x1991 from public;
revoke all on all sequences in schema x1991 from public;
revoke all on all functions in schema x1991 from public;

insert into x1991.schema_migrations (name) values ('20261128200000_x1991_usage_ledger')
on conflict (name) do nothing;
