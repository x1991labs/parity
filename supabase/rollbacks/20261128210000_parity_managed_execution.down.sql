-- Reverses 20261128210000_parity_managed_execution.
--
-- Only while no managed run exists. A managed run is the subject of a usage reservation in
-- the ledger and, once it has a result, of a settlement: dropping it would leave financial
-- records that point at nothing. This script then stops and changes nothing; the way out from
-- there is a forward fix (docs/operations/rollback.md).
--
-- Destinations, challenges and switches are configuration and are dropped with the tables.
--
-- Shut the managed execution gate and roll the Worker back to a build that does not use these
-- tables FIRST. The build that introduced them reports "not ready" without them.
--
-- Run with:  scripts/migrate-env.ts <environment> --rollback 20261128210000_parity_managed_execution

do $$
begin
  if exists (select 1 from parity.managed_runs) then
    raise exception 'parity.managed_runs holds runs: this migration is no longer reversible. Fix forward instead.';
  end if;
end;
$$;

drop table if exists parity.managed_runs;
drop table if exists parity.managed_check_counters;
drop table if exists parity.managed_destinations;
drop table if exists parity.managed_executor_nonces;
drop table if exists parity.managed_executors;
drop table if exists parity.managed_settings;

delete from parity.schema_migrations where name = '20261128210000_parity_managed_execution';
