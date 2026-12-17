/**
 * Real-time vs ARIS-baseline latency benchmark.
 *
 * Each trial launches headless Chromium with a synthesised utterance (espeak-ng)
 * as the fake microphone, so voice activity detection, utterance recording and
 * the baseline's server ASR all run on real audio. In real-time mode the
 * streaming partial transcripts come from the simulator, scheduled from the
 * real VAD onset at the utterance's speaking rate plus a 250 ms recognition
 * lag (an assumption about Web Speech, which headless Chromium lacks).
 * The LLM, embeddings, memory and ASR calls are real OpenRouter calls.
 *
 *   npm run build && npm start      # server with OPENROUTER_API_KEY
 *   npm run bench -- --trials 5
 */
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.GINNY_URL ?? 'http://127.0.0.1:8787';
const OUT = path.resolve(process.env.GINNY_OUT ?? 'bench-out');
const argTrials = process.argv.indexOf('--trials');
const TRIALS = argTrials > 0 ? Number(process.argv[argTrials + 1]) : 3;
fs.mkdirSync(path.join(OUT, 'audio'), { recursive: true });

const UTTERANCES: { id: string; text: string; expectAction: string | null }[] = [
  { id: 'acceptance', text: 'GINNY, start dancing while I tell you about my day at university. I had my robotics exam this morning and I think it went really well.', expectAction: 'dance' },
  { id: 'short-command', text: 'GINNY, can you wave at me please?', expectAction: 'wave' },
  { id: 'negation', text: "GINNY, please don't dance right now, just tell me a fun fact.", expectAction: null },
  { id: 'correction', text: 'GINNY, wave at me, no, actually nod your head.', expectAction: 'nod' },
  { id: 'question', text: 'GINNY, what do you remember about my studies?', expectAction: null },
];

/** Synthesise speech with 1.5 s of leading silence and 4 s trailing; return speech duration (ms). */
function synth(id: string, text: string): { file: string; speechMs: number } {
  const raw = path.join(OUT, 'audio', `${id}.raw.wav`);
  const file = path.join(OUT, 'audio', `${id}.wav`);
  execFileSync('espeak-ng', ['-s', '165', '-w', raw, text]);
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-af', 'adelay=1500|1500,apad=pad_dur=4', '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', file]);
  const dur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', raw]).toString());
  return { file, speechMs: Math.round(dur * 1000) };
}

async function seedMemory(): Promise<string> {
  await fetch(`${BASE}/api/memory`, { method: 'DELETE' });
  const p = await (await fetch(`${BASE}/api/memory/person`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Alex' }) })).json();
  for (const text of ['My name is Alex. Sam is my friend and I am a PhD student in robotics at Monash.', 'I love jazz music and I have a robotics exam coming up this week.']) {
    await fetch(`${BASE}/api/memory/message`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ personId: p.id, sessionId: 'seed', role: 'user', text }) });
    await fetch(`${BASE}/api/memory/extract`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ personId: p.id, text }) });
  }
  return p.id;
}

interface Row { [k: string]: unknown }

