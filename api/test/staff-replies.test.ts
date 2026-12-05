/**
 * Staff take over a conversation and reply by hand (step 1.15): the 24-hour
 * window, working hours, the wording rule, roles, other companies, and the
 * assistant stepping back while staff answer. Fake AI and fake WhatsApp.
 */
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LlmClient, LlmRequest, LlmResponse } from '../src/ai/llm.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import type { SendResult, TextMessage, WhatsAppSender } from '../src/whatsapp/client.js';

const API_URL = process.env.TEST_DATABASE_URL ?? 'postgres://talos_api:talos_api_dev@localhost:5432/talos_test';
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/talos_test';
const WORKER_URL = process.env.TEST_WORKER_DATABASE_URL ?? 'postgres://talos_jobs:talos_jobs_dev@localhost:5432/talos_test';

const SECRET = 'test-app-secret';
const MY_PHONE = '+966511111111';
const CLIENT = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-000000000002';
const VIEWER_ID = '22222222-2222-4222-8222-0000000000ef';
const STAFF = { 'x-client-id': CLIENT, 'x-user-id': STAFF_ID };
const VIEWER = { 'x-client-id': CLIENT, 'x-user-id': VIEWER_ID };
const OTHER = { 'x-client-id': 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'x-user-id': 'cccccccc-cccc-4ccc-8ccc-000000000001' };

const IMRAN = '33333333-3333-4333-8333-000000000001';
const IMRAN_PHONE = '+966500000001';
const SURESH = '33333333-3333-4333-8333-000000000005';

const SUNDAY_10AM = new Date('2026-11-08T07:00:00Z'); // Riyadh 10:00, working hours
let clock = SUNDAY_10AM;
const at = (iso: string) => (clock = new Date(iso));

class FakeLlm implements LlmClient {
  calls: LlmRequest[] = [];
  async generateJson(req: LlmRequest): Promise<LlmResponse> {
    this.calls.push(req);
    const answer = { intent: 'question', reply: 'Thank you for your message.', debt_ref: null, promise_date: null, promise_amount: null, dispute_reason: null, needs_human: false, confidence: 0.9 };
    return { text: JSON.stringify(answer), model: 'fake-model', inputTokens: 10, outputTokens: 5, costUsd: '0' };
  }
}

class FakeSender implements WhatsAppSender {
  texts: TextMessage[] = [];
  fail = false;
  async sendTemplate(): Promise<SendResult> {
    return { ok: true, providerMessageId: 'wamid.T' };
  }
  async sendText(msg: TextMessage): Promise<SendResult> {
    if (this.fail) return { ok: false, errorCode: 'meta_131000', errorMessage: 'Something went wrong', retryable: false };
    this.texts.push(msg);
    return { ok: true, providerMessageId: `wamid.staff.${this.texts.length}.${Date.now()}` };
  }
}

let admin: pg.Pool;
let pool: pg.Pool;
let worker: pg.Pool;
let app: FastifyInstance;
const llm = new FakeLlm();
const sender = new FakeSender();
let seq = 0;

