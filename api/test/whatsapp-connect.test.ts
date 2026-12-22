/**
 * Each company connects its own WhatsApp number (Talos as a Meta Tech Provider, 0013):
 * Meta's sign-up code, the sealed token, registration, templates per company,
 * sending and answering from the company's number with its own token, and Meta's
 * webhooks about the account. Meta is a fake; tests never call it.
 */
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import type { Mail, Mailer } from '../src/login/mailer.js';
import type { SendResult, TemplateMessage, TextMessage, WhatsAppSender } from '../src/whatsapp/client.js';
import { FakeMetaConnect, GraphMetaConnect, templateBodyProblem, type TemplateRequest } from '../src/whatsapp/meta-connect.js';
import { TokenSeal } from '../src/whatsapp/seal.js';
import { ADMIN_URL, API_URL, CLIENT, OTHER_CLIENT, OTHER_USER, OWNER, STAFF, VIEWER, as } from './helpers.js';

const WORKER_URL = process.env.TEST_WORKER_DATABASE_URL ?? 'postgres://talos_jobs:talos_jobs_dev@localhost:5432/talos_test';
const SECRET = 'test-app-secret';
const KEY = Buffer.alloc(32, 7).toString('base64');
const MY_PHONE = '+966511111111';
const SUNDAY_10AM = new Date('2026-11-08T07:00:00Z'); // Riyadh 10:00, working hours
const IMRAN_DEBT = '66666666-6666-4666-8666-000000000001';
const IMRAN_PHONE = '+966500000001';
const WABA = '102030405060';
const PHONE_ID = '109876543210';

class FakeSender implements WhatsAppSender {
  templates: TemplateMessage[] = [];
  texts: TextMessage[] = [];
  async sendTemplate(msg: TemplateMessage): Promise<SendResult> {
    this.templates.push(msg);
    return { ok: true, providerMessageId: `wamid.t.${this.templates.length}.${Date.now()}` };
  }
  async sendText(msg: TextMessage): Promise<SendResult> {
    this.texts.push(msg);
    return { ok: true, providerMessageId: `wamid.r.${this.texts.length}.${Date.now()}` };
  }
}

class FakeMailer implements Mailer {
  sent: Mail[] = [];
  async send(mail: Mail) {
    this.sent.push(mail);
  }
}

let admin: pg.Pool;
let pool: pg.Pool;
let worker: pg.Pool;
let app: FastifyInstance;
const meta = new FakeMetaConnect();
const sender = new FakeSender();
const mailer = new FakeMailer();
let clock = SUNDAY_10AM;
const owner = as(CLIENT, OWNER);

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  pool = createPool(API_URL);
  worker = new pg.Pool({ connectionString: WORKER_URL });
  await admin.query(
    `INSERT INTO app.clients (id, legal_name, cr_number, owner_name, owner_phone, owner_email, status)
     VALUES ($1, 'Other Connect Client', '0000000077', 'Other', '+966500000277', 'wa@test.example', 'active') ON CONFLICT DO NOTHING`,
    [OTHER_CLIENT],
  );
  await admin.query(
    `INSERT INTO app.users (id, client_id, full_name, email, role)
     VALUES ($1, $2, 'Other Owner', 'wa@test.example', 'owner'), ($3, $4, 'Viewer', 'viewer-wa@demo.example', 'viewer')
     ON CONFLICT DO NOTHING`,
    [OTHER_USER, OTHER_CLIENT, VIEWER, CLIENT],
  );
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: API_URL,
    AUTH_MODE: 'dev',
    WHATSAPP_CONNECT: 'fake',
    WHATSAPP_TOKEN_KEY: KEY,
    WHATSAPP_DEV_REDIRECT_TO: MY_PHONE,
    WHATSAPP_APP_SECRET: SECRET,
    CONTACT_INBOX: 'team@talos.example',
    SUPPORT_WHATSAPP: '966500000123',
  });
  app = buildApp(config, pool, {
    whatsapp: sender, metaConnect: meta, workerPool: worker, now: () => clock, processWebhooksInline: true, mailer,
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await worker.end();
  await admin.end();
});

