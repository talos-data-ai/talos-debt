# CLAUDE.md

Guidance for Claude Code (and any AI assistant) working in this repository.

## What this project is

Talos Debt Follow-up: a system that helps Saudi companies follow up with people who owe them money (couriers, workers, customers) until they pay.

- A **WhatsApp agent** sends scheduled reminders, answers debtors' questions using only the client's own records, records promises to pay, and reads payment receipts.
- A **client dashboard and CRM** shows every debtor, debt, message, payment and legal step, and lets client staff approve payments and handle disputes.
- When a debtor does not respond, the system prepares a **filing pack** for an execution request on Najiz (Ministry of Justice) and, with the client's approval, signs in to Najiz for the client, submits it and follows its status (see "Najiz rules").

Interface languages: Arabic (right to left) and English. Debtor message languages: Arabic, English, Urdu, Bengali, Hindi.

## Repository layout and ownership

| Folder | Contents | Owner |
|---|---|---|
| `/db` | PostgreSQL schema and migrations | Karam |
| `/api` | Back end API and WhatsApp webhook | Sal |
| `/api/src/intake`, `/api/src/import`, `/api/src/storage` and their routes (`debtors`, `imports`, `documents`, `enforceability`) | Getting data in (Phase 3): manual entry, Excel import, file storage, enforceability | Karam (agreed with Sal) |
| `/api/src/scheduler` | Scheduler that sends reminders, checks promises and marks debts ready for legal (runs as its own process: `npm run scheduler`). It lives in `/api` to share its database, WhatsApp and stop-rule code | Sal |
| `/api/src/najiz` | Najiz worker and robot that file on Najiz for clients (runs as its own process: `npm run najiz`) | Sal |
| `/web` | Client dashboard and CRM (React) | Sal |
| `/site` | The public website (Phase 7): a static site in Arabic and English | Sal |
| `/deploy` | Production on Talos's own server: Docker images, Compose, Caddy, setup and update scripts (`docs/self-hosting.md`) | Karam |
| `/docs` | Schema diagram and documentation | Both |

**Rule:** only edit files in your own area. Schema changes go to `/db/migrations` as a new numbered file, through a pull request reviewed by Karam. Never edit an existing migration that has been applied.

## Tech stack

- TypeScript everywhere
- Back end: Node.js (Fastify), plain SQL through `pg` (node-postgres). The SQL schema in `/db` is the source of truth; do not let an ORM generate or change tables.
- Front end: React + Vite, bilingual with full right-to-left support
- Database: PostgreSQL 15+ with `pgvector`, `pgcrypto`, `citext`
- WhatsApp: Meta WhatsApp Cloud API (webhooks in, Graph API out)
- AI: provider and model set by environment variables, behind one small interface so the provider can be swapped

## Database rules (`/db/migrations`)

The migrations, in order. Each one is applied once and never edited after it has run on a real database.

| File | What it adds | Written by |
|---|---|---|
| `0001_initial_schema.sql` | The schema: tables, RLS, triggers, views, roles | Karam |
| `0002_debtor_phones_last_inbound.sql` | `debtor_phones.last_inbound_at` and `app.whatsapp_window_open()` (24-hour rule) | Sal, reviewed by Karam |
| `0003_worker_policies.sql` | A `worker_all` policy on every RLS table, so the worker sees all clients without `BYPASSRLS` | Sal, reviewed by Karam |
| `0004_data_intake.sql` | `app.next_ref()` reference numbers, import reports, one record per instrument | Karam |
| `0005_scheduler.sql` | On `follow_up_tasks`: `approved_by`/`approved_at`, `tries`, `last_error`, `finished_at`, and at most one open reminder and one open legal task per debt | Sal, **waiting for Karam's review** (PR #10) |
| `0006_auth.sql` | Staff login: `auth` schema (passwords, sessions, reset and invitation links) reached only through `SECURITY DEFINER` functions; one account per email | Sal, **waiting for Karam's review** |
| `0007_notification_details.sql` | `app.notifications.data` (jsonb): the facts a notification is built from, so the dashboard shows it in Arabic or English | Sal, **waiting for Karam's review** |
| `0008_najiz_filing_data.sql` | What Najiz asks for: owner ID and unified number on `clients`, debtor name in parts, note place and due type on `instruments`, Najiz details on `legal_cases` (one open request per note), `legal_case_events` (status history, add only), document types `partners_decision` and `najiz_receipt` | Sal, **waiting for Karam's review** |
| `0009_najiz_runs.sql` | `najiz_runs` (one Najiz sign-in: stage, the Nafath number only while it is shown, why it stopped) and `najiz_run_items` (each note filed in it, step by step, with its request number); one running sign-in per client | Sal, **waiting for Karam's review** |
| `0010_signup_onboarding.sql` | Sign-up and onboarding: the three plans, billing period and state (`trial`, `active`, `unpaid`), the trial end, the terms accepted, the founding offer; `app.setup_missing()`, `app.client_messaging_block()` and `auth.sign_up()` | Sal, **waiting for Karam's review** |
| `0011_subscription_payments.sql` | Subscription payments: `billing_cards` (a token from the provider, card type, last four digits, expiry; one active per company), `billing_charges` (one row per try; its id is the provider's idempotency key; one in progress per company), the paid period, cancelling and the notices on `clients`, `cancelled` billing state, `app.free_until()` (founding members' free month), and a trigger so only the system changes billing details | Sal, **waiting for Karam's review** |
| `0012_invoices.sql` | Talos's tax invoices (7.8): the client's national address on `clients` and a VAT number check; `app.invoice_chain` (the last counter and hash, one chain for all clients, reached only through `app.invoice_chain_next()` and `app.invoice_chain_save()`); `app.invoices` (invoices and credit notes: XML, hash, ZATCA's answer; what was issued never changes, nothing is deleted, only the system writes; one invoice per paid charge) | Sal, **waiting for Karam's review** |
| `0013_whatsapp_connect.sql` | Each company's own WhatsApp number (Talos as a Meta Tech Provider): `sender_numbers` per company (`client_id`, display name review, Business app kept, RLS), `app.sender_secrets` (the company's sealed token and PIN, never readable by the API role) reached only through `app.save_whatsapp_number()`, `app.whatsapp_secret()` and `app.disconnect_whatsapp()`; Meta's id and refusal reason on templates, purpose `nafath_code`; `whatsapp_not_connected` in `app.client_messaging_block()`; `app.whatsapp_signup_stops` (where a company stopped in Meta's window, added only) | Sal, **waiting for Karam's review** |
| `0014_default_templates.sql` | Talos's own message templates in Arabic and English (first reminder, follow-up, last reminder, payment received, and the Nafath number to owners), worded for Meta's rules (1.16e); before, they existed only in the development seed | Sal, **waiting for Karam's review** |
| `0015_template_endings.sql` | Two English templates reworded for Meta's text rules: `payment_received` no longer ends with a variable and `payment_follow_up` no longer has two variables side by side (Meta refused the first on Talos's test account) | Sal, **waiting for Karam's review** |
| `0016_staff_takeover.sql` | Staff take over a conversation (1.15): `agent_paused_at` and `agent_paused_by` on `app.debtors` (who took over, from the same company) | Sal, **waiting for Karam's review** |
| `0017_held_replies.sql` | `app.held_replies` (1.11): the assistant's reply to a message written outside working hours, waiting for the next working time; one waiting per debtor, `sent` only with its message, never deleted, RLS and `worker_all` | Sal, **waiting for Karam's review** |
| `0018_webhook_retries.sql` | `attempts`, `next_try_at` and `gave_up_at` on `app.webhook_events` (1.12), and an index for the events still to process | Sal, **waiting for Karam's review** |
| `0019_document_answers.sql` | `ai.document_index` (1.14): which client documents were read for the assistant (`working`, `indexed`, `no_text`, `failed`, tries, pieces), removed with its document, RLS and `worker_all`; purposes `embed_document` and `embed_query` in `ai.agent_runs` | Sal, **waiting for Karam's review** |
| `0020_plans.sql` | Plans in the product (7.7): `debtor_limit` (250), a company's own price (`custom_monthly`, `custom_yearly`) and a change waiting for the renewal (`next_plan`, `next_billing_period`) on `clients`, all guarded like the billing details; charge reason `upgrade`; `app.active_debtors()`; a check that refuses a new active debtor above the limit (error `TLLIM`) | Sal, **waiting for Karam's review** |
| `0021_more_template_languages.sql` | Talos's four company templates in Urdu, Bengali and Hindi (1.10b), drafts until a native speaker checks them (`docs/template-review.md`); copied to companies only for the languages in `WHATSAPP_TEMPLATE_LANGUAGES` | Sal, **waiting for Karam's review** |

Other files in `/db`: `db/roles/login_roles.sql` and `db/roles/check_login_roles.sql` (login roles for development and production, see "Setting up a new database"), written by Sal and reviewed by Karam.

- Three schemas: `app` (business data), `ai` (document chunks, AI usage log), `audit` (append-only activity log).
- Primary keys are UUIDs. Money is `numeric(12,2)` in SAR, never floats. Times are `timestamptz` (UTC stored, Asia/Riyadh shown).
- **Tenant isolation:** every tenant table has `client_id`, and Row Level Security filters by it. Every API request must run inside a transaction that starts with:
  ```sql
  SET LOCAL app.client_id = '<client uuid>';
  SET LOCAL app.user_id   = '<user uuid>';      -- omit for system actions
  SET LOCAL app.actor_type = 'user';            -- or 'system', 'ai'
  ```
- Database roles: group roles `talos_app` (API, RLS applies) and `talos_worker` (scheduler and webhooks, sees all clients). Login roles `talos_api` (in `talos_app`) and `talos_jobs` (in `talos_worker`). Keep worker code small and careful.
  - The worker sees all clients through a `worker_all` policy on every RLS table (`0003_worker_policies.sql`), **not** through `BYPASSRLS`. `BYPASSRLS` is not inherited through membership, and managed databases do not let you grant it. No application role has any special attribute.
  - Any new table with Row Level Security needs a `worker_all` policy too. `db/roles/check_login_roles.sql` fails if one is missing.
  - The API account must never be in `talos_worker` (it would see every client). `assertRlsEnforced` refuses to start if it is.
  - Login roles are created by `db/roles/login_roles.sql`, the same file for development and production. See "Setting up a new database" below.
- The database already enforces these, so do not duplicate or fight them in code:
  - Approved payments recalculate `debts.amount_outstanding`; reaching zero marks the debt `paid` and cancels pending reminders.
  - A new open dispute marks the debt `disputed` and cancels pending reminders.
  - Changes to key tables are written to `audit.activity_log` automatically. The log cannot be edited or deleted.
  - A payment cannot leave `pending_approval` without a reviewer. A legal case cannot move past `ready` without approval.
  - A debt has at most one open (`pending` or `running`) `send_reminder` task and one open `mark_legal_ready` task (`follow_up_tasks_one_open`, 0005). Insert those with `ON CONFLICT ... DO NOTHING`; promise checks are not limited. `approved_by` and `approved_at` are set together or not at all.
