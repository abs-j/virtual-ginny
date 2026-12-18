/**
 * Expressive 2D robot rendered with Canvas 2D (no WebGL / GPU needed).
 *
 * Animation model: a Pose is a set of joint values. Each running action is an
 * Animation on a *track* (body, arms, head). Tracks are blended over an idle
 * pose with per-track weights that ease in/out, so GINNY can dance (body+arms),
 * look around (head) and talk (mouth) at the same time, and an arm gesture can
 * temporarily override the dance's arms.
 */
import type { ActionName, ActionParams } from '../../shared/intent';
import { JOINT_LIMITS, poseAt } from '../../shared/movement';

export interface Pose {
  x: number; y: number; scale: number; tilt: number; squash: number; turn: number;
  headYaw: number; headPitch: number; headTilt: number;
  lShoulder: number; lElbow: number; rShoulder: number; rElbow: number;
  lForward: number; rForward: number;
}

const JOINTS: (keyof Pose)[] = ['x', 'y', 'scale', 'tilt', 'squash', 'turn', 'headYaw', 'headPitch', 'headTilt', 'lShoulder', 'lElbow', 'rShoulder', 'rElbow', 'lForward', 'rForward'];

export type Track = 'body' | 'arms' | 'head';
export type Expression = 'neutral' | 'happy' | 'excited' | 'curious' | 'surprised' | 'sad' | 'thinking' | 'listening' | 'sleepy';

interface AnimDef {
  tracks: Track[];
  /** default duration (s); Infinity loops until stopped */
  duration: number;
  joints: (keyof Pose)[];
  fn: (t: number, p: ActionParams, out: Partial<Pose>) => void;
  expression?: Expression;
  particles?: 'notes' | 'confetti' | 'spark';
}

const TAU = Math.PI * 2;
const ARM_JOINTS: (keyof Pose)[] = ['lShoulder', 'lElbow', 'rShoulder', 'rElbow', 'lForward', 'rForward'];

function danceFn(t: number, p: ActionParams, o: Partial<Pose>) {
  const style = p.style ?? 'groove';
  const bpm = style === 'slow' ? 80 : style === 'fast' || style === 'crazy' || style === 'headbang' ? 140 : style === 'salsa' ? 110 : 118;
  const beat = (t * bpm) / 60;
  const ph = beat * Math.PI;
  const section = Math.floor(beat / 8) % 4; // vary the move every 8 beats
  const ease = Math.min(1, t * 2);
  if (style === 'robot') {
    const step = Math.floor(beat * 2) % 4;
    const poses = [[1.6, 1.6, 0.4, 0.0], [0.4, 0.0, 1.6, 1.6], [1.6, -1.6, 1.6, -1.6], [0.2, 1.2, 0.2, 1.2]];
    const [ls, le, rs, re] = poses[step];
    Object.assign(o, { lShoulder: ls, lElbow: le, rShoulder: rs, rElbow: re, headYaw: step % 2 ? 0.4 : -0.4, x: (step - 1.5) * 10, y: 0, tilt: 0 });
    return;
  }
  if (style === 'headbang') {
    Object.assign(o, { headPitch: Math.abs(Math.sin(ph)) * 0.5, lShoulder: 2.5, rShoulder: 2.5, lElbow: Math.sin(ph) * 0.4, rElbow: Math.sin(ph) * 0.4, y: -Math.abs(Math.sin(ph)) * 8 });
    return;
  }
  o.y = -Math.abs(Math.sin(ph)) * 14 * ease;
  o.squash = 1 - Math.abs(Math.cos(ph)) * 0.04;
  o.x = Math.sin(ph / 2) * 28 * ease;
  o.tilt = Math.sin(ph / 2) * 0.12;
  o.headTilt = Math.sin(ph / 2 + 0.6) * 0.18;
  o.headYaw = Math.sin(ph / 4) * 0.3;
  if (section === 0) { // arm pumps
    o.lShoulder = 1.0 + Math.sin(ph) * 0.7; o.rShoulder = 1.0 - Math.sin(ph) * 0.7;
    o.lElbow = 1.3; o.rElbow = 1.3;
  } else if (section === 1) { // disco point
    const up = Math.floor(beat) % 2 === 0;
    o.rShoulder = up ? 2.7 : 0.6; o.rElbow = up ? 0.1 : 1.4;
    o.lShoulder = up ? 0.5 : 1.0; o.lElbow = 1.6;
  } else if (section === 2) { // wave arms overhead
    o.lShoulder = 2.4 + Math.sin(ph) * 0.4; o.rShoulder = 2.4 - Math.sin(ph) * 0.4;
    o.lElbow = 0.4 + Math.sin(ph) * 0.3; o.rElbow = 0.4 - Math.sin(ph) * 0.3;
  } else { // swing
    o.lShoulder = 0.8 + Math.sin(ph / 2) * 0.9; o.rShoulder = 0.8 - Math.sin(ph / 2) * 0.9;
    o.lElbow = 0.9; o.rElbow = 0.9;
    o.turn = Math.sin(ph / 2) * 0.25;
  }
}

