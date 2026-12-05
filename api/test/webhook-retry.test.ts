/**
 * Webhook events that failed or were never processed are tried again (1.12):
 * never too early, never twice at once, never answering a person twice, with
 * growing waits, and given up after a few tries. Fake AI, fake WhatsApp.
 */
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { LlmClient, LlmRequest, LlmResponse } from '../src/ai/llm.js';
import type { InboundDeps } from '../src/agent/inbound.js';
import { FakeGateway } from '../src/billing/gateway.js';
import { loadConfig, type Config } from '../src/config.js';
import { createPool } from '../src/db.js';
import type { Mailer } from '../src/login/mailer.js';
import { Scheduler } from '../src/scheduler/scheduler.js';
import { MAX_ATTEMPTS, retryWebhookEvents, type RetryDeps } from '../src/scheduler/webhooks.js';
import type { SendResult, TextMessage, WhatsAppSender } from '../src/whatsapp/client.js';

const API_URL = process.env.TEST_DATABASE_URL ?? 'postgres://talos_api:talos_api_dev@localhost:5432/talos_test';
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/talos_test';
const WORKER_URL = process.env.TEST_WORKER_DATABASE_URL ?? 'postgres://talos_jobs:talos_jobs_dev@localhost:5432/talos_test';

const MY_PHONE = '+966511111111';
const IMRAN_PHONE = '966500000001';
const IMRAN = '33333333-3333-4333-8333-000000000001';
let clock = new Date('2026-11-08T07:00:00Z'); // Sunday 10:00 in Riyadh, working hours
const minutes = (n: number) => (clock = new Date(clock.getTime() + n * 60_000));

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
  async sendTemplate(): Promise<SendResult> {
    return { ok: true, providerMessageId: `wamid.tpl.${Date.now()}.${Math.random()}` };
  }
  async sendText(msg: TextMessage): Promise<SendResult> {
    this.texts.push(msg);
    return { ok: true, providerMessageId: `wamid.retry.${this.texts.length}.${Date.now()}` };
  }
}

let admin: pg.Pool;
let pool: pg.Pool;
let worker: pg.Pool;
let config: Config;
const llm = new FakeLlm();
const sender = new FakeSender();
const gateway = new FakeGateway();
const errors: object[] = [];
let seq = 0;

const mailer: Mailer = { send: async () => undefined } as unknown as Mailer;
function deps(over: Partial<RetryDeps> = {}): RetryDeps {
  const inbound: InboundDeps = { pool, workerPool: worker, config, sender, llm, now: () => clock };
  return {
    workerPool: worker,
    now: () => clock,
    inbound,
    billing: { pool, workerPool: worker, config, gateway, pricing: null, mailer, zatca: null, now: () => clock },
    log: { info: () => undefined, error: (o) => void errors.push(o) },
    ...over,
  };
}

/** An event as the webhook stores it, received some minutes before the clock, never processed. */
async function stored(provider: 'whatsapp' | 'payment_gateway', eventId: string, payload: unknown, minutesAgo = 10) {
  const { rows } = await admin.query<{ id: string }>(
    `INSERT INTO app.webhook_events (provider, event_id, payload, received_at) VALUES ($1, $2, $3, $4) RETURNING id`,
    [provider, eventId, JSON.stringify(payload), new Date(clock.getTime() - minutesAgo * 60_000)],
  );
  return rows[0]!.id;
}
const row = async (id: string) => (await admin.query(`SELECT * FROM app.webhook_events WHERE id = $1`, [id])).rows[0];

function message(text: string) {
  seq += 1;
  return {
    id: `wamid.lost.${seq}.${Date.now()}`,
    from: IMRAN_PHONE,
    timestamp: String(Math.floor((clock.getTime() - 10 * 60_000) / 1000)),
    type: 'text',
    text: { body: text },
  };
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  pool = createPool(API_URL);
  worker = createPool(WORKER_URL);
  config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: API_URL, AUTH_MODE: 'dev', WHATSAPP_DEV_REDIRECT_TO: MY_PHONE, WHATSAPP_PHONE_NUMBER_ID: '1234567890' });
  // Only this file's own events: the seed's are not part of these tests.
  await admin.query(`UPDATE app.webhook_events SET processed_at = now() WHERE processed_at IS NULL`);
});

