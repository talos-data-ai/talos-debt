# Each company's own WhatsApp number (Talos as a Meta Tech Provider)

Talos sends reminders from **each client company's own WhatsApp number, with the company's own name**, and not from one Talos number. This is why:

- **Meta's rules.** The WhatsApp Business Messaging Policy lists debt collection as a restricted business. A company sending payment reminders to its own customers, from its own account and in its own name, is a creditor reminding its own debtors. One Talos number sending for many companies looks like a collection agency.
- **Trust and limits.** Debtors see the name of the company they owe. Each company has its own messaging limit and its own quality rating, so one company's problems never stop the others.

To do this, Talos becomes a **Meta Tech Provider**: client companies connect their number from the Talos dashboard through a window from Meta (**Embedded Signup**). Talos then gets a token that works only for that company's WhatsApp account.

What is built (branch `sal/whatsapp-tech-provider`), tested with a pretend Meta only:

| Part | Where |
|---|---|
| Numbers per company, the sealed token, nothing sent without a working number | `db/migrations/0013_whatsapp_connect.sql`, `dev/checks.sql` check 18 |
| The Meta calls (code exchange, number details, webhook subscription, registration, templates) | `api/src/whatsapp/meta-connect.ts` |
| Connecting, trying again, disconnecting, templates per company, Meta's account webhooks | `api/src/whatsapp/connect.ts`, `api/src/routes/whatsapp.ts`, `api/src/routes/webhooks.ts` |
| Sending and answering from the company's number with its own token | `api/src/whatsapp/outbound.ts`, `api/src/agent/inbound.ts` |
| Meta's window in the browser | `web/src/lib/embeddedSignup.ts` |
| The screen: Settings, then WhatsApp, and the WhatsApp step in setup | `web/src/pages/WhatsApp.tsx` |

## The plan (Sal, 4 December 2026)

