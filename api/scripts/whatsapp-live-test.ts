/**
 * The first real WhatsApp test (step 1.9), in one command, on a developer's
 * computer with the development database:
 *
 *   npm run whatsapp:live                 (sample debtor Rahim, debt DBT-2026-0003)
 *   npm run whatsapp:live -- --debt <id>  (another debt of the sample company)
 *
 * It:
 *   1. checks the settings in api/.env and that Meta accepts the token,
 *   2. starts the API on this computer,
 *   3. opens a public address to it (a Cloudflare quick tunnel, no account),
 *   4. points the Meta app's WhatsApp webhook at that address (and checks it),
 *   5. opens the sample company's working hours for the test (put back at the end),
 *   6. sends a real reminder through Talos to WHATSAPP_DEV_REDIRECT_TO (your phone),
 *   7. shows every message you write back, the assistant's answer and what it did,
 *      until you press Ctrl+C.
 *
 * Development only: it refuses production, and every message goes to your own
 * number (WHATSAPP_DEV_REDIRECT_TO), never to a debtor. The data is the fake
 * sample data, so the free Gemini tier is allowed. Nothing secret is printed.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { assertRlsEnforced, assertWorkerRole, createPool, withTenant } from '../src/db.js';
import { createStorage } from '../src/storage/storage.js';

const CLIENT = '11111111-1111-4111-8111-111111111111'; // the sample company (dev/seed.sql)
const STAFF = '22222222-2222-4222-8222-000000000002';
const OWNER = '22222222-2222-4222-8222-000000000001';
const DEFAULT_DEBT = '66666666-6666-4666-8666-000000000003'; // Rahim Uddin Demo, English

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const debtId = arg('debt') ?? DEFAULT_DEBT;
const say = (s = '') => console.log(s);
const step = (n: number, s: string) => say(`\n${n}. ${s}`);
const stop = (why: string): never => {
  console.error(`\nStopped: ${why}`);
  process.exit(1);
};

// ------------------------------------------------------------------ 1. settings
step(1, 'Checking the settings in api/.env');
const config = loadConfig();
if (config.NODE_ENV === 'production') stop('this test is for development only.');
if (config.AUTH_MODE !== 'dev') stop('set AUTH_MODE=dev in api/.env for this test.');
const need: Array<[string, unknown]> = [
  ['WHATSAPP_TOKEN', config.WHATSAPP_TOKEN],
  ['WHATSAPP_PHONE_NUMBER_ID', config.WHATSAPP_PHONE_NUMBER_ID],
  ['WHATSAPP_APP_SECRET', config.WHATSAPP_APP_SECRET],
  ['WHATSAPP_VERIFY_TOKEN', config.WHATSAPP_VERIFY_TOKEN],
  ['WHATSAPP_DEV_REDIRECT_TO', config.WHATSAPP_DEV_REDIRECT_TO],
  ['WORKER_DATABASE_URL', config.WORKER_DATABASE_URL],
  ['META_APP_ID', config.META_APP_ID],
  ['AI_API_KEY', config.AI_API_KEY],
];
const missing = need.filter(([, v]) => !v).map(([k]) => k);
if (config.AI_PROVIDER === 'none') missing.push('AI_PROVIDER=gemini');
if (missing.length) stop(`fill these in api/.env first: ${missing.join(', ')} (see README, "The first real WhatsApp test").`);

const graph = `https://graph.facebook.com/${config.WHATSAPP_API_VERSION}`;
async function meta(path: string, init: RequestInit & { token: string }) {
  const res = await fetch(`${graph}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${init.token}`, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!res) return { ok: false, data: { error: { message: 'Meta could not be reached: check the internet connection' } } as Record<string, unknown> & { error?: { message?: string; code?: number } } };
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: { message?: string; code?: number } };
  return { ok: res.ok, data };
}

const appToken = `${config.META_APP_ID}|${config.WHATSAPP_APP_SECRET}`;

const number = await meta(`/${config.WHATSAPP_PHONE_NUMBER_ID}?fields=display_phone_number,verified_name`, { token: config.WHATSAPP_TOKEN! });
if (!number.ok) {
  const e = number.data.error;
  stop(
    e?.code === 190
      ? 'Meta says WHATSAPP_TOKEN is wrong or has expired. Make a new one in Meta, WhatsApp, API Setup.'
      : `Meta refused the token or the phone number id: ${e?.message ?? 'no reason given'}`,
  );
}
say(`   Meta: OK, sending from ${String(number.data.display_phone_number)} (${String(number.data.verified_name)}).`);
// The token must belong to META_APP_ID, and WHATSAPP_APP_SECRET must be that app's secret
// (Talos checks every incoming message with it). Say exactly which one is wrong.
const own = await meta(`/debug_token?input_token=${encodeURIComponent(config.WHATSAPP_TOKEN!)}`, { token: config.WHATSAPP_TOKEN! });
const tokenInfo = own.data.data as { app_id?: string; scopes?: string[] } | undefined;
const tokenApp = tokenInfo?.app_id;
const scopesGiven = tokenInfo?.scopes ?? [];
const scopesMissing = ['whatsapp_business_messaging', 'whatsapp_business_management'].filter((p) => !scopesGiven.includes(p));
if (tokenInfo?.scopes && scopesMissing.length) {
  stop(
    `WHATSAPP_TOKEN is missing the permission ${scopesMissing.join(' and ')}, so Meta will refuse to send (error 131005). ` +
      'Make a new token in Meta, WhatsApp, API Setup ("Generate access token"), and allow everything it asks for.',
  );
}
if (tokenApp && tokenApp !== config.META_APP_ID) {
  stop(`META_APP_ID is ${config.META_APP_ID}, but WHATSAPP_TOKEN belongs to app ${tokenApp}. Copy the App ID of that app (App settings, Basic).`);
}
const metaApp = await meta(`/${config.META_APP_ID}?fields=name`, { token: appToken });
if (!metaApp.ok) {
  stop(
    `Meta refused META_APP_ID with WHATSAPP_APP_SECRET (${metaApp.data.error?.message ?? 'no reason given'}). ` +
      'Copy both again from App settings, Basic, of the same app: no spaces or quotes; if the secret was reset, use the new one.',
  );
}
say(`   App: ${String(metaApp.data.name)}, and its secret matches.`);

// ------------------------------------------------------------------ 2. the API
step(2, 'Starting Talos on this computer');
const pool = createPool(config.DATABASE_URL);
const workerPool = createPool(config.WORKER_DATABASE_URL!);
try {
  await assertRlsEnforced(pool);
  await assertWorkerRole(workerPool);
} catch (e) {
  stop(`the development database does not answer (${(e as Error).message}). Run docker compose up -d and ./scripts/db-reset.sh first.`);
}
const storage = await createStorage(config);
// Only warnings and errors from the server, so the conversation stays easy to read.
const app = buildApp({ ...config, HOST: '127.0.0.1', LOG_LEVEL: 'warn' }, pool, { workerPool, storage });
await app.listen({ port: config.PORT, host: '127.0.0.1' });
say(`   Talos is running on http://localhost:${config.PORT}.`);

const debt = (
  await withTenant(pool, { clientId: CLIENT, userId: STAFF, actorType: 'user' }, (db) =>
    db.query<{ ref_code: string; debtor_id: string; full_name: string; preferred_language: string; status: string }>(
      `SELECT d.ref_code, d.debtor_id, p.full_name, p.preferred_language, d.status
         FROM app.debts d JOIN app.debtors p ON p.id = d.debtor_id WHERE d.id = $1`,
      [debtId],
    ),
  )
).rows[0];
if (!debt) stop(`no debt ${debtId} in the sample company. Run ./scripts/db-reset.sh for fresh sample data.`);

// ------------------------------------------------------------------ cleaning up, whatever happens
let tunnel: ChildProcess | undefined;
let savedHours: { start: string; end: string; days: number[] } | undefined;
let finishing = false;
async function finish(code: number) {
  if (finishing) return;
  finishing = true;
  say('\nFinishing...');
  if (savedHours) {
    const h = savedHours;
    await withTenant(pool, { clientId: CLIENT, userId: OWNER, actorType: 'user' }, (db) =>
      db.query(`UPDATE app.follow_up_rules SET working_hours_start = $1, working_hours_end = $2, working_days = $3`, [h.start, h.end, h.days]),
    ).catch(() => say('   Could not put the working hours back: set them again in Settings.'));
    say(`   Working hours put back (${h.start.slice(0, 5)} to ${h.end.slice(0, 5)}).`);
  }
  tunnel?.kill();
  await app.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await workerPool.end().catch(() => undefined);
  say("   Done. Meta's webhook still points at the old public address: run this again next time, it sets a new one.");
  process.exit(code);
}
process.on('SIGINT', () => void finish(0));
process.on('SIGTERM', () => void finish(0));
const fail = async (why: string) => {
  console.error(`\nStopped: ${why}`);
  await finish(1);
};

// ------------------------------------------------------------------ 3. the public address
step(3, 'Opening a public address (Cloudflare quick tunnel; the first time it downloads cloudflared)');
// Wait for both the address and a live connection to Cloudflare.
const publicUrl = await new Promise<string | null>((resolve) => {
  tunnel = spawn('npx', ['--yes', 'cloudflared@0.9.0', 'tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${config.PORT}`], {
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let url: string | null = null;
  let connected = false;
  const timer = setTimeout(() => resolve(connected ? url : null), 120_000);
  const look = (chunk: Buffer) => {
    const text = chunk.toString();
    url ??= /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text)?.[0] ?? null;
    connected ||= /Registered tunnel connection/i.test(text);
    if (url && connected) {
      clearTimeout(timer);
      resolve(url);
    }
  };
  tunnel.stdout?.on('data', look);
  tunnel.stderr?.on('data', look);
  tunnel.on('exit', () => resolve(null));
});
if (!publicUrl) await fail('the tunnel did not start. Check the internet connection and try again.');
say(`   Public address: ${publicUrl}`);
// A brand-new address can take a few minutes to be found from this computer (Windows remembers
// for a while that the name did not exist a moment ago). Meta finds it sooner, so this check
// only informs; Meta's own check in step 4 is the one that counts.
let seenHere = false;
for (let i = 0; i < 5 && !seenHere; i++) {
  seenHere = await fetch(`${publicUrl}/health`, { signal: AbortSignal.timeout(5_000) })
    .then((r) => r.ok)
    .catch(() => false);
  if (!seenHere) await new Promise((r) => setTimeout(r, 2_000));
}
say(seenHere ? '   It answers.' : '   This computer cannot open it yet (normal for a few minutes on Windows); asking Meta to check it.');

// ------------------------------------------------------------------ 4. Meta's webhook
step(4, "Pointing the Meta app's WhatsApp webhook at Talos");
const callback = `${publicUrl}/webhooks/whatsapp`;
// Meta checks the address at once; a new address may need a little time, so try for about 2 minutes.
let sub: Awaited<ReturnType<typeof meta>> = { ok: false, data: {} };
for (let i = 0; i < 12; i++) {
  sub = await meta(`/${config.META_APP_ID}/subscriptions`, {
    token: appToken,
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      object: 'whatsapp_business_account',
      callback_url: callback,
      verify_token: config.WHATSAPP_VERIFY_TOKEN!,
      fields: 'messages',
      include_values: 'true',
    }).toString(),
  });
  const why = sub.data.error?.message ?? '';
  if (sub.ok || !/callback|verif|url|reach|respon/i.test(why)) break;
  if (i === 0) say('   Meta cannot reach the new address yet; trying again every 10 seconds...');
  await new Promise((r) => setTimeout(r, 10_000));
}
if (!sub.ok) await fail(`Meta did not accept the webhook: ${sub.data.error?.message ?? 'no reason given'}. Check META_APP_ID, WHATSAPP_APP_SECRET and WHATSAPP_VERIFY_TOKEN, or run this again.`);
say(`   Meta checked ${callback} and will send replies there.`);

// The WhatsApp account must also send its events to this app (usually already true for the test number).
const info = await meta(`/debug_token?input_token=${encodeURIComponent(config.WHATSAPP_TOKEN!)}`, { token: appToken });
const scopes = ((info.data.data as { granular_scopes?: Array<{ scope: string; target_ids?: string[] }> } | undefined)?.granular_scopes ?? []);
const waba = scopes.find((s) => s.scope === 'whatsapp_business_management')?.target_ids?.[0];
if (waba) {
  const linked = await meta(`/${waba}/subscribed_apps`, { token: config.WHATSAPP_TOKEN!, method: 'POST' });
  say(linked.ok ? '   The WhatsApp account sends its messages to this app.' : `   Note: could not link the WhatsApp account to the app (${linked.data.error?.message ?? 'no reason'}). If no reply arrives, open Meta, WhatsApp, Configuration.`);
}

// ------------------------------------------------------------------ 5. working hours
step(5, 'Opening the sample company\'s working hours for this test');
const rules = (
  await withTenant(pool, { clientId: CLIENT, userId: OWNER, actorType: 'user' }, (db) =>
    db.query<{ start: string; end: string; days: number[]; block: string | null }>(
      `SELECT working_hours_start::text AS start, working_hours_end::text AS end, working_days AS days,
              app.client_messaging_block(app.current_client_id()) AS block
         FROM app.follow_up_rules`,
    ),
  )
).rows[0];
if (!rules) await fail('the sample company has no follow-up rules. Run ./scripts/db-reset.sh.');
if (rules!.block) await fail(`the sample company may not send messages now (${rules!.block}). Run ./scripts/db-reset.sh for fresh sample data.`);
savedHours = { start: rules!.start, end: rules!.end, days: rules!.days };
await withTenant(pool, { clientId: CLIENT, userId: OWNER, actorType: 'user' }, (db) =>
  db.query(`UPDATE app.follow_up_rules SET working_hours_start = '00:00', working_hours_end = '23:59', working_days = '{0,1,2,3,4,5,6}'`),
);
say('   Every day, 00:00 to 23:59, until this test ends.');

// ------------------------------------------------------------------ 6. the reminder
step(6, `Sending a real reminder for ${debt!.ref_code} (${debt!.full_name}) to ${config.WHATSAPP_DEV_REDIRECT_TO}`);
const startedAt = new Date();
const sent = await app.inject({
  method: 'POST',
  url: `/api/debts/${debtId}/send-reminder`,
  headers: { 'x-client-id': CLIENT, 'x-user-id': STAFF, 'content-type': 'application/json' },
  payload: { purpose: 'follow_up' },
});
const sentBody = sent.json() as { status?: string; error?: string; message?: string; errorMessage?: string };
if (sent.statusCode !== 200) await fail(`Talos did not send it (${sentBody.error ?? sent.statusCode}): ${sentBody.message ?? sentBody.errorMessage ?? sent.body}`);
say(`   Sent (${sentBody.status}). Check WhatsApp on your phone.`);
if (config.WHATSAPP_DEV_TEMPLATE) say(`   Until Talos's own templates are approved, the reminder is Meta's test message (${config.WHATSAPP_DEV_TEMPLATE}).`);

// ------------------------------------------------------------------ 7. the conversation
step(7, `Now answer it on WhatsApp, for example "I can pay on Thursday" or "the amount is wrong".`);
say(`   The assistant answers as ${debt!.full_name}'s company, in his language (${debt!.preferred_language}).`);
say('   Every message and answer shows here. Press Ctrl+C to finish.\n');

const seen = new Set<string>();
const line = (who: string, text: string) => say(`   ${who.padEnd(10)} ${text.replace(/\s+/g, ' ').trim()}`);
setInterval(() => {
  void withTenant(pool, { clientId: CLIENT, actorType: 'system' }, async (db) => {
    const msgs = (
      await db.query<{ id: string; direction: string; body: string | null; status: string; created_at: Date }>(
        `SELECT id, direction, body, status, created_at FROM app.messages
          WHERE debtor_id = $1 AND created_at >= $2 ORDER BY created_at`,
        [debt!.debtor_id, startedAt],
      )
    ).rows;
    for (const m of msgs) {
      if (seen.has(m.id) || (m.direction === 'outbound' && m.status === 'queued')) continue;
      seen.add(m.id);
      if (m.direction === 'inbound') {
        line('You:', m.body ?? '(a file)');
      } else if (seen.size > 1) {
        line('Talos:', `${m.body ?? '(template)'}  [${m.status}]`);
        const run = (
          await db.query<{ output: { decision?: { intent?: string }; problem?: string | null } | null; needs_human: boolean }>(
            `SELECT output, needs_human FROM ai.agent_runs WHERE debtor_id = $1 AND purpose = 'reply' ORDER BY id DESC LIMIT 1`,
            [debt!.debtor_id],
          )
        ).rows[0];
        const state = (await db.query<{ status: string }>(`SELECT status FROM app.debts WHERE id = $1`, [debtId])).rows[0];
        const intent = run?.output?.decision?.intent?.replace(/_/g, ' ') ?? 'unknown';
        const problem = run?.output?.problem ? `; the AI's own reply was refused (${run.output.problem}), so the safe reply went out` : '';
        say(`   ${''.padEnd(10)} understood: ${intent}${run?.needs_human ? ', flagged for staff' : ''}${problem}; debt now: ${state?.status}\n`);
      }
    }
  }).catch((e: Error) => say(`   (could not read the conversation: ${e.message})`));
}, 2_000);
