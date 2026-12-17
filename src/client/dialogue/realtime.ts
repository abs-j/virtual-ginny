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
import { api, type Retrieval } from '../api';
import { IncrementalIntentTracker, parseUtterance, ACTIONS, type ActionName, type IntentEvent } from '../../shared/intent';
import { derive, type TurnMetrics } from '../metrics';
import { buildMessages, describeCondition, EXPRESSIONS, TagParser, type Ctx } from './context';
import type { Expression } from '../robot/robot';

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();
const BACKCHANNEL = /^(yeah|yes|yep|uh huh|uh-huh|mhm|mm|hmm|okay|ok|right|sure|wow|haha|ha|cool|nice|oh|ah|i see|totally|exactly)( (yeah|yes|okay|ok|right|wow|nice))*$/;
const contentWords = (s: string) => norm(s).split(' ').filter((w) => w.length > 3);

interface LlmRun {
  turnId: number;
  text: string;
  controller: AbortController;
  deltas: string[];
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

  private engaged = () => performance.now() - this.ctx.lastInteraction < 45000 || this.ctx.faces.some((f) => f.speaking) || !this.ctx.settings.requireAddress;

  private metricsFor(utt: number, at: number): UtteranceState {
    let u = this.utterances.get(utt);
    if (!u) {
      const m = this.openMetrics ?? { turnId: ++turnSeq, mode: 'realtime' as const, text: '', scenario: this.ctx.settings.scenario };
      this.openMetrics = null;
      m.firstPartial ??= at;
      if (m.speechStart === undefined) m.speechStart = at - 300;
      u = { tracker: new IncrementalIntentTracker({ commitHoldMs: this.ctx.settings.commitHoldMs, requireAddress: this.ctx.settings.requireAddress }, this.engaged), metrics: m, startedActions: [] };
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
    if (this.ctx.speaker.speaking && !this.ctx.speaker.paused) {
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
    if (this.ctx.settings.earlyEndpoint) this.endpointPendingSince = at;
  }

  private lastVoiceEnd = 0;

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
    if (this.bargePending || (this.ctx.speaker.speaking && this.ctx.speaker.paused)) {
      // real words while GINNY was talking: the user is interrupting
      this.bargePending = false;
      clearTimeout(this.bargeTimer);
      this.interrupt('user started speaking');
      u.metrics.interrupted = true;
    } else if (this.ctx.speaker.speaking && this.ctx.echo.disabled) {
      this.interrupt('user started speaking');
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
    if (onlyControl) {
      this.ctx.robot.flashExpression('neutral', 1);
      this.publish(m);
      return;
    }
    if (!addressed) {
      bus.emit('log', { level: 'info', msg: `not addressed to GINNY, ignoring: "${text}"` });
      this.dropSpeculative('not addressed');
      this.publish(m);
      return;
    }
    this.ctx.lastInteraction = performance.now();
    if (!this.ctx.llmAvailable) {
      this.offlineReply(text, u);
      this.publish(m);
      return;
    }

    // stop whatever we were saying for an older turn
    if (this.responding) this.interrupt('new user turn');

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
      if (spec) { spec.controller.abort(); bus.emit('llm.aborted', { turnId: spec.turnId, reason: 'speculation mismatch' }); }
      m.speculativeHit = false;
      run = this.startLlm(text, memory, false, u.startedActions);
    }
    m.llmRequest = run.requestAt;
    this.ctx.robot.setState('thinking');
    this.responding = run;
    this.lastRespondedMetrics = m;
    await this.consume(run, m, text);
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
      else if (now - this.lastPartialAt >= 150 || now - this.endpointPendingSince > 600) {
        this.endpointPendingSince = null;
        if (this.ctx.asr.currentText()) this.ctx.asr.forceEndpoint();
      }
    }
    if (!this.ctx.settings.speculative || !this.ctx.llmAvailable) return;
    const text = this.ctx.asr.currentText();
    if (!text || text.split(' ').length < 3) return;
    // speculate only in a pause: the microphone has been quiet for a moment
    const sinceVoice = this.ctx.mic ? now - this.ctx.mic.lastVoiceAt : this.speechActive ? 0 : now - this.lastPartialAt;
    if (now - this.lastPartialAt < 220 || sinceVoice < 220) return;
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

  private startLlm(text: string, memory: Retrieval | null, speculative: boolean, startedNow: string[]): LlmRun {
    const run: LlmRun = { turnId: ++turnSeq, text, controller: new AbortController(), deltas: [], done: false, error: null, requestAt: performance.now(), firstTokenAt: null, serverTtftMs: null, sink: null, onDone: null, memory };
    const notes: string[] = [];
    if (startedNow.length) notes.push(`While the person was still speaking you already started: ${startedNow.join(', ')}.`);
    const unsupported = this.ctx.scheduler.pendingConditionals.filter((c) => c.condition.type === 'unsupported');
    if (unsupported.length) notes.push(`The person asked you to ${unsupported.map((c) => `${c.action} ${describeCondition(c.condition)}`).join('; ')}. Tell them briefly you cannot sense that.`);
    const messages = buildMessages({ userText: text, memory, ctx: this.ctx, startedNow, notes });
    bus.emit('llm.request', { turnId: run.turnId, speculative, text });
    (async () => {
      try {
        for await (const ev of api.chatStream(messages, { model: this.ctx.settings.model, maxTokens: this.ctx.settings.maxTokens, signal: run.controller.signal })) {
          if (ev.error) throw new Error(ev.error);
          if (ev.ttft !== undefined) run.serverTtftMs = Math.round(ev.ttft);
          if (ev.d) {
            if (run.firstTokenAt === null) { run.firstTokenAt = performance.now(); bus.emit('llm.first_token', { turnId: run.turnId, ms: run.firstTokenAt - run.requestAt }); }
            run.deltas.push(ev.d);
            run.sink?.(ev.d);
          }
        }
      } catch (e) {
        if (!run.controller.signal.aborted) { run.error = (e as Error).message; bus.emit('log', { level: 'error', msg: `LLM: ${run.error}` }); }
      } finally {
        run.done = true;
        run.onDone?.();
      }
    })();
    return run;
  }

  private consume(run: LlmRun, m: TurnMetrics, userText: string): Promise<void> {
    return new Promise((resolve) => {
      let full = '';
      let spoken = '';
      let silent = false;
      const tags = new TagParser(
        (tag) => this.onTag(tag, () => { silent = true; }),
        (t) => {
          spoken += t;
          if (silent) return;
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
        if (!silent) this.ctx.speaker.flush();
        m.llmDone = performance.now();
        bus.emit('llm.done', { turnId: run.turnId, text: full, ms: m.llmDone - run.requestAt });
        if (!this.ctx.speaker.speaking) this.ctx.robot.setState('idle');
        if (!run.controller.signal.aborted && !run.error) this.remember(userText, spoken.trim(), silent);
        this.publish(m);
        resolve();
      };
      // replay what the speculative run already produced
      for (const d of run.deltas) sink(d);
      if (run.done) { finish(); return; }
      run.sink = sink;
      run.onDone = finish;
    });
  }

  private onTag(tag: string, silence: () => void) {
    if (tag === 'silent') { silence(); return; }
    if (tag === 'stop') { this.ctx.scheduler.stopAll('GINNY decided to stop'); return; }
    const action = tag.replace(/[\s-]+/g, '_') as ActionName;
    if ((ACTIONS as string[]).includes(action)) { this.ctx.scheduler.start(action, {}, 'llm'); return; }
    if ((EXPRESSIONS as readonly string[]).includes(tag)) { this.ctx.robot.flashExpression(tag as Expression, 3); bus.emit('robot.expression', { expression: tag }); }
  }

  /** Persist the exchange and update the Social World Model in the background. */
  private remember(userText: string, reply: string, silent: boolean) {
    const ctx = this.ctx;
    ctx.history.push({ role: 'user', content: userText });
    if (!silent && reply) ctx.history.push({ role: 'assistant', content: reply });
    if (ctx.history.length > 40) ctx.history.splice(0, ctx.history.length - 40);
    const pid = ctx.personId;
    void (async () => {
      try {
        await api.addMessage(pid, ctx.sessionId, 'user', userText);
        if (!silent && reply) await api.addMessage(pid, ctx.sessionId, 'assistant', reply);
        const ex = await api.extract(pid, userText);
        if (ex.personId !== ctx.personId && pid === ctx.personId) {
          ctx.personId = ex.personId;
          ctx.personName = ex.renamed ?? ctx.personName;
          ctx.identityVia = 'name they told you';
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
    const reply = acts.length ? `Okay, ${acts.map((a) => a.replace(/_/g, ' ')).join(' and ')}!` : 'I heard you, but my language model is offline. Add an OpenRouter key to chat with me.';
    u.metrics.ttsRequest = performance.now();
    this.lastRespondedMetrics = u.metrics;
    this.ctx.robot.setState('speaking');
    this.ctx.speaker.say(reply);
    void text;
  }

  // ------------------------------------------------------------------ interruption

  interrupt(reason: string) {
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
