import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as plan from '../server/chatgpt';
import type { ToolCall } from '../server/openrouter';
import { mockOpenAI } from './openai-mock';

let mock: Awaited<ReturnType<typeof mockOpenAI>>;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ginny-plan-'));
let n = 0;
beforeAll(async () => { mock = await mockOpenAI(); });
afterAll(async () => { await mock.close(); fs.rmSync(dir, { recursive: true }); });
beforeEach(() => {
  Object.assign(plan.endpoints, mock.endpoints, { file: path.join(dir, `sub${++n}`, 'chatgpt.json') });
  Object.assign(mock.state, { tokenCalls: [], bodies: [], revoked: [], deny: false, scope: null, badNonce: false, badKey: false, refreshError: null, limit: false, script: null });
  plan.reset();
});

/** What the browser does: follow OpenAI's redirect back. */
const visit = async (url = plan.beginSignIn(8787)) => Object.fromEntries(new URL((await fetch(url, { redirect: 'manual' })).headers.get('location')!).searchParams);
const signIn = async () => plan.finishSignIn(await visit());
const onDisk = () => JSON.parse(fs.readFileSync(plan.endpoints.file, 'utf8'));
const expire = () => { const s = onDisk(); s.tokens.expiresAt = 0; fs.writeFileSync(plan.endpoints.file, JSON.stringify(s)); plan.reset(); };
const ask = async (opts = {}) => { let t = ''; for await (const e of plan.planStream([{ role: 'system', content: 'persona' }, { role: 'system', content: 'state' }, { role: 'user', content: 'hi' }], { model: 'chatgpt/gpt-big', ...opts })) t += e.d ?? ''; return t; };

describe('signing in with ChatGPT', () => {
  it('registers once, keeps tokens in an owner-only file and lists the models', async () => {
    await signIn();
    expect(plan.status()).toMatchObject({ connected: true, email: 'tester@example.com', problem: null });
    expect(plan.status().models.map((m) => m.id)).toEqual(['chatgpt/gpt-big', 'chatgpt/gpt-luna']);
    expect(fs.statSync(plan.endpoints.file).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(plan.status())).not.toMatch(/access\d|refresh\d/);
    const again = new URL(plan.beginSignIn(9999)).searchParams;
    expect(again.get('client_id')).toBe('oaiapp_test');
    expect(again.get('ext_agent_host_id')).toBe(onDisk().hostId);
    expect(again.has('agent_name_hint')).toBe(false);
  });
  it('rejects a forged or repeated return', async () => {
    await expect(plan.finishSignIn({ state: 'made-up', code: 'x', client_id: 'oaiapp_evil' })).rejects.toThrow(/expired/);
    const q = await visit();
    await plan.finishSignIn(q);
    await expect(plan.finishSignIn(q)).rejects.toThrow(/expired/);
  });
  it.each([['badNonce', /does not match/], ['badKey', /not signed/]] as const)('rejects an identity token with %s', async (flag, why) => {
    mock.state[flag] = true;
    await expect(signIn()).rejects.toThrow(why);
    expect(plan.connected()).toBe(false);
  });
  it('stays disconnected when the person declines or withholds plan use', async () => {
    mock.state.deny = true;
    await expect(signIn()).rejects.toThrow(/chose not/);
    mock.state.deny = false; mock.state.scope = 'openid email';
    await expect(signIn()).rejects.toThrow(/not allowed/);
    expect(plan.connected()).toBe(false);
  });
  it('signs out at OpenAI and here, but remembers the registration', async () => {
    await signIn();
    const token = onDisk().tokens.refreshToken;
    expect(await plan.signOut()).toBe(true);
    expect(mock.state.revoked).toEqual([token]);
    expect(onDisk()).toMatchObject({ clientId: 'oaiapp_test' });
    expect(onDisk().tokens).toBeUndefined();
  });
});

