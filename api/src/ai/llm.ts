/**
 * The AI model behind one small interface, so the provider can be swapped by
 * configuration (CLAUDE.md): OpenAI (chosen by Sal, 22 December 2026) or Google Gemini.
 * Tests use a fake and never call either.
 */

export interface LlmFile {
  mimeType: string; // image/jpeg, image/png, image/webp, image/heic or application/pdf
  data: Buffer;
}

export interface LlmRequest {
  system: string;
  user: string;
  /** Pictures or PDFs the model should read with the text (a payment receipt). */
  files?: LlmFile[];
}

export interface LlmResponse {
  text: string; // the model's JSON answer, as text
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: string | null; // text, like money elsewhere; "0" on the free tier
}

/** Embeddings for searching the client's documents (1.14): one vector per text, EMBED_DIMENSIONS long. */
export interface EmbedResponse {
  vectors: number[][];
  model: string;
  inputTokens: number | null;
  /** How close a piece must be to count with this model (each model's scores have their own scale). */
  minScore?: number;
}

/** ai.document_chunks.embedding is vector(1536) (0001). */
export const EMBED_DIMENSIONS = 1536;

/** The models used when AI_MODEL and AI_EMBED_MODEL are not set. */
export const AI_DEFAULTS = {
  openai: { model: 'gpt-6-luna', embedModel: 'text-embedding-3-large' },
  // Gemini 2.5 Flash is closed to new users (December 2026); Google names 3.5 Flash-Lite as its replacement.
  gemini: { model: 'gemini-3.5-flash-lite', embedModel: 'gemini-embedding-001' },
} as const;

/** OpenAI's embedding scores run lower than Gemini's (0.5). To be tuned on real documents. */
const OPENAI_MIN_SCORE = 0.3;

export interface LlmClient {
  generateJson(req: LlmRequest): Promise<LlmResponse>;
  /** 'document' for pieces of a paper, 'query' for what a person wrote. Optional: without it, documents are not used. */
  embed?(texts: string[], kind: 'document' | 'query'): Promise<EmbedResponse>;
}

export class LlmError extends Error {}

