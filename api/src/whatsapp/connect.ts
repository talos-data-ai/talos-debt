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
import type { Mailer } from '../login/mailer.js';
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
  return withTenant(deps.pool, ctx, (db) => loadConnection(db, deps.config, true, deps.now()));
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
  return withTenant(deps.pool, ctx, (db) => loadConnection(db, deps.config, true, deps.now()));
}

export async function disconnectWhatsApp(deps: ConnectDeps, ctx: TenantContext) {
  return withTenant(deps.pool, ctx, async (db) => {
    const { rows } = await db.query<{ done: boolean }>(`SELECT app.disconnect_whatsapp() AS done`);
    if (!rows[0]!.done) throw new ConnectError('nothing_to_retry', 'There is no connected number');
    return loadConnection(db, deps.config, true, deps.now());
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
 * Copies Talos's templates to the company (in the languages of
 * WHATSAPP_TEMPLATE_LANGUAGES: a language joins once a native speaker has
 * checked it) and sends the ones not yet sent to the company's WhatsApp
 * account. Safe to run again: a template Meta already has is not sent twice,
 * and "try again" (POST /api/whatsapp/retry) adds a language added since.
 */
export async function submitTemplates(deps: ConnectDeps, ctx: TenantContext, wabaId: string, token: string) {
  const { meta } = needs(deps);
  const waiting = await withTenant(deps.pool, ctx, async (db) => {
    await db.query(
      `INSERT INTO app.message_templates (client_id, purpose, language, meta_template_name, meta_category, body, variables, approval_status)
       SELECT app.current_client_id(), t.purpose, t.language, t.meta_template_name, t.meta_category, t.body, t.variables, 'draft'
         FROM app.message_templates t
        WHERE t.client_id IS NULL AND t.purpose <> 'nafath_code' AND t.language = ANY($1::text[])
       ON CONFLICT (client_id, meta_template_name, language) DO NOTHING`,
      [deps.config.WHATSAPP_TEMPLATE_LANGUAGES],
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

/**
 * What Talos already knows, passed into Meta's window so the company does not type it
 * again (Meta's "pre-filled data"). The browser adds the website and the number,
 * which the person types on the WhatsApp step. Meta's own field names.
 */
export interface SignupPrefill {
  business: {
    name: string;
    email: string;
    address?: { streetAddress1?: string; streetAddress2?: string; city?: string; zipPostal?: string; country: 'SA' };
    timezone: string;
  };
  phone: { displayName: string };
}

export interface ConnectionView {
  /** Connecting is turned on here, and how the browser opens Meta's window. */
  setup: {
    mode: 'off' | 'fake' | 'meta'; app_id: string | null; config_id: string | null; api_version: string;
    /** Talos's WhatsApp for "Book a setup call", digits only, or null. */
    support_whatsapp: string | null;
  };
  /** Owners and admins only: what Meta's window is filled with. */
  prefill: SignupPrefill | null;
  /** Where the company last stopped in Meta's window (last 7 days), while it has no number of its own. */
  last_stop: null | { outcome: 'cancelled' | 'error' | 'blocked'; step: string | null; message: string | null; at: string };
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

/** Where the company's WhatsApp stands. Call inside withTenant. canEdit: an owner or admin is reading. */
export async function loadConnection(db: Db, config: Config, canEdit = true, now: Date = new Date()): Promise<ConnectionView> {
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
  const ownWorking = n?.own === true && n.status !== 'disabled';
  const stop = ownWorking
    ? undefined
    : (
        await db.query<{ outcome: 'cancelled' | 'error' | 'blocked'; step: string | null; message: string | null; created_at: Date }>(
          `SELECT outcome, step, message, created_at FROM app.whatsapp_signup_stops
            WHERE created_at > $1::timestamptz - interval '7 days' ORDER BY created_at DESC LIMIT 1`,
          [now],
        )
      ).rows[0];
  return {
    setup: {
      mode: config.WHATSAPP_CONNECT,
      app_id: config.WHATSAPP_CONNECT === 'meta' ? (config.META_APP_ID ?? null) : null,
      config_id: config.WHATSAPP_CONNECT === 'meta' ? (config.META_CONFIG_ID ?? null) : null,
      api_version: config.WHATSAPP_API_VERSION,
      support_whatsapp: config.SUPPORT_WHATSAPP ?? null,
    },
    prefill: canEdit ? await loadPrefill(db) : null,
    last_stop: stop ? { outcome: stop.outcome, step: stop.step, message: stop.message, at: stop.created_at.toISOString() } : null,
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

async function loadPrefill(db: Db): Promise<SignupPrefill> {
  const c = (
    await db.query<{
      legal_name: string; trade_name: string | null; owner_email: string; address_building: string | null;
      address_street: string | null; address_district: string | null; address_city: string | null; address_postal: string | null;
    }>(
      `SELECT legal_name, trade_name, owner_email::text AS owner_email, address_building, address_street, address_district,
              address_city, address_postal
         FROM app.clients WHERE id = app.current_client_id()`,
    )
  ).rows[0]!;
  const street = [c.address_building, c.address_street].filter(Boolean).join(' ');
  const hasAddress = Boolean(street || c.address_city);
  return {
    business: {
      // As on the commercial registration: Meta checks the business against it.
      name: c.legal_name,
      email: c.owner_email,
      ...(hasAddress
        ? {
            address: {
              ...(street ? { streetAddress1: street } : {}),
              ...(c.address_district ? { streetAddress2: c.address_district } : {}),
              ...(c.address_city ? { city: c.address_city } : {}),
              ...(c.address_postal ? { zipPostal: c.address_postal } : {}),
              country: 'SA' as const,
            },
          }
        : {}),
      timezone: 'UTC+03:00',
    },
    // The name debtors see; Meta reviews it.
    phone: { displayName: c.trade_name ?? c.legal_name },
  };
}

// ---------------------------------------------------------------------
// Where a company stopped in Meta's window
// ---------------------------------------------------------------------

export interface StopInput {
  outcome: 'cancelled' | 'error' | 'blocked';
  step?: string;
  message?: string;
}

/**
 * Keeps where the company stopped, so the dashboard shows help for that step, and
 * emails Talos's team (CONTACT_INBOX) so someone can call the same day: at most one
 * email per company every 30 minutes. The email goes out after the row is saved.
 */
export async function recordSignupStop(
  deps: ConnectDeps & { mailer: Mailer },
  ctx: TenantContext,
  input: StopInput,
) {
  const inbox = deps.config.CONTACT_INBOX;
  const saved = await withTenant(deps.pool, ctx, async (db) => {
    const recent = inbox
      ? (
          await db.query(
            `SELECT 1 FROM app.whatsapp_signup_stops WHERE team_told AND created_at > $1::timestamptz - interval '30 minutes'`,
            [deps.now()],
          )
        ).rowCount
      : 1;
    const tell = Boolean(inbox) && recent === 0;
    await db.query(
      `INSERT INTO app.whatsapp_signup_stops (client_id, user_id, outcome, step, message, team_told, created_at)
       VALUES (app.current_client_id(), app.current_user_id(), $1, $2, $3, $4, $5)`,
      [input.outcome, input.step ?? null, input.message ?? null, tell, deps.now()],
    );
    const who = (
      await db.query<{ legal_name: string; owner_name: string; owner_phone: string; email: string | null; name: string | null }>(
        `SELECT c.legal_name, c.owner_name, c.owner_phone, u.email::text AS email, u.full_name AS name
           FROM app.clients c LEFT JOIN app.users u ON u.id = app.current_user_id()
          WHERE c.id = app.current_client_id()`,
      )
    ).rows[0]!;
    return { tell, who };
  });

  if (saved.tell && inbox) {
    const w = saved.who;
    const lines = [
      `${w.legal_name} stopped while connecting its WhatsApp number.`,
      '',
      `Where: ${input.step ?? 'unknown step'} (${input.outcome})`,
      ...(input.message ? [`Meta said: ${input.message}`] : []),
      `Who: ${w.name ?? 'unknown'} ${w.email ? `<${w.email}>` : ''}`.trim(),
      `Owner: ${w.owner_name}, ${w.owner_phone}`,
      '',
      'Call them today and offer a setup call (Settings, then WhatsApp).',
    ];
    const escape = (t: string) => t.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!);
    try {
      await deps.mailer.send({
        to: inbox,
        subject: `WhatsApp setup stopped: ${w.legal_name}`,
        text: lines.join('\n'),
        html: `<p>${lines.map(escape).join('<br>')}</p>`,
      });
    } catch {
      // The stop is saved either way; the dashboard still shows the help.
    }
  }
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
