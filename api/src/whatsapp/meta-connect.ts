/**
 * The Meta calls Talos makes, as a Tech Provider, after a company connects its
 * WhatsApp number with Meta's sign-up window (Embedded Signup). All of them are
 * server to server, with the company's own business token (Meta's rule for
 * Tech Providers). Behind an interface: tests and development use FakeMetaConnect
 * and never call Meta.
 */

export interface NumberInfo {
  displayPhone: string; // +9665XXXXXXXX
  verifiedName: string;
  nameStatus: 'pending' | 'approved' | 'declined' | 'unknown';
  qualityRating: 'green' | 'yellow' | 'red' | 'unknown';
}

export interface TemplateRequest {
  name: string;
  language: string; // Meta's code: ar, en, ur, bn, hi
  category: 'UTILITY';
  body: string; // with {{1}}, {{2}} ...
  example: string[]; // one sample value per placeholder (Meta requires it)
}

export interface TemplateResult {
  id: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | string;
}

/**
 * The rules Meta checks on a template body before it even reviews it. A body
 * that breaks one is refused at once (Meta's error 2388299 and its kin), so
 * Talos's own templates are tested against these, and the pretend Meta refuses
 * the same bodies the real one does.
 */
export function templateBodyProblem(body: string): string | undefined {
  const text = body.trim();
  const vars = [...text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
  const numbers = [...new Set(vars)].sort((a, b) => a - b);
  if (numbers.some((n, i) => n !== i + 1)) return 'Variables must be numbered {{1}}, {{2}}, ... in order, with no gaps.';
  // Punctuation after the last variable still counts as the end ("SAR {{4}}." is refused).
  if (/^\{\{\d+\}\}/.test(text) || /\{\{\d+\}\}[\s.,!?:;\u060C\u061B\u061F]*$/.test(text)) {
    return "Variables can't be at the start or end of the template.";
  }
  if (/\{\{\d+\}\}[\s.,:;\u060C]*\{\{\d+\}\}/.test(text)) return 'Two variables cannot sit next to each other.';
  return undefined;
}

export interface MetaConnect {
  readonly name: 'meta' | 'fake';
  /** Embedded Signup's code for the company's business token. */
  exchangeCode(code: string): Promise<string>;
  numberInfo(phoneNumberId: string, token: string): Promise<NumberInfo>;
  /** Talos's app receives the webhooks of the company's WhatsApp account. */
  subscribeApp(wabaId: string, token: string): Promise<void>;
  /** Turns the number on for the Cloud API, with a two-step verification PIN. Not for numbers still on the Business app. */
  register(phoneNumberId: string, pin: string, token: string): Promise<void>;
  createTemplate(wabaId: string, token: string, t: TemplateRequest): Promise<TemplateResult>;
}

/** What Meta answered, in a form the routes can show. */
export class MetaError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** The message Meta writes for the person, when there is one. */
    readonly userMessage?: string,
  ) {
    super(message);
  }
}

const NAME_STATUS: Record<string, NumberInfo['nameStatus']> = {
  APPROVED: 'approved',
  AVAILABLE_WITHOUT_REVIEW: 'approved',
  PENDING_REVIEW: 'pending',
  DECLINED: 'declined',
};

export class GraphMetaConnect implements MetaConnect {
  readonly name = 'meta' as const;

  constructor(
    private readonly appId: string,
    private readonly appSecret: string,
    private readonly apiVersion: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private url(path: string, query?: Record<string, string>): string {
    const u = new URL(`https://graph.facebook.com/${this.apiVersion}/${path}`);
    for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v);
    return u.toString();
  }

