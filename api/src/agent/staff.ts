/**
 * Staff answering a debtor by hand (step 1.15).
 *
 * A reply by hand is free text, so WhatsApp allows it only within 24 hours of
 * the person's last message (rule 6); after that, staff send a reminder
 * template instead. It goes out only in working hours (rule 5), never with
 * legal steps or pressure (rule 4, the same check as the AI's replies), and
 * only when the company may message at all (app.client_messaging_block).
 *
 * Sending a reply takes the conversation over: the AI assistant stops
 * answering this debtor until staff hand it back.
 */
import { withTenant, type Db, type TenantContext } from '../db.js';
import {
  SendBlocked,
  blockText,
  loadRules,
  withinWorkingHours,
  type ClientBlock,
  type OutboundDeps,
  type RulesRow,
} from '../whatsapp/outbound.js';
import { hasBannedWording } from './decision.js';
import { senderAccess } from './inbound.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Why a reply by hand cannot go out now, besides the reminder reasons. */
export class ReplyBlocked extends Error {
  constructor(
    public readonly code: 'window_closed' | 'wording_not_allowed' | 'held_not_waiting',
    message: string,
  ) {
    super(message);
  }
}

export interface ConversationState {
  /** The assistant answers this debtor (false: staff took over). */
  assistant: boolean;
  taken_over_at: string | null;
  taken_over_by: string | null; // the person's name
  /** The number a reply goes to: the one the person last wrote from. */
  phone_id: string | null;
  /** Until when a reply by hand is allowed (24 hours after their last message). */
  window_closes_at: string | null;
  within_working_hours: boolean;
  working_hours: { start: string; end: string; days: number[]; timezone: string };
  /** The assistant's reply held outside working hours (1.11), waiting to go out. */
  held: { id: string; body: string; created_at: string; ai_generated: boolean } | null;
  /** Why a reply cannot go out right now, or null. */
  blocked: 'window_closed' | 'outside_working_hours' | 'debtor_not_contactable' | 'not_configured' | ClientBlock | null;
}

export interface StateRow {
  status: string;
  held_id: string | null;
  held_body: string | null;
  held_at: Date | null;
  held_ai: boolean | null;
  agent_paused_at: Date | null;
  paused_by_name: string | null;
  client_block: ClientBlock | null;
  phone_id: string | null;
  last_inbound_at: Date | null;
}

export async function loadState(db: Db, debtorId: string): Promise<StateRow | undefined> {
  return (
    await db.query<StateRow>(
      `SELECT dr.status, dr.agent_paused_at, u.full_name AS paused_by_name,
              h.id AS held_id, h.body AS held_body, h.created_at AS held_at, h.ai_generated AS held_ai,
              app.client_messaging_block(app.current_client_id()) AS client_block,
              p.id AS phone_id, p.last_inbound_at
         FROM app.debtors dr
         LEFT JOIN app.users u ON u.id = dr.agent_paused_by
         LEFT JOIN LATERAL (
           SELECT id, last_inbound_at FROM app.debtor_phones
            WHERE debtor_id = dr.id AND status = 'active' AND last_inbound_at IS NOT NULL
            ORDER BY last_inbound_at DESC LIMIT 1
         ) p ON true
         LEFT JOIN app.held_replies h ON h.debtor_id = dr.id AND h.status = 'waiting'
        WHERE dr.id = $1`,
      [debtorId],
    )
  ).rows[0];
}

