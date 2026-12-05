/**
 * Plans in the product (step 7.7).
 *
 * Each plan has everything in the plan before it (web/src/lib/plans.ts and the
 * website list what each includes):
 *   follow_up  WhatsApp follow-up, the dashboard and the daily summary
 *   legal      + the legal file: Najiz readiness, the filing pack, approval
 *                and case status by hand
 *   najiz      + filing on Najiz by Talos and status checks on Najiz
 *
 * Every plan covers `debtor_limit` active debtors (250; more for a company
 * with its own price). The database refuses a new active debtor above the
 * limit (0020, error TLLIM); a company above it keeps following the debtors
 * it has.
 *
 * Changing plans:
 *   - with no paid period running (trial, unpaid, ended): at once, and the
 *     next charge is for the new plan;
 *   - during a paid period, a bigger plan: at once, for the rest of the
 *     period, paying only the difference for the days left (another period
 *     chosen with it starts at the renewal);
 *   - during a paid period, a smaller plan or only another period: when the
 *     period ends, and the renewal is for the new plan;
 *   This is what the terms of use say (site/src/legal.ts): "A higher plan
 *   starts at once; a lower plan starts at the next period."
 *   - a company with its own price changes plan by asking Talos.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { withTenant } from '../db.js';
import { tenantOf } from '../auth.js';
import {
  clientPrice,
  fromHalalas,
  PLANS,
  priceFor,
  toHalalas,
  vatOn,
  type Period,
  type Plan,
  type Price,
  type Pricing,
} from './pricing.js';

export const PLAN_RANK: Record<Plan, number> = { follow_up: 0, legal: 1, najiz: 2 };

export const planIncludes = (have: Plan, needed: Plan) => PLAN_RANK[have] >= PLAN_RANK[needed];

/** Below this, an upgrade for the few days left is not worth a card payment: it is free. */
export const MIN_CHARGE_HALALAS = 100n;

/** A route only for companies on this plan or a bigger one. 402 with the plan needed otherwise. */
export function requirePlan(pool: pg.Pool, needed: Plan) {
  return async function check(req: FastifyRequest, reply: FastifyReply) {
    if (!req.user) return;
    const plan = await withTenant(
      pool,
      tenantOf(req.user),
      async (db) => (await db.query<{ plan: Plan }>(`SELECT plan FROM app.clients WHERE id = app.current_client_id()`)).rows[0]?.plan,
    );
    if (!plan || !planIncludes(plan, needed)) {
      return reply
        .code(402)
        .send({ error: 'plan_needed', plan: needed, message: `This is part of the ${needed === 'legal' ? 'Legal' : 'Najiz'} plan` });
    }
  };
}

export interface DebtorLimit {
  limit: number;
  count: number;
  adding: number;
}

/** The database's refusal of a debtor above the plan's limit (0020), or null for any other error. */
export function debtorLimitFrom(err: unknown): DebtorLimit | null {
  const e = err as { code?: string; detail?: string };
  if (e?.code !== 'TLLIM') return null;
  try {
    const d = JSON.parse(e.detail ?? '{}') as Partial<DebtorLimit>;
    return { limit: Number(d.limit), count: Number(d.count), adding: Number(d.adding) };
  } catch {
    return { limit: 0, count: 0, adding: 0 };
  }
}

/** The 409 body for a debtor above the plan's limit. */
export const debtorLimitBody = (l: DebtorLimit) => ({
  error: 'debtor_limit',
  message: `Your plan covers ${l.limit} active debtors. Ask Talos to cover more, or close debts that are finished.`,
  limit: l.limit,
  active: l.count - l.adding,
});

export interface PlanState {
  plan: Plan;
  billing_period: Period;
  billing_status: 'trial' | 'active' | 'unpaid' | 'cancelled';
  paid_until: Date | null;
  cancel_at_period_end: boolean;
  custom_monthly: string | null;
  custom_yearly: string | null;
}

/** A paid period is running now. */
export const inPaidPeriod = (c: PlanState, now: Date) => c.billing_status === 'active' && c.paid_until !== null && c.paid_until > now;

export type ChangeKind = 'current' | 'now' | 'upgrade' | 'renewal';

/** When a change to this plan and period would happen. */
export function changeKind(c: PlanState, plan: Plan, period: Period, now: Date): ChangeKind {
  if (plan === c.plan && period === c.billing_period) return 'current';
  if (!inPaidPeriod(c, now)) return 'now';
  if (PLAN_RANK[plan] > PLAN_RANK[c.plan]) return 'upgrade';
  return 'renewal';
}

/**
 * What moving to a bigger plan costs for the days left of the paid period:
 * the difference of the net prices, for the share of the period left, then
 * the tax on that (in halalas, never a JavaScript number for money).
 */
export function upgradePrice(pricing: Pricing, c: PlanState, plan: Plan, period: { start: Date; end: Date }, now: Date): Price {
  const from = toHalalas(priceFor(pricing, c.plan, c.billing_period).net);
  const to = toHalalas(priceFor(pricing, plan, c.billing_period).net);
  const total = BigInt(Math.max(1, period.end.getTime() - period.start.getTime()));
  const left = BigInt(Math.max(0, Math.min(period.end.getTime(), c.paid_until!.getTime()) - now.getTime()));
  const diff = to > from ? to - from : 0n;
  const net = (diff * left * 2n + total) / (2n * total);
  const vat = vatOn(net);
  return { net: fromHalalas(net), vat: fromHalalas(vat), amount: fromHalalas(net + vat) };
}

export interface PlanOption {
  plan: Plan;
  period: Period;
  /** The price of one period of this plan, tax included. */
  price: Price;
  change: ChangeKind;
  /** For an upgrade: what is paid now for the rest of this period (null if it is free). */
  due_now: Price | null;
}

/** Every plan and period, with its price and what choosing it would do. Empty for a company with its own price. */
export function planOptions(pricing: Pricing, c: PlanState, current: { start: Date; end: Date } | null, now: Date): PlanOption[] {
  if (c.custom_monthly) return [];
  const out: PlanOption[] = [];
  for (const plan of PLANS) {
    for (const period of ['monthly', 'yearly'] as const) {
      const change = changeKind(c, plan, period, now);
      let due: Price | null = null;
      if (change === 'upgrade' && current) {
        const p = upgradePrice(pricing, c, plan, current, now);
        due = toHalalas(p.amount) >= MIN_CHARGE_HALALAS ? p : null;
      }
      out.push({ plan, period, price: clientPrice(pricing, c, plan, period), change, due_now: due });
    }
  }
  return out;
}
