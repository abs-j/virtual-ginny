/**
 * Real-time mode: concurrent, event-driven, incremental.
 *
 *   partial ASR ──► incremental intent tracker ──► action scheduler (acts mid-utterance)
 *        │
 *        ├──► memory prefetch (retrieval runs while the user is still talking)
 *        │
 *   short pause ──► speculative LLM request on the current partial
 *        │
 *   VAD end ──► early endpoint ──► adopt the speculative stream if the final
 *                                  transcript matches, else start a fresh one
 *   LLM deltas ──► [[tag]] parser ──► actions / expressions
 *              └─► sentence chunker ──► speech (while the robot keeps moving)
 *
 *   user speech while GINNY talks ──► pause speech; real words ──► cancel (barge-in)
 */
import { bus } from '../bus';
import { api, type Retrieval, type ToolEvent } from '../api';
import { claimsFloor, identityAnswer, looksUnfinished } from '../../shared/turn';
import { cleanKeyframes } from '../../shared/movement';
import { IncrementalIntentTracker, parseUtterance, ACTIONS, type ActionName, type IntentEvent } from '../../shared/intent';
import { derive, type TurnMetrics } from '../metrics';
import { buildMessages, describeCondition, EXPRESSIONS, replyOpening, TagParser, type Ctx } from './context';
import type { Expression } from '../robot/robot';

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();
const BACKCHANNEL = /^(yeah|yes|yep|uh huh|uh-huh|mhm|mm|hmm|okay|ok|right|sure|wow|haha|ha|cool|nice|oh|ah|i see|totally|exactly)( (yeah|yes|okay|ok|right|wow|nice))*$/;
const contentWords = (s: string) => norm(s).split(' ').filter((w) => w.length > 3);

interface LlmRun {
  turnId: number;
  text: string;
  controller: AbortController;
  deltas: string[];
  tools: ToolEvent[];
  onTool: ((t: ToolEvent) => void) | null;
  done: boolean;
  error: string | null;
  requestAt: number;
  firstTokenAt: number | null;
  serverTtftMs: number | null;
  sink: ((d: string) => void) | null;
  onDone: (() => void) | null;
  memory: Retrieval | null;
}

interface UtteranceState {
  tracker: IncrementalIntentTracker;
  metrics: TurnMetrics;
  startedActions: string[];
}

let turnSeq = 0;

export class RealtimeMode {
  enabled = false;
  private utterances = new Map<number, UtteranceState>();
  private openMetrics: TurnMetrics | null = null;
  private prefetch: { query: string; promise: Promise<Retrieval | null>; result: Retrieval | null; at: number } | null = null;
  private speculative: LlmRun | null = null;
  private responding: LlmRun | null = null;
  private lastPartialAt = 0;
  private lastPartialText = '';
  private bargeTimer = 0;
  private bargePending = false;
  private ticker = 0;
  private speechActive = false;
  private offs: (() => void)[] = [];

  constructor(private ctx: Ctx) {}

  enable() {
    if (this.enabled) return;
    this.enabled = true;
    this.offs = [
      bus.on('vad.start', (_p, at) => this.onSpeechStart(at)),
      bus.on('vad.end', ({ silenceMs }, at) => this.onSpeechEnd(at, silenceMs ?? 0)),
      bus.on('asr.partial', ({ text, utteranceId }, at) => this.onPartial(text, utteranceId, at)),
      bus.on('asr.final', ({ text, utteranceId }, at) => void this.onFinal(text, utteranceId, at)),
      bus.on('tts.start', (_p, at) => {
        const m = this.lastRespondedMetrics;
        if (m && m.ttsStart === undefined) { m.ttsStart = at; this.publish(m); }
      }),
    ];
    this.ticker = window.setInterval(() => this.tick(), 40);
  }

  disable() {
    this.enabled = false;
    for (const o of this.offs) o();
    this.offs = [];
    clearInterval(this.ticker);
    this.abortAll('mode switched');
  }

  private lastRespondedMetrics: TurnMetrics | null = null;

