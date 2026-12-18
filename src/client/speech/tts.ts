/**
 * Streaming speech output. Text arrives as LLM deltas and is spoken in chunks,
 * so GINNY starts talking while the rest of the reply is still being written.
 *
 *  - neural: expressive voice streamed from the server as PCM and played with
 *    Web Audio. The next chunks are synthesised while the current one plays, so
 *    there are no gaps, and the mouth follows the real audio level.
 *  - browser: speechSynthesis. Free, used on request and as automatic fallback.
 *  - simulated: timing only (headless tests).
 *
 * `mark` schedules a callback (gesture, expression) for the moment the text
 * around it is spoken, rather than when the model wrote it.
 */
import { bus } from '../bus';
import { nextSpeechChunk } from '../../shared/turn';

const RATE = 24000;

interface Clip { key: string; chunks: Float32Array<ArrayBuffer>[]; done: boolean; failed: boolean; abort: AbortController; wake: () => void }
interface Segment { text: string; marks: (() => void)[]; clip: Clip | null }

export class Speaker {
  private queue: Segment[] = [];
  private buffer = '';
  private marks: (() => void)[] = [];
  private emotion: string | undefined;
  private opening = true;
  private idleTimer = 0;
  private generation = 0;
  private current: SpeechSynthesisUtterance | null = null;
  private browserVoice: SpeechSynthesisVoice | null = null;
  private audio: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private preloaded: Clip | null = null;
  private simTimer = 0;
  private failures = 0;
  private heardText: string[] = [];
  speaking = false;
  paused = false;
  rate = 1.05;
  pitch = 1.15;
  /** neural voice id, or 'browser' */
  voice = 'browser';
  /** the server has a key, so neural voices can work */
  neuralAvailable = false;
  /** called with each chunk as it starts (for echo filtering) */
  onSentence: (s: string) => void = () => undefined;
  /** measured loudness of the voice, every animation frame while speaking */
  onLevel: (level: number) => void = () => undefined;
  /** headless browsers may have no voices: simulate duration so the pipeline still runs */
  simulate = false;
  readonly available = typeof window !== 'undefined' && 'speechSynthesis' in window;

  constructor() {
    // browsers only allow sound after a user gesture
    const unlock = () => { if (this.neural && !this.paused) void this.context().resume(); };
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
    if (!this.available) return;
    const pick = () => {
      const voices = speechSynthesis.getVoices();
      if (!voices.length) return;
      const pref = ['Google UK English Female', 'Microsoft Sonia', 'Samantha', 'Karen', 'Google US English', 'Microsoft Aria'];
      this.browserVoice = pref.map((n) => voices.find((v) => v.name.includes(n))).find(Boolean) ?? voices.find((v) => v.lang.startsWith('en')) ?? voices[0];
    };
    pick();
    speechSynthesis.onvoiceschanged = pick;
  }

  get neural() { return !this.simulate && this.neuralAvailable && this.voice !== 'browser' && this.failures < 3; }
  get voiceName() {
    if (this.simulate) return 'simulated';
    return this.neural ? `${this.voice} (neural)` : this.browserVoice?.name ?? 'default';
  }
  /** What has actually been spoken (at least started) since the current reply began. */
  get heard() { return this.heardText.join(' '); }

  // ------------------------------------------------------------------ text in

