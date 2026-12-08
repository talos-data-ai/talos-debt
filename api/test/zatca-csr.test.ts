import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { csrConfig, csrProblems, type CsrDetails } from '../src/billing/zatca/csr.js';

// Made-up details: never a real VAT number in tests.
const good: CsrDetails = {
  mode: 'simulation',
  vat: '300000000000003',
  nameEn: 'Test Contracting Est.',
  unit: 'Talos Debt Collection',
  shortAddress: 'jdbc1234',
  unitId: '8a2f3c4d-1111-4222-8333-944455556666',
};

const dir = mkdtempSync(path.join(tmpdir(), 'csr-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function request(d: CsrDetails) {
  const cnf = path.join(dir, 'csr.cnf');
  const key = path.join(dir, 'key.pem');
  const csr = path.join(dir, 'request.csr');
  writeFileSync(cnf, csrConfig(d));
  execFileSync('openssl', ['ecparam', '-name', 'secp256k1', '-genkey', '-noout', '-out', key]);
  execFileSync('openssl', ['req', '-new', '-sha256', '-key', key, '-config', cnf, '-out', csr]);
  return execFileSync('openssl', ['req', '-in', csr, '-noout', '-text', '-nameopt', 'RFC2253'], { encoding: 'utf8' });
}

describe('the certificate request for ZATCA (7.8b)', () => {
  it('carries the VAT number, the English name, the unit, the short address and the template ZATCA asks for', () => {
    const text = request(good);
    expect(text).toMatch(/Subject: CN=Talos-Debt-8a2f3c4d,O=Test Contracting Est\.,OU=Talos Debt Collection,C=SA/);
    expect(text).toContain('UID=300000000000003');
    expect(text).toContain('title=1000');
    expect(text).toContain('registeredAddress=JDBC1234');
    expect(text).toContain('businessCategory=Software services');
    expect(text).toContain('SN=1-Talos|2-Debt|3-8a2f3c4d-1111-4222-8333-944455556666');
    expect(text).toContain('PREZATCA-Code-Signing');
    expect(text).toMatch(/ecdsa-with-SHA256/);
    expect(text).toMatch(/secp256k1/);
    expect(request({ ...good, mode: 'core' })).toMatch(/[^A-Z]ZATCA-Code-Signing/);
    expect(request({ ...good, mode: 'sandbox' })).toContain('TSTZATCA-Code-Signing');
  });

  it('refuses an Arabic name, a missing or wrong short address, and a wrong VAT number, in plain words', () => {
    expect(csrProblems(good)).toEqual([]);
    expect(csrProblems({ ...good, nameEn: 'مؤسسة الاختبار' })).toEqual([expect.stringMatching(/English letters/)]);
    expect(csrProblems({ ...good, nameEn: '' })).toEqual([expect.stringMatching(/SELLER_NAME_EN is missing/)]);
    expect(csrProblems({ ...good, shortAddress: '' })).toEqual([expect.stringMatching(/SELLER_SHORT_ADDRESS/)]);
    expect(csrProblems({ ...good, shortAddress: 'Jeddah 23442' })).toEqual([expect.stringMatching(/4 letters and 4 digits/)]);
    expect(csrProblems({ ...good, vat: '312345678901234' })).toEqual([expect.stringMatching(/start and end with 3/)]);
    expect(() => csrConfig({ ...good, nameEn: '' })).toThrow(/cannot be made/);
  });

  it('asks for the member TIN as the unit when the VAT number is a group number (11th digit 1)', () => {
    const group = { ...good, vat: '300000000010003' };
    expect(csrProblems(group)).toEqual([expect.stringMatching(/VAT group/)]);
    expect(csrProblems({ ...group, unit: '3000000000' })).toEqual([]);
  });
});
