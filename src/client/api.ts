export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export interface ChatMsg {
  role: 'system' | 'user' | 'assistant';
  content: string | ContentPart[];
  /** fixed text worth caching on the provider (system messages only) */
  cache?: boolean;
}
export interface ToolEvent { id: string; name: string; args: Record<string, unknown> }
export interface StreamEvent { d?: string; tool?: ToolEvent; ttft?: number; done?: boolean; error?: string }

async function json<T>(r: Response): Promise<T> {
  if (!r.ok) {
    let msg = `${r.status}`;
    try { msg = (await r.json()).error ?? msg; } catch { /* ignore */ }
    throw new Error(msg);
  }
  return r.json() as Promise<T>;
}

export const api = {
  health: () => fetch('/api/health').then((r) => json<{ ok: boolean; llm: boolean; models: Record<string, string>; speech: boolean; allowedModels: { id: string; label: string }[]; chatgpt: { connected: boolean; email: string | null; problem: string | null }; voices: { id: string; label: string }[]; voice: string; webSearch: boolean }>(r)),

  chat: (messages: ChatMsg[], opts: { model?: string; maxTokens?: number; json?: boolean; temperature?: number } = {}) =>
    fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages, ...opts }) }).then((r) => json<{ text: string; ms: number }>(r)),

  /** Streams text deltas; abort with the signal. Calls onFirst with server-side TTFT. */
  async *chatStream(messages: ChatMsg[], opts: { model?: string; maxTokens?: number; signal?: AbortSignal; temperature?: number; tools?: boolean | 'none'; personId?: string } = {}): AsyncGenerator<StreamEvent> {
    const r = await fetch('/api/chat/stream', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: opts.signal,
      body: JSON.stringify({ messages, model: opts.model, maxTokens: opts.maxTokens, temperature: opts.temperature, tools: opts.tools, personId: opts.personId }),
    });
    if (!r.ok || !r.body) throw new Error(`stream ${r.status}: ${await r.text()}`);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (chunk.startsWith('data: ')) yield JSON.parse(chunk.slice(6));
      }
    }
  },

  asr: (wav: Blob) => fetch('/api/asr', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav }).then((r) => json<{ text: string; ms: number }>(r)),

  memory: () => fetch('/api/memory').then((r) => json<MemorySnapshot>(r)),
  ensurePerson: (id: string) => fetch('/api/memory/person', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) }).then((r) => json<PersonInfo>(r)),
  retrieve: (personId: string | null, query: string, signal?: AbortSignal) =>
    fetch('/api/memory/retrieve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ personId, query }), signal }).then((r) => json<Retrieval>(r)),
  addMessage: (personId: string, sessionId: string, role: 'user' | 'assistant', text: string) =>
    fetch('/api/memory/message', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ personId, sessionId, role, text }) }).then((r) => json<unknown>(r)),
  /** someone is talking: get connections ready for the reply */
  warm: () => { void fetch('/api/warm', { method: 'POST' }).catch(() => undefined); },
  think: (task: string, context: string, personId: string) =>
    fetch('/api/think', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task, context, personId }) }).then((r) => json<{ text: string; ms: number }>(r)),
  merge: (from: string, to: string) => fetch('/api/memory/merge', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from, to }) }).then((r) => json<unknown>(r)),
  addFact: (personId: string, text: string) =>
    fetch('/api/memory/fact', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ personId, text }) }).then((r) => json<unknown>(r)),
  extract: (personId: string, text: string, previous?: string) =>
    fetch('/api/memory/extract', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ personId, text, previous }) }).then((r) => json<{ personId: string; renamed?: string; merged?: boolean; relationships: string[]; facts: string[]; ms: number; source: string }>(r)),
  faces: () => fetch('/api/faces').then((r) => json<{ id: string; name: string | null; descriptors: number[][] }[]>(r)),
  enroll: (personId: string, descriptors: number[][], name: string, consent: boolean) =>
    fetch('/api/faces/enroll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ personId, descriptors, name, consent }) }).then((r) => json<PersonInfo>(r)),
  revokeFace: (id: string) => fetch(`/api/faces/${id}`, { method: 'DELETE' }).then((r) => json(r)),
  deletePerson: (id: string) => fetch(`/api/memory/person/${id}`, { method: 'DELETE' }).then((r) => json(r)),
  deleteFact: (id: string) => fetch(`/api/memory/fact/${id}`, { method: 'DELETE' }).then((r) => json(r)),
  deleteRelationship: (id: string) => fetch(`/api/memory/relationship/${id}`, { method: 'DELETE' }).then((r) => json(r)),
  deleteAll: () => fetch('/api/memory', { method: 'DELETE' }).then((r) => json(r)),
  exportPerson: (id: string) => fetch(`/api/memory/person/${id}/export`).then((r) => json<unknown>(r)),
  saveTrial: (t: unknown) => fetch('/api/trials', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(t) }).then((r) => json(r)),
  trials: () => fetch('/api/trials').then((r) => json<any[]>(r)),
  clearTrials: () => fetch('/api/trials', { method: 'DELETE' }).then((r) => json(r)),
};

export interface PersonInfo { id: string; name: string | null; consentBiometric: boolean; hasFace: boolean; enrolled: boolean; createdAt: string; lastSeen: string | null }
export interface MemorySnapshot {
  people: (PersonInfo & { facts: { id: string; category: string; text: string }[]; messageCount: number })[];
  relationships: { id: string; srcId: string; srcName: string | null; dstId: string; dstName: string | null; type: string }[];
}
export interface Retrieval {
  person: PersonInfo | null;
  facts: { id: string; category: string; text: string; createdAt: string }[];
  relationships: string[];
  episodes: { role: string; text: string; createdAt: string; sessionId: string }[];
  recent: { role: string; text: string; createdAt: string; sessionId: string }[];
  method: string;
  ms: number;
}
