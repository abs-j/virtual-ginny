/**
 * "Sign in with ChatGPT": lets the person running GINNY use their own ChatGPT plan
 * for conversation instead of OpenRouter credit. Follows OpenAI's flow for locally
 * hosted open-source apps: https://developers.openai.com/siwc/token-sharing-open-source
 *
 * Tokens stay on this machine in an owner-only file outside the repository. They are
 * never sent to the browser or logged. Voice, transcription and embeddings are not
 * part of a ChatGPT plan and stay on OpenRouter.
 */
import { createHash, createPublicKey, randomBytes, randomUUID, verify as verifySignature } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LlmError } from './errors.ts';
import { hedged } from './hedge.ts';
import type { ChatMessage, StreamEvent, ToolCall, ToolRunner } from './openrouter.ts';

/** Changed only by tests. */
export const endpoints = {
  issuer: 'https://auth.openai.com',
  authorize: 'https://auth.openai.com/api/accounts/authorize',
  token: 'https://auth.openai.com/api/accounts/oauth/token',
  revoke: 'https://auth.openai.com/api/accounts/oauth/revoke',
  jwks: 'https://auth.openai.com/.well-known/jwks.json',
  api: 'https://api.openai.com/v1',
  file: process.env.GINNY_CHATGPT_FILE ?? path.join(os.homedir(), '.config', 'virtual-ginny', 'chatgpt.json'),
};
const RESOURCE = 'https://api.openai.com/v1';
const PLAN_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
export const PREFIX = 'chatgpt/';

interface Tokens { accessToken: string; refreshToken: string | null; idToken: string | null; expiresAt: number; scopes: string[] }
/** The host id and client registration outlive signing out, so signing in again reuses them. */
interface Saved { hostId: string; clientId?: string; subject?: string; email?: string | null; tokens?: Tokens }
interface Model { id: string; label: string; efforts: string[] }

let saved: Saved | null = null;
let models: Model[] = [];
let problem: string | null = null;

function load(): Saved {
  if (saved) return saved;
  try { saved = JSON.parse(fs.readFileSync(endpoints.file, 'utf8')) as Saved; } catch { /* first run */ }
  if (!saved?.hostId) saved = { hostId: `urn:uuid:${randomUUID()}` };
  return saved;
}

function save(next: Saved) {
  saved = next;
  fs.mkdirSync(path.dirname(endpoints.file), { recursive: true, mode: 0o700 });
  const tmp = `${endpoints.file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, endpoints.file);
}

/** Tests only: forget what is in memory, as a restart would. */
export function reset() { saved = null; models = []; problem = null; pending.clear(); refreshing = null; }

export function connected(): boolean {
  const t = load().tokens;
  return !!t && t.scopes.includes(PLAN_SCOPE);
}

export function status() {
  return { connected: connected(), email: connected() ? load().email ?? null : null, problem, models: connected() ? models.map((m) => ({ id: PREFIX + m.id, label: `${m.label} (ChatGPT plan)` })) : [] };
}

// ------------------------------------------------------------------ signing in

const pending = new Map<string, { nonce: string; verifier: string; redirectUri: string; clientId: string | null; at: number }>();
const b64 = (b: Buffer) => b.toString('base64url');

/** Address of OpenAI's consent page for a fresh attempt. */
export function beginSignIn(port: number): string {
  const s = load();
  if (!fs.existsSync(endpoints.file)) save(s); // the host id must be stored before the first sign-in
  for (const [k, p] of pending) if (Date.now() - p.at > 15 * 60_000) pending.delete(k);
  const state = b64(randomBytes(32)), nonce = b64(randomBytes(32)), verifier = b64(randomBytes(48));
  const redirectUri = `http://127.0.0.1:${port}/auth/callback`;
  pending.set(state, { nonce, verifier, redirectUri, clientId: s.clientId ?? null, at: Date.now() });
  const u = new URL(endpoints.authorize);
  const q: Record<string, string> = {
    client_id: s.clientId ?? 'dynamic_agent_client', ext_agent_host_id: s.hostId, response_type: 'code', redirect_uri: redirectUri,
    scope: SCOPES, resource: RESOURCE, state, nonce, code_challenge_method: 'S256', code_challenge: b64(createHash('sha256').update(verifier).digest()),
  };
  if (!s.clientId) q.agent_name_hint = 'Virtual GINNY';
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
  return u.href;
}

async function tokenRequest(form: Record<string, string>): Promise<any> {
  const r = await fetch(endpoints.token, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form), signal: AbortSignal.timeout(20_000) });
  const j = (await r.json().catch(() => ({}))) as any;
  if (!r.ok) {
    const code = typeof j.error === 'string' ? j.error : j.error?.code;
    throw new LlmError(`ChatGPT sign-in: ${code ?? r.status}`, r.status, code);
  }
  return j;
}