beforeEach(() => {
  clock = new Date('2026-11-08T07:00:00Z');
});

afterAll(async () => {
  await pool?.end();
  await worker?.end();
  await admin?.end();
});

describe('a WhatsApp message whose webhook never finished', () => {
  it('is answered by the retry, once', async () => {
    const m = message('How much do I owe?');
    const id = await stored('whatsapp', `msg:${m.id}`, m);
    const sent = sender.texts.length;
    expect(await retryWebhookEvents(deps())).toMatchObject({ tried: 1, done: 1 });
    expect(sender.texts.slice(sent)).toEqual([expect.objectContaining({ to: MY_PHONE, text: 'Thank you for your message.' })]);
    expect(await row(id)).toMatchObject({ attempts: 1, error: null, gave_up_at: null });
    expect((await row(id)).processed_at).not.toBeNull();
    const saved = await admin.query(`SELECT id FROM app.messages WHERE provider_message_id = $1`, [m.id]);
    expect(saved.rows).toHaveLength(1);
    // Done: not tried again.
    minutes(60);
    expect(await retryWebhookEvents(deps())).toMatchObject({ tried: 0 });
  });

  it('carries on from a message saved before a crash, without saving it twice', async () => {
    const m = message('Hello, are you there?');
    // The live try saved the message, then stopped before the AI answered.
    const phone = (await admin.query(`SELECT id FROM app.debtor_phones WHERE phone_e164 = $1`, [`+${IMRAN_PHONE}`])).rows[0].id;
    await admin.query(
      `INSERT INTO app.messages (client_id, debtor_id, phone_id, channel, direction, body, status, provider_message_id, created_at)
       VALUES ('11111111-1111-4111-8111-111111111111', $1, $2, 'whatsapp', 'inbound', $3, 'received', $4, $5)`,
      [IMRAN, phone, m.text.body, m.id, new Date(clock.getTime() - 10 * 60_000)],
    );
    const id = await stored('whatsapp', `msg:${m.id}`, m);
    const sent = sender.texts.length;
    expect(await retryWebhookEvents(deps())).toMatchObject({ done: 1 });
    expect(sender.texts.length).toBe(sent + 1);
    const msgs = await admin.query(`SELECT id FROM app.messages WHERE provider_message_id = $1`, [m.id]);
    expect(msgs.rows).toHaveLength(1);
    const runs = await admin.query(`SELECT 1 FROM ai.agent_runs WHERE message_id = $1 AND purpose = 'reply'`, [msgs.rows[0].id]);
    expect(runs.rows).toHaveLength(1);
    expect((await row(id)).processed_at).not.toBeNull();
  });

  it('a message already answered is only marked done, never answered again', async () => {
    const m = message('First try worked');
    const id = await stored('whatsapp', `msg:${m.id}`, m);
    await retryWebhookEvents(deps());
    // The live try had answered but stopped before marking the event: simulate by marking it unprocessed again.
    await admin.query(`UPDATE app.webhook_events SET processed_at = NULL, next_try_at = NULL WHERE id = $1`, [id]);
    const sent = sender.texts.length;
    const calls = llm.calls.length;
    minutes(60);
    expect(await retryWebhookEvents(deps())).toMatchObject({ done: 1 });
    expect(sender.texts.length).toBe(sent);
    expect(llm.calls.length).toBe(calls);
  });

  it('waits until a live try may have finished', async () => {
    const m = message('Just now');
    const id = await stored('whatsapp', `msg:${m.id}`, m, 1);
    expect(await retryWebhookEvents(deps())).toMatchObject({ tried: 0 });
    expect((await row(id)).attempts).toBe(0);
    minutes(5);
    expect(await retryWebhookEvents(deps())).toMatchObject({ tried: 1, done: 1 });
  });

  it('applies a delivery status that was missed', async () => {
    const out = (await admin.query(`SELECT provider_message_id FROM app.messages WHERE direction = 'outbound' AND provider_message_id IS NOT NULL AND status = 'sent' LIMIT 1`)).rows[0];
    const status = { id: out.provider_message_id, status: 'read', timestamp: String(Math.floor(clock.getTime() / 1000) - 600) };
    await stored('whatsapp', `status:${status.id}:read`, status);
    expect(await retryWebhookEvents(deps())).toMatchObject({ done: 1 });
    expect((await admin.query(`SELECT status FROM app.messages WHERE provider_message_id = $1`, [out.provider_message_id])).rows[0].status).toBe('read');
  });
});