export const ANIMS: Record<ActionName, AnimDef> = {
  dance: { tracks: ['body', 'arms', 'head'], duration: 8, joints: JOINTS, fn: danceFn, expression: 'excited', particles: 'notes' },
  wave: { tracks: ['arms'], duration: 2.6, joints: ARM_JOINTS, expression: 'happy', fn: (t, _p, o) => { o.rShoulder = 2.5; o.rElbow = 0.5 + Math.sin(t * 11) * 0.45; } },
  nod: { tracks: ['head'], duration: 1.6, joints: ['headPitch'], fn: (t, _p, o) => { o.headPitch = Math.sin(t * 9) * 0.22 + 0.05; } },
  shake_head: { tracks: ['head'], duration: 1.6, joints: ['headYaw'], fn: (t, _p, o) => { o.headYaw = Math.sin(t * 9) * 0.5; } },
  look_around: { tracks: ['head'], duration: 4.5, joints: ['headYaw', 'headPitch', 'headTilt'], expression: 'curious', fn: (t, _p, o) => { o.headYaw = Math.sin(t * 1.4) * 0.9; o.headPitch = Math.sin(t * 0.9) * -0.12; o.headTilt = Math.sin(t * 1.4 + 1) * 0.1; } },
  look_at_me: { tracks: ['head'], duration: 2.5, joints: ['headYaw', 'headPitch', 'headTilt'], expression: 'curious', fn: (_t, _p, o) => { o.headYaw = 0; o.headPitch = 0; o.headTilt = 0.08; } },
  spin: { tracks: ['body'], duration: 1.8, joints: ['turn', 'y'], expression: 'excited', fn: (t, p, o) => { const d = p.duration && Number.isFinite(p.duration) ? p.duration : 1.8; o.turn = (t / Math.min(d, 1.8)) * TAU; o.y = -Math.sin(Math.min(1, t / 1.8) * Math.PI) * 10; } },
  jump: { tracks: ['body'], duration: 1.9, joints: ['y', 'squash', 'lShoulder', 'rShoulder'], expression: 'excited', fn: (t, _p, o) => { const h = Math.max(0, Math.sin(t * Math.PI * 2 / 0.95)); o.y = -h * 70; o.squash = 1 + (h < 0.15 ? -0.12 : 0.05); o.lShoulder = 0.6 + h * 1.8; o.rShoulder = 0.6 + h * 1.8; } },
  high_five: { tracks: ['arms'], duration: 2.2, joints: ARM_JOINTS, expression: 'happy', particles: 'spark', fn: (t, _p, o) => { o.rShoulder = 2.6; o.rElbow = 0.15; o.rForward = Math.min(1, t * 3); } },
  handshake: { tracks: ['arms'], duration: 2.6, joints: ARM_JOINTS, expression: 'happy', fn: (t, _p, o) => { o.rShoulder = 0.9 + Math.sin(t * 12) * 0.08; o.rElbow = -0.3; o.rForward = 1; } },
  point: { tracks: ['arms'], duration: 2.2, joints: ARM_JOINTS, fn: (_t, _p, o) => { o.rShoulder = 1.65; o.rElbow = 0; } },
  bow: { tracks: ['body', 'head'], duration: 2.4, joints: ['headPitch', 'squash', 'y', 'lShoulder', 'rShoulder', 'lElbow', 'rElbow'], expression: 'happy', fn: (t, _p, o) => { const k = Math.sin(Math.min(1, t / 2.4) * Math.PI); o.headPitch = k * 0.5; o.squash = 1 - k * 0.12; o.y = k * 10; o.lShoulder = 0.4; o.rShoulder = 0.4; o.lElbow = 1.5 * k; o.rElbow = 1.5 * k; } },
  celebrate: { tracks: ['body', 'arms'], duration: 3, joints: ['y', 'lShoulder', 'rShoulder', 'lElbow', 'rElbow', 'tilt'], expression: 'excited', particles: 'confetti', fn: (t, _p, o) => { o.y = -Math.abs(Math.sin(t * 7)) * 18; o.lShoulder = 2.7 + Math.sin(t * 14) * 0.2; o.rShoulder = 2.7 - Math.sin(t * 14) * 0.2; o.lElbow = 0.2; o.rElbow = 0.2; o.tilt = Math.sin(t * 7) * 0.06; } },
  think: { tracks: ['arms', 'head'], duration: 3, joints: ['rShoulder', 'rElbow', 'headTilt', 'headPitch'], expression: 'thinking', fn: (_t, _p, o) => { o.rShoulder = 0.75; o.rElbow = 2.5; o.headTilt = 0.2; o.headPitch = -0.1; } },
  arms_up: { tracks: ['arms'], duration: 2.5, joints: ARM_JOINTS, expression: 'excited', fn: (t, _p, o) => { const k = Math.min(1, t * 3); o.lShoulder = 2.9 * k; o.rShoulder = 2.9 * k; o.lElbow = 0; o.rElbow = 0; } },
  clap: { tracks: ['arms'], duration: 3, joints: ARM_JOINTS, expression: 'happy', fn: (t, _p, o) => { const c = (Math.sin(t * 14) + 1) / 2; o.lShoulder = 1.0; o.rShoulder = 1.0; o.lElbow = 1.0 + c * 0.9; o.rElbow = 1.0 + c * 0.9; o.lForward = 1; o.rForward = 1; } },
  custom: { tracks: ['body', 'arms', 'head'], duration: 4, joints: Object.keys(JOINT_LIMITS) as (keyof Pose)[], expression: 'excited', fn: (t, p, o) => { Object.assign(o, poseAt(p.keyframes ?? [], t)); } },
  move_left: { tracks: ['body'], duration: 1.4, joints: [], fn: () => undefined },
  move_right: { tracks: ['body'], duration: 1.4, joints: [], fn: () => undefined },
  move_forward: { tracks: ['body'], duration: 1.4, joints: [], fn: () => undefined },
  move_back: { tracks: ['body'], duration: 1.4, joints: [], fn: () => undefined },
};

