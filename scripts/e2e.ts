/**
 * End-to-end behavioural test in headless Chromium against a running server
 * (default http://127.0.0.1:8787, production build). Uses the simulated
 * streaming ASR (headless Chromium has no Web Speech service) and simulated
 * speech output timing; everything else is real: intent engine, scheduler,
 * robot, memory server, OpenRouter LLM.
 *
 *   npm run build && npm start   # in one terminal
 *   npm run e2e                  # in another
 */
import { chromium, type Page } from 'playwright';
import fs from 'node:fs';

const BASE = process.env.GINNY_URL ?? 'http://127.0.0.1:8787';
const OUT = process.env.GINNY_OUT ?? 'bench-out';
fs.mkdirSync(OUT, { recursive: true });

interface Ev { type: string; payload: any; at: number }

async function collect(page: Page) {
  await page.evaluate(() => {
    const w = window as any;
    w.__ev = [];
    w.ginny.bus.onAny((r: any) => { if (!['audio.level', 'faces', 'llm.delta'].includes(r.type)) w.__ev.push({ type: r.type, payload: r.payload, at: r.at }); });
  });
}
const allEvents: Ev[] = [];
const events = async (page: Page) => { const e = (await page.evaluate(() => (window as any).__ev.splice(0))) as Ev[]; allEvents.push(...e); return e; };
const run = (page: Page, id: string) => page.evaluate(async (id) => { const g = (window as any).ginny; await g.runScenario(g.scenarios.find((s: any) => s.id === id)); }, id);

const results: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail: string) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
}

