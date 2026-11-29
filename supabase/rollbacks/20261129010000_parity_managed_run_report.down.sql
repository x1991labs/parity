-- Reverses 20261129010000_parity_managed_run_report.
--
-- Two columns go. Neither is a financial record: what a run cost is in the ledger, and why a
-- run failed is in `failure_reason`, which stays. What is lost is the note, on runs that
-- finished, of what their credential check established, and the record of how much of the
-- responses each run's report was asked to carry (the stored reports themselves are untouched
-- and say it too, in `run.shared`). Roll the Worker back to a build that does not read or
-- write the columns FIRST (and shut the managed execution gate), because the build that
-- introduced them reports "not ready" without them and cannot hand out a job.
--
-- Run with:  scripts/migrate-env.ts <environment> --rollback 20261129010000_parity_managed_run_report

alter table parity.managed_runs drop constraint if exists managed_runs_share_level;
alter table parity.managed_runs drop column if exists share;
alter table parity.managed_runs drop column if exists credential_check;

delete from parity.schema_migrations where name = '20261129010000_parity_managed_run_report';
