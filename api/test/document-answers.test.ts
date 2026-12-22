/**
 * Answers from the client's own documents (step 1.14): which papers are read,
 * cutting and storing pieces, the search (own papers and company-wide ones
 * only), the prompt, the amount rule, failures, and other companies.
 * The embedding is a fake that scores texts by the words they share.
 */
import { createHash, createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chunkText, extractPdfText, indexDocuments, toVector, type IndexDeps } from '../src/ai/documents.js';
import { EMBED_DIMENSIONS, GeminiClient, OpenAiClient, type EmbedResponse, type LlmClient, type LlmRequest, type LlmResponse } from '../src/ai/llm.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool, withTenant } from '../src/db.js';
import { LocalDiskStorage } from '../src/storage/storage.js';
import type { SendResult, TextMessage, WhatsAppSender } from '../src/whatsapp/client.js';

const API_URL = process.env.TEST_DATABASE_URL ?? 'postgres://talos_api:talos_api_dev@localhost:5432/talos_test';
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/talos_test';
const WORKER_URL = process.env.TEST_WORKER_DATABASE_URL ?? 'postgres://talos_jobs:talos_jobs_dev@localhost:5432/talos_test';

const SECRET = 'test-app-secret';
const CLIENT = '11111111-1111-4111-8111-111111111111';
const OTHER_CLIENT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const STAFF = { 'x-client-id': CLIENT, 'x-user-id': '22222222-2222-4222-8222-000000000002' };
const RAHIM = '33333333-3333-4333-8333-000000000003';
const IMRAN = '33333333-3333-4333-8333-000000000001';
const RAHIM_PHONE = '966500000003';
let clock = new Date('2026-11-08T07:00:00Z');

/**
 * A vector with one mark per word, plus a part every text shares (as with real
 * embeddings, where any two texts score about 0.4): texts that share words
 * score higher, unrelated ones stay under the 0.5 the search asks for.
 */
function wordVector(text: string): number[] {
  const v = new Array<number>(EMBED_DIMENSIONS).fill(0);
  for (const w of text.toLowerCase().match(/[a-z؀-ۿ]{4,}/g) ?? []) {
    v[1 + (createHash('sha256').update(w).digest().readUInt16BE(0) % (EMBED_DIMENSIONS - 1))]! += 1;
  }
  const len = Math.hypot(...v) || 1;
  const words = Math.sqrt(0.6);
  return v.map((x, i) => (i === 0 ? Math.sqrt(0.4) : (x / len) * words));
}

class FakeLlm implements LlmClient {
  calls: LlmRequest[] = [];
  embeds: { texts: string[]; kind: string }[] = [];
  failEmbed = false;
  reply = 'Thank you. Please see the payment instructions from the company.';
  async generateJson(req: LlmRequest): Promise<LlmResponse> {
    this.calls.push(req);
    const answer = {
      intent: 'question',
      reply: this.reply,
      debt_ref: null,
      promise_date: null,
      promise_amount: null,
      dispute_reason: null,
      needs_human: false,
      confidence: 0.9,
    };
    return { text: JSON.stringify(answer), model: 'fake-model', inputTokens: 10, outputTokens: 5, costUsd: '0' };
  }
  async embed(texts: string[], kind: 'document' | 'query'): Promise<EmbedResponse> {
    this.embeds.push({ texts, kind });
    if (this.failEmbed) throw new Error('embedding service down');
    return { vectors: texts.map(wordVector), model: 'fake-embed', inputTokens: null };
  }
}

class FakeSender implements WhatsAppSender {
  texts: TextMessage[] = [];
  async sendTemplate(): Promise<SendResult> {
    return { ok: true, providerMessageId: 'wamid.T' };
  }
  async sendText(msg: TextMessage): Promise<SendResult> {
    this.texts.push(msg);
    return { ok: true, providerMessageId: `wamid.doc.${this.texts.length}.${Date.now()}` };
  }
}

async function pdfWithText(lines: string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  page.drawText(lines.join('\n'), { x: 40, y: 780, size: 11, font, lineHeight: 15 });
  return Buffer.from(await doc.save());
}
async function blankPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  return Buffer.from(await doc.save());
}

let admin: pg.Pool;
let pool: pg.Pool;
let worker: pg.Pool;
let dir: string;
let storage: LocalDiskStorage;
let app: FastifyInstance;
const llm = new FakeLlm();
const sender = new FakeSender();
const docs: Record<string, string> = {};
let seq = 0;

