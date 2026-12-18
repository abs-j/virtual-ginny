import { bus } from './bus';
import { api } from './api';
import { Robot } from './robot/robot';
import { ActionScheduler } from './actions/scheduler';
import { Mic } from './audio/mic';
import { WebSpeechASR, SimulatedASR, EchoGuard, type AsrSource } from './asr/asr';
import { Speaker } from './speech/tts';
import { RealtimeMode } from './dialogue/realtime';
import { BaselineMode } from './dialogue/baseline';
import type { Ctx, Settings } from './dialogue/context';
import { Dashboard } from './dashboard';
import { Reminders } from './reminders';
import { SCENARIOS, type Scenario } from './scenarios';
import type { FacePerception } from './perception/faces';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);

// ------------------------------------------------------------------ settings
const defaults: Settings = { model: 'anthropic/claude-sonnet-5.5', speculative: true, earlyEndpoint: true, requireAddress: true, listen: 'hold', headphones: false, maxTokens: 700, commitHoldMs: 250, memoryPrefetch: true, serverAsr: false, scenario: 'live', voice: 'jessica', proactive: true };
const SETTINGS_VERSION = 2;
const saved = JSON.parse(localStorage.getItem('ginny.settings') ?? '{}');
// settings saved by the first version would pin the old model and reply length
if (saved.version !== SETTINGS_VERSION) { delete saved.model; delete saved.maxTokens; }
const settings: Settings = { ...defaults, ...saved };
if (params.get('asr') === 'sim') settings.listen = 'always'; // benchmark: continuous audio
for (const k of ['speculative', 'earlyEndpoint', 'memoryPrefetch'] as const) if (params.has(k)) settings[k] = params.get(k) !== '0';
const saveSettings = () => localStorage.setItem('ginny.settings', JSON.stringify({ ...settings, scenario: 'live', version: SETTINGS_VERSION }));

// ------------------------------------------------------------------ core objects
const robot = new Robot($<HTMLCanvasElement>('robot'));
robot.start();
const scheduler = new ActionScheduler(robot);
const speaker = new Speaker();
if (params.has('simtts')) speaker.simulate = true;
const echo = new EchoGuard();
const sim = new SimulatedASR(echo.isEcho);
let web: WebSpeechASR | null = null;

let guestId = sessionStorage.getItem('ginny.guest');
if (!guestId) { guestId = crypto.randomUUID(); sessionStorage.setItem('ginny.guest', guestId); }

const ctx: Ctx = {
  robot, scheduler, speaker, echo, mic: null, asr: sim, sessionId: crypto.randomUUID(), settings,
  personId: guestId, personName: null, identityVia: 'unknown', candidate: null, faces: [], history: [], lastInteraction: -Infinity, typed: false, llmAvailable: false,
  reminders: null, background: new Set(), captureFrame: () => (vision ? grabFrame() : null),
};
(window as any).ginny = { ctx, bus, sim, runScenario, setMode, scenarios: SCENARIOS, startMic: () => startMic(), interrupt: () => realtime.interrupt('requested'), get faces() { return faces; } };

// ------------------------------------------------------------------ vision (off until the person turns it on, every session)
let vision = false;
const frameCanvas = document.createElement('canvas');
function grabFrame(): string | null {
  const v = $<HTMLVideoElement>('video');
  if (v.readyState < 2 || !v.videoWidth) return null;
  const w = 640, h = Math.round((v.videoHeight / v.videoWidth) * w);
  frameCanvas.width = w;
  frameCanvas.height = h;
  frameCanvas.getContext('2d')!.drawImage(v, 0, 0, w, h);
  return frameCanvas.toDataURL('image/jpeg', 0.75);
}
function setVision(on: boolean) {
  vision = on;
  const b = $('btn-vision');
  b.setAttribute('aria-pressed', String(on));
  b.textContent = on ? 'GINNY can see' : 'Let GINNY see';
  b.classList.toggle('on', on);
}

// robot state changes -> bus (only on change)
let lastState = '';
const setState = robot.setState.bind(robot);
robot.setState = (s) => { setState(s); if (s !== lastState) { lastState = s; bus.emit('robot.state', { state: s }); } };

