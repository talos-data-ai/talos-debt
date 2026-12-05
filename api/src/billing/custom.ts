/**
 * A company's own deal (7.7): Talos covers more than 250 active debtors for
 * a price of its own ("More debtors? Ask us for the price" on the website).
 * Only Talos sets it, with `npm run plan:custom`, through the worker
 * connection as the system, so it is in the company's audit log.
 */
import type pg from 'pg';
import { AMOUNT_TEXT } from './pricing.js';

export interface CustomDeal {
  clientId: string;
  /** Active debtors covered. */
  limit?: number;
  /** The company's own price, listed the same way as the prices file. Both or none. */
  monthly?: string;
  yearly?: string;
  /** Back to the plan's price (and 250 debtors unless a limit is given). */
  clear?: boolean;
}

export async function setCustomDeal(workerPool: pg.Pool, d: CustomDeal) {
  if (d.limit !== undefined && (!Number.isInteger(d.limit) || d.limit < 1 || d.limit > 1_000_000))
    throw new Error('--limit must be a whole number of debtors');
  if ((d.monthly === undefined) !== (d.yearly === undefined)) throw new Error('give both --monthly and --yearly, or neither');
  for (const a of [d.monthly, d.yearly])
    if (a !== undefined && (!AMOUNT_TEXT.test(a) || /^0+(\.0+)?$/.test(a))) throw new Error(`not a price: ${a}`);
  if (d.clear && d.monthly) throw new Error('--clear and a price cannot go together');
  const client = await workerPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.client_id', $1, true), set_config('app.actor_type', 'system', true)`, [d.clientId]);
    const row = (
      await client.query<{
        id: string;
        legal_name: string;
        plan: string;
        debtor_limit: number;
        custom_monthly: string | null;
        custom_yearly: string | null;
      }>(
        `UPDATE app.clients
            SET debtor_limit = coalesce($2, CASE WHEN $5 THEN 250 ELSE debtor_limit END),
                custom_monthly = CASE WHEN $5 THEN NULL ELSE coalesce($3::numeric, custom_monthly) END,
                custom_yearly = CASE WHEN $5 THEN NULL ELSE coalesce($4::numeric, custom_yearly) END,
                -- A plan change waiting for the renewal was chosen at the old price.
                next_plan = CASE WHEN $3::numeric IS NOT NULL THEN NULL ELSE next_plan END,
                next_billing_period = CASE WHEN $3::numeric IS NOT NULL THEN NULL ELSE next_billing_period END
          WHERE id = $1
          RETURNING id, legal_name, plan, debtor_limit, custom_monthly, custom_yearly`,
        [d.clientId, d.limit ?? null, d.monthly ?? null, d.yearly ?? null, Boolean(d.clear)],
      )
    ).rows[0];
    if (!row) throw new Error('no company with this id');
    await client.query(
      `INSERT INTO audit.activity_log (client_id, actor_type, action, target_table, target_id, details)
       VALUES ($1, 'system', 'billing.custom_deal', 'app.clients', $1, $2)`,
      [d.clientId, JSON.stringify({ debtor_limit: row.debtor_limit, monthly: row.custom_monthly, yearly: row.custom_yearly })],
    );
    await client.query('COMMIT');
    return row;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