  /** Append streamed text; complete chunks are queued for speech. */
  push(delta: string) {
    clearTimeout(this.idleTimer);
    this.buffer += delta;
    let next: ReturnType<typeof nextSpeechChunk>;
    while ((next = nextSpeechChunk(this.buffer, this.opening))) {
      this.buffer = next.rest;
      this.enqueue(next.chunk);
    }
    // a finished sentence with nothing following (e.g. "Let me look that up." before a web search)
    if (/[.!?…]["')]*$/.test(this.buffer)) this.idleTimer = window.setTimeout(() => { this.emitBuffer(); this.opening = true; }, 180);
  }

  /** Run `cb` when the text written next is spoken. */
  mark(cb: () => void) { this.marks.push(cb); }

  /** Tone of voice for the text that follows. */
  setEmotion(e: string | undefined) { this.emotion = e; }

  /** Flush any remaining text (end of the LLM stream). */
  flush() {
    clearTimeout(this.idleTimer);
    this.emitBuffer();
    if (this.marks.length) {
      // gestures after the last words
      const marks = this.marks.splice(0);
      if (this.speaking) this.queue.push({ text: '', marks, clip: null });
      else for (const m of marks) m();
    }
    this.opening = true;
    this.emotion = undefined;
  }

  say(text: string) { this.push(text); this.flush(); }

  private emitBuffer() {
    const t = this.buffer.trim();
    this.buffer = '';
    if (t) this.enqueue(t);
  }

  private clean(s: string) { return s.replace(/\[\[.*?\]\]/g, '').replace(/[*_#`]+/g, '').replace(/\s+/g, ' ').trim(); }

  private enqueue(s: string) {
    const text = this.clean(s);
    if (!/[\p{L}\p{N}]/u.test(text)) return;
    this.opening = false;
    if (!this.speaking) this.heardText = [];
    this.queue.push({ text, marks: this.marks.splice(0), clip: this.neural ? this.takeClip(text) : null });
    if (!this.speaking) this.next();
  }

  // ------------------------------------------------------------------ playback

  private next() {
    const seg = this.queue.shift();
    if (!seg) {
      if (this.speaking) { this.speaking = false; bus.emit('tts.end', { interrupted: false }); }
      return;
    }
    this.speaking = true;
    if (!seg.text) { this.begin(seg, false); this.next(); return; }
    if (this.simulate) {
      this.begin(seg);
      this.simTimer = window.setTimeout(() => this.next(), Math.max(400, seg.text.split(' ').length * 330));
    } else if (seg.clip) void this.playClip(seg, seg.clip);
    else this.playBrowser(seg);
  }

  private begin(seg: Segment, audible = true) {
    for (const m of seg.marks.splice(0)) m();
    if (!audible) return;
    this.onSentence(seg.text);
    this.heardText.push(seg.text);
    bus.emit('tts.start', { text: seg.text });
  }

  private playBrowser(seg: Segment) {
    if (!this.available) { this.begin(seg); this.next(); return; }
    const u = new SpeechSynthesisUtterance(seg.text);
    if (this.browserVoice) u.voice = this.browserVoice;
    u.rate = this.rate;
    u.pitch = this.pitch;
    u.onstart = () => { if (this.current === u) this.begin(seg); };
    u.onend = u.onerror = () => { if (this.current === u) { this.current = null; this.next(); } };
    this.current = u;
    speechSynthesis.speak(u);
  }

  private context(): AudioContext {
    if (!this.audio) {
      this.audio = new AudioContext({ latencyHint: 'interactive' });
      this.analyser = this.audio.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.connect(this.audio.destination);
      const buf = new Float32Array(this.analyser.fftSize);
      const follow = () => {
        requestAnimationFrame(follow);
        if (!this.speaking || this.paused || !this.sources.size) return;
        this.analyser!.getFloatTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += v * v;
        this.onLevel(Math.min(1, Math.sqrt(sum / buf.length) * 5));
      };
      follow();
    }
    return this.audio;
  }

  /** Play a clip while it is still downloading. */
  private async playClip(seg: Segment, clip: Clip) {
    const gen = this.generation;
    const ctx = this.context();
    if (ctx.state === 'suspended' && !this.paused) {
      // resolves only once the browser allows sound; do not wait forever
      await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 300))]);
      if (gen !== this.generation) return;
    }
    let i = 0, playhead = 0, started = false;
    while (true) {
      while (i >= clip.chunks.length && !clip.done) await new Promise<void>((r) => { clip.wake = r; });
      if (gen !== this.generation) return;
      if (i >= clip.chunks.length) break;
      const data = clip.chunks[i++];
      const b = ctx.createBuffer(1, data.length, RATE);
      b.copyToChannel(data, 0);
      const src = ctx.createBufferSource();
      src.buffer = b;
      src.connect(this.analyser!);
      if (!started) { started = true; this.begin(seg); }
      playhead = Math.max(playhead, ctx.currentTime + 0.02);
      src.start(playhead);
      playhead += b.duration;
      this.sources.add(src);
      src.onended = () => {
        this.sources.delete(src);
        src.disconnect();
        if (gen === this.generation && clip.done && i >= clip.chunks.length && !this.sources.size) this.next();
      };
    }
    if (!started) { this.playBrowser(seg); return; } // synthesis failed: use the built-in voice
    if (!this.sources.size) this.next(); // everything ended before the download was marked complete
  }

  // ------------------------------------------------------------------ synthesis

  private static key(voice: string, emotion: string | undefined, text: string) { return `${voice}|${emotion ?? ''}|${text}`; }

  private takeClip(text: string): Clip {
    const key = Speaker.key(this.voice, this.emotion, text);
    const p = this.preloaded;
    this.preloaded = null;
    if (p && p.key === key && !p.failed) return p;
    p?.abort.abort();
    return this.fetchClip(text, this.emotion);
  }

  /** Synthesise the opening of a speculative reply so it can start instantly if the reply is used. */
  preload(text: string, emotion: string | undefined) {
    if (!this.neural) return;
    const t = this.clean(text);
    if (!t || this.preloaded?.key === Speaker.key(this.voice, emotion, t)) return;
    this.dropPreload();
    this.preloaded = this.fetchClip(t, emotion);
  }

  dropPreload() { this.preloaded?.abort.abort(); this.preloaded = null; }

  private fetchClip(text: string, emotion: string | undefined): Clip {
    const clip: Clip = { key: Speaker.key(this.voice, emotion, text), chunks: [], done: false, failed: false, abort: new AbortController(), wake: () => undefined };
    void (async () => {
      const firstByte = setTimeout(() => clip.abort.abort(), 6000);
      try {
        const r = await fetch('/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, voice: this.voice, emotion }), signal: clip.abort.signal });
        if (!r.ok || !r.body) throw new Error(`${r.status} ${(await r.text()).slice(0, 160)}`);
        const reader = r.body.getReader();
        let carry = new Uint8Array(0);
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          clearTimeout(firstByte);
          // samples are 2 bytes; a network chunk can end in the middle of one
          const bytes = new Uint8Array(carry.length + value.length);
          bytes.set(carry);
          bytes.set(value, carry.length);
          const even = bytes.length & ~1;
          carry = bytes.slice(even);
          if (!even) continue;
          const view = new DataView(bytes.buffer, 0, even);
          const out = new Float32Array(even / 2);
          for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
          clip.chunks.push(out);
          clip.wake();
        }
        this.failures = 0;
      } catch (e) {
        if (!clip.chunks.length) clip.failed = true;
        if (!clip.abort.signal.aborted || clip.failed && this.queue.some((s) => s.clip === clip)) {
          this.failures++;
          bus.emit('log', { level: 'warn', msg: `neural voice failed, using the built-in voice: ${(e as Error).message}` });
          if (this.failures === 3) setTimeout(() => { this.failures = 0; }, 60000);
        }
      } finally {
        clearTimeout(firstByte);
        clip.done = true;
        clip.wake();
      }
    })();
    return clip;
  }

  // ------------------------------------------------------------------ control

  pause() {
    if (!this.speaking || this.paused) return;
    this.paused = true;
    if (!this.simulate && this.available) speechSynthesis.pause();
    void this.audio?.suspend();
    bus.emit('tts.pause', {});
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    if (!this.simulate && this.available) speechSynthesis.resume();
    void this.audio?.resume();
    bus.emit('tts.resume', {});
  }

  /** Stop immediately and drop everything queued. */
  cancel() {
    const was = this.speaking;
    this.generation++;
    for (const s of this.queue) s.clip?.abort.abort();
    this.queue = [];
    this.buffer = '';
    this.marks = [];
    this.emotion = undefined;
    this.opening = true;
    this.current = null;
    clearTimeout(this.idleTimer);
    clearTimeout(this.simTimer);
    for (const s of this.sources) { s.onended = null; try { s.stop(); } catch { /* not started */ } s.disconnect(); }
    this.sources.clear();
    if (!this.simulate && this.available) speechSynthesis.cancel();
    if (this.paused) { this.paused = false; void this.audio?.resume(); }
    this.speaking = false;
    if (was) bus.emit('tts.end', { interrupted: true });
  }
}