export interface RunningAnim {
  id: string;
  action: ActionName;
  params: ActionParams;
  start: number;
  /** seconds */
  duration: number;
  stopping: number | null;
  onEnd?: (reason: string) => void;
}

interface Particle { x: number; y: number; vx: number; vy: number; life: number; kind: string; hue: number; rot: number }

function lerp(a: number, b: number, k: number) { return a + (b - a) * k; }

export class Robot {
  private ctx: CanvasRenderingContext2D;
  private running: RunningAnim[] = [];
  private pose: Pose = this.idlePose(0);
  /** persistent stage position (from move_* actions) */
  private stage = { x: 0, scale: 1, tx: 0, tscale: 1 };
  private gaze = { yaw: 0, pitch: 0, tyaw: 0, tpitch: 0 };
  private expression: Expression = 'neutral';
  private expressionUntil = 0;
  private baseExpression: Expression = 'neutral';
  private mouth = 0;
  private speaking = false;
  private listeningLevel = 0;
  private state: 'idle' | 'listening' | 'thinking' | 'speaking' = 'idle';
  private particles: Particle[] = [];
  private blink = 0;
  private nextBlink = 2;
  private raf = 0;
  private last = 0;
  fps = 0;
  private frames = 0;
  private fpsT = 0;
  frameMs = 0;

