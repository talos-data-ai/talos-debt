#!/usr/bin/env bash
# Update Talos on the server to the latest main (docs/self-hosting.md, "Updating").
# Run as the talos user: /opt/talos/app/deploy/scripts/update.sh
#
#   1. fetch the latest main (only a fast-forward: never local changes)
#   2. build the images
#   3. apply new database migrations
#   4. restart what changed, and show the state

set -euo pipefail

DEPLOY="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DEPLOY/.."

if [[ -n "$(git status --porcelain)" ]]; then
  echo "The code folder has local changes. Stopped: nothing was updated." >&2
  git status --short >&2
  exit 1
fi

git fetch --quiet origin main
before="$(git rev-parse --short HEAD)"
git merge --ff-only --quiet origin/main
after="$(git rev-parse --short HEAD)"
echo "Code: $before -> $after"

cd "$DEPLOY"
docker compose build
docker compose run --rm tools /app/deploy/scripts/migrate.sh
docker compose up -d --remove-orphans
docker image prune -f >/dev/null
docker compose ps