speaker.onSentence = (s) => echo.noteSpoken(s, 4000 + s.length * 80);
speaker.onLevel = (l) => robot.setMouth(l);
speaker.voice = settings.voice;
bus.on('tts.start', () => { robot.setSpeaking(true); robot.setState('speaking'); if (ctx.mic) ctx.mic.robotSpeaking = true; });
bus.on('tts.pause', () => robot.setSpeaking(false));
bus.on('tts.resume', () => robot.setSpeaking(true));
bus.on('tts.end', () => {
  robot.setSpeaking(false);
  echo.extend(1200);
  if (ctx.mic) setTimeout(() => { if (!speaker.speaking && ctx.mic) ctx.mic.robotSpeaking = false; }, 300);
  robot.setState(ctx.mic?.speaking ? 'listening' : 'idle');
});
bus.on('audio.level', ({ level }) => robot.setListeningLevel(level));
bus.on('vad.start', () => robot.setState('listening'));
scheduler.onStopSpeech = () => { speaker.cancel(); };

// whichever source produced the latest hypothesis is "the" ASR for endpointing
bus.on('asr.partial', ({ source }) => { ctx.asr = source === 'simulated' ? sim : (web as AsrSource) ?? sim; baseline.simulated = source === 'simulated'; });

// faces -> gaze + identity
let strangerSince = 0;
let candidateGoneSince = 0;
/** "that is not me": do not suggest the same person again for this face */
const notThem = new Set<string>();
function newGuest(via: string) {
  ctx.personId = crypto.randomUUID();
  ctx.personName = null;
  ctx.identityVia = 'unknown';
  ctx.candidate = null;
  ctx.history = [];
  void api.ensurePerson(ctx.personId).catch(() => undefined);
  bus.emit('speaker.changed', { personId: ctx.personId, name: null, via });
}
bus.on('identity.rejected', ({ personId }) => { for (const t of ctx.faces) if (t.personId === personId) notThem.add(`${t.trackId}:${personId}`); });
bus.on('faces', ({ tracks }) => {
  ctx.faces = tracks;
  const target = tracks.find((t) => t.speaking) ?? [...tracks].sort((a, b) => b.box.w - a.box.w)[0];
  if (target) robot.setGaze(target.cx, target.cy); else robot.setGaze(0, 0);
  const who = tracks.find((t) => t.speaking && t.personId) ?? (tracks.length === 1 && tracks[0].personId ? tracks[0] : null);
  if (who?.settled && who.personId && who.personId !== ctx.personId && who.personId !== ctx.candidate?.personId && !notThem.has(`${who.trackId}:${who.personId}`)) {
    // a face only suggests who it is: ask, and open their memories once they say yes
    if (ctx.identityVia !== 'unknown') newGuest('a new face');
    ctx.candidate = { personId: who.personId, name: who.name ?? 'someone you know', asked: false };
    bus.emit('speaker.changed', { personId: ctx.personId, name: null, via: `looks like ${ctx.candidate.name}` });
    void askWho(ctx.candidate);
  }
  if (ctx.candidate && !tracks.some((t) => t.personId === ctx.candidate!.personId)) {
    candidateGoneSince ||= performance.now();
    if (performance.now() - candidateGoneSince > 3000) { ctx.candidate = null; candidateGoneSince = 0; }
  } else candidateGoneSince = 0;
  // Someone she does not know has taken the place of the person she recognised: start afresh,
  // so that a stranger neither hears nor adds to somebody else's memories.
  const unknown = tracks.length === 1 && tracks[0].settled && !tracks[0].personId && ctx.identityVia === 'face recognition';
  if (!unknown) strangerSince = 0;
  else if (!strangerSince) strangerSince = performance.now();
  else if (performance.now() - strangerSince > 2000) {
    strangerSince = 0;
    newGuest('a new face');
  }
});
bus.on('face.arrived', ({ name }) => { if (name) robot.flashExpression('happy', 2); });

