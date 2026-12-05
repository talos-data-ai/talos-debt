/**
 * Plans in the product (step 7.7): what each plan may do, changing plan
 * (at once, at the renewal, or an upgrade paid for the days left), a
 * company's own deal, and the limit on active debtors, enforced by the
 * database for every way debts come in. Payments go to a fake provider only.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import pgLib from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { runBilling, type BillingDeps } from '../src/billing/billing.js';
import { setCustomDeal } from '../src/billing/custom.js';
import { FakeGateway } from '../src/billing/gateway.js';
import { changeKind, planIncludes, upgradePrice, type PlanState } from '../src/billing/plans.js';
import { clientPrice, parsePricing } from '../src/billing/pricing.js';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import type { Mail, Mailer } from '../src/login/mailer.js';
import { LocalDiskStorage } from '../src/storage/storage.js';
import { ADMIN_URL, API_URL, CLIENT, fakeId, multipart, OTHER_CLIENT, OWNER, RAHIM_DEBT, RAHIM_DEBTOR, staff, viewer } from './helpers.js';

const WORKER_URL = process.env.TEST_WORKER_DATABASE_URL ?? 'postgres://talos_jobs:talos_jobs_dev@localhost:5432/talos_test';
// Made-up prices: Talos's real prices never go in this public repository.
const PRICES = JSON.stringify({
  vat: 'excluded',
  founding_offer: true,
  tiers: [
    { monthly: '100', yearly: '1000' },
    { monthly: '200', yearly: '2000' },
    { monthly: '300', yearly: '3000' },
  ],
});
const pricing = parsePricing(PRICES);
const owner = { 'x-client-id': CLIENT, 'x-user-id': OWNER };
const DAY = 86_400_000;

class FakeMailer implements Mailer {
  sent: Mail[] = [];
  async send(m: Mail) {
    this.sent.push(m);
  }
}

let app: FastifyInstance;
let pool: pg.Pool;
let worker: pg.Pool;
let admin: pg.Pool;
const gateway = new FakeGateway();
const mailer = new FakeMailer();
let clock = new Date();
let deps: BillingDeps;

const config = loadConfig({
  NODE_ENV: 'test',
  DATABASE_URL: API_URL,
  AUTH_MODE: 'dev',
  PAYMENT_DRIVER: 'fake',
  PRICING_JSON: PRICES,
  MOYASAR_WEBHOOK_SECRET: 'whsec_test_0123456789abcdefghij',
  APP_URL: 'https://app.talos.test',
});

const inject = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object, headers: Record<string, string> = owner) =>
  app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
const client = async (id = CLIENT) => (await admin.query(`SELECT * FROM app.clients WHERE id = $1`, [id])).rows[0];
const setClient = (sql: string, params: unknown[] = [], id = CLIENT) =>
  admin.query(`UPDATE app.clients SET ${sql} WHERE id = $1`, [id, ...params]);
/** The newest charge (the tests move the clock both ways, so not by its time). */
const lastCharge = async () =>
  (await admin.query(`SELECT * FROM app.billing_charges WHERE client_id = $1 ORDER BY xmin::text::bigint DESC LIMIT 1`, [CLIENT])).rows[0];
const audit = async (action: string) =>
  (
    await admin.query(`SELECT details FROM audit.activity_log WHERE client_id = $1 AND action = $2 ORDER BY id DESC LIMIT 1`, [
      CLIENT,
      action,
    ])
  ).rows[0]?.details;

/** A card, the way the browser adds one. */
async function addCard(number: string) {
  const { id } = FakeGateway.tokenFor(number, 12, 2030);
  expect((await inject('POST', '/api/billing/cards', { token: id })).statusCode).toBe(201);
  expect((await inject('POST', '/api/billing/cards/confirm', { token: id })).statusCode).toBe(200);
}