- Dashboard numbers come from the views `app.v_debt_overview` and `app.v_client_totals`.

## Back end conventions (`/api`)

- Every query that touches client data goes through `withTenant(pool, ctx, fn)` in `api/src/db.ts`. It opens a transaction and sets `app.client_id`, `app.user_id` and `app.actor_type` with `set_config(..., true)`. Never query client tables outside it.
- The API connects as `talos_api` (member of `talos_app`). `assertRlsEnforced` stops the server from starting with a superuser or an RLS-bypassing role. Do not remove it.
- **Login (step 4.2)** lives in `api/src/login/`: email and password, an HttpOnly `talos_session` cookie, forgot and reset password by email, invitations. Passwords are hashed with scrypt in the API; tokens are stored only as SHA-256 digests in the `auth` schema (0006), which the API reaches only through its functions. Every request that changes something with the cookie must send `x-talos: 1` (cross-site request forgery). After 8 wrong passwords the account waits 15 minutes; logins are limited per address. Reset links last 1 hour and invitations 72 hours, each works once and ends every other session of that person. Removing someone's access ends their sessions at once.
- **Behind a proxy** (production: Caddy, `deploy/`), `TRUST_PROXY` names the proxy's address (IP addresses or CIDR ranges only, never `true`), so `req.ip` is the visitor's and the login, sign-up and contact limits count each visitor. Unset, forwarded headers are never trusted. The request log holds the method, the path without anything after `?` (reset and invitation links carry tokens there), the host and the visitor's address (`api/src/logging.ts`).
- `AUTH_MODE=dev` also accepts the development headers (`x-client-id`, `x-user-id`), checked against `app.users` under RLS. It is refused in production; production also needs `APP_URL` on https and a real way to send email (`MAIL_DRIVER=microsoft365` or `smtp`).
- Emails go through the `Mailer` interface (`api/src/login/mailer.ts`): written to `api/.data/mail` in development; in production through talosksa.com's Microsoft 365 (`MAIL_DRIVER=microsoft365`: `GraphMailer`, an app with its own secret sending through Microsoft Graph as the one mailbox in `MAIL_FROM`, never a password, as Microsoft is switching SMTP passwords off), or any other service by SMTP. Set up with `api/scripts/m365-mail-setup.ps1` and checked with `npm run mail:test -- --to <address>` (`docs/email.md`). Tests never call Microsoft. Bilingual, Arabic first.
- Notifications store their facts in `data` with an `event` (for example `receipt`, `dispute`, `legal_ready`, `summary`); the dashboard builds the text in the reader's language. `title` stays as an English fallback. Any new notification sets `data.event`.
- The database pools log and drop an idle connection the server closes (restart, failover); never remove that listener, or the process stops.
- Role checks use `requireRole` in `api/src/auth.ts`. Viewers can only read.
- Money stays a string end to end (`pg` returns `numeric` as text). Never convert amounts to JavaScript numbers.
- Validate params, query and body with zod (`parseOr400`). Return 404, not 403, for another client's records, so their existence is not revealed.
- One `pg` connection runs one query at a time: inside `withTenant`, await queries one after another (no `Promise.all` on the same connection).
- Tests live in `api/test`, run against a fresh `talos_test` database, and must cover tenant isolation and anything touching money.
- WhatsApp sending goes through `sendReminder` in `api/src/whatsapp/outbound.ts`. It checks stop rules, working hours, the phone and the template, saves the message as `queued`, calls Meta outside any transaction, then saves `sent` or `failed`. Do not call Meta from inside `withTenant`.
- Outside production, every message is redirected to `WHATSAPP_DEV_REDIRECT_TO` and sending is refused without it. Never remove this; fake debtors' numbers must never receive anything. The dev overrides are refused in production.
- Meta is behind the `WhatsAppSender` interface; tests use a fake sender. Tests never call Meta.
- The AI is behind the `LlmClient` interface in `api/src/ai/llm.ts`: OpenAI (`AI_PROVIDER=openai`, Sal, 22 December 2026) or Gemini; tests use a fake. `AI_MODEL` and `AI_EMBED_MODEL` left empty use the provider's defaults (`AI_DEFAULTS`: `gpt-6-luna` and `text-embedding-3-large`); a model of the other provider is refused at start. OpenAI is called with `store: false`; `OPENAI_REGION` (`global`, `eu`, `ae`) needs OpenAI's approval for the last two. Pieces of documents are only compared with a question embedded by the same model, so changing `AI_EMBED_MODEL` means reading the documents again. Call it outside any transaction. Every reply passes `checkReply` in `api/src/agent/decision.ts` before sending; a failed check sends the safe fallback reply and flags the conversation for staff.
- `AI_FREE_TIER=true` is for fake data only and is refused in production.
- **Receipts (1.13):** a picture or PDF a debtor sends is downloaded from Meta (`downloadMedia` on the `WhatsAppSender`, Meta's addresses only, at most `WHATSAPP_MEDIA_MAX_MB`), its type checked from its own bytes, and kept through `FileStorage` as the debtor's `payment_proof` (`source = 'whatsapp_inbound'`, linked from `messages.media_document_id`). The AI reads it (`receipt_read` in `ai.agent_runs`); `checkReceipt` keeps only a real receipt in riyals with a clear amount (text, two decimals), a real date at most a year old, and cleaned bank and reference. Only then a payment is made, always `pending_approval` (the AI never approves), on the debt whose amount still owed matches, otherwise the debt the conversation is about. The same file or bank reference on an earlier payment makes no second one (`receipt_again`); anything else is kept for staff (`file_sent`). The person is only thanked, never told the payment was received.
- **Staff replies (1.15):** `api/src/agent/staff.ts`, routes in `api/src/routes/conversation.ts` (`GET /api/debtors/:id/conversation`, `POST .../reply`, `POST .../assistant`). A reply by hand is free text, so it goes out only within 24 hours of the person's last message (`window_closed` otherwise: staff send a reminder template), in working hours, when the company may message, and never with banned wording (`hasBannedWording`, the same list as the AI's). It is saved `queued` with `sent_by`, Meta is called outside the transaction, and it takes the conversation over (`app.debtors.agent_paused_at`, 0016). While staff answer, `handleInbound` keeps the message (and any receipt) and tells staff (`needs_reply`) but does not ask the AI or reply; "hand back" clears it.
- **Held replies (1.11):** `api/src/agent/held.ts`. The assistant answers at any hour (Sal, 6 December 2026); only with `AGENT_REPLY_OUTSIDE_HOURS=false`, outside working hours the assistant's reply waits in `app.held_replies` (0017) instead of going out; any new message from the person replaces a waiting one. Each scheduler round sends the waiting replies of companies now in working hours through `sendFreeText` (the same checks as a reply by hand; the reply is marked `sent` in the transaction that saves its message, so it never goes out twice). If the 24-hour window closed first it expires and staff are told (`held_expired`); if staff took the conversation over it waits for them. Staff send it now, edited or not (`POST /api/held-replies/:id/send`), or drop it (`.../drop`); sending a held reply is not a takeover.
- **Webhook retries (1.12):** `api/src/scheduler/webhooks.ts`. An event whose processing failed (or stopped half way) stays unprocessed in `app.webhook_events`; each scheduler round tries it again with the same code as the live webhook (`processWhatsAppEvent`, `processPaymentEvent`): only events older than 5 minutes, claimed with `FOR UPDATE SKIP LOCKED` while setting the next try time (5, 15, 60 then 240 minutes), and given up after `MAX_ATTEMPTS` (5), logged for monitoring. A message saved but not answered is carried on from the saved message; one already answered is only marked done (`handleInbound` checks for its `reply` run). The scheduler gets the same AI and storage as the API for this (`createLlm`, `createStorage`).
- **Answers from the client's documents (1.14):** `api/src/ai/documents.ts`. Each scheduler round reads a few new PDFs of the types the assistant may answer from (`ANSWER_DOC_TYPES`: contracts, employment contracts, invoices and the company's `other` papers; never ID papers, receipts or legal packs), cuts the text into overlapping pieces and stores them with their embeddings (`embed` on the `LlmClient`, `AI_EMBED_MODEL`, 1536 numbers) in `ai.document_chunks`, keeping whose paper it is (`debtor_id`, or none for company-wide papers). A scan with no text is `no_text`; a failure is tried again after 30 minutes, 3 times at most (`ai.document_index`, 0019). The worker connection only claims documents; reading runs in `withTenant` as `system`. When a person writes (8 characters or more) and the company has pieces, `handleInbound` embeds the message outside any transaction and `searchDocuments` gives the AI the 4 closest pieces (score 0.5 or more) from that person's own papers and the company-wide ones only, never another debtor's. The prompt allows terms, dates, conditions and how to pay from them, never amounts: `checkReply` still refuses any amount not in the records. A failed search only means no documents, never a failed reply.
- The webhook (`/webhooks/whatsapp`) checks Meta's signature with `WHATSAPP_APP_SECRET` and uses the worker connection only to find the sender and store raw events; everything else runs inside `withTenant` with `actor_type = 'ai'`.
- Each test file starts from a freshly reset `talos_test` database (`api/test/setup.ts`).

### Sign-up and onboarding (7.5)

- **Sign-up** (`POST /api/signup`, `api/src/routes/onboarding.ts`): open to everyone, so it needs `x-talos: 1` and is limited per address. It goes through `auth.sign_up` (0010), the only door that creates a company, its owner and the owner's password before anyone is signed in, then signs the person in. A company or an email that already has an account is refused (`company_exists`, `email_taken`). The trial is `TRIAL_DAYS` (14); the first `FOUNDING_LIMIT` companies (10) are founding members. The terms version accepted is recorded (`TERMS_VERSION`, the same as in `site/src/legal.ts`, tested).
- **Setup** (`GET /api/onboarding`, `PATCH /api/onboarding/:step`, `POST /api/onboarding/files`): owners and admins save each step; everyone can read. Company papers go through `FileStorage` like every file, PDF only and at most 0.95 MB (Najiz), the bank letter may be a photo. The owner's ID number and the IBAN pass their check digits (in the browser too, `web/src/lib/ids.ts`). Only the last four digits of the ID ever leave the API (except in the filled authorization letter, below), and audit lines never hold it.
- **Nothing is sent before setup is done.** The needed steps are the company with its commercial registration, the owner, and the signed authorization letter (`app.setup_missing`). Once they are done the company becomes `active` and gets a `setup_done` notification. `app.client_messaging_block` says why a company may not message now (`setup_not_finished`, `account_not_active`, `no_authorization`, `payment_needed`, `trial_ended`, `subscription_ended`, `whatsapp_not_connected`): `sendReminder` checks it first, and the scheduler neither plans nor claims reminders for such a company. A failed payment or a trial that ended stops messages at once (Sal, 25 November 2026); payments come with 7.6.
- **The authorization letter** (`web/src/assets/authorization-letter.docx`, Arabic and English, approved by the lawyer; the API's copy `api/assets/authorization-letter.docx` must stay the same file, tested). Owners and admins download it filled in (`GET /api/onboarding/authorization-letter`, `api/src/onboarding/letter.ts`, 7.5c): only its blank lines change (the date, Talos's `LEGAL_NAME` and `LEGAL_CR`, the company's name, commercial registration and unified number, the owner's name and full ID number); the wording never does, and a template whose blanks moved is refused. The ID number is filled because Sal asked for it (6 December 2026): this letter is the only place the full number leaves the API, only to the company's own owners and admins, and each download is written to the audit log without the number. The position is always left to write by hand.
- **Motion** (Sal asked for a sleek, lively feel): one moment per screen, tied to what it shows. Beside login and sign-up, a shield draws itself and soft rings move slowly out from it (security and calm, Sal, 26 November 2026). On the plans, a line draws the path of a debt (WhatsApp, the legal file, Najiz) to the chosen plan and moves when another is chosen; in setup, a step just finished fills its segment and its content slides in; the last panel draws its check; on the website, the hero conversation plays once. Everything respects reduced motion.

