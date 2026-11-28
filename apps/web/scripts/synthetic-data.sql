-- Synthetic, production-sized data for drills and rehearsals. Nothing here is
-- real: every name, address and identifier is generated. Never load it into a
-- database that holds customer data.
--
--   psql -v runs=100000 -v scenarios_per_run=5 -f scripts/synthetic-data.sql <url>
--
-- Shape (for runs = 100,000, scenarios_per_run = 5):
--   200 organisations, 2,000 users and memberships, 1,000 projects and tokens,
--   100,000 runs, 500,000 scenarios, 40,000 run differences, 20,000 reviews,
--   100,000 audit entries, 2,000 encrypted artifact chunks (about 1 KiB each,
--   random bytes: production keeps artifacts in R2, not in PostgreSQL), and —
--   when the usage ledger exists — 40,000 managed runs reserved and settled
--   (80,000 ledger entries) plus credits.
--
-- The run triggers (organisation totals) fire for every row, as in production.

\set ON_ERROR_STOP on
\if :{?runs}
\else
  \set runs 100000
\endif
\if :{?scenarios_per_run}
\else
  \set scenarios_per_run 5
\endif

begin;

insert into x1991.organizations (id, slug, name, created_at, updated_at)
select 'org_syn' || g, 'syn-' || g, 'Synthetic ' || g, 1790000000000 + g, 1790000000000 + g from generate_series(1, 200) g;

insert into x1991.users (id, email, name, created_at, updated_at)
select 'user_syn' || g, 'person' || g || '@synthetic.invalid', 'Person ' || g, 1790000000000, 1790000000000 from generate_series(1, 2000) g;

insert into x1991.memberships (org_id, user_id, role, created_at, updated_at)
select 'org_syn' || (1 + (g - 1) % 200), 'user_syn' || g, case when g % 10 = 0 then 'org:admin' else 'org:member' end, 1790000000000, 1790000000000 from generate_series(1, 2000) g;

insert into x1991.subscriptions (org_id, product, plan, status, seats, provider, created_at, updated_at)
select 'org_syn' || g, 'parity', (array['free', 'pro', 'team'])[1 + g % 3], 'active', case when g % 3 = 2 then 10 end, 'local', 1790000000000, 1790000000000 from generate_series(1, 200) g;

insert into parity.projects (id, org_id, name, slug, environments, policy, created_at, updated_at)
select 'prj_syn' || g, 'org_syn' || (1 + (g - 1) % 200), 'service-' || g, 'service-' || g,
       '{"baseline":{"label":"production"},"candidate":{"label":"staging"}}'::jsonb,
       '{"unexpected_changes":"fail","environment_errors":"fail","inconclusive":"warn"}'::jsonb, 1790000000000, 1790000000000
  from generate_series(1, 1000) g;

insert into parity.project_tokens (id, project_id, name, token_hash, prefix, created_at)
select 'tok_syn' || g, 'prj_syn' || g, 'ci', md5('token' || g) || md5('salt' || g), 'pty_syn', 1790000000000 from generate_series(1, 1000) g;

insert into parity.runs (id, project_id, report_run_id, body_hash, verdict, exit_code, total, unchanged, changed, errors, inconclusive, skipped,
                         differences, requests, seed, baseline_url, baseline_revision, candidate_url, candidate_revision, pull_request,
                         repository, ref, config_fingerprint, tool_version, started_at, finished_at, duration_ms, policy, comparison,
                         token_id, artifact_prefix, chunk_count, artifact_bytes, data_key_id, created_at, scenario_rows)
select 'run_syn' || g, 'prj_syn' || (1 + (g - 1) % 1000), 'report-' || g, md5('body' || g),
       case when g % 5 = 0 then 'fail' else 'pass' end, case when g % 5 = 0 then 1 else 0 end,
       :scenarios_per_run, :scenarios_per_run - (case when g % 5 = 0 then 2 else 0 end), case when g % 5 = 0 then 2 else 0 end, 0, 0, 0,
       case when g % 5 = 0 then 2 else 0 end, :scenarios_per_run * 2, '42',
       'https://baseline.synthetic.invalid', 'base-' || (g % 97), 'https://candidate.synthetic.invalid', 'cand-' || (g % 89),
       case when g % 3 = 0 then g % 5000 end, 'synthetic/service', 'refs/heads/main', 'cfg-' || (g % 7), '0.1.0',
       1790000000000 + g * 60000::bigint, 1790000000000 + g * 60000::bigint + 4200, 4200,
       '{"unexpected_changes":"fail","environment_errors":"fail","inconclusive":"warn","verdict":"pass","exit_code":0,"violations":[]}'::jsonb,
       '{"status":"exact","body":"semantic","headers":["content-type"],"ignore":[],"arrays":"ordered","null_vs_missing":"distinct","numeric_tolerance":0}'::jsonb,
       'tok_syn' || (1 + (g - 1) % 1000), 'runs/syn/' || g, 1, 1024 + (g % 4096), 'k1', 1790000000000 + g * 60000::bigint, :scenarios_per_run
  from generate_series(1, :runs) g;

