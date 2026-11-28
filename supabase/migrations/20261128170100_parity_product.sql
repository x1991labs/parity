-- Parity product schema. Requires 20261128170000_x1991_platform.
--
-- Product data, permissions and entitlement state for Parity only. Identity,
-- organisations and billing live in the shared `x1991` schema.
-- Timestamps are `bigint` milliseconds since the Unix epoch.
--
-- Idempotent and self-recording (parity.schema_migrations).

create schema if not exists parity;

create table if not exists parity.schema_migrations (
  name       text primary key,
  applied_at timestamptz not null default now()
);

-- ---- permissions & settings ---------------------------------------------------

-- Parity-specific role override for one person in one organisation. Absent row
-- = default mapping from the Clerk role (org:admin -> admin, else member).
create table if not exists parity.member_roles (
  org_id     text not null references x1991.organizations (id) on delete cascade,
  user_id    text not null,
  role       text not null check (role in ('admin', 'member', 'viewer')),
  updated_by text,
  updated_at bigint not null,
  primary key (org_id, user_id)
);

create table if not exists parity.org_settings (
  org_id         text primary key references x1991.organizations (id) on delete cascade,
  default_policy jsonb,
  updated_at     bigint not null
);

-- Product data of a deleted organisation, waiting to be purged.
create table if not exists parity.org_purges (
  org_id       text primary key,
  requested_at bigint not null,
  purge_after  bigint not null,
  purged_at    bigint
);

-- ---- projects ---------------------------------------------------------------

create table if not exists parity.projects (
  id             text primary key,
  org_id         text not null references x1991.organizations (id) on delete cascade,
  name           text not null,
  slug           text not null,
  repository_url text,
  description    text not null default '',
  -- Labels / URLs / notes only. The server never calls these URLs.
  environments   jsonb not null,
  policy         jsonb not null,
  retention_days integer,
  created_by     text,
  created_at     bigint not null,
  updated_at     bigint not null,
  constraint projects_org_slug_key unique (org_id, slug)
);
create index if not exists projects_org_created_idx on parity.projects (org_id, created_at, id);

create table if not exists parity.project_tokens (
  id           text primary key,
  project_id   text not null references parity.projects (id) on delete cascade,
  name         text not null,
  -- sha256 of the token; the plaintext is never stored.
  token_hash   text not null,
  prefix       text not null,
  scope        text not null default 'ingest' check (scope in ('ingest')),
  created_by   text,
  created_at   bigint not null,
  last_used_at bigint,
  revoked_at   bigint,
  constraint project_tokens_token_hash_key unique (token_hash)
);
create index if not exists project_tokens_project_idx on parity.project_tokens (project_id, created_at desc);

-- ---- runs -------------------------------------------------------------------

create table if not exists parity.runs (
  id                 text primary key,
  project_id         text not null references parity.projects (id) on delete cascade,
  -- run.id from the report: the idempotency key within a project.
  report_run_id      text not null,
  body_hash          text not null,
  verdict            text not null check (verdict in ('pass', 'fail')),
  exit_code          integer not null,
  total              integer not null,
  unchanged          integer not null,
  changed            integer not null,
  errors             integer not null,
  inconclusive       integer not null,
  skipped            integer not null,
  differences        integer not null,
  requests           integer not null,
  seed               text not null,
  baseline_url       text not null,
  baseline_revision  text not null default '',
  candidate_url      text not null,
  candidate_revision text not null default '',
  pull_request       integer,
  repository         text,
  ref                text,
  workflow_run_url   text,
  config_fingerprint text not null,
  tool_version       text not null,
  started_at         bigint not null,
  finished_at        bigint,
  duration_ms        bigint not null,
  cancelled          boolean not null default false,
  dry_run            boolean not null default false,
  policy             jsonb not null,
  comparison         jsonb not null,
  token_id           text,
  -- Encrypted scenario payloads live in the blob store under
  -- <artifact_prefix>/<0 .. chunk_count-1>, encrypted with key <data_key_id>.
  artifact_prefix    text not null,
  chunk_count        integer not null default 0,
  artifact_bytes     bigint not null default 0,
  data_key_id        text not null default '',
  created_at         bigint not null,
  constraint runs_project_report_run_key unique (project_id, report_run_id)
);
create index if not exists runs_project_started_idx on parity.runs (project_id, started_at desc, id desc);
create index if not exists runs_project_pr_idx on parity.runs (project_id, pull_request, started_at desc, id desc)
  where pull_request is not null;
create index if not exists runs_project_verdict_idx on parity.runs (project_id, verdict, started_at desc, id desc);
create index if not exists runs_project_created_idx on parity.runs (project_id, created_at);