### Subscription payments (7.6)

- **Moyasar** (approved by Sal, 26 November 2026), behind the `PaymentGateway` interface (`api/src/billing/gateway.ts`, `moyasar.ts`); `FakeGateway` in tests and development (`PAYMENT_DRIVER=fake`, refused in production). Tests never call Moyasar. Test keys only outside production, live keys only in production (checked at start).
- **The card number never reaches Talos.** The browser sends it straight to the provider (`tokenizeCard` in `web/src/api/http.ts`, with the public key) and gets a token; the cardholder confirms the card with their bank (3D Secure, 1 riyal held and released) and comes back to `/settings/billing?card=return`; the API checks the token with the provider (`confirmCard`). The token is never sent to the browser and never written to the audit log.
- **Charges** (`api/src/billing/billing.ts`): saved as `sending` before the provider is called (outside any transaction), finished after. The charge id is Moyasar's `given_id`, so a charge left `sending` by a crash is sent again with the same id (after 2 minutes) and is never taken twice. Paid only if the provider says paid for exactly our amount in riyals. Money is halalas (BigInt) and text, never a JavaScript number.
- **When:** the free time ends (`app.free_until`: the trial, plus a month for founding members), every renewal, and when the owner or an admin presses pay. The scheduler runs `runBilling` every round: charges what is due, sends charges left half way again, ends cancelled subscriptions, and sends the notices (trial ends in 3 days, trial ended, yearly renewal in 7 days), each once.
- **A failed payment stops messages and Najiz filing at once** (`payment_needed`), tries the card again after 1 day and 3 days, and emails the owner and admins. Paying starts everything again, with a new period from that day.
- **Cancelling** (`POST /api/billing/cancel`) keeps the service to the end of the paid period, then `subscription_ended`; it can be undone until then.
- **Webhook** `POST /webhooks/moyasar`: refused without our secret; stored first in `app.webhook_events` (safe twice); the payment is read back from the provider before anything changes. Test events are ignored in production and live ones elsewhere. A new webhook is confirmed on its own with the code Moyasar sends to it (`webhook_verification`).
- **The road to live payments** is in `docs/moyasar.md`; `npm run moyasar:sandbox` checks the test keys, a saved card and a charge against Moyasar's sandbox (test keys only, no database).
- **Prices** come from `PRICING_FILE` (the website's file), with value added tax worked out in halalas (`api/src/billing/pricing.ts`). Tests and sample data use made-up prices.
- **Screens:** Settings, then Billing (owners and admins), and a notice on every page when Talos has stopped for a payment reason (`BillingBanner` in `Shell.tsx`). The refund and cancellation policy is on the website (`/refunds/`).
- Every paid charge gets a tax invoice (7.8, below). Apple Pay needs the domain verified with Moyasar once the site is hosted.

### Plans (7.7)

- **What each plan does** (`api/src/billing/plans.ts`, the lists in `web/src/lib/plans.ts` and on the website): Follow-up is WhatsApp follow-up and the dashboard; Legal adds acting on the legal file (`PATCH /api/legal/:id/details`, approve, status by hand, the filing pack); Najiz adds filing and status checks on Najiz (`POST /api/najiz/runs`, `POST /api/najiz/checks`). `requirePlan(pool, plan)` after the role check refuses the rest with 402 `plan_needed` and the plan needed. Reading cases stays open on every plan (a company keeps its history). The screens hide what the plan does not include and say so (`usePlan`, `PlanNotice`).
- **Active debtors:** every plan covers `debtor_limit` (250) debtors who are not closed and have a debt still followed (`app.active_debtors()`). The database refuses a new active debtor above it, however debts come in (0020, error `TLLIM`); the debtor and import routes answer 409 `debtor_limit` with the limit, and an import that does not fit saves nothing. A company above its limit keeps following the debtors it has. The billing page and `GET /api/me` show the count.
- **Changing plan** (`POST /api/billing/plan`, owners and admins; `changePlan` in `billing.ts`), as the terms say ("A higher plan starts at once; a lower plan starts at the next period"): with no paid period running (trial, unpaid, ended), at once. During a paid period, a bigger plan at once, paying only the difference of the net prices for the share of the period left, with the tax on it, in halalas (`upgradePrice`; free under 1 riyal), as an `upgrade` charge whose failure changes nothing (no `unpaid`, never tried again); another period chosen with it starts at the renewal. A smaller plan or only another period waits for the renewal (`next_plan`), which `chargeClient` makes before charging. Refused while cancelling (`cancelling`) and with the company's own price (`custom_plan`). `GET /api/billing` lists every plan and period with what choosing it would do (`options`).
- **A company's own deal** (more than 250 debtors, "ask us for the price"): only Talos sets it, with `npm run plan:custom -- --client <id> --limit 600 --monthly 899 --yearly 8990` (or `--clear`), through the worker connection, written to the audit log. Its price replaces the plan's (`clientPrice`), listed like the prices file.
- The sample company (`dev/seed.sql`) and the screens' sample data are on the Najiz plan, so every screen can be shown; tests that check a smaller plan set it themselves.

### Tax invoices (7.8)

- **Only once Talos is registered for VAT:** invoices are made when `SELLER_VAT_NUMBER` and every other `SELLER_` detail are set (checked at start); without them payment emails stay receipts. The road to ZATCA is in `docs/zatca.md`.
- **Standard tax invoices** (clients are companies), UBL 2.1 XML from `api/src/billing/zatca/xml.ts`, written already in canonical form, so the hash is the SHA-256 of exactly those bytes (tested with a real canonicaliser and the UBL schema). Amounts stay text; the tax is always 15% of the net amount in halalas (`vatOn`, `splitTotal` in `pricing.ts`), so a price with tax included may come out a halala lower.
- **One chain for all clients:** take the next counter and previous hash with `app.invoice_chain_next()` and record the new hash with `app.invoice_chain_save()` in the same transaction as the invoice (`issueDocument` in `api/src/billing/invoices.ts`). Never write to the chain any other way.
- **When:** right after a payment is saved (`finishCharge` calls `invoiceCharge`; a problem never undoes a payment), and the scheduler's `runInvoices` makes missed ones (up to 30 days back) and sends waiting ones again. A refund (`payment_refunded` webhook) gets a credit note for what was given back.
- **ZATCA** behind the `ZatcaClient` interface (`api/src/billing/zatca/client.ts`): `FakeZatca` in tests and development, `FatooraClient` for `sandbox`, `simulation` and `core` (production only; production allows only `off` or `core`). Tests never call ZATCA. Clearance is called outside any transaction. Cleared: the client gets ZATCA's XML and QR code. Unreachable: the same document is sent again later, unchanged. Refused: never given out, logged for Talos, and issued again once the client fixes its details. `ZATCA_MODE=off` makes the documents (ready at once, basic QR code) without sending them, until Talos is connected.
- **The client's national address** is needed first: `POST /api/billing/cards` refuses with `invoice_details_missing` without it. `GET /api/billing/invoices`, `PATCH /api/billing/details` (owners and admins), and the PDF and XML at `/api/billing/invoices/:id/pdf` and `/xml`, only once ready. The PDF is read back from the XML and has the XML attached.
- **Connecting:** `npm run zatca:onboard -- --check` shows the certificate request without sending it (`api/src/billing/zatca/csr.ts`: the English name `SELLER_NAME_EN`, the unit `SELLER_UNIT` and the short national address `SELLER_SHORT_ADDRESS`, as certificates hold English letters only). `npm run zatca:onboard -- --mode sandbox|simulation|core [--otp <6 digits>]` makes the key and certificate request, passes ZATCA's compliance checks, and prints `ZATCA_CSID_TOKEN` and `ZATCA_CSID_SECRET` once for the secret manager. ZATCA cannot be reached from Claude's workspace.

### Each company's own WhatsApp number (Tech Provider, 1.16)

- **Reminders go out from the client company's own number and name**, never from a shared Talos number in production (debt collection is restricted in Meta's policy; a creditor reminding its own customers is not). Talos is a Meta **Tech Provider**; the steps in Meta and the whole flow are in `docs/whatsapp-onboarding.md`.
- **Connecting** (`api/src/whatsapp/connect.ts`, routes in `api/src/routes/whatsapp.ts`): owners and admins open Meta's window (Embedded Signup, `web/src/lib/embeddedSignup.ts`); the API exchanges the one-time code for the company's business token, subscribes the app to the account's webhooks, registers the number with a random PIN (not when the company keeps the WhatsApp Business app, coexistence), saves it with `app.save_whatsapp_number` (0013), then copies Talos's templates to the company and submits them to its account. Meta is called outside any transaction. `POST /api/whatsapp/retry` tries the failed steps again; `POST /api/whatsapp/disconnect` forgets the token.
- **The token and PIN are sealed** with AES-256-GCM and `WHATSAPP_TOKEN_KEY` (`api/src/whatsapp/seal.ts`) and never reach logs, the audit log, notifications or the browser. The API role cannot read `app.sender_secrets`; it gets one company's sealed token through `app.whatsapp_secret()`. Never change `WHATSAPP_TOKEN_KEY` once companies are connected.
- **Sending** (`sendReminder`) and **answering** (`handleInbound`) use the company's number with its own token (`accessToken` on the `WhatsAppSender` messages), and only templates Meta approved on the company's own account. A message to a company's number belongs only to that company (`metadata.phone_number_id`).
- **Nothing is sent without a working number**: `whatsapp_not_connected` in `app.client_messaging_block`. Setup shows WhatsApp as a needed step, but the company becomes active without it.
- **Meta's account webhooks** (`message_template_status_update`, `phone_number_name_update`, `phone_number_quality_update`, `account_update`) are stored like every webhook, then applied by `applyAccountChange`: the worker connection only finds the company and updates the number; templates and notifications are written for the company as `system`.
- `WHATSAPP_CONNECT`: `off`, `fake` (`FakeMetaConnect`, development and tests, refused in production) or `meta` (needs `META_APP_ID`, `META_CONFIG_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_TOKEN_KEY`). Tests never call Meta. Talos's shared test number stays for development and the pilot (`is_shared`); `WHATSAPP_TOKEN` is only for Talos's own number.
- **Connecting is made short (1.16d):** Meta's window is filled in with what Talos knows (`prefill` in `GET /api/whatsapp`, owners and admins only; `prefillSetup` adds the typed number and website), a guide shows each step of the window, a window closed early is kept (`POST /api/whatsapp/stops`, `app.whatsapp_signup_stops`), shows help for that step and emails Talos's team (`CONTACT_INBOX`, once per company every 30 minutes), and "Book a setup call" opens Talos's WhatsApp (`SUPPORT_WHATSAPP`).
- **Plan (Sal, 4 December 2026):** no partner for the pilot (each client signs in with a Facebook account and adds its own card in Meta); look again at a Solution Partner (360dialog's QR sign-up) at 20 to 30 clients.
- **Meta's rule and the wording (1.16e, decided 4 December 2026):** Meta's policy lists debt collection among what may not be done on WhatsApp. Messages are the company's own factual payment reminders, each tied to one record, with no pressure and no legal steps (agent rule 4); template names say "payment", never "debt". Talos's templates are in migration 0014 (two English ones reworded in 0015); the rules and the App Review text are in `docs/whatsapp-onboarding.md`. Meta refuses a template whose text starts or ends with a variable (even before a full stop) or has two variables side by side: `templateBodyProblem` checks this, `FakeMetaConnect` refuses the same, and a test runs it on every Talos template. Urdu, Bengali and Hindi (0021) go to companies only once their language is in `WHATSAPP_TEMPLATE_LANGUAGES` (default `ar,en`), after a native speaker's check (`docs/template-review.md`).
- **Screens:** Settings, then WhatsApp, and the WhatsApp step in setup (`web/src/pages/WhatsApp.tsx`, designs approved by Sal, 4 December 2026).

### Scheduler (Phase 2)

- **A separate process:** `npm run scheduler` (keeps running) or `npm run scheduler -- --once` (one round). It needs both `DATABASE_URL` (`talos_api`) and `WORKER_DATABASE_URL` (`talos_jobs`). Several copies can run at once.
- **The worker connection only finds and claims work** across clients (`claimTasks`, `recoverStaleTasks`, the planner's search). Everything else runs inside `withTenant` with `actor_type = 'system'`, so RLS and the audit log apply.
- **Never two reminders for one debt.** Tasks are claimed in one statement with `FOR UPDATE SKIP LOCKED`; the database allows one open (`pending` or `running`) reminder and one open legal task per debt (`follow_up_tasks_one_open`, migration 0005). Insert tasks with `ON CONFLICT ... DO NOTHING` (see `planNext`). Reminders go through `sendReminder`, never straight to Meta.
- **A task stopped half way** (crash, restart) is recovered after `SCHEDULER_STALE_MINUTES`: put back if nothing was saved; closed if its reminder was already saved; a reminder left `queued` is never resent (staff are told to check).
- **Stop rules are checked again when a task runs**, not only when it is planned: paid, promised or any open promise, disputed, paused (`paused_until`), legal, closed, debtor not active, no attempts left. A reminder sent by hand, or a reply from the debtor, moves the next one a full interval later. Outside working hours a task waits for the next working time (client time zone, `api/src/scheduler/time.ts`).
- **`auto_send = false`** (the default): reminders are planned but wait for staff (`GET /api/reminders/waiting`, `POST /api/reminders/approve`). Stop rules still apply at sending.
- **Templates:** first reminder, then follow-up, then `final_notice` for the last one (follow-up if there is no final notice template).
- **Promises:** every open promise gets a `promise_check` at 10:00 client time on the day after `promise_grace_days`. Kept, partly kept or broken is decided in SQL from approved payments made after the promise (money never becomes a JavaScript number). A receipt waiting for approval delays the check by a day. A new promise cancels older open ones.
- **Legal:** after `max_attempts` reminders and one more interval with no reply, the debt becomes `legal_ready` and the client is told. A reply after the last reminder goes to a person instead, and is not tried again until there is new contact.
- **Failures:** a temporary Meta error is retried (15, then 30 minutes, 3 tries in total); other failures fail the task and tell staff, and the debt is not planned again for a day.
- **Times the scheduler writes come from its own clock** (`deps.now`), so its later comparisons use the same clock. Tests use a fixed clock.

### Dashboard and CRM (Phase 4, `/web`)

- **One data interface, two sources.** Screens read and act only through `DataSource` (`web/src/api/source.ts`): `http.ts` is the real API, `demo.ts` is sample data for the design prototype and screen tests. Add a new call to both.
- **Money stays text** in the browser too: amounts are added and compared as whole halalas with BigInt (`web/src/lib/money.ts`), and typed amounts are cleaned to `"1250.50"` (`cleanAmount`). Never `Number()` an amount.
- **Every text in both languages.** Keys live in `web/src/i18n/en.ts` and `ar.ts` (the compiler and a test check they match, with the same placeholders). Arabic plurals use all six forms. Western digits in Arabic, as Sal decided. No em dashes.
- **Right to left for free:** CSS uses logical properties only (`inline-start`, `margin-inline-end`...). Mixed text (phone numbers, IDs, references) goes in `<bdi dir="ltr">`.
- **Look:** tokens in `web/src/styles/tokens.css`. Navy frame, emerald for money recovered (the brand `#0E9F6E`) and actions (`--action`, the darker `#0B7F58`, so white text passes 5:1), magenta only for wayfinding and legal. Light and dark (the toggle, or the device setting).
- **Roles in the screens follow the API:** viewers see no buttons that change anything (`useCanEdit`); only owners and admins change rules and the team; admins cannot touch owners. The API checks again, always.
- **API refusals in plain words:** `errorText` (`components/ui.tsx`) turns known codes into both languages; otherwise it shows the API's message, which names the field or rule.
- **Tests:** `npm test` (screen tests with sample data, English and Arabic) and `npm run e2e` (a real browser against the real API and a fresh dev database: every page in both languages, light and dark, desktop and phone, with accessibility checks, and every action checked through the API). Both run in CI. Add to them with every screen or action.

### Legal and Najiz (Phase 5)

- **One readiness check:** `api/src/legal/readiness.ts` (`missingForNajiz`) lists what Najiz still needs for a debt, in the order Najiz asks for it. The Legal list, the case page, the approval and the filing all use it, so they always agree. Najiz takes PDF files of at most 0.95 MB, so a photo of a paper or a bigger file does not count. The establishment contract is optional on Najiz.
- **Routes** (`api/src/routes/legal.ts`): `GET /api/legal`, `GET /api/legal/:debtId`, `PATCH .../details` (debtor name in parts, the note's city and due type; company details for owners and admins only), `POST .../approve` (5.2), `POST .../status` (5.3). The id is the debt id.
- **Approval** needs nothing missing, the pledge, and the owner's email and mobile (confirmed each time). It creates the case with `amount_claimed` = what is left and `amount_received` = the note's amount minus that, in SQL. Details are locked after approval.
- **Status by hand** needs approval first and the Najiz request number (digits only) for anything but withdrawn. On Najiz statuses (submitted, order issued, measures applied) the debt becomes `in_legal`. Every change adds a row to `legal_case_events` (add only).
- The browser only ever gets the last four digits of the owner's ID number.
- **Filing pack (5.1):** `api/src/legal/pack.ts` builds an Arabic page (English labels) from the case, the contact history and the list of files with their SHA-256, prints it with Chromium (`api/src/legal/pdf.ts`, behind the `PdfRenderer` interface, no network, no JavaScript), then joins the files with pdf-lib: PDFs page by page, JPEG and PNG as pages. A file that cannot be read is listed as not attached; the pack is still made. It is saved as a `legal_pack` document and linked from `legal_cases.pack_document_id`. Read inside the transaction, print and store outside it. Chromium is needed wherever the API runs (`npx playwright install --with-deps chromium`).
- **Filing from Talos (5.4):** the dashboard starts a run (`POST /api/najiz/runs` with approved debt ids; `GET /api/najiz/runs/:id`; `POST .../cancel`). The Najiz worker, its own process (`npm run najiz`, needs both database URLs and Chromium), claims it, signs in with the owner's ID, shows the Nafath number on the dashboard, and files each note step by step. Only claiming and recovering runs use the worker connection; the rest runs in `withTenant` as `system` with the person who started it.
- **The robot** (`api/src/najiz/robot.ts`, behind the `NajizSite` interface in `site.ts`) finds everything by the Arabic words Najiz shows, all kept in `WORDS`. Before every action it checks it is on the page it expects; on the review page it checks every value against Talos before pressing send. Anything else (a captcha, a changed page, a Najiz error, a value that differs) stops the run and tells staff (Najiz rule 6). It never guesses.
- **Never file a note twice by accident:** if Talos stops after pressing send without reading the request number (no confirmation, a crash), the note keeps the step `sending` and a new filing of it is refused (`najiz_check_first`) until staff check Najiz and either add the number by hand or confirm it is not there. A run whose worker stops answering for `NAJIZ_STALE_MINUTES` is stopped the same way.
- **The session:** a fresh browser context per run, only in memory, closed when the run ends. The Nafath number is kept only while it is shown. Logs hold run ids and plain words, never page content or session data.
- After filing: the case becomes `submitted` with its number, the debt `in_legal`, a `najiz_filing` event is added, a picture of Najiz's confirmation is saved as a `najiz_receipt` document, and the client gets a `najiz_filed` notification.
- Tests run the real robot in a real Chromium against a fake Najiz (`api/test/fake-najiz.ts`) with the same pages and words. Change the fake together with `WORDS`. Tests never open the real Najiz.
- **Status checks (5.5):** `POST /api/najiz/checks` (all open requests, or `debt_ids`) starts a `status_check` run: one sign-in and one Nafath approval, then the robot searches each request number in the execution list and reads its status and circuit. The case keeps the status exactly as Najiz writes it, with `najiz_status_checked_at`; a status that changed adds a `najiz_check` event and a `najiz_status` notification. Talos never changes the case's own status from a check. The dashboard explains "قيد المعالجة" and "قيد التنفيذ" in plain words (`web/src/lib/najiz.ts`) and shows any other status as Najiz writes it (Sal, 11 November 2026). A request Najiz cannot find stops the round.
- The Nafath number is not sent to the owner on WhatsApp yet: the template is written (`talos_nafath_number`, 0014) but needs Meta's approval and Talos's own number (1.10c). The dashboard asks staff to tell the owner instead.

### Website (Phase 7, `/site`)

- **Address and name (Sal, 25 November 2026):** the site lives at `https://debt.talosksa.com`. The product is **تالوس لتحصيل الديون** in Arabic and **Talos Debt Collection** in English; in Arabic text Talos is written تالوس, but the header next to the logo always says Talos.
- **Plain static pages, no script:** `npm run build` writes `site/dist`: home and pricing in Arabic (`/`, `/pricing/`) and English (`/en/`, `/en/pricing/`), the thanks and sorry pages after the contact form (not for search engines), `llms.txt`, `sitemap.xml`, `robots.txt`. Styles are inside each page and the fonts are served from the site, so nothing loads from another site. `npm run serve` shows it on port 4321.
- **Every word is in `site/src/content.ts`**, Arabic and English with the same shape (the compiler and a test check it). Say only what the product does today: the questions and answers are read and quoted by AI assistants. No prices, no client names, no em dashes (tested).
- **Settings, not addresses, numbers or prices in code:** `SITE_URL`, `APP_URL` (for "Sign in"), `FORM_URL` (the API's contact form route), `CONTACT_WHATSAPP`, `CONTACT_PHONE`, and `PRICING_FILE` (a JSON file kept outside the repository, see `Pricing` in `site/src/build.ts`; a wrong file stops the build). A production build (`NODE_ENV=production`) refuses to run without https addresses, both contact numbers and the prices.
- **Plans (Sal, 25 November 2026):** three plans (Follow-up, Legal, Najiz), each from 250 debtors, paid monthly or yearly; 14 days free; the first 10 companies get their first month free (`founding_offer` in the prices file, turned off once they have joined); no setup fee. The monthly and yearly switch is two radio buttons and CSS. The yearly saving is worked out from the text in halalas, never as a number. Each plan's card says it has everything in the plan before it, then lists only what it adds (Sal, 26 November 2026); `llms.txt` keeps every plan's full list. The lists live in `site/src/content.ts` and `web/src/lib/plans.ts`: change both. "Start your free trial" opens the dashboard's sign-up with the plan and period chosen. What each plan includes is enforced in the product (7.7, "Plans" above).
- **Terms of use, privacy policy and refund and cancellation policy** (`/terms/`, `/privacy/`, `/refunds/`, `site/src/legal.ts`): written from the PDPL and its regulations, in Arabic and English with the same sections; the Arabic text applies. All three were **approved by Sal's lawyer (26 November 2026)**, the refund and cancellation policy and the line of the terms that points to it last. Any change to their meaning goes back to the lawyer: set that page to false in `REVIEWED` until approved (the page then says it is a draft and a production build refuses to run) and change `TERMS_VERSION`. Talos's legal name, commercial registration, address (`LEGAL_ADDRESS`, and `LEGAL_ADDRESS_AR` for the Arabic pages) and privacy email are settings (`LEGAL_NAME`, `LEGAL_CR`, `PRIVACY_EMAIL`), never in the code; the values Sal gave are in `.env.example`. Say only what the product does; change these pages in the same pull request as any change to how personal data is used. Sign-up records `accepted_terms` with `TERMS_VERSION`.
- **Contact form:** a plain HTML form posted to `POST /api/public/contact` (`api/src/routes/contact.ts`), which emails it to `CONTACT_INBOX` and stores nothing, then sends the visitor to the thanks or sorry page in their language. Only from the website's address (Origin), a hidden field that only bots fill, 5 messages an hour per address. It is off (503) until the API has `SITE_URL` and `CONTACT_INBOX`.
- **Search engines and AI assistants:** each page has its canonical address, `hreflang` links to the other language, a description, and structured data for the company, the product and every question. `llms.txt` repeats the facts in plain English.
- Tests (`npm test`) build the site and check it in a real Chromium at desktop and phone sizes with accessibility checks. They run in CI.

### Getting data in (Phase 3)

- **One set of rules for every value that comes in.** `api/src/intake/normalize.ts` (phones, ID numbers, amounts, dates, list values in English or Arabic) and `api/src/intake/records.ts` (a whole debtor, debt or instrument) are used by both manual entry and the Excel import. Change a rule there, never in a route, so both stay the same.
- Errors stop a save and come back as `errors: [{ field, message }]`. Warnings never block (for example a wrong check digit in an ID number) and come back with the saved record.
- Phones are stored as `+E.164`. Saudi numbers may be typed as 05XXXXXXXX or 5XXXXXXXX (Excel drops the 0). Dates are Gregorian, day before month; Hijri dates are refused with a message.
- Reference numbers come from `app.next_ref('debtor' | 'debt')` (migration 0004): `D-000123`, `DBT-2026-0042`, per client, never repeated. A reference typed by the client is kept.
- **Several debts per debtor, each with its own instrument.** Instruments belong to the debtor; debts point to one. The same type and reference number (spaces and letter case ignored) is one instrument, shared by its debts (`instruments_one_per_reference`). Reuse it with `pickInstrument` instead of inserting a copy.
- New records are written with the bulk functions in `api/src/intake/write.ts` (one statement for a whole list, ids made in code).
- **Excel import:** one row per debt; rows with the same ID number are one debtor. Upload gives a check report and stores the parsed rows; nothing else is saved. Confirm checks the rows again against the current data and saves everything in one transaction, or nothing. Debtors already stored keep their details: only new debts and phones are added. Parsed rows are deleted from `app.imports` once the import is confirmed or cancelled. Limits: 5 MB, 5,000 rows.
- **Files:** go through `FileStorage` (`api/src/storage/storage.ts`), never straight to disk or a bucket. Store the bytes first (`storeFile`, outside the transaction), then the row (`insertDocumentRow`, inside it), and remove the file if the row fails. The file type comes from the file's first bytes (`detectFileType`), never from its name. Production on Talos's own server keeps files on its encrypted disk (`STORAGE_DRIVER=local` with an absolute `STORAGE_LOCAL_DIR`, set by `deploy/compose.yml`; a relative folder is refused in production), which must be in the nightly off-site backup; the Dammam bucket (`STORAGE_DRIVER=gcs`) stays possible (`docs/file-storage.md`).
- With `@fastify/multipart`, options passed to `req.file()` replace all the plugin's limits, so always pass the full `UPLOAD_LIMITS` (see `readUpload`).
- Enforceability (`/api/enforceability`): paper promissory notes and bills of exchange (`has_time_limit`) lose direct force one year after the new Enforcement Law starts. Set `ENFORCEMENT_LAW_START_DATE` once the date is published; until then they are flagged with no deadline.

## WhatsApp agent rules (must always hold)

1. **The AI never decides an amount.** Amounts, dates and references come from the database and are passed into the prompt. Validate every AI reply: any amount it mentions must match the record.
2. Answer only from the debtor's own records and the client's documents. If unsure, say a staff member will follow up, and flag it for a human.
3. A debtor saying the amount is wrong creates a dispute (which stops reminders). Do not argue.
4. No threats and no pressure. **Never mention legal steps on WhatsApp** (courts, Najiz, lawsuits, legal procedures), nor penalties or fines (1.16e, Meta's policy lists debt collection among what may not be done on WhatsApp): legal steps stay in the dashboard and on Najiz. If a debtor asks about them or refuses to pay, a person follows up. Never contact family or employers. Never mention other debtors.
5. Reminders and staff messages go out only inside the client's working hours and days (`app.follow_up_rules`). The assistant answers a person who writes at any hour (`AGENT_REPLY_OUTSIDE_HOURS=true`, Sal, 6 December 2026).
6. WhatsApp 24-hour rule: free-form replies only within 24 hours of the debtor's last message; otherwise use an approved template.
7. Store every inbound webhook in `app.webhook_events` first (unique event id), then process. Meta retries, so processing must be safe to repeat.
8. Log every AI call in `ai.agent_runs` (model, tokens, cost, structured output).
9. Reply in the debtor's preferred language.

## Najiz rules (must always hold)

Decided by Sal on 9 November 2026, after asking a lawyer: Talos may sign in to Najiz for its clients, and no power of attorney is needed.

1. **The client approves every sign-in** through Nafath on the owner's (or authorized person's) phone. The system never holds a Nafath or Najiz password.
2. **The client approves every filing** before it is submitted (the database already blocks a case moving past `ready` without approval).
3. **Nothing about the session is kept longer than needed.** Session data lives only for the sign-in it belongs to, encrypted, and is deleted when the task ends. It is never written to logs.
4. **Deleting a client account deletes all its Najiz data for good:** session data, saved request numbers and status history.
5. Every sign-in, filing and status check is written to `audit.activity_log` (who approved it, when, and the request number).
6. If Najiz shows anything unexpected (a changed page, an error, a captcha), stop and tell the client's staff. Never guess.

## Data and secrets

- **Never commit secrets.** Use `.env` (ignored by git); `.env.example` lists the variables.
- **Never commit real debtor or client data.** Development uses fake seed data only. Real data lives only in the Saudi-hosted production database.
- Uploaded files are personal data too: in production only on Talos's own server's encrypted disk in Saudi Arabia (`/opt/talos/data/files`, in the nightly backup) or the private Dammam bucket. Local development files go to `api/.data/` (ignored by git); never commit them.
- Production secrets live only in `/opt/talos/env` on the server (`api.env`, `db.env`, readable by the talos user only), never in the repository, an image or a log; git ignores every `*.env` file (`docs/self-hosting.md`).
- This repository is public: keep business plans, pricing and client names out of it.

## Build plan and progress

This is the full list of steps to build the product. Finished steps are ticked and crossed out, with where the work lives. Keep this list up to date in every pull request that finishes or adds a step, so whoever picks up next (Sal, Karam or Claude) knows where things stand.

Owner: **S** = Sal (API, worker, web, AI), **K** = Karam (database, infrastructure, accounts), **S+K** = together.

### Where things stand (last updated 28 December 2026)

- **Talos is live at `https://app.talosksa.com` (first start 28 December 2026)**, on its own server: the database with all 21 migrations, the API, the scheduler, the Najiz worker and the dashboard run in Docker, behind the Cloudflare Tunnel, with an empty database (no company yet). The first account is made through sign-up; a test company gives its founding place back with `deploy/scripts/founding-place.sh`. Next: the email test, the Meta webhook (6.4), the nightly off-site backup with a restore test (6.2), then the first real company. `talosksa.com` itself (the company's own page, not in this repository) went dark with the move to Cloudflare, as GoDaddy's forwarding went with it; Sal is linking it to its Replit site.
- **Talos runs on its own server (decided by Karam, December 2026):** a laptop in Jeddah with Ubuntu Server 26.04, an encrypted disk, SSH keys only, Tailscale for admins (Karam and Sal), the `ufw` firewall and Docker. `talosksa.com`'s DNS moved to Cloudflare (26 December 2026, every record copied, email unchanged), and a Cloudflare Tunnel routes `app.talosksa.com` to the server with no router port open. The production setup is in `deploy/` (database, API, scheduler, Najiz worker, Caddy serving the dashboard and the API on one address, hardened containers) with the runbook `docs/self-hosting.md`. Files are kept on the server's encrypted disk (`STORAGE_DRIVER=local` is now allowed in production with an absolute folder). Payments stay off (`PAYMENT_DRIVER=none`) until the new payment platform is chosen. Before real data: the nightly off-site backup with a restore test (6.2), a new Microsoft 365 email secret, and the privacy policy's line for Cloudflare (lawyer first).
- For Sal: the compiled API (`npm run build`, then `node dist/src/server.js`) finds the authorization letter at `dist/assets/`, two folders above `dist/src/onboarding/letter.js`, not at `api/assets/`; the image copies it there (`deploy/api.Dockerfile`).

- **Talos is registered for VAT (certificate sent by Sal, 8 December 2026):** 7.8b has started. Before the first invoice Sal confirms the name and commercial registration to print (the certificate's differ from `LEGAL_NAME`) and gives the national address and the English name; the runs against ZATCA happen on a machine that reaches it (`docs/zatca.md`).

- **Decided by Sal (6 December 2026):** every new screen is approved (staff replies and held replies, plans and billing, tax invoices); the assistant answers a person who writes at any hour (reminders still keep working hours); the authorization letter is filled with the owner's full ID number too (only the position is written by hand).

- **Plans are enforced in the product (7.7, 6 December 2026):** what each plan does (the legal file on Legal, filing on Najiz on Najiz), 250 active debtors per plan (refused by the database above it), changing plan from the billing page (a bigger plan at once paying the days left, a smaller one at the renewal), and a company's own deal set by Talos. Migration `0020_plans.sql` waits for Karam's review; the screens are approved by Sal (6 December 2026).

- **Phase 1 is built as far as it can go before Meta answers (5 December 2026):** receipts (1.13), staff taking over a conversation (1.15), held replies (1.11), webhook retries (1.12) and answers from the client's documents (1.14), all tested with a fake Meta and a fake AI. Their migrations `0016` to `0019` wait for Karam's review. Left in Phase 1: Meta's App Review (submitted, 1.16b), the first real run (1.9), the Urdu, Bengali and Hindi templates (1.10b) and the Nafath number on WhatsApp (1.10c).

- Merged: the database, the back end API, WhatsApp reminders out, and the WhatsApp agent that reads replies and answers them.
- **Meta verified the Talos business (2 December 2026).** Talos is becoming a Meta **Tech Provider**, so each client company connects its own WhatsApp number and debtors get reminders from the company's own number and name (1.16). The connect flow is built and tested with a pretend Meta (migration `0013_whatsapp_connect.sql` waits for Karam's review). Sal's steps in Meta (app settings, the two App Review videos, advanced access) are in `docs/whatsapp-onboarding.md` (1.16b). Decided (Sal, 4 December 2026): no partner for the pilot, each client adds its own card in Meta; a Solution Partner is looked at again at 20 to 30 clients (1.16c). Connecting is made short: Meta's window filled in, a guide, help where it stopped and a setup call (1.16d). Meta's policy lists debt collection among what may not be done on WhatsApp, so the wording was decided (1.16e): the company's own factual payment reminders, no legal steps on WhatsApp; Talos's Arabic and English templates are in migration `0014_default_templates.sql` (Karam's review), and the App Review text is ready. Meta approved App Review on 18 December 2026 (both WhatsApp permissions). The app is published. Next: the first real connection of a company's own number once the API is hosted (6.4).
- Phase 2 (the scheduler) is built: automatic reminders (or staff-approved ones), promise checks, the legal-ready step and a daily summary. Tested with a fake WhatsApp sender only. Its migration `0005_scheduler.sql` is in Karam's area and waits for his review.
- Phase 3 (getting data in) is built on the API side: manual entry, Excel import with a check report, document upload and the enforceability summary. The screens for them come in Phase 4. Files are stored locally in development; the Dammam bucket is set up with step 6.1 (3.3b).
- **The first real WhatsApp run worked (1.9, 13 December 2026):** a reminder through the real Meta to Sal's phone, his reply read by Gemini (`gemini-3.5-flash-lite`; 2.5 Flash is closed to new users) and answered on WhatsApp, the promise saved. Receipts, documents and a company's own number (1.16) are still tested with fakes only.
- Phase 4 (the dashboard and CRM) is built and tested: login with email and password, overview, debtors, debtor page with documents, approvals, legal list, notifications, Excel import, adding debtors, settings and team, in Arabic and English, light and dark, phone and desktop. Its migrations `0006_auth.sql` and `0007_notification_details.sql` wait for Karam's review.
- Talos is hosted on its own server (above). Email sending through Microsoft 365 is built (13 December 2026, `docs/email.md`): talosksa.com's DNS records are already right; the settings are on the server; left is the test email (`docs/self-hosting.md`, step 10) and a new secret before real data.
- The database setup is ready for a managed database (no superuser needed): the migrations, then one script. It was tested on a simulated one; see "Setting up a new database".
- **Working on now: Phase 5** (legal escalation and Najiz filing). Meta verified the business on 2 December 2026; the rest of Phase 1 comes after Phase 5. Sal's screen recordings of the Najiz steps are written up in `docs/najiz-filing.md`. Its data is in migration `0008_najiz_filing_data.sql`, waiting for Karam's review. Built: the Legal page, the case page with approval (5.2), status by hand (5.3) and the note template (5.0b), designs approved by Sal. Built too: the filing pack PDF (5.1) and filing from Talos (5.4, migration `0009_najiz_runs.sql` waiting for Karam's review), and status checks on Najiz (5.5), both tested against a fake Najiz only: the first real run needs Sal watching (5.4b). Services after filing (5.6) are a later feature (Sal, 11 November 2026). Phase 5 is done apart from 5.4b and 5.6; next is the rest of Phase 1.
- **Phase 7 started (25 November 2026):** the website at `debt.talosksa.com` with search engine and AI assistant pages, the pricing page and the contact form (7.1 to 7.4) is in `/site`. Sign-up and onboarding (7.5) are built and tested end to end: first the plan (one only, each with its full list of features), then the account and the terms, then setup step by step; no card until the trial ends (Sal). Migration `0010_signup_onboarding.sql` waits for Karam's review. The terms of use, the privacy policy (on the website) and the authorization letter are approved by the lawyer. Subscription payments with Moyasar (7.6) are built and tested with a fake provider: cards added in the browser straight to the provider, charges at the end of the trial and every period, retries, cancelling, the billing page and notices. Migration `0011_subscription_payments.sql` waits for Karam's review. The refund and cancellation policy is approved by the lawyer (7.6c); Sal is opening the Moyasar account (7.6b). Moyasar's servers cannot be reached from Claude's workspace, so the first sandbox run happens where the API is hosted or on a developer's machine. Tax invoices (7.8) are built and tested with a fake ZATCA: one invoice per payment in one chain, clearance, credit notes for refunds, the national address and the invoices on the billing page (designs approved by Sal, 6 December 2026). Migration `0012_invoices.sql` waits for Karam's review. Connecting to ZATCA (7.8b) needs Talos's VAT registration first. Billing in the dashboard and plans (7.7) are built.
- Planned but not started: the usability check with a pilot client (4.0c). The dashboard already has a Legal page listing debts ready for legal, where Phase 5 adds the filing.
- For Karam: the document upload (`api/src/storage/documents.ts` `DOC_TYPES` and `CLIENT_DOC_TYPES` in `routes/documents.ts`) does not take the new types `partners_decision` and `najiz_receipt` from migration 0008 yet. Partners' decisions are optional on Najiz, so this blocks nothing today; the receipt is needed for 5.4.
- For Karam: the Excel import cannot read a workbook whose cell comments were saved by some tools (openpyxl, found by the end-to-end run); files saved by Excel are fine. `exceljs` fails on them in `api/src/import/parse.ts`.

### Pick up here

1. Pull `main`, then `docker compose up -d` and `./scripts/db-reset.sh` (fresh dev database with fake data).
2. `cd api && npm install && npm test` (all tests must pass before you change anything).
3. Choose the next unticked step for your area below, and work on a branch named `<you>/<step>`.
4. Open a pull request into `main` (not into another feature branch), and tick the step here in the same pull request.

### Setting up a new database (production or staging)

Run these in order, as the admin account the provider gives you (it does not need to be a superuser):

1. Ask the provider to enable the `vector`, `pgcrypto` and `citext` extensions on the database, if the admin cannot.
2. Every file in `db/migrations`, in order: `psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -f db/migrations/<file>`.
3. `ADMIN_DATABASE_URL="$ADMIN_URL" ./scripts/create-login-roles.sh` creates `talos_api` and `talos_jobs` with random 40-character passwords, checks them, and prints `DATABASE_URL` and `WORKER_DATABASE_URL` once. Put them straight into the secret manager. Rerun it to rotate the passwords.

`$ADMIN_URL` must name the application database (not `postgres`) and should use `sslmode=require`. Never load `dev/seed.sql` outside development.

On Talos's own server the same steps run through the tools job, against the database container: `docker compose run --rm tools /app/deploy/scripts/migrate.sh` (applies each new migration once, in one transaction, and refuses one changed after it was applied), then `deploy/scripts/save-login-roles.sh`, which runs `scripts/create-login-roles.sh` in the tools job and writes the two URLs straight into `api.env` without showing them (`docs/self-hosting.md`).

### Phase 0: Foundations

- [x] ~~0.1 Public GitHub repository, CLAUDE.md, README, `.env.example`, CI checks (S)~~ (`.github/workflows/db-checks.yml`)
- [x] ~~0.2 Database schema: clients, users, debtors, debts, instruments, documents, messages, promises, payments, disputes, legal cases, rules, audit log, RLS, triggers (K)~~ (`db/migrations/0001_initial_schema.sql`)
- [x] ~~0.3 Debtor phones remember the last message received, for the 24-hour window (S, reviewed by K)~~ (`db/migrations/0002_debtor_phones_last_inbound.sql`)
- [x] ~~0.4 Local dev database with fake seed data, login roles and safety checks (S)~~ (`docker-compose.yml`, `scripts/db-reset.sh`, `dev/`)
- [x] ~~0.5 Back end skeleton: per-request client setting, dev login, roles, dashboard reads, payment approve and reject (S)~~ (`api/src/`)
- [x] ~~0.6 Meta business portfolio and domain verification for talosksa.com (S)~~
- [x] ~~0.7 Meta business verification (S)~~ (verified 2 December 2026)
- [x] ~~0.8 Login roles for the API and the worker with strong passwords, working on managed databases (no superuser, no `BYPASSRLS`) (S, review by K)~~ (`db/roles/`, `db/migrations/0003_worker_policies.sql`, `scripts/create-login-roles.sh`)
- [ ] 0.9 Legal check with a Saudi lawyer: client authorization wording, debtor consent clause, whether any license is needed (S+K). Answered: Talos may sign in to Najiz and file for its clients with no power of attorney (Sal, 9 November 2026). Keep the lawyer's answer in writing
- [x] ~~0.10 Remove `BYPASSRLS` from `talos_worker` in `0001`, so the migrations run on a managed database with no workaround (approved by K; safe because 0001 had never been applied to a real database)~~ (`db/migrations/0001_initial_schema.sql`)

### Phase 1: WhatsApp agent

- [x] ~~1.1 Send reminder templates through the Meta Cloud API, with stop rules, working hours and the development redirect (S)~~ (`api/src/whatsapp/`, `POST /api/debts/:id/send-reminder`, `npm run whatsapp:ping`)
- [x] ~~1.2 Webhook: Meta signature check, every event stored first, retries ignored, delivery and read status updates (S)~~ (`api/src/routes/webhooks.ts`)
- [x] ~~1.3 Match an incoming message to the debtor and client by phone (S)~~ (`api/src/agent/inbound.ts`)
- [x] ~~1.4 AI reply from the debtor's own records, behind a swappable AI interface (Gemini free tier in development) (S)~~ (`api/src/ai/llm.ts`, `api/src/agent/prompt.ts`)
- [x] ~~1.5 Check every AI reply: amounts must come from the database, no threats, safe fallback reply and staff alert (S)~~ (`api/src/agent/decision.ts`)
- [x] ~~1.6 Act on replies: promise to pay with a follow-up check, dispute (stops reminders), wrong number, opt-out, receipt alert (S)~~ (`api/src/agent/inbound.ts`)
- [x] ~~1.7 Log every AI call in `ai.agent_runs` (S)~~
- [x] ~~1.8 Tests with a fake AI and a fake WhatsApp sender, fresh database per test file (S)~~ (`api/test/`)
- [x] ~~1.9 First real end-to-end test: Gemini key, public tunnel, webhook set in Meta, reminder to Sal's phone and a reply back (S)~~ (`npm run whatsapp:live`, `api/scripts/whatsapp-live-test.ts`; run by Sal on 13 December 2026 with the real Meta and Gemini 3.5 Flash-Lite: the reminder arrived, "I can pay on Thursday" became a promise for 17 December, and a second message was answered)
- [x] ~~1.10 The real templates in Arabic and English, for Meta's approval: first reminder, follow-up, last reminder, payment received, and the Nafath number to owners (5.4). They are submitted to each client company's own WhatsApp account automatically when it connects (1.16) (S, migration 0014 for K to review)~~ (`db/migrations/0014_default_templates.sql`; two English texts fixed for Meta's rules in 0015)
- [ ] 1.10b Urdu, Bengali and Hindi templates, checked by a native speaker of each, as a new migration (S). Written (migration 0021, `docs/template-review.md`); left: the native speakers' check, then add each language to `WHATSAPP_TEMPLATE_LANGUAGES`
- [ ] 1.10c Send the Nafath number to the owner on WhatsApp from Talos's own number (template `talos_nafath_number`, once Meta approves it and Talos's number exists, 6.6) (S)
- [x] ~~1.11 Send held replies: replies held outside working hours go out when hours start, or staff send them from the dashboard (S, migration 0017 for K to review)~~ (`api/src/agent/held.ts`, the reply panel on the debtor page)
- [x] ~~1.12 Retry job for webhook events that failed or were never processed (S, migration 0018 for K to review)~~ (`api/src/scheduler/webhooks.ts`)
- [x] ~~1.13 Receipts: download the image from Meta, store it securely, let the AI read amount, date and bank, create a payment `pending_approval` for staff (S, storage from K)~~ (`api/src/agent/receipt.ts`, `receipt-flow.ts`; tested with a fake Meta and a fake AI only)
- [x] ~~1.14 Answer from the client's own documents: split documents into chunks, embeddings in `ai.document_chunks` (pgvector), search them in the prompt (S, index tuning by K; migration 0019 for K to review)~~ (`api/src/ai/documents.ts`; tested with a fake AI only)
- [x] ~~1.15 Staff can take over a conversation and reply by hand, using a template when the 24-hour window is closed (S, migration 0016 for K to review)~~ (`api/src/agent/staff.ts`, `web/src/components/ReplyPanel.tsx`, designs approved by Sal, 6 December 2026)
- [x] ~~1.16 Each client company connects its own WhatsApp number from the dashboard (Talos as a Meta Tech Provider, Embedded Signup): sealed token per company, registration, templates submitted per company, sending and answering from the company's number, Meta's account webhooks (S, migration 0013 for K to review)~~ (`api/src/whatsapp/connect.ts`, `api/src/routes/whatsapp.ts`, `web/src/pages/WhatsApp.tsx`, `docs/whatsapp-onboarding.md`; tested with a fake Meta only)
- [ ] 1.16b Become a Tech Provider in Meta: app icon, privacy policy and category, Tech Provider onboarding, the Embedded Signup configuration, the webhook fields, two App Review videos, advanced access to `whatsapp_business_messaging` and `whatsapp_business_management`, access verification. Every step is in `docs/whatsapp-onboarding.md` (S; the webhook and privacy policy addresses need hosting, 6.4 and 7.1b). **App Review approved on 18 December 2026**: advanced access to both permissions (and `public_profile`); **Verified Tech Provider** (22 December 2026). The app is **published** and the Embedded Signup configuration is made (22 December 2026; Cloud API only, a token that never expires, as Talos does not renew tokens). The first real connection can be tried before hosting with `npm run connect:live` (`api/scripts/connect-live-test.ts`), rehearsed with a stand-in Meta only. Left: that run, and the webhook and the allowed domains on the hosted address
- [ ] 1.16c At 20 to 30 clients, look again at a Solution Partner (360dialog: QR sign-up with no Facebook account, Meta paid by the partner; or Twilio or Telnyx per message). Then the partner solution in Meta and a privacy policy line naming the partner (lawyer first). For the pilot: no partner, each client adds its own card in Meta (Sal, 4 December 2026) (S)
- [x] ~~1.16d Make connecting short: Meta's window filled in with what Talos knows, a guide for each step, help where the window stopped with an email to Talos's team, and a "Book a setup call" button (S)~~ (`web/src/pages/WhatsApp.tsx`, `web/src/lib/embeddedSignup.ts`, `POST /api/whatsapp/stops`)
- [x] ~~1.16e Decide the WhatsApp wording within Meta's rules (debt collection is on Meta's list): factual reminders tied to one record, no legal steps on WhatsApp, the App Review text (decided by Claude at Sal's request, 4 December 2026; Sal to review)~~ (`docs/whatsapp-onboarding.md`, agent rule 4, `api/src/agent/decision.ts`)

### Phase 2: Scheduler (`api/src/scheduler`)

- [x] ~~2.1 Worker process that runs due tasks from `app.follow_up_tasks` safely (one task at a time, no double sends) (S)~~ (`api/src/scheduler/`, `npm run scheduler`, migration 0005)
- [x] ~~2.2 Automatic reminders following each client's `app.follow_up_rules` (interval, number of attempts, hours, days), with staff approval when `auto_send` is off (S)~~ (`api/src/scheduler/planner.ts`, `tasks.ts`, `api/src/routes/reminders.ts`)
- [x] ~~2.3 Promise checks: mark a promise kept or broken on its date and restart reminders when broken (S)~~ (`api/src/scheduler/tasks.ts`)
- [x] ~~2.4 After the last attempt with no reply, mark the debt ready for legal and alert the client (S)~~ (`api/src/scheduler/tasks.ts`)
- [x] ~~2.5 Daily summary notification for each client (S)~~ (`api/src/scheduler/summary.ts`)
- [x] ~~2.6 Run the scheduler in production next to the API, as its own process, and the Najiz worker the same way with Chromium installed (K, with 6.8)~~ (the `scheduler` and `najiz` services in `deploy/compose.yml`, running on Talos's server since 28 December 2026)

### Phase 3: Getting data in

- [x] ~~3.1 Excel template and import with validation: phone format, duplicate IDs, missing amounts, clear error report per row (K)~~ (`api/src/import/`, `api/src/routes/imports.ts`, `/api/imports`)
- [x] ~~3.2 Add and edit debtors and debts by hand (K)~~ (`api/src/intake/`, `api/src/routes/debtors.ts`, migration 0004)
- [x] ~~3.3 Secure file storage for documents, encrypted, in Saudi Arabia: code (K)~~ (`api/src/storage/`, `docs/file-storage.md`)
- [ ] 3.3b Create the Dammam bucket and service account once the Google Cloud account exists (K, with 6.1)
- [x] ~~3.4 Upload documents per debtor and per debt (K)~~ (`api/src/routes/documents.ts`, `/api/documents`)
- [x] ~~3.5 Classify each debt by its instrument and show how much is directly enforceable; flag paper promissory notes that will lose force (K)~~ (`api/src/routes/enforceability.ts`, `/api/enforceability`)

### Phase 4: Client dashboard and CRM (`/web`)

Design comes first: every page is designed and approved by Sal before it is built (4.0). The bar is a product that looks and feels premium, is easy for busy staff, and works equally well in Arabic (right to left) and English, on phone and desktop.

- [x] ~~4.0a Design system: brand colours, Arabic and English fonts, spacing, components (tables, forms, status badges, charts), light and dark, right to left from the start (S)~~ (`web/src/styles/`, `web/src/components/`)
- [x] ~~4.0b Designs for every page (dashboard, debtor list, debtor page, approvals, notifications, settings, import, onboarding) approved before building; clickable prototype for the main flows (S)~~ (approved by Sal; prototype: `npm run build:prototype`)
- [ ] 4.0c Usability check with two or three people from a pilot client before launch (S)

- [x] ~~4.1 React app shell, Arabic (right to left) and English (S)~~ (`web/`)
- [x] ~~4.2 Real login for client staff: email and password, forgot and reset password by email, invitations (S, migration 0006 for K to review)~~ (`api/src/login/`, `web/src/pages/Auth.tsx`)
- [x] ~~4.3 Main numbers: owed, recovered, promised, disputed, in legal, enforceable share (S)~~ (`web/src/pages/Overview.tsx`, `/api/dashboard/summary`)
- [x] ~~4.4 Debtor list with filters and search, add a debtor, import from Excel (S)~~ (`web/src/pages/Debtors.tsx`, `AddDebtor.tsx`, `Import.tsx`)
- [x] ~~4.5 Debtor page with full timeline: messages, promises, payments, disputes, documents; send a reminder, record a payment, pause and resume (S)~~ (`web/src/pages/Debtor.tsx`)
- [x] ~~4.6 Approval queue: approve or reject payments, resolve disputes, approve waiting reminders (S)~~ (`web/src/pages/Approvals.tsx`, `/api/disputes/:id/resolve`)
- [x] ~~4.7 Notifications: replies, payments to approve, disputes, legal-ready debts, in the reader's language (S, migration 0007)~~ (`web/src/pages/Notifications.tsx`)
- [x] ~~4.8 Settings: follow-up rules, working hours and days, templates, team and roles (S)~~ (`web/src/pages/Settings.tsx`, `/api/settings/rules`, `/api/users`)
- [x] ~~4.9 Client sign-up and onboarding: see 7.5 (S)~~
- [x] ~~4.10 Serve the dashboard and the API from one address in production, so the login cookie stays first-party (K, with 6.4)~~ (Caddy in `deploy/`, `Caddyfile` and `web.Dockerfile`: `https://app.talosksa.com` since 28 December 2026)

### Phase 5: Legal escalation

Decided by Sal (10 November 2026), from his recordings of Najiz (`docs/najiz-filing.md`):
- One Najiz request is one promissory note, for one debt of one debtor. The amount claimed is that debt's remaining amount; anything already paid is entered as received.
- The client acts on Najiz as **legal representative** (ممثل نظامي) of the company, signing in with the owner's Nafath.
- The contact email and mobile sent to Najiz are the owner's, and the client confirms them every time they approve a filing.
- The place of payment is the place the note was written. The client gives that place for each note they upload.
- The court is always the execution court (محكمة التنفيذ).
- Status is checked by searching the Najiz execution list for the request number and opening the request.
- Talos gives clients a promissory note template (Word file, no letterhead) to put their own company letterhead on.

- [x] ~~5.0 The data Najiz asks for, in the database: owner ID and unified number, debtor name in parts, place and due type of each note, Najiz details and status history of each case (S, migration 0008 for K to review)~~ (`db/migrations/0008_najiz_filing_data.sql`, `dev/checks.sql` check 14)
- [x] ~~5.0b Promissory note template to download from the dashboard, as a Word file without any letterhead (S)~~ (`web/src/assets/promissory-note-template.docx`, Legal page)
- [x] ~~5.1 Filing pack: PDF with debtor details, amount, instrument, Najiz request type and sub type, full contact history as proof, plus all documents (S)~~ (`api/src/legal/pack.ts`, `POST /api/legal/:debtId/pack`)
- [x] ~~5.2 Client approval before a case moves past `ready` (database already enforces it) (S)~~ (`POST /api/legal/:debtId/approve`, `web/src/pages/LegalCase.tsx`)
- [x] ~~5.3 Case status tracking, entered by hand at first (S)~~ (`POST /api/legal/:debtId/status`, `app.legal_case_events`)
- [x] ~~5.4 Najiz filing flow: every step from signing in with the client's approval (Nafath) to the page that shows the uploaded request and its number, following the Najiz rules above. Steps in `docs/najiz-filing.md`. Several notes can be filed in one sign-in (S, migration 0009 for K to review)~~ (`api/src/najiz/`, `api/src/routes/najiz.ts`, `npm run najiz`)
- [ ] 5.4b First filing and status check on the real Najiz, with Sal watching: confirm every word in `WORDS` (`api/src/najiz/robot.ts`) against the real pages, fix what differs, then file one real note and read its status (S)
- [x] ~~5.5 Najiz status checks: read the status of submitted requests and tell the client in plain words what it means and what comes next. If each check needs a new Nafath approval, group checks so the client approves once per round (S)~~ (`POST /api/najiz/checks`, `api/src/najiz/worker.ts`, "Check on Najiz now" on the Legal page)
- [ ] 5.6 Services after filing (from the request page on Najiz): first "end the instrument" (إنهاء السند التنفيذي) when the debtor pays after filing; later grace or postpone, change the claim amount, transfer a seized amount (S). A later feature (Sal, 11 November 2026); needs a recording of each form first

### Phase 6: Production

- [x] ~~6.1 Choose where Talos runs (K)~~ (Talos's own server in Jeddah, December 2026: Ubuntu Server 26.04, encrypted disk, Tailscale, `ufw`, Docker; `docs/self-hosting.md`)
- [ ] 6.2 PostgreSQL with pgvector, backups and a tested restore (K). The database runs in `deploy/compose.yml` (migrations with `deploy/scripts/migrate.sh`, login roles with `deploy/scripts/save-login-roles.sh`), live since 28 December 2026. Left: nightly encrypted off-site backups of the database, the files and the settings, and a real restore test, before any real data
- [ ] 6.3 Secrets management (Meta token, app secret, AI key); never in the repository (K). On the server: `/opt/talos/env` (talos only, 600), tidied with `deploy/scripts/clean-env.sh`; `WHATSAPP_TOKEN_KEY` made on the server and kept off it by Karam (28 December 2026). Left: a copy of the database admin password off the server, the settings file on Karam's computer kept out of folders that sync to a cloud, and a new Microsoft 365 secret
- [ ] 6.4 Public HTTPS address for the API and the Meta webhook (K). `app.talosksa.com` through the Cloudflare Tunnel (26 December 2026), answering since 28 December 2026; left: the webhook in Meta (`https://app.talosksa.com/webhooks/whatsapp`)
- [ ] 6.5 Paid AI plan with data terms that allow real debtor data (the free tier is refused in production) (S+K). Sal chose OpenAI (22 December 2026) and the client is built, tested with a fake only. Left: the account and key, a real run (`npm run whatsapp:live`, a receipt, a document) and the document score (0.3) checked on real papers, OpenAI's data processing agreement, zero data retention and the Emirates region asked for, and the lawyer's word on sending debtor data outside the Kingdom
- [ ] 6.6 Talos's own WhatsApp number (for messages to client owners, such as the Nafath number), display name approved, payment method in Meta. Client companies bring their own numbers (1.16) (K)
- [ ] 6.7 Monitoring and alerts: failed sends, webhook errors, AI errors and cost (K)
- [ ] 6.8 Deploy pipeline from `main` (K). By hand for now: `deploy/scripts/update.sh` (fast-forward to `main`, build, migrate, restart)
- [ ] 6.9 Pilot with the first client: load real debts, measure money recovered, reply rate, dispute rate and staff time (S+K)

### Phase 7: Website, subscriptions and billing

Prices are kept out of this public repository: they are loaded from settings or the payment provider. The plan names and what each includes are public on the website, so they live in `site/src/content.ts`.

- [x] ~~7.1 Landing page in Arabic and English, designed to the same bar as the product: fast (static or server-rendered), clear offer, how it works, trust (data in Saudi Arabia, legal process), questions and answers, call to action (S)~~ (`site/`, design approved by Sal)
- [x] ~~7.2 Search engines: page titles and descriptions, Arabic and English versions linked to each other (`hreflang`), sitemap, structured data (company, software product, questions and answers), fast loading on phones (S)~~ (`site/src/build.ts`)
- [x] ~~7.3 AI assistants: plain factual pages AI assistants can read and quote, an `llms.txt` file, answers to common questions written as full sentences, no key content hidden behind scripts (S)~~ (`site/dist/llms.txt`, questions in `site/src/content.ts`)
- [ ] 7.1b Host the website (static files) at `debt.talosksa.com` with its settings and the prices file; the API's `SITE_URL` and `CONTACT_INBOX`; a picture for link previews (K, with 6.4)
- [x] ~~7.4 Pricing and subscription page: plans by number of debtors, monthly or yearly, free trial (S)~~ (`site/`, `/pricing/`, prices from `PRICING_FILE`)
- [x] ~~7.5 Self sign-up and onboarding: company details, commercial registration and establishment contract upload, owner details, IBAN, signed authorization, follow-up rules, first Excel import, with a progress bar (S, migration 0010 for K to review)~~ (`web/src/pages/SignUp.tsx`, `Welcome.tsx`, `api/src/routes/onboarding.ts`)
- [x] ~~7.5b The lawyer reviews the terms of use, the privacy policy and the authorization letter, then set `LEGAL_REVIEWED` (S)~~ (approved 26 November 2026, `site/src/legal.ts`)
- [x] ~~7.5c Fill the authorization letter with the company's details automatically (S)~~ (`api/src/onboarding/letter.ts`, `GET /api/onboarding/authorization-letter`; filled with the owner's full ID number, only the position is written by hand)
- [x] ~~7.6 Subscription payments: recurring billing with saved cards, trial ending, failed payment emails, cancelling, the refund and cancellation policy (S, migration 0011 for K to review)~~ (`api/src/billing/`, `api/src/routes/billing.ts`, `web/src/pages/Billing.tsx`; tested with a fake provider only)
- [ ] 7.6b Moyasar account (Sal, started 26 November 2026): activation, a written quote, recurring payments on mada, Apple Pay (domain verification), test keys for a sandbox run (`npm run moyasar:sandbox`), then live keys into the secret manager and the webhook address. Every step is in `docs/moyasar.md` (S, K)
- [x] ~~7.6c The lawyer approves the refund and cancellation policy, then set it to true in `REVIEWED` (S)~~ (approved 26 November 2026)
- [x] ~~7.7 Billing in the dashboard: current plan, change plan, card, invoices; plan limits enforced (number of active debtors) (S, migration 0020 for K to review)~~ (`api/src/billing/plans.ts`, `POST /api/billing/plan`, `npm run plan:custom`, `web/src/pages/Billing.tsx`, designs approved by Sal, 6 December 2026)
- [x] ~~7.8 Talos's own invoices to clients meet ZATCA e-invoicing rules (S, migration 0012 for K to review)~~ (`api/src/billing/invoices.ts`, `api/src/billing/zatca/`, `api/src/routes/invoices.ts`, Billing page; tested with a fake ZATCA only)
- [ ] 7.8b Connect to ZATCA: Talos's VAT registration and national address into `SELLER_*`, then `npm run zatca:onboard` on the sandbox, the simulation and production (OTP from the Fatoora portal), a first cleared invoice, and ZATCA's rules checker on a real document. Every step is in `docs/zatca.md` (S, K). Started 8 December 2026: the VAT certificate is in; the certificate request is built from the settings and checked with `--check` (`api/src/billing/zatca/csr.ts`, English name, unit and short address). Left: Sal confirms which name goes on the invoices (the certificate's name differs from `LEGAL_NAME`), the national address and English name, then the three runs from a machine that reaches ZATCA

### Later (after the first version)

- [ ] L.1 Payment links that pay straight into the client's own bank account (S, gateway account by K)
- [ ] L.2 SMS as a backup channel (S)
- [ ] L.3 Voice agent with an Arabic voice provider (S)
- [x] ~~L.4 One WhatsApp number per client through Meta Tech Provider sign-up~~ (moved into Phase 1 as 1.16)
- [ ] L.5 Help clients issue promissory notes on Nafith at hiring (S+K)
- [ ] L.6 Sector playbooks, starting with construction (S)

## Conventions

- Small pull requests, merged daily. One branch per person per feature, for example `sal/whatsapp-webhook`, `karam/add-unified-number`.
- Write tests for anything touching money, stop rules or tenant isolation.
- No em dashes in user-facing text. Simple words in Arabic and English.
