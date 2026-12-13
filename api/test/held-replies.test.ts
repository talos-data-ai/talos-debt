/**
 * Replies held outside working hours (step 1.11): held, replaced by a newer
 * message, sent by the scheduler when hours start (once only), expired when
 * the 24-hour window closes first, and sent or dropped by staff.
 * Fake AI, fake WhatsApp, a fixed clock.
 */
import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LlmClient, LlmRequest, LlmResponse } from '../src/ai/llm.js';
import { sendHeldReplies } from '../src/agent/held.js';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createPool } from '../src/db.js';
import { Scheduler } from '../src/scheduler/scheduler.js';
import type { SendResult, TextMessage, WhatsAppSender } from '../src/whatsapp/client.js';

const API_URL = process.env.TEST_DATABASE_URL ?? 'postgres://talos_api:talos_api_dev@localhost:5432/talos_test';
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/talos_test';
const WORKER_URL = process.env.TEST_WORKER_DATABASE_URL ?? 'postgres://talos_jobs:talos_jobs_dev@localhost:5432/talos_test';

const SECRET = 'test-app-secret';
const MY_PHONE = '+966511111111';
const CLIENT = '11111111-1111-4111-8111-111111111111';
const STAFF_ID = '22222222-2222-4222-8222-000000000002';
const VIEWER_ID = '22222222-2222-4222-8222-0000000000ed';
const STAFF = { 'x-client-id': CLIENT, 'x-user-id': STAFF_ID };
const VIEWER = { 'x-client-id': CLIENT, 'x-user-id': VIEWER_ID };
const OTHER = { 'x-client-id': 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'x-user-id': 'cccccccc-cccc-4ccc-8ccc-000000000001' };

const IMRAN = '33333333-3333-4333-8333-000000000001';
const FAHAD = '33333333-3333-4333-8333-000000000002';
const RAHIM = '33333333-3333-4333-8333-000000000003';
const SURESH = '33333333-3333-4333-8333-000000000005';
const PHONE: Record<string, string> = { [IMRAN]: '+966500000001', [FAHAD]: '+966500000002', [RAHIM]: '+966500000003', [SURESH]: '+966500000005' };

let clock = new Date('2026-11-08T18:30:00Z'); // Sunday 21:30 in Riyadh, after hours
const at = (iso: string) => (clock = new Date(iso));

class FakeLlm implements LlmClient {
  calls: LlmRequest[] = [];
  reply = 'Thank you for your message. The amount still owed is shown in your last reminder.';
  async generateJson(req: LlmRequest): Promise<LlmResponse> {
    this.calls.push(req);
    const answer = { intent: 'question', reply: this.reply, debt_ref: null, promise_date: null, promise_amount: null, dispute_reason: null, needs_human: false, confidence: 0.9 };
    return { text: JSON.stringify(answer), model: 'fake-model', inputTokens: 10, outputTokens: 5, costUsd: '0' };
  }
}

class FakeSender implements WhatsAppSender {
  texts: TextMessage[] = [];
  async sendTemplate(): Promise<SendResult> {
    return { ok: true, providerMessageId: `wamid.tpl.${Date.now()}.${Math.random()}` };
  }
  async sendText(msg: TextMessage): Promise<SendResult> {
    this.texts.push(msg);
    return { ok: true, providerMessageId: `wamid.held.${this.texts.length}.${Date.now()}` };
  }
}

let admin: pg.Pool;
let pool: pg.Pool;
let worker: pg.Pool;
let app: FastifyInstance;
let config: Config;
const llm = new FakeLlm();
const sender = new FakeSender();
let seq = 0;