describe('an event that keeps failing', () => {
  it('is tried with growing waits, then given up and reported', async () => {
    const id = await stored('whatsapp', 'msg:broken', { id: 'broken', type: 'text' }); // no sender: cannot be processed
    const waits: number[] = [];
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      const round = await retryWebhookEvents(deps());
      expect(round.tried).toBe(1);
      const r = await row(id);
      expect(r.attempts).toBe(i);
      expect(r.error).toMatch(/^error: /);
      expect(r.processed_at).toBeNull();
      if (i < MAX_ATTEMPTS) {
        waits.push((new Date(r.next_try_at).getTime() - clock.getTime()) / 60_000);
        // Not before its time, then again.
        expect(await retryWebhookEvents(deps())).toMatchObject({ tried: 0 });
        clock = new Date(r.next_try_at);
      } else {
        expect(round.gaveUp).toBe(1);
        expect(r.gave_up_at).not.toBeNull();
      }
    }
    expect(waits).toEqual([5, 15, 60, 240]);
    expect(errors).toContainEqual(expect.objectContaining({ provider: 'whatsapp', attempts: MAX_ATTEMPTS }));
    minutes(24 * 60);
    expect(await retryWebhookEvents(deps())).toMatchObject({ tried: 0 });
  });

  it('two schedulers never try the same event at once', async () => {
    const m = message('Only once please');
    await stored('whatsapp', `msg:${m.id}`, m);
    const sent = sender.texts.length;
    const [a, b] = await Promise.all([retryWebhookEvents(deps()), retryWebhookEvents(deps())]);
    expect(a.tried + b.tried).toBe(1);
    expect(sender.texts.length).toBe(sent + 1);
  });
});

describe('payment events and the scheduler', () => {
  it('a payment event that failed live is processed by the retry', async () => {
    const id = await stored('payment_gateway', 'moyasar:evt_lost_1', { id: 'evt_lost_1', type: 'webhook_verification', data: { id: 'wh_9', verification_code: '123456' } });
    expect(await retryWebhookEvents(deps())).toMatchObject({ done: 1 });
    expect(gateway.verified).toContainEqual({ webhookId: 'wh_9', code: '123456' });
    expect((await row(id)).processed_at).not.toBeNull();
  });

  it('without payments set up, payment events wait; without the agent, messages wait', async () => {
    const pay = await stored('payment_gateway', 'moyasar:evt_lost_2', { id: 'evt_lost_2', type: 'payment_paid', data: {} });
    const m = message('Waiting for the agent');
    const msg = await stored('whatsapp', `msg:${m.id}`, m);
    expect(await retryWebhookEvents(deps({ billing: undefined, inbound: undefined }))).toMatchObject({ tried: 0 });
    expect((await row(pay)).attempts).toBe(0);
    expect((await row(msg)).attempts).toBe(0);
    const round = await retryWebhookEvents(deps());
    expect(round).toMatchObject({ tried: 2, done: 2 });
    expect((await row(pay)).error).toBe('not_ours'); // a payment the provider sent that is not one of Talos's charges
  });

  it('runs in every scheduler round', async () => {
    const m = message('From the scheduler');
    const id = await stored('whatsapp', `msg:${m.id}`, m);
    const scheduler = new Scheduler({ pool, workerPool: worker, config, sender, now: () => clock, llm });
    const round = await scheduler.tick({ plan: false });
    expect(round.webhooks).toMatchObject({ tried: 1, done: 1 });
    expect((await row(id)).processed_at).not.toBeNull();
  });
});