export function describe(row: StateRow, rules: RulesRow, now: Date, canSend: boolean): ConversationState {
  const closes = row.last_inbound_at ? new Date(row.last_inbound_at.getTime() + DAY_MS) : null;
  const open = Boolean(closes && closes > now);
  const hours = withinWorkingHours(now, rules);
  const blocked: ConversationState['blocked'] = row.client_block
    ? row.client_block
    : !canSend
      ? 'not_configured'
      : row.status !== 'active'
        ? 'debtor_not_contactable'
        : !open
          ? 'window_closed'
          : !hours
            ? 'outside_working_hours'
            : null;
  return {
    assistant: row.agent_paused_at === null,
    taken_over_at: row.agent_paused_at?.toISOString() ?? null,
    taken_over_by: row.paused_by_name,
    phone_id: open ? row.phone_id : null,
    window_closes_at: open ? closes!.toISOString() : null,
    within_working_hours: hours,
    held: row.held_id
      ? { id: row.held_id, body: row.held_body!, created_at: row.held_at!.toISOString(), ai_generated: row.held_ai! }
      : null,
    working_hours: {
      start: rules.working_hours_start.slice(0, 5),
      end: rules.working_hours_end.slice(0, 5),
      days: rules.working_days,
      timezone: rules.timezone,
    },
    blocked,
  };
}

export function canSend(deps: OutboundDeps): boolean {
  return Boolean(deps.sender) && (deps.config.NODE_ENV === 'production' || Boolean(deps.config.WHATSAPP_DEV_REDIRECT_TO));
}

/** Who answers this debtor, and whether a reply by hand can go out now. Undefined: no such debtor. */
export async function conversationState(deps: OutboundDeps, ctx: TenantContext, debtorId: string) {
  return withTenant(deps.pool, ctx, async (db) => {
    const row = await loadState(db, debtorId);
    if (!row) return undefined;
    return describe(row, await loadRules(db), deps.now(), canSend(deps));
  });
}

/** Take the conversation over (the assistant stops answering), or hand it back. */
export async function setAssistant(deps: OutboundDeps, ctx: TenantContext, debtorId: string, on: boolean) {
  return withTenant(deps.pool, ctx, async (db) => {
    const { rowCount } = await db.query(
      on
        ? `UPDATE app.debtors SET agent_paused_at = NULL, agent_paused_by = NULL WHERE id = $1`
        : `UPDATE app.debtors SET agent_paused_at = coalesce(agent_paused_at, $2), agent_paused_by = coalesce(agent_paused_by, $3)
            WHERE id = $1`,
      on ? [debtorId] : [debtorId, deps.now(), ctx.userId ?? null],
    );
    if (!rowCount) return undefined;
    const row = await loadState(db, debtorId);
    return describe(row!, await loadRules(db), deps.now(), canSend(deps));
  });
}

/**
 * Send a reply typed by staff. Checks and the "queued" message are saved in
 * one transaction, Meta is called outside it, then the result is saved (the
 * same order as reminders).
 */
export async function staffReply(deps: OutboundDeps, ctx: TenantContext, debtorId: string, text: string) {
  return sendFreeText(deps, ctx, debtorId, text, { takeOver: true, aiGenerated: false });
}

/**
 * Send free text to a debtor (a reply by hand, or a held reply). The same
 * checks for all: wording, the company, the debtor, the 24-hour window and
 * working hours. With heldId, the held reply must still be waiting and is
 * marked sent in the same transaction, so it can never go out twice.
 */
