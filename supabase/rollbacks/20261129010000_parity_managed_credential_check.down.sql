-- Reverses 20261129010000_parity_managed_credential_check.
--
-- One nullable column goes. It is not a financial record: what a run cost is in the ledger,
-- and why a run failed is in `failure_reason`, which stays. What is lost is the note, on runs
-- that finished, of what their credential check established. Roll the Worker back to a build
-- that does not write the column FIRST (and shut the managed execution gate), because the
-- build that introduced it reports "not ready" without it.
--
-- Run with:  scripts/migrate-env.ts <environment> --rollback 20261129010000_parity_managed_credential_check

alter table parity.managed_runs drop column if exists credential_check;

delete from parity.schema_migrations where name = '20261129010000_parity_managed_credential_check';
