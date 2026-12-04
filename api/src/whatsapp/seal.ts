/**
 * Seals the WhatsApp token Meta gives Talos for each company (and the PIN Talos
 * sets on its number) before they reach the database, with AES-256-GCM and a
 * key kept only in the API's secrets (WHATSAPP_TOKEN_KEY, 32 bytes in base64).
 *
 * Sealed value: 1 version byte, 12-byte nonce, 16-byte tag, then the text.
 * The database role of the API can never read the table they are kept in
 * (migration 0013); it gets one company's value at a time through
 * app.whatsapp_secret(), which checks the company.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const VERSION = 1;

export class TokenSeal {
  private readonly key: Buffer;

  constructor(keyBase64: string) {
    const key = Buffer.from(keyBase64, 'base64');
    if (key.length !== 32) throw new Error('WHATSAPP_TOKEN_KEY must be 32 bytes in base64 (openssl rand -base64 32).');
    this.key = key;
  }

  seal(text: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([Buffer.from([VERSION]), nonce, cipher.getAuthTag(), body]);
  }

  open(sealed: Buffer): string {
    if (sealed.length < 29 || sealed[0] !== VERSION) throw new Error('not a sealed value');
    const decipher = createDecipheriv('aes-256-gcm', this.key, sealed.subarray(1, 13));
    decipher.setAuthTag(sealed.subarray(13, 29));
    return Buffer.concat([decipher.update(sealed.subarray(29)), decipher.final()]).toString('utf8');
  }
}

const seals = new Map<string, TokenSeal>();
/** The seal for the configured key, or undefined when there is none. */
export function sealFor(config: { WHATSAPP_TOKEN_KEY?: string }): TokenSeal | undefined {
  const key = config.WHATSAPP_TOKEN_KEY;
  if (!key) return undefined;
  let s = seals.get(key);
  if (!s) {
    s = new TokenSeal(key);
    seals.set(key, s);
  }
  return s;
}