/** Someone who looks familiar walked up: say hello and ask, without giving anything away. */
async function askWho(c: NonNullable<Ctx['candidate']>) {
  if (!settings.proactive || mode !== 'realtime') return;
  const ok = await realtime.initiate(`Someone who looks like ${c.name} just walked up, but you are not certain. Say a warm hello and ask whether it is ${c.name}. Mention nothing you know about ${c.name}.`, null, 4000);
  if (ok) c.asked = true;
}

// ------------------------------------------------------------------ modes
const realtime = new RealtimeMode(ctx);
ctx.reminders = new Reminders((r) => {
  const plain = `Hey, a reminder: ${r.text}.`;
  void realtime.initiate(`A reminder you promised is due now: "${r.text}". Tell them.`, plain, 60000).then((ok) => { if (!ok) speaker.say(plain); });
});
const baseline = new BaselineMode(ctx);
let mode: 'realtime' | 'baseline' = params.get('mode') === 'baseline' ? 'baseline' : 'realtime';
function setMode(m: 'realtime' | 'baseline') {
  mode = m;
  if (m === 'realtime') { baseline.disable(); realtime.enable(); } else { realtime.disable(); baseline.enable(); }
  $('mode-realtime').classList.toggle('active', m === 'realtime');
  $('mode-baseline').classList.toggle('active', m === 'baseline');
  $('mode-realtime').setAttribute('aria-pressed', String(m === 'realtime'));
  $('mode-baseline').setAttribute('aria-pressed', String(m === 'baseline'));
  if (ctx.mic) ctx.mic.opts.hangoverMs = m === 'baseline' ? 1000 : 550; // ARIS used a ~1 s energy gate
  bus.emit('mode.changed', { mode: m });
}
$('mode-realtime').onclick = () => setMode('realtime');
$('mode-baseline').onclick = () => setMode('baseline');
setMode(mode);

const dashboard = new Dashboard(ctx);

// ------------------------------------------------------------------ microphone & ASR
async function startMic() {
  const btn = $<HTMLButtonElement>('btn-mic');
  if (ctx.mic) {
    ctx.mic.stop(); ctx.mic = null; web?.stop(); web = null;
    btn.textContent = 'Start microphone';
    return;
  }
  try {
    const mic = new Mic();
    mic.headphones = settings.headphones;
    await mic.start(undefined, localStorage.getItem('ginny.mic') || undefined).catch((e) => {
      // the chosen microphone was unplugged
      if ((e as Error).name !== 'OverconstrainedError' && (e as Error).name !== 'NotFoundError') throw e;
      localStorage.removeItem('ginny.mic');
      return mic.start();
    });
    void listMics();
    ctx.mic = mic;
    mic.mute(settings.listen === 'hold');
    mic.opts.hangoverMs = mode === 'baseline' ? 1000 : 550;
    if (params.get('asr') === 'sim') {
      // benchmark: real microphone audio drives VAD/recording; partials come from the simulator
      bus.emit('log', { level: 'info', msg: 'ASR: simulator (benchmark mode)' });
    } else if (WebSpeechASR.supported() && !settings.serverAsr) {
      web = new WebSpeechASR(echo.isEcho, settings_lang(), () => ctx.mic?.stream?.getAudioTracks()[0] ?? null);
      web.holdMode(settings.listen === 'hold');
      web.start();
      ctx.asr = web;
    } else {
      bus.emit('log', { level: 'warn', msg: settings.serverAsr ? 'Privacy mode: Whisper on the server per utterance (no partial transcripts, so no mid-utterance actions).' : 'Web Speech API not available in this browser: falling back to server ASR per utterance (no partial transcripts, so no mid-utterance actions).' });
      startServerAsrFallback();
    }
    btn.textContent = 'Stop microphone';
  } catch (e) {
    alert(`Microphone unavailable: ${(e as Error).message}`);
  }
}

