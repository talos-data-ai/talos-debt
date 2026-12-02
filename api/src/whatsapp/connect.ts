/**
 * A company connects its own WhatsApp number (Talos as a Meta Tech Provider).
 *
 * 1. In the dashboard, the owner or an admin opens Meta's sign-up window
 *    (Embedded Signup). Meta gives the browser a one-time code and the ids of
 *    the company's WhatsApp account and number.
 * 2. connectWhatsApp(): the code is exchanged for the company's own business
 *    token, Talos's app is subscribed to the account's webhooks, the number is
 *    registered (unless it stays on the WhatsApp Business app), the token is
 *    sealed and saved (app.save_whatsapp_number, 0013), and Talos's message
 *    templates are submitted to the company's account in every language.
 * 3. Meta reviews the templates and the display name; its webhooks update them
 *    (applyAccountChange). Reminders go out from the company's number once the
 *    number works and a template in the debtor's language is approved.
 *
 * Meta is called outside any transaction. Tokens and PINs never reach logs,
 * the audit log or the browser.
 */
import { randomInt } from 'node:crypto';
import type pg from 'pg';
import type { Config } from '../config.js';
import { withTenant, type Db, type TenantContext } from '../db.js';
import { MetaError, type MetaConnect, type TemplateRequest } from './meta-connect.js';
import { sealFor, type TokenSeal } from './seal.js';

export interface ConnectDeps {
  pool: pg.Pool;
  config: Config;
  meta: MetaConnect | undefined;
  now: () => Date;
}

export class ConnectError extends Error {
  constructor(
    readonly code: 'not_configured' | 'meta_failed' | 'number_taken' | 'nothing_to_retry',
    message: string,
    /** Meta's own words for the person, when it gave some. */
    readonly metaMessage?: string,
  ) {
    super(message);
  }
}

export interface ConnectInput {
  code: string;
  waba_id: string;
  phone_number_id: string;
  /** The company keeps the WhatsApp Business app on this number. */
  coexistence: boolean;
}

const META_STATUS: Record<string, string> = {
  APPROVED: 'approved',
  PENDING: 'submitted',
  IN_APPEAL: 'submitted',
  REJECTED: 'rejected',
  PAUSED: 'paused',
  DISABLED: 'disabled',
};
export function templateStatus(meta: string): string {
  return META_STATUS[meta.toUpperCase()] ?? 'submitted';
}

/** Sample values Meta asks for with every template, one per placeholder. */
const SAMPLES: Record<string, string> = {
  debtor_name: 'Ahmed',
  client_name: 'Al Nokhba',
  amount: '1250.00',
  debt_ref: 'DBT-2026-0042',
  due_date: '2026-12-31',
  promised_date: '2026-12-31',
  code: '42',
};

function needs(deps: ConnectDeps): { meta: MetaConnect; seal: TokenSeal } {
  const seal = sealFor(deps.config);
  if (deps.config.WHATSAPP_CONNECT === 'off' || !deps.meta || !seal) {
    throw new ConnectError('not_configured', 'Connecting a WhatsApp number is not turned on (WHATSAPP_CONNECT)');
  }
  return { meta: deps.meta, seal };
}

function metaFailed(err: unknown): never {
  if (err instanceof MetaError) throw new ConnectError('meta_failed', `${err.code}: ${err.message}`, err.userMessage);
  throw err;
}

