/** Stand-in for OpenAI's sign-in, model list and Responses API, following the published flow. */
import http from 'node:http';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { AddressInfo } from 'node:net';

const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

export async function mockOpenAI() {
  const state = {
    tokenCalls: [] as Record<string, string>[], bodies: [] as any[], revoked: [] as string[],
    deny: false, scope: null as string | null, badNonce: false, badKey: false, refreshError: null as string | null, limit: false,
    access: '', refresh: '', n: 0,
    /** events for each Responses call */
    script: null as ((body: any) => any[]) | null,
  };
  const codes = new Map<string, URLSearchParams>();
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const idToken = (aud: string, nonce?: string) => {
    const now = Math.floor(Date.now() / 1000);
    const body = `${enc({ alg: 'RS256', kid: 'k1' })}.${enc({ iss: 'https://auth.openai.com', aud, sub: 'user-1', email: 'tester@example.com', iat: now, exp: now + 3600, nonce })}`;
    return `${body}.${sign('RSA-SHA256', Buffer.from(body), (state.badKey ? other : key).privateKey).toString('base64url')}`;
  };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://x');
    let raw = ''; for await (const c of req) raw += c;
    const json = (status: number, o: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/authorize') {
      const q = u.searchParams, back = new URL(q.get('redirect_uri')!);
      back.searchParams.set('state', q.get('state')!);
      if (state.deny) back.searchParams.set('error', 'access_denied');
      else {
        const code = `code${++state.n}`; codes.set(code, q);
        back.searchParams.set('code', code);
        if (q.get('client_id') === 'dynamic_agent_client') back.searchParams.set('client_id', 'oaiapp_test');
      }
      res.writeHead(302, { Location: back.href }); return res.end();
    }
    if (u.pathname === '/jwks') return json(200, { keys: [{ ...key.publicKey.export({ format: 'jwk' }), kid: 'k1' }] });
    if (u.pathname === '/revoke') { state.revoked.push(new URLSearchParams(raw).get('token')!); return json(200, {}); }
    if (u.pathname === '/token') {
      const f = Object.fromEntries(new URLSearchParams(raw)); state.tokenCalls.push(f);
      let nonce: string | undefined;
      if (f.grant_type === 'refresh_token') {
        if (state.refreshError || f.refresh_token !== state.refresh) return json(400, { error: state.refreshError ?? 'refresh_token_reused' });
      } else {
        const q = codes.get(f.code); codes.delete(f.code);
        if (!q || q.get('redirect_uri') !== f.redirect_uri || createHash('sha256').update(f.code_verifier).digest('base64url') !== q.get('code_challenge')) return json(400, { error: 'invalid_grant' });
        nonce = state.badNonce ? 'other' : q.get('nonce')!;
      }
      state.access = `access${++state.n}`; state.refresh = `refresh${state.n}`;
      return json(200, { access_token: state.access, refresh_token: state.refresh, id_token: idToken(f.client_id, nonce), token_type: 'Bearer', expires_in: 3600, scope: state.scope ?? 'chatgpt.tokens.use.direct email offline_access openid profile resource.invoke' });
    }
    if (req.headers.authorization !== `Bearer ${state.access}`) return json(401, { detail: 'bad token' });
    if (u.pathname === '/v1/models') return json(200, { models: [{ slug: 'gpt-big', display_name: 'GPT Big', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] }, { slug: 'gpt-luna', display_name: 'GPT Luna', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }] }, { slug: 'hidden', visibility: 'hide' }] });
    if (u.pathname === '/v1/responses') {
      const body = JSON.parse(raw); state.bodies.push(body);
      // the rules in "Preview limitations"
      if (body.text?.format?.type === 'json_object' && !/json/i.test(JSON.stringify(body.input))) return json(400, { error: { message: "input must contain the word 'json'" } });
      const banned = ['max_output_tokens', 'temperature', 'metadata', 'user', 'previous_response_id'].filter((k) => k in body);
      if (banned.length || body.store !== false || body.stream !== true || body.input.some((i: any) => i.role === 'system') || (body.tools ?? []).some((t: any) => t.type === 'function')) return json(400, { error: { code: 'subscription_sharing_unsupported_capability', message: banned.join() || 'bad request' } });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const events = state.limit ? [{ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } } }] : state.script?.(body) ?? [...['[[happy]] ', 'Hello ', 'from your plan.'].map((delta) => ({ type: 'response.output_text.delta', delta })), { type: 'response.completed' }];
      for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      return res.end();
    }
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { state, base, endpoints: { authorize: `${base}/authorize`, token: `${base}/token`, revoke: `${base}/revoke`, jwks: `${base}/jwks`, api: `${base}/v1` }, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
