/**
 * Action scheduler: executes, cancels and conditionally triggers actions.
 * Inputs come from the fast intent pathway, the LLM's action tags, and the
 * baseline executor; outputs drive the robot and are reported on the bus.
 */
import { bus } from '../bus';
import type { Robot } from '../robot/robot';
import { ANIMS } from '../robot/robot';
import type { ActionName, ActionParams, Condition, IntentEvent } from '../../shared/intent';

interface Conditional { id: string; action: ActionName; params: ActionParams; condition: Condition; text: string; created: number; timer?: number }
interface Active { key: string; id: string; action: ActionName; source: 'fast' | 'llm' | 'baseline' | 'condition'; stopCondition?: Condition; startedAt: number }

export class ActionScheduler {
  private active = new Map<string, Active>();
  private conditionals = new Map<string, Conditional>();
  private history: { action: ActionName; key: string; at: number }[] = [];
  private seq = 0;
  /** called whenever speech should stop (stop all / stop speech) */
  onStopSpeech: () => void = () => undefined;

  constructor(private robot: Robot) {
    bus.on('asr.partial', ({ text, utteranceId }) => this.checkKeyword(text, utteranceId));
    bus.on('asr.final', ({ text, utteranceId }) => { this.checkKeyword(text, utteranceId); this.fire((c) => c.type === 'end_of_turn', utteranceId); });
    bus.on('face.arrived', () => this.fire((c) => c.type === 'face_arrives'));
    bus.on('face.left', () => this.fire((c) => c.type === 'face_leaves'));
    bus.on('audio.clap', () => this.fire((c) => c.type === 'clap'));
    bus.on('faces', ({ tracks }) => {
      for (const tr of tracks) this.fire((c) => c.type === 'expression' && c.expression === tr.expression);
    });
  }

  get activeActions() { return [...this.active.values()]; }
  get pendingConditionals() { return [...this.conditionals.values()]; }

  /** Is an action of this kind running? */
  isRunning(action: ActionName) { return [...this.active.values()].some((a) => a.action === action); }

  start(action: ActionName, params: ActionParams, source: Active['source'], key = `${source}:${action}:${++this.seq}`, stopCondition?: Condition): string | null {
    // dedupe: the LLM often re-requests an action the fast path already started
    if (source === 'llm' && this.isRunning(action)) return null;
    // same action restarted by a later command keeps running and updates its parameters
    const existing = [...this.active.values()].find((a) => a.action === action);
    if (existing && action === 'dance') {
      this.robot.updateParams(existing.id, params);
      this.active.delete(existing.key);
      existing.key = key;
      this.active.set(key, existing);
      return existing.id;
    }
    const id = `${action}-${++this.seq}`;
    const entry: Active = { key, id, action, source, stopCondition, startedAt: performance.now() };
    this.active.set(key, entry);
    this.history.push({ action, key, at: performance.now() });
    this.robot.play(id, action, params, (reason) => {
      if (this.active.get(key)?.id === id) this.active.delete(key);
      bus.emit('action.ended', { id, action, reason });
    });
    // pre-empted animations end through onEnd; keep the map consistent
    for (const [k, a] of this.active) if (!this.robot.active.some((r) => r.id === a.id)) this.active.delete(k);
    bus.emit('action.started', { id, action, params, source, track: ANIMS[action].tracks.join('+') });
    return id;
  }

  stopKey(key: string, reason: string) {
    const a = this.active.get(key);
    if (!a) return;
    this.active.delete(key);
    this.robot.stopAction(a.id, reason);
  }

  stopAction(action: ActionName, reason = 'stopped') {
    for (const [k, a] of this.active) if (a.action === action) { this.active.delete(k); this.robot.stopAction(a.id, reason); }
  }

  stopAll(reason = 'stopped') {
    this.active.clear();
    this.robot.stopAll(reason);
  }

  cancelLast(reason = 'corrected') {
    const last = [...this.active.values()].sort((a, b) => b.startedAt - a.startedAt)[0];
    if (last && performance.now() - last.startedAt < 15000) this.stopKey(last.key, reason);
  }

  /** Apply an event from the incremental intent tracker of utterance `utt`. */
  handleIntent(utt: number, ev: IntentEvent) {
    switch (ev.type) {
      case 'start':
        this.start(ev.action, ev.params, 'fast', `u${utt}:${ev.id}`, ev.stopCondition);
        break;
      case 'update': {
        const a = this.active.get(`u${utt}:${ev.id}`);
        if (a) { this.robot.updateParams(a.id, ev.params); a.stopCondition = ev.stopCondition; }
        break;
      }
      case 'cancel':
        this.stopKey(`u${utt}:${ev.id}`, ev.reason);
        break;
      case 'stop':
        if (ev.target === 'all') { this.stopAll('user said stop'); this.clearConditionals('user said stop'); this.onStopSpeech(); }
        else if (ev.target === 'speech') this.onStopSpeech();
        else this.stopAction(ev.target, 'user asked to stop');
        break;
      case 'cancel_last':
        this.cancelLast('corrected');
        break;
      case 'conditional':
        this.addConditional(`u${utt}:${ev.id}`, ev.action, ev.params, ev.condition, ev.text);
        break;
      case 'conditional_cancel':
        this.removeConditional(`u${utt}:${ev.id}`, 'retracted');
        break;
    }
  }

  addConditional(id: string, action: ActionName, params: ActionParams, condition: Condition, text: string) {
    if (condition.type === 'unsupported') {
      bus.emit('log', { level: 'warn', msg: `Cannot perceive condition "${condition.text}" for ${action}` });
    }
    const c: Conditional = { id, action, params, condition, text, created: performance.now() };
    if (condition.type === 'timer') c.timer = window.setTimeout(() => this.trigger(c), condition.seconds * 1000);
    this.conditionals.set(id, c);
    bus.emit('action.conditional', { id, action, condition, text });
  }

  removeConditional(id: string, reason: string) {
    const c = this.conditionals.get(id);
    if (!c) return;
    if (c.timer) clearTimeout(c.timer);
    this.conditionals.delete(id);
    bus.emit('action.conditional_removed', { id, reason });
  }

  clearConditionals(reason: string) { for (const id of [...this.conditionals.keys()]) this.removeConditional(id, reason); }

  private trigger(c: Conditional) {
    this.removeConditional(c.id, 'triggered');
    this.start(c.action, c.params, 'condition');
  }

  /**
   * Fire conditions matching `pred`. `utt` is the utterance that produced the
   * trigger: an instruction never triggers itself ("if I say banana, dance").
   */
  private fire(pred: (c: Condition) => boolean, utt?: number) {
    const same = (id: string) => utt !== undefined && id.startsWith(`u${utt}:`);
    for (const c of [...this.conditionals.values()]) {
      if (same(c.id)) continue;
      if (pred(c.condition)) this.trigger(c);
    }
    for (const a of [...this.active.values()]) {
      if (same(a.key) || performance.now() - a.startedAt < 500) continue;
      if (a.stopCondition && pred(a.stopCondition)) this.stopKey(a.key, 'stop condition met');
    }
  }

  private checkKeyword(text: string, utt: number) {
    const t = ` ${text.toLowerCase().replace(/[^a-z0-9' ]/g, ' ')} `;
    this.fire((c) => c.type === 'keyword' && t.includes(` ${c.word.toLowerCase()} `), utt);
  }
}
