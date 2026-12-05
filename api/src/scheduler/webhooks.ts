/**
 * Webhook events that failed or were never processed (step 1.12).
 *
 * Every webhook is stored first (agent rule 7). If processing failed, or the
 * process stopped half way, the event stays unprocessed. Each scheduler round
 * tries such events again: only events older than a few minutes (so a live
 * try still running is never doubled), with growing waits, and at most
 * MAX_ATTEMPTS times. Claiming an event sets its next try time in the same
 * statement, so two schedulers never try one event at once.
 *
 * Processing is the same code as the live webhook and is safe to repeat: a
 * message already answered is not answered again, and payments are read back
 * from the provider.
 */
import type pg from 'pg';
import type { InboundDeps } from '../agent/inbound.js';
import type { BillingDeps } from '../billing/billing.js';
import { processPaymentEvent, type StoredPaymentEvent } from '../routes/billing.js';
import { processWhatsAppEvent, storedEventFromRow } from '../routes/webhooks.js';

/** Tries after the live one; then the event waits for a person. */
export const MAX_ATTEMPTS = 5;
/** Minutes before the next try, after try 1, 2, 3 and 4. */
const WAITS = [5, 15, 60, 240];
/** A live try may still be running for this long. */
const SETTLE_MINUTES = 5;

export interface RetryDeps {
  workerPool: pg.Pool;
  now: () => Date;
  /** WhatsApp events are tried only when the agent can run (as in the API). */
  inbound?: InboundDeps;
  /** Payment events are tried only when payments are set up. */
  billing?: BillingDeps & { workerPool: pg.Pool };
  log?: { info: (o: object, msg: string) => void; error: (o: object, msg: string) => void };
}

export interface RetryRound {
  tried: number;
  done: number;
  failed: number;
  gaveUp: number;
}

export async function retryWebhookEvents(deps: RetryDeps, limit = 20): Promise<RetryRound> {
  const round: RetryRound = { tried: 0, done: 0, failed: 0, gaveUp: 0 };
  const providers = [...(deps.inbound ? ['whatsapp'] : []), ...(deps.billing?.gateway ? ['payment_gateway'] : [])];
  if (!providers.length) return round;
  const now = deps.now();

  const { rows } = await deps.workerPool.query<{
    id: string;
    provider: 'whatsapp' | 'payment_gateway';
    event_id: string;
    payload: Record<string, unknown>;
    attempts: number;
  }>(
    `UPDATE app.webhook_events e
        SET attempts = e.attempts + 1,
            next_try_at = $1::timestamptz + make_interval(mins => ($4::int[])[least(e.attempts + 1, cardinality($4::int[]))])
      WHERE e.id IN (
        SELECT id FROM app.webhook_events
         WHERE processed_at IS NULL AND gave_up_at IS NULL
           AND provider = ANY($2::text[])
           AND received_at < $1::timestamptz - make_interval(mins => $5)
           AND (next_try_at IS NULL OR next_try_at <= $1::timestamptz)
         ORDER BY received_at
         LIMIT $3
         FOR UPDATE SKIP LOCKED)
      RETURNING e.id, e.provider, e.event_id, e.payload, e.attempts`,
    [now, providers, limit, WAITS, SETTLE_MINUTES],
  );

  for (const row of rows) {
    round.tried += 1;
    try {
      let note: string | null;
      if (row.provider === 'whatsapp') {
        const ev = storedEventFromRow(row);
        note = ev ? await processWhatsAppEvent(deps.inbound!, ev) : 'not_understood';
      } else {
        note = await processPaymentEvent(deps.billing!, row.payload as StoredPaymentEvent);
      }
      await deps.workerPool.query(`UPDATE app.webhook_events SET processed_at = $2, error = $3 WHERE id = $1`, [row.id, now, note]);
      round.done += 1;
    } catch (err) {
      const giveUp = row.attempts >= MAX_ATTEMPTS;
      await deps.workerPool.query(
        `UPDATE app.webhook_events SET error = $2, gave_up_at = CASE WHEN $3 THEN $4::timestamptz ELSE gave_up_at END WHERE id = $1`,
        [row.id, `error: ${String((err as Error)?.message ?? err).slice(0, 300)}`, giveUp, now],
      );
      if (giveUp) {
        round.gaveUp += 1;
        // For monitoring (6.7): one event will not be processed without a person.
        deps.log?.error({ event: row.id, provider: row.provider, attempts: row.attempts }, 'webhook event given up');
      } else {
        round.failed += 1;
      }
    }
  }
  return round;
}