async function inbound(from: string, text: string) {
  seq += 1;
  const id = `wamid.st.${seq}.${Date.now()}`;
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { messages: [{ id, from: from.replace('+', ''), timestamp: String(Math.floor(clock.getTime() / 1000)), type: 'text', text: { body: text } }] } }] }],
  });
  const sig = `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
  const res = await app.inject({ method: 'POST', url: '/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: body });
  expect(res.statusCode).toBe(200);
  return (await admin.query(`SELECT id FROM app.messages WHERE provider_message_id = $1`, [id])).rows[0].id as string;
}

const reply = (debtor: string, text: string, headers: Record<string, string> = STAFF) =>
  app.inject({ method: 'POST', url: `/api/debtors/${debtor}/reply`, headers, payload: { text } });
const state = async (debtor: string, headers: Record<string, string> = STAFF) =>
  app.inject({ method: 'GET', url: `/api/debtors/${debtor}/conversation`, headers });
const assistant = (debtor: string, on: boolean, headers: Record<string, string> = STAFF) =>
  app.inject({ method: 'POST', url: `/api/debtors/${debtor}/assistant`, headers, payload: { on } });

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  pool = createPool(API_URL);
  worker = createPool(WORKER_URL);
  await admin.query(
    `INSERT INTO app.clients (id, legal_name, cr_number, owner_name, owner_phone, owner_email, status)
     VALUES ($1, 'Other Staff Client', '0000000066', 'Other', '+966500000266', 'sr@test.example', 'active') ON CONFLICT DO NOTHING`,
    [OTHER['x-client-id']],
  );
  await admin.query(
    `INSERT INTO app.users (id, client_id, full_name, email, role)
     VALUES ($1, $2, 'Other Owner', 'sr@test.example', 'owner'), ($3, $4, 'Viewer Staff Test', 'viewer-sr@demo.example', 'viewer')
     ON CONFLICT DO NOTHING`,
    [OTHER['x-user-id'], OTHER['x-client-id'], VIEWER_ID, CLIENT],
  );
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: API_URL,
    AUTH_MODE: 'dev',
    WHATSAPP_DEV_REDIRECT_TO: MY_PHONE,
    WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    WHATSAPP_APP_SECRET: SECRET,
  });
  app = buildApp(config, pool, { whatsapp: sender, llm, now: () => clock, workerPool: worker, processWebhooksInline: true });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await worker?.end();
  await admin?.end();
});

describe('replying by hand', () => {
  it('shows who answers and until when a reply is allowed', async () => {
    at('2026-11-08T07:00:00Z');
    await inbound(IMRAN_PHONE, 'Can I talk to someone?');
    const s = (await state(IMRAN)).json();
    expect(s).toMatchObject({ assistant: true, taken_over_by: null, blocked: null, within_working_hours: true, window_closes_at: '2026-11-09T07:00:00.000Z' });
    expect(s.working_hours).toMatchObject({ start: '09:00', end: '20:00', timezone: 'Asia/Riyadh' });
  });

  it('sends the reply, keeps it in the conversation, and takes the conversation over', async () => {
    at('2026-11-08T08:00:00Z');
    const before = sender.texts.length;
    const res = await reply(IMRAN, '  Hello Imran, I am Sara from the team. How can I help?  ');
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('sent');
    // Outside production every message goes to the developer's own number.
    expect(sender.texts.slice(before)).toEqual([expect.objectContaining({ to: MY_PHONE, text: 'Hello Imran, I am Sara from the team. How can I help?', phoneNumberId: '1234567890' })]);
    const msg = (await admin.query(`SELECT * FROM app.messages WHERE id = $1`, [res.json().message_id])).rows[0];
    expect(msg).toMatchObject({ direction: 'outbound', ai_generated: false, sent_by: STAFF_ID, status: 'sent', debtor_id: IMRAN });
    expect(msg.provider_message_id).toMatch(/^wamid\.staff\./);
    const s = (await state(IMRAN)).json();
    expect(s).toMatchObject({ assistant: false, taken_over_by: 'Demo Collections Staff', taken_over_at: '2026-11-08T08:00:00.000Z' });
    // The takeover is in the audit log.
    const audit = await admin.query(
      `SELECT 1 FROM audit.activity_log WHERE target_table = 'app.debtors' AND target_id = $1 AND actor_id = $2 AND action = 'debtors.update'`,
      [IMRAN, STAFF_ID],
    );
    expect(audit.rows.length).toBeGreaterThan(0);
  });

  it('while staff answer, the assistant keeps the message and tells staff, but does not reply', async () => {
    at('2026-11-08T09:00:00Z');
    const calls = llm.calls.length;
    const sent = sender.texts.length;
    const id = await inbound(IMRAN_PHONE, 'Thanks Sara, when can I pay?');
    expect(llm.calls.length).toBe(calls);
    expect(sender.texts.length).toBe(sent);
    const note = (await admin.query(`SELECT kind, data FROM app.notifications WHERE target_id = $1`, [id])).rows;
    expect(note).toEqual([expect.objectContaining({ kind: 'reply', data: expect.objectContaining({ event: 'needs_reply', debtor_id: IMRAN }) })]);
    const run = (await admin.query(`SELECT output, needs_human FROM ai.agent_runs WHERE message_id = $1`, [id])).rows[0];
    expect(run).toMatchObject({ needs_human: true, output: expect.objectContaining({ problem: 'staff_handling' }) });
  });

  it('handing back lets the assistant answer again', async () => {
    const res = await assistant(IMRAN, true);
    expect(res.json()).toMatchObject({ assistant: true, taken_over_by: null });
    const calls = llm.calls.length;
    const sent = sender.texts.length;
    await inbound(IMRAN_PHONE, 'Hello again');
    expect(llm.calls.length).toBe(calls + 1);
    expect(sender.texts.at(-1)?.text).toBe('Thank you for your message.');
    expect(sender.texts.length).toBe(sent + 1);
    // Taking over without writing works too.
    expect((await assistant(IMRAN, false)).json()).toMatchObject({ assistant: false, taken_over_by: 'Demo Collections Staff' });
    await assistant(IMRAN, true);
  });

  it('refuses outside working hours, and after the 24-hour window (a template is needed then)', async () => {
    at('2026-11-08T18:30:00Z'); // 21:30 in Riyadh
    let res = await reply(IMRAN, 'Hello');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('outside_working_hours');
    expect((await state(IMRAN)).json().blocked).toBe('outside_working_hours');

    at('2026-11-10T08:00:00Z'); // Tuesday 11:00, more than 24 hours after the last message
    res = await reply(IMRAN, 'Hello');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('window_closed');
    expect((await state(IMRAN)).json()).toMatchObject({ blocked: 'window_closed', window_closes_at: null, phone_id: null });
    // A person who never wrote has no window at all.
    expect((await state(SURESH)).json().blocked).toBe('window_closed');
  });

  it('never sends legal steps or pressure, and saves nothing then', async () => {
    at('2026-11-10T08:00:00Z');
    await inbound(IMRAN_PHONE, 'Hi');
    const count = async () => Number((await admin.query(`SELECT count(*) FROM app.messages WHERE debtor_id = $1 AND sent_by IS NOT NULL`, [IMRAN])).rows[0].count);
    const before = await count();
    for (const text of ['We will take you to court.', 'سيتم رفع دعوى عليك', 'Your request will go to Najiz', 'We will call your employer']) {
      const res = await reply(IMRAN, text);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('wording_not_allowed');
    }
    expect(await count()).toBe(before);
    const empty = await reply(IMRAN, '   ');
    expect(empty.statusCode).toBe(400);
    expect((await reply(IMRAN, 'x'.repeat(1001))).statusCode).toBe(400);
  });

  it('keeps a failed send visible as failed', async () => {
    sender.fail = true;
    const res = await reply(IMRAN, 'Are you there?');
    sender.fail = false;
    expect(res.statusCode).toBe(502);
    const msg = (await admin.query(`SELECT status, error_code FROM app.messages WHERE id = $1`, [res.json().message_id])).rows[0];
    expect(msg).toEqual({ status: 'failed', error_code: 'meta_131000' });
  });

  it('stops when the company may not message, or the debtor cannot be contacted', async () => {
    await admin.query(`UPDATE app.debtors SET status = 'do_not_contact' WHERE id = $1`, [IMRAN]);
    let res = await reply(IMRAN, 'Hello');
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('debtor_not_contactable');
    await admin.query(`UPDATE app.debtors SET status = 'active' WHERE id = $1`, [IMRAN]);

    await admin.query(`UPDATE app.clients SET status = 'suspended' WHERE id = $1`, [CLIENT]);
    res = await reply(IMRAN, 'Hello');
    expect(res.json().error).toBe('account_not_active');
    await admin.query(`UPDATE app.clients SET status = 'active' WHERE id = $1`, [CLIENT]);
  });

  it('viewers only read, and another company sees nothing', async () => {
    const before = (await state(IMRAN)).json();
    expect((await reply(IMRAN, 'Hello', VIEWER)).statusCode).toBe(403);
    expect((await assistant(IMRAN, false, VIEWER)).statusCode).toBe(403);
    expect((await state(IMRAN, VIEWER)).statusCode).toBe(200);
    expect((await state(IMRAN, OTHER)).statusCode).toBe(404);
    expect((await reply(IMRAN, 'Hello', OTHER)).statusCode).toBe(404);
    expect((await assistant(IMRAN, false, OTHER)).statusCode).toBe(404);
    expect((await state(IMRAN)).json()).toEqual(before); // unchanged by the viewer and the other company
  });
});
