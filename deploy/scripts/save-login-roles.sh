#!/usr/bin/env bash
# Create (or rotate) the database login roles talos_api and talos_jobs, and
# write their two connection URLs straight into the API settings file, so the
# passwords never appear on the screen or in a terminal scroll-back
# (docs/self-hosting.md, step 6). Run on the server as the talos user:
#
#   /opt/talos/app/deploy/scripts/save-login-roles.sh
#
# It runs scripts/create-login-roles.sh in the tools job against the database
# container, then replaces any DATABASE_URL and WORKER_DATABASE_URL lines in
# /opt/talos/env/api.env with the new ones. The settings file is changed only
# if both URLs came back and the safety checks passed. When rotating, run
# `docker compose up -d` afterwards: the old passwords stop working at once.

set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ENV_DIR="${TALOS_ENV_DIR:-/opt/talos/env}"
ENV_FILE="$ENV_DIR/api.env"

if [[ "$(id -u)" -eq 0 ]]; then
  echo "Run this as the talos user, not as root." >&2
  exit 1
fi
[[ -f "$ENV_FILE" ]] || { echo "No settings file at $ENV_FILE (step 4 first)." >&2; exit 1; }

umask 077
OUT="$(mktemp "$ENV_DIR/.roles.XXXXXX")"
NEW="$(mktemp "$ENV_DIR/.api.env.XXXXXX")"
cleanup() {
  local f
  for f in "$OUT" "$NEW"; do
    if [[ -f "$f" ]]; then shred -u "$f" 2>/dev/null || rm -f "$f"; fi
  done
  return 0
}
trap cleanup EXIT

cd "$DEPLOY_DIR"
# The database is named talos (deploy/compose.yml); the script asks for it as a check.
if ! echo talos | docker compose run --rm -T tools /app/scripts/create-login-roles.sh > "$OUT"; then
  echo "The login roles were not changed (see the message above). The settings file is unchanged." >&2
  exit 1
fi

grep '  PASS' "$OUT" || true

API_LINE="$(grep -E '^DATABASE_URL=postgres(ql)?://talos_api:' "$OUT" || true)"
JOBS_LINE="$(grep -E '^WORKER_DATABASE_URL=postgres(ql)?://talos_jobs:' "$OUT" || true)"
if [[ -z "$API_LINE" || -z "$JOBS_LINE" ]]; then
  echo "The two URLs did not come back. The settings file is unchanged; run this again." >&2
  exit 1
fi

# Keep every other line as it is, then add the two new ones.
grep -v -E '^[[:space:]]*(DATABASE_URL|WORKER_DATABASE_URL)=' "$ENV_FILE" > "$NEW" || true
printf '%s\n%s\n' "$API_LINE" "$JOBS_LINE" >> "$NEW"
chmod 600 "$NEW"
mv "$NEW" "$ENV_FILE"

echo "Saved DATABASE_URL and WORKER_DATABASE_URL in $ENV_FILE (not shown)."
echo "If the app is already running, restart it now: docker compose up -d"
