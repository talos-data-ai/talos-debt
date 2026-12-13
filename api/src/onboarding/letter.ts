/**
 * The authorization letter, filled in with the company's details (7.5c).
 *
 * The wording is the lawyer's (approved 26 November 2026) and never changes
 * here: only the blank lines (twenty dots or more) are filled, in the
 * paragraphs listed in BLANKS, in order. A blank with nothing to put in it
 * stays a dotted line, to be written by hand. The owner's full ID number is
 * filled (Sal, 6 December 2026): this letter, downloaded by the company's own
 * owners and admins, is the one place it leaves the API; everywhere else only
 * its last four digits do. The position is left for the person who signs.
 *
 * api/assets/authorization-letter.docx is the same file as the one the
 * dashboard offers (web/src/assets); a test checks they are identical.
 */
import { readFileSync } from 'node:fs';
import JSZip from 'jszip';

export interface LetterFacts {
  /** DD/MM/YYYY, Riyadh time. */
  date: string;
  talosName: string | null;
  talosCr: string | null;
  companyName: string;
  companyCr: string | null;
  unifiedNumber: string | null;
  representative: string | null;
  /** The owner's ID number, in full. */
  representativeId: string | null;
}

const DOTS = /\.{20,}/g;

type Fill = (f: LetterFacts) => (string | null)[];
const intro: Fill = (f) => [f.companyName, f.companyCr, f.unifiedNumber, f.representative, f.representativeId, null];
/** Each paragraph with blanks: how it starts, and what goes in its blanks, in order. */
export const BLANKS: { starts: string; fill: Fill; blanks: number }[] = [
  { starts: 'التاريخ: ', fill: (f) => [f.date], blanks: 1 },
  { starts: 'إلى: ', fill: (f) => [f.talosName, f.talosCr], blanks: 2 },
  { starts: 'نحن ', fill: intro, blanks: 6 },
  { starts: 'الاسم: ', fill: (f) => [f.representative], blanks: 1 },
  { starts: 'رقم الهوية: ', fill: (f) => [f.representativeId], blanks: 1 },
  { starts: 'Date: ', fill: (f) => [f.date], blanks: 1 },
  { starts: 'To: ', fill: (f) => [f.talosName, f.talosCr], blanks: 2 },
  { starts: 'We, ', fill: intro, blanks: 6 },
  { starts: 'Name: ', fill: (f) => [f.representative], blanks: 1 },
  { starts: 'ID number: ', fill: (f) => [f.representativeId], blanks: 1 },
];

const xmlText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

let template: Buffer | null = null;
export function letterTemplate(): Buffer {
  template ??= readFileSync(new URL('../../assets/authorization-letter.docx', import.meta.url));
  return template;
}

/** The letter with the company's details in its blanks. Throws if the template does not have the blanks expected. */
export async function fillLetter(docx: Buffer, facts: LetterFacts): Promise<Buffer> {
  const zip = await JSZip.loadAsync(docx);
  const file = zip.file('word/document.xml');
  if (!file) throw new Error('not a Word document');
  const xml = await file.async('string');
  const seen = new Map<string, number>();
  const out = xml.replace(/(<w:t(?:\s[^>]*)?>)([^<]*)(<\/w:t>)/g, (whole, open: string, text: string, close: string) => {
    // The first paragraph with each start (the date at the top, not the one by the signature).
    const rule = BLANKS.find((b) => text.startsWith(b.starts));
    if (!rule || seen.has(rule.starts)) return whole;
    const blanks = text.match(DOTS)?.length ?? 0;
    if (blanks !== rule.blanks) return whole;
    seen.set(rule.starts, blanks);
    const values = rule.fill(facts);
    let i = 0;
    const filled = text.replace(DOTS, (dots) => {
      const v = values[i++];
      return v && v.trim() ? xmlText(v.trim()) : dots;
    });
    return open.includes('xml:space')
      ? `${open}${filled}${close}`
      : `${open.replace('<w:t', '<w:t xml:space="preserve"')}${filled}${close}`;
  });
  const missing = BLANKS.filter((b) => !seen.has(b.starts)).map((b) => b.starts.trim());
  if (missing.length) throw new Error(`the letter template has changed: no blanks found after ${missing.join(', ')}`);
  zip.file('word/document.xml', out);
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

/** Today in Riyadh as DD/MM/YYYY. */
export function riyadhDate(now: Date): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Riyadh', day: '2-digit', month: '2-digit', year: 'numeric' })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return `${p.day}/${p.month}/${p.year}`;
}
