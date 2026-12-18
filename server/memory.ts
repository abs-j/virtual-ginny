/**
 * Social World Model: persistent people, relationships, facts and episodic
 * conversation memory.
 *
 * Ported from ARIS (server/utils/neo4j_db/database.py) with these changes:
 *  - SQLite (built into Node) instead of a Neo4j server: zero setup; the graph
 *    is small (people x relationships) so adjacency tables are enough. Vector
 *    search is brute-force cosine in JS, which is fast enough for tens of
 *    thousands of messages (measured in tests/memory.test.ts).
 *  - No LLM-generated Cypher: the extractor returns structured JSON that is
 *    applied with parameterised SQL (ARIS executed model-written queries).
 *  - Biometric face descriptors are stored only with explicit consent and can
 *    be deleted separately from conversational memory.
 *  - Facts (preferences, occupation, interests) are embedded too, so retrieval
 *    returns both episodes and semantic facts.
 */
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface Person {
  id: string;
  name: string | null;
  consentBiometric: boolean;
  consentAt: string | null;
  createdAt: string;
  lastSeen: string | null;
  hasFace: boolean;
  enrolled: boolean;
}

export interface Fact { id: string; personId: string; category: string; text: string; createdAt: string }
export interface Relationship { id: string; srcId: string; srcName: string | null; dstId: string; dstName: string | null; type: string }
export interface Message { id: string; personId: string; sessionId: string; role: 'user' | 'assistant'; text: string; createdAt: string; seq: number }

export interface RetrievalResult {
  person: Person | null;
  facts: Fact[];
  relationships: string[];
  episodes: Message[];
  recent: Message[];
  method: 'embedding' | 'lexical' | 'none';
  ms: number;
}

export type Embedder = (texts: string[]) => Promise<Float32Array[]>;

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** Levenshtein-based similarity in [0,100], like fuzzywuzzy.ratio used by ARIS. */
export function nameSimilarity(a: string, b: string): number {
  const s = a.toLowerCase().trim(), t = b.toLowerCase().trim();
  if (!s.length && !t.length) return 100;
  const dp = Array.from({ length: s.length + 1 }, (_, i) => [i, ...new Array(t.length).fill(0)]);
  for (let j = 1; j <= t.length; j++) dp[0][j] = j;
  for (let i = 1; i <= s.length; i++)
    for (let j = 1; j <= t.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
  const dist = dp[s.length][t.length];
  return Math.round((1 - dist / Math.max(s.length, t.length)) * 100);
}

const STOP = new Set('the a an and or but i you me my your we our is are was were be been to of in on at for with about it this that have has had do did so just like really very what how when where who'.split(' '));
function tokens(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));
}

function toBlob(v: Float32Array | null | undefined): Uint8Array | null {
  return v ? new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)) : null;
}
function fromBlob(b: Uint8Array | null): Float32Array | null {
  if (!b) return null;
  const copy = new Uint8Array(b);
  return new Float32Array(copy.buffer);
}

function titleCase(name: string): string {
  return name.trim().split(/\s+/).map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()).join(' ');
}

export class SocialWorldModel {
  db: DatabaseSync;
  private embedder: Embedder | null;