  /** Certainly meant for GINNY: typed, or said while holding the talk button. */
  private get forHer() { return this.ctx.typed || (!!this.ctx.mic && this.ctx.settings.listen === 'hold'); }
  /** Hands-free in a noisy room: only sentences containing her name count. */
  private get nameOnly() { return !!this.ctx.mic && this.ctx.settings.listen === 'name'; }
  private claims(text: string) { return this.forHer || (this.nameOnly ? parseUtterance(text).addressed : claimsFloor(text)); }

  private engaged = () => this.forHer || (!this.nameOnly && (performance.now() - this.ctx.lastInteraction < 45000 || this.ctx.faces.some((f) => f.speaking) || !this.ctx.settings.requireAddress));

  private metricsFor(utt: number, at: number): UtteranceState {
    let u = this.utterances.get(utt);
    if (!u) {
      const m = this.openMetrics ?? { turnId: ++turnSeq, mode: 'realtime' as const, text: '', scenario: this.ctx.settings.scenario };
      this.openMetrics = null;
      m.firstPartial ??= at;
      if (m.speechStart === undefined) m.speechStart = at - 300;
      u = { tracker: new IncrementalIntentTracker({ commitHoldMs: this.ctx.settings.commitHoldMs, requireAddress: this.ctx.settings.requireAddress || this.nameOnly }, this.engaged), metrics: m, startedActions: [] };
      this.utterances.set(utt, u);
      if (this.utterances.size > 20) this.utterances.delete(this.utterances.keys().next().value!);
    }
    return u;
  }

  // ------------------------------------------------------------------ audio events

  private onSpeechStart(at: number) {
    this.speechActive = true;
    const onset = this.ctx.mic ? this.ctx.mic.opts.onsetMs : 0;
    this.openMetrics = { turnId: ++turnSeq, mode: 'realtime', text: '', speechStart: at - onset, scenario: this.ctx.settings.scenario };
    this.ctx.robot.setState('listening');
    // soft barge-in: pause our speech until we know it is real speech, not noise or echo
    // (with a television on, sound alone means nothing: wait for her name)
    if (this.ctx.speaker.speaking && !this.ctx.speaker.paused && !this.nameOnly) {
      this.ctx.speaker.pause();
      this.bargePending = true;
      clearTimeout(this.bargeTimer);
      this.bargeTimer = window.setTimeout(() => {
        if (this.bargePending) { this.bargePending = false; this.ctx.speaker.resume(); bus.emit('log', { level: 'info', msg: 'barge-in: no words, resumed speaking' }); }
      }, 1400);
    }
  }

  private endpointPendingSince: number | null = null;

  private onSpeechEnd(at: number, silenceMs: number) {
    this.speechActive = false;
    const lastVoice = at - silenceMs;
    this.lastVoiceEnd = lastVoice;
    for (const u of this.utterances.values()) if (u.metrics.speechEnd === undefined && u.metrics.finalTranscript === undefined) u.metrics.speechEnd = lastVoice;
    if (this.openMetrics) this.openMetrics = null; // noise burst without words
    // close the turn once the recognizer has caught up with the audio (see tick)
    // while the talk button decides, letting go ends the turn, not a pause
    if (this.ctx.settings.earlyEndpoint && !(this.ctx.mic && this.ctx.settings.listen === 'hold' && this.ctx.asr.name === 'webspeech')) this.endpointPendingSince = at;
  }

  private lastVoiceEnd = 0;
  private lastNod = 0;
  private lastWarm = 0;

  // ------------------------------------------------------------------ ASR events