insert into parity.scenarios (id, run_id, position, scenario_id, name, outcome, source_kind, source_operation, tags, difference_count, mutating,
                              duration_ms, step_count, chunk_index, chunk_offset)
select 'scn_syn' || r || '_' || s, 'run_syn' || r, s, 'scenario-' || s, 'GET /orders/' || s,
       case when r % 5 = 0 and s <= 2 then 'changed' else 'unchanged' end, 'openapi', 'GET /orders/{id}', '["orders"]'::jsonb,
       case when r % 5 = 0 and s <= 2 then 1 else 0 end, false, 12 + s, 1, 0, s - 1
  from generate_series(1, :runs) r, generate_series(1, :scenarios_per_run) s;

insert into parity.run_differences (run_id, scenario_id, difference_id, step_id, kind, location, path)
select 'run_syn' || r, 'scenario-' || s, 'd' || s, 'get', 'value_changed', 'body', '$.total'
  from generate_series(5, :runs, 5) r, generate_series(1, 2) s;

insert into parity.reviews (id, project_id, scenario_id, difference_id, baseline_revision, candidate_revision, config_fingerprint,
                            classification, note, updated_by, created_at, updated_at)
select 'rev_syn' || g, 'prj_syn' || (1 + (g - 1) % 1000), 'scenario-' || (1 + g % 2), 'd' || g, 'base-' || (g % 97), 'cand-' || (g % 89), 'cfg-' || (g % 7),
       (array['regression', 'intentional', 'nondeterministic'])[1 + g % 3], '', 'user_syn' || (1 + g % 2000), 1790000000000 + g, 1790000000000 + g
  from generate_series(1, (:runs / 5)) g;

insert into parity.audit_log (id, org_id, project_id, actor_user_id, action, target_type, target_id, metadata, created_at)
select 'aud_syn' || g, 'org_syn' || (1 + (g - 1) % 200), 'prj_syn' || (1 + (g - 1) % 1000), null, 'run.ingested', 'run', 'run_syn' || g,
       jsonb_build_object('verdict', case when g % 5 = 0 then 'fail' else 'pass' end), 1790000000000 + g * 60000::bigint
  from generate_series(1, :runs) g;

insert into parity.blobs (key, data, size, created_at)
select 'runs/syn/' || g || '/0', decode(repeat(md5(g::text), 32), 'hex') , 512, 1790000000000 from generate_series(1, (:runs / 50)) g;

insert into parity.usage_counters (scope, metric, period, value, updated_at)
select 'org_syn' || g, 'runs', 'm:2026-11', :runs / 200, 1790000000000 from generate_series(1, 200) g;

commit;

-- The usage ledger, when the schema has it (it does not on the "previous state" of a rehearsal).
select to_regclass('x1991.usage_ledger') is not null as has_ledger \gset
\if :has_ledger
begin;
insert into x1991.usage_accounts (org_id, product, hard_limit_micro_usd, created_at, updated_at)
select 'org_syn' || g, 'parity', case when g % 4 = 0 then 20000000 end, 1790000000000, 1790000000000 from generate_series(1, 200) g;

insert into x1991.usage_ledger (id, org_id, product, kind, period, credit_id, amount_micro_usd, expires_at, reason, created_at)
select 'crd_syn' || g, 'org_syn' || g, 'parity', 'credit_grant', '2026-11', 'crd_syn' || g, 1000000, null, 'synthetic promotional credit', 1790000000000
  from generate_series(1, 200, 4) g;

insert into x1991.usage_ledger (id, org_id, product, meter, kind, period, subject_type, subject_id, rate_micro_usd, held_micro_usd, metadata, created_at)
select 'res_syn' || g, 'org_syn' || (1 + (g - 1) % 200), 'parity', 'runner_second', 'reservation', '2026-11', 'run', 'mrun_syn' || g, 50, 45000,
       '{"max_units":900}'::jsonb, 1790000000000 + g * 1000::bigint
  from generate_series(1, (:runs * 2 / 5)) g;

insert into x1991.usage_ledger (id, org_id, product, meter, kind, period, reservation_id, subject_type, subject_id, units, measured_units,
                                rate_micro_usd, amount_micro_usd, credit_micro_usd, billable_micro_usd, reason, metadata, created_at)
select 'ule_syn' || g, 'org_syn' || (1 + (g - 1) % 200), 'parity', 'runner_second', 'settlement', '2026-11', 'res_syn' || g, 'run', 'mrun_syn' || g,
       30 + g % 600, 30 + g % 600, 50, (30 + g % 600) * 50, 0, (30 + g % 600) * 50, 'Billed for execution.',
       jsonb_build_object('outcome', 'completed', 'execution_ms', (30 + g % 600) * 1000, 'queue_ms', g % 5000), 1790000000000 + g * 1000::bigint + 700000
  from generate_series(1, (:runs * 2 / 5)) g;
commit;
\endif

analyze;