export class GeminiClient implements LlmClient {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly freeTier: boolean,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly embedModel: string = AI_DEFAULTS.gemini.embedModel,
  ) {}

  async embed(texts: string[], kind: 'document' | 'query'): Promise<EmbedResponse> {
    if (texts.length === 0) return { vectors: [], model: this.embedModel, inputTokens: 0 };
    if (texts.length > 100) throw new LlmError('At most 100 texts per embedding request');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.embedModel)}:batchEmbedContents`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
        body: JSON.stringify({
          requests: texts.map((text) => ({
            model: `models/${this.embedModel}`,
            content: { parts: [{ text }] },
            taskType: kind === 'document' ? 'RETRIEVAL_DOCUMENT' : 'RETRIEVAL_QUERY',
            outputDimensionality: EMBED_DIMENSIONS,
          })),
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new LlmError(`Embedding request failed: ${String(err)}`);
    }
    const json = (await res.json().catch(() => ({}))) as { embeddings?: { values?: number[] }[]; error?: { message?: string } };
    if (!res.ok) throw new LlmError(`Embedding error ${res.status}: ${json.error?.message ?? 'unknown'}`);
    const vectors = (json.embeddings ?? []).map((e) => e.values ?? []);
    if (vectors.length !== texts.length || vectors.some((v) => v.length !== EMBED_DIMENSIONS || v.some((x) => !Number.isFinite(x)))) {
      throw new LlmError('Embedding answer has the wrong shape');
    }
    return { vectors, model: this.embedModel, inputTokens: null };
  }

  async generateJson(req: LlmRequest): Promise<LlmResponse> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: req.system }] },
          contents: [
            {
              role: 'user',
              parts: [
                ...(req.files ?? []).map((f) => ({ inline_data: { mime_type: f.mimeType, data: f.data.toString('base64') } })),
                { text: req.user },
              ],
            },
          ],
          generationConfig: {
            responseMimeType: 'application/json',
            // Gemini 3 and later refuse sampling settings (temperature and the like); older models keep them.
            ...(/^gemini-[12]\./.test(this.model) ? { temperature: 0.2 } : {}),
            // Room for the model's own thinking as well as the short JSON answer.
            maxOutputTokens: 4096,
          },
        }),
        signal: AbortSignal.timeout(req.files?.length ? 60_000 : 30_000),
      });
    } catch (err) {
      throw new LlmError(`AI request failed: ${String(err)}`);
    }
    const json = (await res.json().catch(() => ({}))) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      error?: { message?: string };
    };
    if (!res.ok) throw new LlmError(`AI error ${res.status}: ${json.error?.message ?? 'unknown'}`);
    const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    if (!text) throw new LlmError('AI returned an empty answer');
    return {
      text,
      model: this.model,
      inputTokens: json.usageMetadata?.promptTokenCount ?? null,
      outputTokens: json.usageMetadata?.candidatesTokenCount ?? null,
      // Paid pricing changes often; record tokens and work out cost from them later.
      costUsd: this.freeTier ? '0' : null,
    };
  }
}

const OPENAI_HOSTS = { global: 'api.openai.com', eu: 'eu.api.openai.com', ae: 'ae.api.openai.com' } as const;
export type OpenAiRegion = keyof typeof OPENAI_HOSTS;

/** OpenAI's Responses API. Nothing is kept on their side for later (`store: false`). */
export class OpenAiClient implements LlmClient {
  private readonly base: string;

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly embedModel: string = AI_DEFAULTS.openai.embedModel,
    region: OpenAiRegion = 'global',
  ) {
    this.base = `https://${OPENAI_HOSTS[region]}/v1`;
  }

  private async post(path: string, body: unknown, timeoutMs: number, what: string): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new LlmError(`${what} request failed: ${String(err)}`);
    }
    const json = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: string } | null };
    if (!res.ok) {
      // A wrong key's error repeats part of the key: say it in our own words, as errors are logged.
      const message = res.status === 401 ? 'the API key was refused' : (json.error?.message ?? 'unknown');
      throw new LlmError(`${what} error ${res.status}: ${message}`);
    }
    return json;
  }

  async embed(texts: string[], _kind: 'document' | 'query'): Promise<EmbedResponse> {
    if (texts.length === 0) return { vectors: [], model: this.embedModel, inputTokens: 0, minScore: OPENAI_MIN_SCORE };
    if (texts.length > 100) throw new LlmError('At most 100 texts per embedding request');
    const json = (await this.post(
      '/embeddings',
      { model: this.embedModel, input: texts, dimensions: EMBED_DIMENSIONS, encoding_format: 'float' },
      30_000,
      'Embedding',
    )) as { data?: { index?: number; embedding?: number[] }[]; usage?: { prompt_tokens?: number } };
    const vectors = [...(json.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding ?? []);
    if (vectors.length !== texts.length || vectors.some((v) => v.length !== EMBED_DIMENSIONS || v.some((x) => !Number.isFinite(x)))) {
      throw new LlmError('Embedding answer has the wrong shape');
    }
    return { vectors, model: this.embedModel, inputTokens: json.usage?.prompt_tokens ?? null, minScore: OPENAI_MIN_SCORE };
  }

  async generateJson(req: LlmRequest): Promise<LlmResponse> {
    const files = (req.files ?? []).map((f) => {
      const url = `data:${f.mimeType};base64,${f.data.toString('base64')}`;
      if (f.mimeType === 'application/pdf') return { type: 'input_file', filename: 'file.pdf', file_data: url };
      if (['image/jpeg', 'image/png', 'image/webp'].includes(f.mimeType)) return { type: 'input_image', image_url: url, detail: 'high' };
      throw new LlmError(`The AI cannot read ${f.mimeType} files`);
    });
    const json = (await this.post(
      '/responses',
      {
        model: this.model,
        store: false,
        // The rules go in `input`, not `instructions`: JSON mode needs the word JSON in the input itself.
        input: [
          { role: 'developer', content: [{ type: 'input_text', text: req.system }] },
          { role: 'user', content: [...files, { type: 'input_text', text: req.user }] },
        ],
        text: { format: { type: 'json_object' } },
        // A little thinking (dates, languages) while a person waits for the answer.
        reasoning: { effort: 'low' },
        // Room for the model's own thinking as well as the short JSON answer.
        max_output_tokens: 4096,
      },
      files.length ? 60_000 : 30_000,
      'AI',
    )) as {
      status?: string;
      incomplete_details?: { reason?: string } | null;
      output?: { type?: string; content?: { type?: string; text?: string }[] }[];
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    // An answer cut short is never used, even if some text came back.
    if (json.status && json.status !== 'completed') throw new LlmError(`AI answer ${json.status}: ${json.incomplete_details?.reason ?? 'unknown'}`);
    const text = (json.output ?? [])
      .filter((o) => o.type === 'message')
      .flatMap((o) => o.content ?? [])
      .filter((c) => c.type === 'output_text')
      .map((c) => c.text ?? '')
      .join('');
    if (!text) throw new LlmError('AI returned an empty answer');
    return {
      text,
      model: this.model,
      inputTokens: json.usage?.input_tokens ?? null,
      outputTokens: json.usage?.output_tokens ?? null,
      // Prices change often; record tokens and work out cost from them later.
      costUsd: null,
    };
  }
}

/** The configured AI model, or undefined when AI_PROVIDER is none. The API and the scheduler use the same. */
export function createLlm(config: {
  AI_PROVIDER: string;
  AI_API_KEY?: string;
  AI_MODEL: string;
  AI_EMBED_MODEL: string;
  AI_FREE_TIER: boolean;
  OPENAI_REGION: OpenAiRegion;
}): LlmClient | undefined {
  if (config.AI_PROVIDER === 'openai' && config.AI_API_KEY) {
    return new OpenAiClient(config.AI_API_KEY, config.AI_MODEL, fetch, config.AI_EMBED_MODEL, config.OPENAI_REGION);
  }
  return config.AI_PROVIDER === 'gemini' && config.AI_API_KEY
    ? new GeminiClient(config.AI_API_KEY, config.AI_MODEL, config.AI_FREE_TIER, fetch, config.AI_EMBED_MODEL)
    : undefined;
}