async function upload(name: string, docType: string, bytes: Buffer, debtorId?: string) {
  const boundary = `----talos${Date.now()}${Math.random()}`;
  const fields: Record<string, string> = { doc_type: docType, ...(debtorId ? { debtor_id: debtorId } : {}) };
  const parts: Buffer[] = Object.entries(fields).map(([k, v]) =>
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`),
  );
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/pdf\r\n\r\n`,
    ),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  const res = await app.inject({
    method: 'POST',
    url: '/api/documents',
    headers: { ...STAFF, 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat(parts),
  });
  expect(res.statusCode, res.body).toBe(201);
  docs[name] = res.json().document?.id ?? res.json().id;
}

async function inbound(text: string) {
  seq += 1;
  const id = `wamid.docq.${seq}.${Date.now()}`;
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            value: {
              messages: [
                { id, from: RAHIM_PHONE, timestamp: String(Math.floor(clock.getTime() / 1000)), type: 'text', text: { body: text } },
              ],
            },
          },
        ],
      },
    ],
  });
  const sig = `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
  await app.inject({
    method: 'POST',
    url: '/webhooks/whatsapp',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig },
    payload: body,
  });
  return (await admin.query(`SELECT id FROM app.messages WHERE provider_message_id = $1`, [id])).rows[0].id as string;
}

const indexDeps = (over: Partial<IndexDeps> = {}): IndexDeps => ({ pool, workerPool: worker, llm, storage, now: () => clock, ...over });

beforeAll(async () => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  pool = createPool(API_URL);
  worker = createPool(WORKER_URL);
  dir = await mkdtemp(path.join(tmpdir(), 'talos-docs-'));
  storage = new LocalDiskStorage(dir);
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: API_URL,
    AUTH_MODE: 'dev',
    WHATSAPP_DEV_REDIRECT_TO: '+966511111111',
    WHATSAPP_PHONE_NUMBER_ID: '1234567890',
    WHATSAPP_APP_SECRET: SECRET,
    STORAGE_LOCAL_DIR: dir,
  });
  app = buildApp(config, pool, { whatsapp: sender, llm, now: () => clock, workerPool: worker, processWebhooksInline: true, storage });
  await app.ready();
  await admin.query(
    `INSERT INTO app.clients (id, legal_name, cr_number, owner_name, owner_phone, owner_email, status)
     VALUES ($1, 'Other Docs Client', '0000000044', 'Other', '+966500000244', 'dc@test.example', 'active') ON CONFLICT DO NOTHING`,
    [OTHER_CLIENT],
  );
});

afterAll(async () => {
  await app?.close();
  await pool?.end();
  await worker?.end();
  await admin?.end();
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('reading and cutting text', () => {
  it('cuts long text into overlapping pieces, on sentence ends where it can', () => {
    const sentence = 'The courier returns the delivery box on the last working day. ';
    const pieces = chunkText(sentence.repeat(60), 400, 80);
    expect(pieces.length).toBeGreaterThan(5);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(400);
    expect(pieces[0]!.endsWith('.')).toBe(true);
    // Overlap: each piece starts inside the end of the one before.
    for (let i = 1; i < pieces.length; i++) expect(pieces[i - 1]!.slice(-200)).toContain(pieces[i]!.slice(0, 30));
    expect(chunkText('   \n\n  ')).toEqual([]);
    expect(chunkText('قصير.')).toEqual(['قصير.']);
  });

  it('reads the text of a PDF, and none from a blank scan', async () => {
    expect(await extractPdfText(await pdfWithText(['Payment terms', 'Pay by bank transfer']))).toContain('Pay by bank transfer');
    expect((await extractPdfText(await blankPdf())).trim()).toBe('');
  });

  it('refuses a vector of the wrong size', () => {
    expect(() => toVector([1, 2, 3])).toThrow();
    expect(() => toVector(new Array(EMBED_DIMENSIONS).fill(Number.NaN))).toThrow();
    expect(toVector(new Array(EMBED_DIMENSIONS).fill(0)).startsWith('[0,0,')).toBe(true);
  });

  it('Gemini embeds in one batch, at 1536 numbers, for documents or questions', async () => {
    let body: { requests: { taskType: string; outputDimensionality: number; model: string }[] } | undefined;
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ embeddings: body!.requests.map(() => ({ values: new Array(EMBED_DIMENSIONS).fill(0.01) })) }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const g = new GeminiClient('k', 'm', false, fetchImpl);
    const res = await g.embed(['a', 'b'], 'document');
    expect(res.vectors).toHaveLength(2);
    expect(body!.requests[0]).toMatchObject({
      taskType: 'RETRIEVAL_DOCUMENT',
      outputDimensionality: 1536,
      model: 'models/gemini-embedding-001',
    });
    await g.embed(['q'], 'query');
    expect(body!.requests[0]!.taskType).toBe('RETRIEVAL_QUERY');
    const bad = new GeminiClient(
      'k',
      'm',
      false,
      (async () => new Response(JSON.stringify({ embeddings: [{ values: [1] }] }), { status: 200 })) as unknown as typeof fetch,
    );
    await expect(bad.embed(['x'], 'query')).rejects.toThrow(/wrong shape/);
  });

  it('OpenAI embeds at 1536 numbers, in the order asked', async () => {
    let body: Record<string, unknown> | undefined;
    const vec = (x: number) => new Array(EMBED_DIMENSIONS).fill(x);
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ data: [{ index: 1, embedding: vec(0.2) }, { index: 0, embedding: vec(0.1) }], usage: { prompt_tokens: 7 } }), { status: 200 });
    }) as unknown as typeof fetch;
    const res = await new OpenAiClient('k', 'm', fetchImpl).embed(['a', 'b'], 'document');
    expect(body).toMatchObject({ model: 'text-embedding-3-large', input: ['a', 'b'], dimensions: 1536 });
    expect(res.vectors.map((v) => v[0])).toEqual([0.1, 0.2]);
    expect(res).toMatchObject({ inputTokens: 7, minScore: 0.3, model: 'text-embedding-3-large' });
  });
});

describe('the company papers the assistant answers from', () => {
  it('reads contracts and company-wide papers, never ID papers, and skips scans', async () => {
    await upload(
      'rahim-contract.pdf',
      'contract',
      await pdfWithText([
        'Courier agreement with Rahim Uddin.',
        'Installments are paid monthly on the fifth day of each month.',
        'The courier keeps the delivery box until the agreement ends.',
      ]),
      RAHIM,
    );
    await upload(
      'payment-instructions.pdf',
      'other',
      await pdfWithText([
        'How to pay the company.',
        'Pay by bank transfer to the company account at Al Rajhi Bank.',
        'Write your reference number in the transfer note.',
        'A late handling fee of 999 riyals applies.',
      ]),
    );
    await upload(
      'imran-contract.pdf',
      'contract',
      await pdfWithText(['Agreement with Imran Khan.', 'Imran private terms: transfer through the Riyadh office only.']),
      IMRAN,
    );
    await upload('rahim-iqama.pdf', 'iqama', await pdfWithText(['Residence permit of Rahim Uddin, number 2345678901.']), RAHIM);
    await upload('scan.pdf', 'contract', await blankPdf(), RAHIM);

    const round1 = await indexDocuments(indexDeps(), 10);
    expect(round1).toEqual({ indexed: 3, noText: 1, failed: 0 });
    const index = (await admin.query(`SELECT document_id, status, chunks FROM ai.document_index`)).rows;
    const status = (name: string) => index.find((r) => r.document_id === docs[name])?.status;
    expect(status('rahim-contract.pdf')).toBe('indexed');
    expect(status('payment-instructions.pdf')).toBe('indexed');
    expect(status('scan.pdf')).toBe('no_text');
    expect(status('rahim-iqama.pdf')).toBeUndefined(); // ID papers are never read
    // Pieces keep who they belong to: Rahim's, Imran's, or everyone's (null).
    const owners = (await admin.query(`SELECT DISTINCT document_id, debtor_id FROM ai.document_chunks`)).rows;
    expect(owners).toContainEqual({ document_id: docs['payment-instructions.pdf'], debtor_id: null });
    expect(owners).toContainEqual({ document_id: docs['rahim-contract.pdf'], debtor_id: RAHIM });
    expect((await admin.query(`SELECT count(*)::int AS n FROM ai.agent_runs WHERE purpose = 'embed_document'`)).rows[0].n).toBe(3);
    // Read once: nothing left for the next round.
    expect(await indexDocuments(indexDeps(), 10)).toEqual({ indexed: 0, noText: 0, failed: 0 });
  });

  it("a debtor question gets the closest pieces of their own and company-wide papers, never another debtor's", async () => {
    const before = llm.calls.length;
    const msgId = await inbound('How do I pay by bank transfer, and on which day each month are installments paid?');
    const prompt = llm.calls.slice(before).at(-1)!.user;
    expect(prompt).toContain('COMPANY DOCUMENTS');
    expect(prompt).toContain('Pay by bank transfer to the company account at Al Rajhi Bank.');
    expect(prompt).toContain('monthly on the fifth day');
    expect(prompt).not.toContain('Imran private terms');
    expect(llm.calls.slice(before).at(-1)!.system).toContain('never take an amount from them');
    const run = (await admin.query(`SELECT output FROM ai.agent_runs WHERE message_id = $1 AND purpose = 'embed_query'`, [msgId])).rows[0];
    expect(run.output.found).toBeGreaterThan(0);
  });

  it('an amount the AI takes from a paper is still refused (rule 1)', async () => {
    llm.reply = 'A late handling fee of 999 riyals applies.';
    const sent = sender.texts.length;
    const msgId = await inbound('Is there any extra fee if I pay late by bank transfer?');
    expect(sender.texts.length).toBe(sent + 1);
    expect(sender.texts.at(-1)!.text).not.toContain('999');
    const run = (await admin.query(`SELECT output, needs_human FROM ai.agent_runs WHERE message_id = $1 AND purpose = 'reply'`, [msgId]))
      .rows[0];
    expect(run.output.problem).toMatch(/^reply_rejected:/);
    expect(run.needs_human).toBe(true);
    llm.reply = 'Thank you. Please see the payment instructions from the company.';
  });

  it('a very short message is not searched, and a search that fails still gets a reply', async () => {
    const embeds = llm.embeds.length;
    await inbound('ok');
    expect(llm.embeds.length).toBe(embeds);
    llm.failEmbed = true;
    const sent = sender.texts.length;
    await inbound('Where do I send the bank transfer?');
    llm.failEmbed = false;
    expect(sender.texts.length).toBe(sent + 1);
  });

  it('another company never sees these pieces', async () => {
    const seen = await withTenant(pool, { clientId: OTHER_CLIENT, actorType: 'system' }, async (db) =>
      Number((await db.query(`SELECT count(*) FROM ai.document_chunks`)).rows[0].count),
    );
    expect(seen).toBe(0);
    const own = await withTenant(pool, { clientId: CLIENT, actorType: 'system' }, async (db) =>
      Number((await db.query(`SELECT count(*) FROM ai.document_chunks`)).rows[0].count),
    );
    expect(own).toBeGreaterThan(0);
  });

  it('a paper that cannot be read now is tried again later, three times at most', async () => {
    await upload('late.pdf', 'contract', await pdfWithText(['Agreement signed late.', 'Payments are due weekly on Thursday.']), RAHIM);
    llm.failEmbed = true;
    expect(await indexDocuments(indexDeps(), 10)).toMatchObject({ failed: 1 });
    const row = async () =>
      (await admin.query(`SELECT status, tries, error FROM ai.document_index WHERE document_id = $1`, [docs['late.pdf']])).rows[0];
    expect(await row()).toMatchObject({ status: 'working', tries: 1, error: 'embedding service down' });
    expect(await indexDocuments(indexDeps(), 10)).toMatchObject({ failed: 0 }); // not before 30 minutes
    for (let i = 0; i < 2; i++) {
      clock = new Date(clock.getTime() + 31 * 60_000);
      await indexDocuments(indexDeps(), 10);
    }
    expect(await row()).toMatchObject({ status: 'failed', tries: 3 });
    llm.failEmbed = false;
    clock = new Date(clock.getTime() + 31 * 60_000);
    expect(await indexDocuments(indexDeps(), 10)).toMatchObject({ indexed: 0 });
  });

  it('without an embedding model or storage, nothing is read', async () => {
    const plain: LlmClient = { generateJson: llm.generateJson.bind(llm) };
    expect(await indexDocuments(indexDeps({ llm: plain }))).toEqual({ indexed: 0, noText: 0, failed: 0 });
    expect(await indexDocuments(indexDeps({ storage: undefined }))).toEqual({ indexed: 0, noText: 0, failed: 0 });
  });
});
