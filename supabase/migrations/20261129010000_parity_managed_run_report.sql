-- Parity managed execution: what a managed run's report carries, and what its credential
-- check established.
-- Requires 20261128210000_parity_managed_execution.
--
-- Two columns on parity.managed_runs, both about the report of a run:
--
--   share             How much of what the two environments returned the report carries:
--                     'full', 'differences' or 'outline' (the engine's disclosure levels).
--                     Chosen at admission, 'differences' unless the run asks otherwise; it
--                     travels in the signed job and the executor reduces the report to it
--                     before the report leaves the run process. A run admitted before this
--                     column existed is 'differences' too.
--
--   credential_check  { "baseline": "accepted" | "rejected" | "not_established" | "not_checked",
--                       "candidate": the same, "message": the engine's text, or the
--                       application's for "not_checked" }
--                     The engine's credential preflight cannot be switched off in a managed
--                     run and has three outcomes for each environment. A rejection stops the
--                     run (it is also the run's failure reason). The other two do not, and a
--                     run whose credentials were NOT ESTABLISHED must say so rather than look
--                     like one whose credentials were checked. "not_checked" (both sides):
--                     the check asked nothing, because no scenario of the plan is a read it
--                     can use; the executor says so in its result. Null: nothing was
--                     reported (the run never reached the check, or has not finished). Null
--                     is not "accepted". The engine redacts its text; it holds no credential.
--
-- INERT until the managed execution gate (PARITY_MANAGED_EXECUTION=1) is opened, like the
-- table it extends.
--
-- Additive: one nullable column and one with a default. Idempotent and self-recording
-- (parity.schema_migrations).
-- Rollback: supabase/rollbacks/20261129010000_parity_managed_run_report.down.sql.

alter table parity.managed_runs add column if not exists credential_check jsonb;
alter table parity.managed_runs add column if not exists share text not null default 'differences';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'managed_runs_share_level') then
    alter table parity.managed_runs add constraint managed_runs_share_level check (share in ('full', 'differences', 'outline'));
  end if;
end;
$$;

insert into parity.schema_migrations (name) values ('20261129010000_parity_managed_run_report')
on conflict (name) do nothing;
