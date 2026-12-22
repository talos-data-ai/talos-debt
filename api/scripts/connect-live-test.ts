/**
 * The first real "Connect WhatsApp" (step 1.16), in one command, on a developer's
 * computer with the development database: a new company signs up, connects its own
 * number in Meta's window, and messages another phone.
 *
 *   npm run connect:live -- --to +9665XXXXXXXX
 *
 * It:
 *   1. checks the settings in api/.env,
 *   2. builds the dashboard,
 *   3. opens one public https address for the dashboard and the API (Meta's window
 *      only opens on https), and starts Talos with the real Meta connect turned on,
 *   4. points the Meta app's webhook at it,
 *   5. says which address to allow in Meta, and what to do in the dashboard,
 *   6. shows what happens (number, templates, messages) until you press Ctrl+C.
 *
 * Development only. Every message still goes to one phone, the one given with --to
 * (or WHATSAPP_DEV_REDIRECT_TO), whatever number the debtor has. Nothing secret is printed.
 */
import 'dotenv/config';
import { spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { assertRlsEnforced, assertWorkerRole, createPool } from '../src/db.js';
import { createStorage } from '../src/storage/storage.js';
import { answersHere, graphCaller, openTunnel, pointWebhook } from './live.js';

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIR = path.resolve(API_DIR, '../web');
const DIST = path.join(WEB_DIR, 'dist');
const say = (s = '') => console.log(s);
const step = (n: number, s: string) => say(`\n${n}. ${s}`);
const stop = (why: string): never => {
  console.error(`\nStopped: ${why}`);
  process.exit(1);
};

// ------------------------------------------------------------------ 1. settings
step(1, 'Checking the settings in api/.env');
if (process.env.NODE_ENV === 'production') stop('this test is for development only.');
const toArg = process.argv.indexOf('--to');
const to = (toArg > 0 ? process.argv[toArg + 1] : process.env.WHATSAPP_DEV_REDIRECT_TO)?.replace(/[\s-]/g, '');
if (!to || !/^\+[1-9][0-9]{7,14}$/.test(to)) {
  stop('say which phone receives the messages, with the country code: npm run connect:live -- --to +9665XXXXXXXX');
}
const missing = ['META_APP_ID', 'META_CONFIG_ID', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN', 'WORKER_DATABASE_URL', 'AI_PROVIDER', 'AI_API_KEY']
  .filter((k) => !process.env[k]?.trim() || (k === 'AI_PROVIDER' && process.env[k] === 'none'));
if (missing.length) stop(`fill these in api/.env first: ${missing.join(', ')}.`);
// Seals the company's token. It must stay the same between runs, so it is kept in api/.env (ignored by git).
if (!process.env.WHATSAPP_TOKEN_KEY?.trim()) {
  const file = path.join(API_DIR, '.env');
  const key = randomBytes(32).toString('base64');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const line = /^[ \t]*WHATSAPP_TOKEN_KEY[ \t]*=.*$/m;
  writeFileSync(file, line.test(text) ? text.replace(line, () => `WHATSAPP_TOKEN_KEY=${key}`) : `${text}${text && !text.endsWith('\n') ? '\n' : ''}WHATSAPP_TOKEN_KEY=${key}\n`);
  process.env.WHATSAPP_TOKEN_KEY = key;
  say('   WHATSAPP_TOKEN_KEY was empty: a new one is now in api/.env. Keep it, connected numbers need it.');
}
/** Talos as a real client has it: the company's own number and its own templates, not the test ones. */
const settings = (appUrl: string) =>
  loadConfig({
    ...process.env,
    APP_URL: appUrl,
    WHATSAPP_CONNECT: 'meta',
    WHATSAPP_PHONE_NUMBER_ID: '',
    WHATSAPP_DEV_TEMPLATE: '',
    WHATSAPP_DEV_REDIRECT_TO: to,
    LOG_LEVEL: 'warn',
  });
const first = settings('http://localhost:5173');
const meta = graphCaller(first.WHATSAPP_API_VERSION);
const appCheck = await meta(`/${first.META_APP_ID}?fields=name`, { token: `${first.META_APP_ID}|${first.WHATSAPP_APP_SECRET}` });
if (!appCheck.ok) stop(`Meta refused META_APP_ID with WHATSAPP_APP_SECRET (${appCheck.data.error?.message ?? 'no reason given'}).`);
say(`   Meta app: ${String(appCheck.data.name)}. Every message will go to ${to}.`);

const pool = createPool(first.DATABASE_URL);
const workerPool = createPool(first.WORKER_DATABASE_URL!);
try {
  await assertRlsEnforced(pool);
  await assertWorkerRole(workerPool);
} catch (e) {
  stop(`the development database does not answer (${(e as Error).message}). Run docker compose up -d and ./scripts/db-reset.sh first.`);
}

// ------------------------------------------------------------------ 2. the dashboard
step(2, 'Building the dashboard (about a minute)');
if (!existsSync(path.join(WEB_DIR, 'node_modules'))) stop('run npm install in the web folder first.');
const built = spawnSync('npx', ['vite', 'build', '--logLevel', 'error'], { cwd: WEB_DIR, shell: process.platform === 'win32', stdio: 'inherit' });
if (built.status !== 0 || !existsSync(path.join(DIST, 'index.html'))) stop('the dashboard did not build (see above).');
say('   Built.');

// ------------------------------------------------------------------ 3. one public address
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
/** /api, /webhooks and /health go to the API; everything else is the dashboard. */
const front = http.createServer((req, res) => {
  const url = req.url ?? '/';
  if (/^\/(api|webhooks|health)(\/|\?|$)/.test(url)) {
    const up = http.request({ host: '127.0.0.1', port: first.PORT, method: req.method, path: url, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(up);
    return;
  }
  let file = path.join(DIST, 'index.html');
  try {
    const asked = path.resolve(DIST, `.${decodeURIComponent(url.split('?')[0]!)}`);
    if (asked.startsWith(DIST + path.sep) && statSync(asked).isFile()) file = asked;
  } catch {
    // Not a file: a page of the dashboard, so index.html.
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
});

let app: ReturnType<typeof buildApp> | undefined;
let tunnel: ChildProcess | undefined;
let finishing = false;
async function finish(code: number) {
  if (finishing) return;
  finishing = true;
  say('\nFinishing...');
  tunnel?.kill();
  front.close();
  await app?.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
  await workerPool.end().catch(() => undefined);
  say('   Done. The company and its number stay in the development database until ./scripts/db-reset.sh.');
  process.exit(code);
}
process.on('SIGINT', () => void finish(0));
process.on('SIGTERM', () => void finish(0));
const fail = async (why: string) => {
  console.error(`\nStopped: ${why}`);
  await finish(1);
};

step(3, 'Opening a public address and starting Talos');
const FRONT_PORT = first.PORT + 1;
await new Promise<void>((resolve) => {
  front.once('error', (e: NodeJS.ErrnoException) => stop(e.code === 'EADDRINUSE' ? `port ${FRONT_PORT} is in use. Close the other Talos terminals first.` : e.message));
  front.listen(FRONT_PORT, '127.0.0.1', resolve);
});
const opened = await openTunnel(FRONT_PORT);
tunnel = opened.process;
if (!opened.url) await fail('the tunnel did not start. Check the internet connection and try again.');
const publicUrl = opened.url!;
const config = settings(publicUrl);
app = buildApp({ ...config, HOST: '127.0.0.1' }, pool, { workerPool, storage: await createStorage(config) });
await app.listen({ port: config.PORT, host: '127.0.0.1' }).catch((e: NodeJS.ErrnoException) =>
  fail(e.code === 'EADDRINUSE' ? `port ${config.PORT} is in use. Close the other Talos terminals (whatsapp:live, npm run dev in api) first.` : e.message),
);
say(`   Talos is at ${publicUrl}`);

// ------------------------------------------------------------------ 4. Meta's webhook
step(4, "Pointing the Meta app's WhatsApp webhook at Talos");
const sub = await pointWebhook(meta, {
  appId: config.META_APP_ID!, appSecret: config.WHATSAPP_APP_SECRET!, verifyToken: config.WHATSAPP_VERIFY_TOKEN!,
  callback: `${publicUrl}/webhooks/whatsapp`,
  fields: ['messages', 'message_template_status_update', 'phone_number_name_update', 'phone_number_quality_update', 'account_update'],
  say,
});
if (!sub.ok) await fail(`Meta did not accept the webhook: ${sub.data.error?.message ?? 'no reason given'}. Run this again.`);
say('   Meta checked the address and will send messages and approvals there.');
if (!(await answersHere(publicUrl, 5))) {
  say('   This computer cannot open the address yet. If the browser cannot either, wait 2 minutes or run: ipconfig /flushdns');
}

// ------------------------------------------------------------------ 5. what to do
step(5, 'Allow this address in Meta (needed once for each new address, only to connect a number)');
say('   developers.facebook.com, your app, Facebook Login for Business, Settings:');
say(`     Valid OAuth redirect URIs:              ${publicUrl}/`);
say(`     Allowed domains for the JavaScript SDK: ${publicUrl}/`);
say('     Login with the JavaScript SDK: Yes. Then Save changes.');
step(6, `Now open ${publicUrl}/signup`);
say('   Create a company, finish its setup, and press Connect WhatsApp with the new number.');
say(`   Add a debtor whose mobile is ${to}. From that phone, write to the company's new number:`);
say('   the assistant answers at once. A reminder needs Meta to approve the templates, and the\n   company\'s working hours (Settings, Follow-up rules).');
say('   Everything that happens shows here. Press Ctrl+C to finish.\n');

// ------------------------------------------------------------------ 6. what happens
const shown = new Map<string, string>();
// Meta gives message times in whole seconds, so look a little back.
const since = new Date(Date.now() - 5_000);
/** Shows a line the first time, and again only when its state changes. */
const show = (key: string, state: string, text: string) => {
  if (shown.get(key) === state) return;
  shown.set(key, state);
  say(`   ${text}`);
};
let watching = false;
setInterval(() => {
  if (watching || finishing) return;
  watching = true;
  void (async () => {
    const numbers = await workerPool.query<{ id: string; company: string; display_phone: string; status: string; name_status: string; last_error: string | null }>(
      `SELECT n.id, coalesce(c.trade_name, c.legal_name) AS company, n.display_phone, n.status, n.name_status, n.last_error
         FROM app.sender_numbers n JOIN app.clients c ON c.id = n.client_id WHERE n.status <> 'disabled'`,
    );
    for (const n of numbers.rows) {
      show(n.id, `${n.status}/${n.name_status}/${n.last_error}`, `Number      ${n.company}: ${n.display_phone} is ${n.status}; name ${n.name_status}${n.last_error ? `. Meta said: ${n.last_error}` : ''}`);
    }
    const templates = await workerPool.query<{ id: string; name: string; language: string; status: string; reason: string | null }>(
      `SELECT t.id, t.meta_template_name AS name, t.language, t.approval_status AS status, t.status_reason AS reason
         FROM app.message_templates t JOIN app.sender_numbers n ON n.client_id = t.client_id AND n.status <> 'disabled'
        ORDER BY t.meta_template_name, t.language`,
    );
    for (const t of templates.rows) {
      show(t.id, `${t.status}/${t.reason}`, `Template    ${t.name} (${t.language}): ${t.status}${t.reason ? `. Meta said: ${t.reason}` : ''}`);
    }
    const messages = await workerPool.query<{ id: string; company: string; direction: string; body: string | null; status: string; error_code: string | null }>(
      `SELECT m.id, coalesce(c.trade_name, c.legal_name) AS company, m.direction, m.body, m.status, m.error_code
         FROM app.messages m JOIN app.clients c ON c.id = m.client_id WHERE m.created_at >= $1 AND m.status <> 'queued' ORDER BY m.created_at`,
      [since],
    );
    for (const m of messages.rows) {
      const text = (m.body ?? '(a file)').replace(/\s+/g, ' ').trim();
      show(m.id, m.status, m.direction === 'inbound' ? `The person  ${text}` : `${m.company}  ${text}  [${m.status}${m.error_code ? ` ${m.error_code}` : ''}]`);
    }
    // A message Talos could not place: said once, so it is not a silence.
    const lost = await workerPool.query<{ id: string }>(
      `SELECT id::text AS id FROM app.webhook_events WHERE received_at >= $1 AND error = 'unknown_sender'`,
      [since],
    );
    for (const e of lost.rows) show(`e${e.id}`, 'x', `A message came in from a phone that is not a debtor's yet. Add the debtor with that mobile, then write again.`);
  })()
    .catch((e: Error) => show('watch', e.message, `(could not read what happened: ${e.message})`))
    .finally(() => {
      watching = false;
    });
}, 2_000);
