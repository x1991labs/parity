#!/usr/bin/env bash
# Backup and restore drill against a disposable PostgreSQL.
#
#   scripts/restore-drill.sh postgres://user:pass@host:port/dbname
#   scripts/restore-drill.sh --synthetic 100000 postgres://user:pass@host:port/postgres
#
# Takes a logical backup of the database, restores it into a new database on the same server,
# and proves the copy is the original: same tables, same row counts, same content hash per
# table, same recorded migrations, the append-only triggers still refuse changes, and the
# migration runner finds nothing left to apply. It prints how long each step took.
# It never touches the source database beyond reading it, and drops the copy at the end.
#
# --synthetic <runs> first builds its own source database on the given server (all migrations,
# then scripts/synthetic-data.sql sized by <runs>), drills that, and drops it afterwards. The
# database named in the URL is only used to connect; nothing in it is read or changed.
#
# Run it against a local or staging database. Do not point it at production from a laptop.
# What this drill cannot show is in docs/operations/backup-and-restore.md.
set -euo pipefail

SYNTHETIC=""
if [[ "${1:-}" == "--synthetic" ]]; then SYNTHETIC="${2:?--synthetic needs a number of runs}"; shift 2; fi
SOURCE="${1:?usage: restore-drill.sh [--synthetic <runs>] <database url>}"
PG_IMAGE="${PG_IMAGE:-postgres:17-alpine}"
STAMP="$(date +%s)"
COPY="restore_drill_$STAMP"
SERVER="${SOURCE%/*}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
DOCKER=(docker run --rm --network host -i "$PG_IMAGE")
WORK="$(mktemp -d)"
SCRATCH=""

