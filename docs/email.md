# Talos's email (password links, invitations, payment notices)

Talos sends its own emails: password reset links, invitations, failed-payment
warnings, contact form messages and alerts to Talos's team. In development they
are only written to `api/.data/mail`. In production they go out from
`no-reply@talosksa.com` through talosksa.com's Microsoft 365.

## How Talos sends (MAIL_DRIVER)

| Setting | What it does |
|---|---|
| `log` | Development: writes each email to a file. Refused in production. |
| `microsoft365` | Production: Microsoft 365 through Microsoft Graph, as an app with its own secret (`MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_CLIENT_SECRET`). The app may send only as the one mailbox in `MAIL_FROM`. |
| `smtp` | Any other email service (`SMTP_URL`), if Talos ever moves away from Microsoft 365. |

Why not Microsoft 365's SMTP with a password: Microsoft is switching off
passwords for SMTP (SMTP AUTH Basic authentication). It is off by default for
existing companies from the end of December 2026, and will be removed for good
after that. An app with a secret through Graph is what Microsoft recommends, and
it needs no user's password.

## Setting it up (once)

talosksa.com's DNS is at GoDaddy, and its Microsoft 365 came through GoDaddy.
The email records are already there and right:

| Record | Value today | Needed? |
|---|---|---|
| MX | `talosksa-com.mail.protection.outlook.com` | Done |
| SPF (TXT) | `v=spf1 include:secureserver.net -all` (GoDaddy's list, which includes Microsoft 365) | Done |
| DKIM (CNAME) | `selector1._domainkey` and `selector2._domainkey` pointing to Microsoft | Done. DKIM signing must also be on in Microsoft 365: the script below turns it on |
| DMARC (TXT) | `_dmarc`: `v=DMARC1; p=quarantine; ...` | Done |

So nothing changes in DNS. What is left is in Microsoft 365:

1. On a Windows computer, open PowerShell and run
   `powershell -ExecutionPolicy Bypass -File .\api\scripts\m365-mail-setup.ps1`.
   Sign in with the Microsoft 365 admin account when the windows open (twice:
   Entra, then Exchange). If an earlier run stopped half way, run it again
   with `-RemoveOldSecrets` at the end: it removes the secret that run made,
   which nothing uses.
2. The script makes the app "Talos Debt mail" (with no permission in Entra
   itself), the shared mailbox `no-reply@talosksa.com` (free, no licence), lets
   the app send as that mailbox only, turns on DKIM signing, and prints the
   settings. The secret is shown once: put it straight into the secret manager
   or `api/.env` on the server. Never in chat, email or the repository.
3. Wait up to 2 hours (Microsoft applies the permission slowly), then on the
   server: `npm run mail:test -- --to you@example.com`. The email should arrive
   in the inbox, not spam, from "Talos <no-reply@talosksa.com>".

The secret lasts 24 months. Before it ends, run the script again (it only makes
a new secret) and replace `MS_CLIENT_SECRET`.

### If the script is refused (GoDaddy's Microsoft 365)

Microsoft 365 bought through GoDaddy is managed partly by GoDaddy, and some
admin pages (making apps in Entra, Exchange PowerShell) may be closed. If the
script stops at step 1 or 2 with a permission error, there are two ways:

- **Move Microsoft 365 out of GoDaddy** ("defederate"): Microsoft and GoDaddy
  document it; mailboxes and email stay, and the company gets full control.
  Then run the script.
- **Use an email service for app emails** (`MAIL_DRIVER=smtp`), for example
  Brevo or Amazon SES, and keep Microsoft 365 for people's email. The service
  gives one more DKIM record and an SPF include to add at GoDaddy.

## Limits

Exchange Online lets one mailbox send to 10,000 people a day and 30 emails a
minute: far more than Talos needs for now. Emails to a refused address come
back to the shared mailbox, which an admin can open in Outlook.
