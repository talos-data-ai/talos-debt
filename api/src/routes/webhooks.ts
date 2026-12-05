import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { handleInbound, type InboundDeps, type InboundMessage } from '../agent/inbound.js';
import { applyAccountChange } from '../whatsapp/connect.js';

/**
 * Meta WhatsApp webhook.
 *   GET  /webhooks/whatsapp  one-time check when the webhook is set up in Meta
 *   POST /webhooks/whatsapp  incoming messages and delivery status updates
 *
 * Every event is stored in app.webhook_events first (rule 7), with a unique
 * id so Meta's retries are ignored, then processed.
 */

export interface MetaMessage {
  id: string;
  from: string;
  timestamp?: string;
  type: string;
  text?: { body?: string };
  image?: { id?: string; mime_type?: string; caption?: string };
  document?: { id?: string; mime_type?: string; filename?: string; caption?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
}

export interface MetaStatus {
  id: string;
  status: 'sent' | 'delivered' | 'read' | 'failed';
  timestamp?: string;
  errors?: { code?: number }[];
}

interface MetaPayload {
  object?: string;
  entry?: {
    id?: string; // the WhatsApp account (WABA) id
    changes?: {
      field?: string;
      value?: {
        messages?: MetaMessage[];
        statuses?: MetaStatus[];
        metadata?: { phone_number_id?: string };
        [k: string]: unknown;
      };
    }[];
  }[];
}

/** Changes about a company's WhatsApp account itself, not messages (0013). */
export const ACCOUNT_FIELDS = new Set(['message_template_status_update', 'phone_number_name_update', 'phone_number_quality_update', 'account_update']);

export function verifySignature(rawBody: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', appSecret).update(rawBody).digest('hex');
  const given = header.slice('sha256='.length);
  if (given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'));
}

export function toInbound(m: MetaMessage, toPhoneNumberId?: string): InboundMessage {
  const text =
    m.text?.body ??
    m.button?.text ??
    m.interactive?.button_reply?.title ??
    m.interactive?.list_reply?.title ??
    m.image?.caption ??
    m.document?.caption ??
    '';
  const file = m.type === 'image' ? m.image : m.type === 'document' ? m.document : undefined;
  return {
    providerMessageId: m.id,
    from: m.from.startsWith('+') ? m.from : `+${m.from}`,
    text,
    hasMedia: m.type === 'image' || m.type === 'document',
    receivedAt: m.timestamp ? new Date(Number(m.timestamp) * 1000) : new Date(),
    toPhoneNumberId,
    media: file?.id
      ? { id: file.id, mimeType: file.mime_type, fileName: m.type === 'document' ? m.document?.filename : undefined }
      : undefined,
  };
}

export interface WebhookOptions {
  /** Process events before answering Meta (tests). Otherwise answer first, then process. */
  processInline?: boolean;
}

export function webhookRoutes(app: FastifyInstance, deps: InboundDeps, opts: WebhookOptions = {}) {
  const { config, workerPool } = deps;

  app.get('/webhooks/whatsapp', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    if (q['hub.mode'] === 'subscribe' && config.WHATSAPP_VERIFY_TOKEN && q['hub.verify_token'] === config.WHATSAPP_VERIFY_TOKEN) {
      return reply.type('text/plain').send(q['hub.challenge'] ?? '');
    }
    return reply.code(403).send({ error: 'forbidden' });
  });

  // Keep the raw body: the signature is computed over the exact bytes Meta sent.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.post('/webhooks/whatsapp', async (req: FastifyRequest, reply) => {
    const raw = req.body as Buffer;
    if (config.WHATSAPP_APP_SECRET) {
      if (!verifySignature(raw, req.headers['x-hub-signature-256'] as string | undefined, config.WHATSAPP_APP_SECRET)) {
        return reply.code(401).send({ error: 'bad_signature' });
      }
    } else if (config.NODE_ENV === 'production') {
      return reply.code(503).send({ error: 'not_configured' });
    }

    let payload: MetaPayload;
    try {
      payload = JSON.parse(raw.toString('utf8')) as MetaPayload;
    } catch {
      return reply.code(400).send({ error: 'bad_json' });
    }

    const stored: StoredEvent[] = [];
    const store = async (eventId: string, payload: unknown) => {
      const { rows } = await workerPool.query<{ id: string }>(
        `INSERT INTO app.webhook_events (provider, event_id, payload) VALUES ('whatsapp', $1, $2)
         ON CONFLICT (provider, event_id) DO NOTHING RETURNING id`,
        [eventId, JSON.stringify(payload)],
      );
      return rows[0]?.id;
    };
    for (const entry of payload.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const value = change.value ?? {};
        if (change.field && ACCOUNT_FIELDS.has(change.field) && entry.id) {
          // No id of its own: the same change sent twice has the same digest.
          const digest = createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
          const id = await store(`${change.field}:${entry.id}:${digest}`, { waba_id: entry.id, field: change.field, value });
          if (id) stored.push({ id, kind: 'account', waba: entry.id, field: change.field, value });
          continue;
        }
        const to = value.metadata?.phone_number_id;
        for (const m of value.messages ?? []) {
          const id = await store(`msg:${m.id}`, to ? { ...m, to_phone_number_id: to } : m);
          if (id) stored.push({ id, kind: 'message', item: m, to });
        }
        for (const st of value.statuses ?? []) {
          const id = await store(`status:${st.id}:${st.status}`, st);
          if (id) stored.push({ id, kind: 'status', item: st });
        }
      }
    }