/** Steps 2 and 3 above. Returns the connection as the dashboard shows it. */
export async function connectWhatsApp(deps: ConnectDeps, ctx: TenantContext, input: ConnectInput) {
  const { meta, seal } = needs(deps);

  let token: string;
  let info;
  try {
    token = await meta.exchangeCode(input.code);
    info = await meta.numberInfo(input.phone_number_id, token);
    await meta.subscribeApp(input.waba_id, token);
  } catch (err) {
    metaFailed(err);
  }

  // A number still on the WhatsApp Business app is already registered; registering it again would take it off the app.
  const pin = String(randomInt(0, 1_000_000)).padStart(6, '0');
  let status: 'active' | 'connecting' = 'active';
  let error: string | null = null;
  if (!input.coexistence) {
    try {
      await meta.register(input.phone_number_id, pin, token);
    } catch (err) {
      if (!(err instanceof MetaError)) throw err;
      status = 'connecting';
      error = err.userMessage ?? err.message;
    }
  }

  await withTenant(deps.pool, ctx, async (db) => {
    try {
      await saveNumber(db, {
        waba: input.waba_id, phone: input.phone_number_id, display: info.displayPhone, name: info.verifiedName,
        nameStatus: info.nameStatus, coexistence: input.coexistence, status, error,
        token: seal.seal(token), pin: input.coexistence ? null : seal.seal(pin),
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'TL010') {
        throw new ConnectError('number_taken', 'This WhatsApp number is already connected to another account');
      }
      throw err;
    }
    await notify(db, deps.now(), status === 'active' ? 'WhatsApp number connected' : 'WhatsApp number saved, not working yet', {
      event: status === 'active' ? 'whatsapp_connected' : 'whatsapp_problem',
      phone: info.displayPhone,
      ...(error ? { problem: error } : {}),
    });
  });

  await submitTemplates(deps, ctx, input.waba_id, token);
  return withTenant(deps.pool, ctx, (db) => loadConnection(db, deps.config));
}

/** Registration failed, or templates were never sent: try again with the saved token. */
export async function retryConnection(deps: ConnectDeps, ctx: TenantContext) {
  const { meta, seal } = needs(deps);
  const own = await withTenant(deps.pool, ctx, async (db) => {
    const n = (
      await db.query<{
        id: string; waba_id: string; phone_number_id: string; display_phone: string; display_name: string;
        name_status: string; coexistence: boolean; status: string;
      }>(
        `SELECT id, waba_id, phone_number_id, display_phone, display_name, name_status, coexistence, status
           FROM app.sender_numbers WHERE client_id = app.current_client_id() AND status <> 'disabled'`,
      )
    ).rows[0];
    if (!n) return undefined;
    const secret = (await db.query<{ token_enc: Buffer; pin_enc: Buffer | null }>(`SELECT * FROM app.whatsapp_secret($1)`, [n.id])).rows[0];
    return secret ? { n, secret } : undefined;
  });
  if (!own) throw new ConnectError('nothing_to_retry', 'There is no connected number to try again');
  const token = seal.open(own.secret.token_enc);

  if (own.n.status === 'connecting' && !own.n.coexistence) {
    const pin = own.secret.pin_enc ? seal.open(own.secret.pin_enc) : String(randomInt(0, 1_000_000)).padStart(6, '0');
    let status: 'active' | 'connecting' = 'active';
    let error: string | null = null;
    try {
      await meta.register(own.n.phone_number_id, pin, token);
    } catch (err) {
      if (!(err instanceof MetaError)) throw err;
      status = 'connecting';
      error = err.userMessage ?? err.message;
    }
    await withTenant(deps.pool, ctx, async (db) => {
      await saveNumber(db, {
        waba: own.n.waba_id, phone: own.n.phone_number_id, display: own.n.display_phone, name: own.n.display_name,
        nameStatus: own.n.name_status, coexistence: own.n.coexistence, status, error,
        token: null, pin: own.secret.pin_enc ? null : seal.seal(pin),
      });
      if (status === 'active') {
        await notify(db, deps.now(), 'WhatsApp number connected', { event: 'whatsapp_connected', phone: own.n.display_phone });
      }
    });
  }
  await submitTemplates(deps, ctx, own.n.waba_id, token);
  return withTenant(deps.pool, ctx, (db) => loadConnection(db, deps.config));
}

export async function disconnectWhatsApp(deps: ConnectDeps, ctx: TenantContext) {
  return withTenant(deps.pool, ctx, async (db) => {
    const { rows } = await db.query<{ done: boolean }>(`SELECT app.disconnect_whatsapp() AS done`);
    if (!rows[0]!.done) throw new ConnectError('nothing_to_retry', 'There is no connected number');
    return loadConnection(db, deps.config);
  });
}

async function saveNumber(
  db: Db,
  n: {
    waba: string; phone: string; display: string; name: string; nameStatus: string; coexistence: boolean;
    status: 'active' | 'connecting'; error: string | null; token: Buffer | null; pin: Buffer | null;
  },
) {
  await db.query(`SELECT app.save_whatsapp_number($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [
    n.waba, n.phone, n.display, n.name, n.nameStatus, n.coexistence, n.status, n.error, n.token, n.pin,
  ]);
}

/**
 * Copies Talos's templates to the company (all languages) and sends the ones
 * not yet sent to the company's WhatsApp account. Safe to run again: a template
 * Meta already has is not sent twice.
 */
export async function submitTemplates(deps: ConnectDeps, ctx: TenantContext, wabaId: string, token: string) {
  const { meta } = needs(deps);
  const waiting = await withTenant(deps.pool, ctx, async (db) => {
    await db.query(
      `INSERT INTO app.message_templates (client_id, purpose, language, meta_template_name, meta_category, body, variables, approval_status)
       SELECT app.current_client_id(), t.purpose, t.language, t.meta_template_name, t.meta_category, t.body, t.variables, 'draft'
         FROM app.message_templates t
        WHERE t.client_id IS NULL AND t.purpose <> 'nafath_code'
       ON CONFLICT (client_id, meta_template_name, language) DO NOTHING`,
    );
    const company = (
      await db.query<{ name: string }>(`SELECT coalesce(trade_name, legal_name) AS name FROM app.clients WHERE id = app.current_client_id()`)
    ).rows[0]!.name;
    const rows = (
      await db.query<{ id: string; meta_template_name: string; language: string; body: string; variables: string[] }>(
        `SELECT id, meta_template_name, language, body, variables FROM app.message_templates
          WHERE client_id = app.current_client_id() AND meta_template_id IS NULL AND approval_status = 'draft'
          ORDER BY meta_template_name, language`,
      )
    ).rows;
    return { company, rows };
  });

  const results: { id: string; metaId?: string; status: string; reason?: string }[] = [];
  for (const t of waiting.rows) {
    const req: TemplateRequest = {
      name: t.meta_template_name,
      language: t.language,
      category: 'UTILITY',
      body: t.body,
      example: t.variables.map((v) => (v === 'client_name' ? waiting.company : (SAMPLES[v] ?? 'X'))),
    };
    try {
      const r = await meta.createTemplate(wabaId, token, req);
      results.push({ id: t.id, metaId: r.id, status: templateStatus(r.status) });
    } catch (err) {
      if (!(err instanceof MetaError)) throw err;
      // Left as a draft, so trying again sends it; the reason is shown to staff.
      results.push({ id: t.id, status: 'draft', reason: err.userMessage ?? err.message });
    }
  }

  await withTenant(deps.pool, ctx, async (db) => {
    for (const r of results) {
      await db.query(
        `UPDATE app.message_templates
            SET meta_template_id = coalesce($2, meta_template_id), approval_status = $3, status_reason = $4,
                submitted_at = CASE WHEN $2::text IS NULL THEN submitted_at ELSE $5 END
          WHERE id = $1`,
        [r.id, r.metaId ?? null, r.status, r.reason ?? null, deps.now()],
      );
    }
  });
  return results;
}

export interface ConnectionView {
  /** Connecting is turned on here, and how the browser opens Meta's window. */
  setup: { mode: 'off' | 'fake' | 'meta'; app_id: string | null; config_id: string | null; api_version: string };
  number: null | {
    display_phone: string;
    display_name: string;
    status: string;
    name_status: string;
    quality_rating: string | null;
    messaging_limit: string | null;
    coexistence: boolean;
    connected_at: string | null;
    last_error: string | null;
    /** false: Talos's shared number (development and the pilot). */
    own: boolean;
  };
  templates: { total: number; approved: number; waiting: number; refused: { name: string; language: string; reason: string | null }[] };
}

/** Where the company's WhatsApp stands. Call inside withTenant. */
export async function loadConnection(db: Db, config: Config): Promise<ConnectionView> {
  const n = (
    await db.query<{
      display_phone: string; display_name: string; status: string; name_status: string; quality_rating: string | null;
      messaging_limit: string | null; coexistence: boolean; connected_at: Date | null; last_error: string | null; own: boolean;
    }>(
      `SELECT n.display_phone, n.display_name, n.status, n.name_status, n.quality_rating, n.messaging_limit, n.coexistence,
              n.connected_at, n.last_error, n.client_id IS NOT NULL AS own
         FROM app.sender_numbers n
        WHERE n.client_id = app.current_client_id() AND n.status <> 'disabled'
        UNION ALL
       SELECT n.display_phone, n.display_name, n.status, n.name_status, n.quality_rating, n.messaging_limit, n.coexistence,
              n.connected_at, n.last_error, false
         FROM app.clients c JOIN app.sender_numbers n ON n.id = c.sender_number_id
        WHERE c.id = app.current_client_id() AND n.client_id IS NULL
        LIMIT 1`,
    )
  ).rows[0];
  const t = (
    await db.query<{ meta_template_name: string; language: string; approval_status: string; status_reason: string | null }>(
      `SELECT meta_template_name, language, approval_status, status_reason FROM app.message_templates
        WHERE client_id = app.current_client_id() AND purpose <> 'nafath_code' ORDER BY meta_template_name, language`,
    )
  ).rows;
  return {
    setup: {
      mode: config.WHATSAPP_CONNECT,
      app_id: config.WHATSAPP_CONNECT === 'meta' ? (config.META_APP_ID ?? null) : null,
      config_id: config.WHATSAPP_CONNECT === 'meta' ? (config.META_CONFIG_ID ?? null) : null,
      api_version: config.WHATSAPP_API_VERSION,
    },
    number: n
      ? {
          display_phone: n.display_phone, display_name: n.display_name, status: n.status, name_status: n.name_status,
          quality_rating: n.quality_rating, messaging_limit: n.messaging_limit, coexistence: n.coexistence,
          connected_at: n.connected_at?.toISOString() ?? null, last_error: n.last_error, own: n.own,
        }
      : null,
    templates: {
      total: t.length,
      approved: t.filter((x) => x.approval_status === 'approved').length,
      waiting: t.filter((x) => x.approval_status === 'submitted' || x.approval_status === 'draft').length,
      refused: t
        .filter((x) => ['rejected', 'paused', 'disabled'].includes(x.approval_status))
        .map((x) => ({ name: x.meta_template_name, language: x.language, reason: x.status_reason })),
    },
  };
}

async function notify(db: Db, now: Date, title: string, data: Record<string, unknown>) {
  await db.query(
    `INSERT INTO app.notifications (client_id, kind, title, target_table, created_at, data)
     VALUES (app.current_client_id(), 'system', $1, 'sender_numbers', $2, $3)`,
    [title, now, JSON.stringify(data)],
  );
}

// ---------------------------------------------------------------------
// Webhooks about the company's WhatsApp account (not messages)
// ---------------------------------------------------------------------

export interface AccountChangeDeps {
  pool: pg.Pool;
  workerPool: pg.Pool;
  now: () => Date;
}

/**
 * One change Meta sent about a WhatsApp account (entry.id is the account id).
 * The worker connection only finds which company owns the account and updates
 * the global number row; templates and notifications are written for the
 * company with RLS, as the system.
 * Returns false when no company owns the account (the event is kept, unprocessed note).
 */
export async function applyAccountChange(
  deps: AccountChangeDeps,
  wabaId: string,
  field: string,
  value: Record<string, unknown>,
): Promise<boolean> {
  const { rows } = await deps.workerPool.query<{ id: string; client_id: string; display_phone: string }>(
    `SELECT id, client_id, display_phone FROM app.sender_numbers
      WHERE waba_id = $1 AND client_id IS NOT NULL AND status <> 'disabled'`,
    [wabaId],
  );
  const own = rows[0];
  if (!own) return false;
  const ctx: TenantContext = { clientId: own.client_id, actorType: 'system' };
  const str = (k: string) => (typeof value[k] === 'string' ? (value[k] as string) : '');

  if (field === 'message_template_status_update') {
    const metaId = String(value.message_template_id ?? '');
    const status = templateStatus(str('event'));
    const reason = str('reason') && str('reason') !== 'NONE' ? str('reason') : null;
    await withTenant(deps.pool, ctx, async (db) => {
      const t = (
        await db.query<{ meta_template_name: string; language: string }>(
          `UPDATE app.message_templates SET approval_status = $2, status_reason = $3
            WHERE meta_template_id = $1 RETURNING meta_template_name, language`,
          [metaId, status, reason],
        )
      ).rows[0];
      if (t && (status === 'rejected' || status === 'paused' || status === 'disabled')) {
        await notify(db, deps.now(), `WhatsApp template ${t.meta_template_name} (${t.language}) was ${status} by Meta`, {
          event: 'template_refused', name: t.meta_template_name, language: t.language, status, ...(reason ? { reason } : {}),
        });
      }
    });
    return true;
  }

  if (field === 'phone_number_name_update') {
    const decision = str('decision').toUpperCase();
    const nameStatus = decision === 'APPROVED' ? 'approved' : decision === 'DECLINED' || decision === 'REJECTED' ? 'declined' : 'pending';
    await deps.workerPool.query(
      `UPDATE app.sender_numbers SET name_status = $2, display_name = coalesce(nullif($3, ''), display_name) WHERE id = $1`,
      [own.id, nameStatus, str('requested_verified_name')],
    );
    if (nameStatus === 'declined') {
      await withTenant(deps.pool, ctx, (db) =>
        notify(db, deps.now(), 'Meta declined the WhatsApp display name', { event: 'whatsapp_name_declined', name: str('requested_verified_name') }),
      );
    }
    return true;
  }

  if (field === 'phone_number_quality_update') {
    const limit = str('current_limit') || null;
    const ev = str('event').toUpperCase();
    await deps.workerPool.query(
      `UPDATE app.sender_numbers
          SET messaging_limit = coalesce($2, messaging_limit),
              quality_rating = CASE WHEN $3 = 'FLAGGED' THEN 'red' WHEN $3 = 'UNFLAGGED' THEN 'green' ELSE quality_rating END
        WHERE id = $1`,
      [own.id, limit, ev],
    );
    if (ev === 'FLAGGED' || ev === 'DOWNGRADE') {
      await withTenant(deps.pool, ctx, (db) =>
        notify(db, deps.now(), 'WhatsApp lowered the quality of your number', { event: 'whatsapp_quality', phone: own.display_phone, change: ev.toLowerCase() }),
      );
    }
    return true;
  }

  if (field === 'account_update') {
    const ev = str('event').toUpperCase();
    // The company removed Talos from its account, or Meta restricted or disabled it.
    const status = ev === 'PARTNER_REMOVED' || ev === 'DISABLED_UPDATE' ? 'disabled'
      : ev === 'ACCOUNT_RESTRICTION' || ev === 'ACCOUNT_VIOLATION' ? 'restricted' : null;
    if (!status) return true;
    await deps.workerPool.query(`UPDATE app.sender_numbers SET status = $2, last_error = $3 WHERE waba_id = $1 AND client_id IS NOT NULL`, [
      wabaId, status, `Meta: ${ev.toLowerCase()}`,
    ]);
    await withTenant(deps.pool, ctx, (db) =>
      notify(db, deps.now(), 'WhatsApp stopped your number for Talos', { event: 'whatsapp_problem', phone: own.display_phone, problem: ev.toLowerCase() }),
    );
    return true;
  }

  return true;
}
