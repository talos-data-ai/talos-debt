/**
 * Small wrapper around the Meta WhatsApp Cloud API for sending messages.
 * Kept behind an interface so tests (and later another provider) can swap it.
 */

export interface TemplateMessage {
  phoneNumberId: string; // Meta id of the sending number
  to: string; // +9665XXXXXXXX
  templateName: string;
  languageCode: string; // Meta language code, e.g. "ar", "en", "en_US"
  bodyParams: string[]; // values for {{1}}, {{2}}, ...
  /** The company's own business token, for a number the company connected (0013). Default: Talos's token. */
  accessToken?: string;
}

export type SendResult =
  | { ok: true; providerMessageId: string }
  | { ok: false; errorCode: string; errorMessage: string; retryable: boolean };

export interface TextMessage {
  phoneNumberId: string;
  to: string;
  text: string;
  accessToken?: string;
}

export type MediaResult =
  | { ok: true; bytes: Buffer; mimeType: string }
  | { ok: false; errorCode: 'too_large' | 'not_found' | 'download_failed' | 'no_token'; errorMessage: string };

export interface WhatsAppSender {
  sendTemplate(msg: TemplateMessage): Promise<SendResult>;
  /** Free-form text. Only allowed within 24 hours of the person's last message. */
  sendText(msg: TextMessage): Promise<SendResult>;
  /**
   * A picture or file a person sent (a payment receipt): Meta keeps it about
   * 30 days. Refused above maxBytes, before and while downloading.
   */
  downloadMedia?(mediaId: string, opts: { accessToken?: string; maxBytes: number }): Promise<MediaResult>;
}

export class MetaCloudSender implements WhatsAppSender {
  constructor(
    private readonly token: string,
    private readonly apiVersion: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async sendText(msg: TextMessage): Promise<SendResult> {
    return this.post(msg.phoneNumberId, msg.accessToken, {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: msg.to.replace(/^\+/, ''),
      type: 'text',
      text: { body: msg.text, preview_url: false },
    });
  }

  async sendTemplate(msg: TemplateMessage): Promise<SendResult> {
    const body = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: msg.to.replace(/^\+/, ''),
      type: 'template',
      template: {
        name: msg.templateName,
        language: { code: msg.languageCode },
        ...(msg.bodyParams.length
          ? { components: [{ type: 'body', parameters: msg.bodyParams.map((text) => ({ type: 'text', text })) }] }
          : {}),
      },
    };
    return this.post(msg.phoneNumberId, msg.accessToken, body);
  }

  async downloadMedia(mediaId: string, opts: { accessToken?: string; maxBytes: number }): Promise<MediaResult> {
    const token = opts.accessToken || this.token;
    if (!token) return { ok: false, errorCode: 'no_token', errorMessage: 'No WhatsApp token for this number' };
    const auth = { Authorization: `Bearer ${token}` };
    try {
      // 1. Meta gives a short-lived address for the file, with its size and type.
      const info = await this.fetchImpl(`https://graph.facebook.com/${this.apiVersion}/${encodeURIComponent(mediaId)}`, {
        headers: auth,
        signal: AbortSignal.timeout(15_000),
      });
      const meta = (await info.json().catch(() => ({}))) as { url?: string; mime_type?: string; file_size?: number | string };
      if (!info.ok || !meta.url) {
        return { ok: false, errorCode: info.status === 404 ? 'not_found' : 'download_failed', errorMessage: `Media info HTTP ${info.status}` };
      }
      if (Number(meta.file_size ?? 0) > opts.maxBytes) {
        return { ok: false, errorCode: 'too_large', errorMessage: `File is ${meta.file_size} bytes` };
      }
      // 2. The file itself, from Meta's address only, with the same token.
      const url = new URL(meta.url);
      if (url.protocol !== 'https:' || !/(^|\.)(fbsbx\.com|facebook\.com|whatsapp\.net|fbcdn\.net)$/.test(url.hostname)) {
        return { ok: false, errorCode: 'download_failed', errorMessage: 'Unexpected media address' };
      }
      const file = await this.fetchImpl(url, { headers: auth, signal: AbortSignal.timeout(30_000) });
      if (!file.ok || !file.body) return { ok: false, errorCode: 'download_failed', errorMessage: `Media HTTP ${file.status}` };
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of file.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > opts.maxBytes) return { ok: false, errorCode: 'too_large', errorMessage: 'File is too large' };
        chunks.push(Buffer.from(chunk));
      }
      return { ok: true, bytes: Buffer.concat(chunks), mimeType: meta.mime_type ?? file.headers.get('content-type') ?? '' };
    } catch (err) {
      return { ok: false, errorCode: 'download_failed', errorMessage: String(err).slice(0, 200) };
    }
  }

  private async post(phoneNumberId: string, accessToken: string | undefined, body: unknown): Promise<SendResult> {
    const token = accessToken || this.token;
    if (!token) return { ok: false, errorCode: 'no_token', errorMessage: 'No WhatsApp token for this number', retryable: false };
    const url = `https://graph.facebook.com/${this.apiVersion}/${encodeURIComponent(phoneNumberId)}/messages`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      return { ok: false, errorCode: 'network_error', errorMessage: String(err), retryable: true };
    }

    const json = (await res.json().catch(() => ({}))) as {
      messages?: { id?: string }[];
      error?: { code?: number; message?: string; error_subcode?: number };
    };
    const id = json.messages?.[0]?.id;
    if (res.ok && id) return { ok: true, providerMessageId: id };

    const code = json.error?.code;
    return {
      ok: false,
      errorCode: code !== undefined ? `meta_${code}` : `http_${res.status}`,
      errorMessage: json.error?.message ?? `HTTP ${res.status}`,
      // Rate limits and server errors can be retried; bad tokens or templates cannot.
      retryable: res.status >= 500 || res.status === 429 || code === 130429 || code === 131056,
    };
  }
}

/** Fill {{1}}, {{2}} ... in a template body, for the copy saved in our messages table. */
export function renderTemplate(body: string, params: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (match, n: string) => params[Number(n) - 1] ?? match);
}
