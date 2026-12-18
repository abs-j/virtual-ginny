/**
 * Microphone front end: AudioWorklet capture, energy VAD with adaptive noise
 * floor, clap detection and utterance recording (for the ARIS-style baseline
 * and for server ASR). Timestamps are corrected to the audio onset/offset so
 * latency measurements are relative to when the user actually spoke.
 */
import { bus } from '../bus';

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(1024); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor('ginny-tap', Tap);
`;

export interface VadOptions {
  /** ms of voiced audio before speech start is declared */
  onsetMs: number;
  /** ms of silence before speech end is declared (ARIS energy gate used ~1 s) */
  hangoverMs: number;
  /** multiplier on the threshold while the robot is speaking (echo) */
  echoFactor: number;
}

export class Mic {
  ctx: AudioContext | null = null;
  stream: MediaStream | null = null;
  sampleRate = 48000;
  speaking = false;
  level = 0;
  noise = 0.004;
  /** set while the robot is talking, to resist its own echo */
  robotSpeaking = false;
  /** user wears headphones: no echo handling needed */
  headphones = false;
  opts: VadOptions = { onsetMs: 120, hangoverMs: 550, echoFactor: 3 };
  private voicedMs = 0;
  private silentMs = 0;
  private speechStartAt = 0;
  lastVoiceAt = 0;
  private preroll: Float32Array[] = [];
  private recording: Float32Array[] | null = null;
  private recordWaiters: ((wav: Blob) => void)[] = [];
  private clapState = { peakAt: 0, inBurst: false, burstMs: 0 };

  async start(deviceStream?: MediaStream, deviceId?: string) {
    this.stream = deviceStream ?? await navigator.mediaDevices.getUserMedia({ audio: { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    this.ctx = new AudioContext();
    this.sampleRate = this.ctx.sampleRate;
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    await this.ctx.audioWorklet.addModule(url);
    const src = this.ctx.createMediaStreamSource(this.stream);
    const node = new AudioWorkletNode(this.ctx, 'ginny-tap');
    node.port.onmessage = (e) => this.onFrame(e.data as Float32Array);
    src.connect(node);
    // keep the graph pulling without audible output
    const sink = this.ctx.createGain();
    sink.gain.value = 0;
    node.connect(sink).connect(this.ctx.destination);
    if (this.ctx.state === 'suspended') await this.ctx.resume();
  }

  /** Muted means silence for the recogniser as well: nothing heard in the room leaves the page. */
  mute(on: boolean) {
    this.stream?.getAudioTracks().forEach((t) => { t.enabled = !on; });
    if (on) this.silentMs = this.opts.hangoverMs; // end the utterance now, not after the usual pause
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.ctx?.close();
    this.ctx = null;
  }

  /** Resolve with the WAV of the next completed utterance. */
  nextUtterance(): Promise<Blob> {
    return new Promise((res) => this.recordWaiters.push(res));
  }

  private onFrame(frame: Float32Array) {
    const frameMs = (frame.length / this.sampleRate) * 1000;
    let sum = 0, peak = 0;
    for (let i = 0; i < frame.length; i++) { const v = frame[i]; sum += v * v; const a = Math.abs(v); if (a > peak) peak = a; }
    const rms = Math.sqrt(sum / frame.length);
    this.level = this.level * 0.6 + rms * 0.4;

    const echo = this.robotSpeaking && !this.headphones ? this.opts.echoFactor : 1;
    const threshold = Math.max(0.01, this.noise * 3) * echo;
    const voiced = rms > threshold;
    if (!voiced && !this.speaking) {
      // track the noise floor slowly upward, quickly downward
      this.noise = rms < this.noise ? this.noise * 0.9 + rms * 0.1 : this.noise * 0.995 + rms * 0.005;
    }

    // clap: very short, very loud burst relative to the floor
    if (peak > 0.35 && rms > this.noise * 12) {
      if (!this.clapState.inBurst) { this.clapState.inBurst = true; this.clapState.burstMs = 0; this.clapState.peakAt = performance.now(); }
    }
    if (this.clapState.inBurst) {
      this.clapState.burstMs += frameMs;
      if (rms < threshold * 1.2) {
        if (this.clapState.burstMs < 140) bus.emit('audio.clap', {});
        this.clapState.inBurst = false;
      } else if (this.clapState.burstMs > 200) this.clapState.inBurst = false;
    }

    // pre-roll for recording
    this.preroll.push(frame);
    const maxPre = Math.ceil((500 / 1000) * this.sampleRate / frame.length);
    if (this.preroll.length > maxPre) this.preroll.shift();
    if (this.recording) this.recording.push(frame);

    const now = performance.now();
    if (voiced) {
      this.voicedMs += frameMs;
      this.silentMs = 0;
      this.lastVoiceAt = now;
      if (!this.speaking && this.voicedMs >= this.opts.onsetMs) {
        this.speaking = true;
        this.speechStartAt = now - this.voicedMs;
        this.recording = [...this.preroll];
        bus.emit('vad.start', { level: rms });
      }
    } else {
      this.silentMs += frameMs;
      if (this.silentMs > 60) this.voicedMs = 0;
      if (this.speaking && this.silentMs >= this.opts.hangoverMs) {
        this.speaking = false;
        bus.emit('vad.end', { durationMs: this.lastVoiceAt - this.speechStartAt, silenceMs: now - this.lastVoiceAt });
        const rec = this.recording;
        this.recording = null;
        if (rec && this.recordWaiters.length) {
          const wav = encodeWav(rec, this.sampleRate, 16000);
          for (const w of this.recordWaiters.splice(0)) w(wav);
        }
      }
    }
    bus.emit('audio.level', { level: Math.min(1, this.level * 8), speaking: this.speaking });
  }
}

/** Downsample float frames and encode 16-bit PCM mono WAV. */
export function encodeWav(frames: Float32Array[], inRate: number, outRate: number): Blob {
  const total = frames.reduce((n, f) => n + f.length, 0);
  const joined = new Float32Array(total);
  let o = 0;
  for (const f of frames) { joined.set(f, o); o += f.length; }
  const ratio = inRate / outRate;
  const outLen = Math.floor(total / ratio);
  const pcm = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio), end = Math.min(total, Math.floor((i + 1) * ratio));
    let s = 0;
    for (let j = start; j < end; j++) s += joined[j];
    const v = Math.max(-1, Math.min(1, s / Math.max(1, end - start)));
    pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  const buf = new ArrayBuffer(44 + pcm.byteLength);
  const dv = new DataView(buf);
  const w = (off: number, s: string) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); dv.setUint32(4, 36 + pcm.byteLength, true); w(8, 'WAVE'); w(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, outRate, true); dv.setUint32(28, outRate * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
  w(36, 'data'); dv.setUint32(40, pcm.byteLength, true);
  new Int16Array(buf, 44).set(pcm);
  return new Blob([buf], { type: 'audio/wav' });
}
