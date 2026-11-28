-- Parity managed execution: the control-plane side.
-- Requires 20261128170100_parity_product and 20261128200000_x1991_usage_ledger.
--
-- INERT until the managed execution gate (PARITY_MANAGED_EXECUTION=1) is opened: while it is
-- shut no route reads or writes these tables. The one exception is the periodic job, which
-- closes runs whose lease or place in the queue ran out (so that shutting the gate cannot
-- strand a reservation). Nothing here stores a plaintext credential.
--
--   parity.managed_destinations       an origin (scheme + host + port) a workspace asked to
--                                     verify, its challenge, and the state of the verification.
--                                     Scope is exact: one workspace, one origin. No wildcards.
--   parity.managed_check_counters     hourly counters that bound verification attempts per
--                                     destination, per workspace and per host name across all
--                                     workspaces (a workspace must not be able to make us
--                                     send many requests to a host it has not verified).
--   parity.managed_runs               a managed run: its frozen plan, limits, the two verified
--                                     destinations, the credentials as CIPHERTEXT sealed to the
--                                     executor, the lease, the result and what was metered.
--   parity.managed_executor_nonces    request nonces of the executor seen within the freshness
--                                     window (replay protection for polls and progress).
--   parity.managed_executors          the last poll of each executor: liveness and clock skew.
--   parity.managed_settings           the operator's switches (the dispatch kill switch).
--
-- Timestamps are `bigint` milliseconds since the Unix epoch, as everywhere else.
-- Additive: no existing table changes. Idempotent and self-recording (parity.schema_migrations).
-- Rollback: supabase/rollbacks/20261128210000_parity_managed_execution.down.sql, which refuses
-- to run once a managed run exists. See docs/operations/rollback.md.

-- ---- destinations -------------------------------------------------------------------------

create table if not exists parity.managed_destinations (
  id                   text primary key,
  org_id               text not null references x1991.organizations (id) on delete cascade,
  scheme               text not null check (scheme in ('https', 'http')),
  -- Lower-case ASCII host name. Never an address, never a wildcard.
  host                 text not null check (host = lower(host) and host !~ '[*/@:\s]' and length(host) between 3 and 253),
  port                 integer not null check (port between 1 and 65535),
  -- pending   a challenge was issued and has not been met
  -- verified  control was proved; authorises runs until verified_until
  -- revoked   withdrawn by a person or by a failed re-check; a new challenge is needed
  -- "Expired" is not a stored state: a verified row whose verified_until has passed.
  status               text not null check (status in ('pending', 'verified', 'revoked')),
  -- The method the challenge is for, and after verification the method that proved control.
  method               text not null check (method in ('dns', 'http')),
  -- Public: it is part of the well-known URL.
  challenge_id         text not null unique,
  -- What the workspace publishes (DNS TXT value / HTTP response body). Not a credential: it is
  -- public by design once published. It never appears in the well-known URL.
  token                text not null,
  challenge_expires_at bigint not null,
  verified_at          bigint,
  verified_until       bigint,
  verified_by          text,
  last_checked_at      bigint,
  last_check_outcome   text check (last_check_outcome in ('verified', 'mismatch', 'unavailable')),
  last_check_detail    text not null default '',
  revoked_at           bigint,
  revoked_by           text,
  revoked_reason       text not null default '',
  created_by           text,
  created_at           bigint not null,
  updated_at           bigint not null,
  -- One row per workspace and origin: the ownership scope.
  unique (org_id, scheme, host, port),
  check (status <> 'verified' or (verified_at is not null and verified_until is not null)),
  -- The well-known HTTP token is only ever accepted over TLS.
  check (method <> 'http' or scheme = 'https')
);
create index if not exists managed_destinations_org_idx on parity.managed_destinations (org_id, created_at desc);
-- The re-check sweep: verified rows by when they were last checked.
create index if not exists managed_destinations_recheck_idx on parity.managed_destinations (last_checked_at) where status = 'verified';

create table if not exists parity.managed_check_counters (
  -- 'destination' | 'org' | 'host'
  scope        text not null,
  key          text not null,
  window_start bigint not null,
  count        integer not null check (count >= 0),
  primary key (scope, key)
);

-- ---- runs -------------------------------------------------------------------------------------