  constructor(file = ':memory:', embedder: Embedder | null = null) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.embedder = embedder;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS persons (
        id TEXT PRIMARY KEY, name TEXT, consent_biometric INTEGER NOT NULL DEFAULT 0,
        consent_at TEXT, created_at TEXT NOT NULL, last_seen TEXT, face_descriptors TEXT,
        enrolled INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS relationships (
        id TEXT PRIMARY KEY,
        src_id TEXT NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
        dst_id TEXT NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
        type TEXT NOT NULL, created_at TEXT NOT NULL, source_text TEXT,
        UNIQUE(src_id, dst_id, type)
      );
      CREATE TABLE IF NOT EXISTS facts (
        id TEXT PRIMARY KEY, person_id TEXT NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
        category TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, embedding BLOB,
        UNIQUE(person_id, text)
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, person_id TEXT NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL,
        created_at TEXT NOT NULL, seq INTEGER NOT NULL, embedding BLOB
      );
      CREATE INDEX IF NOT EXISTS messages_person ON messages(person_id, seq);
    `);
  }

  setEmbedder(e: Embedder | null) { this.embedder = e; }

  // ---------------------------------------------------------------- people

  private rowToPerson(r: Record<string, unknown>): Person {
    return {
      id: String(r.id),
      name: (r.name as string) ?? null,
      consentBiometric: !!r.consent_biometric,
      consentAt: (r.consent_at as string) ?? null,
      createdAt: String(r.created_at),
      lastSeen: (r.last_seen as string) ?? null,
      hasFace: !!r.face_descriptors,
      enrolled: !!r.enrolled,
    };
  }

  getPerson(id: string): Person | null {
    const r = this.db.prepare('SELECT * FROM persons WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? this.rowToPerson(r) : null;
  }

  listPeople(): Person[] {
    return (this.db.prepare('SELECT * FROM persons ORDER BY COALESCE(last_seen, created_at) DESC').all() as Record<string, unknown>[]).map((r) => this.rowToPerson(r));
  }

  createPerson(name: string | null = null, opts: { enrolled?: boolean; id?: string } = {}): Person {
    const id = opts.id ?? randomUUID();
    const now = new Date().toISOString();
    this.db.prepare('INSERT INTO persons (id, name, created_at, last_seen, enrolled) VALUES (?, ?, ?, ?, ?)').run(id, name ? titleCase(name) : null, now, now, opts.enrolled ? 1 : 0);
    return this.getPerson(id)!;
  }

  ensurePerson(id: string): Person {
    return this.getPerson(id) ?? this.createPerson(null, { id });
  }

  touch(id: string) {
    this.db.prepare('UPDATE persons SET last_seen = ? WHERE id = ?').run(new Date().toISOString(), id);
  }

  /** Fuzzy name lookup (ARIS compare_name2db_names, threshold 70 by default). */
  findByName(name: string, threshold = 80): Person | null {
    let best: Person | null = null;
    let bestScore = -1;
    for (const p of this.listPeople()) {
      if (!p.name) continue;
      const score = nameSimilarity(name, p.name);
      if (score > bestScore) { bestScore = score; best = p; }
    }
    return bestScore >= threshold ? best : null;
  }

  /**
   * The current speaker said their name. If someone with that name exists,
   * merge the current (anonymous) person into them; otherwise name the current person.
   * Returns the id that should be used from now on.
   */
  setName(personId: string, name: string): { id: string; merged: boolean } {
    const current = this.ensurePerson(personId);
    const existing = this.findByName(name);
    // An enrolled person does not become somebody else: "No, I'm Nina" from a look-alike
    // must not rename Lin. Small differences are corrections of a misheard name.
    if (current.name && current.hasFace && nameSimilarity(name, current.name) < 60) {
      return { id: existing && existing.id !== current.id ? existing.id : this.createPerson(name, { enrolled: true }).id, merged: false };
    }
    if (existing && existing.id !== current.id) {
      if (!current.name && !current.hasFace) {
        this.mergeInto(current.id, existing.id);
        return { id: existing.id, merged: true };
      }
      if (!existing.enrolled && !existing.hasFace && current.enrolled) {
        // a person mentioned earlier by someone else (e.g. "Sam is my friend") now introduces themselves
        this.mergeInto(existing.id, current.id);
        this.db.prepare('UPDATE persons SET name = ? WHERE id = ?').run(existing.name, current.id);
        return { id: current.id, merged: true };
      }
    }
    this.db.prepare('UPDATE persons SET name = ? WHERE id = ?').run(titleCase(name), current.id);
    return { id: current.id, merged: false };
  }

  mergeInto(fromId: string, toId: string) {
    const maxSeq = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages WHERE person_id = ?').get(toId) as { m: number }).m;
    this.db.prepare('UPDATE messages SET person_id = ?, seq = seq + ? WHERE person_id = ?').run(toId, maxSeq, fromId);
    this.db.prepare('UPDATE OR IGNORE facts SET person_id = ? WHERE person_id = ?').run(toId, fromId);
    this.db.prepare('UPDATE OR IGNORE relationships SET src_id = ? WHERE src_id = ?').run(toId, fromId);
    this.db.prepare('UPDATE OR IGNORE relationships SET dst_id = ? WHERE dst_id = ?').run(toId, fromId);
    const enrolled = (this.db.prepare('SELECT enrolled FROM persons WHERE id = ?').get(fromId) as { enrolled: number } | undefined)?.enrolled;
    if (enrolled) this.db.prepare('UPDATE persons SET enrolled = 1 WHERE id = ?').run(toId);
    this.db.prepare('DELETE FROM persons WHERE id = ?').run(fromId);
  }

  // ---------------------------------------------------------------- biometrics (consent-gated)

  enrollFace(personId: string, descriptors: number[][], consent: boolean, name?: string): Person {
    if (!consent) throw new Error('Biometric enrolment requires explicit consent');
    if (!descriptors.length || descriptors.some((d) => d.length !== 128)) throw new Error('Expected 128-d face descriptors');
    const p = this.ensurePerson(personId);
    const existing = this.getDescriptors(p.id);
    const all = [...existing, ...descriptors].slice(-20);
    this.db.prepare('UPDATE persons SET face_descriptors = ?, consent_biometric = 1, consent_at = ?, enrolled = 1 WHERE id = ?')
      .run(JSON.stringify(all.map((d) => d.map((x) => Math.round(x * 1e5) / 1e5))), new Date().toISOString(), p.id);
    if (name) return this.getPerson(this.setName(p.id, name).id)!;
    return this.getPerson(p.id)!;
  }

  getDescriptors(personId: string): number[][] {
    const r = this.db.prepare('SELECT face_descriptors FROM persons WHERE id = ?').get(personId) as { face_descriptors: string | null } | undefined;
    return r?.face_descriptors ? JSON.parse(r.face_descriptors) : [];
  }

  /** Descriptors of consenting people, for client-side matching. */
  faceGallery(): { id: string; name: string | null; descriptors: number[][] }[] {
    const rows = this.db.prepare('SELECT id, name, face_descriptors FROM persons WHERE consent_biometric = 1 AND face_descriptors IS NOT NULL').all() as { id: string; name: string | null; face_descriptors: string }[];
    return rows.map((r) => ({ id: r.id, name: r.name, descriptors: JSON.parse(r.face_descriptors) }));
  }

  /** Remove biometric data but keep conversational memory. */
  revokeBiometrics(personId: string) {
    this.db.prepare('UPDATE persons SET face_descriptors = NULL, consent_biometric = 0, consent_at = NULL WHERE id = ?').run(personId);
  }

  // ---------------------------------------------------------------- relationships & facts

  /** "otherName is personId's TYPE" (e.g. Sam is Alex's FRIEND). Mirrors ARIS edge direction. */
  addRelationship(personId: string, otherName: string, type: string, sourceText = ''): Relationship {
    const self = this.ensurePerson(personId);
    let other = this.findByName(otherName, 70);
    if (!other) other = this.createPerson(otherName);
    const relType = type.toUpperCase().replace(/[^A-Z_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'KNOWS';
    this.db.prepare('INSERT OR IGNORE INTO relationships (id, src_id, dst_id, type, created_at, source_text) VALUES (?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), other.id, self.id, relType, new Date().toISOString(), sourceText);
    return this.relationshipsOf(self.id).find((r) => r.srcId === other!.id && r.type === relType)!;
  }

  relationshipsOf(personId: string): Relationship[] {
    return this.db.prepare(`
      SELECT r.id, r.src_id, s.name AS src_name, r.dst_id, d.name AS dst_name, r.type
      FROM relationships r JOIN persons s ON s.id = r.src_id JOIN persons d ON d.id = r.dst_id
      WHERE r.src_id = ? OR r.dst_id = ?`).all(personId, personId).map((r: any) => ({
      id: r.id, srcId: r.src_id, srcName: r.src_name, dstId: r.dst_id, dstName: r.dst_name, type: r.type,
    }));
  }

  allRelationships(): Relationship[] {
    return this.db.prepare(`
      SELECT r.id, r.src_id, s.name AS src_name, r.dst_id, d.name AS dst_name, r.type
      FROM relationships r JOIN persons s ON s.id = r.src_id JOIN persons d ON d.id = r.dst_id`).all().map((r: any) => ({
      id: r.id, srcId: r.src_id, srcName: r.src_name, dstId: r.dst_id, dstName: r.dst_name, type: r.type,
    }));
  }

  /** ARIS describe_relationships_by_face_id, as natural-language sentences. */
  describeRelationships(personId: string): string[] {
    const p = this.getPerson(personId);
    const self = p?.name ?? 'This person';
    return this.relationshipsOf(personId).map((r) =>
      r.dstId === personId
        ? `${r.srcName ?? 'someone'} is ${self}'s ${r.type.toLowerCase().replace(/_/g, ' ')}.`
        : `${self} is ${r.dstName ?? 'someone'}'s ${r.type.toLowerCase().replace(/_/g, ' ')}.`);
  }

  async addFact(personId: string, category: string, text: string): Promise<Fact | null> {
    this.ensurePerson(personId);
    const clean = text.trim().replace(/\.$/, '');
    if (!clean) return null;
    // skip near-duplicates
    const existing = this.factsOf(personId);
    const key = (x: string) => x.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
    if (existing.some((f) => nameSimilarity(f.text, clean) > 85 || key(f.text).includes(key(clean)))) return null;
    // a more specific version of an existing fact replaces it
    for (const f of existing) if (key(clean).includes(key(f.text))) this.deleteFact(f.id);
    let emb: Float32Array | null = null;
    try { emb = this.embedder ? (await this.embedder([clean]))[0] : null; } catch { /* lexical fallback */ }
    const id = randomUUID();
    this.db.prepare('INSERT OR IGNORE INTO facts (id, person_id, category, text, created_at, embedding) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, personId, category, clean, new Date().toISOString(), toBlob(emb));
    return { id, personId, category, text: clean, createdAt: new Date().toISOString() };
  }

  factsOf(personId: string): Fact[] {
    return this.db.prepare('SELECT id, person_id, category, text, created_at FROM facts WHERE person_id = ? ORDER BY created_at').all(personId).map((r: any) => ({
      id: r.id, personId: r.person_id, category: r.category, text: r.text, createdAt: r.created_at,
    }));
  }

  // ---------------------------------------------------------------- episodic memory

  async addMessage(personId: string, sessionId: string, role: 'user' | 'assistant', text: string): Promise<Message> {
    this.ensurePerson(personId);
    this.touch(personId);
    const seq = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM messages WHERE person_id = ?').get(personId) as { s: number }).s;
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    this.db.prepare('INSERT INTO messages (id, person_id, session_id, role, text, created_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, personId, sessionId, role, text, createdAt, seq);
    // embed asynchronously; failure just means lexical retrieval for this message
    if (this.embedder && text.trim()) {
      this.embedder([text]).then(([e]) => {
        this.db.prepare('UPDATE messages SET embedding = ? WHERE id = ?').run(toBlob(e), id);
      }).catch(() => undefined);
    }
    return { id, personId, sessionId, role, text, createdAt, seq };
  }

  messagesOf(personId: string, limit = 50): Message[] {
    return (this.db.prepare('SELECT id, person_id, session_id, role, text, created_at, seq FROM messages WHERE person_id = ? ORDER BY seq DESC LIMIT ?').all(personId, limit) as any[])
      .reverse().map((r) => ({ id: r.id, personId: r.person_id, sessionId: r.session_id, role: r.role, text: r.text, createdAt: r.created_at, seq: r.seq }));
  }

  /**
   * ARIS get_person_messages, upgraded: semantic nearest neighbours (with a
   * +-1 message window) over episodes AND facts, merged with recent history
   * in chronological order. Falls back to lexical overlap without embeddings.
   */
  async retrieve(personId: string | null, query: string, opts: { topK?: number; recentK?: number; excludeSession?: string } = {}): Promise<RetrievalResult> {
    const t0 = performance.now();
    const topK = opts.topK ?? 12;
    const recentK = opts.recentK ?? 8;
    const person = personId ? this.getPerson(personId) : null;
    if (!person) return { person: null, facts: [], relationships: [], episodes: [], recent: [], method: 'none', ms: performance.now() - t0 };

    const rows = this.db.prepare('SELECT id, person_id, session_id, role, text, created_at, seq, embedding FROM messages WHERE person_id = ? ORDER BY seq').all(person.id) as any[];
    const factRows = this.db.prepare('SELECT id, person_id, category, text, created_at, embedding FROM facts WHERE person_id = ?').all(person.id) as any[];
    const recent = (recentK > 0 ? rows.slice(-recentK) : []).map(toMsg);
    const recentIds = new Set(recent.map((m) => m.id));

    let method: RetrievalResult['method'] = 'lexical';
    let scoreMsg: (r: any) => number;
    let scoreFact: (r: any) => number;
    let qEmb: Float32Array | null = null;
    if (this.embedder && query.trim()) {
      try { qEmb = (await this.embedder([query]))[0]; } catch { qEmb = null; }
    }
    if (qEmb) {
      method = 'embedding';
      const q = qEmb;
      scoreMsg = (r) => (r.embedding ? cosine(q, fromBlob(r.embedding)!) : lexical(query, r.text) * 0.5);
      scoreFact = (r) => (r.embedding ? cosine(q, fromBlob(r.embedding)!) : lexical(query, r.text) * 0.5);
    } else {
      scoreMsg = (r) => lexical(query, r.text);
      scoreFact = (r) => lexical(query, r.text);
    }

    const scored = rows.map((r, i) => ({ i, s: scoreMsg(r) })).filter((x) => !recentIds.has(rows[x.i].id)).sort((a, b) => b.s - a.s).slice(0, topK);
    const minScore = method === 'embedding' ? 0.25 : 0.15;
    const keep = new Set<number>();
    for (const { i, s } of scored) {
      if (s < minScore) continue;
      for (const j of [i - 1, i, i + 1]) if (j >= 0 && j < rows.length && !recentIds.has(rows[j].id)) keep.add(j);
    }
    const episodes = [...keep].sort((a, b) => a - b).map((i) => toMsg(rows[i]));

    const facts = factRows
      .map((r) => ({ r, s: scoreFact(r) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, 20)
      .map(({ r }) => ({ id: r.id, personId: r.person_id, category: r.category, text: r.text, createdAt: r.created_at }));

    return { person, facts, relationships: this.describeRelationships(person.id), episodes, recent, method, ms: performance.now() - t0 };
  }

  // ---------------------------------------------------------------- deletion & export

  /** Overwrite deleted text in the main file and empty the write-ahead log, which still holds it. */
  private purge() { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); }

  deletePerson(personId: string) {
    this.db.prepare('DELETE FROM persons WHERE id = ?').run(personId);
    this.purge();
  }

  deleteFact(factId: string) {
    this.db.prepare('DELETE FROM facts WHERE id = ?').run(factId);
    this.purge();
  }

  deleteRelationship(relId: string) {
    this.db.prepare('DELETE FROM relationships WHERE id = ?').run(relId);
  }

  clearMessages(personId: string) {
    this.db.prepare('DELETE FROM messages WHERE person_id = ?').run(personId);
    this.purge();
  }

  deleteAll() {
    this.db.exec('DELETE FROM relationships; DELETE FROM facts; DELETE FROM messages; DELETE FROM persons;');
    this.purge();
  }

  exportPerson(personId: string) {
    return {
      person: this.getPerson(personId),
      facts: this.factsOf(personId),
      relationships: this.describeRelationships(personId),
      messages: this.messagesOf(personId, 100000),
      biometric: this.getDescriptors(personId).length ? `${this.getDescriptors(personId).length} face descriptors (128-d), consented ${this.getPerson(personId)?.consentAt}` : 'none',
    };
  }

  snapshot() {
    const people = this.listPeople();
    return {
      people: people.map((p) => ({ ...p, facts: this.factsOf(p.id), messageCount: (this.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE person_id = ?').get(p.id) as { c: number }).c })),
      relationships: this.allRelationships(),
    };
  }
}

function toMsg(r: any): Message {
  return { id: r.id, personId: r.person_id, sessionId: r.session_id, role: r.role, text: r.text, createdAt: r.created_at, seq: r.seq };
}

function lexical(query: string, text: string): number {
  const q = new Set(tokens(query));
  if (!q.size) return 0;
  const t = new Set(tokens(text));
  let hit = 0;
  for (const w of q) if (t.has(w) || [...t].some((x) => x.startsWith(w.slice(0, 5)) && w.length > 4)) hit++;
  return hit / Math.sqrt(q.size * Math.max(1, t.size));
}