export async function sendFreeText(
  deps: OutboundDeps,
  ctx: TenantContext,
  debtorId: string,
  text: string,
  opts: { takeOver: boolean; aiGenerated: boolean; heldId?: string; checkWording?: boolean },
) {
  if (!canSend(deps)) {
    throw new SendBlocked(
      'not_configured',
      deps.sender ? 'Outside production, set WHATSAPP_DEV_REDIRECT_TO so messages go to your own number' : 'WhatsApp is not configured',
    );
  }
  if (opts.checkWording !== false && hasBannedWording(text)) {
    throw new ReplyBlocked(
      'wording_not_allowed',
      'WhatsApp messages may not mention legal steps, penalties, family, employers or the police. Keep to the amount and how to pay.',
    );
  }
  const now = deps.now();

  const prepared = await withTenant(deps.pool, ctx, async (db) => {
    const row = await loadState(db, debtorId);
    if (!row) throw new SendBlocked('not_found', 'Debtor not found');
    const rules = await loadRules(db);
    const state = describe(row, rules, now, true);
    switch (state.blocked) {
      case null:
        break;
      case 'window_closed':
        throw new ReplyBlocked(
          'window_closed',
          'More than 24 hours have passed since this person last wrote, so WhatsApp only allows a reminder template now',
        );
      case 'outside_working_hours':
        throw new SendBlocked(
          'outside_working_hours',
          `Outside working hours (${state.working_hours.start} to ${state.working_hours.end}, ${state.working_hours.timezone})`,
        );
      case 'debtor_not_contactable':
        throw new SendBlocked('debtor_not_contactable', `Debtor cannot be contacted (status: ${row.status})`);
      case 'not_configured':
        throw new SendBlocked('not_configured', 'WhatsApp is not configured');
      default:
        throw new SendBlocked(state.blocked, blockText(state.blocked));
    }

    const phone = (
      await db.query<{ phone_e164: string }>(`SELECT phone_e164 FROM app.debtor_phones WHERE id = $1`, [row.phone_id])
    ).rows[0]!;
    // The debt the conversation is about: the one of the latest message that names one.
    const debtId =
      (
        await db.query<{ debt_id: string }>(
          `SELECT debt_id FROM app.messages WHERE debtor_id = $1 AND debt_id IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
          [debtorId],
        )
      ).rows[0]?.debt_id ?? null;
    const msg = await db.query<{ id: string }>(
      `INSERT INTO app.messages (client_id, debtor_id, debt_id, phone_id, channel, direction, body, ai_generated, sent_by, status, created_at)
       VALUES (app.current_client_id(), $1, $2, $3, 'whatsapp', 'outbound', $4, $5, $6, 'queued', $7)
       RETURNING id`,
      [debtorId, debtId, row.phone_id, text, opts.aiGenerated, ctx.userId ?? null, now],
    );
    if (opts.heldId) {
      const held = await db.query(
        `UPDATE app.held_replies SET status = 'sent', sent_message_id = $2, handled_by = $3, handled_at = $4
          WHERE id = $1 AND debtor_id = $5 AND status = 'waiting'`,
        [opts.heldId, msg.rows[0]!.id, ctx.userId ?? null, now, debtorId],
      );
      if (!held.rowCount) throw new ReplyBlocked('held_not_waiting', 'This reply was already sent, dropped or replaced');
    }
    // Answering by hand takes the conversation over.
    if (opts.takeOver) {
      await db.query(
        `UPDATE app.debtors SET agent_paused_at = $2, agent_paused_by = $3 WHERE id = $1 AND agent_paused_at IS NULL`,
        [debtorId, now, ctx.userId ?? null],
      );
    }
    return { messageId: msg.rows[0]!.id, to: phone.phone_e164 };
  });

  const access = await senderAccess(deps, ctx);
  const to = (deps.config.NODE_ENV !== 'production' && deps.config.WHATSAPP_DEV_REDIRECT_TO) || prepared.to;
  const result = !access.phoneNumberId
    ? ({ ok: false, errorCode: 'no_sender_number', errorMessage: 'No sender number', retryable: false } as const)
    : access.missingToken
      ? ({ ok: false, errorCode: 'no_token', errorMessage: 'No WhatsApp token for this number', retryable: false } as const)
      : await deps.sender!.sendText({ phoneNumberId: access.phoneNumberId, to, text, accessToken: access.accessToken });

  await withTenant(deps.pool, ctx, (db) =>
    result.ok
      ? db.query(`UPDATE app.messages SET status = 'sent', provider_message_id = $2, sent_at = $3 WHERE id = $1`, [
          prepared.messageId,
          result.providerMessageId,
          now,
        ])
      : db.query(`UPDATE app.messages SET status = 'failed', error_code = $2 WHERE id = $1`, [prepared.messageId, result.errorCode]),
  );
  return result.ok
    ? { status: 'sent' as const, message_id: prepared.messageId }
    : { status: 'failed' as const, message_id: prepared.messageId, error: result.errorCode };
}
