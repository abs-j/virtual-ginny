import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SocialWorldModel, nameSimilarity } from '../server/memory';
import { ruleExtract, extractAndApply } from '../server/extractor';

/** Deterministic fake embedder: bag-of-words hashed into 64 dims. */
const fakeEmbed = async (texts: string[]) => texts.map((t) => {
  const v = new Float32Array(64);
  for (const w of t.toLowerCase().split(/\W+/).filter((x) => x.length > 2)) {
    let h = 0; for (const c of w.slice(0, 6)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % 64] += 1;
  }
  return v;
});

describe('Social World Model', () => {
  it('a look-alike giving another name does not rename an enrolled person', () => {
    const m = new SocialWorldModel(':memory:');
    const lin = m.createPerson('Lin');
    m.enrollFace(lin.id, [Array(128).fill(0.1)], true);
    const r = m.setName(lin.id, 'Nina');
    expect(r.id).not.toBe(lin.id);
    expect(m.getPerson(lin.id)?.name).toBe('Lin');
    expect(m.getPerson(r.id)?.name).toBe('Nina');
  });

  it('leaves no trace on disk of a forgotten person', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ginny-'));
    const onDisk = () => fs.readdirSync(dir).some((f) => fs.readFileSync(path.join(dir, f)).includes('purple walrus'));
    const m = new SocialWorldModel(path.join(dir, 'm.sqlite'));
    const p = m.createPerson('Alex');
    await m.addMessage(p.id, 's1', 'user', 'my secret is a purple walrus');
    expect(onDisk()).toBe(true);
    m.deletePerson(p.id);
    expect(onDisk()).toBe(false);
    m.db.close();
    fs.rmSync(dir, { recursive: true });
  });

  it('stores and retrieves episodic memory across sessions', async () => {
    const m = new SocialWorldModel(':memory:', fakeEmbed);
    const p = m.createPerson('Alex');
    await m.addMessage(p.id, 's1', 'user', 'I have a robotics exam at university on Friday');
    await m.addMessage(p.id, 's1', 'assistant', 'Good luck with the exam!');
    for (let i = 0; i < 12; i++) await m.addMessage(p.id, 's1', 'user', `filler chat number ${i} about the weather`);
    await new Promise((r) => setTimeout(r, 10)); // async embeddings
    const r = await m.retrieve(p.id, 'my day at university', { excludeSession: 's2' });
    expect(r.method).toBe('embedding');
    expect(r.episodes.map((e) => e.text).join(' ')).toContain('robotics exam');
    expect(r.recent.length).toBeGreaterThan(0);
  });

  it('falls back to lexical retrieval without an embedder', async () => {
    const m = new SocialWorldModel(':memory:');
    const p = m.createPerson('Sam');
    await m.addMessage(p.id, 's1', 'user', 'My favourite subject at university is physics');
    for (let i = 0; i < 10; i++) await m.addMessage(p.id, 's1', 'user', `unrelated message ${i}`);
    const r = await m.retrieve(p.id, 'tell me about university');
    expect(r.method).toBe('lexical');
    expect(r.episodes.some((e) => e.text.includes('physics'))).toBe(true);
  });

  it('relationships are described like ARIS', () => {
    const m = new SocialWorldModel(':memory:');
    const a = m.createPerson('Alex');
    m.addRelationship(a.id, 'Chen', 'SUPERVISOR');
    m.addRelationship(a.id, 'Chenn', 'SUPERVISOR'); // dedup by fuzzy name
    expect(m.describeRelationships(a.id)).toEqual(["Chen is Alex's supervisor."]);
    expect(m.listPeople()).toHaveLength(2);
  });

  it('fuzzy name matching tolerates ASR errors', () => {
    expect(nameSimilarity('Maria', 'Mariah')).toBeGreaterThanOrEqual(70);
    expect(nameSimilarity('Sam', 'Tom')).toBeLessThan(70);
  });

  it('merges an anonymous speaker into a known person when they give their name', async () => {
    const m = new SocialWorldModel(':memory:');
    const known = m.createPerson('Alex');
    await m.addMessage(known.id, 's1', 'user', 'old message');
    const anon = m.createPerson();
    await m.addMessage(anon.id, 's2', 'user', 'hi again');
    const r = m.setName(anon.id, 'alex');
    expect(r).toEqual({ id: known.id, merged: true });
    expect(m.messagesOf(known.id).map((x) => x.text)).toEqual(['old message', 'hi again']);
    expect(m.getPerson(anon.id)).toBeNull();
  });

  it('requires consent for biometric enrolment and can revoke it', () => {
    const m = new SocialWorldModel(':memory:');
    const p = m.createPerson('Alex');
    const d = [Array.from({ length: 128 }, (_, i) => i / 128)];
    expect(() => m.enrollFace(p.id, d, false)).toThrow(/consent/);
    m.enrollFace(p.id, d, true);
    expect(m.faceGallery()).toHaveLength(1);
    m.revokeBiometrics(p.id);
    expect(m.faceGallery()).toHaveLength(0);
    expect(m.getPerson(p.id)?.name).toBe('Alex'); // conversational memory kept
  });

  it('delete person cascades to messages, facts and relationships', async () => {
    const m = new SocialWorldModel(':memory:');
    const p = m.createPerson('Alex');
    await m.addMessage(p.id, 's', 'user', 'hello');
    await m.addFact(p.id, 'preference', 'Likes jazz');
    m.addRelationship(p.id, 'Sam', 'FRIEND');
    m.deletePerson(p.id);
    expect(m.snapshot().relationships).toHaveLength(0);
    expect((m.db.prepare('SELECT COUNT(*) c FROM messages').get() as any).c).toBe(0);
    expect((m.db.prepare('SELECT COUNT(*) c FROM facts').get() as any).c).toBe(0);
  });

  it('brute-force vector search scales to a realistic memory size', async () => {
    const m = new SocialWorldModel(':memory:', fakeEmbed);
    const p = m.createPerson('Load');
    const ins = m.db.prepare('INSERT INTO messages (id, person_id, session_id, role, text, created_at, seq, embedding) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const v = new Float32Array(1536).map(() => Math.random());
    const blob = new Uint8Array(v.buffer);
    m.db.exec('BEGIN');
    for (let i = 0; i < 5000; i++) ins.run(`m${i}`, p.id, 's', 'user', `message ${i}`, new Date().toISOString(), i + 1, blob);
    m.db.exec('COMMIT');
    m.setEmbedder(async (t) => t.map(() => new Float32Array(1536).map(() => Math.random())));
    const r = await m.retrieve(p.id, 'query');
    expect(r.ms).toBeLessThan(400);
  });
});

describe('extraction', () => {
  it('rule-based extraction of names, relationships and preferences', () => {
    const e = ruleExtract("Hi GINNY, my name is Alex. Sam is my friend and my supervisor's name is Chen. I love jazz music. I'm a PhD student in robotics");
    expect(e.selfName).toBe('Alex');
    expect(e.relationships).toEqual(expect.arrayContaining([{ name: 'Sam', relation: 'FRIEND' }, { name: 'Chen', relation: 'SUPERVISOR' }]));
    expect(e.facts.map((f) => f.text)).toEqual(expect.arrayContaining(['Likes jazz music', 'Is a PhD student in robotics']));
  });

  it('does not invent names from pronouns or states', () => {
    expect(ruleExtract("I'm tired").selfName).toBeFalsy();
    expect(ruleExtract('she is my friend').relationships).toHaveLength(0);
  });

  it('applies to the world model without an LLM', async () => {
    const m = new SocialWorldModel(':memory:');
    const p = m.createPerson();
    const r = await extractAndApply(m, p.id, 'My name is Alex and Maria is my mom', false);
    expect(m.getPerson(r.personId)?.name).toBe('Alex');
    expect(m.describeRelationships(r.personId)).toEqual(["Maria is Alex's mother."]);
  });
});
