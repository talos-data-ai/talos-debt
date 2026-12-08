/**
 * The authorization letter filled in with the company's details (7.5c): only
 * the blank lines change, the lawyer's wording never does, the owner's ID
 * number is never written, and each company gets only its own details.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fillLetter, letterTemplate, riyadhDate, type LetterFacts } from '../src/onboarding/letter.js';
import { CLIENT, OWNER, other, staff, startApp, type TestApp } from './helpers.js';

const owner = { 'x-client-id': CLIENT, 'x-user-id': OWNER };
const text = async (docx: Buffer) => {
  const xml = await (await JSZip.loadAsync(docx)).file('word/document.xml')!.async('string');
  return [...xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((m) =>
    m[1]!.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'),
  );
};
const facts: LetterFacts = {
  date: '06/12/2026',
  talosName: 'Talos Test Establishment',
  talosCr: '4030000001',
  companyName: 'Sand & Sea Logistics <Demo>',
  companyCr: '4030111222',
  unifiedNumber: '7001234567',
  representative: 'Khalid Al-Harbi',
  representativeId: '1000000008',
};

let t: TestApp;
beforeAll(async () => {
  t = await startApp({ LEGAL_NAME: 'مؤسسة تجريبية للاختبار', LEGAL_CR: '4030000001' });
});
afterAll(async () => {
  await t?.close();
});

describe('filling the letter', () => {
  it('is the same file the dashboard offers', () => {
    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    expect(sha(letterTemplate())).toBe(sha(readFileSync(new URL('../../web/src/assets/authorization-letter.docx', import.meta.url))));
  });

  it('fills only the blanks, in Arabic and English, with the owner ID number, and leaves the position to write by hand', async () => {
    const before = await text(letterTemplate());
    const after = await text(await fillLetter(letterTemplate(), facts));
    expect(after).toHaveLength(before.length);
    // Every paragraph without a blank is word for word the lawyer's.
    before.forEach((p, i) => {
      if (!/\.{20,}/.test(p)) expect(after[i]).toBe(p);
    });
    const ar = after.find((p) => p.startsWith('نحن '))!;
    expect(ar).toContain(
      'نحن Sand & Sea Logistics <Demo>، سجل تجاري رقم 4030111222، الرقم الموحد 7001234567، ويمثلها Khalid Al-Harbi، رقم الهوية 1000000008، بصفته ....................',
    );
    expect(ar).toMatch(/بصفته \.{20}/);
    const en = after.find((p) => p.startsWith('We, '))!;
    expect(en).toContain(
      'We, Sand & Sea Logistics <Demo>, commercial registration 4030111222, unified number 7001234567, represented by Khalid Al-Harbi, ID number 1000000008, as ....................',
    );
    expect(after.find((p) => p.startsWith('To: '))).toContain('To: Talos Test Establishment, commercial registration 4030000001');
    expect(after.find((p) => p.startsWith('إلى: '))).toContain('إلى: Talos Test Establishment، سجل تجاري رقم 4030000001');
    expect(after.filter((p) => p === 'Date: 06/12/2026' || p === 'التاريخ: 06/12/2026')).toHaveLength(2);
    expect(after.find((p) => p.startsWith('Name: '))).toBe('Name: Khalid Al-Harbi');
    expect(after.find((p) => p.startsWith('ID number: '))).toBe('ID number: 1000000008');
    expect(after.find((p) => p.startsWith('رقم الهوية: '))).toBe('رقم الهوية: 1000000008');
    // The other lines by the signature stay blank.
    for (const start of [
      'Position: ',
      'Signature: ',
      'Company stamp: ',
      'الصفة: ',
      'التوقيع: ',
      'ختم الشركة: ',
    ]) {
      expect(after.find((p) => p.startsWith(start))).toMatch(/\.{20,}$/);
    }
    expect(after.filter((p) => /^(Date|التاريخ): \.{20,}$/.test(p))).toHaveLength(2);
  });

  it('a detail Talos does not have stays a blank line', async () => {
    const after = await text(await fillLetter(letterTemplate(), { ...facts, unifiedNumber: null, talosCr: '  ', representativeId: null }));
    expect(after.find((p) => p.startsWith('We, '))).toContain('unified number ....................,');
    expect(after.find((p) => p.startsWith('We, '))).toContain('ID number ....................,');
    expect(after.find((p) => p.startsWith('ID number: '))).toMatch(/\.{20,}$/);
    expect(after.find((p) => p.startsWith('To: '))).toContain('commercial registration ....................');
  });

  it('refuses a template that no longer has the blanks expected', async () => {
    const zip = await JSZip.loadAsync(letterTemplate());
    const xml = await zip.file('word/document.xml')!.async('string');
    zip.file('word/document.xml', xml.replace('We, ....................', 'We, our company'));
    const changed = Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
    await expect(fillLetter(changed, facts)).rejects.toThrow(/We,/);
  });

  it('dates in Riyadh time', () => {
    expect(riyadhDate(new Date('2026-12-05T21:30:00Z'))).toBe('06/12/2026');
  });
});

describe('downloading it', () => {
  it("the owner gets the company's own details with the owner's ID number, and the download is audited without it", async () => {
    await t.admin.query(
      `UPDATE app.clients SET unified_number = '7009876543', owner_id_type = 'national_id', owner_id_number = '1000000008' WHERE id = $1`,
      [CLIENT],
    );
    const res = await t.app.inject({ method: 'GET', url: '/api/onboarding/authorization-letter', headers: owner });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/wordprocessingml/);
    expect(res.headers['content-disposition']).toContain('authorization-letter.docx');
    const c = (await t.admin.query(`SELECT legal_name, cr_number, owner_name FROM app.clients WHERE id = $1`, [CLIENT])).rows[0];
    const p = await text(res.rawPayload);
    const en = p.find((x) => x.startsWith('We, '))!;
    expect(en).toContain(
      `We, ${c.legal_name}, commercial registration ${c.cr_number}, unified number 7009876543, represented by ${c.owner_name}`,
    );
    expect(p.find((x) => x.startsWith('To: '))).toContain('To: مؤسسة تجريبية للاختبار, commercial registration 4030000001');
    expect(en).toContain('ID number 1000000008, as ');
    expect(p.find((x) => x.startsWith('رقم الهوية: '))).toBe('رقم الهوية: 1000000008');
    const log = (
      await t.admin.query(
        `SELECT details::text AS d FROM audit.activity_log WHERE client_id = $1 AND action = 'onboarding.letter_downloaded' ORDER BY id DESC LIMIT 1`,
        [CLIENT],
      )
    ).rows[0];
    expect(log.d).toContain('"id_filled": true');
    expect(log.d).not.toContain('1000000008');
  });

  it('only owners and admins download it; another company gets its own details', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/api/onboarding/authorization-letter', headers: staff })).statusCode).toBe(403);
    const res = await t.app.inject({ method: 'GET', url: '/api/onboarding/authorization-letter', headers: other });
    expect(res.statusCode).toBe(200);
    const p = (await text(res.rawPayload)).join('\n');
    expect(p).toContain('Other Phase 3 Client');
    const mine = (await t.admin.query(`SELECT legal_name FROM app.clients WHERE id = $1`, [CLIENT])).rows[0].legal_name;
    expect(p).not.toContain(mine);
  });
});
