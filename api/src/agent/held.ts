/**
 * Replies held outside working hours (step 1.11).
 *
 * When a person writes outside the company's working hours, the assistant's
 * reply waits in app.held_replies (0017) instead of going out (rule 5). Then:
 *   - the scheduler sends it when working hours start, if WhatsApp's 24-hour
 *     window is still open and staff have not taken the conversation over;
 *   - staff can send it from the debtor page (edited if they want) or drop it;
 *   - a new message from the person replaces it (a newer reply counts);
 *   - if the window closes first, it expires and staff are told.
 *
 * Sending goes through sendFreeText (the same checks as a reply by hand), which
 * marks the reply sent in the same transaction as the message, so it can never
 * go out twice.
 */
import type pg from 'pg';
import { withTenant, type Db, type TenantContext } from '../db.js';
import { SendBlocked, withinWorkingHours, type OutboundDeps, type RulesRow } from '../whatsapp/outbound.js';
import { ReplyBlocked, sendFreeText } from './staff.js';

/** Inside the reply's transaction: a new message makes any waiting reply out of date. */
export async function replaceWaiting(db: Db, debtorId: string) {
  await db.query(`UPDATE app.held_replies SET status = 'replaced' WHERE debtor_id = $1 AND status = 'waiting'`, [debtorId]);
}

