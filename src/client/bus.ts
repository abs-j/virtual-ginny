/**
 * Asynchronous, typed event bus. Every module communicates only through it,
 * so perception, intent, memory, dialogue, speech and motion run concurrently
 * and the dashboard can observe everything.
 */
import type { ActionName, ActionParams, Condition } from '../shared/intent';

export interface FaceTrack {
  trackId: number;
  box: { x: number; y: number; w: number; h: number };
  /** enough frames seen to trust personId (including "nobody I know") */
  settled: boolean;
  personId: string | null;
  name: string | null;
  distance: number | null;
  expression: string;
  speaking: boolean;
  mouth: number;
  /** horizontal position in [-1, 1] (mirrored, from the robot's point of view) */
  cx: number;
  cy: number;
}

export interface Events {
  'vad.start': { level: number };
  /** silenceMs: how long after the last voiced audio the end was declared */
  'vad.end': { durationMs: number; silenceMs: number };
  'audio.level': { level: number; speaking: boolean };
  'audio.clap': Record<string, never>;
  'asr.partial': { text: string; utteranceId: number; source: string };
  'asr.final': { text: string; utteranceId: number; source: string; early?: boolean };
  'asr.echo': { text: string };
  'asr.error': { error: string };
  'intent.event': { utteranceId: number; event: import('../shared/intent').IntentEvent; partial: string };
  'action.started': { id: string; action: ActionName; params: ActionParams; source: 'fast' | 'llm' | 'baseline' | 'condition'; track: string };
  'action.ended': { id: string; action: ActionName; reason: string };
  'action.conditional': { id: string; action: ActionName; condition: Condition; text: string };
  'action.conditional_removed': { id: string; reason: string };
  'memory.retrieved': { query: string; result: unknown; ms: number; partial: boolean };
  'memory.updated': { summary: string };
  'llm.failed': { message: string };
  'identity.rejected': { personId: string };
  'speaker.changed': { personId: string; name: string | null; via: string };
  'faces': { tracks: FaceTrack[]; ms: number };
  'face.arrived': { trackId: number; name: string | null };
  'face.left': { trackId: number; name: string | null };
  'llm.request': { turnId: number; speculative: boolean; text: string };
  'llm.first_token': { turnId: number; ms: number };
  'llm.delta': { turnId: number; delta: string };
  'llm.done': { turnId: number; text: string; ms: number };
  'tool.used': { name: string; args: Record<string, unknown> };
  'llm.aborted': { turnId: number; reason: string };
  'tts.start': { text: string };
  'tts.end': { interrupted: boolean };
  'tts.pause': Record<string, never>;
  'tts.resume': Record<string, never>;
  'robot.expression': { expression: string };
  'robot.state': { state: 'idle' | 'listening' | 'thinking' | 'speaking' };
  'turn.metrics': import('./metrics').TurnMetrics;
  'log': { level: 'info' | 'warn' | 'error'; msg: string };
  'mode.changed': { mode: 'realtime' | 'baseline' };
}

type Handler<T> = (payload: T, at: number) => void;

export interface BusRecord { type: keyof Events; payload: unknown; at: number }

export class EventBus {
  private handlers = new Map<keyof Events, Set<Handler<any>>>();
  private anyHandlers = new Set<(r: BusRecord) => void>();
  readonly history: BusRecord[] = [];

  on<K extends keyof Events>(type: K, h: Handler<Events[K]>): () => void {
    if (!this.handlers.has(type)) this.handlers.set(type, new Set());
    this.handlers.get(type)!.add(h);
    return () => this.handlers.get(type)!.delete(h);
  }

  onAny(h: (r: BusRecord) => void): () => void {
    this.anyHandlers.add(h);
    return () => this.anyHandlers.delete(h);
  }

  emit<K extends keyof Events>(type: K, payload: Events[K]): void {
    const at = performance.now();
    const rec = { type, payload, at };
    if (type !== 'audio.level' && type !== 'faces' && type !== 'llm.delta') {
      this.history.push(rec);
      if (this.history.length > 2000) this.history.splice(0, 500);
    }
    // handlers run synchronously but must not block; heavy work is async inside modules
    for (const h of this.handlers.get(type) ?? []) {
      try { h(payload, at); } catch (e) { console.error(`handler for ${type} failed`, e); }
    }
    for (const h of this.anyHandlers) h(rec);
  }
}

export const bus = new EventBus();
