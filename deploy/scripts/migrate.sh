#!/usr/bin/env bash
# Apply the database migrations that have not run yet, in order, each in one
# transaction, and remember each one with its fingerprint (SHA-256).
#
# Run on the server through the tools job (docs/self-hosting.md):
#   docker compose run --rm tools /app/deploy/scripts/migrate.sh
#
# Needs ADMIN_DATABASE_URL (from db.env): the database's admin account, never
# talos_api or talos_jobs. Safe to run again: applied files are skipped. A file
# that changed after it was applied stops everything, because an applied
# migration must never be edited (CLAUDE.md): write a new numbered file instead.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
: "${ADMIN_DATABASE_URL:?Set ADMIN_DATABASE_URL (db.env): the admin account of the application database}"

run_sql() { PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning" psql -X "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -q "$@"; }

# The record of applied files, in its own schema that the application roles cannot see.
run_sql <<'SQL'
CREATE SCHEMA IF NOT EXISTS deploy;
REVOKE ALL ON SCHEMA deploy FROM PUBLIC;
CREATE TABLE IF NOT EXISTS deploy.applied_migrations (
  filename   text PRIMARY KEY,
  sha256     text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
SQL

shopt -s nullglob
files=("$ROOT"/db/migrations/*.sql)
if (( ${#files[@]} == 0 )); then
  echo "No migration files found in $ROOT/db/migrations" >&2
  exit 1
fi

applied=0
for file in "${files[@]}"; do
  name="$(basename "$file")"
  sum="$(sha256sum "$file" | cut -d' ' -f1)"
  recorded="$(run_sql -tA -v name="$name" <<'SQL'
SELECT sha256 FROM deploy.applied_migrations WHERE filename = :'name';
SQL
)"
  if [[ -n "$recorded" ]]; then
    if [[ "$recorded" != "$sum" ]]; then
      echo "STOP: $name was changed after it was applied. Never edit an applied migration: add a new numbered file." >&2
      exit 1
    fi
    continue
  fi
  echo "Applying $name"
  # The file and its record in one transaction: both happen, or neither.
  run_sql --single-transaction -f "$file" -v name="$name" -v sum="$sum" -f - <<'SQL'
INSERT INTO deploy.applied_migrations (filename, sha256) VALUES (:'name', :'sum');
SQL
  applied=$((applied + 1))
done

if (( applied == 0 )); then
  echo "The database is up to date (${#files[@]} migrations)."
else
  echo "Applied $applied migration(s). The database is up to date (${#files[@]} migrations)."
fi