async function trial(mode: 'realtime' | 'baseline', u: (typeof UTTERANCES)[number], audio: { file: string; speechMs: number }, personId: string, n: number): Promise<Row> {
  const browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${audio.file}%noloop`, '--autoplay-policy=no-user-gesture-required'],
  });
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  try {
    await page.goto(`${BASE}/?simtts=1&asr=sim&mode=${mode}`);
    await page.waitForFunction(() => (window as any).ginny?.ctx);
    await page.evaluate(({ personId, text, speechMs, scenario }) => {
      const g = (window as any).ginny;
      g.ctx.personId = personId; g.ctx.personName = 'Alex'; g.ctx.identityVia = 'face recognition';
      g.ctx.settings.scenario = scenario;
      const w = window as any;
      w.__metrics = new Map();
      w.__actions = [];
      g.bus.on('turn.metrics', (m: any) => w.__metrics.set(m.turnId, m));
      g.bus.on('action.started', (a: any, at: number) => w.__actions.push({ type: 'start', action: a.action, source: a.source, at }));
      g.bus.on('action.ended', (a: any, at: number) => w.__actions.push({ type: 'end', action: a.action, reason: a.reason, at }));
      g.bus.on('vad.start', () => {
        if (w.__said || g.ctx.settings.scenario === 'baseline-noasr') return;
        w.__said = true;
        // partials at the real speaking rate, 250 ms after each word (VAD onset is already 120 ms late)
        if (g.ctx.settings && (window as any).ginny) g.sim.say(text, { spokenMs: speechMs, emitVad: false, lagMs: 130, finalDelayMs: 1100 });
      });
    }, { personId, text: u.text, speechMs: audio.speechMs, scenario: u.id });
    if (mode === 'baseline') await page.evaluate(() => { (window as any).ginny.sim.say = () => Promise.resolve(); });
    await page.evaluate(() => (window as any).ginny.startMic());
    // wait for the turn to finish: speech + processing + reply
    await page.waitForTimeout(1500 + audio.speechMs + 9000);
    const res = await page.evaluate(() => ({ metrics: [...(window as any).__metrics.values()], actions: (window as any).__actions }));
    const m = res.metrics.filter((x: any) => x.text).sort((a: any, b: any) => (b.ttsRequest ?? 0) - (a.ttsRequest ?? 0))[0] ?? {};
    const started = res.actions.filter((a: any) => a.type === 'start').map((a: any) => a.action);
    const cancelled = res.actions.filter((a: any) => a.type === 'end' && ['corrected', 'negated', 'retracted', 'conditional'].includes(a.reason)).map((a: any) => a.action);
    const finalActions = started.filter((a: string) => !cancelled.includes(a));
    const correct = u.expectAction === null ? !finalActions.length || u.id === 'question' : finalActions.includes(u.expectAction) && finalActions.length === 1;
    return {
      mode, scenario: u.id, trial: n, speechMs: audio.speechMs, transcript: m.text, actions: started.join('+'), cancelled: cancelled.join('+'), correct,
      actionVsSpeechEndMs: m.actionVsSpeechEndMs, responseTextMs: m.responseTtsRequestMs, llmTtftMs: m.llmTtftMs, serverTtftMs: m.llmServerTtftMs, memoryWaitMs: m.memoryMs,
      asrMs: m.asrMs, reasonerMs: m.reasonerMs, speculativeHit: m.speculativeHit, errors: errors.length,
    };
  } finally {
    await browser.close();
  }
}

function median(xs: number[]) { const v = xs.filter(Number.isFinite).sort((a, b) => a - b); if (!v.length) return NaN; const m = Math.floor(v.length / 2); return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2; }
function q(xs: number[], p: number) { const v = xs.filter(Number.isFinite).sort((a, b) => a - b); if (!v.length) return NaN; return v[Math.min(v.length - 1, Math.floor(p * (v.length - 1) + 0.5))]; }
const f = (x: number) => (Number.isFinite(x) ? String(Math.round(x)) : 'n/a');

async function main() {
  const health = await (await fetch(`${BASE}/api/health`)).json();
  if (!health.llm) throw new Error('Server has no OPENROUTER_API_KEY; the benchmark needs real LLM calls.');
  const personId = await seedMemory();
  const rows: Row[] = [];
  for (const u of UTTERANCES) {
    const audio = synth(u.id, u.text);
    for (let n = 1; n <= TRIALS; n++) {
      for (const mode of ['realtime', 'baseline'] as const) {
        const r = await trial(mode, u, audio, personId, n);
        rows.push(r);
        console.log(JSON.stringify(r));
      }
    }
  }
  fs.writeFileSync(path.join(OUT, 'bench-results.json'), JSON.stringify(rows, null, 2));

  const lines: string[] = [];
  lines.push(`Trials per cell: ${TRIALS}. Model: ${health.models.chat}. ASR (baseline): ${health.models.asr}. ${new Date().toISOString()}`);
  lines.push('');
  lines.push('| scenario | mode | correct | action vs end of speech, ms (median [min, max]) | reply text vs end of speech, ms (median [min, max]) | LLM TTFT ms (browser / server) | ASR ms | reasoner ms | memory wait ms | speculative hits |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const u of UTTERANCES) {
    for (const mode of ['realtime', 'baseline']) {
      const rs = rows.filter((r) => r.scenario === u.id && r.mode === mode);
      const col = (k: string) => rs.map((r) => r[k] as number).filter((x) => typeof x === 'number');
      const a = col('actionVsSpeechEndMs'), t = col('responseTextMs');
      const span = (xs: number[]) => (xs.length ? `${f(median(xs))} [${f(q(xs, 0))}, ${f(q(xs, 1))}]` : 'n/a');
      lines.push(`| ${u.id} | ${mode} | ${rs.filter((r) => r.correct).length}/${rs.length} | ${span(a)} | ${span(t)} | ${f(median(col('llmTtftMs')))} / ${f(median(col('serverTtftMs')))} | ${f(median(col('asrMs')))} | ${f(median(col('reasonerMs')))} | ${f(median(col('memoryWaitMs')))} | ${mode === 'realtime' ? `${rs.filter((r) => r.speculativeHit).length}/${rs.length}` : 'n/a'} |`);
    }
  }
  fs.writeFileSync(path.join(OUT, 'bench-summary.md'), lines.join('\n') + '\n');
  console.log('\n' + lines.join('\n'));
}

main().catch((e) => { console.error(e); process.exit(1); });
