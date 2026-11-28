#!/usr/bin/env bash
# Local rehearsal of the migration and schema-rollback procedures
# (docs/operations/migrations.md, docs/operations/rollback.md).
#
#   scripts/rehearse-migrations.sh postgres://user:pass@127.0.0.1:port [runs]
#
# Takes a LOCAL, disposable PostgreSQL server (no database name in the URL), creates four
# scratch databases on it, and drops them at the end. It refuses a server that is not on a
# loopback address. Nothing here can reach staging or production.
#
#   A  fresh database → every migration → the whole test suite against it
#   B  the previous schema with data present → the new migration → the data is unchanged
#   C  the staging gate: "production" refuses the new migration until "staging" has applied
#      and verified the same file, then accepts it
#   D  schema rollback: the newest migration reverses while the ledger is empty, refuses once
#      it holds an entry, and the way out from there is a forward-fix migration through the
#      same gate
#
# [runs] sizes the synthetic data of step B (default 20000).
set -euo pipefail

SERVER="${1:?usage: rehearse-migrations.sh <local server url, no database> [runs]}"
SERVER="${SERVER%/}"
RUNS="${2:-20000}"
case "$SERVER" in *@127.0.0.1:*|*@localhost:*) ;; *) echo "refused: $SERVER is not a loopback server"; exit 1 ;; esac
PG_IMAGE="${PG_IMAGE:-postgres:17-alpine}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
STAMP="$(date +%s)"
FRESH="rehearse_fresh_$STAMP"; STG="rehearse_staging_$STAMP"; PRD="rehearse_production_$STAMP"
DOCKER=(docker run --rm --network host -i "$PG_IMAGE")
WORK="$(mktemp -d)"
NEWEST="$(ls "$HERE/../../supabase/migrations" | grep -E '^[0-9]{14}_.*\.sql$' | sort | tail -1 | sed 's/\.sql$//')"
PREVIOUS="$(ls "$HERE/../../supabase/migrations" | grep -E '^[0-9]{14}_.*\.sql$' | sort | tail -2 | head -1 | sed 's/\.sql$//')"

psql() { "${DOCKER[@]}" psql -X -q -A -t -v ON_ERROR_STOP=1 "$@"; }
cleanup() {
  for db in "$FRESH" "$STG" "$PRD"; do psql "$SERVER/postgres" -c "drop database if exists $db" >/dev/null 2>&1 || true; done
  rm -rf "$WORK"
}
trap cleanup EXIT
me() { (cd "$HERE" && DATABASE_URL="$1" MIGRATE_BY=rehearsal node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/migrate-env.ts local "${@:2}"); }
fingerprint() { # every table that existed before the newest migration
  psql "$1" -c "select format('select %L, count(*), coalesce(md5(string_agg(md5(t::text), '''' order by md5(t::text))), ''empty'') from %I.%I t;', table_schema || '.' || table_name, table_schema, table_name) from information_schema.tables where table_schema in ('parity', 'x1991') and table_type = 'BASE TABLE' and table_name not like 'usage\_%' escape '\' and table_name not in ('schema_migrations', 'migration_log') or table_name in ('usage_counters') and table_schema = 'parity' order by 1" \
    | psql "$1" -F ' ' | sort
}
expect_refusal() { # expect_refusal <pattern> <command...>
  local pattern="$1"; shift
  if "$@" > "$WORK/out.txt" 2>&1; then cat "$WORK/out.txt"; echo "   EXPECTED A REFUSAL, got success"; exit 1; fi
  grep -q -- "$pattern" "$WORK/out.txt" || { cat "$WORK/out.txt"; echo "   refused, but not for the expected reason ($pattern)"; exit 1; }
  grep -E "REFUSED|FAILED|BLOCKED" "$WORK/out.txt" | sed 's/^/   /'
}
for db in "$FRESH" "$STG" "$PRD"; do psql "$SERVER/postgres" -c "create database $db"; done