/** A paid month from 15 days ago to 15 days ahead, on this plan. */
async function paidMonth(plan: 'follow_up' | 'legal' | 'najiz', period: 'monthly' | 'yearly' = 'monthly') {
  const start = new Date(clock.getTime() - 15 * DAY);
  const end = new Date(clock.getTime() + 15 * DAY);
  await setClient(
    `plan = $2, billing_period = $3, billing_status = 'active', paid_until = $4, next_plan = NULL, next_billing_period = NULL,
     cancel_at_period_end = false, cancelled_at = NULL, custom_monthly = NULL, custom_yearly = NULL, next_charge_at = NULL`,
    [plan, period, end],
  );
  const card = (await admin.query(`SELECT id FROM app.billing_cards WHERE client_id = $1 AND status = 'active'`, [CLIENT])).rows[0];
  await admin.query(
    `INSERT INTO app.billing_charges (client_id, card_id, reason, plan, billing_period, amount, vat_amount, period_start, period_end, status, finished_at, gateway_payment_id)
     VALUES ($1, $2, 'renewal', $3, $4, '1.00', '0.13', $5, $6, 'paid', $5, 'pay_test_' || gen_random_uuid())`,
    [CLIENT, card.id, plan, period, start, end],
  );
  return { start, end };
}

beforeAll(async () => {
  pool = createPool(API_URL);
  worker = createPool(WORKER_URL);
  admin = new pgLib.Pool({ connectionString: ADMIN_URL });
  await admin.query(
    `INSERT INTO app.clients (id, legal_name, cr_number, owner_name, owner_phone, owner_email, status, plan)
     VALUES ($1, 'Other Plans Client', '0000000066', 'Other', '+966500000266', 'p7@test.example', 'active', 'najiz')`,
    [OTHER_CLIENT],
  );
  await admin.query(
    `INSERT INTO app.users (id, client_id, full_name, email, role) VALUES ('22222222-2222-4222-8222-0000000000ee', $1, 'Viewer', 'viewer7@demo.example', 'viewer')`,
    [CLIENT],
  );
  const storage = new LocalDiskStorage(mkdtempSync(path.join(tmpdir(), 'talos-plans-')));
  app = buildApp(config, pool, { workerPool: worker, gateway, mailer, now: () => clock, pricing, storage });
  await app.ready();
  deps = { pool, workerPool: worker, config, gateway, pricing, mailer, now: () => clock };
  // A trial with a working card, the starting point of most tests.
  await setClient(`billing_status = 'trial', trial_ends_at = now() + interval '10 days', founding_member = false, paid_until = NULL`);
  await addCard('4201320111111010');
});
afterAll(async () => {
  await app?.close();
  await pool?.end();
  await worker?.end();
  await admin?.end();
});
beforeEach(() => {
  clock = new Date();
});

