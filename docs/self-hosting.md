# Running Talos on its own server

Talos runs on one server of its own: a laptop in Jeddah with Ubuntu Server and
an encrypted disk, kept on all the time (decided by Karam, December 2026). This
page is the runbook: how it fits together, the first start, updates, and what
to do after a restart. The files are in `deploy/`.

## How it fits together

```
visitor ── https ──> Cloudflare ── Cloudflare Tunnel ──> cloudflared (on the server)
                                                              │
                                                     127.0.0.1:8080
                                                              │
                                    web (Caddy: the dashboard, and /api and /webhooks)
                                                              │
                                            api ── scheduler ── najiz
                                                              │
                                                  db (PostgreSQL 16 + pgvector)
```

- **web** (Caddy) serves the dashboard and forwards `/api/*` and `/webhooks/*` to
  the API, so both share `https://app.talosksa.com` and the login cookie stays
  first-party (step 4.10).
- **api**, **scheduler** and **najiz** are one image (`deploy/api.Dockerfile`) running
  three processes, with Chromium for the filing pack and the Najiz robot.
- **db** is PostgreSQL 16 with pgvector. The API and the workers connect as
  `talos_api` and `talos_jobs` (never as the admin account), as everywhere else.
- **tools** is not a service: it runs the one-off setup jobs (migrations, login roles).

## Security at a glance

- **No open router port.** Visitors reach the server only through the Cloudflare
  Tunnel. Caddy listens on `127.0.0.1:8080` only, and the database has no port on
  the server at all and no way out to the internet (`backend` network, internal).
- **Admins reach the server only through Tailscale**, with SSH keys (passwords are
  refused), behind the `ufw` firewall.
- **Every container** runs as an unprivileged user with a read-only file system,
  every Linux right dropped (`cap_drop: ALL`) and `no-new-privileges` (the database
  keeps the rights it needs to start, and is reachable only by the app).
- **Secrets live in `/opt/talos/env`** (readable by the talos user only), never in
  the repository, an image or a log. Images are built without any `.env` file
  (`.dockerignore`), and git ignores every `*.env` file.
- **Data lives in `/opt/talos/data`** on the encrypted disk: the database and the
  uploaded files (`STORAGE_DRIVER=local`, `/data/files` inside the containers).
- **The visitor's real address** reaches the API (Caddy takes it from Cloudflare's
  header, and the API believes only Caddy: `TRUST_PROXY`), so the login and sign-up
  limits count each visitor, not the proxy.
- **Logs** never hold tokens: Caddy's access log drops request headers, and both
  Caddy and the API drop everything after `?` in addresses (reset and invitation
  links carry their token there). Logs are capped at 5 files of 10 MB per part.
- **HTTPS** ends at Cloudflare; the tunnel to the server is encrypted. This means
  Cloudflare carries the dashboard's traffic, so it is one of Talos's service
  providers (see "Open points" below).

## Where things are on the server

| What | Where | Who can read it |
|---|---|---|
| The code (this repository) | `/opt/talos/app` | talos |
| API settings and secrets | `/opt/talos/env/api.env` | talos only (600) |
| Database admin password | `/opt/talos/env/db.env` | talos only (600) |
| Database files | `/opt/talos/data/postgres` | the database container |
| Uploaded files | `/opt/talos/data/files` | the app only (uid 1000, 700) |
| Tunnel connector | the `cloudflared` service | root |

## First start (once)

Done already on the server: Ubuntu Server with an encrypted disk, updates,
sleep turned off, SSH keys only, Tailscale, the `ufw` firewall, Docker, and the
Cloudflare Tunnel with `app.talosksa.com` routed to `http://127.0.0.1:8080` (write `127.0.0.1` rather than `localhost`, which may mean the IPv6 address first, where Caddy does not listen).

Run everything below **on the server as the talos user** (over SSH).

**1. Get the code.**
```bash
sudo install -d -m 755 -o talos -g talos /opt/talos
git clone https://github.com/talos-data-ai/talos-debt.git /opt/talos/app
cd /opt/talos/app
```

**2. Make the folders and the database password.**
```bash
./deploy/scripts/prepare-server.sh
```
It makes `/opt/talos/env` and `/opt/talos/data`, and writes `db.env` with a new
random database password (never shown). Running it again changes nothing.

**3. Build the images** (the first build takes several minutes).
```bash
cd /opt/talos/app/deploy
docker compose build
```

**4. Put the API settings on the server.** Start from `deploy/api.env.example`:
it lists every setting production needs. From your own computer, copy your
settings file straight to the server over SSH (never by chat or email), for
example in PowerShell:
```powershell
scp .\api.env talos@talos-server:/opt/talos/env/api.env
```
Then on the server:
```bash
chmod 600 /opt/talos/env/api.env
nano /opt/talos/env/api.env
```
Check it against `deploy/api.env.example`. In particular:
- **Remove** every development setting: `WHATSAPP_DEV_REDIRECT_TO`,
  `WHATSAPP_DEV_TEMPLATE`, `WHATSAPP_PHONE_NUMBER_ID`, `NODE_ENV=development`,
  `AUTH_MODE=dev`, `APP_URL=http://...`, `MAIL_DRIVER=log`, `AI_FREE_TIER=true`,
  and any `STORAGE_*` line (compose sets those).
