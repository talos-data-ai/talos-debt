/**
 * Answers from the client's own documents (step 1.14).
 *
 * The scheduler reads the text of the company's papers that may answer a
 * debtor's question (contracts, employment contracts, invoices, and
 * company-wide papers such as payment instructions), cuts it into short
 * pieces, and stores each piece with its embedding in ai.document_chunks.
 * When a debtor writes, searchDocuments finds the closest pieces from that
 * debtor's own papers and the company-wide ones, for the AI's prompt.
 *
 * Only PDFs with text are read (a scan or a photo has none: no_text). ID
 * papers, receipts and legal packs are never read for this. The AI still never
 * takes an amount from a paper: checkReply only accepts amounts from the
 * records (agent rule 1).
 */
import type pg from 'pg';
import { extractText, getDocumentProxy } from 'unpdf';
import { withTenant, type Db } from '../db.js';
import type { FileStorage } from '../storage/storage.js';
import { EMBED_DIMENSIONS, type LlmClient } from './llm.js';

/** The papers the assistant may answer from. */
export const ANSWER_DOC_TYPES = ['contract', 'employment_contract', 'invoice', 'other'] as const;

const MAX_TRIES = 3;
const STALE_MINUTES = 30;
const MAX_CHUNKS = 200;
const BATCH = 50;

/** All the text of a PDF, pages joined. Empty for a scan with no text layer. */
export async function extractPdfText(bytes: Buffer): Promise<string> {
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const { text } = await extractText(pdf, { mergePages: true });
  return String(text ?? '');
}

/**
 * Cut text into pieces of about `size` characters, on paragraph or sentence
 * ends where possible, each overlapping the one before so no answer is cut
 * in half. Whitespace is tidied; empty pieces are dropped.
 */
