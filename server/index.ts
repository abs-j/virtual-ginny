import express, { type Request, type Response } from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SocialWorldModel } from './memory.ts';
import { canChat, chat, chatStream, config, allowedModels, modelFor, speak, VOICES, embed, hasKey, transcribe, warmUp, LlmError, type ChatMessage } from './openrouter.ts';
import * as plan from './chatgpt.ts';
import { extractAndApply } from './extractor.ts';
import { runTool, thinkDeeper, toolDefinitions } from './tools.ts';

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
let speechCount = 0;
function rateLimited(res: Response, kind: 'llm' | 'speech' = 'llm'): boolean {
  const now = Date.now();
  if (now - windowStart > 60_000) { windowStart = now; windowCount = 0; speechCount = 0; }
  if (kind === 'speech') {
    if (++speechCount > MAX_PER_MIN) { res.status(429).json({ error: 'rate limited' }); return true; }
    return false;
  }
  if (++windowCount > MAX_PER_MIN) { res.status(429).json({ error: 'rate limited' }); return true; }
  return false;
}

function pickModel(m: unknown, fallback: string): string {
  return typeof m === 'string' && ((hasKey() && allowedModels.has(m)) || plan.offers(m)) ? m : fallback;
}

function sanitizeMessages(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) throw new LlmError('messages must be an array', 400);
  return raw.slice(-60).map((m: any) => {
    if (!['system', 'user', 'assistant'].includes(m?.role) || !(typeof m?.content === 'string' || (m?.role === 'user' && Array.isArray(m?.content)))) throw new LlmError('bad message', 400);
    if (Array.isArray(m.content)) return { role: m.role, content: m.content.slice(0, 4).map(sanitizePart) };
    // the first system message is the fixed persona: cache it (with the tool definitions) for speed and cost
    if (m.cache === true && m.role === 'system') return { role: m.role, content: [{ type: 'text', text: m.content.slice(0, 20000), cache_control: { type: 'ephemeral' } }] };
    return { role: m.role, content: m.content.slice(0, 20000) };
  });
}

/** Only text and inline JPEG camera frames; never remote URLs. */
function sanitizePart(p: any): unknown {
  if (p?.type === 'text' && typeof p.text === 'string') return { type: 'text', text: p.text.slice(0, 20000) };
  const url = p?.image_url?.url;
  if (p?.type === 'image_url' && typeof url === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(url) && url.length < 600_000) return { type: 'image_url', image_url: { url } };
  throw new LlmError('bad message part', 400);
}

function fail(res: Response, e: unknown) {
  const status = e instanceof LlmError ? e.status : 500;
  if (!res.headersSent) res.status(status >= 400 && status < 600 ? status : 500).json({ error: (e as Error).message });
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, llm: canChat(), speech: hasKey(), models: { chat: modelFor('chat'), fast: config.fastModel, asr: config.asrModel, embed: config.embedModel, extract: modelFor('extract') }, allowedModels: [...plan.status().models, ...(hasKey() ? [...allowedModels].map((id) => ({ id, label: id })) : [])], chatgpt: plan.status(), voices: Object.entries(VOICES).map(([id, v]) => ({ id, label: v.label })), voice: config.voice, webSearch: config.webSearch });
});

// ------------------------------------------------------------------ Sign in with ChatGPT

/** Only this computer, and only GINNY's own page, may start or end a sign-in. */
function ownPage(req: Request, res: Response): boolean {
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? '');
  const site = req.headers['sec-fetch-site'];
  if (local && (site === undefined || site === 'same-origin' || site === 'none')) return true;
  res.status(403).json({ error: 'only available from GINNY on this computer' });
  return false;
}
app.get('/api/chatgpt/start', (req, res) => { if (ownPage(req, res)) { res.setHeader('Cache-Control', 'no-store'); res.redirect(plan.beginSignIn(port)); } });
app.post('/api/chatgpt/signout', async (req, res) => { if (ownPage(req, res)) res.json({ confirmed: await plan.signOut() }); });
app.get('/auth/callback', async (req, res) => {
  let title = 'ChatGPT is connected', text = 'GINNY can now use your ChatGPT plan. You can close this tab and go back to her.';
  try { await plan.finishSignIn(req.query); } catch (e) {
    if (!(e instanceof LlmError)) console.error('ChatGPT sign-in failed:', (e as Error).name);
    title = 'Not connected'; text = e instanceof LlmError ? e.message : 'Something went wrong. Please try again from GINNY.';
  }
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
  res.send(`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:17px system-ui;background:#0d1220;color:#e8ecf6;display:grid;place-items:center;height:90vh"><main><h1>${title}</h1><p>${esc(text)}</p></main><script>history.replaceState(null,'','/auth/done')</script>`);
});

