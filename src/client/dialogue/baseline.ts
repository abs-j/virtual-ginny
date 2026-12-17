/**
 * Sequential ARIS-style baseline (for experimental comparison).
 *
 * Reproduces the ARIS control flow (server/media_manager -> Whisper ->
 * Reasoner -> Executor -> one API):
 *   1. wait for the end of the utterance (energy gate),
 *   2. transcribe the whole utterance (server ASR),
 *   3. Reasoner LLM picks ONE state with the ARIS prompt
 *      (speak / silent / vision / standard movement / custom movement / bad input / no change),
 *   4. Executor runs that single API: a dance, a custom movement, or a RAG
 *      reply that is generated in full and then spoken.
 * Nothing happens until the user stops talking, only one API runs per turn,
 * and the robot does not listen while it is processing or speaking.
 */
import { bus } from '../bus';
import { api, type Retrieval } from '../api';
import { ACTIONS, type ActionName } from '../../shared/intent';
import { derive, type TurnMetrics } from '../metrics';
import { buildMessages, TagParser, type Ctx } from './context';

/** Ported from ARIS server/reasoner/prompt.py (examples abridged). */
export const ARIS_REASONER_PROMPT = `You are an agent programmed to respond strictly according to the following rules: Your name is Ginny, but you can be called jeanie, Jenny, Genie, etc.
1. If the user explicitly asks you to "speak," or "talk," respond with "speak".
2. If the user explicitly asks you to "be silent," respond with "silent".
3. If the user asks a question requiring vision to answer (e.g., "what's in my hand," "how do you think I look"), respond with "vision".
4. If the user provides no input or says "You" or "Thank you", respond with "bad input". Use it sparingly
5. If the user asks you perform any sort of custom movement, like handshaking, high fiving, or something like "move your body parts", respond with "custom movement".
6. If you are asked to perform a dance, headbanging respond with "standard movement"
7. For any other input or scenario, respond with "no change".
8. If you think the input is actually not talking to you should output "bad input". This should be cases where you are 3rd person and being talked to
Examples:
input: Hey how are you doing -> no change
input: speak to me -> speak
input: Hey Jenny, what are you upto -> no change
input: what do you think I am wearing -> vision
input: thank you -> bad input
input: please be silent -> silent
input: can you give me hand shake -> custom movement
input: move forward for me -> custom movement
input: okay do a dance -> standard movement
input: raise your hands -> custom movement
input: can you dance for me -> standard movement
input: can you give a high five -> custom movement
input: The robot's speech recognition is still struggling with accents. -> bad input
Strictly follow these rules and provide no additional explanation or context in your responses.`;

const STATES = ['speak', 'silent', 'vision', 'standard movement', 'custom movement', 'bad input', 'no change'];