- **Set** `AUTH_MODE=session`, `APP_URL=https://app.talosksa.com`, `AI_FREE_TIER=false`,
  `PAYMENT_DRIVER=none`, `ZATCA_MODE=off`.
- **Make** `WHATSAPP_TOKEN_KEY` once with `openssl rand -base64 32`, and keep a copy
  **somewhere safe off the server** (your password manager). It must never change
  once a company has connected its WhatsApp number.
- Leave `DATABASE_URL` and `WORKER_DATABASE_URL` for step 6.

**5. Start the database and apply the migrations.**
```bash
docker compose up -d db
docker compose run --rm tools /app/deploy/scripts/migrate.sh
```
Each migration runs in one transaction and is remembered with its fingerprint
in `deploy.applied_migrations`. A migration file changed after it was applied
stops the run (never edit an applied migration: add a new numbered file).

**6. Create the login roles.**
```bash
docker compose run --rm tools /app/scripts/create-login-roles.sh
```
Type `talos` when it asks for the database name. It prints `DATABASE_URL` and
`WORKER_DATABASE_URL` once: paste them straight into `/opt/talos/env/api.env`
(`nano`), and nowhere else.

**7. Check the settings before starting.**
```bash
docker compose run --rm api node --input-type=module -e "const { loadConfig } = await import('./dist/src/config.js'); loadConfig(); console.log('Settings OK')"
```
It prints `Settings OK`, or names the setting that is wrong.

**8. Start everything.**
```bash
docker compose up -d
docker compose ps
```
After a minute, `api` and `web` show `healthy`, and `scheduler` and `najiz` `running`.
Open **https://app.talosksa.com**.

**9. Test the email** (after Microsoft has applied the permission, docs/email.md):
```bash
docker compose run --rm api node dist/scripts/mail-test.js --to you@talosksa.com
```

**10. Point Meta at the webhook.** In the Meta app (WhatsApp, Configuration):
callback URL `https://app.talosksa.com/webhooks/whatsapp`, verify token = the
`WHATSAPP_VERIFY_TOKEN` in `api.env` (docs/whatsapp-onboarding.md).

## Updating

After a pull request is merged into `main`:
```bash
/opt/talos/app/deploy/scripts/update.sh
```
It fetches `main` (a fast-forward only; it stops if the code folder has local
changes), builds the images, applies any new migration, restarts what changed and
shows the state.

## Everyday commands

Run in `/opt/talos/app/deploy`:

| To | Run |
|---|---|
| See what runs and whether it is healthy | `docker compose ps` |
| Follow a log | `docker compose logs -f api` (or `scheduler`, `najiz`, `web`, `db`) |
| Restart one part | `docker compose restart api` |
| Stop everything | `docker compose down` (the data stays) |
| Start everything | `docker compose up -d` |
| Change a setting | edit `/opt/talos/env/api.env`, then `docker compose up -d` |

## After a power cut or a restart

1. Someone at the laptop types the **disk passphrase** (the disk is encrypted).
2. Everything else starts by itself: Docker brings back every container
   (`restart: unless-stopped`), and `cloudflared` and Tailscale are services.
3. Check from anywhere over Tailscale: `ssh talos@talos-server`, then
   `cd /opt/talos/app/deploy && docker compose ps`.

## Before any real client data

These are required before the first real debtor or file goes in:

- **Nightly encrypted backups off the server**, of the database (`pg_dump` through
  the tools job), the uploaded files (`/opt/talos/data/files`), and the settings
  (`/opt/talos/env`), plus **one real restore test**. Files on the server's disk
  exist nowhere else until this is in place. This is the next step (6.2).
- **A copy of `WHATSAPP_TOKEN_KEY`** in the password manager, apart from the server.
- **A new Microsoft 365 email secret** (the old one was shared in a chat): run
  `api/scripts/m365-mail-setup.ps1` again, delete the old secret in Entra, and put
  the new one only in `api.env`.
- **Monitoring**: an alert when `https://app.talosksa.com` stops answering (6.7).

## Rotating secrets

- **Database login roles:** run step 6 again, put the new URLs in `api.env`, then
  `docker compose up -d`. The old passwords stop working at once.
- **Database admin password:** change it in PostgreSQL, then in `db.env`.
- **Email secret:** `docs/email.md` (every 24 months, or after any leak).
- **`WHATSAPP_TOKEN_KEY`:** never (every connected company would have to connect again).

## Open points

- **Cloudflare is a new service provider.** Visitors' traffic to the dashboard
  passes through Cloudflare, which ends the HTTPS connection. The privacy policy
  lists Talos's service providers by kind ("cloud hosting in Saudi Arabia",
  WhatsApp, AI, email, payments) and has no line for this; adding one changes the
  policy's meaning, so it goes to the lawyer first (CLAUDE.md, Website).
- **Scripts in the dashboard are not limited by a Content Security Policy yet.**
  Caddy already forbids framing the page and changing its base address. A full
  policy needs the exact addresses that Meta's sign-up window and the new payment
  provider load, checked in a real browser.
