-- Parity managed execution: what the credential check of a run established.
-- Requires 20261128210000_parity_managed_execution.
--
-- The engine's credential preflight is mandatory in a managed run and has three outcomes for
-- each environment: accepted, rejected, not established. A rejection stops the run (it is
-- already recorded as the run's failure reason). The other two do not, and a run whose
-- credentials were NOT ESTABLISHED must say so rather than look like one whose credentials
-- were checked. This column holds what the engine's report stated, for the run page:
--
--   parity.managed_runs.credential_check   { "baseline": "accepted" | "rejected" | "not_established",
--                                            "candidate": the same, "message": the engine's text }
--                                          Null: nothing was reported (the run never reached
--                                          the check, or has not finished). Null is not
--                                          "accepted". The engine redacts its text; it holds
--                                          no credential.
--
-- INERT until the managed execution gate (PARITY_MANAGED_EXECUTION=1) is opened, like the
-- table it extends.
--
-- Additive: one nullable column. Idempotent and self-recording (parity.schema_migrations).
-- Rollback: supabase/rollbacks/20261129010000_parity_managed_credential_check.down.sql.

alter table parity.managed_runs add column if not exists credential_check jsonb;

insert into parity.schema_migrations (name) values ('20261129010000_parity_managed_credential_check')
on conflict (name) do nothing;