describe('the rules', () => {
  const state = (over: Partial<PlanState> = {}): PlanState => ({
    plan: 'legal',
    billing_period: 'monthly',
    billing_status: 'active',
    paid_until: new Date(Date.UTC(2027, 0, 31)),
    cancel_at_period_end: false,
    custom_monthly: null,
    custom_yearly: null,
    ...over,
  });
  const now = new Date(Date.UTC(2027, 0, 16));

  it('each plan has everything in the plan before it', () => {
    expect(planIncludes('najiz', 'legal')).toBe(true);
    expect(planIncludes('legal', 'legal')).toBe(true);
    expect(planIncludes('follow_up', 'legal')).toBe(false);
    expect(planIncludes('legal', 'najiz')).toBe(false);
  });

  it('says when a change happens', () => {
    expect(changeKind(state(), 'legal', 'monthly', now)).toBe('current');
    expect(changeKind(state(), 'najiz', 'monthly', now)).toBe('upgrade');
    expect(changeKind(state(), 'follow_up', 'monthly', now)).toBe('renewal');
    // A bigger plan starts at once, whatever the period (the terms: "A higher plan starts at once").
    expect(changeKind(state(), 'najiz', 'yearly', now)).toBe('upgrade');
    expect(changeKind(state(), 'legal', 'yearly', now)).toBe('renewal');
    expect(changeKind(state(), 'follow_up', 'yearly', now)).toBe('renewal');
    expect(changeKind(state({ billing_status: 'trial', paid_until: null }), 'najiz', 'yearly', now)).toBe('now');
    expect(changeKind(state({ billing_status: 'unpaid' }), 'follow_up', 'monthly', now)).toBe('now');
    expect(changeKind(state({ paid_until: new Date(now.getTime() - 1) }), 'najiz', 'monthly', now)).toBe('now');
  });

  it('an upgrade costs the difference for the days left, with the tax on it, in halalas', () => {
    const period = { start: new Date(Date.UTC(2027, 0, 1)), end: new Date(Date.UTC(2027, 0, 31)) };
    // 15 of 30 days left: (300 - 200) / 2 = 50.00, tax 7.50.
    expect(upgradePrice(pricing, state(), 'najiz', period, now)).toEqual({ net: '50.00', vat: '7.50', amount: '57.50' });
    // A third of a halala is rounded: 10 of 30 days left of 100.00 is 33.33.
    const later = new Date(Date.UTC(2027, 0, 21));
    expect(upgradePrice(pricing, state(), 'najiz', period, later)).toEqual({ net: '33.33', vat: '5.00', amount: '38.33' });
    // Nothing left, nothing to pay.
    expect(upgradePrice(pricing, state(), 'najiz', period, period.end).amount).toBe('0.00');
  });

  it("a company's own price replaces the plan's", () => {
    const own = { custom_monthly: '899.00', custom_yearly: '8990.00' };
    expect(clientPrice(pricing, own, 'legal', 'monthly')).toEqual({ amount: '1033.85', vat: '134.85', net: '899.00' });
    expect(clientPrice(pricing, { custom_monthly: null, custom_yearly: null }, 'legal', 'monthly').amount).toBe('230.00');
  });
});

describe('the billing page', () => {
  it('shows the plan, the debtors it covers, and every plan with what choosing it would do', async () => {
    await setClient(`plan = 'legal', billing_period = 'monthly', billing_status = 'trial', paid_until = NULL`);
    const res = await inject('GET', '/api/billing');
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b).toMatchObject({ plan: 'legal', debtor_limit: 250, custom_price: false, next_plan: null });
    expect(b.active_debtors).toBeGreaterThan(0);
    expect(b).not.toHaveProperty('custom_monthly');
    expect(b.options).toHaveLength(6);
    expect(b.options.find((o: { plan: string; period: string }) => o.plan === 'legal' && o.period === 'monthly').change).toBe('current');
    expect(b.options.find((o: { plan: string; period: string }) => o.plan === 'najiz' && o.period === 'yearly')).toMatchObject({
      change: 'now',
      price: { amount: '3450.00' },
      due_now: null,
    });
    // Everyone in the company sees the plan and the count, for the screens.
    const me = (await inject('GET', '/api/me', undefined, viewer)).json();
    expect(me.client).toMatchObject({ plan: 'legal', debtor_limit: 250 });
    expect(me.client.active_debtors).toBe(b.active_debtors);
  });

  it('only owners and admins change the plan, and only to a real plan', async () => {
    expect((await inject('POST', '/api/billing/plan', { plan: 'najiz', period: 'monthly' }, staff)).statusCode).toBe(403);
    expect((await inject('POST', '/api/billing/plan', { plan: 'najiz', period: 'monthly' }, viewer)).statusCode).toBe(403);
    expect((await inject('POST', '/api/billing/plan', { plan: 'gold', period: 'monthly' })).statusCode).toBe(400);
    expect((await inject('POST', '/api/billing/plan', { plan: 'najiz', period: 'weekly' })).statusCode).toBe(400);
    expect((await client()).plan).toBe('legal');
  });
});