describe('keeping the session', () => {
  it('refreshes once for simultaneous requests and stores the replacement', async () => {
    await signIn(); expire(); mock.state.tokenCalls = [];
    expect(await Promise.all([ask(), ask(), ask()])).toHaveLength(3);
    expect(mock.state.tokenCalls).toHaveLength(1);
    expect(onDisk().tokens.refreshToken).toBe(mock.state.refresh);
  });
  it('picks up a renewal made by another running copy', async () => {
    await signIn();
    const old = onDisk(); old.tokens.expiresAt = 0; old.tokens.accessToken = 'old';
    const fresh = onDisk();
    fs.writeFileSync(plan.endpoints.file, JSON.stringify(old)); plan.reset(); plan.connected(); // this copy holds the old one
    fs.writeFileSync(plan.endpoints.file, JSON.stringify(fresh)); mock.state.tokenCalls = [];
    expect(await ask()).toMatch(/Hello/);
    expect(mock.state.tokenCalls).toHaveLength(0);
  });
  it('asks to sign in again when the session is dead, but not after a hiccup', async () => {
    await signIn(); expire(); mock.state.refreshError = 'temporarily_unavailable';
    await expect(ask()).rejects.toThrow();
    expect(plan.connected()).toBe(true);
    mock.state.refreshError = 'invalid_grant';
    await expect(ask()).rejects.toThrow(/connect it again/);
    expect(plan.status()).toMatchObject({ connected: false, problem: expect.stringMatching(/ended/) });
  });
});

describe('talking through the plan', () => {
  beforeEach(signIn);
  it('streams a reply in the accepted request format', async () => {
    expect(await ask()).toBe('[[happy]] Hello from your plan.');
    expect(mock.state.bodies[0]).toMatchObject({ model: 'gpt-big', instructions: 'persona', reasoning: { effort: 'low' }, input: [{ role: 'developer', content: 'state' }, { role: 'user', content: 'hi' }] });
  });
  it('asks for JSON in a way the API accepts', async () => {
    expect(await plan.planText([{ role: 'system', content: 'Extract facts as JSON.' }, { role: 'user', content: 'I keep bees' }], { model: 'chatgpt/gpt-luna', json: true })).toMatch(/Hello/);
  });
  it('sends camera pictures', () => {
    expect(plan.toInput([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:x' } }, { type: 'text', text: 'look' }] }]).input).toEqual([{ role: 'user', content: [{ type: 'input_image', image_url: 'data:x' }, { type: 'input_text', text: 'look' }] }]);
  });
  it('runs a tool and carries the turn into the next round', async () => {
    const reasoning = { type: 'reasoning', encrypted_content: 'secret' }, call = { type: 'function_call', call_id: 'c1', name: 'set_reminder', arguments: '{"seconds":5}' };
    mock.state.script = (b) => (b.input.some((i: any) => i.type === 'function_call_output')
      ? [{ type: 'response.output_text.delta', delta: 'Done.' }, { type: 'response.completed' }]
      : [{ type: 'response.output_text.delta', delta: 'On it.' }, { type: 'response.output_item.done', item: reasoning }, { type: 'response.output_item.done', item: call }, { type: 'response.completed' }]);
    const ran: ToolCall[] = [];
    const text = await ask({ tools: [{ type: 'function', function: { name: 'set_reminder', description: '', parameters: {} } }], runTool: async (c: ToolCall) => { ran.push(c); return 'ok'; } });
    expect(text).toBe('On it. Done.');
    expect(ran).toEqual([{ id: 'c1', name: 'set_reminder', args: { seconds: 5 } }]);
    expect(mock.state.bodies[0].tools[0]).toMatchObject({ type: 'namespace', tools: [{ type: 'function', name: 'set_reminder' }] });
    expect(mock.state.bodies[1].input.slice(-3)).toEqual([reasoning, call, { type: 'function_call_output', call_id: 'c1', output: 'ok' }]);
  });
  it('reports a usage limit, and an answer that was cut off', async () => {
    mock.state.limit = true;
    await expect(ask()).rejects.toThrow(/usage limit/);
    expect(plan.status().problem).toMatch(/usage limit/);
    mock.state.limit = false; mock.state.script = () => [{ type: 'response.output_text.delta', delta: 'Hel' }];
    await expect(ask()).rejects.toThrow(/before finishing/);
  });
});
