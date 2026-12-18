/**
 * Memory test with AI-invented people (tests/fixtures/people.json), modelled on the ARIS
 * user study: A introduces themselves and describes B; B then arrives and asks what GINNY
 * knows. Afterwards both come back in new sessions and check facts, including a changed one.
 * Uses the real models (about US$0.30) and DELETES the invented people afterwards.
 *
 *   GINNY_URL=http://127.0.0.1:8791 npm run people
 */
import { chromium, type Browser } from 'playwright';
import fs from 'node:fs';

const BASE = process.env.GINNY_URL ?? 'http://127.0.0.1:8791';
interface P { name: string; intro: string; factKey: string; factQuestion: string; update: string; updateKey: string; updateQuestion: string }
const { pairs } = JSON.parse(fs.readFileSync(new URL('../tests/fixtures/people.json', import.meta.url), 'utf8')) as { pairs: { a: P; b: P; relation: string; aboutB: { says: string; key: string } }[] };
const score: Record<string, { ok: number; n: number; bad: string[] }> = {};
const mark = (k: string, ok: boolean, detail: string) => { const s = (score[k] ??= { ok: 0, n: 0, bad: [] }); s.n++; if (ok) s.ok++; else s.bad.push(detail); };
const ids = new Set<string>();

/** One visit: a fresh browser session, so she knows nobody until they say who they are. */
async function visit(browser: Browser, lines: string[]): Promise<string[]> {
  const page = await browser.newPage();
  try {
    await page.goto(`${BASE}/?simtts=1`);
    await page.waitForFunction(() => (window as any).ginny?.ctx.llmAvailable);
    const out: string[] = [];
    for (const line of lines) {
      const r = await page.evaluate(async (text) => {
        const g = (window as any).ginny; let reply = '', saved = false, heard = false;
        g.ctx.settings.proactive = false; g.ctx.typed = true;
        const offs = [g.bus.on('asr.final', () => { heard = true; }), g.bus.on('llm.done', (p: any) => { if (heard && p.text) reply += p.text; }), g.bus.on('memory.updated', () => { saved = true; })];
        await g.sim.say(text, { wpm: 400 });
        const t0 = performance.now();
        while (!(reply && saved) && performance.now() - t0 < 25000) await new Promise((r) => setTimeout(r, 50));
        offs.forEach((f: any) => f()); g.interrupt();
        return { reply, id: g.ctx.personId };
      }, line);
      out.push(r.reply.replace(/\[\[[^\]]*\]\]\s*/g, '')); ids.add(r.id);
    }
    return out;
  } finally { await page.close(); }
}

const browser = await chromium.launch();
try {
  const queue = [...pairs];
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let p; (p = queue.shift());) {
      const { a, b, aboutB } = p, has = (t: string, k: string) => t.toLowerCase().includes(k.toLowerCase());
      await visit(browser, [`Hi GINNY! ${a.intro} ${aboutB.says}`]);
      const [, told] = await visit(browser, [b.intro, 'Has anyone told you about me? What did they say?']);
      mark('knows who told her about the newcomer', has(told, a.name), `${b.name}: ${told.slice(0, 160)}`);
      mark('knows what she was told about the newcomer', has(told, aboutB.key.slice(0, 7)), `${b.name} (${aboutB.key}): ${told.slice(0, 160)}`);
      const [[, fa], [, fb]] = await Promise.all([visit(browser, [`Hi GINNY, it's ${a.name}.`, a.factQuestion, a.update]), visit(browser, [`Hi GINNY, it's ${b.name}.`, b.factQuestion])]);
      mark('recalls a personal fact in a later session', has(fa, a.factKey), `${a.name} (${a.factKey}): ${fa.slice(0, 160)}`);
      mark('recalls a personal fact in a later session', has(fb, b.factKey), `${b.name} (${b.factKey}): ${fb.slice(0, 160)}`);
      const [, up] = await visit(browser, [`Hi GINNY, it's ${a.name}.`, a.updateQuestion]);
      mark('uses the new fact after a change', has(up, a.updateKey), `${a.name} (${a.updateKey}): ${up.slice(0, 160)}`);
    }
  }));
  const snap = await (await fetch(`${BASE}/api/memory`)).json();
  const names = pairs.flatMap((p) => [p.a.name, p.b.name]);
  for (const n of names) {
    const same = snap.people.filter((x: any) => x.name === n);
    for (const x of same) ids.add(x.id);
    mark('keeps exactly one record per person', same.length === 1, `${n}: ${same.length} records`);
  }
  for (const p of pairs) mark('stores the relationship', snap.relationships.some((r: any) => [r.srcName, r.dstName].includes(p.a.name) && [r.srcName, r.dstName].includes(p.b.name)), `${p.a.name}/${p.b.name}`);
} finally {
  for (const id of ids) await fetch(`${BASE}/api/memory/person/${id}`, { method: 'DELETE' });
  await browser.close();
}
let bad = 0;
for (const [k, s] of Object.entries(score)) { console.log(`${s.ok === s.n ? 'PASS' : 'FAIL'}  ${k}: ${s.ok}/${s.n}`); for (const b of s.bad) console.log(`        ${b}`); if (s.ok < s.n) bad++; }
process.exit(bad ? 1 : 0);