/** Names are only available once microphone access has been granted. */
async function listMics() {
  const sel = $<HTMLSelectElement>('set-mic');
  const mics = (await navigator.mediaDevices?.enumerateDevices() ?? []).filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default');
  const using = ctx.mic?.stream?.getAudioTracks()[0]?.getSettings().deviceId ?? localStorage.getItem('ginny.mic');
  sel.replaceChildren(new Option('Chosen by the browser', ''), ...mics.map((d) => new Option(d.label || 'Microphone', d.deviceId)));
  if (mics.some((d) => d.deviceId === using)) sel.value = using!;
}
$<HTMLSelectElement>('set-mic').onchange = async (e) => {
  localStorage.setItem('ginny.mic', (e.target as HTMLSelectElement).value);
  if (ctx.mic) { await startMic(); await startMic(); } // stop, then start with the new one
};
void listMics();

function settings_lang() { return localStorage.getItem('ginny.lang') || navigator.language || 'en-US'; }

let fallbackUtt = 900000;
let fallbackStarted = false;
function startServerAsrFallback() {
  if (fallbackStarted) return;
  fallbackStarted = true;
  bus.on('vad.end', async () => {
    if (!ctx.mic || mode !== 'realtime') return;
    const wav = await ctx.mic.nextUtterance();
    try {
      const r = await api.asr(wav);
      if (r.text) bus.emit('asr.final', { text: r.text, utteranceId: ++fallbackUtt, source: 'server-asr' });
    } catch (e) { bus.emit('log', { level: 'error', msg: `server ASR: ${(e as Error).message}` }); }
  });
}
$('btn-mic').onclick = () => void startMic();

// ------------------------------------------------------------------ hold to talk

const talk = $<HTMLButtonElement>('btn-talk');
const listenSel = $<HTMLSelectElement>('set-listen');
let talking = false;

async function talkStart() {
  if (talking || settings.listen !== 'hold') return;
  talking = true;
  if (!ctx.mic) await startMic();
  if (!ctx.mic) { talking = false; return; }
  if (!talking) return; // let go while the microphone was starting
  if (speaker.speaking) realtime.interrupt('talk button pressed');
  web?.press();
  ctx.mic.mute(false);
  talk.classList.add('on');
  talk.textContent = 'Listening… let go to send';
}

function talkEnd() {
  if (!talking) return;
  talking = false;
  talk.classList.remove('on');
  talk.textContent = 'Hold to talk (or hold the spacebar)';
  web?.release();
  // people let go a little early: keep the last syllable
  setTimeout(() => { if (!talking && settings.listen === 'hold') ctx.mic?.mute(true); }, 200);
}

function applyListen() {
  talkEnd();
  const hold = settings.listen === 'hold';
  talk.hidden = !hold;
  web?.holdMode(hold);
  ctx.mic?.mute(hold);
}
listenSel.value = settings.listen;
listenSel.onchange = () => { settings.listen = listenSel.value as Settings['listen']; saveSettings(); applyListen(); };
talk.onpointerdown = (e) => { e.preventDefault(); talk.setPointerCapture(e.pointerId); void talkStart(); };
talk.onpointerup = talk.onpointercancel = talkEnd;
talk.oncontextmenu = (e) => e.preventDefault();
// the spacebar works anywhere except where it already means something
const spaceTaken = () => !!document.activeElement?.closest('input:not([type=checkbox]), textarea, select, button:not(#btn-talk), a');
window.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || settings.listen !== 'hold' || spaceTaken()) return;
  e.preventDefault();
  if (!e.repeat) void talkStart();
});
window.addEventListener('keyup', (e) => { if (e.code === 'Space') talkEnd(); });
window.addEventListener('blur', talkEnd);
// a button clicked with the mouse must not keep the spacebar for itself
document.addEventListener('click', (e) => { if (e.detail > 0) (e.target as Element).closest('button')?.blur(); });
applyListen();

// ------------------------------------------------------------------ camera & faces
let faces: FacePerception | null = null;
$('btn-cam').onclick = async () => {
  const btn = $<HTMLButtonElement>('btn-cam');
  if (faces?.running) { faces.stop(); btn.textContent = 'Start camera'; $('cam-off').hidden = false; setVision(false); $<HTMLButtonElement>('btn-vision').disabled = true; return; }
  btn.textContent = 'Loading models…';
  try {
    const { FacePerception } = await import('./perception/faces');
    faces ??= new FacePerception($<HTMLVideoElement>('video'));
    dashboard.setFaces(faces);
    await faces.start();
    $('cam-off').hidden = true;
    $<HTMLButtonElement>('btn-vision').disabled = false;
    btn.textContent = 'Stop camera';
  } catch (e) {
    btn.textContent = 'Start camera';
    alert(`Camera unavailable: ${(e as Error).message}`);
  }
};

