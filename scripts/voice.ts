/**
 * Real voice latency: time from the end of (simulated) speech until sound
 * actually plays, with the neural voice and the real models. Also checks that
 * the mouth follows the audio, gestures are timed to words, interruptions cut
 * the sound, and that tools work. Uses a fresh anonymous guest and deletes it.
 *
 *   GINNY_URL=http://127.0.0.1:8787 npm run voice
 */
import { chromium } from 'playwright';

const BASE = process.env.GINNY_URL ?? 'http://127.0.0.1:8787';
const QUESTIONS = [
  'GINNY, I bombed my robotics exam today and my friend aced it.',
  'GINNY, what is the most surprising thing about octopuses?',
  'GINNY, should I get a cat or a dog?',
  'GINNY, tell me something funny about robots.',
  'GINNY, how do you feel about rainy days?',
];
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function session<T>(fn: (page: import('playwright').Page) => Promise<T>): Promise<T> {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem('ginny.planWelcome', '1')); // the one-time notice would cover the buttons
  page.on('pageerror', (e) => { console.log('PAGE ERROR', e.message); process.exitCode = 1; });
  try {
    await page.goto(BASE);
    await page.waitForFunction(() => (window as any).ginny?.ctx.llmAvailable);
    await page.evaluate(() => {
      const w = window as any;
      w.ev = [];
      w.mouth = 0;
      w.ginny.bus.onAny((r: any) => { if (!['audio.level', 'faces', 'llm.delta'].includes(r.type)) w.ev.push(r); });
      const level = w.ginny.ctx.speaker.onLevel;
      w.ginny.ctx.speaker.onLevel = (l: number) => { w.mouth = Math.max(w.mouth, l); level(l); };
    });
    return await fn(page);
  } finally {
    const id = await page.evaluate(() => (window as any).ginny.ctx.personId).catch(() => null);
    if (id) await fetch(`${BASE}/api/memory/person/${id}`, { method: 'DELETE' });
    await browser.close();
  }
}

/** Speak and wait until GINNY has finished (or `ms` have passed); returns the events of this turn. */
const turn = (page: import('playwright').Page, text: string, ms = 25000, until = 'tts.end') => page.evaluate(async ({ text, ms, until }) => {
  const g = (window as any).ginny, w = window as any;
  w.ev = []; w.mouth = 0;
  // ignore anything still ending from the previous turn: count from this turn's final transcript
  let final = false, replied = false;
  const offs = [g.bus.on('asr.final', () => { final = true; }), g.bus.on('llm.done', () => { if (final) replied = true; })];
  const started = new Promise<void>((res) => { offs.push(g.bus.on('tts.start', () => { if (final) res(); })); });
  const t0 = performance.now();
  await g.sim.say(text);
  if (until === 'tts.start') await Promise.race([started, new Promise((r) => setTimeout(r, ms))]);
  else while (!(replied && !g.ctx.speaker.speaking) && performance.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50));
  for (const off of offs) off();
  return { ev: w.ev.map((e: any) => ({ type: e.type, at: e.at, payload: JSON.parse(JSON.stringify(e.payload)) })), mouth: w.mouth, voice: g.ctx.speaker.voiceName };
}, { text, ms, until });

