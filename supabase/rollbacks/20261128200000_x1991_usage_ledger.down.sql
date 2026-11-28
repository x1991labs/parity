-- Reverses 20261128200000_x1991_usage_ledger.
--
-- Only while the ledger is empty. Once it holds a single entry it is a
-- financial record, and dropping it is not a rollback but a loss: this script
-- then stops and changes nothing. The way out from there is a forward fix
-- (docs/operations/rollback.md).
--
-- Roll the Worker back to a build that does not use these tables FIRST. The
-- build that introduced them reports "not ready" without them.
--
-- Run with:  scripts/migrate-env.ts <environment> --rollback 20261128200000_x1991_usage_ledger

do $$
begin
  if exists (select 1 from x1991.usage_ledger) then
    raise exception 'x1991.usage_ledger holds entries: this migration is no longer reversible. Fix forward instead.';
  end if;
  if exists (select 1 from x1991.usage_accounts where hard_limit_micro_usd is not null) then
    raise exception 'A workspace has set a spending limit: this migration is no longer reversible. Fix forward instead.';
  end if;
  if exists (select 1 from x1991.usage_rates where created_by is distinct from 'migration') then
    raise exception 'A rate was added after the migration: this migration is no longer reversible. Fix forward instead.';
  end if;
end;
$$;

drop table if exists x1991.usage_open_reservations;
drop table if exists x1991.usage_ledger;
drop table if exists x1991.usage_accounts;
drop table if exists x1991.usage_rates;
drop function if exists x1991.usage_reject_change();

delete from x1991.schema_migrations where name = '20261128200000_x1991_usage_ledger';
