-- What a run actually showed, at run level.
--
-- `unchanged` alone does not say whether anything was exercised: two environments that both
-- answer 404 are "unchanged". The engine reports how the unchanged scenarios break down,
-- whether both environments started from the same state, and how much of the responses the
-- uploaded copy carries. One JSON column keeps those together:
--
--   { "matched": { "success": n, "expected_error": n, "unsettled_error": n, "unexpected_error": n },
--     "state":   { "status": "...", "message": "..." },
--     "shared":  "differences" | "full" | "outline" }
--
-- Null for runs uploaded before this column existed, and for reports that do not carry it.

alter table parity.runs add column if not exists coverage jsonb;

insert into parity.schema_migrations (name) values ('20261128190000_parity_run_coverage')
on conflict (name) do nothing;
