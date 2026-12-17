import type { Robot } from '../robot/robot';
import type { ActionScheduler } from '../actions/scheduler';
import type { Speaker } from '../speech/tts';
import type { EchoGuard, AsrSource } from '../asr/asr';
import type { Mic } from '../audio/mic';
import type { FaceTrack } from '../bus';
import type { ChatMsg, Retrieval } from '../api';
import { ACTIONS, type ActionName, type Condition } from '../../shared/intent';

export interface Settings {
  model: string;
  speculative: boolean;
  earlyEndpoint: boolean;
  requireAddress: boolean;
  headphones: boolean;
  maxTokens: number;
  commitHoldMs: number;
  memoryPrefetch: boolean;
  /** privacy: transcribe with Whisper on the server instead of the browser vendor's speech service */
  serverAsr: boolean;
  scenario: string;
}

export interface Ctx {
  robot: Robot;
  scheduler: ActionScheduler;
  speaker: Speaker;
  echo: EchoGuard;
  mic: Mic | null;
  asr: AsrSource;
  sessionId: string;
  settings: Settings;
  /** current speaker */
  personId: string;
  personName: string | null;
  identityVia: string;
  faces: FaceTrack[];
  history: ChatMsg[];
  lastInteraction: number;
  llmAvailable: boolean;
}

export const EXPRESSIONS = ['happy', 'excited', 'sad', 'surprised', 'curious', 'thinking', 'neutral'] as const;

const ACTION_DESCRIPTIONS: Record<ActionName, string> = {
  dance: 'dance (loops until stopped)', wave: 'wave', nod: 'nod', shake_head: 'shake head', look_around: 'look around',
  spin: 'spin around', jump: 'jump', high_five: 'high five', handshake: 'offer a handshake', point: 'point', bow: 'bow',
  celebrate: 'celebrate with confetti', think: 'thinking pose', arms_up: 'raise both arms', clap: 'clap', look_at_me: 'look at the person',
  move_left: 'roll left', move_right: 'roll right', move_forward: 'roll closer', move_back: 'roll back',
};

export function describeCondition(c: Condition): string {
  switch (c.type) {
    case 'keyword': return `when someone says "${c.word}"`;
    case 'expression': return `when the person looks ${c.expression}`;
    case 'face_arrives': return 'when someone new arrives';
    case 'face_leaves': return 'when the person leaves';
    case 'end_of_turn': return 'when the person finishes talking';
    case 'timer': return `in ${c.seconds} seconds`;
    case 'clap': return 'when the person claps';
    case 'unsupported': return `when "${c.text}" (you cannot perceive this)`;
  }
}

export function fmtAgo(iso: string): string {
  const d = (Date.now() - new Date(iso).getTime()) / 1000;
  if (d < 90) return 'just now';
  if (d < 3600) return `${Math.round(d / 60)} min ago`;
  if (d < 86400) return `${Math.round(d / 3600)} h ago`;
  return `${Math.round(d / 86400)} days ago`;
}

export interface PromptState {
  userText: string;
  memory: Retrieval | null;
  ctx: Ctx;
  /** actions started for this utterance by the fast pathway */
  startedNow: string[];
  notes: string[];
}

