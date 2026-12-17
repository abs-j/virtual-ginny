/**
 * Streaming speech output with the browser's speechSynthesis: zero cost, no
 * network round trip, starts in tens of milliseconds. Text arrives as LLM
 * deltas; it is spoken sentence by sentence so speech starts after the first
 * sentence instead of after the full reply. Supports pause/resume (soft
 * barge-in) and immediate cancellation.
 */
import { bus } from '../bus';

export class Speaker {
  private queue: string[] = [];
  private buffer = '';
  private current: SpeechSynthesisUtterance | null = null;
  private voice: SpeechSynthesisVoice | null = null;
  speaking = false;
  paused = false;
  rate = 1.05;
  pitch = 1.15;
  /** called with each sentence as it starts (for echo filtering) */
  onSentence: (s: string) => void = () => undefined;
  /** headless browsers may have no voices: simulate duration so the pipeline still runs */
  simulate = false;
  private simTimer = 0;
  readonly available = typeof window !== 'undefined' && 'speechSynthesis' in window;

  constructor() {
    if (!this.available) { this.simulate = true; return; }
    const pick = () => {
      const voices = speechSynthesis.getVoices();
      if (!voices.length) return;
      const pref = ['Google UK English Female', 'Microsoft Sonia', 'Samantha', 'Karen', 'Google US English', 'Microsoft Aria'];
      this.voice = pref.map((n) => voices.find((v) => v.name.includes(n))).find(Boolean) ?? voices.find((v) => v.lang.startsWith('en')) ?? voices[0];
    };
    pick();
    speechSynthesis.onvoiceschanged = pick;
  }

  get voiceName() { return this.simulate ? 'simulated (no voices)' : this.voice?.name ?? 'default'; }

  /** Append streamed text; complete sentences are queued for speech. */
  push(delta: string) {
    this.buffer += delta;
    let m: RegExpMatchArray | null;
    // a sentence ends at . ! ? followed by space, or at a long clause boundary
    while ((m = this.buffer.match(/^(.+?[.!?…])\s+/s))) {
      this.enqueue(m[1]);
      this.buffer = this.buffer.slice(m[0].length);
    }
    if (this.buffer.length > 140) {
      const cut = this.buffer.lastIndexOf(', ');
      if (cut > 40) { this.enqueue(this.buffer.slice(0, cut + 1)); this.buffer = this.buffer.slice(cut + 2); }
    }
  }

  /** Flush any remaining text (end of LLM stream). */
  flush() {
    if (this.buffer.trim()) this.enqueue(this.buffer.trim());
    this.buffer = '';
  }

  say(text: string) { this.push(text); this.flush(); }

  private enqueue(s: string) {
    const clean = s.replace(/\[\[.*?\]\]/g, '').replace(/\*+/g, '').trim();
    if (!clean) return;
    this.queue.push(clean);
    if (!this.speaking) this.next();
  }

  private next() {
    const s = this.queue.shift();
    if (s === undefined) {
      if (this.speaking) { this.speaking = false; bus.emit('tts.end', { interrupted: false }); }
      return;
    }
    if (!this.speaking) { this.speaking = true; }
    this.onSentence(s);
    if (this.simulate) {
      bus.emit('tts.start', { text: s });
      this.simTimer = window.setTimeout(() => this.next(), Math.max(400, s.split(' ').length * 330));
      return;
    }
    const u = new SpeechSynthesisUtterance(s);
    if (this.voice) u.voice = this.voice;
    u.rate = this.rate;
    u.pitch = this.pitch;
    u.onstart = () => bus.emit('tts.start', { text: s });
    u.onend = () => { if (this.current === u) { this.current = null; this.next(); } };
    u.onerror = () => { if (this.current === u) { this.current = null; this.next(); } };
    this.current = u;
    speechSynthesis.speak(u);
  }

  pause() {
    if (!this.speaking || this.paused) return;
    this.paused = true;
    if (!this.simulate) speechSynthesis.pause();
    bus.emit('tts.pause', {});
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    if (!this.simulate) speechSynthesis.resume();
    bus.emit('tts.resume', {});
  }

  /** Stop immediately and drop everything queued. */
  cancel() {
    const was = this.speaking;
    this.queue = [];
    this.buffer = '';
    this.paused = false;
    this.current = null;
    clearTimeout(this.simTimer);
    if (!this.simulate) speechSynthesis.cancel();
    this.speaking = false;
    if (was) bus.emit('tts.end', { interrupted: true });
  }
}
