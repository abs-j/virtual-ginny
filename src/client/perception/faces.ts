/**
 * Face perception in the browser (CPU-friendly TinyFaceDetector + 68-point
 * tiny landmarks + 128-d FaceNet-style descriptors from @vladmandic/face-api).
 *
 *  - Multi-face tracking by box overlap, with identity by majority vote over
 *    recent matches (as ARIS did with InsightFace over recent frames).
 *  - Active speaker = the face whose lips move most while the microphone hears speech.
 *  - Recognition only against people who explicitly consented and enrolled;
 *    nobody else's face descriptors are ever sent to the server or stored.
 */
import * as faceapi from '@vladmandic/face-api';
import { bus, type FaceTrack } from '../bus';
import { api } from '../api';

interface Track {
  id: number;
  box: { x: number; y: number; w: number; h: number };
  descriptor: Float32Array | null;
  votes: (string | null)[];
  personId: string | null;
  name: string | null;
  distance: number | null;
  mouth: number[];
  expression: string;
  seen: number;
  lastSeen: number;
  announced: boolean;
}

/**
 * Same person: 0.21 to 0.42 in the AI-face test, look-alikes from 0.27 up (npm run faces). No value
 * separates them, so a match only suggests a name: see Ctx.candidate.
 */
const MATCH_THRESHOLD = 0.45;

export class FacePerception {
  video: HTMLVideoElement;
  running = false;
  loaded = false;
  private tracks = new Map<number, Track>();
  private nextId = 1;
  private gallery: { id: string; name: string | null; descriptors: Float32Array[] }[] = [];
  /** smaller input finds close-up faces, larger input finds distant ones */
  detector = { inputSize: 416, scoreThreshold: 0.35 };
  private frame = 0;
  lastMs = 0;
  /** is the user currently speaking (from VAD) */
  voiceActive = false;
  onTracks: (t: FaceTrack[]) => void = () => undefined;

  constructor(video: HTMLVideoElement) {
    this.video = video;
    bus.on('vad.start', () => { this.voiceActive = true; });
    bus.on('vad.end', () => { this.voiceActive = false; });
  }