/** ARIS executor's find_best_match (difflib SequenceMatcher) approximated with token overlap. */
export function bestState(s: string): string {
  const t = s.toLowerCase().trim().replace(/[."']/g, '');
  if (STATES.includes(t)) return t;
  let best = 'no change', score = -1;
  for (const st of STATES) {
    const a = new Set(t.split(/\s+/)), b = st.split(' ');
    const sc = b.filter((w) => a.has(w)).length / b.length;
    if (sc > score) { score = sc; best = st; }
  }
  return best;
}

let baselineTurn = 100000;

export class BaselineMode {
  enabled = false;
  busy = false;
  private state = 'speak';
  private offs: (() => void)[] = [];
  private pendingText: string | null = null;

  constructor(private ctx: Ctx) {}

  enable() {
    if (this.enabled) return;
    this.enabled = true;
    this.offs = [
      // with a microphone: record the utterance and transcribe it on the server (ARIS used Whisper)
      bus.on('vad.start', (_p, at) => { if (!this.busy) this.speechStart = at - (this.ctx.mic?.opts.onsetMs ?? 0); }),
      bus.on('vad.end', ({ silenceMs }, at) => { if (!this.busy && this.ctx.mic && !this.simulated) void this.fromAudio(at - silenceMs); }),
      // simulated/typed input has no audio: use the final transcript (ASR step skipped)
      bus.on('asr.final', ({ text, source }, at) => { if (!this.busy && (source === 'simulated' || this.simulated)) void this.run(text, at, this.speechEndSim ?? at, 0); }),
      bus.on('vad.end', ({ silenceMs }, at) => { this.speechEndSim = at - silenceMs; }),
    ];
  }

  disable() {
    this.enabled = false;
    for (const o of this.offs) o();
    this.offs = [];
  }

  /** true when input comes from the simulator rather than the microphone */
  simulated = false;
  private speechStart: number | undefined;
  private speechEndSim: number | undefined;

  private async fromAudio(at: number) {
    if (!this.ctx.mic) return;
    this.busy = true;
    const speechEnd = at;
    const wav = await this.ctx.mic.nextUtterance();
    try {
      this.ctx.robot.setState('thinking');
      const asr = await api.asr(wav);
      bus.emit('asr.final', { text: asr.text, utteranceId: -1, source: 'server-asr' });
      await this.run(asr.text, performance.now(), speechEnd, asr.ms, true);
    } catch (e) {
      bus.emit('log', { level: 'error', msg: `baseline ASR: ${(e as Error).message}` });
      this.busy = false;
      this.ctx.robot.setState('idle');
    }
  }

  async run(text: string, finalAt: number, speechEnd: number, asrMs: number, alreadyBusy = false) {
    if (this.busy && !alreadyBusy) return;
    this.busy = true;
    const m: TurnMetrics = { turnId: ++baselineTurn, mode: 'baseline', text, speechStart: this.speechStart, speechEnd, finalTranscript: finalAt, asrMs: Math.round(asrMs), scenario: this.ctx.settings.scenario };
    this.speechStart = undefined;
    try {
      if (!text.trim()) return;
      if (!this.ctx.llmAvailable) { bus.emit('log', { level: 'warn', msg: 'baseline needs an OpenRouter key' }); return; }
      // 1. Reasoner
      this.ctx.robot.setState('thinking');
      const t0 = performance.now();
      const r = await api.chat([{ role: 'system', content: ARIS_REASONER_PROMPT }, { role: 'user', content: text }], { model: this.ctx.settings.model, maxTokens: 40, temperature: 0 });
      m.reasonerMs = Math.round(performance.now() - t0);
      let state = bestState(r.text);
      bus.emit('log', { level: 'info', msg: `[baseline] ARIS reasoner chose "${state}" in ${m.reasonerMs} ms` });
      m.commandDetected = performance.now();
      // ARIS keeps the previous state on "no change" / "bad input"
      if (state === 'no change') state = ['speak', 'silent'].includes(this.state) ? this.state : 'speak';
      if (state === 'bad input') { this.publish(m); return; }
      this.state = state;
      // 2. Executor: exactly one API
      if (state === 'standard movement') {
        m.actionStart = performance.now(); m.actionName = 'dance';
        this.ctx.scheduler.start('dance', { duration: 8 }, 'baseline');
      } else if (state === 'custom movement') {
        const t1 = performance.now();
        const c = await api.chat([{ role: 'system', content: `Pick the single robot movement that best matches the request. Answer with one of: ${ACTIONS.join(', ')}.` }, { role: 'user', content: text }], { model: this.ctx.settings.model, maxTokens: 40, temperature: 0 });
        const a = (ACTIONS as string[]).find((x) => c.text.toLowerCase().includes(x)) as ActionName | undefined;
        m.reasonerMs = (m.reasonerMs ?? 0) + Math.round(performance.now() - t1);
        if (a) { m.actionStart = performance.now(); m.actionName = a; this.ctx.scheduler.start(a, {}, 'baseline'); }
      } else if (state === 'silent') {
        this.ctx.speaker.cancel();
      } else {
        // speak / vision: RAG retrieval, full (non-streamed) generation, then speech
        const tm = performance.now();
        let memory: Retrieval | null = null;
        try { memory = await api.retrieve(this.ctx.personId, text); } catch { memory = null; }
        m.memoryMs = Math.round(performance.now() - tm);
        m.memoryReady = performance.now();
        const notes = state === 'vision' ? [`The person asked a visual question. What you can see: ${this.ctx.faces.length ? this.ctx.faces.map((f) => `${f.name ?? 'a person'} looking ${f.expression}`).join(', ') : 'nothing (camera off)'}.`] : [];
        const msgs = buildMessages({ userText: text, memory, ctx: this.ctx, startedNow: [], notes });
        m.llmRequest = performance.now();
        const reply = await api.chat(msgs, { model: this.ctx.settings.model, maxTokens: this.ctx.settings.maxTokens });
        m.llmFirstToken = m.llmDone = performance.now();
        let spoken = '';
        const tp = new TagParser(() => undefined, (t) => { spoken += t; });
        tp.push(reply.text); tp.end();
        this.ctx.history.push({ role: 'user', content: text }, { role: 'assistant', content: spoken.trim() });
        m.ttsRequest = performance.now();
        this.ctx.robot.setState('speaking');
        const started = new Promise<void>((res) => { const off = bus.on('tts.start', (_p, at) => { m.ttsStart = at; off(); res(); }); setTimeout(res, 3000); });
        const ended = new Promise<void>((res) => { const off = bus.on('tts.end', () => { off(); res(); }); });
        this.ctx.speaker.say(spoken);
        await started;
        this.publish(m);
        await ended; // ARIS does not listen while it speaks
        void api.addMessage(this.ctx.personId, this.ctx.sessionId, 'user', text).then(() => api.addMessage(this.ctx.personId, this.ctx.sessionId, 'assistant', spoken.trim())).then(() => api.extract(this.ctx.personId, text)).catch(() => undefined);
      }
      this.publish(m);
    } catch (e) {
      bus.emit('log', { level: 'error', msg: `baseline: ${(e as Error).message}` });
    } finally {
      this.busy = false;
      if (!this.ctx.speaker.speaking) this.ctx.robot.setState('idle');
      void this.pendingText;
    }
  }

  private publish(m: TurnMetrics) { bus.emit('turn.metrics', derive({ ...m })); }
}
