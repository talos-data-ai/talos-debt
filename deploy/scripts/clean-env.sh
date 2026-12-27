#!/usr/bin/env bash
# Tidy the API settings file on the server, after copying it from a computer
# (docs/self-hosting.md, step 4). Run on the server as the talos user:
#
#   /opt/talos/app/deploy/scripts/clean-env.sh            # /opt/talos/env/api.env
#   /opt/talos/app/deploy/scripts/clean-env.sh <file>
#
# What it does, in place (the file stays readable by its owner only):
#   1. removes Windows line endings (a value ending in \r breaks the setting),
#   2. removes the lines production refuses or that deploy/compose.yml sets itself
#      (development overrides, NODE_ENV, HOST, PORT, STORAGE_*, TRUST_PROXY),
#   3. removes PRICING_FILE: it names a file on another computer, which the
#      containers cannot read, and the API stops at start when it is missing.
#      Prices come back with the payment platform,
#   4. removes empty settings ("NAME="): an empty value is not "unset" to the API,
#      and some fail their check (an empty CONTACT_INBOX is not an email address).
# Then it lists every setting with "ok", never a value, so the list is safe to
# show. It changes nothing else: check the result with step 7.

set -euo pipefail

FILE="${1:-/opt/talos/env/api.env}"

if [[ "$(id -u)" -eq 0 ]]; then
  echo "Run this as the talos user, not as root (the file must stay talos's)." >&2
  exit 1
fi
[[ -f "$FILE" ]] || { echo "No settings file at $FILE" >&2; exit 1; }

DROP='NODE_ENV|HOST|PORT|STORAGE_DRIVER|STORAGE_LOCAL_DIR|GCS_BUCKET|TRUST_PROXY|WHATSAPP_DEV_REDIRECT_TO|WHATSAPP_DEV_TEMPLATE|WHATSAPP_PHONE_NUMBER_ID|PRICING_FILE'

umask 077
TMP="$(mktemp "$(dirname "$FILE")/.clean-env.XXXXXX")"
trap 'rm -f "$TMP"' EXIT

# Names only ever go to the screen, never values.
awk -v drop="^(${DROP})\$" '
  { sub(/\r$/, "") }
  /^[[:space:]]*#/ || !/=/ { print; next }
  {
    name = $0; sub(/=.*/, "", name); gsub(/^[[:space:]]+|[[:space:]]+$/, "", name)
    value = substr($0, index($0, "=") + 1)
    if (name ~ drop)               { removed = removed "  " name " (not used in production)\n"; next }
    if (value ~ /^[[:space:]]*$/)  { removed = removed "  " name " (empty)\n"; next }
    print
  }
  END { if (removed != "") printf "Removed:\n%s\n", removed > "/dev/stderr" }
' "$FILE" > "$TMP"

chmod 600 "$TMP"
mv "$TMP" "$FILE"
trap - EXIT

echo "Settings now in $FILE:"
awk '!/^[[:space:]]*#/ && /=/ { name = $0; sub(/=.*/, "", name); print "  " name " ok" }' "$FILE"

for needed in DATABASE_URL WORKER_DATABASE_URL WHATSAPP_TOKEN_KEY; do
  grep -q -E "^${needed}=" "$FILE" || echo "Not set yet: $needed (see docs/self-hosting.md)"
done
