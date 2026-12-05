/**
 * Give a company its own deal (7.7): more active debtors than the plan's 250,
 * for its own price. Run by Talos only, with the worker connection.
 *
 *   npm run plan:custom -- --client <company id> --limit 600 --monthly 899 --yearly 8990
 *   npm run plan:custom -- --client <company id> --limit 400          (more debtors, same price)
 *   npm run plan:custom -- --client <company id> --clear              (back to the plan's price and 250)
 *
 * Prices are listed the same way as the prices file (tax included or not).
 * Reads WORKER_DATABASE_URL from .env.
 */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { createPool } from '../src/db.js';
import { setCustomDeal } from '../src/billing/custom.js';

const { values } = parseArgs({
  options: {
    client: { type: 'string' },
    limit: { type: 'string' },
    monthly: { type: 'string' },
    yearly: { type: 'string' },
    clear: { type: 'boolean', default: false },
  },
});
if (!values.client || !process.env.WORKER_DATABASE_URL) {
  console.error('Give --client <company id>, and set WORKER_DATABASE_URL in .env');
  process.exit(1);
}
const pool = createPool(process.env.WORKER_DATABASE_URL);
try {
  const row = await setCustomDeal(pool, {
    clientId: values.client,
    limit: values.limit === undefined ? undefined : Number(values.limit),
    monthly: values.monthly,
    yearly: values.yearly,
    clear: values.clear,
  });
  console.log(
    `${row.legal_name}: ${row.plan} plan, up to ${row.debtor_limit} active debtors, ` +
      (row.custom_monthly ? `own price ${row.custom_monthly} a month, ${row.custom_yearly} a year` : "the plan's price"),
  );
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