- **Pilot: no partner.** Talos connects clients directly as a Tech Provider. Talos pays no monthly fee; Meta bills each client for its own messages, so each client adds its own card in Meta. Clients sign in to Meta's window with a Facebook account (any staff member's, even a new one).
- **At 20 to 30 clients: look again at a Solution Partner** (360dialog's QR sign-up with no Facebook account, and Meta paid by the partner). The code already allows a partner (Part 2).
- **Connecting is made short** (Part 5): Meta's window is filled in with what Talos knows, a guide shows each step, a window closed early shows help for that step and emails Talos's team, and there is a "Book a setup call" button.

## Meta's rule on debt collection (open, read first)

Meta's WhatsApp Business Messaging Policy (section 4) lists "Payday loans, paycheck advances, peer-to-peer lending, debt collection, and bail bonds" among what may not be done on WhatsApp, whatever licenses a business holds. 360dialog (3 December 2026) said reminders about upcoming or due payments, tied to one invoice or transaction, with no pressure or penalty wording, are fine as utility templates; collecting overdue debts is not, and Meta may restrict accounts used for it. This holds with or without a partner.

What this means for Talos, until Sal decides otherwise:
- Each company sends from its own number, in its own name, only to people who owe that company (never a collection agency look).
- Templates are factual and tied to one record: amount, due date, reference. No pressure, no penalties, no mention of legal steps in WhatsApp messages (agent rule 4 allows a factual mention today; Sal to decide whether WhatsApp drops it, with legal steps kept to Najiz and the dashboard).
- The App Review description says what Talos really does, in these terms. Do not record the App Review videos or submit until Sal has decided the wording.

## Part 1: What Sal does in Meta (step by step)

Meta business verification is done (2 December 2026). Everything below is in the **Meta App Dashboard** (developers.facebook.com, then My Apps), signed in with the account that manages the Talos business portfolio.

### 1. The app

1. Open the Talos app (or create one: **Create app**, then use case **Connect with customers through WhatsApp**, then the Talos business portfolio).
2. **App settings, then Basic**: fill in
   - **App icon**: the Talos logo, 1024 by 1024 pixels.
   - **Privacy policy URL**: `https://debt.talosksa.com/en/privacy/`. Meta opens this link, so the website must be online first (step 7.1b). Until then you can use a privacy page on `talosksa.com`.
   - **Terms of service URL**: `https://debt.talosksa.com/en/terms/`.
   - **Category**: Business and pages.
   - **App domains**: `talosksa.com`.
   - **Contact email**: salman.a@talosksa.com.
3. Copy the **App ID** and the **App secret** for Part 3.

### 2. Start Tech Provider onboarding

1. Left menu: **Use cases**, then **Connect with customers through WhatsApp**, then **Customize**.
2. Find **Become a Tech Provider** (it may also be on **WhatsApp, then Quickstart**, under "Scale your business") and press **Start onboarding**.
3. Accept Meta's Tech Provider terms. If it asks which kind, choose **Independent Tech Provider** for now (see Part 2 for the partner choice).

### 3. Embedded Signup configuration

1. **Facebook Login for Business, then Configurations, then Create configuration**.
2. Name: `Talos WhatsApp connect`. Login variation: **WhatsApp Embedded Signup**.
3. Assets: **WhatsApp accounts**. Permissions: `whatsapp_business_management` and `whatsapp_business_messaging`.
4. Save. Copy the **Configuration ID** for Part 3.
5. **Facebook Login for Business, then Settings**: add `https://debt.talosksa.com/` (and the dashboard's address once hosted) to **Allowed domains for the JavaScript SDK** and **Valid OAuth redirect URIs**. Turn on **Login with the JavaScript SDK**.

### 4. Webhooks

1. **WhatsApp, then Configuration, then Webhook**: callback URL `https://<API address>/webhooks/whatsapp`, verify token = the value of `WHATSAPP_VERIFY_TOKEN`.
2. Subscribe to these fields: `messages`, `message_template_status_update`, `phone_number_name_update`, `phone_number_quality_update`, `account_update`.

The API address is needed here, so this waits for hosting (step 6.4).

### 5. Two videos for App Review

Meta wants to see Talos using the two permissions:

- **Video 1 (`whatsapp_business_messaging`)**: in the Talos dashboard, send a reminder to a debtor; then show the message arriving in WhatsApp on a phone.
- **Video 2 (`whatsapp_business_management`)**: in the Talos dashboard, connect a number (Settings, then WhatsApp, then Connect WhatsApp), then show the message templates Talos created in **WhatsApp Manager, then Message templates**.

Record the screen with the dashboard running against the real Meta (`WHATSAPP_CONNECT=meta`) and your own test number. If the dashboard is not hosted yet, Meta also accepts a recording of the same steps made with `curl` plus WhatsApp Manager. Claude can write those `curl` commands for you.

### 6. Advanced access and App Review

1. **App Review, then Permissions and features**: request **Advanced access** for `whatsapp_business_messaging` and `whatsapp_business_management`.
2. For each, upload its video and describe the use in plain words, for example: *"Saudi companies connect their own WhatsApp number to Talos. Talos sends their payment reminders, which the company approved, to their own customers who owe them money, and answers their questions from the company's records."*
3. Press **Submit for review**. Meta usually answers within a few days.

### 7. Access verification

Meta may ask for **Access verification** (a short form about Talos as a business that serves other businesses). It appears under **App settings, then Advanced**, or in the App Dashboard alerts. Fill it in with the same company details as business verification.

When review passes, Talos is a Tech Provider. It can sign up to 200 new client companies every 7 days to begin with.

## Part 2: Who pays Meta for each client's messages

A Tech Provider on its own has **no credit line**. Each client company must add its own card in Meta (WhatsApp Manager, then Payment methods) before its messages go out. Meta bills the client directly.

To spare clients that step, Talos can work with a **Solution Partner** that shares its credit line (a "Multi-Partner Solution"). Talos then pays Meta through the partner and charges clients inside its own price. The same partner is also needed for **WhatsApp Login**, the newer sign-up where the client scans a QR code with the WhatsApp Business app and needs **no Facebook account** (an open beta that Meta must turn on for Talos).

Inquiries were sent on 2 December 2026 to **360dialog** and **Telnyx**. **Twilio** takes only its web form (twilio.com/whatsapp/request-access). Once one is chosen:

1. In the App Dashboard: **WhatsApp, then Partner solutions, then Create a partner solution**, enter the partner's app ID, and send the request. The partner accepts it on their side.
2. Give Claude the partner solution ID: it goes into the settings of Meta's window in `web/src/lib/embeddedSignup.ts`, as Meta's guide for partner solutions shows.
3. Ask the partner to turn on **WhatsApp Login** for Talos.

Until then, the connect flow works, and each client adds its own card in Meta.

## Part 3: Settings (secret manager, never the repository)

| Setting | Value |
|---|---|
| `WHATSAPP_CONNECT` | `meta` in production, `fake` in development |
| `META_APP_ID` | App ID from step 1 |
| `WHATSAPP_APP_SECRET` | App secret from step 1 (also checks webhook signatures) |
| `META_CONFIG_ID` | Configuration ID from step 3 |
| `WHATSAPP_VERIFY_TOKEN` | Any long random text; the same in step 4 |
| `WHATSAPP_TOKEN_KEY` | `openssl rand -base64 32`. **Never change it** once clients are connected: their tokens are sealed with it |
| `WHATSAPP_TOKEN` | Talos's own number only (for example the Nafath message to owners, 5.4). Not needed for clients |

The API refuses to start with `WHATSAPP_CONNECT=fake` in production, or with `meta` without the app ID, configuration ID, app secret and key.

## Part 4: How it works in Talos

1. **The owner or an admin** opens Settings, then WhatsApp (or the WhatsApp step in setup), answers one question ("Does this number use the WhatsApp Business app today?") and presses **Connect WhatsApp**. Meta's window opens.
2. In Meta's window, the company chooses or creates its Meta business account, adds its number and display name, and confirms with a code sent to the phone. A number on the WhatsApp Business app stays on the app (coexistence), and its messages show in both places.
3. The browser receives a one-time code and the ids of the WhatsApp account and number, and sends them to the API. The code cannot be used without Talos's app secret.
4. The API, server to server and outside any database transaction:
   - exchanges the code for the company's **business token**;
   - reads the number and its display name;
   - subscribes Talos's app to the account's webhooks;
   - registers the number with a random 6-digit two-step PIN (not for a number on the Business app);
   - seals the token and the PIN (AES-256-GCM, `WHATSAPP_TOKEN_KEY`) and saves them with `app.save_whatsapp_number()`;
   - copies Talos's message templates to the company and submits them to its account for Meta's approval, in every language.
5. Meta's webhooks then say when each template is approved or refused, when the display name is approved, when the quality rating changes, and when the company removes Talos from its account.
6. **Sending** uses the company's number and its own token, and only templates Meta approved on the company's own account. **Replies** to the company's number belong only to that company.

### Rules that always hold

- The token and PIN are never in logs, the audit log, the browser or a notification. The API's database role cannot read the table they are in (`app.sender_secrets`); it gets one company's sealed token at a time through `app.whatsapp_secret()`, which checks the company.
- One working number per company. A number connected to one company is refused for any other (`number_taken`).
- **Nothing is sent without a working number**: `app.client_messaging_block()` returns `whatsapp_not_connected`, and the scheduler and every send check it.
- A refused template is never used. Debtors who read that language get an approved Arabic or English template until it is fixed.
- **Disconnecting** (Settings, then WhatsApp) deletes the token and stops all messages at once. The number stays the company's on WhatsApp. Deleting a client deletes its number and token.
- Tests never call Meta (`FakeMetaConnect`).

## Part 5: Making connecting short

- **Meta's window is filled in** (Meta's "pre-filled data"): `GET /api/whatsapp` gives owners and admins the company's legal name, the owner's email, the national address and the name debtors see (`prefill`); the browser adds the number and website typed on the WhatsApp step (`prefillSetup` in `web/src/lib/embeddedSignup.ts`). Meta fills the business screen only when name, email, website and country are all there, and the number screen on its own. A number kept on the WhatsApp Business app brings its own details, so nothing is filled in for it.
- **A guide** on the WhatsApp step shows the five steps of Meta's window (sign in, check the company, add the number, confirm the code, finish), worded for a number on the Business app or not, with a link to create a Facebook account.
- **Where it stopped:** when Meta's window is closed early, reports a problem, or cannot open, the browser sends Meta's name for the screen (`current_step`) to `POST /api/whatsapp/stops`. It is kept in `app.whatsapp_signup_stops` (0013); the WhatsApp step marks that step in the guide with help for it, for 7 days or until the number works; and Talos's team gets an email at `CONTACT_INBOX` (at most one per company every 30 minutes) to call the client.
- **Book a setup call** opens a WhatsApp chat with Talos (`SUPPORT_WHATSAPP`), with the company's name filled in.
- Pictures of Meta's screens can be added to the guide after the first real connection (1.9).

### Still to do

- The real message templates in five languages, written for Meta's approval (1.10).
- The first real connection with Sal's own test number, once review passes (1.9).
- A line in the privacy policy naming the messaging partner, if one is chosen. This changes how personal data is used, so it goes to the lawyer first.