psql() { "${DOCKER[@]}" psql -X -q -A -t -v ON_ERROR_STOP=1 "$@"; }
cleanup() {
  psql "$SERVER/postgres" -c "drop database if exists $COPY" >/dev/null 2>&1 || true
  [[ -n "$SCRATCH" ]] && psql "$SERVER/postgres" -c "drop database if exists $SCRATCH" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

now_ms() { python3 -c 'import time; print(int(time.time() * 1000))'; }
# Every client tool runs in a fresh container; its start-up is measured once and subtracted.
t0=$(now_ms); "${DOCKER[@]}" true; OVERHEAD=$(( $(now_ms) - t0 ))
timed() { # timed <label> <command...>: runs it, stores net milliseconds in LAST_MS
  local label="$1"; shift
  local start; start=$(now_ms)
  "$@"
  LAST_MS=$(( $(now_ms) - start - OVERHEAD )); (( LAST_MS < 0 )) && LAST_MS=0
  TIMINGS+=("$(printf '%-34s %8d ms' "$label" "$LAST_MS")")
}
TIMINGS=()

# Every table in the application schemas, with its row count and a hash of its contents.
fingerprint() {
  psql "$1" -c "select format('select %L, count(*), coalesce(md5(string_agg(md5(t::text), '''' order by md5(t::text))), ''empty'') from %I.%I t;', table_schema || '.' || table_name, table_schema, table_name) from information_schema.tables where table_schema in ('parity', 'x1991') and table_type = 'BASE TABLE' order by 1" \
    | psql "$1" -F ' ' | sort
}
migrate() { # migrate <url>: the plain runner, no env files, local TLS setting
  (cd "$HERE" && PARITY_SKIP_ENV_FILES=1 DATABASE_URL="$1" PARITY_DB_SSL="${PARITY_DB_SSL:-disable}" npx tsx scripts/migrate.ts 2>&1)
}

started=$(now_ms)
if [[ -n "$SYNTHETIC" ]]; then
  SCRATCH="restore_drill_src_$STAMP"
  echo "0. Synthetic source database ($SCRATCH): all migrations, then $SYNTHETIC runs"
  psql "$SERVER/postgres" -c "create database $SCRATCH"
  SOURCE="$SERVER/$SCRATCH"
  migrate "$SOURCE" >/dev/null
  load() { "${DOCKER[@]}" psql -X -q -v ON_ERROR_STOP=1 -v runs="$SYNTHETIC" "$SOURCE" < "$HERE/scripts/synthetic-data.sql" >/dev/null; }
  timed "generate synthetic data" load
  echo "   generated in $LAST_MS ms"
fi

echo "1. Backup (pg_dump, custom format)"
dump() { "${DOCKER[@]}" pg_dump --format=custom --no-owner --no-privileges "$SOURCE" > "$WORK/backup.dump"; }
timed "backup (pg_dump)" dump
size=$(psql "$SOURCE" -c "select pg_database_size(current_database())")
echo "   database $(( size / 1024 / 1024 )) MiB on disk, backup $(( $(wc -c < "$WORK/backup.dump") / 1024 / 1024 )) MiB ($(wc -c < "$WORK/backup.dump" | tr -d ' ') bytes), $LAST_MS ms"

echo "2. Restore into a new database ($COPY)"
psql "$SERVER/postgres" -c "create database $COPY"
restore() { "${DOCKER[@]}" pg_restore --no-owner --no-privileges --exit-on-error --dbname "$SERVER/$COPY" < "$WORK/backup.dump"; }
timed "restore (pg_restore)" restore
echo "   $LAST_MS ms"

echo "3. Compare"
fp_source() { fingerprint "$SOURCE" > "$WORK/source.txt"; }
fp_copy() { fingerprint "$SERVER/$COPY" > "$WORK/copy.txt"; }
timed "fingerprint source" fp_source
timed "fingerprint copy" fp_copy
tables=$(wc -l < "$WORK/source.txt" | tr -d ' ')
rows=$(awk '{s+=$2} END {print s+0}' "$WORK/source.txt")
if ! diff "$WORK/source.txt" "$WORK/copy.txt" > "$WORK/diff.txt"; then
  echo "   MISMATCH between the original and the restored copy:"; cat "$WORK/diff.txt"; exit 1
fi
echo "   $tables tables, $rows rows: counts and content hashes identical"
awk '$2 >= 1000 {printf "     %-36s %9d rows\n", $1, $2}' "$WORK/source.txt"
migrations() { psql "$1" -c "select name from x1991.schema_migrations union all select name from parity.schema_migrations order by 1"; }
[[ "$(migrations "$SOURCE")" == "$(migrations "$SERVER/$COPY")" ]] || { echo "   recorded migrations differ"; exit 1; }
echo "   $(migrations "$SOURCE" | wc -l | tr -d ' ') recorded migrations identical"
# Constraints, indexes and triggers came back with the data: same definitions on both sides.
objects() { psql "$1" -c "select 'index ' || indexdef from pg_indexes where schemaname in ('parity', 'x1991') union all select 'trigger ' || event_object_schema || '.' || event_object_table || ' ' || trigger_name || ' ' || event_manipulation from information_schema.triggers where trigger_schema in ('parity', 'x1991') union all select 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) from pg_constraint where connamespace in ('parity'::regnamespace, 'x1991'::regnamespace) order by 1"; }
[[ "$(objects "$SOURCE")" == "$(objects "$SERVER/$COPY")" ]] || { echo "   indexes, triggers or constraints differ"; exit 1; }
echo "   $(objects "$SOURCE" | wc -l | tr -d ' ') indexes, triggers and constraints identical"

echo "4. The restored copy behaves like the original"
# The append-only guarantees are triggers; a restore that lost them would silently allow edits.
if psql "$SERVER/$COPY" -c "select to_regclass('x1991.usage_ledger') is not null" | grep -q t; then
  if psql "$SERVER/$COPY" -c "update x1991.usage_rates set note = note" >/dev/null 2>"$WORK/err.txt"; then echo "   the restored usage tables accept UPDATE: append-only triggers were lost"; exit 1; fi
  grep -q "append-only" "$WORK/err.txt" || { echo "   unexpected error from the append-only check:"; cat "$WORK/err.txt"; exit 1; }
  echo "   usage ledger tables still refuse UPDATE"
fi
if psql "$SERVER/$COPY" -c "update parity.audit_log set action = action where seq = (select min(seq) from parity.audit_log)" >/dev/null 2>"$WORK/err.txt" && [[ "$(psql "$SERVER/$COPY" -c "select count(*) from parity.audit_log")" != "0" ]]; then
  echo "   the restored audit log accepts UPDATE: its trigger was lost"; exit 1
fi
echo "   audit log still refuses UPDATE"
run_migrate() { MIGRATE_OUT="$(migrate "$SERVER/$COPY")" || { echo "$MIGRATE_OUT" | sed 's/^/   /'; echo "   the migration runner failed on the restored copy"; exit 1; }; }
start=$(now_ms); run_migrate; TIMINGS+=("$(printf '%-34s %8d ms' "migration runner on the copy" "$(( $(now_ms) - start ))")")
echo "$MIGRATE_OUT" | grep -q "^Nothing to do\.$" || { echo "$MIGRATE_OUT" | sed 's/^/   /'; echo "   the restored copy has migrations left to apply"; exit 1; }
echo "   migration runner: Nothing to do."

echo "Timings (client tools run in containers; $OVERHEAD ms of container start subtracted from each):"
printf '   %s\n' "${TIMINGS[@]}"
echo "Restore drill passed in $(( ($(now_ms) - started) / 1000 )) s."