  async load() {
    if (this.loaded) return;
    const url = '/models';
    const tf = faceapi.tf as any;
    await tf.setBackend("webgl").catch(() => tf.setBackend("cpu"));
    await tf.ready();
    await Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri(url),
      faceapi.nets.faceLandmark68TinyNet.loadFromUri(url),
      faceapi.nets.faceRecognitionNet.loadFromUri(url),
      faceapi.nets.faceExpressionNet.loadFromUri(url),
    ]);
    this.loaded = true;
    await this.refreshGallery();
  }

  get backend(): string { return (faceapi.tf as any).getBackend(); }

  async refreshGallery() {
    const g = await api.faces();
    this.gallery = g.map((p) => ({ id: p.id, name: p.name, descriptors: p.descriptors.map((d) => Float32Array.from(d)) }));
    for (const t of this.tracks.values()) t.votes = [];
  }

  async start(stream?: MediaStream) {
    await this.load();
    this.video.srcObject = stream ?? await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480, facingMode: 'user' } });
    await this.video.play();
    this.running = true;
    this.loop();
  }

  stop() {
    this.running = false;
    (this.video.srcObject as MediaStream | null)?.getTracks().forEach((t) => t.stop());
    this.video.srcObject = null;
    for (const t of this.tracks.values()) if (t.announced) bus.emit('face.left', { trackId: t.id, name: t.name });
    this.tracks.clear();
    bus.emit('faces', { tracks: [], ms: 0 });
  }

  private async loop() {
    while (this.running) {
      const t0 = performance.now();
      try { await this.step(); } catch (e) { console.warn('face step failed', e); }
      this.lastMs = performance.now() - t0;
      // adaptive rate: never use more than ~50% of a core
      await new Promise((r) => setTimeout(r, Math.max(120, this.lastMs)));
    }
  }

  private async step() {
    if (this.video.readyState < 2) return;
    this.frame++;
    const withDescriptors = this.frame % 3 === 1 || [...this.tracks.values()].some((t) => t.seen < 3);
    const opts = new faceapi.TinyFaceDetectorOptions(this.detector);
    const base = faceapi.detectAllFaces(this.video, opts).withFaceLandmarks(true).withFaceExpressions();
    const dets: any[] = withDescriptors ? await base.withFaceDescriptors() : await base;
    const now = performance.now();
    const vw = this.video.videoWidth || 640, vh = this.video.videoHeight || 480;
    const used = new Set<number>();

    for (const d of dets) {
      const b = d.detection.box;
      const box = { x: b.x / vw, y: b.y / vh, w: b.width / vw, h: b.height / vh };
      // associate with an existing track by IoU
      let best: Track | null = null, bestIou = 0.2;
      for (const t of this.tracks.values()) {
        if (used.has(t.id)) continue;
        const i = iou(t.box, box);
        if (i > bestIou) { bestIou = i; best = t; }
      }
      if (!best) {
        best = { id: this.nextId++, box, descriptor: null, votes: [], personId: null, name: null, distance: null, mouth: [], expression: 'neutral', seen: 0, lastSeen: now, announced: false };
        this.tracks.set(best.id, best);
      }
      used.add(best.id);
      best.box = box;
      best.seen++;
      best.lastSeen = now;
      // mouth opening: inner lip distance (62-66) normalised by face height
      const pts = d.landmarks.positions;
      const mouth = Math.hypot(pts[62].x - pts[66].x, pts[62].y - pts[66].y) / b.height;
      best.mouth.push(mouth);
      if (best.mouth.length > 8) best.mouth.shift();
      const ex = d.expressions as Record<string, number>;
      const top = Object.entries(ex).sort((a, z) => z[1] - a[1])[0];
      best.expression = top && top[1] > 0.6 ? top[0] : 'neutral';
      if (d.descriptor) {
        best.descriptor = d.descriptor;
        const m = this.match(d.descriptor);
        best.votes.push(m?.id ?? null);
        if (best.votes.length > 7) best.votes.shift();
        best.distance = m?.distance ?? null;
        // majority vote over recent frames
        const counts = new Map<string | null, number>();
        for (const v of best.votes) counts.set(v, (counts.get(v) ?? 0) + 1);
        const [winner] = [...counts.entries()].sort((a, z) => z[1] - a[1])[0];
        best.personId = winner;
        best.name = winner ? this.gallery.find((g) => g.id === winner)?.name ?? null : null;
      }
      if (!best.announced && best.seen >= 3) { best.announced = true; bus.emit('face.arrived', { trackId: best.id, name: best.name }); }
    }
    for (const t of [...this.tracks.values()]) {
      if (now - t.lastSeen > 1500) {
        this.tracks.delete(t.id);
        if (t.announced) bus.emit('face.left', { trackId: t.id, name: t.name });
      }
    }

    // active speaker: lip motion while VAD is active
    let speaker: Track | null = null, bestVar = 0.004;
    if (this.voiceActive) {
      for (const t of this.tracks.values()) {
        const v = stdev(t.mouth);
        if (v > bestVar) { bestVar = v; speaker = t; }
      }
      if (!speaker && this.tracks.size === 1) speaker = [...this.tracks.values()][0];
    }
    const out: FaceTrack[] = [...this.tracks.values()].filter((t) => t.seen >= 2).map((t) => ({
      trackId: t.id, box: t.box, settled: t.votes.length >= 4, personId: t.personId, name: t.name, distance: t.distance, expression: t.expression,
      speaking: t === speaker, mouth: t.mouth[t.mouth.length - 1] ?? 0,
      cx: (0.5 - (t.box.x + t.box.w / 2)) * 2, cy: (t.box.y + t.box.h / 2 - 0.45) * 2,
    }));
    bus.emit('faces', { tracks: out, ms: this.lastMs });
    this.onTracks(out);
  }

  private match(desc: Float32Array): { id: string; distance: number } | null {
    let best: { id: string; distance: number } | null = null;
    for (const p of this.gallery) {
      for (const g of p.descriptors) {
        const dist = faceapi.euclideanDistance(desc, g);
        if (!best || dist < best.distance) best = { id: p.id, distance: dist };
      }
    }
    return best && best.distance < MATCH_THRESHOLD ? best : null;
  }

  /** Collect descriptors of a track for ~2 s and enrol them with explicit consent. */
  async enroll(trackId: number, personId: string, name: string, consent: boolean): Promise<string> {
    if (!consent) throw new Error('Consent is required to store face data');
    const samples: number[][] = [];
    const deadline = performance.now() + 4000;
    while (samples.length < 5 && performance.now() < deadline) {
      const t = this.tracks.get(trackId) ?? [...this.tracks.values()][0];
      if (!t) throw new Error('No face visible');
      const d = await faceapi.detectSingleFace(this.video, new faceapi.TinyFaceDetectorOptions(this.detector)).withFaceLandmarks(true).withFaceDescriptor();
      if (d) samples.push(Array.from(d.descriptor));
      await new Promise((r) => setTimeout(r, 300));
    }
    if (samples.length < 3) throw new Error('Could not capture a clear face; try better lighting');
    const p = await api.enroll(personId, samples, name, true);
    await this.refreshGallery();
    return p.id;
  }

  get faceTracks() { return [...this.tracks.values()]; }
}

function iou(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) {
  const x1 = Math.max(a.x, b.x), y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w), y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return inter / (a.w * a.h + b.w * b.h - inter || 1);
}

function stdev(xs: number[]) {
  if (xs.length < 3) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
}