    const work = async () => {
      for (const ev of stored) {
        try {
          const note = await processWhatsAppEvent(deps, ev);
          await workerPool.query(`UPDATE app.webhook_events SET processed_at = now(), error = $2 WHERE id = $1`, [ev.id, note]);
        } catch (err) {
          // Left unprocessed: the scheduler tries it again later (1.12).
          req.log.error({ err, eventId: ev.id }, 'webhook processing failed');
          await workerPool
            .query(`UPDATE app.webhook_events SET error = $2 WHERE id = $1`, [ev.id, String(err).slice(0, 500)])
            .catch(() => undefined);
        }
      }
    };

    if (opts.processInline) {
      await work();
    } else {
      setImmediate(() => void work());
    }
    return { received: stored.length };
  });
}

/** One stored WhatsApp event, as the webhook keeps it (and the retry job reads it back). */
export type StoredEvent =
  | { id: string; kind: 'message'; item: MetaMessage; to?: string }
  | { id: string; kind: 'status'; item: MetaStatus }
  | { id: string; kind: 'account'; waba: string; field: string; value: Record<string, unknown> };

/**
 * Process one stored event. Safe to run again for the same event (rule 7):
 * a message already answered is not answered twice, and statuses and account
 * changes only move forward. Returns a note for the event row, or null.
 */
export async function processWhatsAppEvent(deps: InboundDeps, ev: StoredEvent): Promise<string | null> {
  if (ev.kind === 'message') {
    const result = await handleInbound(deps, toInbound(ev.item, ev.to));
    return result.status === 'unknown_sender' ? 'unknown_sender' : null;
  }
  if (ev.kind === 'status') {
    await applyStatus(deps, ev.item);
    return null;
  }
  const known = await applyAccountChange(deps, ev.waba, ev.field, ev.value);
  return known ? null : 'unknown_account';
}

/** Read a stored event back from its row (the retry job, 1.12). Undefined if it is not one of ours. */
export function storedEventFromRow(row: { id: string; event_id: string; payload: Record<string, unknown> }): StoredEvent | undefined {
  if (row.event_id.startsWith('msg:')) {
    const { to_phone_number_id: to, ...item } = row.payload as unknown as MetaMessage & { to_phone_number_id?: string };
    return { id: row.id, kind: 'message', item, to };
  }
  if (row.event_id.startsWith('status:')) return { id: row.id, kind: 'status', item: row.payload as unknown as MetaStatus };
  const p = row.payload as { waba_id?: string; field?: string; value?: Record<string, unknown> };
  if (p.waba_id && p.field && ACCOUNT_FIELDS.has(p.field)) return { id: row.id, kind: 'account', waba: p.waba_id, field: p.field, value: p.value ?? {} };
  return undefined;
}

/** Delivery updates from Meta. Status only moves forward (sent, delivered, read), or to failed. */
async function applyStatus(deps: InboundDeps, s: MetaStatus) {
  const at = s.timestamp ? new Date(Number(s.timestamp) * 1000) : new Date();
  await deps.workerPool.query(
    `UPDATE app.messages
        SET status = CASE
              WHEN $2 = 'failed' THEN 'failed'
              WHEN array_position(ARRAY['queued','sent','delivered','read'], $2)
                 > coalesce(array_position(ARRAY['queued','sent','delivered','read'], status), 0) THEN $2
              ELSE status END,
            delivered_at = CASE WHEN $2 IN ('delivered','read') THEN coalesce(delivered_at, $3) ELSE delivered_at END,
            read_at = CASE WHEN $2 = 'read' THEN coalesce(read_at, $3) ELSE read_at END,
            error_code = CASE WHEN $2 = 'failed' THEN $4 ELSE error_code END
      WHERE provider_message_id = $1 AND direction = 'outbound'`,
    [s.id, s.status, at, s.errors?.[0]?.code !== undefined ? `meta_${s.errors[0].code}` : null],
  );
}
