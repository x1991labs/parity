-- Parity usage accounting for quotas and spending safeguards.
-- Requires 20261128170100_parity_product.
--
-- Everything a quota check reads is a primary-key lookup on a tiny table:
--
--   parity.org_usage        one row per organisation: stored artifact bytes, run
--                           count and scenario count (the size of its rows in
--                           PostgreSQL), kept exact by triggers on parity.runs
--                           (so project deletes, retention purges and
--                           organisation purges — all cascades — are counted
--                           without any application code remembering to).
--   parity.usage_counters   windowed counters, one row per (scope, metric,
--                           period): runs ingested per UTC day / month, emails
--                           sent per UTC day, per organisation and for the
--                           whole deployment (scope '*').
--
-- No request ever runs count(*) or sum() over runs or scenarios.
--
-- Idempotent and self-recording (parity.schema_migrations).

-- ---- runs know their organisation ------------------------------------------------
-- Denormalised from the project so the usage trigger still knows the
-- organisation when the project row is already gone (ON DELETE CASCADE).

alter table parity.runs add column if not exists org_id text;

update parity.runs r
   set org_id = p.org_id
  from parity.projects p
 where p.id = r.project_id and r.org_id is null;

-- Scenario rows actually stored for the run. `total` comes from the report's
-- own summary and is not trusted for accounting.
alter table parity.runs add column if not exists scenario_rows integer not null default 0;

update parity.runs r
   set scenario_rows = s.n
  from (select run_id, count(*)::integer as n from parity.scenarios group by run_id) s
 where s.run_id = r.id and r.scenario_rows = 0;

-- ---- per-organisation totals --------------------------------------------------------

-- No foreign key: the row must outlive anything a cascade removes mid-statement.
create table if not exists parity.org_usage (
  org_id         text primary key,
  artifact_bytes bigint not null default 0 check (artifact_bytes >= 0),
  run_count      bigint not null default 0 check (run_count >= 0),
  -- Scenario rows stored (sum of runs.scenario_rows): what the organisation costs in PostgreSQL.
  scenario_count bigint not null default 0 check (scenario_count >= 0),
  updated_at     bigint not null
);

insert into parity.org_usage (org_id, artifact_bytes, run_count, scenario_count, updated_at)
select r.org_id, coalesce(sum(r.artifact_bytes), 0), count(*), coalesce(sum(r.scenario_rows), 0), (extract(epoch from now()) * 1000)::bigint
  from parity.runs r
 where r.org_id is not null
 group by r.org_id
on conflict (org_id) do update
  set artifact_bytes = excluded.artifact_bytes,
      run_count      = excluded.run_count,
      scenario_count = excluded.scenario_count,
      updated_at     = excluded.updated_at;

create or replace function parity.runs_set_org() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if new.org_id is null then
    select p.org_id into new.org_id from parity.projects p where p.id = new.project_id;
  end if;
  return new;
end;
$$;

create or replace function parity.runs_track_usage() returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  now_ms bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
  if tg_op = 'INSERT' then
    if new.org_id is not null then
      insert into parity.org_usage (org_id, artifact_bytes, run_count, scenario_count, updated_at)
      values (new.org_id, new.artifact_bytes, 1, new.scenario_rows, now_ms)
      on conflict (org_id) do update
        set artifact_bytes = parity.org_usage.artifact_bytes + excluded.artifact_bytes,
            run_count      = parity.org_usage.run_count + 1,
            scenario_count = parity.org_usage.scenario_count + excluded.scenario_count,
            updated_at     = excluded.updated_at;
    end if;
    return new;
  end if;
  if old.org_id is not null then
    update parity.org_usage
       set artifact_bytes = greatest(0, artifact_bytes - old.artifact_bytes),
           run_count      = greatest(0, run_count - 1),
           scenario_count = greatest(0, scenario_count - old.scenario_rows),
           updated_at     = now_ms
     where org_id = old.org_id;
  end if;
  return old;
end;
$$;

drop trigger if exists runs_set_org on parity.runs;
create trigger runs_set_org
  before insert on parity.runs
  for each row execute function parity.runs_set_org();

drop trigger if exists runs_track_usage on parity.runs;
create trigger runs_track_usage
  after insert or delete on parity.runs
  for each row execute function parity.runs_track_usage();

-- ---- windowed counters ---------------------------------------------------------------

-- scope:  an organisation id, or '*' for the whole deployment
-- metric: 'runs' | 'emails' | 'rejected:<quota>' (how often a quota said no)
-- period: 'd:YYYY-MM-DD' or 'm:YYYY-MM' (UTC)
create table if not exists parity.usage_counters (
  scope      text not null,
  metric     text not null,
  period     text not null,
  value      bigint not null default 0 check (value >= 0),
  updated_at bigint not null,
  primary key (scope, metric, period)
);
-- For the retention sweep (old periods are deleted by the cron job).
create index if not exists usage_counters_period_idx on parity.usage_counters (period);

-- ---- lock the new tables away from the Supabase Data API ---------------------------------
-- Same rule as the rest of the schema: RLS on, no policies, nothing granted.

alter table parity.org_usage enable row level security;
alter table parity.usage_counters enable row level security;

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

insert into parity.schema_migrations (name) values ('20261128180000_parity_usage_quotas')
on conflict (name) do nothing;