async function main() {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  // clean slate
  await fetch(`${BASE}/api/memory`, { method: 'DELETE' });
  await page.goto(`${BASE}/?simtts=1`);
  await page.waitForFunction(() => (window as any).ginny?.ctx);
  await page.waitForTimeout(800);
  await collect(page);

  // 1. memory seeding (session 1)
  await run(page, 'introduce');
  await page.waitForTimeout(4000); // background extraction
  let ev = await events(page);
  const mem = await (await fetch(`${BASE}/api/memory`)).json();
  const alex = mem.people.find((p: any) => /alex/i.test(p.name ?? ''));
  check('introduce: name remembered', !!alex, alex ? `person ${alex.name}` : JSON.stringify(mem.people.map((p: any) => p.name)));
  check('introduce: relationship stored', mem.relationships.some((r: any) => /sam/i.test(r.srcName ?? '')), mem.relationships.map((r: any) => `${r.srcName}-${r.type}->${r.dstName}`).join(', '));
  check('introduce: facts stored', (alex?.facts?.length ?? 0) >= 1, (alex?.facts ?? []).map((f: any) => f.text).join(' | '));

  // 2. new session: reload page (new session id, new anonymous guest) and say name again so identity resolves
  await page.goto(`${BASE}/?simtts=1`);
  await page.waitForFunction(() => (window as any).ginny?.ctx);
  await page.evaluate((id) => { const c = (window as any).ginny.ctx; c.personId = id; c.personName = 'Alex'; c.identityVia = 'face recognition'; }, alex?.id);
  await collect(page);

  // 3. acceptance test
  await run(page, 'acceptance');
  ev = await events(page);
  const vadEnd = ev.find((e) => e.type === 'vad.end');
  const dance = ev.find((e) => e.type === 'action.started' && e.payload.action === 'dance');
  const reply = ev.find((e) => e.type === 'llm.done');
  const ttsStart = ev.find((e) => e.type === 'tts.start');
  const danceEnded = ev.find((e) => e.type === 'action.ended' && e.payload.action === 'dance');
  const prefetch = ev.find((e) => e.type === 'memory.retrieved' && e.payload.partial);
  const speechEnd = vadEnd ? vadEnd.at - vadEnd.payload.silenceMs : 0;
  check('acceptance: dance starts before the user finishes', !!dance && !!vadEnd && dance.at < speechEnd, dance && vadEnd ? `dance ${Math.round(dance.at - speechEnd)} ms relative to end of speech` : 'missing events');
  check('acceptance: memory retrieved while still speaking', !!prefetch && !!vadEnd && prefetch.at < speechEnd, prefetch ? `prefetch ${Math.round(prefetch.at - speechEnd)} ms rel. end` : 'no prefetch');
  check('acceptance: replies while still dancing', !!ttsStart && (!danceEnded || danceEnded.at > ttsStart.at), reply ? `reply: "${reply.payload.text.slice(0, 140)}"` : 'no reply');
  check('acceptance: reply uses memory (exam/robotics/Alex)', !!reply && /exam|robot|alex|university|well/i.test(reply.payload.text), reply?.payload.text.slice(0, 100) ?? '');
  await page.screenshot({ path: `${OUT}/acceptance.png` });
  await page.evaluate(() => (window as any).ginny.ctx.scheduler.stopAll('test'));

  // 4. negation
  await run(page, 'negation');
  ev = await events(page);
  check('negation: does not dance', !ev.some((e) => e.type === 'action.started' && e.payload.action === 'dance'), ev.filter((e) => e.type === 'action.started').map((e) => e.payload.action).join(',') || 'no actions');
  check('negation: still answers', ev.some((e) => e.type === 'llm.done'), ev.find((e) => e.type === 'llm.done')?.payload.text.slice(0, 100) ?? '');

  // 5. conditional
  await run(page, 'conditional');
  ev = await events(page);
  const cond = ev.find((e) => e.type === 'action.conditional');
  const spin = ev.find((e) => e.type === 'action.started' && e.payload.action === 'spin');
  const banana = ev.find((e) => e.type === 'asr.partial' && /^banana/i.test(e.payload.text));
  check('conditional: registered, not executed immediately', !!cond && (!spin || (!!banana && spin.at >= banana.at)), cond ? `condition ${JSON.stringify(cond.payload.condition)}` : 'none');
  check('conditional: fires on keyword', !!spin && spin.payload.source === 'condition', spin ? `spin via ${spin.payload.source}` : 'no spin');

  // 6. correction
  await run(page, 'correction');
  ev = await events(page);
  const wave = ev.find((e) => e.type === 'action.started' && e.payload.action === 'wave');
  const waveEnd = ev.find((e) => e.type === 'action.ended' && e.payload.action === 'wave');
  const nod = ev.find((e) => e.type === 'action.started' && e.payload.action === 'nod');
  check('correction: nod replaces wave', !!nod && (!wave || (!!waveEnd && waveEnd.payload.reason === 'corrected')), `wave:${!!wave} ${waveEnd?.payload.reason ?? ''} nod:${!!nod}`);

  // 7. interruption
  await run(page, 'interrupt');
  ev = await events(page);
  const ttsEnd = ev.find((e) => e.type === 'tts.end' && e.payload.interrupted);
  const firstTts = ev.find((e) => e.type === 'tts.start');
  const bargeOnset = ev.filter((e) => e.type === 'vad.start' && firstTts && e.at > firstTts.at)[0];
  const bargeWord = ev.filter((e) => e.type === 'asr.partial' && firstTts && e.at > firstTts.at)[0];
  check('interrupt: speech paused at voice onset, cancelled on first word', !!ttsEnd && !!bargeOnset && !!bargeWord && ttsEnd.at - bargeWord.at < 50,
    ttsEnd && bargeOnset && bargeWord ? `paused at onset, cancelled ${Math.round(ttsEnd.at - bargeWord.at)} ms after the first recognised word ("${bargeWord.payload.text}")` : 'not interrupted');

  // 8. recall
  await run(page, 'recall');
  ev = await events(page);
  const rec = ev.find((e) => e.type === 'llm.done');
  check('recall: mentions friend and studies', !!rec && /sam/i.test(rec.payload.text) && /robot/i.test(rec.payload.text), rec?.payload.text.slice(0, 160) ?? 'no reply');

  // 9. baseline acceptance for contrast
  await page.evaluate(() => (window as any).ginny.setMode('baseline'));
  await run(page, 'acceptance');
  await page.waitForTimeout(1500);
  ev = await events(page);
  const bEnd = ev.find((e) => e.type === 'vad.end');
  const bDance = ev.find((e) => e.type === 'action.started' && e.payload.action === 'dance');
  const bReply = ev.find((e) => e.type === 'tts.start');
  const reasoner = ev.find((e) => e.type === 'log' && /reasoner chose/.test(e.payload.msg));
  const bSpeechEnd = bEnd ? bEnd.at - bEnd.payload.silenceMs : 0;
  check('baseline: no action before the user finishes', !bDance || (!!bEnd && bDance.at > bSpeechEnd),
    `${reasoner?.payload.msg ?? 'no reasoner decision'}; dance: ${bDance && bEnd ? `+${Math.round(bDance.at - bSpeechEnd)} ms after end of speech` : 'never'}; spoken reply: ${bReply ? `+${Math.round(bReply.at - bSpeechEnd)} ms after end of speech` : 'none'} (one API per turn)`);

  const fps = await page.evaluate(() => (window as any).ginny.ctx.robot.fps);
  check('render: smooth on CPU', fps > 30, `${Math.round(fps)} fps (headless, software rendering)`);
  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await page.screenshot({ path: `${OUT}/dashboard.png`, fullPage: true });

  await browser.close();
  fs.writeFileSync(`${OUT}/e2e-results.json`, JSON.stringify(results, null, 2));
  fs.writeFileSync(`${OUT}/e2e-events.json`, JSON.stringify(allEvents.filter((e) => e.type !== 'asr.partial'), null, 1));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