  private onPartial(text: string, utt: number, at: number) {
    const u = this.metricsFor(utt, at);
    this.lastPartialAt = at;
    this.lastPartialText = text;
    this.ctx.robot.setState('listening');
    const backchannel = BACKCHANNEL.test(norm(text));
    if (backchannel && this.ctx.speaker.paused) {
      // "uh-huh", "yeah": the listener is engaged, not taking the turn
      return;
    }
    if (this.nameOnly) {
      if (this.ctx.speaker.speaking && this.claims(text)) { this.interrupt('user said her name'); u.metrics.interrupted = true; }
    } else if (this.bargePending || (this.ctx.speaker.speaking && this.ctx.speaker.paused)) {
      // real words while GINNY was talking: the user is interrupting
      this.bargePending = false;
      clearTimeout(this.bargeTimer);
      // Clearly for her: stop. Otherwise stay paused until we know (see onFinal), so that
      // a television or someone else's conversation does not cut her off for good.
      if (this.claims(text)) {
        this.interrupt('user started speaking');
        u.metrics.interrupted = true;
      }
    } else if (this.ctx.speaker.speaking && this.ctx.echo.disabled) {
      if (this.claims(text)) this.interrupt('user started speaking');
      else this.ctx.speaker.pause();
    }
    const events = u.tracker.update(text, at);
    this.applyIntents(utt, u, events, text, at);

    // a speculative response for an earlier hypothesis is now stale
    if (this.speculative && norm(this.speculative.text) !== norm(text)) this.dropSpeculative('user kept talking');

    // memory prefetch while the user is still speaking
    if (this.ctx.settings.memoryPrefetch) {
      const cw = contentWords(text);
      const prevCw = this.prefetch ? contentWords(this.prefetch.query) : [];
      const fresh = cw.filter((w) => !prevCw.includes(w)).length;
      if (cw.length >= 2 && (fresh >= 2 || !this.prefetch) && (!this.prefetch || at - this.prefetch.at > 500)) this.startPrefetch(text, true);
    }
  }

  private async onFinal(text: string, utt: number, at: number) {
    const u = this.metricsFor(utt, at);
    const m = u.metrics;
    m.text = text;
    m.finalTranscript = at;
    m.speechEnd ??= this.lastVoiceEnd > (m.speechStart ?? 0) ? this.lastVoiceEnd : at;
    this.endpointPendingSince = null;
    const events = u.tracker.finalize(text, at);
    this.applyIntents(utt, u, events, text, at);
    this.bargePending = false;

    const parsed = parseUtterance(text);
    const onlyControl = parsed.items.length > 0 && parsed.items.every((i) => i.kind === 'stop' || i.kind === 'correction') && contentWords(text.replace(/\b(ginny|jenny|genie|stop|wait|please|enough|actually|sorry|never|mind|cancel|that)\b/gi, '')).length === 0;
    const addressed = parsed.addressed || this.engaged();
    const identity = addressed ? this.settleIdentity(text) : null;
    if (onlyControl && !identity) {
      this.ctx.robot.flashExpression('neutral', 1);
      this.publish(m);
      return;
    }
    if (!addressed) {
      bus.emit('log', { level: 'info', msg: `not addressed to GINNY, ignoring: "${text}"` });
      this.dropSpeculative('not addressed');
      this.ctx.speaker.resume();
      this.publish(m);
      return;
    }
    const clearlyForHer = this.forHer || parsed.addressed || !!identity;
    if (clearlyForHer) this.ctx.lastInteraction = performance.now();
    if (!this.ctx.llmAvailable) {
      this.offlineReply(text, u);
      this.publish(m);
      return;
    }

    // stop whatever we were saying for an older turn
    // (or keep it on hold when the new words may not have been meant for her)
    let held: { run: LlmRun | null } | null = null;
    if (this.ctx.speaker.speaking && !clearlyForHer && !this.claims(text)) {
      this.ctx.speaker.pause();
      held = { run: this.responding };
    } else if (this.responding || this.ctx.speaker.speaking) this.interrupt('new user turn');

    // memory: use the prefetched result when it was for (almost) this text
    const memory = await this.memoryFor(text, m);

    // adopt the speculative run if it was started on the same words
    let run: LlmRun;
    const spec = this.speculative;
    this.speculative = null;
    if (spec && norm(spec.text) === norm(text) && !spec.error) {
      run = spec;
      m.speculativeHit = true;
    } else {
      if (spec) { spec.controller.abort(); this.ctx.speaker.dropPreload(); bus.emit('llm.aborted', { turnId: spec.turnId, reason: 'speculation mismatch' }); }
      m.speculativeHit = false;
      run = this.startLlm(text, memory, false, u.startedActions);
    }
    m.llmRequest = run.requestAt;
    this.ctx.robot.setState('thinking');
    this.responding = run;
    this.lastRespondedMetrics = m;
    this.ctx.typed = false;
    await this.consume(run, m, text, held);
  }

