/**
 * A picture or file a person sent on WhatsApp (step 1.13): keep it as a
 * document, read it with the AI, and turn a clear receipt into a payment
 * waiting for staff approval.
 *
 * Order (CLAUDE.md): Meta and the AI are called outside any transaction; the
 * file goes to storage first and its row second, and the file is removed if
 * the row fails.
 */
import type { LlmClient, LlmResponse } from '../ai/llm.js';
import type { Config } from '../config.js';
import { withTenant, type Db, type TenantContext } from '../db.js';
import { DOCUMENT_MIME_TYPES, cleanFileName, detectFileType, insertDocumentRow, storeFile } from '../storage/documents.js';
import type { FileStorage } from '../storage/storage.js';
import type { WhatsAppSender } from '../whatsapp/client.js';
import { canonicalAmount } from './decision.js';
import { RECEIPT_SYSTEM, RECEIPT_USER, checkReceipt, parseReceipt, type CheckedReceipt } from './receipt.js';
import type pg from 'pg';

export interface ReceiptDeps {
  pool: pg.Pool;
  config: Config;
  sender: WhatsAppSender | undefined;
  llm: LlmClient | undefined;
  storage?: FileStorage;
}

export interface ReceiptFile {
  documentId: string;
  bytes: Buffer;
  mimeType: string;
  sha256: string;
}

export type FileProblem = 'no_storage' | 'no_download' | 'too_large' | 'download_failed' | 'file_type_not_accepted' | 'store_failed';

const EXT: Record<string, string> = {
  'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic',
};

/**
 * Keep the file the person sent. If the message already has its file (the
 * same event processed again), that file is read back instead of downloading
 * it twice.
 */
export async function storeReceiptFile(
  deps: ReceiptDeps,
  ctx: TenantContext,
  args: {
    messageId: string;
    debtorId: string;
    media: { id: string; fileName?: string };
    accessToken?: string;
    receivedAt: Date;
  },
): Promise<{ ok: true; file: ReceiptFile } | { ok: false; problem: FileProblem }> {
  const { storage } = deps;
  if (!storage) return { ok: false, problem: 'no_storage' };

  const existing = await withTenant(deps.pool, ctx, async (db) =>
    (
      await db.query<{ id: string; storage_key: string; mime_type: string; sha256: string }>(
        `SELECT d.id, d.storage_key, d.mime_type, d.sha256
           FROM app.messages m JOIN app.documents d ON d.id = m.media_document_id WHERE m.id = $1`,
        [args.messageId],
      )
    ).rows[0],
  );
  if (existing) {
    try {
      const bytes = await storage.get(existing.storage_key);
      return { ok: true, file: { documentId: existing.id, bytes, mimeType: existing.mime_type, sha256: existing.sha256 } };
    } catch {
      return { ok: false, problem: 'store_failed' };
    }
  }

  if (!deps.sender?.downloadMedia) return { ok: false, problem: 'no_download' };
  const got = await deps.sender.downloadMedia(args.media.id, {
    accessToken: args.accessToken,
    maxBytes: deps.config.WHATSAPP_MEDIA_MAX_MB * 1024 * 1024,
  });
  if (!got.ok) return { ok: false, problem: got.errorCode === 'too_large' ? 'too_large' : 'download_failed' };

  // The type comes from the file's own first bytes, never from what Meta or the name says.
  const mimeType = detectFileType(got.bytes);
  if (!mimeType || !(DOCUMENT_MIME_TYPES as readonly string[]).includes(mimeType)) {
    return { ok: false, problem: 'file_type_not_accepted' };
  }
  const day = args.receivedAt.toISOString().slice(0, 10);
  const doc = {
    clientId: ctx.clientId,
    docType: 'payment_proof' as const,
    fileName: cleanFileName(args.media.fileName, `whatsapp-receipt-${day}.${EXT[mimeType]}`),
    mimeType,
    bytes: got.bytes,
    debtorId: args.debtorId,
    source: 'whatsapp_inbound' as const,
  };
  let stored;
  try {
    stored = await storeFile(storage, doc);
  } catch {
    return { ok: false, problem: 'store_failed' };
  }
  try {
    await withTenant(deps.pool, ctx, async (db) => {
      await insertDocumentRow(db, doc, stored);
      await db.query(`UPDATE app.messages SET media_document_id = $2 WHERE id = $1`, [args.messageId, stored.id]);
    });
  } catch {
    await storage.remove(stored.storageKey).catch(() => undefined);
    return { ok: false, problem: 'store_failed' };
  }
  return { ok: true, file: { documentId: stored.id, bytes: got.bytes, mimeType, sha256: stored.sha256 } };
}

