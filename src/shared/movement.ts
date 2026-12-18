/**
 * Invented movements: the LLM writes keyframes for GINNY's joints (the ARIS
 * "custom movement" idea). Everything is validated and clamped here, so a bad
 * answer can look odd but can never break the robot.
 */
import type { Keyframe } from './intent.ts';

/** joint: [min, max, neutral] */
export const JOINT_LIMITS: Record<string, [number, number, number]> = {
  lShoulder: [0, 3, 0.18], rShoulder: [0, 3, 0.18], lElbow: [-1.6, 2.6, 0.25], rElbow: [-1.6, 2.6, 0.25],
  lForward: [0, 1, 0], rForward: [0, 1, 0], headYaw: [-1, 1, 0], headPitch: [-0.5, 0.5, 0], headTilt: [-0.4, 0.4, 0],
  x: [-120, 120, 0], y: [-90, 10, 0], tilt: [-0.35, 0.35, 0], turn: [-6.3, 6.3, 0],
};

export function cleanKeyframes(raw: unknown): Keyframe[] {
  if (!Array.isArray(raw)) return [];
  const out: Keyframe[] = [];
  for (const k of raw.slice(0, 24)) {
    const t = Number((k as any)?.t);
    if (!Number.isFinite(t) || t < 0 || t > 12) continue;
    const f: Keyframe = { t };
    for (const [j, [lo, hi]] of Object.entries(JOINT_LIMITS)) {
      const v = (k as any)[j];
      if (typeof v === 'number' && Number.isFinite(v)) f[j] = Math.max(lo, Math.min(hi, v));
    }
    out.push(f);
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Pose at time t, eased between keyframes and looping over the sequence. */
export function poseAt(frames: Keyframe[], t: number): Record<string, number> {
  const pose: Record<string, number> = {};
  if (!frames.length) return pose;
  const len = frames[frames.length - 1].t;
  const lt = len > 0 ? t % len : 0;
  let b = frames.findIndex((f) => f.t >= lt);
  if (b < 0) b = frames.length - 1;
  const from = frames[Math.max(0, b - 1)], to = frames[b];
  const span = to.t - from.t;
  const k = span > 0 ? (lt - from.t) / span : 1;
  const e = k * k * (3 - 2 * k);
  for (const [j, [, , rest]] of Object.entries(JOINT_LIMITS)) {
    const p = from[j] ?? rest, q = to[j] ?? rest;
    pose[j] = p + (q - p) * e;
  }
  return pose;
}
