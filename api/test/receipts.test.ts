/**
 * Receipts sent on WhatsApp (step 1.13): the file is downloaded and kept, the
 * AI reads it, and a clear receipt becomes a payment waiting for staff.
 * Fake AI, fake WhatsApp, real database and a temporary storage folder.
 */
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GeminiClient, type LlmClient, type LlmRequest, type LlmResponse } from '../src/ai/llm.js';
import { checkReceipt, parseReceipt, RECEIPT_SYSTEM, type ReceiptRead } from '../src/agent/receipt.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { LocalDiskStorage } from '../src/storage/storage.js';
import { MetaCloudSender, type MediaResult, type SendResult, type TextMessage, type WhatsAppSender } from '../src/whatsapp/client.js';

const API_URL = process.env.TEST_DATABASE_URL ?? 'postgres://talos_api:talos_api_dev@localhost:5432/talos_test';
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/talos_test';
const WORKER_URL = process.env.TEST_WORKER_DATABASE_URL ?? 'postgres://talos_jobs:talos_jobs_dev@localhost:5432/talos_test';

const SECRET = 'test-app-secret';
const MY_PHONE = '+966511111111';
const SUNDAY_10AM = new Date('2026-11-08T07:00:00Z'); // Riyadh 10:00, working hours
const CLIENT = '11111111-1111-4111-8111-111111111111';
const OTHER = { 'x-client-id': 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'x-user-id': 'cccccccc-cccc-4ccc-8ccc-000000000001' };
const OWNER = { 'x-client-id': CLIENT, 'x-user-id': '22222222-2222-4222-8222-000000000001' };

// Seed: Rahim owes 2100.00 on DBT-2026-0003; Imran 3450.00 on DBT-2026-0001.
const RAHIM_PHONE = '+966500000003';
const RAHIM_DEBT = '66666666-6666-4666-8666-000000000003';
const IMRAN_PHONE = '+966500000001';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
const png = (n: number) => Buffer.concat([PNG, Buffer.from(`receipt-${n}`)]);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

class FakeLlm implements LlmClient {
  calls: LlmRequest[] = [];
  receipt: Partial<ReceiptRead> = {};
  async generateJson(req: LlmRequest): Promise<LlmResponse> {
    this.calls.push(req);
    const answer =
      req.system === RECEIPT_SYSTEM
        ? { is_receipt: true, amount: null, currency: 'SAR', date: null, bank: null, reference: null, payer: null, confidence: 0.9, ...this.receipt }
        : {
            intent: 'payment_claimed',
            reply: 'Thank you. The team will check your receipt.',
            debt_ref: null,
            promise_date: null,
            promise_amount: null,
            dispute_reason: null,
            needs_human: true,
            confidence: 0.9,
          };
    return { text: JSON.stringify(answer), model: 'fake-model', inputTokens: 100, outputTokens: 20, costUsd: '0' };
  }
}

class FakeSender implements WhatsAppSender {
  texts: TextMessage[] = [];
  media = new Map<string, Buffer>();
  downloads: string[] = [];
  async sendTemplate(): Promise<SendResult> {
    return { ok: true, providerMessageId: 'wamid.T' };
  }
  async sendText(msg: TextMessage): Promise<SendResult> {
    this.texts.push(msg);
    return { ok: true, providerMessageId: `wamid.reply.${this.texts.length}.${Date.now()}.${Math.random()}` };
  }
  async downloadMedia(id: string, opts: { maxBytes: number }): Promise<MediaResult> {
    this.downloads.push(id);
    const bytes = this.media.get(id);
    if (!bytes) return { ok: false, errorCode: 'not_found', errorMessage: 'gone' };
    if (bytes.length > opts.maxBytes) return { ok: false, errorCode: 'too_large', errorMessage: 'big' };
    return { ok: true, bytes, mimeType: 'image/jpeg' };
  }
}

let admin: pg.Pool;
let pool: pg.Pool;
let worker: pg.Pool;
let dir: string;
let app: FastifyInstance;
const llm = new FakeLlm();
const sender = new FakeSender();
let seq = 0;
let lastId = '';

