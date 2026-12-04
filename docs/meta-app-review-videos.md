# The two App Review videos (step 1.16b)

Meta wants one video for each permission. The dashboard is not hosted yet, so both videos show the same calls Talos makes, sent straight to Meta's API from a terminal, next to WhatsApp Manager and WhatsApp Web. Meta accepts this.

Record **video 2 first**: it creates Talos's reminder template, and video 1 sends it once Meta approves it (usually a few minutes for a utility template).

## Before you record

1. **App Dashboard, then WhatsApp, then API Setup.** Copy two numbers from that page:
   - **Phone number ID** (of the test number)
   - **WhatsApp Business Account ID**
2. On the same page, under **To**, add your own WhatsApp number and confirm it with the code Meta sends. A test number only sends to numbers added here.
3. Press **Generate access token**. It lasts 24 hours. **Never paste it into a chat, a file or the repository.** You type it only into the terminal below, where it stays hidden.
4. Open **WhatsApp Web** (web.whatsapp.com) on the same computer, signed in with the number from step 2, so the message can be seen arriving on the same screen.
5. Use a made-up company and debtor in the videos (below: "Example Logistics", "Ahmed"), never a real client or debtor.
6. Screen recording: on Windows press **Windows + Alt + R** (Xbox Game Bar), or use OBS. Keep each video under 2 minutes, in English.

## Open the terminal (both videos)

### Windows (PowerShell)

```powershell
$token = [System.Net.NetworkCredential]::new('', (Read-Host 'Temporary token' -AsSecureString)).Password
$waba  = 'PASTE THE WHATSAPP BUSINESS ACCOUNT ID'
$phone = 'PASTE THE PHONE NUMBER ID'
$api   = 'https://graph.facebook.com/v25.0'
$headers = @{ Authorization = "Bearer $token" }
```

The token is typed with stars and never shows on screen, so you can record this part.

### Mac (Terminal)

```bash
read -s -p 'Temporary token: ' TOKEN; echo
WABA='PASTE THE WHATSAPP BUSINESS ACCOUNT ID'
PHONE='PASTE THE PHONE NUMBER ID'
API='https://graph.facebook.com/v25.0'
```

## Video 2: `whatsapp_business_management` (creating a message template)

What Meta must see: Talos creating a template in a WhatsApp Business Account through the API, then the same template in WhatsApp Manager.

1. Start recording. Show the App Dashboard briefly (the Talos app name), then the terminal.
2. Run the command below. It creates Talos's English payment reminder, the same text as in `db/migrations/0014_default_templates.sql`.

   **Windows:**
```powershell
$template = @'
{
  "name": "payment_reminder",
  "language": "en",
  "category": "UTILITY",
  "components": [{
    "type": "BODY",
    "text": "Hello {{1}}, this is a payment reminder from {{2}}. The amount due is SAR {{3}} for reference {{4}}. If you have already paid, please reply with the receipt. You can also reply with any question.",
    "example": { "body_text": [["Ahmed", "Example Logistics", "1250.00", "DBT-2026-0042"]] }
  }]
}
'@
Invoke-RestMethod -Method Post -Uri "$api/$waba/message_templates" -Headers $headers -ContentType 'application/json' -Body $template
```

   **Mac:**
```bash
curl -s -X POST "$API/$WABA/message_templates" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{
  "name": "payment_reminder",
  "language": "en",
  "category": "UTILITY",
  "components": [{
    "type": "BODY",
    "text": "Hello {{1}}, this is a payment reminder from {{2}}. The amount due is SAR {{3}} for reference {{4}}. If you have already paid, please reply with the receipt. You can also reply with any question.",
    "example": { "body_text": [["Ahmed", "Example Logistics", "1250.00", "DBT-2026-0042"]] }
  }]
}'
```

   Meta answers with the template's `id` and `status` (`PENDING` or `APPROVED`).
3. Read the template back through the API:

   **Windows:**
```powershell
Invoke-RestMethod -Uri "$api/$waba/message_templates?name=payment_reminder" -Headers $headers | ConvertTo-Json -Depth 6
```
   **Mac:**
```bash
curl -s "$API/$WABA/message_templates?name=payment_reminder" -H "Authorization: Bearer $TOKEN"
```
4. Switch to **WhatsApp Manager, then Message templates** (business.facebook.com), and show `payment_reminder` in the list. Open it so its text can be read.
5. Stop recording.

If Meta answers that the name already exists, the template is there from an earlier try: skip step 2 and record steps 3 and 4.

## Video 1: `whatsapp_business_messaging` (sending a message)

What Meta must see: Talos sending a message through the API, and the same message arriving in WhatsApp.

Wait until `payment_reminder` shows **Active** (approved) in WhatsApp Manager. Put the terminal and WhatsApp Web side by side.

1. Start recording. Show the terminal and WhatsApp Web side by side.
2. Put your own number in the command, in international form without `+` or spaces (for example `9665XXXXXXXX`), and run it:

   **Windows:**
```powershell
$message = @'
{
  "messaging_product": "whatsapp",
  "to": "PUT YOUR NUMBER HERE",
  "type": "template",
  "template": {
    "name": "payment_reminder",
    "language": { "code": "en" },
    "components": [{
      "type": "body",
      "parameters": [
        { "type": "text", "text": "Ahmed" },
        { "type": "text", "text": "Example Logistics" },
        { "type": "text", "text": "1250.00" },
        { "type": "text", "text": "DBT-2026-0042" }
      ]
    }]
  }
}
'@
Invoke-RestMethod -Method Post -Uri "$api/$phone/messages" -Headers $headers -ContentType 'application/json' -Body $message
```

   **Mac:**
```bash
curl -s -X POST "$API/$PHONE/messages" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{
  "messaging_product": "whatsapp",
  "to": "PUT YOUR NUMBER HERE",
  "type": "template",
  "template": {
    "name": "payment_reminder",
    "language": { "code": "en" },
    "components": [{
      "type": "body",
      "parameters": [
        { "type": "text", "text": "Ahmed" },
        { "type": "text", "text": "Example Logistics" },
        { "type": "text", "text": "1250.00" },
        { "type": "text", "text": "DBT-2026-0042" }
      ]
    }]
  }
}'
```

   Meta answers with a message id (`wamid...`).
3. Show the message arriving in WhatsApp Web, and open it so its text can be read.
4. Optional, and it helps: reply "I paid yesterday" from WhatsApp Web, to show that people can answer.
5. Stop recording.

If Meta has not approved `payment_reminder` yet, the same steps work with Meta's ready-made test template: `"name": "hello_world"`, `"language": { "code": "en_US" }`, and no `components`.

## Upload and submit

1. Back on **Tech Provider onboarding**, press **Edit App Review** (or **App Review, then Requests**).
2. Ask for **advanced access** to exactly two permissions: `whatsapp_business_messaging` and `whatsapp_business_management`. Nothing for Messenger or Instagram.
3. For each, upload its video and paste its text from "The text for Meta's App Review" in `docs/whatsapp-onboarding.md`.
4. The privacy policy link in the app settings must work before you submit: publish the website first.
5. Press **Submit for review**.