describe('changing plan', () => {
  it('during the trial: at once, and the first charge is for the new plan', async () => {
    await setClient(
      `plan = 'legal', billing_period = 'monthly', billing_status = 'trial', paid_until = NULL, trial_ends_at = $2, founding_member = false`,
      [new Date(clock.getTime() + 2 * DAY)],
    );
    const res = await inject('POST', '/api/billing/plan', { plan: 'najiz', period: 'yearly' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'changed', when: 'now' });
    expect(await client()).toMatchObject({ plan: 'najiz', billing_period: 'yearly', next_plan: null });
    expect(await audit('billing.plan_changed')).toMatchObject({ from: 'legal', to: 'najiz', when: 'now' });
    // The trial ends: the yearly Najiz price is charged.
    clock = new Date(clock.getTime() + 3 * DAY);
    await runBilling(deps);
    expect(await lastCharge()).toMatchObject({
      reason: 'trial_end',
      plan: 'najiz',
      billing_period: 'yearly',
      amount: '3450.00',
      status: 'paid',
    });
  });

  it('a bigger plan during a paid period: at once, paying the difference for the days left', async () => {
    const { end } = await paidMonth('legal');
    const before = (await inject('GET', '/api/billing')).json();
    const quote = before.options.find((o: { plan: string; period: string }) => o.plan === 'najiz' && o.period === 'monthly');
    expect(quote).toMatchObject({ change: 'upgrade', due_now: { amount: '57.50', vat: '7.50' } });
    const res = await inject('POST', '/api/billing/plan', { plan: 'najiz', period: 'monthly' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'changed', when: 'now' });
    expect(await lastCharge()).toMatchObject({ reason: 'upgrade', plan: 'najiz', amount: '57.50', vat_amount: '7.50', status: 'paid' });
    // The plan changes; the paid period does not.
    const c = await client();
    expect(c).toMatchObject({ plan: 'najiz', billing_status: 'active' });
    expect(c.paid_until.getTime()).toBe(end.getTime());
    expect(
      (await admin.query(`SELECT data FROM app.notifications WHERE client_id = $1 AND data->>'event' = 'plan_changed'`, [CLIENT])).rows[0]
        .data,
    ).toMatchObject({
      event: 'plan_changed',
      plan: 'najiz',
      amount: '57.50',
    });
  });

  it('a bigger plan with another period: the plan now, the period at the renewal', async () => {
    const { end } = await paidMonth('legal');
    const res = await inject('POST', '/api/billing/plan', { plan: 'najiz', period: 'yearly' });
    expect(res.json()).toMatchObject({ status: 'changed', when: 'now' });
    // The difference is for the rest of this month, at the monthly prices.
    expect(await lastCharge()).toMatchObject({
      reason: 'upgrade',
      plan: 'najiz',
      billing_period: 'yearly',
      amount: '57.50',
      status: 'paid',
    });
    expect(await client()).toMatchObject({ plan: 'najiz', billing_period: 'monthly', next_plan: 'najiz', next_billing_period: 'yearly' });
    clock = new Date(end.getTime() + 60_000);
    await runBilling(deps);
    expect(await lastCharge()).toMatchObject({
      reason: 'renewal',
      plan: 'najiz',
      billing_period: 'yearly',
      amount: '3450.00',
      status: 'paid',
    });
    expect(await client()).toMatchObject({ plan: 'najiz', billing_period: 'yearly', next_plan: null });
  });

  it('an upgrade the bank refuses changes nothing: same plan, Talos keeps working', async () => {
    await paidMonth('legal');
    await addCard('4201321234411220'); // declined
    const res = await inject('POST', '/api/billing/plan', { plan: 'najiz', period: 'monthly' });
    expect(res.statusCode).toBe(402);
    expect(res.json().error).toBe('payment_failed');
    expect(await client()).toMatchObject({ plan: 'legal', billing_status: 'active' });
    expect((await admin.query(`SELECT app.client_messaging_block($1) AS b`, [CLIENT])).rows[0].b).not.toBe('payment_needed');
    expect(await lastCharge()).toMatchObject({ reason: 'upgrade', status: 'failed' });
    // And it is never tried again by itself.
    clock = new Date(clock.getTime() + 2 * DAY);
    await runBilling(deps);
    expect(await lastCharge()).toMatchObject({ reason: 'upgrade', status: 'failed' });
    await addCard('4201320111111010');
  });

  it('a smaller plan or another period during a paid period: at the renewal, which is for the new plan', async () => {
    const { end } = await paidMonth('najiz');
    const res = await inject('POST', '/api/billing/plan', { plan: 'follow_up', period: 'monthly' });
    expect(res.json()).toMatchObject({ status: 'changed', when: 'renewal', at: end.toISOString() });
    expect(await client()).toMatchObject({ plan: 'najiz', next_plan: 'follow_up', next_billing_period: 'monthly' });
    expect((await inject('GET', '/api/billing')).json().renewal_price.amount).toBe('115.00');
    // Changed their mind: keep the plan they have.
    expect((await inject('POST', '/api/billing/plan', { plan: 'najiz', period: 'monthly' })).json()).toEqual({ status: 'kept' });
    expect((await client()).next_plan).toBeNull();
    // A smaller plan and another period: also at the renewal.
    expect((await inject('POST', '/api/billing/plan', { plan: 'follow_up', period: 'yearly' })).json().when).toBe('renewal');
    // The period ends: the renewal is the new plan and period.
    clock = new Date(end.getTime() + 60_000);
    await runBilling(deps);
    expect(await lastCharge()).toMatchObject({
      reason: 'renewal',
      plan: 'follow_up',
      billing_period: 'yearly',
      amount: '1150.00',
      status: 'paid',
    });
    expect(await client()).toMatchObject({ plan: 'follow_up', billing_period: 'yearly', next_plan: null });
  });

  it('is refused while the subscription is cancelled, until it is kept', async () => {
    await paidMonth('legal');
    await setClient(`cancel_at_period_end = true`);
    const res = await inject('POST', '/api/billing/plan', { plan: 'najiz', period: 'monthly' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('cancelling');
    await setClient(`cancel_at_period_end = false`);
  });
});

describe("a company's own deal", () => {
  it('Talos sets more debtors and a price of its own; the company then changes plan by asking Talos', async () => {
    await paidMonth('legal');
    await expect(setCustomDeal(worker, { clientId: CLIENT, monthly: '899' })).rejects.toThrow(/both/);
    await expect(setCustomDeal(worker, { clientId: CLIENT, limit: 0 })).rejects.toThrow(/limit/);
    await expect(setCustomDeal(worker, { clientId: CLIENT, monthly: '1,000', yearly: '9000' })).rejects.toThrow(/price/);
    const row = await setCustomDeal(worker, { clientId: CLIENT, limit: 600, monthly: '899', yearly: '8990' });
    expect(row).toMatchObject({ debtor_limit: 600, custom_monthly: '899.00', custom_yearly: '8990.00' });
    expect(await audit('billing.custom_deal')).toEqual({ debtor_limit: 600, monthly: '899.00', yearly: '8990.00' });

    const b = (await inject('GET', '/api/billing')).json();
    expect(b).toMatchObject({ custom_price: true, debtor_limit: 600, options: [], price: { amount: '1033.85' } });
    const res = await inject('POST', '/api/billing/plan', { plan: 'najiz', period: 'monthly' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('custom_plan');
    // The renewal is charged at the company's own price.
    clock = new Date(clock.getTime() + 16 * DAY);
    await runBilling(deps);
    expect(await lastCharge()).toMatchObject({ reason: 'renewal', plan: 'legal', amount: '1033.85', status: 'paid' });

    expect(await setCustomDeal(worker, { clientId: CLIENT, clear: true })).toMatchObject({ debtor_limit: 250, custom_monthly: null });
  });

  it('staff can never set it themselves', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.client_id', $1, true), set_config('app.actor_type', 'user', true)`, [CLIENT]);
      await expect(c.query(`UPDATE app.clients SET debtor_limit = 100000 WHERE id = $1`, [CLIENT])).rejects.toThrow(/only by the system/);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});

describe('what each plan may do', () => {
  it('on Follow-up, the legal file can be read but not acted on; on Legal, filing on Najiz is refused', async () => {
    await setClient(`plan = 'follow_up'`);
    const list = await inject('GET', '/api/legal', undefined, staff);
    expect(list.statusCode).toBe(200);
    const pack = await inject('POST', `/api/legal/${RAHIM_DEBT}/pack`, undefined, staff);
    expect(pack.statusCode).toBe(402);
    expect(pack.json()).toMatchObject({ error: 'plan_needed', plan: 'legal' });
    expect((await inject('PATCH', `/api/legal/${RAHIM_DEBT}/details`, { place_of_writing: 'Jeddah' }, staff)).statusCode).toBe(402);

    await setClient(`plan = 'legal'`);
    const run = await inject('POST', '/api/najiz/runs', { debt_ids: [RAHIM_DEBT] }, staff);
    expect(run.statusCode).toBe(402);
    expect(run.json()).toMatchObject({ error: 'plan_needed', plan: 'najiz' });
    expect((await inject('POST', '/api/najiz/checks', {}, staff)).json().error).toBe('plan_needed');
    // The plan of another company changes nothing here.
    expect((await client(OTHER_CLIENT)).plan).toBe('najiz');
  });

  it('a role check still comes first: a viewer is refused for the role, not the plan', async () => {
    await setClient(`plan = 'follow_up'`);
    expect((await inject('POST', `/api/legal/${RAHIM_DEBT}/pack`, undefined, viewer)).statusCode).toBe(403);
    await setClient(`plan = 'legal'`);
  });
});

describe('the limit on active debtors', () => {
  const active = async () => (await inject('GET', '/api/me', undefined, staff)).json().client.active_debtors as number;
  let n = 0;
  const newDebtor = (debts = [{ amount: 500, reason: 'Motorcycle rent' }]) => {
    n += 1;
    return inject(
      'POST',
      '/api/debtors',
      { id_number: fakeId('2', 7700 + n), full_name: `Plan Courier ${n}`, phones: [`05577700${String(n).padStart(2, '0')}`], debts },
      staff,
    );
  };

  it('a new active debtor above the limit is refused, with the numbers', async () => {
    const count = await active();
    await setClient(`debtor_limit = $2`, [count]);
    const res = await newDebtor();
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'debtor_limit', limit: count, active: count });
    expect(await active()).toBe(count);
  });

  it('a new debt for a debtor already followed still fits, and a finished debt takes no room', async () => {
    const count = await active();
    await setClient(`debtor_limit = $2`, [count]);
    const res = await inject('POST', `/api/debtors/${RAHIM_DEBTOR}/debts`, { amount: 120, reason: 'Helmet not returned' }, staff);
    expect([200, 201]).toContain(res.statusCode);
    // Room for one more.
    await setClient(`debtor_limit = $2`, [count + 1]);
    expect((await newDebtor()).statusCode).toBe(201);
    expect(await active()).toBe(count + 1);
    expect((await newDebtor()).statusCode).toBe(409);
  });

  it('an import that does not fit saves nothing', async () => {
    const count = await active();
    await setClient(`debtor_limit = $2`, [count + 1]);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Debts');
    ws.addRow(['ID number', 'Full name', 'Phone 1', 'Amount', 'Reason']);
    ws.addRow([fakeId('2', 7801), 'Import Plan A', '0557780001', 300, 'Vehicle rent']);
    ws.addRow([fakeId('2', 7802), 'Import Plan B', '0557780002', 300, 'Vehicle rent']);
    const body = multipart({}, { name: 'debts.xlsx', bytes: Buffer.from((await wb.xlsx.writeBuffer()) as ArrayBuffer) });
    const up = await app.inject({ method: 'POST', url: '/api/imports', headers: { ...staff, ...body.headers }, payload: body.payload });
    expect(up.statusCode, up.body).toBe(201);
    expect(up.json().import.errors).toEqual([]);
    const res = await app.inject({ method: 'POST', url: `/api/imports/${up.json().import.id}/confirm`, headers: staff });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'debtor_limit', adding: 2 });
    expect(await active()).toBe(count);
    expect(Number((await admin.query(`SELECT count(*) FROM app.debtors WHERE full_name LIKE 'Import Plan%'`)).rows[0].count)).toBe(0);
    await setClient(`debtor_limit = 250`);
  });
});