  private async call<T>(method: 'GET' | 'POST', url: string, token: string | null, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new MetaError('meta_unreachable', 'Meta could not be reached');
    }
    const data = (await res.json().catch(() => ({}))) as {
      error?: { code?: number; error_subcode?: number; message?: string; error_user_msg?: string };
    } & T;
    if (!res.ok || data.error) {
      const e = data.error ?? {};
      throw new MetaError(
        `meta_${e.code ?? res.status}${e.error_subcode ? `_${e.error_subcode}` : ''}`,
        e.message ?? `Meta answered ${res.status}`,
        e.error_user_msg,
      );
    }
    return data;
  }

  async exchangeCode(code: string): Promise<string> {
    // The app secret goes in the query of this one call, as Meta's guide shows; never logged.
    const r = await this.call<{ access_token?: string }>(
      'GET',
      this.url('oauth/access_token', { client_id: this.appId, client_secret: this.appSecret, code }),
      null,
    );
    if (!r.access_token) throw new MetaError('meta_no_token', 'Meta did not return a token');
    return r.access_token;
  }

  async numberInfo(phoneNumberId: string, token: string): Promise<NumberInfo> {
    const r = await this.call<{ display_phone_number?: string; verified_name?: string; name_status?: string; quality_rating?: string }>(
      'GET',
      this.url(encodeURIComponent(phoneNumberId), { fields: 'display_phone_number,verified_name,name_status,quality_rating' }),
      token,
    );
    const digits = (r.display_phone_number ?? '').replace(/[^0-9]/g, '');
    const quality = (r.quality_rating ?? '').toLowerCase();
    return {
      displayPhone: digits ? `+${digits}` : '',
      verifiedName: r.verified_name ?? '',
      nameStatus: NAME_STATUS[r.name_status ?? ''] ?? 'unknown',
      qualityRating: quality === 'green' || quality === 'yellow' || quality === 'red' ? quality : 'unknown',
    };
  }

  async subscribeApp(wabaId: string, token: string): Promise<void> {
    await this.call('POST', this.url(`${encodeURIComponent(wabaId)}/subscribed_apps`), token);
  }

  async register(phoneNumberId: string, pin: string, token: string): Promise<void> {
    await this.call('POST', this.url(`${encodeURIComponent(phoneNumberId)}/register`), token, {
      messaging_product: 'whatsapp',
      pin,
    });
  }

  async createTemplate(wabaId: string, token: string, t: TemplateRequest): Promise<TemplateResult> {
    const r = await this.call<{ id?: string; status?: string }>(
      'POST',
      this.url(`${encodeURIComponent(wabaId)}/message_templates`),
      token,
      {
        name: t.name,
        language: t.language,
        category: t.category,
        components: [{ type: 'BODY', text: t.body, ...(t.example.length ? { example: { body_text: [t.example] } } : {}) }],
      },
    );
    if (!r.id) throw new MetaError('meta_no_template_id', 'Meta did not return a template id');
    return { id: r.id, status: r.status ?? 'PENDING' };
  }
}

/**
 * Development and tests: answers like Meta, without calling it. A phone number id
 * containing FAIL_REGISTER (or failRegister) fails registration; a code of "bad"
 * fails the exchange.
 */
export class FakeMetaConnect implements MetaConnect {
  readonly name = 'fake' as const;
  readonly calls: { op: string; args: unknown[] }[] = [];
  failRegister = false;
  private templates = 0;

  async exchangeCode(code: string): Promise<string> {
    this.calls.push({ op: 'exchangeCode', args: [code] });
    if (code === 'bad') throw new MetaError('meta_100', 'Invalid verification code format.', 'The sign-up has expired. Please try again.');
    return `fake-token-${code}`;
  }

  async numberInfo(phoneNumberId: string, token: string): Promise<NumberInfo> {
    this.calls.push({ op: 'numberInfo', args: [phoneNumberId, token] });
    const tail = phoneNumberId.replace(/[^0-9]/g, '').slice(-8).padStart(8, '0');
    return { displayPhone: `+9665${tail}`, verifiedName: 'Test Company', nameStatus: 'pending', qualityRating: 'unknown' };
  }

  async subscribeApp(wabaId: string, token: string): Promise<void> {
    this.calls.push({ op: 'subscribeApp', args: [wabaId, token] });
  }

  async register(phoneNumberId: string, pin: string, token: string): Promise<void> {
    this.calls.push({ op: 'register', args: [phoneNumberId, pin, token] });
    if (this.failRegister || phoneNumberId.includes('FAIL_REGISTER')) {
      throw new MetaError('meta_133005', 'Two step verification PIN mismatch', 'The number has a different two-step PIN.');
    }
  }

  async createTemplate(wabaId: string, token: string, t: TemplateRequest): Promise<TemplateResult> {
    this.calls.push({ op: 'createTemplate', args: [wabaId, token, t] });
    const problem = templateBodyProblem(t.body);
    if (problem) throw new MetaError('2388299', 'Invalid parameter', problem);
    this.templates += 1;
    return { id: `fake-template-${wabaId}-${this.templates}`, status: 'PENDING' };
  }
}

/** The configured Meta (WHATSAPP_CONNECT), or undefined when connecting is off. */
export function createMetaConnect(config: {
  WHATSAPP_CONNECT: 'off' | 'fake' | 'meta'; META_APP_ID?: string; WHATSAPP_APP_SECRET?: string; WHATSAPP_API_VERSION: string;
}): MetaConnect | undefined {
  if (config.WHATSAPP_CONNECT === 'fake') return new FakeMetaConnect();
  if (config.WHATSAPP_CONNECT === 'meta') return new GraphMetaConnect(config.META_APP_ID!, config.WHATSAPP_APP_SECRET!, config.WHATSAPP_API_VERSION);
  return undefined;
}