async function main() {
  const check = (name: string, ok: boolean, detail: string) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`); if (!ok) process.exitCode = 1; };
  const jobs = [
    session(async (page) => {
      const audio: number[] = [], text: number[] = [];
      let mouth = 1, voice = '';
      for (const q of QUESTIONS) {
        const r = await turn(page, q, 15000, 'tts.start');
        const end = r.ev.find((e: any) => e.type === 'vad.end'), start = r.ev.find((e: any) => e.type === 'tts.start'), token = r.ev.filter((e: any) => e.type === 'llm.first_token').pop();
        if (end && start) audio.push(start.at - (end.at - end.payload.silenceMs));
        if (end && token) text.push(token.at - (end.at - end.payload.silenceMs));
        voice = r.voice;
        await page.waitForTimeout(900);
        mouth = Math.min(mouth, await page.evaluate(() => (window as any).mouth));
        await page.evaluate(() => (window as any).ginny.interrupt());
        await page.waitForTimeout(300);
      }
      check('voice starts after every question', audio.length === QUESTIONS.length, `${voice}: end of speech to sound, median ${Math.round(median(audio))} ms [${audio.map((x) => Math.round(x)).join(', ')}]; first token median ${Math.round(median(text))} ms`);
      if (!(await (await fetch(`${BASE}/api/health`)).json()).speech) console.log('SKIP  mouth follows the real audio (needs the neural voice, so an OpenRouter key)');
      else check('mouth follows the real audio', mouth > 0.05, `lowest peak level ${mouth.toFixed(2)}`);
    }),
    session(async (page) => {
      // Chromium's fake microphone beeps all the time, like a television that never stops
      const heard = async () => { await page.evaluate(() => { (window as any).peak = 0; }); await page.waitForTimeout(1500); return page.evaluate(() => (window as any).peak as number); };
      await page.evaluate(() => { const g = (window as any).ginny; g.bus.on('audio.level', (p: any) => { (window as any).peak = Math.max((window as any).peak ?? 0, p.level); }); });
      await page.click('#btn-mic');
      await page.waitForFunction(() => (window as any).ginny.ctx.mic?.ctx, null, { timeout: 15000 });
      await page.waitForTimeout(800);
      const idle = await heard();
      await page.keyboard.down('Space'); const held = await heard(); await page.keyboard.up('Space');
      await page.waitForTimeout(800);
      const after = await heard();
      check('hears nothing unless the talk button is held', idle < 0.001 && held > 0.01 && after < 0.001, `level idle ${idle.toFixed(4)}, held ${held.toFixed(4)}, after ${after.toFixed(4)}`);
    }),
    session(async (page) => {
      const early = await turn(page, 'Turn on the nuclear one.', 6000);
      check('needs her name before a conversation has started', !early.ev.some((e: any) => e.type === 'llm.done'), '');
      await turn(page, 'GINNY, tell me a story about a lighthouse keeper.', 15000, 'tts.start');
      await page.waitForTimeout(1200);
      const r = await turn(page, 'She displays outstanding leadership qualities in her annual review.', 9000);
      const resumed = r.ev.some((e: any) => e.type === 'tts.resume') && !r.ev.some((e: any) => e.type === 'tts.end' && e.payload.interrupted);
      check('carries on when other people are talking', resumed, r.ev.filter((e: any) => /tts\.(pause|resume|end)|llm\.done/.test(e.type)).map((e: any) => `${e.type} ${String(e.payload.text ?? '').slice(0, 30)}`).join(' > '));
      const stored = await page.evaluate(async () => JSON.stringify(await (await fetch(`/api/memory/person/${(window as any).ginny.ctx.personId}/export`)).json()));
      check('does not store overheard talk', !/leadership|nuclear/i.test(stored), '');
      await page.evaluate(() => (window as any).ginny.interrupt());
      const f = await turn(page, 'What was his name again?', 12000);
      check('still answers a follow-up without her name', f.ev.some((e: any) => e.type === 'tts.start'), f.ev.filter((e: any) => e.type === 'llm.done').map((e: any) => e.payload.text).join(' ').slice(0, 120));
    }),
    session(async (page) => {
      // Chromium's fake camera shows a green test picture with a moving pie shape
      await page.click('#btn-cam');
      await page.waitForFunction(() => !(document.getElementById('btn-vision') as HTMLButtonElement).disabled, null, { timeout: 30000 });
      const off = await page.evaluate(() => (window as any).ginny.ctx.captureFrame());
      check('sends no picture until vision is switched on', off === null, '');
      await page.click('#btn-vision');
      const r = await turn(page, 'GINNY, what colour is the background of what you can see?');
      const reply = r.ev.filter((e: any) => e.type === 'llm.done').map((e: any) => e.payload.text).join(' ');
      check('sees through the camera', /green/i.test(reply), reply.slice(0, 200));
    }),
    session(async (page) => {
      const r = await turn(page, 'GINNY, do a chicken dance for me.');
      check('invents a movement', r.ev.some((e: any) => e.type === 'action.started' && e.payload.action === 'custom'), r.ev.filter((e: any) => e.type === 'tool.used').map((e: any) => `${e.payload.name}: ${e.payload.args.name}`).join(', '));
      const s = await turn(page, 'GINNY, remind me in five seconds to stretch.');
      check('sets a reminder', s.ev.some((e: any) => e.type === 'tool.used' && e.payload.name === 'set_reminder'), '');
      const spoke = await page.waitForFunction(() => (window as any).ev.some((e: any) => e.type === 'turn.metrics' && e.payload.scenario === 'proactive'), null, { timeout: 20000 }).then(() => true, () => false);
      check('speaks first when the reminder is due', spoke, '');
    }),
    session(async (page) => {
      await turn(page, 'GINNY, think carefully about the best first robot project for a beginner with two hundred dollars.', 20000);
      const during = await turn(page, 'While you do that, what is your favourite colour?', 15000);
      const bg = await page.evaluate(() => (window as any).ginny.ctx.background.size);
      const done = await page.waitForFunction(() => (window as any).ginny.ctx.history.some((h: any) => h.content === '(You spoke first.)'), null, { timeout: 60000 }).then(() => true, () => false);
      const last = await page.evaluate(() => (window as any).ginny.ctx.history.at(-1)?.content);
      check('keeps chatting while thinking in the background', during.ev.some((e: any) => e.type === 'llm.done'), `still thinking: ${bg > 0}`);
      check('brings up the result by herself', done, String(last).slice(0, 220));
    }),
    session(async (page) => {
      await turn(page, 'GINNY, tell me a long story about a lighthouse.', 15000, 'tts.start');
      await page.waitForTimeout(1500);
      const r = await turn(page, 'Wait, what was the keeper called?', 15000, 'tts.start');
      const word = r.ev.find((e: any) => e.type === 'asr.partial'), cut = r.ev.find((e: any) => e.type === 'tts.end' && e.payload.interrupted);
      const note = await page.evaluate(() => (window as any).ginny.ctx.history.map((h: any) => h.content).find((c: string) => /interrupted/.test(c)));
      check('interruption stops the sound on the first word', !!cut && !!word && cut.at - word.at < 50, cut && word ? `${Math.round(cut.at - word.at)} ms` : 'not interrupted');
      check('remembers only what was heard', !!note, String(note).slice(0, 160));
      const w = await turn(page, 'GINNY, who won the most recent Formula 1 race? Look it up.', 25000);
      const reply = w.ev.filter((e: any) => e.type === 'llm.done').map((e: any) => e.payload.text).join(' ');
      check('answers with live information', /verstappen|norris|piastri|antonelli|russell|leclerc|hamilton/i.test(reply), reply.slice(0, 200));
    }),
  ];
  for (const r of await Promise.allSettled(jobs)) if (r.status === 'rejected') { console.log('FAIL ', r.reason); process.exitCode = 1; }
}
main();
