#!/usr/bin/env bash
# Prepare the server's folders and the database password, once
# (docs/self-hosting.md, "First start"). Run as the talos user, from the
# repository: ./deploy/scripts/prepare-server.sh
#
# Makes, if they are missing:
#   /opt/talos/env            the secret settings (api.env, db.env), talos only (700)
#   /opt/talos/env/db.env     the database admin password, random, never shown
#   /opt/talos/data/files     uploaded files, readable only by the app (uid 1000, 700)
#   /opt/talos/data/postgres  the database files (the database container owns them)
#
# It never changes or prints an existing secret. Running it again is safe.

set -euo pipefail

ENV_DIR="${TALOS_ENV_DIR:-/opt/talos/env}"
DATA_DIR="${TALOS_DATA_DIR:-/opt/talos/data}"
APP_UID=1000

if [[ "$(id -u)" == 0 ]]; then
  echo "Run this as the talos user, not as root (it asks for sudo when it needs it)." >&2
  exit 1
fi

for tool in openssl docker; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }
done

ME="$(id -un)"
[[ -d "$(dirname "$ENV_DIR")" ]] || sudo install -d -m 755 "$(dirname "$ENV_DIR")"
sudo install -d -m 700 -o "$ME" -g "$ME" "$ENV_DIR"
[[ -d "$DATA_DIR" ]] || sudo install -d -m 755 -o root -g root "$DATA_DIR"
sudo install -d -m 700 -o "$APP_UID" -g "$APP_UID" "$DATA_DIR/files"
sudo install -d -m 700 -o root -g root "$DATA_DIR/postgres"

DB_ENV="$ENV_DIR/db.env"
if [[ -e "$DB_ENV" ]]; then
  echo "Kept the existing $DB_ENV"
else
  # Letters and digits only, so it needs no escaping in a URL or in Compose.
  password="$(openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | cut -c1-40)"
  umask 077
  cat > "$DB_ENV" <<EOF
# The database admin account (postgres): only for the setup jobs and backups.
# The API never uses it. Made by prepare-server.sh; never commit or share it.
POSTGRES_PASSWORD=$password
ADMIN_DATABASE_URL=postgres://postgres:$password@db:5432/talos
EOF
  unset password
  echo "Made $DB_ENV with a new random database password"
fi
chmod 600 "$DB_ENV"

if [[ -e "$ENV_DIR/api.env" ]]; then
  chmod 600 "$ENV_DIR/api.env"
  echo "Found $ENV_DIR/api.env"
else
  echo "Next: put the API settings in $ENV_DIR/api.env (docs/self-hosting.md, step 4)"
fi
ls -la "$ENV_DIR"
