/**
 * Streaming ASR sources. Both emit `asr.partial` (growing hypothesis of the
 * current utterance) and `asr.final` on the bus.
 *
 *  - WebSpeechASR: the browser's continuous recognizer with interim results
 *    (free, ~100-300 ms partial latency in Chrome/Edge; audio is processed by
 *    the browser vendor's cloud service).
 *  - SimulatedASR: replays text as word-by-word partials with configurable
 *    timing. Used by the dashboard's "type to speak" box, tests and benchmarks.
 *
 * An echo filter drops hypotheses that are just GINNY's own voice picked up
 * by the microphone.
 */
import { fixName } from '../../shared/turn';
import { bus } from '../bus';

export interface AsrSource {
  readonly name: string;
  start(): void;
  stop(): void;
  /** End the current utterance now (VAD says the user stopped) */
  forceEndpoint(): void;
  currentText(): string;
  /** simulated speech only: when the voice stops (what the microphone would report) */
  voiceEndsAt?: number;
}

type EchoFilter = (text: string) => boolean;

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();

abstract class BaseAsr implements AsrSource {
  abstract readonly name: string;
  protected utteranceId = 1;
  protected interim = '';
  private earlyText: string | null = null;
  constructor(protected isEcho: EchoFilter = () => false) {}
  abstract start(): void;
  abstract stop(): void;
  currentText() { return this.interim; }

  protected partial(text: string) {
    const t = text.trim();
    if (!t || t === this.interim) return;
    const rest = this.afterEarly(t);
    if (rest === null) return;
    if (this.isEcho(rest)) { bus.emit('asr.echo', { text: rest }); return; }
    if (rest === this.interim) return;
    this.interim = rest;
    bus.emit('asr.partial', { text: rest, utteranceId: this.utteranceId, source: this.name });
  }

  /**
   * After an early endpoint the recognizer keeps the closed words in its
   * hypothesis. Return only the new words (or null if there are none).
   */
  private afterEarly(t: string): string | null {
    if (this.earlyText === null) return t;
    const early = norm(this.earlyText).split(' ');
    const words = t.trim().split(/\s+/);
    const nw = words.map((w) => norm(w));
    let i = 0;
    while (i < early.length && i < nw.length && (nw[i] === early[i] || nw[i] === '')) i++;
    if (i >= Math.min(early.length, nw.length) - 1 && nw.length <= early.length) return null; // revision of closed words
    if (i < early.length - 1) { this.earlyText = null; return t; } // unrelated: a new utterance
    return words.slice(early.length).join(' ') || null;
  }

  protected final(text: string) {
    let t = text.trim();
    if (this.earlyText !== null) {
      const rest = this.afterEarly(t);
      this.earlyText = null;
      // the late final adds nothing new (or a single trailing word): already handled
      if (rest === null || (rest !== t && rest.split(' ').length <= 1)) { this.interim = ''; return; }
      t = rest;
    }
    if (!t) { this.interim = ''; return; }
    if (this.isEcho(t)) { bus.emit('asr.echo', { text: t }); this.interim = ''; return; }
    bus.emit('asr.final', { text: t, utteranceId: this.utteranceId, source: this.name });
    this.utteranceId++;
    this.interim = '';
  }

  forceEndpoint() {
    if (!this.interim) return;
    const t = this.interim;
    this.earlyText = t;
    bus.emit('asr.final', { text: t, utteranceId: this.utteranceId, source: this.name, early: true });
    this.utteranceId++;
    this.interim = '';
  }
}

type SR = any;

export class WebSpeechASR extends BaseAsr {
  readonly name = 'webspeech';
  private rec: SR | null = null;
  private running = false;
  private finalizedUpTo = 0;
  /** hold to talk: null = not in use; results count only between press() and the end of release() */
  private hold: { open: boolean; done: string; interim: string; releasedAt: number; lastResultAt: number; timer: number } | null = null;

  static supported(): boolean {
    return typeof window !== 'undefined' && ('webkitSpeechRecognition' in window || 'SpeechRecognition' in window);
  }

  constructor(isEcho: EchoFilter, private lang = navigator.language || 'en-US', private track: () => MediaStreamTrack | null = () => null) { super(isEcho); }

