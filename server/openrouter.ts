/**
 * Thin OpenRouter client. The API key never leaves the server.
 * Models are configurable through environment variables.
 */

export const config = {
  apiKey: process.env.OPENROUTER_API_KEY ?? '',
  baseUrl: process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1',
  chatModel: process.env.GINNY_CHAT_MODEL ?? 'anthropic/claude-haiku-5.5',
  fastModel: process.env.GINNY_FAST_MODEL ?? 'anthropic/claude-haiku-5.5',
  extractModel: process.env.GINNY_EXTRACT_MODEL ?? 'anthropic/claude-haiku-5.5',
  asrModel: process.env.GINNY_ASR_MODEL ?? 'whisper-large-v3',
  embedModel: process.env.GINNY_EMBED_MODEL ?? 'openai/text-embedding-3-small',
  asrLanguage: process.env.GINNY_ASR_LANGUAGE ?? 'en',
  maxTokens: Number(process.env.GINNY_MAX_TOKENS ?? 400),
};

/** Models the browser may request (anything else is replaced by the default). */
export const allowedModels = new Set(
  (process.env.GINNY_ALLOWED_MODELS ??
    'anthropic/claude-haiku-5.5,openai/gpt-5.6-luna,openai/gpt-4.1-nano,openai/gpt-4.1-mini,meta-llama/llama-4-scout')
    .split(',').map((s) => s.trim()).filter(Boolean),
);

export function hasKey(): boolean {
  return !!config.apiKey;
}

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string | unknown[] }

function headers() {
  return {
    Authorization: `Bearer ${config.apiKey}`,
    'Content-Type': 'application/json',
    'HTTP-Referer': 'http://localhost/virtual-ginny',
    'X-Title': 'Virtual GINNY',
  };
}

export class LlmError extends Error {
  constructor(message: string, public status = 500) { super(message); }
}

export async function chat(messages: ChatMessage[], opts: { model?: string; maxTokens?: number; json?: boolean; signal?: AbortSignal; temperature?: number } = {}): Promise<string> {
  if (!hasKey()) throw new LlmError('OPENROUTER_API_KEY is not set', 503);
  const body: Record<string, unknown> = {
    model: opts.model ?? config.chatModel,
    messages,
    max_tokens: Math.min(opts.maxTokens ?? config.maxTokens, 1200),
    temperature: opts.temperature ?? 0.7,
    // Hidden reasoning counts against max_tokens and delays the first token: off for a real-time robot.
    reasoning: { enabled: false },
  };
  if (opts.json) body.response_format = { type: 'json_object' };
  const r = await fetch(`${config.baseUrl}/chat/completions`, { method: 'POST', headers: headers(), body: JSON.stringify(body), signal: opts.signal });
  if (!r.ok) throw new LlmError(`OpenRouter ${r.status}: ${(await r.text()).slice(0, 300)}`, r.status);
  const j = (await r.json()) as { choices?: { message?: { content?: string } }[]; error?: { message: string } };
  if (j.error) throw new LlmError(j.error.message);
  return j.choices?.[0]?.message?.content ?? '';
}

/** Stream text deltas. Abort with the signal to stop generation (and billing). */
export async function* chatStream(messages: ChatMessage[], opts: { model?: string; maxTokens?: number; signal?: AbortSignal; temperature?: number } = {}): AsyncGenerator<string> {
  if (!hasKey()) throw new LlmError('OPENROUTER_API_KEY is not set', 503);
  const r = await fetch(`${config.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: headers(),
    signal: opts.signal,
    body: JSON.stringify({
      model: opts.model ?? config.chatModel,
      messages,
      stream: true,
      max_tokens: Math.min(opts.maxTokens ?? config.maxTokens, 1200),
      temperature: opts.temperature ?? 0.7,
      reasoning: { enabled: false },
    }),
  });
  if (!r.ok || !r.body) throw new LlmError(`OpenRouter ${r.status}: ${(await r.text()).slice(0, 300)}`, r.status);
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try {
        const j = JSON.parse(data);
        if (j.error) throw new LlmError(j.error.message ?? 'stream error');
        const c = j.choices?.[0]?.delta?.content;
        if (c) yield c as string;
      } catch (e) {
        if (e instanceof LlmError) throw e;
      }
    }
  }
}

const embedCache = new Map<string, Float32Array>();

export async function embed(texts: string[]): Promise<Float32Array[]> {
  if (!hasKey()) throw new LlmError('OPENROUTER_API_KEY is not set', 503);
  const missing = texts.filter((t) => !embedCache.has(t));
  if (missing.length) {
    const r = await fetch(`${config.baseUrl}/embeddings`, { method: 'POST', headers: headers(), body: JSON.stringify({ model: config.embedModel, input: missing }) });
    if (!r.ok) throw new LlmError(`embeddings ${r.status}: ${(await r.text()).slice(0, 200)}`, r.status);
    const j = (await r.json()) as { data: { embedding: number[]; index: number }[] };
    for (const d of j.data) {
      embedCache.set(missing[d.index], Float32Array.from(d.embedding));
    }
    if (embedCache.size > 2000) {
      const first = embedCache.keys().next().value;
      if (first !== undefined) embedCache.delete(first);
    }
  }
  return texts.map((t) => embedCache.get(t)!);
}

/** Transcribe a WAV utterance (ARIS used Whisper large-v3, which OpenRouter also serves). */
export async function transcribe(wav: Buffer): Promise<string> {
  if (!hasKey()) throw new LlmError('OPENROUTER_API_KEY is not set', 503);
  const form = new FormData();
  form.append('model', config.asrModel);
  if (config.asrLanguage) form.append('language', config.asrLanguage);
  form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'utterance.wav');
  const r = await fetch(`${config.baseUrl}/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${config.apiKey}` }, body: form });
  if (!r.ok) throw new LlmError(`transcription ${r.status}: ${(await r.text()).slice(0, 200)}`, r.status);
  const j = (await r.json()) as { text?: string };
  return cleanTranscript(j.text ?? '');
}

export function cleanTranscript(text: string): string {
  let t = text.trim();
  t = t.replace(/^(sure|okay|ok|certainly)[,!.]?\s*(here('s| is) (the )?(verbatim )?transcript(ion)?( of the audio)?:?)?\s*/i, '');
  t = t.replace(/^(here('s| is) (the )?(verbatim )?transcript(ion)?( of the audio)?:?)\s*/i, '');
  t = t.replace(/^["“](.*)["”]$/s, '$1').trim();
  return t;
}

/**
 * Keep a warm HTTPS connection to OpenRouter so the first token of a turn does
 * not pay for DNS + TCP + TLS setup (measured: several hundred ms through a proxy).
 */
export function keepWarm(intervalMs = 20000): () => void {
  if (!hasKey()) return () => undefined;
  const ping = () => fetch(`${config.baseUrl}/key`, { headers: { Authorization: `Bearer ${config.apiKey}` } }).then((r) => r.arrayBuffer()).catch(() => undefined);
  void ping();
  const t = setInterval(ping, intervalMs);
  t.unref();
  return () => clearInterval(t);
}
