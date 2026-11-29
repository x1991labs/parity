-- Parity managed execution: verification probes are a job for the executor.
-- Requires 20261128210000_parity_managed_execution.
--
-- The control plane no longer sends any request to a host a customer named. The well-known
-- HTTP check of a destination is a PROBE: a signed job the executor collects with its poll,
-- carries out behind its own egress guard (the address validated is the address connected
-- to) and answers with a signed result. This migration stores those probes and what the
-- shorter authorisation of a shared-platform host name needs.
--
-- INERT until the managed execution gate (PARITY_MANAGED_EXECUTION=1) is opened, like the
-- tables it extends. The one exception is the periodic job, which closes probes nobody
-- answered (it sends nothing).
--
--   parity.managed_probes                  one probe: who asked, for which exact origin and
--                                          challenge, the digest the body must have, the
--                                          hand-out, and the executor's answer. It carries no
--                                          credential and stores nothing of the response
--                                          beyond: answered or not, matched or not, the
--                                          address connected to, a failure class.
--   parity.managed_executors.capabilities  what the executor said it can do in its last poll.
--                                          A probe is handed only to an executor that names
--                                          `probe`; one that does not is never given one.
--   parity.managed_destinations.last_verified_at
--                                          the last successful check. The authorisation of a
--                                          shared-platform name is counted from it, in hours.
--
-- Plain http is not a managed-execution destination: the new constraint refuses new rows.
-- It is NOT VALID on purpose, so that a development database holding an old http row still
-- migrates; such a row authorises nothing (the application refuses the scheme).
--
-- Additive. Idempotent and self-recording (parity.schema_migrations).
-- Rollback: supabase/rollbacks/20261129000000_parity_managed_probes.down.sql.

create table if not exists parity.managed_probes (
  -- Also the probe id on the wire.
  id                   text primary key check (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- The tenant. Copied into the signed probe; a result must name the same one.
  org_id               text not null references x1991.organizations (id) on delete cascade,
  destination_id       text not null references parity.managed_destinations (id) on delete cascade,
  -- The exact origin the probe is for, as it was when the probe was asked for.
  scheme               text not null check (scheme = 'https'),
  host                 text not null,
  port                 integer not null check (port between 1 and 65535),
  -- The challenge the probe is for. A result is applied only while the destination still
  -- holds this challenge.
  challenge_id         text not null,
  -- SHA-256 (hex) of the token. The executor compares the digest of the body with it; the
  -- token itself is not in the probe.
  expected_body_sha256 text not null check (expected_body_sha256 ~ '^[0-9a-f]{64}$'),
  -- queued      asked for; not yet handed to an executor
  -- dispatched  handed out under a lease; no result yet
  -- completed   a signed result arrived and was applied (or discarded: see outcome)
  -- expired     nobody collected it, or nobody answered within the lease
  status               text not null check (status in ('queued', 'dispatched', 'completed', 'expired')),
  -- The person who asked, or null for the periodic re-check.
  requested_by         text,
  executor_id          text not null,
  -- Fixed for the life of the probe: a result must repeat it.
  nonce                text not null unique,
  queue_expires_at     bigint not null,
  handed_out_at        bigint,
  probe_issued_at      bigint,
  probe_expires_at     bigint,
  payload_sha256       text,
  dispatch_key_id      text,
  lease_expires_at     bigint,
  result_received_at   bigint,
  -- Exactly what the executor reported, and nothing else of the response.
  answered             boolean,
  matched              boolean,
  address              text,
  failure              text,
  -- What it meant for the destination: verified | mismatch | unavailable | discarded.
  outcome              text check (outcome in ('verified', 'mismatch', 'unavailable', 'discarded')),
  outcome_code         text not null default '',
  finished_at          bigint,
  created_at           bigint not null,
  updated_at           bigint not null,
  check (status <> 'dispatched' or (handed_out_at is not null and lease_expires_at is not null))
);
-- One probe in flight per destination: asking again while one is open returns that one.
create unique index if not exists managed_probes_open_idx on parity.managed_probes (destination_id) where status in ('queued', 'dispatched');
create index if not exists managed_probes_queue_idx on parity.managed_probes (executor_id, created_at) where status = 'queued';
create index if not exists managed_probes_lease_idx on parity.managed_probes (lease_expires_at) where status = 'dispatched';
create index if not exists managed_probes_org_idx on parity.managed_probes (org_id, created_at desc);

alter table parity.managed_executors add column if not exists capabilities jsonb not null default '[]'::jsonb;
alter table parity.managed_destinations add column if not exists last_verified_at bigint;
update parity.managed_destinations set last_verified_at = verified_at where last_verified_at is null and verified_at is not null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'managed_destinations_https_only') then
    alter table parity.managed_destinations add constraint managed_destinations_https_only check (scheme = 'https') not valid;
  end if;
end;
$$;

-- Same rule as the rest of the schema: RLS on, no policies, nothing granted.
alter table parity.managed_probes enable row level security;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on all tables in schema parity from %I', r);
    end if;
  end loop;
end;
$$;

revoke all on all tables in schema parity from public;

insert into parity.schema_migrations (name) values ('20261129000000_parity_managed_probes')
on conflict (name) do nothing;
