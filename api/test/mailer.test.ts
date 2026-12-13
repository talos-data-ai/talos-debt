import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { fromParts, GraphMailer } from '../src/login/mailer.js';

// Made-up ids and secret: tests never call Microsoft.
const settings = {
  tenantId: '11111111-2222-4333-8444-555555555555',
  clientId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  clientSecret: 'not-a-real-secret',
  from: 'Talos <no-reply@example.com>',
};
const mail = { to: 'owner@example.org', subject: 'إعادة تعيين كلمة المرور | Reset your password', text: 'plain', html: '<p>رابط</p>' };

interface Call { url: string; init: RequestInit }
function fakeMicrosoft(answers: Array<{ status: number; body?: unknown }>) {
  const calls: Call[] = [];
  const fn = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const a = answers.shift() ?? { status: 500 };
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status });
  }) as typeof fetch;
  return { fn, calls };
}
const token = (t = 'token-1', seconds = 3600) => ({ status: 200, body: { access_token: t, expires_in: seconds, token_type: 'Bearer' } });

describe('email through Microsoft 365 (Graph)', () => {
  it('signs in as the app, then sends as the one mailbox in MAIL_FROM, in HTML, without saving a copy', async () => {
    const ms = fakeMicrosoft([token(), { status: 202 }]);
    await new GraphMailer(settings, ms.fn).send(mail);

    expect(ms.calls[0]!.url).toBe(`https://login.microsoftonline.com/${settings.tenantId}/oauth2/v2.0/token`);
    const form = new URLSearchParams(String(ms.calls[0]!.init.body));
    expect(Object.fromEntries(form)).toEqual({
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });

    expect(ms.calls[1]!.url).toBe('https://graph.microsoft.com/v1.0/users/no-reply%40example.com/sendMail');
    expect((ms.calls[1]!.init.headers as Record<string, string>).authorization).toBe('Bearer token-1');
    expect(JSON.parse(String(ms.calls[1]!.init.body))).toEqual({
      message: {
        subject: mail.subject,
        body: { contentType: 'HTML', content: mail.html },
        toRecipients: [{ emailAddress: { address: 'owner@example.org' } }],
        from: { emailAddress: { address: 'no-reply@example.com', name: 'Talos' } },
      },
      saveToSentItems: false,
    });
  });

  it('keeps the token until 5 minutes before it ends, then signs in again', async () => {
    let now = 1_000_000;
    const ms = fakeMicrosoft([token('t1', 3600), { status: 202 }, { status: 202 }, token('t2', 3600), { status: 202 }]);
    const mailer = new GraphMailer(settings, ms.fn, () => now);
    await mailer.send(mail);
    now += 54 * 60_000; // 54 minutes: still good
    await mailer.send(mail);
    now += 2 * 60_000; // 56 minutes: within the last 5, so a new one
    await mailer.send(mail);
    expect(ms.calls.map((c) => c.url.includes('/token'))).toEqual([true, false, false, true, false]);
    expect((ms.calls[4]!.init.headers as Record<string, string>).authorization).toBe('Bearer t2');
  });

  it('says plainly when Microsoft refuses, without the secret, and signs in again after a 401', async () => {
    const refused = fakeMicrosoft([{ status: 401, body: { error: 'invalid_client', error_description: 'secret is wrong' } }]);
    const err = await new GraphMailer(settings, refused.fn).send(mail).catch((e: Error) => e);
    expect(String(err)).toMatch(/refused Talos's sign-in \(401 invalid_client\)/);
    expect(String(err)).not.toContain(settings.clientSecret);

    const notAllowed = fakeMicrosoft([token('t1'), { status: 403, body: { error: { code: 'ErrorAccessDenied', message: 'x' } } }]);
    await expect(new GraphMailer(settings, notAllowed.fn).send(mail)).rejects.toThrow(/did not send the email \(403 ErrorAccessDenied\)/);

    const expired = fakeMicrosoft([token('t1'), { status: 401, body: { error: { code: 'InvalidAuthenticationToken' } } }, token('t2'), { status: 202 }]);
    const mailer = new GraphMailer(settings, expired.fn);
    await expect(mailer.send(mail)).rejects.toThrow(/401/);
    await mailer.send(mail);
    expect((expired.calls[3]!.init.headers as Record<string, string>).authorization).toBe('Bearer t2');
  });

  it('reads the address from MAIL_FROM with or without a name', () => {
    expect(fromParts('Talos <no-reply@talosksa.com>')).toEqual({ name: 'Talos', address: 'no-reply@talosksa.com' });
    expect(fromParts('"تالوس" <no-reply@talosksa.com>')).toEqual({ name: 'تالوس', address: 'no-reply@talosksa.com' });
    expect(fromParts('no-reply@talosksa.com')).toEqual({ name: null, address: 'no-reply@talosksa.com' });
  });

  it('needs its three settings, and production needs a real way to send', () => {
    const base = { NODE_ENV: 'development', DATABASE_URL: 'postgres://x/y' };
    expect(() => loadConfig({ ...base, MAIL_DRIVER: 'microsoft365', MS_TENANT_ID: 't' })).toThrow(/needs MS_CLIENT_ID, MS_CLIENT_SECRET/);
    expect(() =>
      loadConfig({ ...base, MAIL_DRIVER: 'microsoft365', MS_TENANT_ID: 't', MS_CLIENT_ID: 'c', MS_CLIENT_SECRET: 's', MAIL_FROM: 'Talos' }),
    ).toThrow(/MAIL_FROM must hold the address/);
    expect(loadConfig({ ...base, MAIL_DRIVER: 'microsoft365', MS_TENANT_ID: 't', MS_CLIENT_ID: 'c', MS_CLIENT_SECRET: 's' }).MAIL_DRIVER).toBe('microsoft365');
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', AUTH_MODE: 'session', APP_URL: 'https://app.test' })).toThrow(
      /MAIL_DRIVER=microsoft365 or smtp is required in production/,
    );
  });
});

describe('settings left empty in .env', () => {
  it('count as not set: defaults apply and no format is checked', () => {
    const c = loadConfig({
      NODE_ENV: 'development',
      DATABASE_URL: 'postgres://x/y',
      META_CONFIG_ID: '',
      CONTACT_INBOX: '',
      MOYASAR_WEBHOOK_SECRET: '   ',
      MAIL_FROM: '',
    });
    expect(c.META_CONFIG_ID).toBeUndefined();
    expect(c.CONTACT_INBOX).toBeUndefined();
    expect(c.MOYASAR_WEBHOOK_SECRET).toBeUndefined();
    expect(c.MAIL_FROM).toBe('Talos <no-reply@talosksa.com>');
    // A wrong value that is not empty is still refused.
    expect(() => loadConfig({ NODE_ENV: 'development', DATABASE_URL: 'postgres://x/y', META_CONFIG_ID: 'abc' })).toThrow(/META_CONFIG_ID: must be digits/);
  });
});
