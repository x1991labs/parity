-- Reverses 20261129000000_parity_managed_probes.
--
-- Probes are not financial records: nothing is billed for one. They and the two columns go.
-- A destination verified through a probe stays verified; roll the Worker back to a build
-- that does not read these FIRST (and shut the managed execution gate), because the build
-- that introduced them reports "not ready" without them.
--
-- Run with:  scripts/migrate-env.ts <environment> --rollback 20261129000000_parity_managed_probes

drop table if exists parity.managed_probes;
alter table parity.managed_destinations drop constraint if exists managed_destinations_https_only;
alter table parity.managed_destinations drop column if exists last_verified_at;
alter table parity.managed_executors drop column if exists capabilities;

delete from parity.schema_migrations where name = '20261129000000_parity_managed_probes';