export function chunkText(text: string, size = 1200, overlap = 200): string[] {
  const clean = text
    .replace(/\r/g, '')
    .replace(/[ \t ]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!clean) return [];
  const pieces: string[] = [];
  let start = 0;
  while (start < clean.length && pieces.length < MAX_CHUNKS) {
    let end = Math.min(start + size, clean.length);
    if (end < clean.length) {
      // Prefer a paragraph end, then a sentence end (Arabic or Latin), then a space.
      const window = clean.slice(start + Math.floor(size / 2), end);
      const breaks = [/\n\n(?![\s\S]*\n\n)/, /[.!?؟。](?=\s)(?![\s\S]*[.!?؟。]\s)/, / (?![\s\S]* )/];
      for (const re of breaks) {
        const m = re.exec(window);
        if (m) {
          end = start + Math.floor(size / 2) + m.index + m[0].length;
          break;
        }
      }
    }
    const piece = clean.slice(start, end).trim();
    if (piece) pieces.push(piece);
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return pieces;
}

/** A vector as pgvector's text form. Refuses anything that is not EMBED_DIMENSIONS finite numbers. */
export function toVector(values: number[]): string {
  if (values.length !== EMBED_DIMENSIONS || values.some((x) => !Number.isFinite(x))) throw new Error('Bad embedding');
  return `[${values.join(',')}]`;
}

export interface IndexDeps {
  pool: pg.Pool;
  workerPool: pg.Pool;
  llm: LlmClient | undefined;
  storage: FileStorage | undefined;
  now: () => Date;
  log?: { info: (o: object, msg: string) => void; error: (o: object, msg: string) => void };
}

export interface IndexRound {
  indexed: number;
  noText: number;
  failed: number;
}

/**
 * One scheduler round: read a few documents not read yet (or left half way).
 * The worker connection only claims them; each is read for its company as
 * `system`, so RLS applies.
 */
export async function indexDocuments(deps: IndexDeps, limit = 3): Promise<IndexRound> {
  const round: IndexRound = { indexed: 0, noText: 0, failed: 0 };
  if (!deps.llm?.embed || !deps.storage) return round;
  const now = deps.now();
  // A try that stopped half way: taken back, or given up after MAX_TRIES.
  await deps.workerPool.query(
    `UPDATE ai.document_index SET status = 'failed', finished_at = $1, error = coalesce(error, 'stopped half way')
      WHERE status = 'working' AND started_at < $1::timestamptz - make_interval(mins => $2) AND tries >= $3`,
    [now, STALE_MINUTES, MAX_TRIES],
  );
  const { rows } = await deps.workerPool.query<{ document_id: string; client_id: string }>(
    `WITH retaken AS (
       UPDATE ai.document_index SET started_at = $1, tries = tries + 1
        WHERE document_id IN (
          SELECT document_id FROM ai.document_index
           WHERE status = 'working' AND started_at < $1::timestamptz - make_interval(mins => $2) AND tries < $3
           LIMIT $4 FOR UPDATE SKIP LOCKED)
        RETURNING document_id, client_id
     ), fresh AS (
       INSERT INTO ai.document_index (document_id, client_id, status, started_at)
       SELECT d.id, d.client_id, 'working', $1 FROM app.documents d
        WHERE d.doc_type = ANY($5::text[]) AND d.mime_type = 'application/pdf'
          AND NOT EXISTS (SELECT 1 FROM ai.document_index i WHERE i.document_id = d.id)
        ORDER BY d.created_at
        LIMIT $4
       ON CONFLICT (document_id) DO NOTHING
       RETURNING document_id, client_id
     )
     SELECT * FROM retaken UNION ALL SELECT * FROM fresh`,
    [now, STALE_MINUTES, MAX_TRIES, limit, ANSWER_DOC_TYPES],
  );

  for (const doc of rows) {
    const ctx = { clientId: doc.client_id, actorType: 'system' as const };
    try {
      const info = await withTenant(
        deps.pool,
        ctx,
        async (db) =>
          (
            await db.query<{ storage_key: string; debtor_id: string | null }>(
              `SELECT storage_key, debtor_id FROM app.documents WHERE id = $1`,
              [doc.document_id],
            )
          ).rows[0],
      );
      if (!info) continue; // deleted meanwhile: its index row went with it
      // Outside any transaction: the file, its text and the embeddings.
      const text = await extractPdfText(await deps.storage.get(info.storage_key)).catch(() => '');
      const pieces = text.replace(/\s+/g, ' ').trim().length >= 40 ? chunkText(text) : [];
      if (pieces.length === 0) {
        await withTenant(deps.pool, ctx, (db) =>
          db.query(`UPDATE ai.document_index SET status = 'no_text', chunks = 0, finished_at = $2, error = NULL WHERE document_id = $1`, [
            doc.document_id,
            now,
          ]),
        );
        round.noText += 1;
        continue;
      }
      const vectors: number[][] = [];
      let model = '';
      for (let i = 0; i < pieces.length; i += BATCH) {
        const res = await deps.llm.embed(pieces.slice(i, i + BATCH), 'document');
        vectors.push(...res.vectors);
        model = res.model;
      }
      await withTenant(deps.pool, ctx, async (db) => {
        // Safe to repeat: a try left half way leaves no pieces behind.
        await db.query(`DELETE FROM ai.document_chunks WHERE document_id = $1`, [doc.document_id]);
        await db.query(
          `INSERT INTO ai.document_chunks (client_id, document_id, debtor_id, chunk_index, content, embedding, model)
           SELECT app.current_client_id(), $1, $2, n - 1, c, v::vector, $5
             FROM unnest($3::text[], $4::text[]) WITH ORDINALITY AS t(c, v, n)`,
          [doc.document_id, info.debtor_id, pieces, vectors.map(toVector), model],
        );
        await db.query(
          `UPDATE ai.document_index SET status = 'indexed', chunks = $2, model = $3, finished_at = $4, error = NULL WHERE document_id = $1`,
          [doc.document_id, pieces.length, model, now],
        );
        await db.query(
          `INSERT INTO ai.agent_runs (client_id, debtor_id, purpose, model, output) VALUES (app.current_client_id(), $1, 'embed_document', $2, $3)`,
          [info.debtor_id, model, JSON.stringify({ document_id: doc.document_id, chunks: pieces.length })],
        );
      });
      round.indexed += 1;
    } catch (err) {
      round.failed += 1;
      deps.log?.error({ document: doc.document_id, err: String(err).slice(0, 200) }, 'document reading failed');
      // Tried again after STALE_MINUTES, up to MAX_TRIES (the row stays 'working' until then).
      await withTenant(deps.pool, ctx, (db) =>
        db.query(
          `UPDATE ai.document_index
              SET error = $2,
                  status = CASE WHEN tries >= $3 THEN 'failed' ELSE status END,
                  finished_at = CASE WHEN tries >= $3 THEN $4::timestamptz ELSE finished_at END
            WHERE document_id = $1`,
          [doc.document_id, String((err as Error)?.message ?? err).slice(0, 300), MAX_TRIES, now],
        ),
      ).catch(() => undefined);
    }
  }
  return round;
}

/** Does this debtor (or the company) have any document the assistant can answer from? Inside withTenant. */
export async function hasDocuments(db: Db, debtorId: string): Promise<boolean> {
  const { rows } = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM ai.document_chunks WHERE client_id = app.current_client_id() AND (debtor_id = $1 OR debtor_id IS NULL)) AS ok`,
    [debtorId],
  );
  return rows[0]?.ok ?? false;
}

export interface FoundPiece {
  file: string;
  text: string;
  score: number;
}

/**
 * The pieces closest to what the person wrote, from their own papers and the
 * company-wide ones only (never another debtor's), most similar first.
 * Only pieces read with the same model are compared: two models' numbers mean
 * different things. Inside withTenant, so RLS keeps it to this company.
 */
export async function searchDocuments(
  db: Db,
  debtorId: string,
  vector: number[],
  model: string,
  minScore = 0.5,
  k = 4,
): Promise<FoundPiece[]> {
  const { rows } = await db.query<{ file: string; text: string; score: string }>(
    `SELECT d.file_name AS file, c.content AS text, (1 - (c.embedding <=> $2::vector))::text AS score
       FROM ai.document_chunks c JOIN app.documents d ON d.id = c.document_id
      WHERE c.client_id = app.current_client_id() AND (c.debtor_id = $1 OR c.debtor_id IS NULL) AND c.model = $4
      ORDER BY c.embedding <=> $2::vector
      LIMIT $3`,
    [debtorId, toVector(vector), k, model],
  );
  return rows.map((r) => ({ file: r.file, text: r.text, score: Number(r.score) })).filter((r) => r.score >= minScore);
}