async function verifyIdToken(token: string, clientId: string, nonce: string): Promise<{ sub: string; email: string | null }> {
  const [h, p, sig] = token.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString());
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  const { keys } = (await (await fetch(endpoints.jwks, { signal: AbortSignal.timeout(10_000) })).json()) as { keys: any[] };
  const jwk = keys.find((k) => k.kid === header.kid && k.kty === 'RSA');
  if (header.alg !== 'RS256' || !jwk || !verifySignature('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sig, 'base64url'))) throw new LlmError('ChatGPT sign-in: the identity token is not signed by OpenAI', 401);
  const now = Date.now() / 1000;
  const aud = [claims.aud].flat();
  if (claims.iss !== endpoints.issuer || !aud.includes(clientId) || !(claims.exp > now - 60) || claims.nonce !== nonce || typeof claims.sub !== 'string') throw new LlmError('ChatGPT sign-in: the identity token does not match this attempt', 401);
  return { sub: claims.sub, email: typeof claims.email === 'string' ? claims.email : null };
}

function toTokens(j: any, old?: Tokens): Tokens {
  if (typeof j.access_token !== 'string') throw new LlmError('ChatGPT sign-in: no access token', 502);
  return {
    accessToken: j.access_token, refreshToken: j.refresh_token ?? old?.refreshToken ?? null, idToken: j.id_token ?? old?.idToken ?? null,
    expiresAt: Date.now() + Number(j.expires_in ?? 3600) * 1000, scopes: typeof j.scope === 'string' ? j.scope.split(/\s+/) : old?.scopes ?? [],
  };
}

/** Handles the browser's return from OpenAI. Throws with a message fit to show. */
export async function finishSignIn(q: Record<string, unknown>): Promise<void> {
  const state = String(q.state ?? '');
  const attempt = pending.get(state);
  pending.delete(state);
  if (!attempt || Date.now() - attempt.at > 15 * 60_000) throw new LlmError('This sign-in has expired. Please start again from GINNY.', 400);
  if (q.error) throw new LlmError(q.error === 'access_denied' ? 'You chose not to connect ChatGPT. Nothing was changed.' : `OpenAI reported: ${String(q.error).slice(0, 80)}`, 400);
  const returned = typeof q.client_id === 'string' ? q.client_id : null;
  if (attempt.clientId && returned && returned !== attempt.clientId) throw new LlmError('OpenAI answered for a different registration. Please start again.', 400);
  const clientId = attempt.clientId ?? returned;
  if (!clientId || clientId === 'dynamic_agent_client' || typeof q.code !== 'string') throw new LlmError('OpenAI did not finish registering GINNY. Please try again.', 400);
  const j = await tokenRequest({ grant_type: 'authorization_code', client_id: clientId, code: q.code, code_verifier: attempt.verifier, redirect_uri: attempt.redirectUri, resource: RESOURCE });
  const who = await verifyIdToken(String(j.id_token ?? ''), clientId, attempt.nonce);
  const s = load();
  if (attempt.clientId && s.subject && s.subject !== who.sub) throw new LlmError('That is a different ChatGPT account from the one GINNY was registered with.', 400);
  const tokens = toTokens(j);
  save({ hostId: s.hostId, clientId, subject: who.sub, email: who.email, tokens });
  if (!tokens.scopes.includes(PLAN_SCOPE)) throw new LlmError('You are signed in, but use of your ChatGPT plan was not allowed. Start again and allow it to let GINNY use your plan.', 403);
  problem = null;
  await refreshModels();
}

/** Returns false when OpenAI could not confirm that the session has ended. */
export async function signOut(): Promise<boolean> {
  const s = load();
  const refreshToken = s.tokens?.refreshToken;
  let confirmed = true;
  if (refreshToken && s.clientId) {
    confirmed = await fetch(endpoints.revoke, { method: 'POST', body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token', client_id: s.clientId }), signal: AbortSignal.timeout(10_000) }).then((r) => r.ok, () => false);
  }
  save({ ...s, tokens: undefined });
  models = [];
  problem = null;
  return confirmed;
}

// ------------------------------------------------------------------ tokens and models

const DEAD = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);
let refreshing: Promise<void> | null = null;

async function accessToken(force = false): Promise<string> {
  const t = load().tokens;
  if (!t) throw new LlmError('Not signed in to ChatGPT', 401);
  if (!force && t.expiresAt - Date.now() > 120_000) return t.accessToken;
  // refresh tokens can be used once, so everyone shares one refresh
  refreshing ??= refresh().finally(() => { refreshing = null; });
  await refreshing;
  return load().tokens!.accessToken;
}

async function refresh() {
  // another GINNY on this computer may have renewed the shared sign-in already
  const before = load().tokens!;
  saved = null;
  const s = load();
  const t = s.tokens;
  if (!t) throw new LlmError('Signed out of ChatGPT', 401);
  if (t.accessToken !== before.accessToken && t.expiresAt - Date.now() > 120_000) return;
  try {
    if (!t.refreshToken) throw new LlmError('no refresh token', 401, 'invalid_grant');
    const j = await tokenRequest({ grant_type: 'refresh_token', client_id: s.clientId!, refresh_token: t.refreshToken, resource: RESOURCE });
    if (load().tokens !== t) throw new LlmError('Signed out of ChatGPT', 401);
    save({ ...s, tokens: toTokens(j, t) });
  } catch (e) {
    if (e instanceof LlmError && e.code && DEAD.has(e.code)) {
      save({ ...s, tokens: undefined });
      problem = 'Your ChatGPT sign-in has ended. Please connect it again in Settings.';
      throw new LlmError(problem, 401, e.code);
    }
    throw e;
  }
}

async function api(route: string, init: RequestInit = {}): Promise<globalThis.Response> {
  const call = async (force: boolean) => fetch(`${endpoints.api}${route}`, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await accessToken(force)}` } });
  const r = await call(false);
  return r.status === 401 ? call(true) : r;
}

export async function refreshModels(): Promise<void> {
  if (!connected()) return;
  const r = await api('/models', { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw await toError(r);
  const j = (await r.json()) as any;
  models = (j.models ?? []).filter((m: any) => m.visibility === 'list' && typeof m.slug === 'string').map((m: any) => ({
    id: m.slug, label: m.display_name ?? m.slug,
    efforts: (m.supported_reasoning_levels ?? []).map((e: any) => (typeof e === 'string' ? e : e.effort)).filter(Boolean),
  }));
}

/** Which of the plan's models does a job. `live` must start fast, `small` handles background chores, `deep` thinks. */
export function planModel(job: 'live' | 'small' | 'deep'): string {
  const wanted = { live: process.env.GINNY_CHATGPT_MODEL, small: process.env.GINNY_CHATGPT_SMALL_MODEL, deep: process.env.GINNY_CHATGPT_DEEP_MODEL }[job];
  const small = models.find((m) => /luna|mini/.test(m.id));
  // measured in conversation: sol starts speaking about a second sooner than the top model
  const quick = models.find((m) => /sol/.test(m.id));
  const pick = models.find((m) => m.id === wanted) ?? { live: quick, small, deep: undefined }[job] ?? models[0];
  return PREFIX + (pick?.id ?? wanted ?? 'gpt-6.2-sol');
}

export const isPlanModel = (m: string) => m.startsWith(PREFIX);
export const offers = (m: string) => connected() && models.some((x) => PREFIX + x.id === m);

// ------------------------------------------------------------------ talking to the model

async function toError(r: globalThis.Response): Promise<LlmError> {
  const text = await r.text();
  let code: string | undefined, message = text.slice(0, 200);
  try { const j = JSON.parse(text); code = j.error?.code ?? undefined; message = j.error?.message ?? j.detail ?? message; } catch { /* plain text */ }
  return explain(code, String(message), r.status);
}

function explain(code: string | undefined, message: string, status: number): LlmError {
  if (code === 'subscription_sharing_usage_limit_exceeded') {
    problem = 'Your ChatGPT plan has reached a usage limit.';
    return new LlmError(problem, 429, code);
  }
  if (code === 'subscription_sharing_user_not_eligible') {
    problem = 'ChatGPT says this account cannot share its plan with apps.';
    return new LlmError(problem, 403, code);
  }
  return new LlmError(`ChatGPT ${status}: ${message}`, status, code);
}

/** Chat-style messages to Responses input. The first system message becomes the (cacheable) instructions. */
export function toInput(messages: ChatMessage[]): { instructions?: string; input: unknown[] } {
  const plain = (c: ChatMessage['content']) => (typeof c === 'string' ? c : (c as any[]).map((p) => p.text ?? '').join('\n'));
  const [first, ...rest] = messages;
  const hasPersona = first?.role === 'system';
  const input = (hasPersona ? rest : messages).map((m) => {
    if (m.role === 'system') return { role: 'developer', content: plain(m.content) };
    if (m.role === 'assistant' || typeof m.content === 'string') return { role: m.role, content: plain(m.content) };
    return { role: 'user', content: (m.content as any[]).map((p) => (p.type === 'image_url' ? { type: 'input_image', image_url: p.image_url.url } : { type: 'input_text', text: p.text })) };
  });
  return { ...(hasPersona ? { instructions: plain(first.content) } : {}), input };
}

/** This route only accepts functions grouped in a namespace. */
function toTools(tools: any[]): unknown[] {
  const fns = tools.filter((t) => t.type === 'function').map((t) => ({ type: 'function', strict: false, ...t.function }));
  const out: unknown[] = tools.some((t) => t.type === 'web_search') ? [{ type: 'web_search' }] : [];
  if (fns.length) out.push({ type: 'namespace', name: 'ginny', description: 'Things GINNY can do while talking.', tools: fns });
  return out;
}

type PlanEvent = { d: string } | { item: any };

async function* respond(body: Record<string, unknown>, signal?: AbortSignal): AsyncGenerator<PlanEvent> {
  const r = await api('/responses', { method: 'POST', signal, body: JSON.stringify({ ...body, store: false, stream: true }) });
  if (!r.ok || !r.body) throw await toError(r);
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      let ev: any;
      try { ev = JSON.parse(line.slice(5)); } catch { continue; }
      if (ev.type === 'response.output_text.delta' && ev.delta) yield { d: ev.delta };
      else if (ev.type === 'response.output_item.done') yield { item: ev.item };
      else if (ev.type === 'response.completed') { problem = null; return; }
      else if (ev.type === 'response.failed' || ev.type === 'error') { const e = ev.response?.error ?? ev.error ?? ev; throw explain(e.code, String(e.message ?? 'failed'), 502); }
      else if (ev.type === 'response.incomplete') throw new LlmError(`ChatGPT stopped early: ${ev.response?.incomplete_details?.reason ?? 'unknown'}`, 502);
    }
  }
  throw new LlmError('ChatGPT closed the connection before finishing', 502);
}

export interface PlanOptions { model: string; signal?: AbortSignal; tools?: any[]; runTool?: ToolRunner; effort?: 'low' | 'medium' | 'high'; toolChoice?: 'auto' | 'none'; json?: boolean }
const MAX_TOOL_ROUNDS = 3;
/** A backup request uses the plan twice, so wait longer than with OpenRouter before sending one. */
const HEDGE_MS = Number(process.env.GINNY_CHATGPT_HEDGE_MS ?? 4000);

export async function* planStream(messages: ChatMessage[], opts: PlanOptions): AsyncGenerator<StreamEvent> {
  const id = opts.model.slice(PREFIX.length);
  const efforts = models.find((m) => m.id === id)?.efforts ?? [];
  // hidden reasoning delays the first word: use the least the model offers
  const effort = opts.effort ?? ['none', 'minimal', 'low'].find((e) => efforts.includes(e)) ?? 'low';
  const { instructions, input } = toInput(messages);
  // JSON mode is refused unless the input itself (not the instructions) mentions JSON
  if (opts.json) input.push({ role: 'developer', content: 'Answer with one JSON object.' });
  let said = '';
  for (let round = 0; ; round++) {
    const body: Record<string, unknown> = { model: id, instructions, input, reasoning: { effort }, include: ['reasoning.encrypted_content'] };
    if (opts.json) body.text = { format: { type: 'json_object' } };
    if (opts.tools?.length) {
      body.tools = toTools(opts.tools);
      if (round >= MAX_TOOL_ROUNDS || opts.toolChoice === 'none') body.tool_choice = 'none';
    }
    const items: any[] = [];
    const stream = opts.effort ? respond(body, opts.signal) : hedged((s) => respond(body, s), HEDGE_MS, opts.signal);
    for await (const ev of stream) {
      if ('item' in ev) { items.push(ev.item); continue; }
      let d = ev.d;
      if (/[.!?]$/.test(said) && /^[A-Z[]/.test(d)) d = ` ${d}`;
      said = (said + d).slice(-8);
      yield { d };
    }
    const calls = items.filter((i) => i.type === 'function_call');
    if (!calls.length || !opts.runTool || round >= MAX_TOOL_ROUNDS) return;
    // nothing is stored at OpenAI, so the next round carries the whole turn
    input.push(...items);
    for (const c of calls) {
      let output: string;
      try {
        const call: ToolCall = { id: c.call_id, name: c.name, args: JSON.parse(c.arguments || '{}') };
        output = await opts.runTool(call);
        yield { tool: call };
      } catch (e) { output = `Error: ${(e as Error).message}`; }
      input.push({ type: 'function_call_output', call_id: c.call_id, output });
    }
  }
}

export async function planText(messages: ChatMessage[], opts: PlanOptions): Promise<string> {
  let out = '';
  for await (const ev of planStream(messages, opts)) out += ev.d ?? '';
  return out;
}

export function warmPlan(): void {
  if (connected()) void api('/models', { signal: AbortSignal.timeout(5000) }).then((r) => r.arrayBuffer()).catch(() => undefined);
}
