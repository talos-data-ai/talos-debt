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

Run everything below **on the server as the talos user** (over SSH). First done
on 28 December 2026: `app.talosksa.com` answers, with an empty database.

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

**4. Put the API settings on the server.** Start from your own settings file
(the one you use on your computer) and copy it straight to the server over SSH,
never by chat or email. On Windows, find the file in File Explorer, hold Shift,
right-click it and choose **Copy as path**. A `.env` file is often inside a
folder and hidden: `Get-ChildItem -Force <folder>` shows it. Then, in PowerShell
on your computer:
```powershell
scp "C:\Users\<you>\...\.env" talos@talos-server:/opt/talos/env/api.env
```
Then on the server, tidy it:
```bash
/opt/talos/app/deploy/scripts/clean-env.sh
```
It makes the file readable by the talos user only, removes Windows line endings,
the lines production refuses or compose sets itself (`WHATSAPP_DEV_*`,
`WHATSAPP_PHONE_NUMBER_ID`, `NODE_ENV`, `HOST`, `PORT`, `STORAGE_*`, `TRUST_PROXY`),
`PRICING_FILE` (a file on your computer, which the server cannot read, so the
API would stop at start; prices come back with the payment platform), and every
empty line such as `CONTACT_INBOX=` (an empty value is not "unset": an empty email
address fails its check and the API stops). It lists the names that are left,
never a value, so the list is safe to show.

Then add or change the production lines. Open the file with
`nano /opt/talos/env/api.env` (Ctrl+O, Enter to save, Ctrl+X to close), compare it
with `deploy/api.env.example`, and make sure it has:
```
AUTH_MODE=session
APP_URL=https://app.talosksa.com
WHATSAPP_CONNECT=meta
AI_FREE_TIER=false
PAYMENT_DRIVER=none
ZATCA_MODE=off
MAIL_DRIVER=microsoft365
MAIL_FROM=Talos <no-reply@talosksa.com>
MS_TENANT_ID=...
MS_CLIENT_ID=...
MS_CLIENT_SECRET=...
```
Keep each name once (remove the old line when you change one). Then make `WHATSAPP_TOKEN_KEY`, once, straight into the file:
```bash
echo "WHATSAPP_TOKEN_KEY=$(openssl rand -base64 32)" >> /opt/talos/env/api.env
grep '^WHATSAPP_TOKEN_KEY=' /opt/talos/env/api.env   # shown on your screen only
clear
```
Save that value **somewhere safe off the server** (the password manager) before
you clear the screen. It must never change once a company has connected its
WhatsApp number, and without it every company would have to connect again.

The settings file on your computer holds every key too: keep it out of folders
that sync to a cloud (OneDrive, Google Drive), or in the password manager.