$('btn-vision').onclick = () => setVision(!vision);

// ------------------------------------------------------------------ simulator & scenarios
$('sim-say').onclick = () => {
  const t = $<HTMLInputElement>('sim-text').value.trim();
  if (t) { baseline.simulated = true; ctx.typed = true; void sim.say(t); }
};
$<HTMLInputElement>('sim-text').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('sim-say').click(); });
const scSel = $<HTMLSelectElement>('scenario');
scSel.innerHTML = SCENARIOS.map((s) => `<option value="${s.id}">${s.title}</option>`).join('');
$('scenario-run').onclick = () => { const s = SCENARIOS.find((x) => x.id === scSel.value); if (s) void runScenario(s); };

function waitFor(type: 'tts.end' | 'llm.done', timeout: number) {
  return new Promise<void>((res) => {
    const off = bus.on(type, () => { off(); clearTimeout(t); res(); });
    const t = setTimeout(() => { off(); res(); }, timeout);
  });
}

async function runScenario(s: Scenario, opts: { audioMs?: number[] } = {}) {
  settings.scenario = s.id;
  baseline.simulated = !ctx.mic || !!opts.audioMs;
  let i = 0;
  for (const step of s.steps) {
    if ('say' in step) {
      $<HTMLInputElement>('sim-text').value = step.say;
      const spokenMs = opts.audioMs?.[i++];
      await sim.say(step.say, spokenMs ? { spokenMs, emitVad: !ctx.mic } : {});
    } else if ('waitForSpeechStart' in step) {
      await new Promise<void>((res) => { const off = bus.on('tts.start', () => { off(); res(); }); setTimeout(() => { off(); res(); }, step.waitForSpeechStart); });
    } else if ('wait' in step) {
      await new Promise((r) => setTimeout(r, step.wait));
    } else {
      // wait for the reply to start, then for speech to finish (or time out)
      await waitFor('llm.done', step.waitForSpeech);
      if (speaker.speaking) await waitFor('tts.end', step.waitForSpeech);
    }
  }
  settings.scenario = 'live';
}

// ------------------------------------------------------------------ settings UI
$('btn-settings').onclick = () => {
  const s = $('settings');
  s.hidden = !s.hidden;
  $('btn-settings').setAttribute('aria-expanded', String(!s.hidden));
};
const bindCheck = (id: string, key: 'speculative' | 'earlyEndpoint' | 'memoryPrefetch' | 'requireAddress' | 'headphones' | 'serverAsr' | 'proactive') => {
  const el = $<HTMLInputElement>(id);
  el.checked = settings[key];
  el.onchange = () => { settings[key] = el.checked; if (key === 'headphones') { echo.disabled = el.checked; if (ctx.mic) ctx.mic.headphones = el.checked; } saveSettings(); };
};
bindCheck('set-spec', 'speculative');
bindCheck('set-early', 'earlyEndpoint');
bindCheck('set-prefetch', 'memoryPrefetch');
bindCheck('set-address', 'requireAddress');
bindCheck('set-headphones', 'headphones');
bindCheck('set-serverasr', 'serverAsr');
bindCheck('set-proactive', 'proactive');
echo.disabled = settings.headphones;
const hold = $<HTMLInputElement>('set-hold');
hold.value = String(settings.commitHoldMs);
hold.onchange = () => { settings.commitHoldMs = Number(hold.value); saveSettings(); };
const lang = $<HTMLInputElement>('set-lang');
lang.value = settings_lang();
lang.onchange = () => localStorage.setItem('ginny.lang', lang.value);

