#!/usr/bin/env bash
# The first FOUNDING_LIMIT companies that sign up (10) are founding members and
# get their first month free (CLAUDE.md, Sign-up and onboarding). A company made
# only to test the live system takes one of those places; this gives it back.
# Run on the server as the talos user:
#
#   /opt/talos/app/deploy/scripts/founding-place.sh                  # list the founding members
#   /opt/talos/app/deploy/scripts/founding-place.sh --release <id>   # give that company's place back
#
# Releasing changes only founding_member (the company keeps its account and its
# 14-day trial, without the free month). It runs as the database admin in the
# tools job, because billing details are otherwise changed only by the system
# (the guard in migrations 0011 and 0020).

set -euo pipefail

cd "$(dirname "$0")/.."

if [[ "$(id -u)" -eq 0 ]]; then
  echo "Run this as the talos user, not as root." >&2
  exit 1
fi

psql_admin() {
  docker compose run --rm -T tools sh -c 'psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -q -X "$@"' psql "$@"
}

case "${1:-}" in
  "")
    psql_admin -P footer=off <<'SQL'
SELECT id, legal_name AS company, owner_email, created_at::date AS signed_up
FROM app.clients
WHERE founding_member
ORDER BY created_at;
SELECT count(*) AS founding_places_taken FROM app.clients WHERE founding_member;
SQL
    ;;
  --release)
    ID="${2:-}"
    if ! [[ "$ID" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
      echo "Give the company's id from the list, for example: --release 1b2c3d4e-..." >&2
      exit 1
    fi
    psql_admin -t -A -v id="$ID" <<'SQL'
BEGIN;
SET LOCAL app.actor_type = 'system';
WITH released AS (
  UPDATE app.clients SET founding_member = false
  WHERE id = :'id' AND founding_member
  RETURNING legal_name
)
SELECT coalesce((SELECT 'Released the founding place of ' || legal_name FROM released),
                'Nothing changed: that id is not a founding member.');
COMMIT;
SQL
    ;;
  *)
    echo "Usage: $0 [--release <company id>]" >&2
    exit 1
    ;;
esac