// ------------------------------------------------------------------ LLM proxy

app.post('/api/chat', async (req, res) => {
  if (rateLimited(res)) return;
  try {
    const t0 = performance.now();
    const text = await chat(sanitizeMessages(req.body.messages), { model: pickModel(req.body.model, modelFor('chat')), maxTokens: req.body.maxTokens, json: !!req.body.json, temperature: req.body.temperature });
    res.json({ text, ms: performance.now() - t0 });
  } catch (e) { fail(res, e); }
});

/** Server-sent events: `data: {"d": "<delta>"}`, `{"tool": {name, args}}` ... `data: {"done": true}` */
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
    const personId = typeof req.body.personId === 'string' ? req.body.personId : null;
    const tools = req.body.tools ? toolDefinitions() : undefined;
    for await (const ev of chatStream(messages, { model: pickModel(req.body.model, modelFor('chat')), maxTokens: req.body.maxTokens, signal: ac.signal, temperature: req.body.temperature, tools, toolChoice: req.body.tools === 'none' ? 'none' : 'auto', runTool: (c) => runTool(swm, personId, c) })) {
      if (first) { res.write(`data: ${JSON.stringify({ ttft: performance.now() - t0 })}\n\n`); first = false; }
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ done: true, ms: performance.now() - t0 })}\n\n`);
    res.end();
  } catch (e) {
    if (ac.signal.aborted) return;
    if (res.headersSent) { res.write(`data: ${JSON.stringify({ error: (e as Error).message })}\n\n`); res.end(); }
    else fail(res, e);
  }
});

app.post('/api/warm', (_req, res) => { warmUp(); res.status(204).end(); });

app.post('/api/think', async (req, res) => {
  if (rateLimited(res)) return;
  try {
    const task = String(req.body.task ?? '').trim().slice(0, 2000);
    if (!task) return res.status(400).json({ error: 'task required' });
    const t0 = performance.now();
    const text = await thinkDeeper(swm, task, String(req.body.context ?? '').slice(-6000), typeof req.body.personId === 'string' ? req.body.personId : null, AbortSignal.timeout(120_000));
    res.json({ text, ms: performance.now() - t0 });
  } catch (e) { fail(res, e); }
});

/** Streaming neural speech: 24 kHz mono 16-bit PCM. */
app.post('/api/tts', async (req, res) => {
  if (rateLimited(res, 'speech')) return;
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  try {
    const text = String(req.body.text ?? '').trim().slice(0, 1200);
    if (!text) return res.status(400).json({ error: 'text required' });
    const audio = speak(text, String(req.body.voice ?? ''), typeof req.body.emotion === 'string' ? req.body.emotion : undefined, ac.signal);
    for await (const chunk of audio) {
      if (!res.headersSent) { res.setHeader('Content-Type', 'application/octet-stream'); res.setHeader('Cache-Control', 'no-store'); }
      res.write(chunk);
    }
    res.end();
  } catch (e) {
    if (ac.signal.aborted) return;
    if (res.headersSent) res.destroy(); else fail(res, e);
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
    const r = await extractAndApply(swm, String(req.body.personId), String(req.body.text ?? ''), req.body.useLlm !== false, typeof req.body.previous === 'string' ? req.body.previous.slice(0, 1000) : undefined);
    res.json({ ...r, ms: performance.now() - t0 });
  } catch (e) { fail(res, e); }
});

// An anonymous guest turned out to be someone already known: keep what they said so far.
app.post('/api/memory/merge', (req, res) => {
  const from = swm.getPerson(String(req.body.from)), to = swm.getPerson(String(req.body.to));
  const ok = !!from && !!to && from.id !== to.id && !from.name && !from.hasFace;
  if (ok) swm.mergeInto(from.id, to.id);
  res.json({ ok });
});

app.post('/api/memory/fact', async (req, res) => {
  try {
    const { personId, text } = req.body;
    if (!personId || !text) return res.status(400).json({ error: 'personId, text required' });
    res.json(await swm.addFact(String(personId), 'attribute', String(text).slice(0, 500)));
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
  // Timings only for live conversation: the words may be someone else's, and would outlive "forget person".
  const row = { ...req.body };
  if ((row.scenario ?? 'live') === 'live') row.text = '';
  fs.appendFileSync(trialsFile, JSON.stringify({ ...row, savedAt: new Date().toISOString() }) + '\n');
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
  warmUp();
  void plan.refreshModels().catch((e) => console.warn(`ChatGPT: ${(e as Error).message}`));
  app.listen(port, host, () => {
    console.log(`GINNY server on http://${host}:${port}  (LLM: ${canChat() ? modelFor('chat') : 'disabled - connect ChatGPT in Settings or set OPENROUTER_API_KEY'})`);
  });
}

export default app;