echo "A. Fresh database → all migrations → suite"
me "$SERVER/$FRESH" | sed 's/^/   /'
me "$SERVER/$FRESH" --status | tail -1 | sed 's/^/   /'
(cd "$HERE" && PARITY_TEST_DATABASE_URL="$SERVER/$FRESH" PARITY_DB_SSL=disable npx vitest run --no-file-parallelism 2>&1 | grep -E "Test Files|Tests |FAIL|×" | sed 's/^/   /')
me "$SERVER/$FRESH" --mark-verified "rehearsal: suite passed on the fresh database" | tail -1 | sed 's/^/   /'

echo "B. Previous schema ($PREVIOUS) with data → new migration ($NEWEST)"
for db in "$STG" "$PRD"; do me "$SERVER/$db" --up-to "$PREVIOUS" > /dev/null; done
me "$SERVER/$STG" --status | grep -E "PENDING|pending" | sed 's/^/   /'
for db in "$STG" "$PRD"; do "${DOCKER[@]}" psql -X -q -v ON_ERROR_STOP=1 -v runs="$RUNS" "$SERVER/$db" < "$HERE/scripts/synthetic-data.sql" > /dev/null; done
fingerprint "$SERVER/$STG" > "$WORK/before.txt"
fingerprint "$SERVER/$PRD" > "$WORK/prd_before.txt"
echo "   data present: $(awk '{s+=$2} END {print s+0}' "$WORK/before.txt") rows in $(wc -l < "$WORK/before.txt" | tr -d ' ') tables ($RUNS runs)"

echo "C. The staging gate"
echo "   production before staging has the migration:"
expect_refusal "not applied on staging" env STAGING_DATABASE_URL="$SERVER/$STG" bash -c "cd '$HERE' && DATABASE_URL='$SERVER/$PRD' node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/migrate-env.ts local --rehearse-as production"
echo "   staging applies it:"
me "$SERVER/$STG" --rehearse-as staging | grep -E "applied|Applied" | sed 's/^/   /'
fingerprint "$SERVER/$STG" > "$WORK/after.txt"
diff "$WORK/before.txt" "$WORK/after.txt" > /dev/null || { echo "   EXISTING DATA CHANGED:"; diff "$WORK/before.txt" "$WORK/after.txt"; exit 1; }
echo "   existing data unchanged: same row counts and content hashes in every pre-existing table"
echo "   production while staging is applied but not verified:"
expect_refusal "not marked verified" env STAGING_DATABASE_URL="$SERVER/$STG" bash -c "cd '$HERE' && DATABASE_URL='$SERVER/$PRD' node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/migrate-env.ts local --rehearse-as production"
me "$SERVER/$STG" --rehearse-as staging --mark-verified "rehearsal: checks passed on staging" | tail -1 | sed 's/^/   /'
echo "   production after staging verified it:"
(cd "$HERE" && STAGING_DATABASE_URL="$SERVER/$STG" DATABASE_URL="$SERVER/$PRD" MIGRATE_BY=rehearsal node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/migrate-env.ts local --rehearse-as production) | grep -E "Staging gate|applied|Applied" | sed 's/^/   /'
fingerprint "$SERVER/$PRD" > "$WORK/prd.txt"
diff "$WORK/prd_before.txt" "$WORK/prd.txt" > /dev/null || { echo "   EXISTING DATA CHANGED on production"; diff "$WORK/prd_before.txt" "$WORK/prd.txt"; exit 1; }
echo "   existing data unchanged on production"

