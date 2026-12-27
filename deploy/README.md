# deploy/

Talos in production on its own server. The runbook is `docs/self-hosting.md`.

| File | What it is |
|---|---|
| `compose.yml` | Every part of Talos: the database, the API, the scheduler, the Najiz worker, Caddy, and the setup jobs |
| `api.Dockerfile` | One image for the API, the scheduler and the Najiz worker (with Chromium and the database tools) |
| `web.Dockerfile` | The dashboard, built into files and served by Caddy |
| `Caddyfile` | Caddy: the dashboard, `/api` and `/webhooks` on one address, security headers, logs without tokens |
| `api.env.example` | The API's production settings, to copy to `/opt/talos/env/api.env` on the server |
| `scripts/prepare-server.sh` | Makes the server's folders and the database password, once |
| `scripts/clean-env.sh` | Tidies `api.env` after it is copied from a computer: Windows line endings, development and empty lines; lists the names only |
| `scripts/migrate.sh` | Applies new migrations, each once, in one transaction, with its fingerprint |
| `scripts/save-login-roles.sh` | Creates or rotates the database logins and writes their URLs straight into `api.env`, never on the screen |
| `scripts/founding-place.sh` | Lists the founding members, and gives back the place a test company took |
| `scripts/update.sh` | Updates the server to the latest `main` |

Secrets never go in this folder: they live in `/opt/talos/env` on the server.
