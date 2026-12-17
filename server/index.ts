import express, { type Request, type Response } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SocialWorldModel } from './memory.ts';
import { chat, chatStream, config, allowedModels, embed, hasKey, transcribe, keepWarm, LlmError, type ChatMessage } from './openrouter.ts';
import { extractAndApply } from './extractor.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.env.GINNY_DATA_DIR ?? path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });

export const swm = new SocialWorldModel(process.env.GINNY_DB ?? path.join(dataDir, 'ginny.sqlite'), hasKey() ? embed : null);

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

// --- crude per-process rate limit to cap API spend from a runaway client ---
let windowStart = Date.now();
let windowCount = 0;
const MAX_PER_MIN = Number(process.env.GINNY_MAX_LLM_PER_MIN ?? 120);
function rateLimited(res: Response): boolean {
  const now = Date.now();
  if (now - windowStart > 60_000) { windowStart = now; windowCount = 0; }
  if (++windowCount > MAX_PER_MIN) { res.status(429).json({ error: 'rate limited' }); return true; }
  return false;
}

function pickModel(m: unknown, fallback: string): string {
  return typeof m === 'string' && allowedModels.has(m) ? m : fallback;
}

function sanitizeMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) throw new LlmError('messages must be an array', 400);
  return raw.slice(-60).map((m: any) => {
    if (!['system', 'user', 'assistant'].includes(m?.role) || typeof m?.content !== 'string') throw new LlmError('bad message', 400);
    return { role: m.role, content: m.content.slice(0, 20000) };
  });
}

function fail(res: Response, e: unknown) {
  const status = e instanceof LlmError ? e.status : 500;
  if (!res.headersSent) res.status(status >= 400 && status < 600 ? status : 500).json({ error: (e as Error).message });
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, llm: hasKey(), models: { chat: config.chatModel, fast: config.fastModel, asr: config.asrModel, embed: config.embedModel, extract: config.extractModel }, allowedModels: [...allowedModels] });
});

// ------------------------------------------------------------------ LLM proxy

app.post('/api/chat', async (req, res) => {
  if (rateLimited(res)) return;
  try {
    const t0 = performance.now();
    const text = await chat(sanitizeMessages(req.body.messages), { model: pickModel(req.body.model, config.chatModel), maxTokens: req.body.maxTokens, json: !!req.body.json, temperature: req.body.temperature });
    res.json({ text, ms: performance.now() - t0 });
  } catch (e) { fail(res, e); }
});

/** Server-sent events: `data: {"d": "<delta>"}` ... `data: {"done": true}` */
app.post('/api/chat/stream', async (req: Request, res: Response) => {
  if (rateLimited(res)) return;
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  try {
    const messages = sanitizeMessages(req.body.messages);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const t0 = performance.now();
    let first = true;
    for await (const d of chatStream(messages, { model: pickModel(req.body.model, config.chatModel), maxTokens: req.body.maxTokens, signal: ac.signal, temperature: req.body.temperature })) {
      if (first) { res.write(`data: ${JSON.stringify({ ttft: performance.now() - t0 })}\n\n`); first = false; }
      res.write(`data: ${JSON.stringify({ d })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ done: true, ms: performance.now() - t0 })}\n\n`);
    res.end();
  } catch (e) {
    if (ac.signal.aborted) return;
    if (res.headersSent) { res.write(`data: ${JSON.stringify({ error: (e as Error).message })}\n\n`); res.end(); }
    else fail(res, e);
  }
});

/** ARIS-style whole-utterance ASR. Body: audio/wav. */
app.post('/api/asr', express.raw({ type: ['audio/wav', 'application/octet-stream'], limit: '10mb' }), async (req, res) => {
  if (rateLimited(res)) return;
  try {
    const t0 = performance.now();
    const text = await transcribe(req.body as Buffer);
    res.json({ text, ms: performance.now() - t0 });
  } catch (e) { fail(res, e); }
});

// ------------------------------------------------------------------ Social World Model

app.get('/api/memory', (_req, res) => res.json(swm.snapshot()));

app.post('/api/memory/person', (req, res) => {
  const p = req.body.id ? swm.ensurePerson(String(req.body.id)) : swm.createPerson(req.body.name ?? null);
  res.json(p);
});

app.post('/api/memory/retrieve', async (req, res) => {
  try {
    const r = await swm.retrieve(req.body.personId ?? null, String(req.body.query ?? ''), { topK: req.body.topK, recentK: req.body.recentK });
    res.json(r);
  } catch (e) { fail(res, e); }
});

app.post('/api/memory/message', async (req, res) => {
  try {
    const { personId, sessionId, role, text } = req.body;
    if (!personId || !text || !['user', 'assistant'].includes(role)) return res.status(400).json({ error: 'personId, role, text required' });
    res.json(await swm.addMessage(String(personId), String(sessionId ?? 'default'), role, String(text).slice(0, 4000)));
  } catch (e) { fail(res, e); }
});

app.post('/api/memory/extract', async (req, res) => {
  try {
    const t0 = performance.now();
    const r = await extractAndApply(swm, String(req.body.personId), String(req.body.text ?? ''), req.body.useLlm !== false);
    res.json({ ...r, ms: performance.now() - t0 });
  } catch (e) { fail(res, e); }
});

app.get('/api/faces', (_req, res) => res.json(swm.faceGallery()));

app.post('/api/faces/enroll', (req, res) => {
  try {
    const { personId, descriptors, consent, name } = req.body;
    if (consent !== true) return res.status(400).json({ error: 'explicit consent is required' });
    const p = swm.enrollFace(String(personId ?? crypto.randomUUID()), descriptors, true, name);
    res.json(p);
  } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});

app.delete('/api/faces/:id', (req, res) => { swm.revokeBiometrics(req.params.id); res.json({ ok: true }); });
app.delete('/api/memory/person/:id', (req, res) => { swm.deletePerson(req.params.id); res.json({ ok: true }); });
app.delete('/api/memory/person/:id/messages', (req, res) => { swm.clearMessages(req.params.id); res.json({ ok: true }); });
app.delete('/api/memory/fact/:id', (req, res) => { swm.deleteFact(req.params.id); res.json({ ok: true }); });
app.delete('/api/memory/relationship/:id', (req, res) => { swm.deleteRelationship(req.params.id); res.json({ ok: true }); });
app.delete('/api/memory', (_req, res) => { swm.deleteAll(); res.json({ ok: true }); });
app.get('/api/memory/person/:id/export', (req, res) => res.json(swm.exportPerson(req.params.id)));

// ------------------------------------------------------------------ experiment logs

const trialsFile = path.join(dataDir, 'trials.jsonl');
app.post('/api/trials', (req, res) => {
  fs.appendFileSync(trialsFile, JSON.stringify({ ...req.body, savedAt: new Date().toISOString() }) + '\n');
  res.json({ ok: true });
});
app.get('/api/trials', (_req, res) => {
  const rows = fs.existsSync(trialsFile) ? fs.readFileSync(trialsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  res.json(rows);
});
app.delete('/api/trials', (_req, res) => { if (fs.existsSync(trialsFile)) fs.unlinkSync(trialsFile); res.json({ ok: true }); });

// ------------------------------------------------------------------ static (production)

const dist = path.join(root, 'dist');
if (process.env.NODE_ENV === 'production' && fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? '127.0.0.1';
if (process.env.GINNY_NO_LISTEN !== '1') {
  keepWarm();
  app.listen(port, host, () => {
    console.log(`GINNY server on http://${host}:${port}  (LLM: ${hasKey() ? config.chatModel : 'disabled - set OPENROUTER_API_KEY'})`);
  });
}

export default app;
