import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import type { Config } from '../config.js';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Sends email. Tests use a fake that keeps the messages. */
export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/** Development: writes each email to api/.data/mail so the reset link can be opened by hand. */
export class LogMailer implements Mailer {
  constructor(private readonly dir: string) {}
  async send(mail: Mail): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const file = join(this.dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${mail.to.replace(/[^a-z0-9@.]/gi, '_')}.txt`);
    await writeFile(file, `To: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n`, 'utf8');
    console.info(`[mail] ${mail.subject} -> ${mail.to} (saved to ${file})`);
  }
}

export class SmtpMailer implements Mailer {
  private readonly transport;
  constructor(url: string, private readonly from: string) {
    this.transport = nodemailer.createTransport(url);
  }
  async send(mail: Mail): Promise<void> {
    await this.transport.sendMail({ from: this.from, ...mail });
  }
}

/** The address inside MAIL_FROM: "Talos <no-reply@talosksa.com>" gives no-reply@talosksa.com. */
export function fromParts(from: string): { name: string | null; address: string } {
  const m = /^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(from);
  if (m) return { name: m[1]!.replace(/^"|"$/g, '') || null, address: m[2]! };
  return { name: null, address: from.trim() };
}

export interface GraphSettings {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  from: string;
}

/**
 * Microsoft 365 (talosksa.com's email) through Microsoft Graph, as an app with
 * its own secret: no user password, and not SMTP AUTH with a password, which
 * Microsoft is switching off. The app may send only as the one mailbox in
 * MAIL_FROM (an Exchange role assignment scoped to it, docs/email.md).
 * The token is kept until 5 minutes before it ends.
 */
export class GraphMailer implements Mailer {
  private token: { value: string; until: number } | null = null;
  private readonly sender: { name: string | null; address: string };

  constructor(
    private readonly settings: GraphSettings,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.sender = fromParts(settings.from);
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.until > this.now()) return this.token.value;
    const res = await this.fetchFn(`https://login.microsoftonline.com/${encodeURIComponent(this.settings.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.settings.clientId,
        client_secret: this.settings.clientSecret,
        scope: 'https://graph.microsoft.com/.default',
        grant_type: 'client_credentials',
      }).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !data.access_token) {
      // Only Microsoft's error code: never the secret or the whole answer.
      throw new Error(`Microsoft 365 refused Talos's sign-in (${res.status} ${data.error ?? 'no token'}). Check MS_TENANT_ID, MS_CLIENT_ID and MS_CLIENT_SECRET.`);
    }
    const seconds = Number(data.expires_in ?? 3600);
    this.token = { value: data.access_token, until: this.now() + Math.max(60, seconds - 300) * 1000 };
    return data.access_token;
  }

  async send(mail: Mail): Promise<void> {
    const token = await this.accessToken();
    const res = await this.fetchFn(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.sender.address)}/sendMail`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          subject: mail.subject,
          body: { contentType: 'HTML', content: mail.html },
          toRecipients: [{ emailAddress: { address: mail.to } }],
          from: { emailAddress: { address: this.sender.address, ...(this.sender.name ? { name: this.sender.name } : {}) } },
        },
        saveToSentItems: false,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401) this.token = null; // try a new token next time
    if (res.status !== 202) {
      const data = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
      throw new Error(`Microsoft 365 did not send the email (${res.status} ${data.error?.code ?? 'no code'}).`);
    }
  }
}

export function createMailer(config: Config): Mailer {
  if (config.MAIL_DRIVER === 'smtp') return new SmtpMailer(config.SMTP_URL!, config.MAIL_FROM);
  if (config.MAIL_DRIVER === 'microsoft365') {
    return new GraphMailer({
      tenantId: config.MS_TENANT_ID!,
      clientId: config.MS_CLIENT_ID!,
      clientSecret: config.MS_CLIENT_SECRET!,
      from: config.MAIL_FROM,
    });
  }
  return new LogMailer(join(config.STORAGE_LOCAL_DIR, '..', 'mail'));
}