  start() {
    if (this.running) return;
    this.running = true;
    const Ctor = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
    const rec: SR = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.lang = this.lang;
    this.finalizedUpTo = 0;
    rec.onresult = (e: any) => {
      let interim = '';
      if (this.hold) {
        const h = this.hold;
        if (!h.open) { this.finalizedUpTo = e.results.length; return; }
        for (let i = this.finalizedUpTo; i < e.results.length; i++) {
          if (e.results[i].isFinal) { h.done += ` ${e.results[i][0].transcript}`; this.finalizedUpTo = i + 1; } else interim += e.results[i][0].transcript;
        }
        h.interim = interim;
        h.lastResultAt = performance.now();
        this.partial(fixName(this.heldText(), false));
        return;
      }
      for (let i = this.finalizedUpTo; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) {
          if (interim) { this.partial(fixName(interim + ' ' + r[0].transcript, false)); interim = ''; }
          this.final(fixName(r[0].transcript as string, true));
          this.finalizedUpTo = i + 1;
        } else {
          interim += r[0].transcript;
        }
      }
      if (interim) this.partial(fixName(interim, false));
    };
    rec.onerror = (e: any) => {
      if (e.error !== 'no-speech' && e.error !== 'aborted') bus.emit('asr.error', { error: e.error });
    };
    rec.onend = () => {
      this.rec = null;
      if (this.running) setTimeout(() => { if (this.running) { this.running = false; this.start(); } }, 100);
    };
    // Recognise the same microphone the voice detector hears (echo cancelled), not the system default.
    // Browsers without support for this ignore the argument.
    const track = this.track();
    try { if (track?.readyState === 'live') rec.start(track); else rec.start(); } catch { rec.start(); }
    this.rec = rec;
  }

  private heldText() { return `${this.hold?.done ?? ''} ${this.hold?.interim ?? ''}`.replace(/\s+/g, ' ').trim(); }

  holdMode(on: boolean) {
    clearInterval(this.hold?.timer);
    this.hold = on ? { open: false, done: '', interim: '', releasedAt: 0, lastResultAt: 0, timer: 0 } : null;
  }

  press() {
    this.holdMode(true);
    this.hold!.open = true;
  }

  /** The button was let go: give the recogniser a moment to catch up, then close the turn. */
  release() {
    const h = this.hold;
    if (!h?.open || h.releasedAt) return;
    h.releasedAt = performance.now();
    h.timer = window.setInterval(() => {
      const now = performance.now();
      const text = this.heldText();
      const settled = !!text && now - h.releasedAt > 400 && now - h.lastResultAt > 350;
      if (!settled && now - h.releasedAt < 1300) return;
      clearInterval(h.timer);
      h.open = false;
      if (text) this.final(fixName(text, true));
      // start afresh, so that these words cannot appear in the next turn
      if (this.rec) { this.rec.onresult = null; this.rec.abort(); }
    }, 50);
  }

  stop() {
    this.running = false;
    clearInterval(this.hold?.timer);
    this.rec?.stop();
    this.rec = null;
  }
}

export interface SimOptions {
  /** words per minute (natural speech ~150-170) */
  wpm: number;
  /** delay from a word being spoken to its partial (Web Speech is ~100-300 ms) */
  lagMs: number;
  /** delay from end of speech to the recognizer's own final */
  finalDelayMs: number;
  /** also emit synthetic VAD events (when no microphone is driving VAD) */
  emitVad: boolean;
  /** synthetic VAD silence hangover, like the microphone's */
  hangoverMs: number;
}

export class SimulatedASR extends BaseAsr {
  readonly name = 'simulated';
  opts: SimOptions = { wpm: 160, lagMs: 250, finalDelayMs: 900, emitVad: true, hangoverMs: 550 };
  voiceEndsAt = 0;
  private timers: number[] = [];
  start() { /* nothing to start */ }
  stop() { this.cancel(); }

  cancel() { for (const t of this.timers) clearTimeout(t); this.timers = []; }

  /**
   * "Speak" text. Returns a promise resolving at the end of the simulated speech.
   * `spokenMs` overrides the total speaking duration (e.g. from a real audio file).
   */
  say(text: string, opts: Partial<SimOptions> & { spokenMs?: number } = {}): Promise<void> {
    this.cancel();
    const o = { ...this.opts, ...opts };
    const words = text.trim().split(/\s+/);
    const spoken = opts.spokenMs ?? (words.length / o.wpm) * 60000;
    const per = spoken / words.length;
    this.voiceEndsAt = performance.now() + spoken;
    if (o.emitVad) bus.emit('vad.start', { level: 0.2 });
    return new Promise((resolve) => {
      words.forEach((_, i) => {
        this.timers.push(window.setTimeout(() => this.partial(words.slice(0, i + 1).join(' ')), per * (i + 1) + o.lagMs));
      });
      this.timers.push(window.setTimeout(() => {
        if (o.emitVad) bus.emit('vad.end', { durationMs: spoken, silenceMs: o.hangoverMs });
      }, spoken + o.hangoverMs));
      this.timers.push(window.setTimeout(resolve, spoken + o.hangoverMs));
      this.timers.push(window.setTimeout(() => this.final(text), spoken + o.finalDelayMs));
    });
  }
}

/** Echo filter: is this hypothesis mostly words GINNY said in the last few seconds? */
export class EchoGuard {
  private recent: { words: Set<string>; until: number }[] = [];
  /** when wearing headphones there is no echo */
  disabled = false;
  noteSpoken(text: string, ms = 6000) {
    this.recent.push({ words: new Set(norm(text).split(' ').filter(Boolean)), until: performance.now() + ms });
  }
  extend(ms = 1500) { for (const r of this.recent) r.until = Math.max(r.until, performance.now() + ms); }
  isEcho = (text: string): boolean => {
    if (this.disabled) return false;
    const now = performance.now();
    this.recent = this.recent.filter((r) => r.until > now);
    if (!this.recent.length) return false;
    const words = norm(text).split(' ').filter((w) => w.length > 1);
    if (words.length < 2) return false;
    const pool = new Set<string>();
    for (const r of this.recent) for (const w of r.words) pool.add(w);
    const hit = words.filter((w) => pool.has(w)).length;
    return hit / words.length >= 0.7;
  };
}