  /** Did they just answer "is that you, Lin?"? Only a yes opens Lin's memories. */
  private settleIdentity(text: string): 'yes' | 'no' | null {
    const ctx = this.ctx, c = ctx.candidate;
    if (!c) return null;
    const named = /\b(i'm|i am|name)\b/i.test(text);
    const answer = c.asked || named ? identityAnswer(text, c.name) : null;
    if (!answer) { c.asked = true; return null; } // she asks in her reply to this
    ctx.candidate = null;
    this.dropSpeculative('now knows who is speaking');
    this.prefetch = null;
    if (answer === 'no') { bus.emit('identity.rejected', { personId: c.personId }); return answer; }
    const guest = ctx.personId;
    ctx.personId = c.personId;
    ctx.personName = c.name;
    ctx.identityVia = 'face recognition';
    bus.emit('speaker.changed', { personId: c.personId, name: c.name, via: 'face, confirmed by them' });
    // keep what they said before confirming (after pending writes have landed)
    setTimeout(() => void api.merge(guest, c.personId).catch(() => undefined), 6000);
    return answer;
  }

  private applyIntents(utt: number, u: UtteranceState, events: IntentEvent[], partial: string, at: number) {
    for (const ev of events) {
      bus.emit('intent.event', { utteranceId: utt, event: ev, partial });
      this.ctx.scheduler.handleIntent(utt, ev);
      if (ev.type === 'start') {
        u.startedActions.push(ev.action);
        u.metrics.commandDetected ??= at;
        u.metrics.actionStart ??= performance.now();
        u.metrics.actionName ??= ev.action;
        this.ctx.lastInteraction = performance.now();
      }
      if (ev.type === 'stop' && (ev.target === 'all' || ev.target === 'speech')) this.interrupt('user said stop');
    }
  }

  // ------------------------------------------------------------------ speculation & memory

  private tick() {
    if (!this.enabled) return;
    const now = performance.now();
    // early endpoint: VAD says the user stopped and no new words for 150 ms (or 600 ms at most)
    if (this.endpointPendingSince !== null) {
      if (this.speechActive) this.endpointPendingSince = null;
      // mid-thought ("I went to the..."): give the person time to continue
      else if (now - this.endpointPendingSince < 1100 && looksUnfinished(this.ctx.asr.currentText())) { /* keep waiting */ }
      else if (now - this.lastPartialAt >= 150 || now - this.endpointPendingSince > 600) {
        this.endpointPendingSince = null;
        if (this.ctx.asr.currentText()) this.ctx.asr.forceEndpoint();
      }
    }
    if (this.speechActive && this.ctx.llmAvailable && now - this.lastWarm > 3500) { this.lastWarm = now; api.warm(); }
    // nod now and then at natural pauses while someone tells a longer story
    if (this.speechActive && !this.ctx.speaker.speaking && now - this.lastPartialAt > 220 && now - this.lastPartialAt < 400) {
      const words = this.ctx.asr.currentText().split(' ').length;
      if (words >= 12 && now - this.lastNod > 4500) { this.lastNod = now; this.ctx.robot.listeningNod(); }
    }
    if (this.ctx.speaker.paused && !this.bargePending && !this.speechActive && !this.ctx.asr.currentText() && now - this.lastPartialAt > 4000 && (!this.responding || this.responding.done)) this.ctx.speaker.resume();
    if (!this.ctx.settings.speculative || !this.ctx.llmAvailable) return;
    const text = this.ctx.asr.currentText();
    if (!text || text.split(' ').length < 3) return;
    // speculate only in a pause: the microphone has been quiet for a moment
    const sinceVoice = this.ctx.mic ? now - this.ctx.mic.lastVoiceAt : now - (this.ctx.asr.voiceEndsAt ?? this.lastPartialAt);
    if (now - this.lastPartialAt < 160 || sinceVoice < 160 || looksUnfinished(text)) return;
    if (this.speculative && norm(this.speculative.text) === norm(text)) return;
    const parsed = parseUtterance(text);
    if (!parsed.addressed && !this.engaged()) return;
    if (this.speculative) this.dropSpeculative('hypothesis changed');
    const mem = this.prefetch?.result ?? null;
    this.speculative = this.startLlm(text, mem, true, []);
  }

  private dropSpeculative(reason: string) {
    if (!this.speculative) return;
    this.speculative.controller.abort();
    bus.emit('llm.aborted', { turnId: this.speculative.turnId, reason });
    this.speculative = null;
    this.ctx.speaker.dropPreload();
  }

  private startPrefetch(query: string, partial: boolean) {
    const at = performance.now();
    const p = { query, at, result: null as Retrieval | null, promise: null as unknown as Promise<Retrieval | null> };
    p.promise = api.retrieve(this.ctx.personId, query).then((r) => {
      p.result = r;
      bus.emit('memory.retrieved', { query, result: r, ms: performance.now() - at, partial });
      return r;
    }).catch(() => null);
    this.prefetch = p;
  }

  private async memoryFor(text: string, m: TurnMetrics): Promise<Retrieval | null> {
    const t0 = performance.now();
    let pf = this.prefetch;
    // a completed retrieval for an earlier partial is a good fallback if the final one is slow
    const earlier = pf?.result ?? null;
    const covers = pf && contentWords(text).filter((w) => !contentWords(pf!.query).includes(w)).length <= 1;
    if (!pf || !covers) { this.startPrefetch(text, false); pf = this.prefetch; }
    // never block the reply on memory for long
    const raced = await Promise.race([pf!.promise, new Promise<null>((res) => setTimeout(() => res(null), 700))]);
    const r = raced ?? pf!.result ?? earlier;
    m.memoryReady = performance.now();
    m.memoryMs = Math.round(m.memoryReady - t0);
    m.memoryItems = r ? r.facts.length + r.episodes.length + r.relationships.length : 0;
    return r;
  }

  // ------------------------------------------------------------------ LLM

  private startLlm(text: string, memory: Retrieval | null, speculative: boolean, startedNow: string[], tools: true | 'none' = true): LlmRun {
    const run: LlmRun = { turnId: ++turnSeq, text, controller: new AbortController(), deltas: [], tools: [], onTool: null, done: false, error: null, requestAt: performance.now(), firstTokenAt: null, serverTtftMs: null, sink: null, onDone: null, memory };
    const notes: string[] = [];
    if (startedNow.length) notes.push(`While the person was still speaking you already started: ${startedNow.join(', ')}.`);
    const unsupported = this.ctx.scheduler.pendingConditionals.filter((c) => c.condition.type === 'unsupported');
    if (unsupported.length) notes.push(`The person asked you to ${unsupported.map((c) => `${c.action} ${describeCondition(c.condition)}`).join('; ')}. Tell them briefly you cannot sense that.`);
    const mid = this.ctx.speaker.speaking ? this.ctx.speaker.heard : '';
    if (mid) notes.push(`You were in the middle of talking and have only said: "${mid.slice(-300)}". New words arriving now are often a television or someone else's conversation. Answer only if they are plainly a reaction to what you were saying, a question to you or a request. A statement that merely could be made to fit your topic (same pronoun, similar word) but sounds like it belongs somewhere else is not for you: reply with exactly [[silent]], and you will carry on where you were.`);
    if (this.nameOnly && !this.ctx.typed) notes.push('A television or other people may be audible. Words before your name are probably not for you: respond only to what is said to you.');
    if (!this.forHer && tools !== 'none' && !parseUtterance(text).addressed) notes.push('The latest words did not include your name. They may be for someone else, or come from a call or a television. Answer only if they clearly continue your conversation or are obviously directed at you; otherwise, or if they are a garbled fragment, reply with exactly [[silent]].');
    const messages = buildMessages({ userText: text, memory, ctx: this.ctx, startedNow, notes });
    bus.emit('llm.request', { turnId: run.turnId, speculative, text });
    (async () => {
      let warm = !speculative; // prepare the voice for the opening words of a speculative reply
      try {
        for await (const ev of api.chatStream(messages, { model: this.ctx.settings.model, maxTokens: this.ctx.settings.maxTokens, signal: run.controller.signal, tools, personId: this.ctx.personId })) {
          if (ev.error) throw new Error(ev.error);
          if (ev.ttft !== undefined) run.serverTtftMs = Math.round(ev.ttft);
          if (ev.d) {
            if (run.firstTokenAt === null) { run.firstTokenAt = performance.now(); bus.emit('llm.first_token', { turnId: run.turnId, ms: run.firstTokenAt - run.requestAt }); }
            run.deltas.push(ev.d);
            run.sink?.(ev.d);
            if (!warm && !run.sink) {
              const o = replyOpening(run.deltas.join(''));
              if (o) { warm = true; this.ctx.speaker.preload(o.text, o.emotion); }
            }
          }
          if (ev.tool) { run.tools.push(ev.tool); run.onTool?.(ev.tool); }
        }
      } catch (e) {
        if (!run.controller.signal.aborted) { run.error = (e as Error).message; bus.emit('log', { level: 'error', msg: `LLM: ${run.error}` }); bus.emit('llm.failed', { message: run.error }); }
      } finally {
        run.done = true;
        run.onDone?.();
      }
    })();
    return run;
  }

  private consume(run: LlmRun, m: TurnMetrics, userText: string | null, held: { run: LlmRun | null } | null = null): Promise<void> {
    return new Promise((resolve) => {
      let engaged = false;
      /** She decided to answer: give up whatever she was saying before. */
      const takeFloor = () => {
        if (engaged) return;
        engaged = true;
        this.ctx.lastInteraction = performance.now();
        if (!held) return;
        if (held.run && !held.run.done) {
          held.run.controller.abort();
          bus.emit('llm.aborted', { turnId: held.run.turnId, reason: 'user took the turn' });
          held.run.onDone?.();
        } else this.noteInterrupted();
        this.ctx.speaker.cancel();
      };
      let full = '';
      let spoken = '';
      let silent = false;
      const tags = new TagParser(
        (tag) => {
          if (tag === 'silent' || tag === 'stop') { this.onTag(tag, () => { silent = true; }); return; }
          if (silent) return;
          takeFloor();
          if ((EXPRESSIONS as readonly string[]).includes(tag)) this.ctx.speaker.setEmotion(tag);
          // move and emote in time with the words, not when the model wrote them
          this.ctx.speaker.mark(() => this.onTag(tag, () => undefined));
        },
        (t) => {
          spoken += t;
          if (silent) return;
          if (t.trim()) takeFloor();
          if (m.ttsRequest === undefined && t.trim()) { m.ttsRequest = performance.now(); this.ctx.robot.setState('speaking'); }
          this.ctx.speaker.push(t);
        },
      );
      const sink = (d: string) => {
        if (run.controller.signal.aborted) return;
        if (m.llmFirstToken === undefined) { m.llmFirstToken = run.firstTokenAt ?? performance.now(); m.llmServerTtftMs = run.serverTtftMs ?? undefined; }
        full += d;
        bus.emit('llm.delta', { turnId: run.turnId, delta: d });
        tags.push(d);
      };
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (this.responding === run) this.responding = null;
        tags.end();
        if (held && !engaged && !run.controller.signal.aborted) {
          // not meant for her (or no answer): carry on with what she was saying
          if (held.run && !held.run.done) this.responding = held.run;
          this.ctx.speaker.resume();
        }
        if (!silent && !run.controller.signal.aborted) this.ctx.speaker.flush();
        m.llmDone = performance.now();
        bus.emit('llm.done', { turnId: run.turnId, text: full, ms: m.llmDone - run.requestAt });
        if (!this.ctx.speaker.speaking) this.ctx.robot.setState('idle');
        if (run.controller.signal.aborted) {
          // keep what was said so the conversation still makes sense after an interruption
          const heard = this.ctx.speaker.speaking ? this.ctx.speaker.heard : '';
          this.remember(userText, heard ? `${heard} ... (interrupted)` : '', silent);
        } else if (!run.error) this.remember(userText, spoken.trim(), silent);
        else if (!spoken.trim() && !held && userText !== null) this.ctx.speaker.say(/usage limit/.test(run.error) ? 'I have reached the limit of your ChatGPT plan for now. You can check it in ChatGPT settings.' : 'Sorry, I lost my train of thought for a second. Could you say that again?');
        this.publish(m);
        resolve();
      };
      // replay what the speculative run already produced
      for (const d of run.deltas) sink(d);
      run.onTool = (t) => this.applyTool(t);
      for (const t of run.tools) this.applyTool(t);
      if (run.done) { finish(); return; }
      run.sink = sink;
      run.onDone = finish;
    });
  }

