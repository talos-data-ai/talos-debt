/**
 * Reading a payment receipt a person sent on WhatsApp (step 1.13).
 *
 * The AI only copies what the receipt shows (amount, date, bank, reference).
 * It never decides that a payment was made: what it reads becomes a payment
 * waiting for staff approval (pending_approval), and the database blocks any
 * approval without a reviewer. Every value is checked here before it is used.
 */
import { z } from 'zod';
import { normalizeDigits } from './decision.js';

/** What the AI must answer about one image or PDF. */
export const receiptSchema = z.object({
  is_receipt: z.boolean(),
  amount: z.string().nullable().default(null),
  currency: z.string().nullable().default(null),
  date: z.string().nullable().default(null),
  bank: z.string().max(100).nullable().default(null),
  reference: z.string().max(100).nullable().default(null),
  payer: z.string().max(150).nullable().default(null),
  confidence: z.number().min(0).max(1).default(0.5),
});
export type ReceiptRead = z.infer<typeof receiptSchema>;

export const RECEIPT_SYSTEM = `You read payment receipts for a company in Saudi Arabia: bank transfer screenshots, bank app confirmations, deposit slips and payment confirmations, in Arabic or English.

Copy only what the image or file shows. Never guess, calculate or complete a value. If a value is not clearly visible, use null.
- is_receipt: true only if this is a confirmation that money was paid or transferred. A photo of anything else (an ID, an invoice, a chat, a blank or unclear image) is false.
- amount: the amount paid, digits only with a dot for decimals, no commas and no currency (for example "1250.00"). Write Arabic-Indic digits as 0-9.
- currency: as shown, for example "SAR".
- date: the payment date as YYYY-MM-DD (Gregorian). If the receipt shows a Hijri date only, use null.
- bank: the bank or payment app name as shown.
- reference: the transfer or transaction reference number as shown.
- payer: the name of the person or account that paid, as shown.
- confidence: from 0 to 1, how clearly the receipt shows the amount and date.

Answer with JSON only, exactly this shape:
{"is_receipt": true or false, "amount": "digits or null", "currency": "text or null", "date": "YYYY-MM-DD or null", "bank": "text or null", "reference": "text or null", "payer": "text or null", "confidence": number}`;

export const RECEIPT_USER = 'Read this receipt.';

/** Parse the AI's answer; undefined if it is not valid JSON of the right shape. */
export function parseReceipt(text: string): ReceiptRead | undefined {
  try {
    const parsed = receiptSchema.safeParse(JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, '')));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const SAR = /^(sar|s\.?r\.?|riyals?|saudi riyals?|ر\.?\s?س\.?|ريال|ريال سعودي|﷼)$/i;
const clean = (s: string | null) => (s ? s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() || null : null);

export interface CheckedReceipt {
  /** A payment can be made from it: a receipt in riyals with a clear amount above zero. */
  usable: boolean;
  /** Why not, for staff (and the log). */
  problem: 'not_a_receipt' | 'no_amount' | 'not_riyals' | null;
  amount: string | null; // "1250.00", text like every amount
  /** YYYY-MM-DD, only when it is a real date, not in the future and at most a year old. */
  date: string | null;
  bank: string | null;
  reference: string | null;
  payer: string | null;
  currency: string | null;
  confidence: number;
}

/**
 * Check what the AI read. Amounts stay text (never a JavaScript number): at
 * most ten digits before the dot and two after, above zero.
 */
export function checkReceipt(read: ReceiptRead, today: string): CheckedReceipt {
  const base = {
    bank: clean(read.bank),
    reference: clean(read.reference)?.replace(/[^\p{L}\p{N}\-/ ]/gu, '').slice(0, 60) || null,
    payer: clean(read.payer),
    currency: clean(read.currency),
    confidence: Math.round(read.confidence * 100) / 100,
  };

  let date: string | null = null;
  if (read.date && /^\d{4}-\d{2}-\d{2}$/.test(read.date)) {
    const d = new Date(`${read.date}T00:00:00Z`);
    const yearAgo = new Date(`${today}T00:00:00Z`);
    yearAgo.setUTCFullYear(yearAgo.getUTCFullYear() - 1);
    const real = !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === read.date;
    if (real && read.date <= today && d >= yearAgo) date = read.date;
  }

  let amount: string | null = null;
  const raw = read.amount ? normalizeDigits(read.amount).replace(/[,\s٬]/g, '').replace('٫', '.') : '';
  const m = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(raw);
  if (m) {
    const whole = m[1]!.replace(/^0+(?=\d)/, '');
    const cents = (m[2] ?? '').padEnd(2, '0');
    if (/[1-9]/.test(whole + cents)) amount = `${whole}.${cents}`;
  }

  const problem: CheckedReceipt['problem'] = !read.is_receipt
    ? 'not_a_receipt'
    : !amount
      ? 'no_amount'
      : base.currency && !SAR.test(base.currency)
        ? 'not_riyals'
        : null;
  return { ...base, usable: problem === null, problem, amount, date };
}