/** Inside the reply's transaction: keep the assistant's reply for the next working time. */
export async function holdReply(
  db: Db,
  args: { debtorId: string; debtId: string | null; phoneId: string; inboundMessageId: string; body: string; aiGenerated: boolean },
) {
  await replaceWaiting(db, args.debtorId);
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO app.held_replies (client_id, debtor_id, debt_id, phone_id, inbound_message_id, body, ai_generated)
     VALUES (app.current_client_id(), $1, $2, $3, $4, $5, $6) RETURNING id`,
    [args.debtorId, args.debtId, args.phoneId, args.inboundMessageId, args.body, args.aiGenerated],
  );
  return rows[0]!.id;
}

/** The held reply, if it still waits (for this client: RLS). */
async function waitingReply(deps: OutboundDeps, ctx: TenantContext, heldId: string) {
  return withTenant(deps.pool, ctx, async (db) =>
    (
      await db.query<{ debtor_id: string; body: string; ai_generated: boolean; status: string }>(
        `SELECT debtor_id, body, ai_generated, status FROM app.held_replies WHERE id = $1`,
        [heldId],
      )
    ).rows[0],
  );
}

/** Staff send a held reply now, as it is or edited. It does not take the conversation over. */
export async function sendHeldByStaff(deps: OutboundDeps, ctx: TenantContext, heldId: string, edited?: string) {
  const held = await waitingReply(deps, ctx, heldId);
  if (!held) throw new SendBlocked('not_found', 'Reply not found');
  if (held.status !== 'waiting') throw new ReplyBlocked('held_not_waiting', 'This reply was already sent, dropped or replaced');
  const text = edited?.trim() || held.body;
  const changed = text !== held.body;
  return sendFreeText(deps, ctx, held.debtor_id, text, {
    takeOver: false,
    aiGenerated: held.ai_generated && !changed,
    heldId,
    // The assistant's own words were checked before they were held; anything staff typed is checked now.
    checkWording: changed || !held.ai_generated,
  });
}

/** Staff choose not to send a held reply. */
export async function dropHeld(deps: OutboundDeps, ctx: TenantContext, heldId: string) {
  return withTenant(deps.pool, ctx, async (db) => {
    const row = (await db.query<{ status: string }>(`SELECT status FROM app.held_replies WHERE id = $1 FOR UPDATE`, [heldId])).rows[0];
    if (!row) return 'not_found' as const;
    if (row.status !== 'waiting') return 'not_waiting' as const;
    await db.query(`UPDATE app.held_replies SET status = 'dropped', handled_by = $2, handled_at = $3 WHERE id = $1`, [
      heldId,
      ctx.userId ?? null,
      deps.now(),
    ]);
    return 'dropped' as const;
  });
}

export interface HeldRound {
  sent: number;
  expired: number;
  failed: number;
}

/**
 * One scheduler round: send the held replies of companies now in working
 * hours. The worker connection only finds them; each is sent for its company
 * as `system`, so RLS and the audit log apply.
 */
export async function sendHeldReplies(deps: OutboundDeps & { workerPool: pg.Pool }, limit = 50): Promise<HeldRound> {
  const now = deps.now();
  const round: HeldRound = { sent: 0, expired: 0, failed: 0 };
  const { rows } = await deps.workerPool.query<RulesRow & { id: string; client_id: string; debtor_id: string; staff: boolean }>(
    `SELECT h.id, h.client_id, h.debtor_id, dr.agent_paused_at IS NOT NULL AS staff,
            coalesce(r.working_hours_start, '09:00')::text AS working_hours_start,
            coalesce(r.working_hours_end, '20:00')::text AS working_hours_end,
            coalesce(r.working_days, ARRAY[0,1,2,3,4]) AS working_days, c.timezone
       FROM app.held_replies h
       JOIN app.clients c ON c.id = h.client_id
       JOIN app.debtors dr ON dr.id = h.debtor_id
       LEFT JOIN app.follow_up_rules r ON r.client_id = h.client_id
      WHERE h.status = 'waiting'
      ORDER BY h.created_at
      LIMIT $1`,
    [limit],
  );
  for (const h of rows) {
    // Staff took the conversation over: they decide (send or drop it from the debtor page).
    if (h.staff || !withinWorkingHours(now, h)) continue;
    const ctx: TenantContext = { clientId: h.client_id, actorType: 'system' };
    const held = await waitingReply(deps, ctx, h.id);
    if (!held || held.status !== 'waiting') continue;
    try {
      const result = await sendFreeText(deps, ctx, h.debtor_id, held.body, {
        takeOver: false,
        aiGenerated: held.ai_generated,
        heldId: h.id,
        checkWording: false, // checked when it was written
      });
      if (result.status === 'sent') round.sent += 1;
      else round.failed += 1;
    } catch (err) {
      const code = err instanceof SendBlocked || err instanceof ReplyBlocked ? err.code : undefined;
      if (code === 'window_closed') {
        await expire(deps, ctx, h.id, h.debtor_id);
        round.expired += 1;
      } else if (code === 'debtor_not_contactable') {
        await withTenant(deps.pool, ctx, (db) =>
          db.query(`UPDATE app.held_replies SET status = 'dropped', handled_at = $2 WHERE id = $1 AND status = 'waiting'`, [h.id, now]),
        );
      } else if (code !== 'held_not_waiting' && code !== 'outside_working_hours') {
        // The company may not message now (setup, payment, WhatsApp): it waits until that is fixed.
        if (!code) round.failed += 1;
      }
    }
  }
  return round;
}

/** The 24-hour window closed before working hours: the reply can no longer go out as free text. */
async function expire(deps: OutboundDeps, ctx: TenantContext, heldId: string, debtorId: string) {
  await withTenant(deps.pool, ctx, async (db) => {
    const { rowCount } = await db.query(
      `UPDATE app.held_replies SET status = 'expired', handled_at = $2 WHERE id = $1 AND status = 'waiting'`,
      [heldId, deps.now()],
    );
    if (!rowCount) return;
    const who = (
      await db.query<{ full_name: string; ref_code: string | null }>(
        `SELECT dr.full_name, d.ref_code FROM app.held_replies h JOIN app.debtors dr ON dr.id = h.debtor_id
           LEFT JOIN app.debts d ON d.id = h.debt_id WHERE h.id = $1`,
        [heldId],
      )
    ).rows[0]!;
    await db.query(
      `INSERT INTO app.notifications (client_id, kind, title, target_table, target_id, data)
       VALUES (app.current_client_id(), 'reply', $1, 'app.debtors', $2, $3)`,
      [
        `The reply to ${who.full_name} could not go out: more than 24 hours passed. Send a reminder instead.`,
        debtorId,
        JSON.stringify({ event: 'held_expired', name: who.full_name, ref: who.ref_code, debtor_id: debtorId }),
      ],
    );
  });
}