  /** Side effects requested by the model; only called for replies that are actually used. */
  private applyTool(t: ToolEvent) {
    bus.emit('tool.used', { name: t.name, args: t.args });
    const text = String(t.args.text ?? '');
    if (t.name === 'set_reminder') this.ctx.reminders?.add(Number(t.args.seconds), text, this.ctx.personId);
    if (t.name === 'invent_movement') {
      const keyframes = cleanKeyframes(t.args.keyframes);
      const loop = keyframes.length ? keyframes[keyframes.length - 1].t : 0;
      if (loop > 0) {
        const repeat = Math.max(1, Math.min(8, Math.round(Number(t.args.repeat) || 1)));
        this.ctx.scheduler.start('custom', { name: String(t.args.name ?? 'custom'), keyframes, duration: Math.min(20, loop * repeat) }, 'llm');
      }
    }
    if (t.name === 'think_deeper') void this.thinkDeeper(String(t.args.task ?? ''));
    if (t.name === 'remember') {
      void api.addFact(this.ctx.personId, text).then(() => bus.emit('memory.updated', { summary: `asked to remember: ${text}` }))
        .catch((e) => bus.emit('log', { level: 'error', msg: `could not save "${text}": ${(e as Error).message}` }));
    }
  }

  /**
   * Slow thinking on its own path: a stronger model works while the conversation
   * carries on, and GINNY brings up the answer at the next gap.
   */
  private async thinkDeeper(task: string) {
    if (!task || this.ctx.background.has(task) || this.ctx.background.size >= 3) return;
    const { background, history, personId } = this.ctx;
    background.add(task);
    const context = history.slice(-12).map((h) => `${h.role === 'user' ? 'Person' : 'GINNY'}: ${typeof h.content === 'string' ? h.content : ''}`).join('\n');
    let result: string;
    try {
      const r = await api.think(task, context, personId);
      result = r.text;
      bus.emit('log', { level: 'info', msg: `background thinking finished in ${Math.round(r.ms / 100) / 10} s: ${task}` });
    } catch (e) {
      bus.emit('log', { level: 'error', msg: `background thinking failed: ${(e as Error).message}` });
      result = '';
    }
    background.delete(task);
    if (this.ctx.personId !== personId) return; // someone else is here now: keep it private
    await this.initiate(result
      ? `Your deeper thinking on "${task}" is done. Findings:\n${result}\nTell them the key points naturally; up to five sentences is fine here, and offer more detail.`
      : `Your deeper thinking on "${task}" failed. Say so honestly and offer to try again.`, result ? null : 'Sorry, I could not work that one out.', 180000);
  }

