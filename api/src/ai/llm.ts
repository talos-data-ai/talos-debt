/**
 * The AI model behind one small interface, so the provider can be swapped by
 * configuration (CLAUDE.md). Today: Google Gemini. Tests use a fake.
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

export interface LlmClient {
  generateJson(req: LlmRequest): Promise<LlmResponse>;
}

export class LlmError extends Error {}

export class GeminiClient implements LlmClient {
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly freeTier: boolean,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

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
          generationConfig: { responseMimeType: 'application/json', temperature: 0.2, maxOutputTokens: 1024 },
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

/** The configured AI model, or undefined when AI_PROVIDER is none. The API and the scheduler use the same. */
export function createLlm(config: { AI_PROVIDER: string; AI_API_KEY?: string; AI_MODEL: string; AI_FREE_TIER: boolean }): LlmClient | undefined {
  return config.AI_PROVIDER === 'gemini' && config.AI_API_KEY
    ? new GeminiClient(config.AI_API_KEY, config.AI_MODEL, config.AI_FREE_TIER)
    : undefined;
}