`DATABASE_URL` and `WORKER_DATABASE_URL` come in step 6 (a line copied from your
computer points at your computer's database and is replaced there).

**5. Start the database and apply the migrations.**
```bash
cd /opt/talos/app/deploy
docker compose up -d db
docker compose run --rm tools /app/deploy/scripts/migrate.sh
```
Each migration runs in one transaction and is remembered with its fingerprint
in `deploy.applied_migrations`. A migration file changed after it was applied
stops the run (never edit an applied migration: add a new numbered file).

**6. Create the login roles.**
```bash
/opt/talos/app/deploy/scripts/save-login-roles.sh
```
It runs `scripts/create-login-roles.sh` in the tools job and writes
`DATABASE_URL` and `WORKER_DATABASE_URL` straight into `api.env` (replacing any
old ones), so the passwords never appear on the screen. It shows the safety
check (`PASS: login roles are set up safely`). The same command rotates the
passwords later (then `docker compose up -d`).

**7. Check the settings before starting.**
```bash
docker compose run --rm api node --input-type=module -e "const { loadConfig } = await import('./dist/src/config.js'); const { loadPricing } = await import('./dist/src/billing/pricing.js'); loadPricing(loadConfig()); console.log('Settings OK')"
```
It prints `Settings OK`, or names the setting that is wrong.

**8. Start everything.**
```bash
docker compose up -d
sleep 30
docker compose ps
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8080/
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8080/api/me
docker compose logs --tail 15 scheduler najiz
```
`db`, `api` and `web` show `healthy`, and `scheduler` and `najiz` `Up`. The two
`curl` lines print `200` (the dashboard) and `401` (the API answers and asks for a
login). The `80/tcp, 443/tcp, 2019/tcp` shown for `web` are only labels from the
Caddy image: the only port opened is `127.0.0.1:8080`. Then open
**https://app.talosksa.com** from any device: the login page shows.

**9. The first account.** The database starts empty. Accounts are made through
sign-up (**https://app.talosksa.com/signup**), the same door every client uses.
To try the live system:
- use a test company name (for example "Talos Test"): a company can sign up
  only once, so never a real client's name;
- use a test email such as `you+test@talosksa.com` (it arrives in your own inbox
  and keeps your real address free);
- add no real debtors and connect no WhatsApp number to it;
- the first 10 companies are founding members (a free first month). A test
  company takes one of those places, so give it back:
  ```bash
  /opt/talos/app/deploy/scripts/founding-place.sh                  # list, with each id
  /opt/talos/app/deploy/scripts/founding-place.sh --release <id>   # give the place back
  ```

**10. Test the email** (after Microsoft has applied the permission, docs/email.md):
```bash
docker compose run --rm api node dist/scripts/mail-test.js --to you@talosksa.com
```
"Forgot password" on the login page is a second test: the link arrives by email.

**11. Point Meta at the webhook.** In the Meta app (WhatsApp, Configuration):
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

## When something goes wrong

**The passphrase was typed wrong three times** (the screen stops with messages
about waiting for the disk, then an `emergency` or `dracut` prompt). Open the
disk by hand at that prompt, then carry on starting:
```bash
cryptsetup open /dev/nvme0n1p3 dm_crypt-0      # asks for the passphrase again
vgchange -ay                                    # mind the space before -ay
exit
```
If it still hangs, hold the power button, start again, and type the passphrase
slowly (the keyboard layout at that screen is English).

**The server started but cannot be reached** (Tailscale shows it offline, the app
does not load). At the laptop, log in and run `ip -4 addr show enp3s0`. No
`inet 192.168.100.201` line means it has no network: check the Ethernet cable is
in one of the router's LAN ports (lights on both ends), then
`sudo networkctl reconfigure enp3s0`. The address comes from the router (DHCP):
reserve `192.168.100.201` for the laptop in the router's settings so it never
changes, and label the cable.

**The app shows "Bad gateway" or error 502** while `docker compose ps` is healthy:
the tunnel's route must point to `http://127.0.0.1:8080`, not `localhost`
(Cloudflare: Networking, Tunnels, talos-server, Published application routes).

**A part keeps restarting:** `docker compose logs --tail 50 api` (or `scheduler`,
`najiz`, `web`) names the problem; a settings error is named exactly as in step 7.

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
- **Two-step login** on every Cloudflare, Tailscale, GitHub, Meta and Microsoft
  account that can change Talos's domain, server or code. In Cloudflare, Karam
  and Sal each have their own member account (Super Administrator); never share
  one login.
- **`CONTACT_INBOX`** (the website's contact form and the WhatsApp set-up help
  emails go there) and **`LEGAL_CR`** (Talos's 10-digit commercial registration,
  printed on the authorization letter) in `api.env`.

## Rotating secrets

- **Database login roles:** `deploy/scripts/save-login-roles.sh` (step 6), then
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
- **Prices on the server.** `PRICING_FILE` names a file, and the containers see
  only their own folders, so the prices file needs a read-only mount in
  `deploy/compose.yml` (or `PRICING_JSON`) when payments come back. Until then the
  billing page shows plans without prices.