  /**
   * GINNY speaks first (greeting, reminder). Waits for a gap in the conversation.
   * Returns false if she could not say it before `patienceMs` ran out.
   */
  async initiate(instruction: string, fallback: string | null, patienceMs = 20000): Promise<boolean> {
    const deadline = performance.now() + patienceMs;
    const busy = () => this.speechActive || !!this.responding || this.ctx.speaker.speaking || !!this.ctx.asr.currentText();
    while (busy()) {
      if (performance.now() > deadline) return false;
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!this.enabled || !this.ctx.llmAvailable) {
      if (fallback) this.ctx.speaker.say(fallback);
      return !!fallback;
    }
    const memory = await api.retrieve(this.ctx.personId, instruction).catch(() => null);
    if (busy()) return this.initiate(instruction, fallback, deadline - performance.now());
    this.ctx.lastInteraction = performance.now();
    const run = this.startLlm(`(Nobody has spoken. ${instruction} Speak first${instruction.includes('Findings:') ? '' : ', in one or two short sentences'}.)`, memory, false, [], 'none');
    const m: TurnMetrics = { turnId: run.turnId, mode: 'realtime', text: '(GINNY spoke first)', scenario: 'proactive' };
    this.responding = run;
    this.lastRespondedMetrics = m;
    await this.consume(run, m, null);
    // an error or [[silent]] must not swallow a reminder: the caller then says it plainly
    return !!run.deltas.join('').replace(/\[\[[^\]]*\]\]/g, '').trim();
  }

  private onTag(tag: string, silence: () => void) {
    if (tag === 'silent') { silence(); return; }
    if (tag === 'stop') { this.ctx.scheduler.stopAll('GINNY decided to stop'); return; }
    const action = tag.replace(/[\s-]+/g, '_') as ActionName;
    if ((ACTIONS as string[]).includes(action)) { this.ctx.scheduler.start(action, {}, 'llm'); return; }
    if ((EXPRESSIONS as readonly string[]).includes(tag)) { this.ctx.robot.flashExpression(tag as Expression, 3); bus.emit('robot.expression', { expression: tag }); }
  }

  /** Persist the exchange and update the Social World Model in the background. */
  private remember(userText: string | null, reply: string, silent: boolean) {
    // overheard, not addressed to GINNY: none of her business, so nothing is kept
    if (silent) return;
    const ctx = this.ctx;
    const last = [...ctx.history].reverse().find((h) => h.role === 'assistant')?.content;
    const previous = typeof last === 'string' ? last : undefined;
    // a chat must start with a user turn, so note why GINNY spoke first
    ctx.history.push({ role: 'user', content: userText ?? '(You spoke first.)' });
    if (!silent && reply) ctx.history.push({ role: 'assistant', content: reply });
    if (ctx.history.length > 60) ctx.history.splice(0, ctx.history.length - 60);
    const pid = ctx.personId;
    void (async () => {
      try {
        if (userText) await api.addMessage(pid, ctx.sessionId, 'user', userText);
        if (!silent && reply) await api.addMessage(pid, ctx.sessionId, 'assistant', reply);
        if (!userText) return;
        const ex = await api.extract(pid, userText, previous);
        if (ex.personId !== ctx.personId && pid === ctx.personId) {
          ctx.personId = ex.personId;
          ctx.personName = ex.renamed ?? ctx.personName;
          ctx.identityVia = 'name they told you';
          ctx.candidate = null;
          bus.emit('speaker.changed', { personId: ex.personId, name: ctx.personName, via: 'voice (said their name)' });
        } else if (ex.renamed && pid === ctx.personId) {
          ctx.personName = ex.renamed;
          ctx.identityVia = ctx.identityVia === 'face recognition' ? 'face recognition' : 'name they told you';
          bus.emit('speaker.changed', { personId: ex.personId, name: ex.renamed, via: 'voice (said their name)' });
        }
        const parts = [ex.renamed && `name: ${ex.renamed}`, ...ex.relationships, ...ex.facts].filter(Boolean);
        bus.emit('memory.updated', { summary: parts.length ? `${parts.join('; ')} (${ex.source}, ${Math.round(ex.ms)} ms)` : `nothing new (${Math.round(ex.ms)} ms)` });
      } catch (e) {
        bus.emit('log', { level: 'warn', msg: `memory write failed: ${(e as Error).message}` });
      }
    })();
  }

  /** No API key: still acknowledge actions so the embodiment demo works offline. */
  private offlineReply(text: string, u: UtteranceState) {
    const acts = u.startedActions;
    const reply = acts.length ? `Okay, ${acts.map((a) => a.replace(/_/g, ' ')).join(' and ')}!` : 'I heard you, but my language model is offline. Connect ChatGPT in Settings to chat with me.';
    u.metrics.ttsRequest = performance.now();
    this.lastRespondedMetrics = u.metrics;
    this.ctx.robot.setState('speaking');
    this.ctx.speaker.say(reply);
    void text;
  }

  // ------------------------------------------------------------------ interruption

  /** The reply was complete but not fully spoken: remember only what was heard. */
  private noteInterrupted() {
    const last = this.ctx.history[this.ctx.history.length - 1];
    if (last?.role === 'assistant') last.content = `${this.ctx.speaker.heard} ... (interrupted)`;
  }

  interrupt(reason: string) {
    if (!this.responding && this.ctx.speaker.speaking) {
      this.noteInterrupted();
    }
    if (this.responding) {
      this.responding.controller.abort();
      bus.emit('llm.aborted', { turnId: this.responding.turnId, reason });
      this.responding.onDone?.();
      this.responding = null;
    }
    if (this.ctx.speaker.speaking) this.ctx.speaker.cancel();
    this.ctx.robot.setState('listening');
  }

  abortAll(reason: string) {
    this.dropSpeculative(reason);
    this.interrupt(reason);
  }

  private publish(m: TurnMetrics) {
    bus.emit('turn.metrics', derive({ ...m }));
  }
}