/** System prompt: persona, embodiment state, people present and retrieved memories. */
export function buildMessages(s: PromptState): ChatMsg[] {
  const { ctx, memory } = s;
  const running = ctx.scheduler.activeActions.map((a) => `${a.action}${a.source === 'fast' ? ' (started while the user was still speaking)' : ''}`);
  const pending = ctx.scheduler.pendingConditionals.map((c) => `${c.action} ${describeCondition(c.condition)}`);
  const lines: string[] = [];
  lines.push(
    'You are GINNY, a warm, playful and curious social robot who lives in a university robotics lab. You have a screen face, two arms and a wheeled base, and you talk with people out loud.',
    'Speak naturally in 1 to 3 short sentences (under 45 words). This is spoken audio: no markdown, no lists, no emoji, no stage directions in asterisks.',
    'You keep listening while you talk and move, so be concise and leave room for the person.',
    '',
    `You can move by writing tags anywhere in your reply: ${ACTIONS.map((a) => `[[${a}]]`).join(' ')} and [[stop]] to stop moving. Facial expressions: ${EXPRESSIONS.map((e) => `[[${e}]]`).join(' ')}.`,
    'Use an action tag only when asked or when it clearly fits. Never add a tag for an action that is already running. Movement requests are usually already handled by your reflexes before you reply: just acknowledge them naturally.',
    `Actions running right now: ${running.length ? running.join(', ') : 'none'}.`,
  );
  if (pending.length) lines.push(`Conditional actions you are waiting to do: ${pending.join('; ')}.`);
  for (const n of s.notes) lines.push(n);
  lines.push('');
  const present = ctx.faces.filter((f) => f.name).map((f) => f.name);
  const unknown = ctx.faces.filter((f) => !f.name).length;
  if (ctx.faces.length) lines.push(`People you can see: ${[...present, ...(unknown ? [`${unknown} person(s) you do not know`] : [])].join(', ')}.`);
  if (ctx.faces.length > 1) lines.push('Several people are present. If the utterance is clearly addressed to another person and not to you, reply with exactly [[silent]].');
  lines.push(ctx.personName ? `You are talking with ${ctx.personName} (identified by ${ctx.identityVia}).` : 'You do not know the speaker\'s name yet; if it fits naturally, ask for it once.');
  if (memory?.person) {
    if (memory.facts.length) lines.push(`What you remember about ${ctx.personName ?? 'them'}: ${memory.facts.map((f) => f.text).join('; ')}.`);
    lines.push('If they ask what you remember, answer every part of their question from these memories. Never invent memories you do not have.');
    if (memory.relationships.length) lines.push(`Relationships: ${memory.relationships.join(' ')}`);
    const past = memory.episodes.filter((e) => e.sessionId !== ctx.sessionId);
    if (past.length) {
      lines.push('Relevant moments from earlier conversations (refer to them naturally if relevant, do not recite them):');
      for (const e of past.slice(-8)) lines.push(`- ${fmtAgo(e.createdAt)}, ${e.role === 'user' ? 'they said' : 'you said'}: "${e.text.slice(0, 200)}"`);
    }
    const prevRecent = memory.recent.filter((e) => e.sessionId !== ctx.sessionId);
    if (prevRecent.length && !ctx.history.length) {
      lines.push('Your last conversation with them ended like this:');
      for (const e of prevRecent.slice(-4)) lines.push(`- ${e.role === 'user' ? 'They' : 'You'} (${fmtAgo(e.createdAt)}): "${e.text.slice(0, 160)}"`);
    }
  }
  const msgs: ChatMsg[] = [{ role: 'system', content: lines.join('\n') }];
  msgs.push(...ctx.history.slice(-12));
  msgs.push({ role: 'user', content: s.userText });
  return msgs;
}

/** Incrementally extract [[tags]] from a token stream. */
export class TagParser {
  private buf = '';
  constructor(private onTag: (tag: string) => void, private onText: (t: string) => void) {}
  push(delta: string) {
    this.buf += delta;
    while (true) {
      const open = this.buf.indexOf('[[');
      if (open < 0) {
        // keep a trailing '[' in case a tag is starting
        const keep = this.buf.endsWith('[') ? 1 : 0;
        if (this.buf.length > keep) this.onText(this.buf.slice(0, this.buf.length - keep));
        this.buf = this.buf.slice(this.buf.length - keep);
        return;
      }
      if (open > 0) { this.onText(this.buf.slice(0, open)); this.buf = this.buf.slice(open); }
      const close = this.buf.indexOf(']]');
      if (close < 0) { if (this.buf.length > 40) { this.onText(this.buf); this.buf = ''; } return; }
      this.onTag(this.buf.slice(2, close).trim().toLowerCase());
      this.buf = this.buf.slice(close + 2);
    }
  }
  end() { if (this.buf) this.onText(this.buf.replace(/\[\[?/g, '')); this.buf = ''; }
}
