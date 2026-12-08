/**
 * The certificate request Talos sends to ZATCA when it connects (7.8b), as an
 * openssl config. Kept apart from the onboarding script so it can be tested.
 *
 * ZATCA reads these fields from the request:
 * - O, the taxpayer's name, and OU, the unit (a branch name; for a VAT group,
 *   whose number has 1 as its 11th digit, the member's 10-digit TIN).
 * - UID, the VAT number; title, the invoice types (1000: standard invoices
 *   only, as Talos's clients are companies).
 * - registeredAddress, where the unit is: the short national address
 *   (4 letters and 4 digits, for example RRRD2929).
 * Certificates hold printable text only, so the names are in English
 * (SELLER_NAME_EN); the invoices themselves carry the Arabic name.
 */
export type CsrMode = 'sandbox' | 'simulation' | 'core';

export const CSR_TEMPLATES: Record<CsrMode, string> = {
  sandbox: 'TSTZATCA-Code-Signing',
  simulation: 'PREZATCA-Code-Signing',
  core: 'ZATCA-Code-Signing',
};

export interface CsrDetails {
  mode: CsrMode;
  vat: string;
  nameEn: string;
  unit: string;
  shortAddress: string;
  /** A new id for this invoicing unit (a UUID). */
  unitId: string;
}

// Characters a PrintableString may hold (X.520), which ZATCA expects.
const PRINTABLE = /^[A-Za-z0-9 '()+,\-./:=?]+$/;

/** What is wrong with the details, in plain words; empty when they can be sent. */
export function csrProblems(d: CsrDetails): string[] {
  const out: string[] = [];
  if (!/^3\d{13}3$/.test(d.vat)) out.push('SELLER_VAT_NUMBER must have 15 digits and start and end with 3');
  const name = d.nameEn.trim();
  if (!name) out.push('SELLER_NAME_EN is missing: the name as registered, in English letters');
  else if (!PRINTABLE.test(name)) out.push('SELLER_NAME_EN may only use English letters, digits, spaces and . , - ( ) \' / : = ? +');
  const unit = d.unit.trim();
  if (!unit || !PRINTABLE.test(unit)) out.push('SELLER_UNIT must be in English letters and digits');
  if (/^3\d{9}1/.test(d.vat) && !/^\d{10}$/.test(unit)) {
    out.push('This VAT number belongs to a VAT group: SELLER_UNIT must be the member\'s 10-digit TIN');
  }
  if (!/^[A-Z]{4}\d{4}$/.test(d.shortAddress.trim().toUpperCase())) {
    out.push('SELLER_SHORT_ADDRESS must be the short national address: 4 letters and 4 digits, like RRRD2929');
  }
  if (!/^[0-9a-f-]{36}$/.test(d.unitId)) out.push('the unit id must be a UUID');
  return out;
}

/** The openssl config for the request. Throws when the details are not right. */
export function csrConfig(d: CsrDetails): string {
  const problems = csrProblems(d);
  if (problems.length) throw new Error(`The certificate request cannot be made:\n- ${problems.join('\n- ')}`);
  return `oid_section = OIDs
[OIDs]
certificateTemplateName = 1.3.6.1.4.1.311.20.2

[req]
default_md = sha256
prompt = no
utf8 = yes
distinguished_name = dn
req_extensions = req_ext

[dn]
C = SA
OU = ${d.unit.trim()}
O = ${d.nameEn.trim()}
CN = Talos-Debt-${d.unitId.slice(0, 8)}

[req_ext]
certificateTemplateName = ASN1:PRINTABLESTRING:${CSR_TEMPLATES[d.mode]}
subjectAltName = dirName:alt_names

[alt_names]
SN = 1-Talos|2-Debt|3-${d.unitId}
UID = ${d.vat}
title = 1000
registeredAddress = ${d.shortAddress.trim().toUpperCase()}
businessCategory = Software services
`;
}