-- Light columns only. The full ScenarioResult is element <chunk_offset> of
-- artifact chunk <chunk_index> of the run.
create table if not exists parity.scenarios (
  id               text primary key,
  run_id           text not null references parity.runs (id) on delete cascade,
  position         integer not null,
  -- Scenario id from the report; stable across runs.
  scenario_id      text not null,
  name             text not null,
  outcome          text not null,
  reason_code      text,
  source_kind      text not null,
  source_operation text,
  source_variation text,
  tags             jsonb not null default '[]'::jsonb,
  difference_count integer not null,
  mutating         boolean not null,
  duration_ms      bigint not null,
  step_count       integer not null,
  truncated        boolean not null default false,
  chunk_index      integer not null,
  chunk_offset     integer not null,
  constraint scenarios_run_scenario_key unique (run_id, scenario_id)
);
create index if not exists scenarios_run_position_idx on parity.scenarios (run_id, position);

-- Which differences exist in which run. Identity only, no values.
create table if not exists parity.run_differences (
  run_id        text not null references parity.runs (id) on delete cascade,
  scenario_id   text not null,
  difference_id text not null,
  step_id       text not null,
  kind          text not null,
  location      text not null,
  path          text not null,
  primary key (run_id, scenario_id, difference_id)
);

-- ---- artifacts --------------------------------------------------------------

-- Local blob store (BLOB_STORE=postgres). Production uses Cloudflare R2.
-- Values are always ciphertext (gzip, then AES-256-GCM).
create table if not exists parity.blobs (
  key        text primary key,
  data       bytea not null,
  size       integer not null,
  created_at bigint not null
);

-- Artifacts whose run row is gone (or was never committed) and still have to
-- be deleted from the blob store. Written in the same transaction as the
-- delete; drained right after it and by the cron endpoint.
create table if not exists parity.blob_purge_queue (
  seq         bigint generated always as identity primary key,
  prefix      text not null,
  chunk_count integer not null,
  created_at  bigint not null
);

-- ---- reviews ----------------------------------------------------------------

-- A review is keyed by its FULL scope and never applies outside it.
-- Missing revisions are stored as the empty string so equality is exact.
create table if not exists parity.reviews (
  id                 text primary key,
  project_id         text not null references parity.projects (id) on delete cascade,
  scenario_id        text not null,
  difference_id      text not null,
  baseline_revision  text not null default '',
  candidate_revision text not null default '',
  config_fingerprint text not null,
  classification     text not null check (classification in ('regression', 'intentional', 'nondeterministic')),
  note               text not null default '',
  updated_by         text,
  created_at         bigint not null,
  updated_at         bigint not null,
  constraint reviews_scope_key unique
    (project_id, scenario_id, difference_id, baseline_revision, candidate_revision, config_fingerprint)
);

-- ---- notifications ----------------------------------------------------------

create table if not exists parity.notification_subscriptions (
  id         text primary key,
  project_id text not null references parity.projects (id) on delete cascade,
  user_id    text not null,
  email      text not null,
  event      text not null check (event in ('run_failed')),
  created_at bigint not null,
  constraint notification_subscriptions_key unique (project_id, user_id, event)
);
create index if not exists notification_subscriptions_user_idx on parity.notification_subscriptions (user_id);

-- ---- audit ------------------------------------------------------------------

-- Append-only. No foreign keys: entries outlive the things they describe.
create table if not exists parity.audit_log (
  seq            bigint generated always as identity primary key,
  id             text not null,
  org_id         text,
  project_id     text,
  actor_user_id  text,
  actor_email    text,
  actor_token_id text,
  action         text not null,
  target_type    text,
  target_id      text,
  metadata       jsonb not null default '{}'::jsonb,
  ip             text,
  created_at     bigint not null,
  constraint audit_log_id_key unique (id)
);
create index if not exists audit_log_org_seq_idx on parity.audit_log (org_id, seq desc);
create index if not exists audit_log_project_seq_idx on parity.audit_log (project_id, seq desc);
create index if not exists audit_log_created_at_idx on parity.audit_log (created_at);

create or replace function parity.audit_log_reject_update() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  raise exception 'parity.audit_log is append-only';
end;
$$;

drop trigger if exists audit_log_no_update on parity.audit_log;
create trigger audit_log_no_update
  before update on parity.audit_log
  for each row execute function parity.audit_log_reject_update();

-- ---- lock the schema away from the Supabase Data API ---------------------------
-- RLS with no policies on every table; see the x1991 migration for the rationale.

do $$
declare
  t record;
  r text;
begin
  for t in select tablename from pg_tables where schemaname = 'parity' loop
    execute format('alter table parity.%I enable row level security', t.tablename);
  end loop;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on schema parity from %I', r);
      execute format('revoke all on all tables in schema parity from %I', r);
      execute format('revoke all on all sequences in schema parity from %I', r);
      execute format('revoke all on all functions in schema parity from %I', r);
      execute format('alter default privileges in schema parity revoke all on tables from %I', r);
      execute format('alter default privileges in schema parity revoke all on sequences from %I', r);
      execute format('alter default privileges in schema parity revoke all on functions from %I', r);
    end if;
  end loop;
end;
$$;

revoke all on schema parity from public;
revoke all on all tables in schema parity from public;
revoke all on all sequences in schema parity from public;
revoke all on all functions in schema parity from public;

insert into parity.schema_migrations (name) values ('20261128170100_parity_product')
on conflict (name) do nothing;