async function inbound(debtorId: string, text: string) {
  seq += 1;
  const id = `wamid.hr.${seq}.${Date.now()}`;
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { messages: [{ id, from: PHONE[debtorId]!.replace('+', ''), timestamp: String(Math.floor(clock.getTime() / 1000)), type: 'text', text: { body: text } }] } }] }],
  });
  const sig = `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
  const res = await app.inject({ method: 'POST', url: '/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: body });
  expect(res.statusCode).toBe(200);
  return (await admin.query(`SELECT id FROM app.messages WHERE provider_message_id = $1`, [id])).rows[0].id as string;
}

const heldOf = async (debtorId: string) =>
  (await admin.query(`SELECT * FROM app.held_replies WHERE debtor_id = $1 ORDER BY created_at, id`, [debtorId])).rows;
const deps = () => ({ pool, workerPool: worker, config, sender, now: () => clock });
const sendHeld = (id: string, text?: string, headers: Record<string, string> = STAFF) =>
  app.inject({ method: 'POST', url: `/api/held-replies/${id}/send`, headers, payload: text ? { text } : {} });
const drop = (id: string, headers: Record<string, string> = STAFF) =>
  app.inject({ method: 'POST', url: `/api/held-replies/${id}/drop`, headers, payload: {} });

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  pool = createPool(API_URL);
  worker = createPool(WORKER_URL);
  await admin.query(
    `INSERT INTO app.clients (id, legal_name, cr_number, owner_name, owner_phone, owner_email, status)
     VALUES ($1, 'Other Held Client', '0000000055', 'Other', '+966500000255', 'hr@test.example', 'active') ON CONFLICT DO NOTHING`,
    [OTHER['x-client-id']],
  );
  await admin.query(
    `INSERT INTO app.users (id, client_id, full_name, email, role)
     VALUES ($1, $2, 'Other Owner', 'hr@test.example', 'owner'), ($3, $4, 'Viewer Held Test', 'viewer-hr@demo.example', 'viewer')
     ON CONFLICT DO NOTHING`,
    [OTHER['x-user-id'], OTHER['x-client-id'], VIEWER_ID, CLIENT],
  );
  config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: API_URL,
    AUTH_MODE: 'dev',
    WHATSAPP_DEV_REDIRECT_TO: MY_PHONE,
    WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    WHATSAPP_APP_SECRET: SECRET,
    // Holding replies is the choice when a company turns off answering at any hour.
    AGENT_REPLY_OUTSIDE_HOURS: 'false',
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

describe('a reply written outside working hours', () => {
  it('is held, not sent, and staff see it on the debtor page', async () => {
    at('2026-11-08T18:30:00Z'); // Sunday 21:30
    const sent = sender.texts.length;
    const msg = await inbound(IMRAN, 'How much is left?');
    expect(sender.texts.length).toBe(sent);
    const held = await heldOf(IMRAN);
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ status: 'waiting', inbound_message_id: msg, ai_generated: true, body: llm.reply, client_id: CLIENT });
    const note = (await admin.query(`SELECT data FROM app.notifications WHERE target_id = $1`, [msg])).rows[0];
    expect(note.data.event).toBe('reply_held');
    const conv = await app.inject({ method: 'GET', url: `/api/debtors/${IMRAN}/conversation`, headers: STAFF });
    expect(conv.json().held).toMatchObject({ id: held[0].id, body: llm.reply, ai_generated: true });
  });

  it('a newer message replaces it: only one reply waits per person', async () => {
    at('2026-11-08T19:00:00Z');
    await inbound(IMRAN, 'Hello?');
    const held = await heldOf(IMRAN);
    expect(held.map((h) => h.status)).toEqual(['replaced', 'waiting']);
  });

  it('goes out when working hours start, once only, as the assistant', async () => {
    at('2026-11-09T05:00:00Z'); // Monday 08:00: not yet
    expect(await sendHeldReplies(deps())).toEqual({ sent: 0, expired: 0, failed: 0 });
    at('2026-11-09T06:05:00Z'); // Monday 09:05
    const before = sender.texts.length;
    expect(await sendHeldReplies(deps())).toMatchObject({ sent: 1 });
    expect(sender.texts.slice(before)).toEqual([expect.objectContaining({ to: MY_PHONE, text: llm.reply })]);
    const held = (await heldOf(IMRAN)).at(-1);
    expect(held).toMatchObject({ status: 'sent', handled_by: null });
    const msg = (await admin.query(`SELECT * FROM app.messages WHERE id = $1`, [held.sent_message_id])).rows[0];
    expect(msg).toMatchObject({ direction: 'outbound', ai_generated: true, sent_by: null, status: 'sent' });
    // Never twice.
    expect(await sendHeldReplies(deps())).toMatchObject({ sent: 0 });
    expect(sender.texts.length).toBe(before + 1);
    // The assistant still answers this person: sending a held reply is not a takeover.
    expect((await app.inject({ method: 'GET', url: `/api/debtors/${IMRAN}/conversation`, headers: STAFF })).json().assistant).toBe(true);
  });

  it('expires, and staff are told, when the 24-hour window closes before working hours', async () => {
    at('2026-11-12T18:00:00Z'); // Thursday 21:00; Friday and Saturday are off
    await inbound(FAHAD, 'Can I pay next week?');
    // The seed's sample messages are dated today: make this the person's last message.
    await admin.query(`UPDATE app.debtor_phones SET last_inbound_at = $2 WHERE phone_e164 = $1`, [PHONE[FAHAD], clock]);
    at('2026-11-15T06:05:00Z'); // Sunday 09:05, more than 24 hours later
    const before = sender.texts.length;
    expect(await sendHeldReplies(deps())).toMatchObject({ sent: 0, expired: 1 });
    expect(sender.texts.length).toBe(before);
    expect((await heldOf(FAHAD)).at(-1).status).toBe('expired');
    const note = (await admin.query(`SELECT kind, data FROM app.notifications WHERE target_id = $1 ORDER BY created_at DESC LIMIT 1`, [FAHAD])).rows[0];
    expect(note).toMatchObject({ kind: 'reply', data: { event: 'held_expired', debtor_id: FAHAD } });
  });

  it('runs in every scheduler round', async () => {
    at('2026-11-15T18:30:00Z'); // Sunday 21:30
    await inbound(RAHIM, 'When do I pay?');
    at('2026-11-16T06:10:00Z'); // Monday 09:10
    const scheduler = new Scheduler({ pool, workerPool: worker, config, sender, now: () => clock });
    const round = await scheduler.tick({ plan: false });
    expect(round.held).toMatchObject({ sent: 1 });
    expect((await heldOf(RAHIM)).at(-1).status).toBe('sent');
  });
});

describe('staff and held replies', () => {
  it('staff send it now, edited, without taking the conversation over', async () => {
    at('2026-11-16T18:30:00Z'); // Monday 21:30
    await inbound(SURESH, 'Is the amount right?');
    const [held] = (await heldOf(SURESH)).filter((h) => h.status === 'waiting');
    // Outside working hours it cannot go out yet.
    let res = await sendHeld(held.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('outside_working_hours');
    at('2026-11-17T05:30:00Z'); // Tuesday 08:30: staff come in early, still before hours
    expect((await sendHeld(held.id)).json().error).toBe('outside_working_hours');
    at('2026-11-17T06:01:00Z'); // 09:01
    // Edited text is checked like any reply by hand.
    res = await sendHeld(held.id, 'We will take you to court');
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('wording_not_allowed');
    res = await sendHeld(held.id, 'Good morning Suresh, the team is checking the amount and will reply today.');
    expect(res.statusCode).toBe(200);
    const after = (await heldOf(SURESH)).find((h) => h.id === held.id);
    expect(after).toMatchObject({ status: 'sent', handled_by: STAFF_ID });
    const msg = (await admin.query(`SELECT * FROM app.messages WHERE id = $1`, [after.sent_message_id])).rows[0];
    expect(msg).toMatchObject({ body: 'Good morning Suresh, the team is checking the amount and will reply today.', ai_generated: false, sent_by: STAFF_ID });
    expect((await app.inject({ method: 'GET', url: `/api/debtors/${SURESH}/conversation`, headers: STAFF })).json()).toMatchObject({ assistant: true, held: null });
    // Already sent: not again, not dropped.
    expect((await sendHeld(held.id)).json().error).toBe('held_not_waiting');
    expect((await drop(held.id)).statusCode).toBe(409);
  });

  it('staff drop it, and the scheduler then leaves it', async () => {
    at('2026-11-17T18:30:00Z');
    await inbound(SURESH, 'Hello again');
    const held = (await heldOf(SURESH)).find((h) => h.status === 'waiting');
    expect((await drop(held.id)).json()).toEqual({ status: 'dropped' });
    at('2026-11-18T06:05:00Z');
    expect(await sendHeldReplies(deps())).toMatchObject({ sent: 0 });
    expect((await heldOf(SURESH)).find((h) => h.id === held.id)).toMatchObject({ status: 'dropped', handled_by: STAFF_ID });
  });

  it('when staff took the conversation over, the scheduler leaves the reply to them', async () => {
    at('2026-11-18T18:30:00Z');
    await inbound(SURESH, 'Are you there?');
    await admin.query(`UPDATE app.debtors SET agent_paused_at = now(), agent_paused_by = $2 WHERE id = $1`, [SURESH, STAFF_ID]);
    at('2026-11-19T06:05:00Z');
    expect(await sendHeldReplies(deps())).toMatchObject({ sent: 0 });
    expect((await heldOf(SURESH)).at(-1).status).toBe('waiting');
    await admin.query(`UPDATE app.debtors SET agent_paused_at = NULL, agent_paused_by = NULL WHERE id = $1`, [SURESH]);
  });

  it('viewers only read, and another company cannot touch it', async () => {
    const held = (await heldOf(SURESH)).find((h) => h.status === 'waiting');
    expect((await sendHeld(held.id, undefined, VIEWER)).statusCode).toBe(403);
    expect((await drop(held.id, VIEWER)).statusCode).toBe(403);
    expect((await sendHeld(held.id, undefined, OTHER)).statusCode).toBe(404);
    expect((await drop(held.id, OTHER)).statusCode).toBe(404);
    expect((await heldOf(SURESH)).find((h) => h.id === held.id).status).toBe('waiting');
  });
});