const get = (headers = owner) => app.inject({ method: 'GET', url: '/api/whatsapp', headers });
const connect = (body: Record<string, unknown>, headers: Record<string, string> = owner) =>
  app.inject({ method: 'POST', url: '/api/whatsapp/connect', headers, payload: body });
const sendReminder = () =>
  app.inject({ method: 'POST', url: `/api/debts/${IMRAN_DEBT}/send-reminder`, headers: as(CLIENT, STAFF), payload: { purpose: 'first_reminder' } });

async function hook(payload: unknown) {
  const body = JSON.stringify(payload);
  return app.inject({
    method: 'POST',
    url: '/webhooks/whatsapp',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}` },
    payload: body,
  });
}
const change = (waba: string, field: string, value: Record<string, unknown>) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: waba, changes: [{ field, value }] }],
});
const block = async (client = CLIENT) =>
  (await admin.query<{ b: string | null }>(`SELECT app.client_messaging_block($1) AS b`, [client])).rows[0]!.b;

describe('the sealed token', () => {
  it('opens only with the same key, and any change is caught', () => {
    const seal = new TokenSeal(KEY);
    const sealed = seal.seal('EAAG-secret-token');
    expect(sealed.toString('latin1')).not.toContain('EAAG');
    expect(seal.open(sealed)).toBe('EAAG-secret-token');
    expect(seal.seal('same')).not.toEqual(seal.seal('same')); // a new nonce every time
    const bent = Buffer.from(sealed);
    bent[bent.length - 1] = bent[bent.length - 1]! ^ 1;
    expect(() => seal.open(bent)).toThrow();
    expect(() => new TokenSeal(Buffer.alloc(32, 8).toString('base64')).open(sealed)).toThrow();
    expect(() => new TokenSeal(Buffer.alloc(16).toString('base64'))).toThrow(/32 bytes/);
  });

  it('the settings refuse a pretend Meta in production, and connecting without a key or Meta app', () => {
    const base = { DATABASE_URL: API_URL };
    expect(() => loadConfig({ ...base, NODE_ENV: 'development', WHATSAPP_CONNECT: 'fake' })).toThrow(/WHATSAPP_TOKEN_KEY/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'development', WHATSAPP_CONNECT: 'fake', WHATSAPP_TOKEN_KEY: 'c2hvcnQ=' })).toThrow(/32 bytes/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'development', WHATSAPP_CONNECT: 'meta', WHATSAPP_TOKEN_KEY: KEY })).toThrow(/META_APP_ID/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', WHATSAPP_CONNECT: 'fake', WHATSAPP_TOKEN_KEY: KEY })).toThrow();
  });
});

describe('the Graph calls', () => {
  it('match what Meta documents for Tech Providers', async () => {
    const seen: { url: string; method: string; auth: string | null; body: unknown }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      seen.push({ url, method: init.method ?? 'GET', auth: headers.authorization ?? null, body: init.body ? JSON.parse(init.body as string) : null });
      const reply = url.includes('oauth/access_token')
        ? { access_token: 'BUSINESS' }
        : url.includes('message_templates')
          ? { id: '555', status: 'PENDING' }
          : url.includes('fields=')
            ? { display_phone_number: '+966 55 123 4567', verified_name: 'Nokhba', name_status: 'PENDING_REVIEW', quality_rating: 'GREEN' }
            : { success: true };
      return new Response(JSON.stringify(reply), { status: 200 });
    }) as unknown as typeof fetch;
    const g = new GraphMetaConnect('1111', 'app-secret', 'v21.0', fake);
    expect(await g.exchangeCode('CODE')).toBe('BUSINESS');
    expect(await g.numberInfo('22', 'BUSINESS')).toEqual({
      displayPhone: '+966551234567', verifiedName: 'Nokhba', nameStatus: 'pending', qualityRating: 'green',
    });
    await g.subscribeApp('33', 'BUSINESS');
    await g.register('22', '123456', 'BUSINESS');
    const t: TemplateRequest = { name: 'payment_reminder', language: 'ar', category: 'UTILITY', body: 'Hi {{1}}', example: ['Ahmed'] };
    expect(await g.createTemplate('33', 'BUSINESS', t)).toEqual({ id: '555', status: 'PENDING' });

    expect(seen[0]!.url).toBe('https://graph.facebook.com/v21.0/oauth/access_token?client_id=1111&client_secret=app-secret&code=CODE');
    expect(seen[0]!.auth).toBeNull();
    expect(seen.slice(1).every((s) => s.auth === 'Bearer BUSINESS')).toBe(true);
    expect(seen[2]).toMatchObject({ method: 'POST', url: 'https://graph.facebook.com/v21.0/33/subscribed_apps' });
    expect(seen[3]).toMatchObject({ method: 'POST', url: 'https://graph.facebook.com/v21.0/22/register', body: { messaging_product: 'whatsapp', pin: '123456' } });
    expect(seen[4]!.body).toEqual({
      name: 'payment_reminder', language: 'ar', category: 'UTILITY',
      components: [{ type: 'BODY', text: 'Hi {{1}}', example: { body_text: [['Ahmed']] } }],
    });
  });

  it('turns a Meta error into its code and the words Meta wrote for the person', async () => {
    const fake = (async () =>
      new Response(JSON.stringify({ error: { code: 100, error_subcode: 33, message: 'bad', error_user_msg: 'Try again' } }), { status: 400 })) as unknown as typeof fetch;
    await expect(new GraphMetaConnect('1', 's', 'v21.0', fake).exchangeCode('x')).rejects.toMatchObject({ code: 'meta_100_33', userMessage: 'Try again' });
  });
});

describe('Meta\'s rules for a template\'s text', () => {
  it('refuses a variable at the start or the end (even before a full stop), gaps and two variables side by side', () => {
    expect(templateBodyProblem('The remaining amount is SAR {{1}}.')).toMatch(/start or end/);
    expect(templateBodyProblem('المبلغ المتبقي {{1}}')).toMatch(/start or end/);
    expect(templateBodyProblem('{{1}}, hello')).toMatch(/start or end/);
    expect(templateBodyProblem('Hello {{1}}, from {{3}} today.')).toMatch(/numbered/);
    expect(templateBodyProblem('Hello {{1}} {{2}} today.')).toMatch(/next to each other/);
    expect(templateBodyProblem('Hello {{1}}, the amount is SAR {{2}} for you.')).toBeUndefined();
  });

  it('every one of Talos\'s templates passes, in every language', async () => {
    const rows = (await admin.query(`SELECT meta_template_name, language, body FROM app.message_templates WHERE client_id IS NULL`)).rows;
    expect(rows.length).toBeGreaterThanOrEqual(10);
    const problems = rows.map((r) => [r.meta_template_name, r.language, templateBodyProblem(r.body)]).filter((p) => p[2]);
    expect(problems).toEqual([]);
  });
});

describe('Meta\'s window filled in, and where companies stop', () => {
  const stop = (body: Record<string, unknown>, headers: Record<string, string> = owner) =>
    app.inject({ method: 'POST', url: '/api/whatsapp/stops', headers, payload: body });

  it('owners and admins get what Talos already knows, to fill in Meta\'s window; others do not', async () => {
    const v = (await get()).json();
    expect(v.setup.support_whatsapp).toBe('966500000123');
    expect(v.prefill.business).toMatchObject({ name: expect.any(String), email: expect.stringContaining('@'), timezone: 'UTC+03:00' });
    expect(v.prefill.phone.displayName).toBeTruthy();
    expect(v.last_stop).toBeNull();
    expect((await get(as(CLIENT, VIEWER))).json().prefill).toBeNull();
    expect((await get(as(CLIENT, STAFF))).json().prefill).toBeNull();
  });

  it('a stop is kept, shown as help, and Talos\'s team is emailed once every 30 minutes', async () => {
    expect((await stop({ outcome: 'cancelled', step: 'PHONE_NUMBER_VERIFICATION' }, as(CLIENT, STAFF))).statusCode).toBe(403);
    expect((await stop({ outcome: 'cancelled', step: 'drop table' })).statusCode).toBe(400);
    expect((await stop({ outcome: 'later' })).statusCode).toBe(400);

    clock = new Date('2026-11-08T07:00:00Z');
    expect((await stop({ outcome: 'cancelled', step: 'PHONE_NUMBER_VERIFICATION' })).statusCode).toBe(204);
    clock = new Date('2026-11-08T07:10:00Z');
    expect((await stop({ outcome: 'error', step: 'BUSINESS_ACCOUNT', message: 'Business name already used' })).statusCode).toBe(204);
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({ to: 'team@talos.example', subject: expect.stringContaining('WhatsApp setup stopped') });
    expect(mailer.sent[0]!.text).toContain('PHONE_NUMBER_VERIFICATION');
    expect(mailer.sent[0]!.html).not.toContain('<script');
    clock = new Date('2026-11-08T07:45:00Z');
    await stop({ outcome: 'blocked' });
    expect(mailer.sent).toHaveLength(2);
    clock = SUNDAY_10AM;

    expect((await get()).json().last_stop).toMatchObject({ outcome: 'blocked', step: null });
    // Another company sees nothing of it.
    expect((await get(as(OTHER_CLIENT, OTHER_USER))).json().last_stop).toBeNull();
  });
});

describe('connecting a number', () => {
  it('before: the company uses Talos\'s shared test number, and connecting is offered', async () => {
    const res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ setup: { mode: 'fake', app_id: null }, number: { own: false, status: 'active' }, templates: { total: 0 } });
    expect(res.json().last_stop).not.toBeNull(); // still shown until the company's own number is connected
  });

  it('only owners and admins may connect', async () => {
    expect((await connect({ code: 'c', waba_id: WABA, phone_number_id: PHONE_ID }, as(CLIENT, STAFF))).statusCode).toBe(403);
    expect((await connect({ code: 'c', waba_id: WABA, phone_number_id: PHONE_ID }, as(CLIENT, VIEWER))).statusCode).toBe(403);
    expect((await get(as(CLIENT, VIEWER))).statusCode).toBe(200);
  });

  it('refuses ids that are not Meta\'s, and says what Meta said when the code is bad', async () => {
    expect((await connect({ code: 'c', waba_id: 'abc', phone_number_id: PHONE_ID })).statusCode).toBe(400);
    const bad = await connect({ code: 'bad', waba_id: WABA, phone_number_id: PHONE_ID });
    expect(bad.statusCode).toBe(502);
    expect(bad.json()).toEqual({ error: 'meta_failed', message: 'The sign-up has expired. Please try again.' });
    expect((await admin.query(`SELECT count(*)::int AS n FROM app.sender_numbers WHERE client_id = $1`, [CLIENT])).rows[0].n).toBe(0);
  });

  it('connects: token sealed, number registered with a PIN, templates sent in every language', async () => {
    meta.calls.length = 0;
    const res = await connect({ code: 'code-1', waba_id: WABA, phone_number_id: PHONE_ID });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('fake-token');
    const v = res.json();
    expect(v.number).toMatchObject({ own: true, status: 'active', name_status: 'pending', coexistence: false });
    expect(v.number.display_phone).toMatch(/^\+9665/);
    expect(v.templates).toMatchObject({ total: 8, approved: 0, waiting: 8, refused: [] });

    expect(meta.calls.map((c) => c.op)).toEqual(['exchangeCode', 'numberInfo', 'subscribeApp', 'register', ...Array(8).fill('createTemplate')]);
    const reg = meta.calls.find((c) => c.op === 'register')!;
    expect(reg.args[1]).toMatch(/^[0-9]{6}$/);
    expect(reg.args[2]).toBe('fake-token-code-1');
    const tpl = meta.calls.find((c) => c.op === 'createTemplate')!.args[2] as TemplateRequest;
    expect(tpl).toMatchObject({ category: 'UTILITY' });
    expect(tpl.example).toContain('Al Nokhba Demo Delivery'); // the company's own name as the sample

    // Sealed in a table the API cannot read; never in plain text.
    const secret = (await admin.query(`SELECT s.token_enc, s.pin_enc FROM app.sender_secrets s JOIN app.sender_numbers n ON n.id = s.sender_number_id WHERE n.client_id = $1`, [CLIENT])).rows[0];
    expect(new TokenSeal(KEY).open(secret.token_enc)).toBe('fake-token-code-1');
    expect(new TokenSeal(KEY).open(secret.pin_enc)).toBe(reg.args[1]);
    await expect(pool.query(`SELECT * FROM app.sender_secrets`)).rejects.toThrow(/permission denied/);
    // The audit log has the number, never the token.
    const log = await admin.query(`SELECT details::text AS d FROM audit.activity_log WHERE target_table = 'app.sender_numbers'`);
    expect(log.rows.length).toBeGreaterThan(0);
    expect(log.rows.some((r) => r.d.includes('fake-token'))).toBe(false);
    expect(await block()).toBeNull();
    expect(v.last_stop).toBeNull(); // connected: no more help for where it stopped
  });

  it('another company cannot see the number, nor take it', async () => {
    const theirs = await get(as(OTHER_CLIENT, OTHER_USER));
    expect(theirs.json().number).toBeNull();
    const take = await connect({ code: 'code-x', waba_id: WABA, phone_number_id: PHONE_ID }, as(OTHER_CLIENT, OTHER_USER));
    expect(take.statusCode).toBe(409);
    expect(take.json().error).toBe('number_taken');
    expect(await block(OTHER_CLIENT)).not.toBeNull();
  });
});

describe('sending from the company\'s own number', () => {
  it('Talos\'s own templates cannot be used on it: a template must be approved on the company\'s account', async () => {
    await admin.query(`UPDATE app.message_templates SET approval_status = 'approved' WHERE client_id IS NULL`);
    const res = await sendReminder();
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('no_template');
  });

  it('Meta approves a template (webhook); the reminder goes out with the company\'s number and token', async () => {
    const t = (await admin.query(`SELECT meta_template_id FROM app.message_templates WHERE client_id = $1 AND meta_template_name = 'payment_reminder' AND language = 'ar'`, [CLIENT])).rows[0];
    const ev = { event: 'APPROVED', message_template_id: t.meta_template_id, message_template_name: 'payment_reminder', message_template_language: 'ar', reason: 'NONE' };
    expect((await hook(change(WABA, 'message_template_status_update', ev))).json()).toEqual({ received: 1 });
    expect((await hook(change(WABA, 'message_template_status_update', ev))).json()).toEqual({ received: 0 }); // Meta's retry
    expect((await get()).json().templates).toMatchObject({ approved: 1, waiting: 7 });

    const res = await sendReminder();
    expect(res.statusCode).toBe(200);
    const sent = sender.templates.at(-1)!;
    expect(sent).toMatchObject({ phoneNumberId: PHONE_ID, accessToken: 'fake-token-code-1', templateName: 'payment_reminder', to: MY_PHONE });
  });

  it('a reply to the company\'s number belongs to that company, and is answered with its token', async () => {
    const msg = (to: string) => ({
      object: 'whatsapp_business_account',
      entry: [{ id: WABA, changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: to },
        messages: [{ id: `wamid.in.${to}.${Date.now()}`, from: IMRAN_PHONE.slice(1), timestamp: String(SUNDAY_10AM.getTime() / 1000), type: 'text', text: { body: 'hello' } }],
      } }] }],
    });
    await hook(msg(PHONE_ID));
    const saved = (await admin.query(`SELECT client_id FROM app.messages WHERE direction = 'inbound' ORDER BY created_at DESC LIMIT 1`)).rows[0];
    expect(saved.client_id).toBe(CLIENT);
    const reply = sender.texts.at(-1)!;
    expect(reply).toMatchObject({ phoneNumberId: PHONE_ID, accessToken: 'fake-token-code-1' });

    // The same person writing to another company's number is not this company's debtor there.
    await admin.query(
      `INSERT INTO app.sender_numbers (client_id, phone_number_id, waba_id, display_phone, display_name, is_shared, status)
       VALUES ($1, '200000000002', '200000000001', '+966500000999', 'Other', false, 'active')`,
      [OTHER_CLIENT],
    );
    const before = (await admin.query(`SELECT count(*)::int AS n FROM app.messages WHERE direction = 'inbound'`)).rows[0].n;
    await hook(msg('200000000002'));
    expect((await admin.query(`SELECT count(*)::int AS n FROM app.messages WHERE direction = 'inbound'`)).rows[0].n).toBe(before);
    const ev = (await admin.query(`SELECT error FROM app.webhook_events WHERE payload->>'to_phone_number_id' = '200000000002'`)).rows[0];
    expect(ev.error).toBe('unknown_sender');
  });

  it('in development, a first message from the test phone is found by its number when nothing was sent yet', async () => {
    const hello = (id: string) => ({
      object: 'whatsapp_business_account',
      entry: [{ id: '200000000001', changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: '200000000002' },
        messages: [{ id, from: MY_PHONE.slice(1), timestamp: String(SUNDAY_10AM.getTime() / 1000), type: 'text', text: { body: 'hello' } }],
      } }] }],
    });
    const error = async (id: string) =>
      (await admin.query(`SELECT error FROM app.webhook_events WHERE event_id = $1`, [`msg:${id}`])).rows[0].error;
    // Not this company's debtor: another company's conversation with the same phone is never used.
    await hook(hello('wamid.first.1'));
    expect(await error('wamid.first.1')).toBe('unknown_sender');
    const d = (
      await admin.query(
        `INSERT INTO app.debtors (client_id, ref_code, id_type, id_number, full_name, preferred_language)
         VALUES ($1, 'D-900001', 'iqama', '2000000099', 'New Debtor', 'en') RETURNING id`,
        [OTHER_CLIENT],
      )
    ).rows[0].id;
    await admin.query(`INSERT INTO app.debtor_phones (client_id, debtor_id, phone_e164, is_primary, status) VALUES ($1, $2, $3, true, 'active')`, [OTHER_CLIENT, d, MY_PHONE]);
    await hook(hello('wamid.first.2'));
    const saved = await admin.query(`SELECT client_id, debtor_id FROM app.messages WHERE provider_message_id = 'wamid.first.2'`);
    expect(saved.rows).toEqual([{ client_id: OTHER_CLIENT, debtor_id: d }]);
  });
});

describe('Meta\'s webhooks about the account', () => {
  it('a refused template is shown with Meta\'s reason, and staff are told', async () => {
    const t = (await admin.query(`SELECT meta_template_id FROM app.message_templates WHERE client_id = $1 AND meta_template_name = 'payment_follow_up' AND language = 'en'`, [CLIENT])).rows[0];
    await hook(change(WABA, 'message_template_status_update', { event: 'REJECTED', message_template_id: t.meta_template_id, reason: 'INCORRECT_CATEGORY' }));
    expect((await get()).json().templates.refused).toEqual([{ name: 'payment_follow_up', language: 'en', reason: 'INCORRECT_CATEGORY' }]);
    const n = (await admin.query(`SELECT data FROM app.notifications WHERE client_id = $1 AND data->>'event' = 'template_refused'`, [CLIENT])).rows[0];
    expect(n.data).toMatchObject({ name: 'payment_follow_up', language: 'en', status: 'rejected', reason: 'INCORRECT_CATEGORY' });
  });

  it('display name and quality updates', async () => {
    await hook(change(WABA, 'phone_number_name_update', { display_phone_number: '966543210', decision: 'APPROVED', requested_verified_name: 'Nokhba Delivery' }));
    await hook(change(WABA, 'phone_number_quality_update', { display_phone_number: '966543210', event: 'FLAGGED', current_limit: 'TIER_250' }));
    expect((await get()).json().number).toMatchObject({ name_status: 'approved', display_name: 'Nokhba Delivery', quality_rating: 'red', messaging_limit: 'TIER_250' });
    expect((await admin.query(`SELECT count(*)::int AS n FROM app.notifications WHERE client_id = $1 AND data->>'event' = 'whatsapp_quality'`, [CLIENT])).rows[0].n).toBe(1);
  });

  it('an account no company owns is kept and marked', async () => {
    await hook(change('999999999', 'phone_number_name_update', { decision: 'APPROVED' }));
    const ev = (await admin.query(`SELECT error FROM app.webhook_events WHERE event_id LIKE 'phone_number_name_update:999999999:%'`)).rows[0];
    expect(ev.error).toBe('unknown_account');
  });

  it('the company removing Talos from its account stops messages', async () => {
    await hook(change(WABA, 'account_update', { event: 'PARTNER_REMOVED' }));
    expect(await block()).toBe('whatsapp_not_connected');
    expect((await sendReminder()).json().error).toBe('whatsapp_not_connected');
  });
});

describe('trying again and disconnecting', () => {
  it('a number whose registration fails waits, and trying again finishes it', async () => {
    meta.failRegister = true;
    const res = await connect({ code: 'code-2', waba_id: WABA, phone_number_id: '109876543211' });
    expect(res.statusCode).toBe(200);
    expect(res.json().number).toMatchObject({ status: 'connecting', last_error: 'The number has a different two-step PIN.' });
    expect(await block()).toBe('whatsapp_not_connected');

    const pin = (meta.calls.filter((c) => c.op === 'register').at(-1)!.args[1]) as string;
    meta.failRegister = false;
    meta.calls.length = 0;
    const again = await app.inject({ method: 'POST', url: '/api/whatsapp/retry', headers: owner });
    expect(again.statusCode).toBe(200);
    expect(again.json().number).toMatchObject({ status: 'active', last_error: null });
    // The same PIN as the first time, with the saved token.
    expect(meta.calls.find((c) => c.op === 'register')!.args).toEqual(['109876543211', pin, 'fake-token-code-2']);
    expect(await block()).toBeNull();
  });

  it('a number kept on the WhatsApp Business app is not registered again', async () => {
    meta.calls.length = 0;
    const res = await connect({ code: 'code-3', waba_id: WABA, phone_number_id: '109876543212', coexistence: true });
    expect(res.json().number).toMatchObject({ status: 'active', coexistence: true });
    expect(meta.calls.some((c) => c.op === 'register')).toBe(false);
    // The earlier number of the company is no longer used.
    const old = (await admin.query(`SELECT status FROM app.sender_numbers WHERE phone_number_id = '109876543211'`)).rows[0];
    expect(old.status).toBe('disabled');
  });

  it('disconnecting forgets the token and stops messages', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/whatsapp/disconnect', headers: owner });
    expect(res.statusCode).toBe(200);
    expect(res.json().number).toBeNull();
    expect((await admin.query(`SELECT count(*)::int AS n FROM app.sender_secrets s JOIN app.sender_numbers n ON n.id = s.sender_number_id WHERE n.client_id = $1`, [CLIENT])).rows[0].n).toBe(0);
    expect(await block()).toBe('whatsapp_not_connected');
    expect((await app.inject({ method: 'POST', url: '/api/whatsapp/disconnect', headers: owner })).statusCode).toBe(409);
  });
});