  constructor(private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    const resize = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const r = canvas.getBoundingClientRect();
      canvas.width = Math.max(1, Math.round(r.width * dpr));
      canvas.height = Math.max(1, Math.round(r.height * dpr));
    };
    new ResizeObserver(resize).observe(canvas);
    resize();
  }

  start() {
    const loop = (ts: number) => {
      this.raf = requestAnimationFrame(loop);
      const t = ts / 1000;
      const dt = Math.min(0.05, this.last ? t - this.last : 0.016);
      this.last = t;
      const f0 = performance.now();
      this.update(t, dt);
      this.draw(t);
      this.frameMs = this.frameMs * 0.95 + (performance.now() - f0) * 0.05;
      this.frames++;
      if (t - this.fpsT >= 1) { this.fps = this.frames / (t - this.fpsT); this.frames = 0; this.fpsT = t; }
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop() { cancelAnimationFrame(this.raf); }

  get active(): RunningAnim[] { return this.running.filter((r) => r.stopping === null); }

  play(id: string, action: ActionName, params: ActionParams = {}, onEnd?: (reason: string) => void): RunningAnim {
    const def = ANIMS[action];
    const now = performance.now() / 1000;
    // the new animation pre-empts others sharing a track (except gestures layered on top of a dance)
    for (const r of this.running) {
      if (r.stopping !== null) continue;
      const rdef = ANIMS[r.action];
      const shared = rdef.tracks.filter((tr) => def.tracks.includes(tr));
      if (!shared.length) continue;
      const layered = r.action === 'dance' && action !== 'dance' && def.tracks.every((tr) => tr !== 'body');
      if (layered) continue; // gesture overrides dance arms/head temporarily
      if (r.action === 'dance' && ['nod', 'shake_head', 'look_around', 'look_at_me'].includes(action)) continue;
      this.end(r, 'preempted');
    }
    if (action.startsWith('move_')) {
      const step = 150;
      if (action === 'move_left') this.stage.tx = Math.max(-260, this.stage.tx - step);
      if (action === 'move_right') this.stage.tx = Math.min(260, this.stage.tx + step);
      if (action === 'move_forward') this.stage.tscale = Math.min(1.3, this.stage.tscale + 0.15);
      if (action === 'move_back') this.stage.tscale = Math.max(0.7, this.stage.tscale - 0.15);
    }
    const duration = params.duration ?? def.duration;
    const anim: RunningAnim = { id, action, params, start: now, duration: Number.isFinite(duration) ? duration : (action === 'dance' ? 120 : 30), stopping: null, onEnd };
    this.running.push(anim);
    if (def.expression) this.flashExpression(def.expression, Math.min(anim.duration, 4));
    return anim;
  }

  stopAction(id: string, reason = 'stopped') {
    const r = this.running.find((x) => x.id === id && x.stopping === null);
    if (r) this.end(r, reason);
  }

  stopAll(reason = 'stopped') {
    for (const r of this.running) if (r.stopping === null) this.end(r, reason);
  }

  updateParams(id: string, params: ActionParams) {
    const r = this.running.find((x) => x.id === id && x.stopping === null);
    if (!r) return;
    r.params = { ...r.params, ...params };
    const d = params.duration ?? ANIMS[r.action].duration;
    r.duration = Number.isFinite(d) ? d : 120;
  }

  private end(r: RunningAnim, reason: string) {
    r.stopping = performance.now() / 1000;
    r.onEnd?.(reason);
    r.onEnd = undefined;
  }

  /** Small sign of attention while someone is talking. Not an action: it never interrupts anything. */
  listeningNod() {
    if (this.running.some((r) => r.stopping === null)) return;
    this.nodUntil = performance.now() / 1000 + 0.75;
  }
  private nodUntil = 0;

  setGaze(yaw: number, pitch: number) { this.gaze.tyaw = Math.max(-1, Math.min(1, yaw)); this.gaze.tpitch = Math.max(-0.5, Math.min(0.5, pitch)); }
  setSpeaking(s: boolean) { this.speaking = s; }
  /** Drive the mouth from the real voice (call every frame while it is playing). */
  setMouth(level: number) { this.mouth = Math.max(this.mouth, level); this.voiceLevelAt = performance.now(); }
  private voiceLevelAt = -1e9;
  setListeningLevel(l: number) { this.listeningLevel = l; }
  setState(s: 'idle' | 'listening' | 'thinking' | 'speaking') { this.state = s; }
  setExpression(e: Expression) { this.baseExpression = e; }
  flashExpression(e: Expression, seconds = 2.5) { this.expression = e; this.expressionUntil = performance.now() / 1000 + seconds; }

  private idlePose(t: number): Pose {
    return {
      x: 0, y: Math.sin(t * 1.6) * 2.5, scale: 1, tilt: 0, squash: 1 + Math.sin(t * 1.6) * 0.006, turn: 0,
      headYaw: 0, headPitch: 0, headTilt: Math.sin(t * 0.7) * 0.03,
      lShoulder: 0.18 + Math.sin(t * 1.3) * 0.03, lElbow: 0.25, rShoulder: 0.18 + Math.sin(t * 1.3 + 1) * 0.03, rElbow: 0.25,
      lForward: 0, rForward: 0,
    };
  }

  private update(t: number, dt: number) {
    const now = performance.now() / 1000;
    const target = this.idlePose(t);
    // gaze (overridden by head animations through blending)
    this.gaze.yaw = lerp(this.gaze.yaw, this.gaze.tyaw, 1 - Math.exp(-dt * 6));
    this.gaze.pitch = lerp(this.gaze.pitch, this.gaze.tpitch, 1 - Math.exp(-dt * 6));
    target.headYaw = this.gaze.yaw * 0.6;
    target.headPitch = this.gaze.pitch * 0.4;
    if (this.state === 'listening') target.headTilt += 0.06;
    if (now < this.nodUntil) target.headPitch += Math.sin(((this.nodUntil - now) / 0.75) * TAU) * 0.13;

    // blend running animations in order (later = higher priority)
    const ordered = [...this.running].sort((a, b) => (a.action === 'dance' ? -1 : 0) - (b.action === 'dance' ? -1 : 0));
    for (const r of ordered) {
      const lt = now - r.start;
      if (r.stopping === null && lt >= r.duration) this.end(r, 'completed');
      const fadeIn = Math.min(1, lt / 0.2);
      const fadeOut = r.stopping !== null ? Math.max(0, 1 - (now - r.stopping) / 0.3) : 1;
      const w = fadeIn * fadeOut;
      const def = ANIMS[r.action];
      const out: Partial<Pose> = {};
      def.fn(lt, r.params, out);
      for (const j of def.joints) {
        const v = out[j];
        if (v === undefined) continue;
        if (j === 'turn') target.turn = lerp(target.turn, v, w);
        else (target as any)[j] = lerp((target as any)[j], v, w);
      }
      if (def.particles && r.stopping === null) this.emitParticles(def.particles, dt);
    }
    this.running = this.running.filter((r) => r.stopping === null || now - r.stopping < 0.3);

    // stage movement
    this.stage.x = lerp(this.stage.x, this.stage.tx, 1 - Math.exp(-dt * 3));
    this.stage.scale = lerp(this.stage.scale, this.stage.tscale, 1 - Math.exp(-dt * 3));
    const k = 1 - Math.exp(-dt * 18);
    for (const j of JOINTS) {
      if (j === 'turn') { this.pose.turn = target.turn; continue; }
      (this.pose as any)[j] = lerp((this.pose as any)[j], (target as any)[j], k);
    }

    // face
    if (now > this.expressionUntil) this.expression = this.baseExpression;
    this.nextBlink -= dt;
    if (this.nextBlink <= 0) { this.blink = 1; this.nextBlink = 2 + Math.random() * 4; }
    this.blink = Math.max(0, this.blink - dt * 7);
    // no audio level available (browser voice): fake the lip motion
    if (this.speaking && performance.now() - this.voiceLevelAt > 250) this.mouth = Math.max(this.mouth, 0.25 + 0.55 * Math.abs(Math.sin(t * 17) * Math.sin(t * 7.3)));
    this.mouth *= Math.exp(-dt * 14);

    for (const p of this.particles) { p.x += p.vx * dt; p.y += p.vy * dt; p.vy += (p.kind === 'confetti' ? 120 : -10) * dt; p.life -= dt; p.rot += dt * 4; }
    this.particles = this.particles.filter((p) => p.life > 0);
  }

  private emitParticles(kind: 'notes' | 'confetti' | 'spark', dt: number) {
    const rate = kind === 'confetti' ? 60 : kind === 'notes' ? 2.2 : 8;
    if (Math.random() > rate * dt) return;
    const n = kind === 'confetti' ? 3 : 1;
    for (let i = 0; i < n; i++) {
      this.particles.push({
        x: (Math.random() - 0.5) * (kind === 'notes' ? 260 : 200), y: kind === 'notes' ? -120 : -230,
        vx: (Math.random() - 0.5) * (kind === 'confetti' ? 240 : 30), vy: kind === 'confetti' ? -200 - Math.random() * 100 : -40,
        life: kind === 'notes' ? 2.4 : 1.6, kind, hue: Math.random() * 360, rot: Math.random() * 6,
      });
    }
    if (this.particles.length > 120) this.particles.splice(0, this.particles.length - 120);
  }

  // ------------------------------------------------------------------ drawing

  private draw(t: number) {
    const { ctx, canvas } = this;
    const W = canvas.width, H = canvas.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    // floor
    const g = ctx.createLinearGradient(0, H * 0.72, 0, H);
    g.addColorStop(0, 'rgba(120,140,200,0.10)');
    g.addColorStop(1, 'rgba(120,140,200,0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, H * 0.72, W, H * 0.28);

    const unit = Math.min(W / 700, H / 620);
    const p = this.pose;
    ctx.save();
    ctx.translate(W / 2 + (this.stage.x + p.x) * unit, H * 0.86);
    ctx.scale(unit * this.stage.scale, unit * this.stage.scale);

    // shadow
    const lift = Math.max(0, -p.y);
    ctx.fillStyle = `rgba(0,0,0,${0.25 - Math.min(0.15, lift / 400)})`;
    ctx.beginPath();
    ctx.ellipse(0, 6, 120 - lift * 0.3, 16, 0, 0, TAU);
    ctx.fill();

    ctx.translate(0, p.y);
    const turnC = Math.cos(p.turn);
    const facing = turnC >= 0;
    ctx.scale(Math.max(0.08, Math.abs(turnC)), p.squash);
    ctx.rotate(p.tilt);

    // base (hover skirt)
    ctx.fillStyle = '#d9dee8';
    ctx.beginPath();
    ctx.moveTo(-95, 0); ctx.quadraticCurveTo(-90, -70, -55, -120); ctx.lineTo(55, -120); ctx.quadraticCurveTo(90, -70, 95, 0); ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#5b6b8c';
    ctx.fillRect(-90, -8, 180, 8);

    // torso
    ctx.save();
    ctx.translate(0, -120);
    ctx.fillStyle = '#eef1f6';
    roundRect(ctx, -70, -170, 140, 180, 60);
    ctx.fill();
    ctx.strokeStyle = 'rgba(40,50,80,0.12)'; ctx.lineWidth = 3; ctx.stroke();
    // chest light (state)
    const stateColor = this.state === 'listening' ? `hsl(150,80%,${45 + this.listeningLevel * 30}%)` : this.state === 'thinking' ? 'hsl(40,95%,55%)' : this.state === 'speaking' ? 'hsl(205,90%,58%)' : 'hsl(220,20%,70%)';
    if (facing) {
      ctx.fillStyle = '#1d2433';
      roundRect(ctx, -38, -120, 76, 50, 14); ctx.fill();
      ctx.fillStyle = stateColor;
      if (this.state === 'thinking') {
        for (let i = 0; i < 3; i++) { ctx.globalAlpha = 0.35 + 0.65 * Math.max(0, Math.sin(t * 6 - i)); ctx.beginPath(); ctx.arc(-18 + i * 18, -95, 6, 0, TAU); ctx.fill(); }
        ctx.globalAlpha = 1;
      } else if (this.state === 'speaking') {
        for (let i = 0; i < 5; i++) { const h = 6 + this.mouth * 30 * Math.abs(Math.sin(t * 9 + i * 1.3)); ctx.fillRect(-28 + i * 12, -95 - h / 2, 7, h); }
      } else {
        const r = 8 + (this.state === 'listening' ? this.listeningLevel * 10 : Math.sin(t * 2) * 1.5);
        ctx.beginPath(); ctx.arc(0, -95, r, 0, TAU); ctx.fill();
      }
    }

    // arms (drawn behind or in front depending on facing)
    this.drawArm(ctx, -1, p.lShoulder, p.lElbow, p.lForward, facing);
    this.drawArm(ctx, 1, p.rShoulder, p.rElbow, p.rForward, facing);

    // neck + head
    ctx.save();
    ctx.translate(0, -172);
    ctx.fillStyle = '#9aa6bd';
    roundRect(ctx, -16, -22, 32, 26, 8); ctx.fill();
    ctx.translate(0, -22);
    ctx.rotate(p.headTilt);
    ctx.translate(p.headYaw * 22, p.headPitch * 30);
    this.drawHead(ctx, t, facing);
    ctx.restore();
    ctx.restore();
    ctx.restore();

    // particles in screen space relative to robot
    ctx.save();
    ctx.translate(W / 2 + (this.stage.x + p.x) * unit, H * 0.86 - 260 * unit);
    ctx.scale(unit, unit);
    for (const q of this.particles) {
      ctx.globalAlpha = Math.min(1, q.life);
      if (q.kind === 'notes') {
        ctx.fillStyle = `hsl(${q.hue},70%,60%)`; ctx.font = '28px sans-serif'; ctx.fillText(q.hue > 180 ? '♪' : '♫', q.x, q.y + Math.sin(q.life * 5) * 8);
      } else if (q.kind === 'confetti') {
        ctx.save(); ctx.translate(q.x, q.y); ctx.rotate(q.rot); ctx.fillStyle = `hsl(${q.hue},85%,60%)`; ctx.fillRect(-5, -3, 10, 6); ctx.restore();
      } else {
        ctx.fillStyle = 'hsl(50,100%,65%)'; ctx.beginPath(); ctx.arc(q.x * 0.3 + 120, q.y * 0.3 - 40, 4, 0, TAU); ctx.fill();
      }
    }
    ctx.restore();
    ctx.globalAlpha = 1;
  }

  private drawArm(ctx: CanvasRenderingContext2D, side: -1 | 1, shoulder: number, elbow: number, forward: number, facing: boolean) {
    // front view: angle measured from straight down, positive = outward/up
    const sx = side * 74, sy = -140;
    const L1 = 62, L2 = 58;
    const a1 = shoulder; // radians from down
    const ex = sx + side * Math.sin(a1) * L1;
    const ey = sy + Math.cos(a1) * L1;
    const a2 = a1 + elbow * (a1 > 1.9 ? -1 : 1) * 0.9;
    const hx = ex + side * Math.sin(a2) * L2 * (1 - forward * 0.35);
    const hy = ey + Math.cos(a2) * L2 * (1 - forward * 0.35);
    ctx.lineCap = 'round';
    ctx.strokeStyle = '#c9d0de'; ctx.lineWidth = 26;
    ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(ex, ey); ctx.stroke();
    ctx.strokeStyle = '#dfe4ee'; ctx.lineWidth = 22;
    ctx.beginPath(); ctx.moveTo(ex, ey); ctx.lineTo(hx, hy); ctx.stroke();
    ctx.fillStyle = '#9aa6bd';
    ctx.beginPath(); ctx.arc(sx, sy, 17, 0, TAU); ctx.fill();
    ctx.fillStyle = '#f4f6fa';
    ctx.beginPath(); ctx.arc(hx, hy, 15 + forward * 5, 0, TAU); ctx.fill();
    ctx.strokeStyle = 'rgba(40,50,80,0.2)'; ctx.lineWidth = 2; ctx.stroke();
    void facing;
  }

  private drawHead(ctx: CanvasRenderingContext2D, t: number, facing: boolean) {
    // head shell
    ctx.fillStyle = '#f4f6fa';
    roundRect(ctx, -82, -128, 164, 132, 62); ctx.fill();
    ctx.strokeStyle = 'rgba(40,50,80,0.12)'; ctx.lineWidth = 3; ctx.stroke();
    // ear lights
    const earGlow = this.state === 'listening' ? 0.4 + this.listeningLevel * 0.6 : 0.25;
    ctx.fillStyle = `rgba(80,200,255,${earGlow})`;
    roundRect(ctx, -92, -80, 14, 40, 7); ctx.fill();
    roundRect(ctx, 78, -80, 14, 40, 7); ctx.fill();
    if (!facing) { ctx.fillStyle = '#d5dbe6'; roundRect(ctx, -60, -105, 120, 80, 30); ctx.fill(); return; }
    // face screen
    ctx.fillStyle = '#141a26';
    roundRect(ctx, -64, -110, 128, 92, 40); ctx.fill();
    const e = this.expression;
    const gx = this.gaze.yaw * 10, gy = this.gaze.pitch * 8;
    ctx.fillStyle = '#7fe0ff';
    ctx.strokeStyle = '#7fe0ff';
    ctx.lineWidth = 6; ctx.lineCap = 'round';
    const eyeY = -72 + gy + (e === 'thinking' ? -6 : 0);
    for (const side of [-1, 1]) {
      const ex = side * 28 + gx;
      if (e === 'happy' || e === 'excited') {
        ctx.beginPath(); ctx.arc(ex, eyeY + 6, 12, Math.PI * 1.15, Math.PI * 1.85); ctx.stroke();
      } else if (e === 'sad') {
        ctx.beginPath(); ctx.arc(ex, eyeY - 2, 11, Math.PI * 0.15, Math.PI * 0.85); ctx.stroke();
      } else if (e === 'sleepy') {
        ctx.beginPath(); ctx.moveTo(ex - 11, eyeY); ctx.lineTo(ex + 11, eyeY); ctx.stroke();
      } else {
        const big = e === 'surprised' ? 1.35 : e === 'curious' || e === 'listening' ? 1.12 : 1;
        const open = Math.max(0.08, 1 - this.blink);
        ctx.beginPath(); ctx.ellipse(ex, eyeY, 10 * big, 13 * big * open, 0, 0, TAU); ctx.fill();
        if (e === 'curious' && side === 1) { ctx.beginPath(); ctx.moveTo(ex - 12, eyeY - 22); ctx.lineTo(ex + 10, eyeY - 26); ctx.stroke(); }
      }
    }
    // mouth
    const my = -40 + gy * 0.5;
    const m = this.mouth;
    if (m > 0.05) {
      ctx.beginPath(); ctx.ellipse(gx * 0.6, my, 14 + m * 4, 3 + m * 11, 0, 0, TAU); ctx.fill();
    } else if (e === 'happy' || e === 'excited') {
      ctx.beginPath(); ctx.arc(gx * 0.6, my - 8, 14, Math.PI * 0.2, Math.PI * 0.8); ctx.stroke();
    } else if (e === 'sad') {
      ctx.beginPath(); ctx.arc(gx * 0.6, my + 8, 12, Math.PI * 1.2, Math.PI * 1.8); ctx.stroke();
    } else if (e === 'surprised') {
      ctx.beginPath(); ctx.arc(gx * 0.6, my, 7, 0, TAU); ctx.stroke();
    } else {
      ctx.beginPath(); ctx.moveTo(gx * 0.6 - 10, my); ctx.lineTo(gx * 0.6 + 10, my); ctx.stroke();
    }
    // cheeks when happy
    if (e === 'happy' || e === 'excited') {
      ctx.fillStyle = 'rgba(255,120,160,0.35)';
      ctx.beginPath(); ctx.ellipse(-46 + gx, -48, 9, 5, 0, 0, TAU); ctx.ellipse(46 + gx, -48, 9, 5, 0, 0, TAU); ctx.fill();
    }
    void t;
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