create table if not exists parity.managed_runs (
  -- Also the job id on the wire and the subject of the usage reservation.
  id                       text primary key check (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- The tenant. Copied into the signed job; a result must name the same one.
  org_id                   text not null references x1991.organizations (id) on delete cascade,
  project_id               text not null references parity.projects (id) on delete cascade,
  -- queued          reserved and stored; not yet handed to an executor
  -- dispatched      handed out under a lease; no result yet
  -- completed       the engine ran to the end (the report says what it found)
  -- cancelled       stopped on request, before or during execution
  -- limit_exceeded  stopped by a limit, which is named; never a pass
  -- refused         the executor would not run the job as dispatched; nothing was sent
  -- failed          it did not run to an end; failure_class says whose failure it was
  status                   text not null check (status in ('queued', 'dispatched', 'completed', 'cancelled', 'limit_exceeded', 'refused', 'failed')),
  baseline_destination_id  text not null,
  candidate_destination_id text not null,
  baseline_origin          text not null,
  candidate_origin         text not null,
  -- { "config": "<parity.yaml>", "files": { "<relative path>": "<text>" } }. Customer data.
  -- Credentials appear in it only as ${NAME}.
  plan                     jsonb not null,
  limits                   jsonb not null,
  allow_mutations          boolean not null default false,
  -- Base64 sealed box (X25519, XSalsa20-Poly1305) addressed to the executor. CIPHERTEXT: the
  -- control plane holds no key that opens it. Null when the run needs none, and set to null
  -- when the run ends.
  sealed_credentials       text,
  -- Names only, for the audit trail and the run page. Never values.
  credential_names         jsonb not null default '[]'::jsonb,
  sealing_key_id           text,
  executor_id              text not null,
  -- Fixed for the life of the run: the sealed box is bound to it, and a result must repeat it.
  nonce                    text not null unique,
  reservation_id           text not null,
  max_duration_ms          bigint not null check (max_duration_ms > 0),
  -- Cancellation: who asked ('customer' is billed for the time used; 'operator' is not).
  cancel_requested_at      bigint,
  cancel_requested_by      text,
  cancel_origin            text check (cancel_origin in ('customer', 'operator')),
  cancel_sent_at           bigint,
  queue_expires_at         bigint not null,
  -- Hand-out. A job is signed when it is handed out and is handed out once.
  handed_out_at            bigint,
  job_issued_at            bigint,
  job_expires_at           bigint,
  job_payload_sha256       text,
  dispatch_key_id          text,
  lease_expires_at         bigint,
  progress_completed       integer,
  progress_total           integer,
  progress_at              bigint,
  -- Result, as reported by the executor and as settled.
  result_received_at       bigint,
  result_status            text,
  result_detail            text not null default '',
  limit_kind               text,
  refusal                  text,
  fault                    text check (fault in ('none', 'job', 'executor')),
  -- none | customer | platform. 'platform' is attributable to us and is never billed.
  failure_class            text check (failure_class in ('none', 'customer', 'platform')),
  failure_reason           text not null default '',
  runner_ms                bigint,
  executor_queued_ms       bigint,
  -- What was passed to the ledger: never more than the time since hand-out.
  metered_ms               bigint,
  requests                 bigint,
  response_bytes           bigint,
  refused_requests         bigint,
  -- The stored report (parity.runs), through the same ingestion path as an upload.
  run_id                   text references parity.runs (id) on delete set null,
  report_status            text check (report_status in ('stored', 'none', 'rejected')),
  report_detail            text not null default '',
  finished_at              bigint,
  created_by               text,
  created_at               bigint not null,
  updated_at               bigint not null,
  check (status <> 'dispatched' or (handed_out_at is not null and lease_expires_at is not null)),
  -- A finished run keeps no credentials, not even sealed.
  check (status in ('queued', 'dispatched') or sealed_credentials is null)
);
create index if not exists managed_runs_org_idx on parity.managed_runs (org_id, created_at desc);
create index if not exists managed_runs_project_idx on parity.managed_runs (project_id, created_at desc);
-- Hand-out: the oldest queued run for an executor.
create index if not exists managed_runs_queue_idx on parity.managed_runs (executor_id, created_at) where status = 'queued';
-- The lease sweep and "what is running".
create index if not exists managed_runs_lease_idx on parity.managed_runs (lease_expires_at) where status = 'dispatched';
create index if not exists managed_runs_active_idx on parity.managed_runs (org_id) where status in ('queued', 'dispatched');
create index if not exists managed_runs_payload_idx on parity.managed_runs (job_payload_sha256) where job_payload_sha256 is not null;

-- ---- the executor ----------------------------------------------------------------------------------

create table if not exists parity.managed_executor_nonces (
  executor_id text not null,
  nonce       text not null,
  expires_at  bigint not null,
  primary key (executor_id, nonce)
);
create index if not exists managed_executor_nonces_expiry_idx on parity.managed_executor_nonces (expires_at);

create table if not exists parity.managed_executors (
  executor_id   text primary key,
  last_poll_at  bigint not null,
  -- The executor's clock minus ours at its last poll, in seconds. Jobs are refused by the
  -- executor when the two differ by more than a minute.
  clock_skew_s  integer not null default 0,
  version       text not null default '',
  free_slots    integer not null default 0,
  active        jsonb not null default '[]'::jsonb,
  updated_at    bigint not null
);

create table if not exists parity.managed_settings (
  key        text primary key,
  value      jsonb not null,
  updated_by text,
  updated_at bigint not null
);

-- ---- lock the new tables away from the Supabase Data API ------------------------------------------
-- Same rule as the rest of the schema: RLS on, no policies, nothing granted. Tenancy is enforced
-- in application code (every read is scoped by the caller's organisation).

alter table parity.managed_destinations enable row level security;
alter table parity.managed_check_counters enable row level security;
alter table parity.managed_runs enable row level security;
alter table parity.managed_executor_nonces enable row level security;
alter table parity.managed_executors enable row level security;
alter table parity.managed_settings enable row level security;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on all tables in schema parity from %I', r);
      execute format('revoke all on all functions in schema parity from %I', r);
    end if;
  end loop;
end;
$$;

revoke all on all tables in schema parity from public;
revoke all on all functions in schema parity from public;

insert into parity.schema_migrations (name) values ('20261128210000_parity_managed_execution')
on conflict (name) do nothing;