/** Ask the AI what the receipt shows, and check its answer. Outside any transaction. */
export async function readReceipt(
  llm: LlmClient | undefined,
  file: ReceiptFile,
  today: string,
): Promise<{ checked?: CheckedReceipt; llm?: LlmResponse; problem?: string }> {
  if (!llm) return { problem: 'ai_not_configured' };
  try {
    const res = await llm.generateJson({ system: RECEIPT_SYSTEM, user: RECEIPT_USER, files: [{ mimeType: file.mimeType, data: file.bytes }] });
    const read = parseReceipt(res.text);
    if (!read) return { llm: res, problem: 'ai_invalid_json' };
    return { llm: res, checked: checkReceipt(read, today) };
  } catch (err) {
    return { problem: `ai_error:${String(err).slice(0, 200)}` };
  }
}

export interface ReceiptOutcome {
  /** A payment waiting for staff approval was made from the receipt. */
  paymentId?: string;
  amount?: string;
  debtId?: string;
  /** The same receipt (same file, or same bank reference) is already on a payment. */
  duplicate?: boolean;
  problem?: string;
}

/**
 * Inside the reply's transaction: log the AI call, and make the payment for
 * staff when the receipt is clear, in riyals and not sent before. The debt is
 * the one whose amount still owed equals the receipt, otherwise the debt the
 * conversation is about.
 */
export async function recordReceipt(
  db: Db,
  args: {
    debtorId: string;
    messageId: string;
    file: ReceiptFile;
    read: { checked?: CheckedReceipt; llm?: LlmResponse; problem?: string };
    debts: { id: string; amount_outstanding: string }[];
    defaultDebtId: string | undefined;
  },
): Promise<ReceiptOutcome> {
  const { checked } = args.read;
  let outcome: ReceiptOutcome = {};
  if (!checked) {
    outcome = { problem: args.read.problem ?? 'unreadable' };
  } else if (!checked.usable) {
    outcome = { problem: checked.problem ?? 'unreadable' };
  } else {
    const amount = checked.amount!;
    const match = args.debts.find((d) => canonicalAmount(d.amount_outstanding) === canonicalAmount(amount));
    const debtId = match?.id ?? args.defaultDebtId;
    const seen = await db.query(
      `SELECT 1 FROM app.payments p
         LEFT JOIN app.documents d ON d.id = p.proof_document_id
        WHERE p.status <> 'rejected'
          AND (d.sha256 = $1 OR ($2::text IS NOT NULL AND p.extracted_details->>'reference' = $2))
        LIMIT 1`,
      [args.file.sha256, checked.reference],
    );
    if (seen.rows.length) {
      outcome = { duplicate: true, problem: 'already_sent' };
    } else if (!debtId) {
      outcome = { problem: 'no_open_debt' };
    } else {
      const details = {
        bank: checked.bank,
        reference: checked.reference,
        date: checked.date,
        payer: checked.payer,
        currency: checked.currency,
        amount_read: amount,
      };
      const pay = await db.query<{ id: string }>(
        `INSERT INTO app.payments (client_id, debt_id, amount, method, paid_at, proof_document_id, source_message_id,
                                   extracted_details, ai_match_confidence, status)
         SELECT app.current_client_id(), $1, $2::numeric, 'bank_transfer',
                CASE WHEN $3::date IS NULL THEN NULL ELSE ($3::date + time '12:00') AT TIME ZONE c.timezone END,
                $4, $5, $6, $7, 'pending_approval'
           FROM app.clients c WHERE c.id = app.current_client_id()
         RETURNING id`,
        [debtId, amount, checked.date, args.file.documentId, args.messageId, JSON.stringify(details), checked.confidence],
      );
      outcome = { paymentId: pay.rows[0]!.id, amount, debtId };
    }
  }

  await db.query(
    `INSERT INTO ai.agent_runs (client_id, debtor_id, message_id, purpose, model, input_tokens, output_tokens,
                                cost_usd, output, needs_human)
     VALUES (app.current_client_id(), $1, $2, 'receipt_read', $3, $4, $5, $6, $7, true)`,
    [
      args.debtorId,
      args.messageId,
      args.read.llm?.model ?? 'none',
      args.read.llm?.inputTokens ?? null,
      args.read.llm?.outputTokens ?? null,
      args.read.llm?.costUsd ?? null,
      JSON.stringify({ receipt: checked ?? null, ...outcome }),
    ],
  );
  return outcome;
}