function imagePayload(from: string, mediaId: string, type: 'image' | 'document' = 'image', caption = '') {
  seq += 1;
  lastId = `wamid.rc.${seq}.${Date.now()}`;
  const file = type === 'image' ? { image: { id: mediaId, mime_type: 'image/jpeg', caption } } : { document: { id: mediaId, mime_type: 'application/pdf', filename: 'transfer.pdf', caption } };
  return {
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { messages: [{ id: lastId, from: from.replace('+', ''), timestamp: String(Math.floor(SUNDAY_10AM.getTime() / 1000)), type, ...file }] } }] }],
  };
}

async function post(payload: unknown) {
  const body = JSON.stringify(payload);
  const sig = `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
  const res = await app.inject({ method: 'POST', url: '/webhooks/whatsapp', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, payload: body });
  expect(res.statusCode).toBe(200);
}

/** What came of the last message posted (by its WhatsApp id, since test messages share one time). */
async function latest(phone: string) {
  const m = (
    await admin.query(
      `SELECT m.id, m.media_document_id FROM app.messages m JOIN app.debtor_phones p ON p.id = m.phone_id
        WHERE p.phone_e164 = $1 AND m.provider_message_id = $2`,
      [phone, lastId],
    )
  ).rows[0];
  const pay = (await admin.query(`SELECT * FROM app.payments WHERE source_message_id = $1`, [m.id])).rows;
  const note = (await admin.query(`SELECT kind, title, data FROM app.notifications WHERE target_id = $1`, [m.id])).rows;
  const run = (await admin.query(`SELECT output, needs_human FROM ai.agent_runs WHERE message_id = $1 AND purpose = 'receipt_read'`, [m.id])).rows;
  const doc = m.media_document_id ? (await admin.query(`SELECT * FROM app.documents WHERE id = $1`, [m.media_document_id])).rows[0] : undefined;
  return { message: m, payments: pay, notes: note, runs: run, doc };
}

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  pool = createPool(API_URL);
  worker = createPool(WORKER_URL);
  dir = await mkdtemp(path.join(tmpdir(), 'talos-receipts-'));
  // A second company, to check it can never open this company's receipts.
  await admin.query(
    `INSERT INTO app.clients (id, legal_name, cr_number, owner_name, owner_phone, owner_email, status)
     VALUES ($1, 'Other Receipts Client', '0000000077', 'Other', '+966500000277', 'rc@test.example', 'active') ON CONFLICT DO NOTHING`,
    [OTHER['x-client-id']],
  );
  await admin.query(
    `INSERT INTO app.users (id, client_id, full_name, email, role) VALUES ($1, $2, 'Other Owner', 'rc@test.example', 'owner') ON CONFLICT DO NOTHING`,
    [OTHER['x-user-id'], OTHER['x-client-id']],
  );
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: API_URL,
    AUTH_MODE: 'dev',
    WHATSAPP_DEV_REDIRECT_TO: MY_PHONE,
    WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    WHATSAPP_APP_SECRET: SECRET,
    WHATSAPP_MEDIA_MAX_MB: '1',
  });
  app = buildApp(config, pool, { whatsapp: sender, llm, now: () => SUNDAY_10AM, workerPool: worker, processWebhooksInline: true, storage: new LocalDiskStorage(dir) });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await worker?.end();
  await admin?.end();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('what the AI read is checked', () => {
  const today = '2026-11-08';
  const read = (r: Partial<ReceiptRead>): ReceiptRead => ({ is_receipt: true, amount: '100', currency: 'SAR', date: null, bank: null, reference: null, payer: null, confidence: 0.8, ...r });

  it('keeps amounts as text with two decimals, in any digits', () => {
    expect(checkReceipt(read({ amount: '2,100' }), today).amount).toBe('2100.00');
    expect(checkReceipt(read({ amount: '٢١٠٠٫٥' }), today).amount).toBe('2100.50');
    expect(checkReceipt(read({ amount: '0045.5' }), today).amount).toBe('45.50');
    for (const bad of ['0', '0.00', '-5', '12.345', '1e3', 'about 500', '12345678901']) {
      expect(checkReceipt(read({ amount: bad }), today)).toMatchObject({ amount: null, usable: false, problem: 'no_amount' });
    }
  });

  it('accepts riyals only, and only a real receipt', () => {
    for (const c of ['SAR', 'ر.س', 'ريال', 'Saudi Riyal', null]) expect(checkReceipt(read({ currency: c }), today).usable).toBe(true);
    expect(checkReceipt(read({ currency: 'USD' }), today)).toMatchObject({ usable: false, problem: 'not_riyals' });
    expect(checkReceipt(read({ is_receipt: false }), today)).toMatchObject({ usable: false, problem: 'not_a_receipt' });
  });

  it('keeps only real dates, not in the future and at most a year old', () => {
    expect(checkReceipt(read({ date: '2026-11-07' }), today).date).toBe('2026-11-07');
    for (const bad of ['2026-11-09', '2025-11-01', '2026-02-30', '1447-05-17', '07/11/2026']) {
      expect(checkReceipt(read({ date: bad }), today).date).toBeNull();
    }
  });

  it('cleans the bank reference and rounds the confidence', () => {
    const c = checkReceipt(read({ reference: ' FT-2026\n<b>123</b> ', bank: '  Al Rajhi\tBank ', confidence: 0.876 }), today);
    expect(c.reference).toBe('FT-2026 b123/b');
    expect(c.bank).toBe('Al Rajhi Bank');
    expect(c.confidence).toBe(0.88);
  });

  it('parses the answer with or without code fences', () => {
    expect(parseReceipt('```json\n{"is_receipt": false}\n```')?.is_receipt).toBe(false);
    expect(parseReceipt('{"amount": "5"}')).toBeUndefined();
    expect(parseReceipt('nope')).toBeUndefined();
  });
});

describe('a receipt sent on WhatsApp', () => {
  it('is kept, read, and becomes a payment waiting for staff on the debt with that amount', async () => {
    sender.media.set('media-1', png(1));
    llm.receipt = { amount: '2100', date: '2026-11-07', bank: 'Al Rajhi Bank', reference: 'FT123456', payer: 'RAHIM UDDIN', confidence: 0.93 };
    const before = llm.calls.length;
    await post(imagePayload(RAHIM_PHONE, 'media-1', 'image', 'paid'));

    const r = await latest(RAHIM_PHONE);
    // The file: kept as the debtor's payment proof, its type from its own bytes.
    expect(r.doc).toMatchObject({ doc_type: 'payment_proof', source: 'whatsapp_inbound', mime_type: 'image/png', client_id: CLIENT });
    expect(r.doc.debt_id).toBeNull();
    // The AI saw the picture.
    const receiptCall = llm.calls.slice(before).find((c) => c.system === RECEIPT_SYSTEM)!;
    expect(receiptCall.files?.[0]?.mimeType).toBe('image/png');
    expect(receiptCall.files?.[0]?.data.equals(png(1))).toBe(true);
    // The payment: waiting for staff, the amount as read, on Rahim's debt.
    expect(r.payments).toHaveLength(1);
    const pay = r.payments[0];
    expect(pay).toMatchObject({ debt_id: RAHIM_DEBT, amount: '2100.00', method: 'bank_transfer', status: 'pending_approval', proof_document_id: r.doc.id, ai_match_confidence: '0.93' });
    expect(pay.extracted_details).toMatchObject({ bank: 'Al Rajhi Bank', reference: 'FT123456', date: '2026-11-07', payer: 'RAHIM UDDIN', amount_read: '2100.00' });
    expect(pay.paid_at.toISOString()).toBe('2026-11-07T09:00:00.000Z'); // noon in Riyadh
    // Staff are told, with the amount; the AI call is logged.
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toMatchObject({ kind: 'payment_to_review', data: { event: 'receipt', amount: '2100.00', ref: 'DBT-2026-0003', payment_id: pay.id } });
    expect(r.runs).toHaveLength(1);
    expect(r.runs[0].output).toMatchObject({ paymentId: pay.id, amount: '2100.00' });
    // The debt is not paid until staff approve: nothing changed yet.
    expect((await admin.query(`SELECT amount_outstanding FROM app.debts WHERE id = $1`, [RAHIM_DEBT])).rows[0].amount_outstanding).toBe('2100.00');
    // The person got the usual thank-you, never a confirmation.
    expect(sender.texts.at(-1)?.text).toBe('Thank you. The team will check your receipt.');
  });

  it('shows on the approvals page, and approving it pays the debt', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/approvals', headers: OWNER });
    const pay = list.json().payments.find((p: { extracted_details: { reference?: string } | null }) => p.extracted_details?.reference === 'FT123456');
    expect(pay).toMatchObject({ amount: '2100.00', extracted_details: { bank: 'Al Rajhi Bank', reference: 'FT123456' } });
    const ok = await app.inject({ method: 'POST', url: `/api/payments/${pay.id}/approve`, headers: OWNER });
    expect(ok.statusCode).toBe(200);
    const debt = (await admin.query(`SELECT amount_outstanding, status FROM app.debts WHERE id = $1`, [RAHIM_DEBT])).rows[0];
    expect(debt).toEqual({ amount_outstanding: '0.00', status: 'paid' });
    // The receipt itself can be opened by the client's staff, and by no one else.
    const own = await app.inject({ method: 'GET', url: `/api/documents/${pay.proof_document_id}/download`, headers: OWNER });
    expect(own.statusCode).toBe(200);
    expect(own.rawPayload.equals(png(1))).toBe(true);
    const theirs = await app.inject({ method: 'GET', url: `/api/documents/${pay.proof_document_id}/download`, headers: OTHER });
    expect(theirs.statusCode).toBe(404);
  });

  it('the same receipt again, or the same bank reference, makes no second payment', async () => {
    sender.media.set('media-2', png(1)); // the same picture
    llm.receipt = { amount: '3450', reference: 'NEW-1' };
    await post(imagePayload(IMRAN_PHONE, 'media-2'));
    let r = await latest(IMRAN_PHONE);
    expect(r.payments).toHaveLength(0);
    expect(r.notes[0]).toMatchObject({ kind: 'payment_to_review', data: { event: 'receipt_again' } });
    expect(r.runs[0].output).toMatchObject({ duplicate: true });

    sender.media.set('media-3', png(3)); // another picture, the same transfer reference
    llm.receipt = { amount: '3450', reference: 'FT123456' };
    await post(imagePayload(IMRAN_PHONE, 'media-3'));
    r = await latest(IMRAN_PHONE);
    expect(r.payments).toHaveLength(0);
    expect(r.notes[0].data.event).toBe('receipt_again');
  });

  it('a picture that is not a receipt, or not in riyals, is kept for staff with no payment', async () => {
    sender.media.set('media-4', png(4));
    llm.receipt = { is_receipt: false, amount: null };
    await post(imagePayload(IMRAN_PHONE, 'media-4'));
    let r = await latest(IMRAN_PHONE);
    expect(r.doc?.doc_type).toBe('payment_proof');
    expect(r.payments).toHaveLength(0);
    expect(r.notes[0]).toMatchObject({ kind: 'payment_to_review', data: { event: 'file_sent' } });
    expect(r.notes[0].data.amount).toBeUndefined();
    expect(r.runs[0].output).toMatchObject({ problem: 'not_a_receipt' });

    sender.media.set('media-5', png(5));
    llm.receipt = { amount: '3450', currency: 'USD' };
    await post(imagePayload(IMRAN_PHONE, 'media-5'));
    r = await latest(IMRAN_PHONE);
    expect(r.payments).toHaveLength(0);
    expect(r.runs[0].output).toMatchObject({ problem: 'not_riyals' });
  });

  it('a PDF receipt works the same way, on the debt the conversation is about', async () => {
    sender.media.set('media-6', PDF);
    llm.receipt = { amount: '500', reference: 'PDF-1' }; // matches no debt exactly
    await post(imagePayload(IMRAN_PHONE, 'media-6', 'document'));
    const r = await latest(IMRAN_PHONE);
    expect(r.doc).toMatchObject({ mime_type: 'application/pdf', file_name: 'transfer.pdf' });
    expect(r.payments[0]).toMatchObject({ amount: '500.00', debt_id: '66666666-6666-4666-8666-000000000001', paid_at: null });
  });

  it('refuses files of other types and files too large, and tells staff', async () => {
    sender.media.set('media-7', Buffer.from('GIF89a not allowed'));
    await post(imagePayload(IMRAN_PHONE, 'media-7'));
    let r = await latest(IMRAN_PHONE);
    expect(r.doc).toBeUndefined();
    expect(r.payments).toHaveLength(0);
    expect(r.notes[0].data.event).toBe('file_sent');
    expect(r.runs).toHaveLength(0); // the AI never saw it

    sender.media.set('media-8', Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]));
    await post(imagePayload(IMRAN_PHONE, 'media-8'));
    r = await latest(IMRAN_PHONE);
    expect(r.doc).toBeUndefined();
    expect(r.notes[0].data.event).toBe('file_sent');

    // Meta no longer has the file: the message is still saved and staff are told.
    await post(imagePayload(IMRAN_PHONE, 'media-gone'));
    r = await latest(IMRAN_PHONE);
    expect(r.message).toBeDefined();
    expect(r.notes[0].data.event).toBe('file_sent');
  });

  it('shows the file on the debtor page timeline', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/debtors/33333333-3333-4333-8333-000000000003', headers: OWNER });
    const msg = res.json().timeline.find((e: { kind: string; data: { direction: string; media_document_id?: string } }) => e.kind === 'message' && e.data.media_document_id);
    expect(msg?.data.media_document_id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('the AI and Meta clients', () => {
  it('Gemini receives the picture with the question', async () => {
    let body: { contents: { parts: Record<string, unknown>[] }[] } | undefined;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"is_receipt":false}' }] } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    await new GeminiClient('k', 'gemini-test', false, fetchImpl).generateJson({ system: 's', user: 'Read this receipt.', files: [{ mimeType: 'image/png', data: PNG }] });
    expect(body!.contents[0]!.parts[0]).toEqual({ inline_data: { mime_type: 'image/png', data: PNG.toString('base64') } });
    expect(body!.contents[0]!.parts[1]).toEqual({ text: 'Read this receipt.' });
  });

  it('downloads a file from Meta only, with the token, and stops at the size limit', async () => {
    const calls: { url: string; auth: string }[] = [];
    const fake = (info: Record<string, unknown>, file: Buffer) =>
      (async (url: string | URL, init: RequestInit) => {
        calls.push({ url: String(url), auth: String((init.headers as Record<string, string>).Authorization) });
        return String(url).includes('/v25.0/') ? new Response(JSON.stringify(info), { status: 200 }) : new Response(new Uint8Array(file), { status: 200 });
      }) as unknown as typeof fetch;

    let client = new MetaCloudSender('talos-token', 'v25.0', fake({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1', mime_type: 'image/png', file_size: PNG.length }, PNG));
    const ok = await client.downloadMedia('m1', { accessToken: 'company-token', maxBytes: 1000 });
    expect(ok).toMatchObject({ ok: true, mimeType: 'image/png' });
    expect(ok.ok && ok.bytes.equals(PNG)).toBe(true);
    expect(calls.map((c) => c.auth)).toEqual(['Bearer company-token', 'Bearer company-token']);

    client = new MetaCloudSender('t', 'v25.0', fake({ url: 'https://evil.example.com/x', file_size: 10 }, PNG));
    expect(await client.downloadMedia('m2', { maxBytes: 1000 })).toMatchObject({ ok: false, errorCode: 'download_failed' });
    client = new MetaCloudSender('t', 'v25.0', fake({ url: 'https://lookaside.fbsbx.com/a', file_size: 5000 }, PNG));
    expect(await client.downloadMedia('m3', { maxBytes: 1000 })).toMatchObject({ ok: false, errorCode: 'too_large' });
    // Meta's size can be missing or wrong: the download itself stops at the limit.
    client = new MetaCloudSender('t', 'v25.0', fake({ url: 'https://lookaside.fbsbx.com/a' }, Buffer.alloc(5000)));
    expect(await client.downloadMedia('m4', { maxBytes: 1000 })).toMatchObject({ ok: false, errorCode: 'too_large' });
  });
});
