#!/usr/bin/env bash
# Backup and restore drill against a disposable PostgreSQL.
#
#   scripts/restore-drill.sh postgres://user:pass@host:port/dbname
#
# Takes a logical backup of the database, restores it into a new database on the same server,
# and proves the copy is the original: same tables, same row counts, same content hash per
# table, same recorded migrations, and the migration runner finds nothing left to apply.
# It never touches the source database beyond reading it, and drops the copy at the end.
# Run it against a local or staging database. Do not point it at production from a laptop.
set -euo pipefail

SOURCE="${1:?usage: restore-drill.sh <database url>}"
PG_IMAGE="${PG_IMAGE:-postgres:17-alpine}"
COPY="restore_drill_$(date +%s)"
SERVER="${SOURCE%/*}"
DOCKER=(docker run --rm --network host -i "$PG_IMAGE")
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT

psql() { "${DOCKER[@]}" psql -X -q -A -t -v ON_ERROR_STOP=1 "$@"; }

# Every table in the two application schemas, with its row count and a hash of its contents.
fingerprint() {
  psql "$1" -c "select format('select %L, count(*), coalesce(md5(string_agg(md5(t::text), '''' order by md5(t::text))), ''empty'') from %I.%I t;', table_schema || '.' || table_name, table_schema, table_name) from information_schema.tables where table_schema in ('parity', 'x1991') and table_type = 'BASE TABLE' order by 1" \
    | psql "$1" -F ' ' | sort
}

started=$(date +%s)
echo "1. Backup (pg_dump, custom format)"
"${DOCKER[@]}" pg_dump --format=custom --no-owner --no-privileges "$SOURCE" > "$WORK/backup.dump"
echo "   $(wc -c < "$WORK/backup.dump" | tr -d ' ') bytes"

echo "2. Restore into a new database ($COPY)"
psql "$SOURCE" -c "create database $COPY"
trap 'psql "$SOURCE" -c "drop database if exists $COPY" >/dev/null 2>&1; rm -rf "$WORK"' EXIT
"${DOCKER[@]}" pg_restore --no-owner --no-privileges --exit-on-error --dbname "$SERVER/$COPY" < "$WORK/backup.dump"

echo "3. Compare"
fingerprint "$SOURCE" > "$WORK/source.txt"
fingerprint "$SERVER/$COPY" > "$WORK/copy.txt"
tables=$(wc -l < "$WORK/source.txt" | tr -d ' ')
rows=$(awk '{s+=$2} END {print s+0}' "$WORK/source.txt")
if ! diff "$WORK/source.txt" "$WORK/copy.txt" > "$WORK/diff.txt"; then
  echo "   MISMATCH between the original and the restored copy:"; cat "$WORK/diff.txt"; exit 1
fi
echo "   $tables tables, $rows rows: counts and content hashes identical"
migrations() { psql "$1" -c "select name from x1991.schema_migrations union all select name from parity.schema_migrations order by 1"; }
[[ "$(migrations "$SOURCE")" == "$(migrations "$SERVER/$COPY")" ]] || { echo "   recorded migrations differ"; exit 1; }
echo "   $(migrations "$SOURCE" | wc -l | tr -d ' ') recorded migrations identical"

echo "4. The migration runner finds nothing to apply on the copy"
# PARITY_DB_SSL=disable is for a local, disposable server only; the application refuses it in production.
out="$(cd "$(dirname "$0")/.." && DATABASE_URL="$SERVER/$COPY" PARITY_DB_SSL="${PARITY_DB_SSL:-disable}" npx tsx scripts/migrate.ts 2>&1)" || { echo "$out" | sed 's/^/   /'; echo "   the migration runner failed on the restored copy"; exit 1; }
echo "$out" | grep -q "^Nothing to do\.$" || { echo "$out" | sed 's/^/   /'; echo "   the restored copy has migrations left to apply"; exit 1; }
echo "   Nothing to do."

echo "Restore drill passed in $(( $(date +%s) - started )) s."
