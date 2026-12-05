/**
 * Talos's templates in Urdu, Bengali and Hindi (1.10b, migration 0021): the
 * same messages and variables as Arabic and English, within Meta's rules and
 * Talos's (no legal steps on WhatsApp), and copied to companies only once
 * their language is turned on after a native speaker's check.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db.js';
import { submitTemplates } from '../src/whatsapp/connect.js';
import { FakeMetaConnect, templateBodyProblem, type TemplateRequest } from '../src/whatsapp/meta-connect.js';
import { ADMIN_URL, API_URL, CLIENT } from './helpers.js';

const KEY = Buffer.alloc(32, 9).toString('base64');
const PURPOSES = ['first_reminder', 'follow_up', 'payment_received', 'final_notice'];
const NEW = ['ur', 'bn', 'hi'] as const;
// Words for courts, lawsuits and legal steps, which never go on WhatsApp (agent rule 4).
const LEGAL_WORDS: Record<(typeof NEW)[number], RegExp> = {
  ur: /عدالت|مقدم|قانونی|ناجز|جرمان/,
  bn: /আদালত|মামলা|আইনি|নাজিজ|জরিমানা/,
  hi: /अदालत|मुकदम|कानूनी|नाजिज़|जुर्माना/,
};
const RIYAL: Record<(typeof NEW)[number], string> = { ur: 'ریال', bn: 'রিয়াল', hi: 'रियाल' };

let admin: pg.Pool;
let pool: pg.Pool;
beforeAll(() => {
  admin = new pg.Pool({ connectionString: ADMIN_URL });
  pool = createPool(API_URL);
});
afterAll(async () => {
  await pool.end();
  await admin.end();
});

type Row = { purpose: string; language: string; meta_template_name: string; body: string; variables: string[]; approval_status: string };
const talos = async () =>
  (
    await admin.query<Row>(
      `SELECT purpose, language, meta_template_name, body, variables, approval_status FROM app.message_templates WHERE client_id IS NULL`,
    )
  ).rows;

describe('the templates', () => {
  it('every company message is in all five languages, under the same name, with the same variables as English', async () => {
    const rows = await talos();
    for (const purpose of PURPOSES) {
      const en = rows.find((r) => r.purpose === purpose && r.language === 'en')!;
      for (const lang of NEW) {
        const r = rows.find((x) => x.purpose === purpose && x.language === lang);
        expect(r, `${purpose} ${lang}`).toBeTruthy();
        expect(r!.meta_template_name).toBe(en.meta_template_name);
        expect(r!.variables).toEqual(en.variables);
        expect(r!.approval_status).toBe('draft');
        // Every variable once, in order, so the meaning and the sample match English.
        expect([...r!.body.matchAll(/\{\{(\d+)\}\}/g)].map((m) => m[1])).toEqual(['1', '2', '3', '4']);
      }
    }
    // The Nafath number goes only to Saudi owners: Arabic and English only.
    expect(
      rows
        .filter((r) => r.purpose === 'nafath_code')
        .map((r) => r.language)
        .sort(),
    ).toEqual(['ar', 'en']);
  });

  it("keep Meta's text rules and Talos's: riyals, no legal steps, no pressure", async () => {
    for (const r of (await talos()).filter((x) => (NEW as readonly string[]).includes(x.language))) {
      const lang = r.language as (typeof NEW)[number];
      expect(templateBodyProblem(r.body), `${r.purpose} ${lang}`).toBeUndefined();
      expect(r.body).toContain(RIYAL[lang]);
      expect(r.body).not.toMatch(LEGAL_WORDS[lang]);
      expect(r.body).not.toMatch(/—|SAR/);
    }
  });
});

describe('the setting', () => {
  const base = { NODE_ENV: 'test', DATABASE_URL: API_URL };
  it('is Arabic and English until a language is checked, and always keeps both', () => {
    expect(loadConfig(base).WHATSAPP_TEMPLATE_LANGUAGES).toEqual(['ar', 'en']);
    expect(loadConfig({ ...base, WHATSAPP_TEMPLATE_LANGUAGES: 'ar, en, ur,bn,hi,ur' }).WHATSAPP_TEMPLATE_LANGUAGES).toEqual([
      'ar',
      'en',
      'ur',
      'bn',
      'hi',
    ]);
    expect(() => loadConfig({ ...base, WHATSAPP_TEMPLATE_LANGUAGES: 'ar,en,fr' })).toThrow(/only ar, en/);
    expect(() => loadConfig({ ...base, WHATSAPP_TEMPLATE_LANGUAGES: 'ur,bn' })).toThrow(/must include ar and en/);
  });
});

describe('copying to a company', () => {
  it('copies only the languages turned on; turning one on later adds it and sends it to Meta', async () => {
    const meta = new FakeMetaConnect();
    const deps = (langs: string) => ({
      pool,
      meta,
      now: () => new Date(),
      config: loadConfig({
        NODE_ENV: 'test',
        DATABASE_URL: API_URL,
        WHATSAPP_CONNECT: 'fake',
        WHATSAPP_TOKEN_KEY: KEY,
        WHATSAPP_TEMPLATE_LANGUAGES: langs,
      }),
    });
    const ctx = { clientId: CLIENT, actorType: 'system' as const };
    const copies = async () =>
      (
        await admin.query<{ language: string }>(
          `SELECT language FROM app.message_templates WHERE client_id = $1 AND purpose <> 'nafath_code'`,
          [CLIENT],
        )
      ).rows.map((r) => r.language);

    await submitTemplates(deps('ar,en'), ctx, '102030405060', 'fake-token');
    expect(new Set(await copies())).toEqual(new Set(['ar', 'en']));
    const sent = () => meta.calls.filter((c) => c.op === 'createTemplate').map((c) => (c.args[2] as TemplateRequest).language);
    expect(new Set(sent())).toEqual(new Set(['ar', 'en']));

    meta.calls.length = 0;
    await submitTemplates(deps('ar,en,ur'), ctx, '102030405060', 'fake-token');
    expect((await copies()).filter((l) => l === 'ur')).toHaveLength(4);
    expect(await copies()).not.toContain('bn');
    // Only the new ones go to Meta: what Meta already has is not sent twice.
    expect(sent()).toEqual(['ur', 'ur', 'ur', 'ur']);
  });
});