echo "D. Schema rollback"
echo "   the newest migration, ledger empty:"
me "$SERVER/$PRD" --rollback "$NEWEST" | grep "rolled back" | sed 's/^/   /'
me "$SERVER/$PRD" --status | grep -E "PENDING" | sed 's/^/   /'
fingerprint "$SERVER/$PRD" > "$WORK/prd2.txt"
diff "$WORK/prd_before.txt" "$WORK/prd2.txt" > /dev/null || { echo "   EXISTING DATA CHANGED by the rollback"; exit 1; }
echo "   existing data unchanged by the rollback"
echo "   re-applied through the gate (staging still holds its verification):"
(cd "$HERE" && STAGING_DATABASE_URL="$SERVER/$STG" DATABASE_URL="$SERVER/$PRD" MIGRATE_BY=rehearsal node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/migrate-env.ts local --rehearse-as production) | grep -E "^  applied" | sed 's/^/   /'
echo "   an older migration, or one without a down script:"
expect_refusal "not the newest applied migration" bash -c "cd '$HERE' && DATABASE_URL='$SERVER/$PRD' node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/migrate-env.ts local --rollback '$PREVIOUS'"
echo "   the newest migration once the ledger holds an entry:"
psql "$SERVER/$PRD" -c "insert into x1991.usage_ledger (id, org_id, product, kind, period, created_at) values ('ule_rehearsal', 'org_syn1', 'parity', 'limit_change', '2026-11', 0)"
expect_refusal "no longer reversible" bash -c "cd '$HERE' && DATABASE_URL='$SERVER/$PRD' node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/migrate-env.ts local --rollback '$NEWEST'"
[[ "$(psql "$SERVER/$PRD" -c "select count(*) from x1991.usage_ledger")" == "1" ]] || { echo "   the refused rollback changed the ledger"; exit 1; }
echo "   refused rollback changed nothing (ledger entry still there)"

echo "   forward fix instead: a corrective migration, through the same gate"
FIXDIR="$WORK/supabase/migrations"; mkdir -p "$FIXDIR"; cp "$HERE/../../supabase/migrations/"*.sql "$FIXDIR/"
FIX="29990101000000_rehearsal_forward_fix"
cat > "$FIXDIR/$FIX.sql" <<SQL
-- Rehearsal only: stands in for the corrective migration of a real incident.
create index if not exists usage_ledger_created_at_idx on x1991.usage_ledger (created_at);
insert into x1991.schema_migrations (name) values ('$FIX') on conflict (name) do nothing;
SQL
fix() { (cd "$HERE" && PARITY_MIGRATIONS_DIR="$FIXDIR" MIGRATE_BY=rehearsal "$@"); }
expect_refusal "not applied on staging" fix env STAGING_DATABASE_URL="$SERVER/$STG" DATABASE_URL="$SERVER/$PRD" node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/migrate-env.ts local --rehearse-as production
fix env DATABASE_URL="$SERVER/$STG" node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/migrate-env.ts local --rehearse-as staging | grep -E "^  applied" | sed 's/^/   staging:    /'
fix env DATABASE_URL="$SERVER/$STG" node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/migrate-env.ts local --rehearse-as staging --mark-verified "rehearsal: forward fix verified on staging" > /dev/null
fix env STAGING_DATABASE_URL="$SERVER/$STG" DATABASE_URL="$SERVER/$PRD" node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/migrate-env.ts local --rehearse-as production | grep -E "^  applied" | sed 's/^/   production: /'
[[ "$(psql "$SERVER/$PRD" -c "select count(*) from pg_indexes where indexname = 'usage_ledger_created_at_idx'")" == "1" ]] || { echo "   the forward fix is not in place"; exit 1; }
echo "   drift: the applied forward-fix file is edited afterwards"
echo "-- edited after it was applied" >> "$FIXDIR/$FIX.sql"
expect_refusal "changed after it was applied" fix env DATABASE_URL="$SERVER/$PRD" node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/migrate-env.ts local --status

echo "   the record on production (x1991.migration_log):"
psql "$SERVER/$PRD" -F ' | ' -c "select action, environment, name, left(sha256, 12), duration_ms || ' ms' from x1991.migration_log order by seq" | sed 's/^/     /'
echo "Rehearsal passed."