// ------------------------------------------------------------------ model and ChatGPT plan
type Health = Awaited<ReturnType<typeof api.health>>;
let planConnected = false;
function showHealth(h: Health) {
  ctx.llmAvailable = h.llm;
  const { connected, email, problem } = h.chatgpt;
  // this browser switches to the plan once; after that the person's own choice of model stands
  const newPlan = connected && !localStorage.getItem('ginny.onPlan');
  if (newPlan) localStorage.setItem('ginny.onPlan', '1');
  else if (!connected) localStorage.removeItem('ginny.onPlan');
  if (newPlan || !h.allowedModels.some((m) => m.id === settings.model)) { settings.model = h.models.chat; if (newPlan) saveSettings(); }
  planConnected = connected;
  const sel = $<HTMLSelectElement>('set-model');
  sel.replaceChildren(...h.allowedModels.map((m) => new Option(m.label, m.id, false, m.id === settings.model)));
  $('plan-off').hidden = connected;
  $('plan-on').hidden = !connected;
  $('plan-email').textContent = email ?? '';
  const note = $('plan-note');
  const using = connected && settings.model.startsWith('chatgpt/');
  note.hidden = !using && !problem;
  note.classList.toggle('bad', !!problem);
  note.querySelector('span')!.textContent = problem ?? 'Using ChatGPT plan';
  if (newPlan && !params.has('simtts') && !localStorage.getItem('ginny.planWelcome')) { localStorage.setItem('ginny.planWelcome', '1'); $<HTMLDialogElement>('plan-welcome').showModal(); }
}
const refreshHealth = () => api.health().then(showHealth).catch(() => undefined);
let planPoll = 0;
$('plan-connect').onclick = () => {
  clearInterval(planPoll);
  const until = Date.now() + 15 * 60_000;
  planPoll = window.setInterval(() => { if (planConnected || Date.now() > until) clearInterval(planPoll); else void refreshHealth(); }, 2000);
};
window.addEventListener('focus', () => void refreshHealth());
$('plan-signout').onclick = async () => {
  const r = await fetch('/api/chatgpt/signout', { method: 'POST' }).then((x) => x.json()).catch(() => ({ confirmed: false }));
  await refreshHealth();
  if (!r.confirmed) alert('Signed out here, but OpenAI did not confirm it. You can also disconnect Virtual GINNY in ChatGPT settings.');
};
bus.on('llm.failed', () => void refreshHealth());

// ------------------------------------------------------------------ status
async function init() {
  try {
    const h = await api.health();
    speaker.neuralAvailable = h.speech;
    const vs = $<HTMLSelectElement>('set-voice');
    vs.innerHTML = [...h.voices, { id: 'browser', label: 'Built-in (free)' }].map((v) => `<option value="${v.id}" ${v.id === settings.voice ? 'selected' : ''}>${v.label}</option>`).join('');
    vs.onchange = () => { settings.voice = speaker.voice = vs.value; saveSettings(); speaker.cancel(); speaker.say('Hi! This is how I sound now.'); };
    $<HTMLSelectElement>('set-model').onchange = (e) => { settings.model = (e.target as HTMLSelectElement).value; saveSettings(); showHealth(h); };
    showHealth(h);
    if (!h.llm) bus.emit('log', { level: 'warn', msg: 'No ChatGPT plan or OpenRouter key: actions and memory work, conversation is offline.' });
  } catch {
    bus.emit('log', { level: 'error', msg: 'Server not reachable' });
  }
  await api.ensurePerson(ctx.personId).catch(() => undefined);
  if (params.has('autostart-mic')) void startMic();
}
void init();

setInterval(() => {
  $('status').innerHTML = [
    `mode <b>${mode}</b>`,
    `LLM <b>${ctx.llmAvailable ? settings.model : 'offline'}</b>`,
    `ASR <b>${ctx.mic ? (web ? 'Web Speech (streaming)' : 'server per utterance') : 'simulator'}</b>`,
    `voice <b>${speaker.voiceName}</b>`,
    `render <b>${Math.round(robot.fps)} fps</b>`,
    faces?.running ? `faces <b>${faces.backend} · ${Math.round(faces.lastMs)} ms</b>` : '',
    `speaker <b>${ctx.personName ?? 'guest'}</b>`,
  ].filter(Boolean).join(' · ');
}, 1000);

bus.on('log', ({ level, msg }) => { if (level !== 'info') console[level === 'error' ? 'error' : 'warn'](msg); });
