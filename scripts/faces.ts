/**
 * Face recognition test with AI-generated people (tests/fixtures/faces: nobody real).
 * Each sheet shows one invented adult in 6 photos: light, pose, glasses and hair differ.
 * Photo 1 is enrolled through the real consent dialog; photos 2 to 6 are then shown
 * to a fake camera. Strangers are never enrolled. DELETES the enrolled people afterwards.
 *
 *   GINNY_DATA_DIR=/tmp/ginny-test PORT=8791 npm start
 *   GINNY_URL=http://127.0.0.1:8791 npm run faces
 */
import { chromium, type Page } from 'playwright';
import fs from 'node:fs';

const BASE = process.env.GINNY_URL ?? 'http://127.0.0.1:8791';
const DIR = new URL('../tests/fixtures/faces/', import.meta.url);
const all = fs.readdirSync(DIR).filter((f) => f.endsWith('.jpg')).map((f) => f.slice(0, -4)).sort();
const known = all.filter((n) => !n.startsWith('stranger')), strangers = all.filter((n) => n.startsWith('stranger'));
let failed = 0;
const check = (name: string, ok: boolean, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`); if (!ok) failed++; };

async function open(page: Page) {
  await page.addInitScript(() => {
    const w = window as any;
    const c = document.createElement('canvas'); c.width = 640; c.height = 480;
    const g = c.getContext('2d')!;
    let img: ImageBitmap | null = null, cell = 0;
    setInterval(() => {
      g.fillStyle = '#777'; g.fillRect(0, 0, 640, 480);
      if (!img) return;
      const cw = img.width / 3, ch = img.height / 2, m = 8, j = Math.sin(performance.now() / 300) * 3; // a person never sits perfectly still
      g.drawImage(img, (cell % 3) * cw + m, Math.floor(cell / 3) * ch + m, cw - 2 * m, ch - 2 * m, 80 + j, j / 2, 480, 480);
    }, 50);
    w.show = async (b64: string | null, n = 0) => { img = b64 ? await createImageBitmap(await (await fetch('data:image/jpeg;base64,' + b64)).blob()) : null; cell = n; };
    navigator.mediaDevices.getUserMedia = async () => c.captureStream(20);
  });
  await page.goto(`${BASE}/?simtts=1`);
  await page.waitForFunction(() => (window as any).ginny?.ctx.personId);
  await page.evaluate(() => { (window as any).ginny.ctx.settings.proactive = false; });
}
const show = (page: Page, name: string | null, n = 0) => page.evaluate(([b, n]) => (window as any).show(b, n), [name && fs.readFileSync(new URL(`${name}.jpg`, DIR)).toString('base64'), n] as const);
const camera = async (page: Page) => { await page.click('#btn-cam'); await page.waitForFunction(() => document.getElementById('btn-cam')!.textContent === 'Stop camera', null, { timeout: 60000 }); };

const browser = await chromium.launch({ args: ['--use-angle=metal', '--enable-gpu'] });
const ids = new Set<string>();
const pool = async <T>(items: T[], n: number, fn: (x: T, page: Page) => Promise<void>) => {
  const q = [...items];
  await Promise.all(Array.from({ length: n }, async () => { const page = await browser.newPage(); await open(page); for (let x; (x = q.shift()) !== undefined;) await fn(x, page); ids.add(await page.evaluate(() => (window as any).ginny.ctx.personId)); await page.close(); }));
};
try {
  const idOf: Record<string, string> = {};
  const probes: { who: string; photo: number; got: string | null; distance: number | null; desc: number[] }[] = [];
  const noFace: string[] = [], mixups: string[] = [];
  // ---- enrol
  const browserPages = 4;
  const enrolQueue = [...known];
  await Promise.all(Array.from({ length: browserPages }, async () => {
    for (let name; (name = enrolQueue.shift());) {
      const page = await browser.newPage();
      await open(page); await show(page, name, 0); await camera(page);
      // wait until she has made up her mind: a newcomer must not be taken for someone already enrolled
      const taken = await page.waitForFunction(() => { const t = (window as any).ginny.faces.faceTracks[0]; return t?.votes.length >= 4 ? { name: t.name, d: t.distance } : null; }, null, { timeout: 20000 }).then((h) => h.jsonValue());
      if (taken!.name) mixups.push(`${name} -> ${taken!.name} (${taken!.d?.toFixed(2)})`);
      // the list is redrawn all the time: press at the button's place, as a person would
      await page.waitForSelector('[data-enroll]', { timeout: 20000 });
      const at = await page.evaluate(() => { const b = document.querySelector('[data-enroll]')!; b.scrollIntoView({ block: 'center' }); const r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
      await page.mouse.move(at[0], at[1]); await page.mouse.down(); await page.waitForTimeout(90); await page.mouse.up();
      await page.waitForSelector('#consent[open]', { timeout: 5000 });
      await page.fill('#consent-name', name); await page.check('#consent-ok');
      const done = page.evaluate(() => new Promise<string>((res) => (window as any).ginny.bus.on('speaker.changed', (p: any) => { if (p.via === 'face enrolment') res(p.personId); })));
      await page.click('#consent button[value=ok]');
      idOf[name] = await done; ids.add(idOf[name]);
      await page.close();
    }
  }));
  const nameOf = Object.fromEntries(Object.entries(idOf).map(([n, i]) => [i, n]));
  check('enrols everyone as a separate person', Object.keys(nameOf).length === known.length, `${Object.keys(nameOf).length}/${known.length}`);

  check('does not take a newcomer for someone else', !mixups.length, mixups.join(', '));

  // ---- recognise
  await pool(all, browserPages, async (who, page) => {
    if (!(await page.evaluate(() => !!(window as any).ginny.faces?.running))) await camera(page);
    for (let photo = 1; photo < 6; photo++) {
      await show(page, null);
      await page.waitForFunction(() => (window as any).ginny.faces.faceTracks.length === 0, null, { timeout: 15000 });
      await show(page, who, photo);
      const t = await page.waitForFunction(() => { const t = (window as any).ginny.faces.faceTracks[0]; return t && t.votes.length >= 4 ? { id: t.personId, d: t.distance, desc: [...t.descriptor] } : null; }, null, { timeout: 12000 }).then((h) => h.jsonValue()).catch(() => null);
      if (!t) noFace.push(`${who}#${photo + 1}`);
      else probes.push({ who, photo: photo + 1, got: t.id ? nameOf[t.id] ?? t.id : null, distance: t.d, desc: t.desc });
    }
  });
  const K = probes.filter((p) => !p.who.startsWith('stranger')), U = probes.filter((p) => p.who.startsWith('stranger'));
  const right = K.filter((p) => p.got === p.who), wrong = probes.filter((p) => p.got && p.got !== p.who), missed = K.filter((p) => !p.got);
  const people = known.filter((n) => right.some((p) => p.who === n)).length;
  console.log(`known people: ${right.length}/${known.length * 5} photos recognised (${people}/${known.length} people at least once), ${missed.length} not recognised, ${noFace.length} with no face found`);
  console.log('  not recognised:', missed.map((p) => `${p.who}#${p.photo}`).join(' ') || 'none', '| no face:', noFace.join(' ') || 'none');
  console.log('  mistaken for someone else:', wrong.map((p) => `${p.who}#${p.photo} -> ${p.got} (${p.distance?.toFixed(2)})`).join(', ') || 'none');
  const gallery: { id: string; descriptors: number[][] }[] = await (await fetch(`${BASE}/api/faces`)).json();
  if (process.env.GINNY_OUT) fs.writeFileSync(process.env.GINNY_OUT, JSON.stringify({ probes, gallery: gallery.map((g) => ({ name: nameOf[g.id], descriptors: g.descriptors })) }));
  const dist = (a: number[], b: number[]) => Math.sqrt(a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0));
  const ranked = probes.map((p) => ({ p, r: gallery.filter((g) => nameOf[g.id]).map((g) => ({ n: nameOf[g.id], d: Math.min(...g.descriptors.map((x) => dist(p.desc, x))) })).sort((a, b) => a.d - b.d) }));
  for (const t of [0.4, 0.45, 0.5, 0.55, 0.6]) for (const margin of [0, 0.05]) {
    const pick = ranked.map(({ p, r }) => ({ p, got: r[0].d < t && r[1].d - r[0].d >= margin ? r[0].n : null }));
    console.log(`  threshold ${t} margin ${margin}: right ${pick.filter((x) => x.got === x.p.who).length}/${K.length}, wrong person ${pick.filter((x) => x.got && x.got !== x.p.who).length}/${probes.length} (strangers ${pick.filter((x) => x.got && x.p.who.startsWith('stranger')).length}/${U.length})`);
  }
  check('recognises people in new photos', right.length >= 0.8 * known.length * 5, `${right.length}/${known.length * 5}`);
  const friends = wrong.filter((p) => !p.who.startsWith('stranger'));
  check('never mixes up two enrolled people', friends.length === 0, `${friends.length} of ${K.length}`);
  console.log(`INFO  look-alike strangers matched to an enrolled person: ${wrong.length - friends.length} of ${U.length} photos (why she asks before opening memories)`);

  // ---- what she does with a match (real conversation model, silent voice)
  const FACT = 'Keeps a pet iguana called Biscuit';
  await fetch(`${BASE}/api/memory/fact`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ personId: idOf.lin, text: FACT }) });
  const talk = (page: Page, text: string) => page.evaluate(async (text) => {
    const g = (window as any).ginny; let reply = '';
    const done = new Promise<void>((res) => { let heard = false; const a = g.bus.on('asr.final', () => { heard = true; }); const b = g.bus.on('llm.done', (p: any) => { if (heard && p.text) { reply = p.text; a(); b(); res(); } }); setTimeout(res, 20000); });
    await g.sim.say(text); await done;
    return { reply, id: g.ctx.personId as string, name: g.ctx.personName as string | null };
  }, text);
  const state = (page: Page) => page.evaluate(() => { const c = (window as any).ginny.ctx; return { id: c.personId, name: c.personName, candidate: c.candidate?.name ?? null }; });
  const settle = (page: Page, who: string) => page.waitForFunction((w) => { const c = (window as any).ginny.ctx; return c.candidate?.name?.toLowerCase() === w && c.candidate.asked; }, who, { timeout: 20000 }).then(() => true).catch(() => false);
  const greet = (page: Page) => page.evaluate(() => { const g = (window as any).ginny; g.ctx.settings.proactive = true; (window as any).said = []; g.bus.on('llm.done', (p: any) => (window as any).said.push(p.text)); });
  const said = (page: Page) => page.evaluate(() => (window as any).said.join(' ') as string);
  const person = (id: string) => fetch(`${BASE}/api/memory/person/${id}/export`).then((r) => r.json());
  const leak = /iguana|biscuit/i;
  await Promise.all([
    pool([0], 1, async (_x, page) => { // the real Lin, then a stranger in her place
      await greet(page); await show(page, 'lin', 3); await camera(page);
      const asked = await settle(page, 'lin');
      const hello = await said(page);
      check('asks whether it is her before saying anything private', asked && /lin/i.test(hello) && !leak.test(hello), hello.slice(0, 140));
      const r = await talk(page, 'Yes, it is me! Do you remember what pet I have?');
      check('opens her memories once she confirms', r.id === idOf.lin && leak.test(r.reply), r.reply.slice(0, 140));
      await show(page, null); await page.waitForTimeout(2500);
      await show(page, 'stranger3', 0); await page.waitForTimeout(5000);
      const s = await state(page); ids.add(s.id);
      check('does not treat a stranger as the last person', s.id !== idOf.lin && !s.name, `thinks it is ${s.name ?? 'someone new'}`);
    }),
    pool([0], 1, async (_x, page) => { // a look-alike
      await greet(page); await show(page, 'stranger2', 1); await camera(page);
      const asked = await settle(page, 'lin');
      const a = await talk(page, 'What pet do I have?'); ids.add(a.id);
      check('gives a look-alike nothing private', asked && a.id !== idOf.lin && !leak.test(a.reply + await said(page)), `${asked ? 'was taken for Lin. ' : 'was NOT taken for Lin. '}${a.reply.slice(0, 130)}`);
      const b = await talk(page, "No, I'm Nina. I play the trumpet."); ids.add(b.id);
      await page.waitForTimeout(6000);
      const s = await state(page); ids.add(s.id);
      const lin = await person(idOf.lin);
      check('accepts "No, I\'m Nina" and keeps the two apart', /nina/i.test(s.name ?? '') && s.id !== idOf.lin && !s.candidate && lin.person.name === 'Lin' && !/trumpet/i.test(JSON.stringify(lin)), `now talking with ${s.name}; Lin is still ${lin.person.name}`);
    }),
  ]);
} finally {
  for (const id of ids) if (id) await fetch(`${BASE}/api/memory/person/${id}`, { method: 'DELETE' });
  await browser.close();
}
process.exit(failed ? 1 : 0);
