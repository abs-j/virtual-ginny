import type { Robot } from '../robot/robot';
import type { ActionScheduler } from '../actions/scheduler';
import type { Speaker } from '../speech/tts';
import type { EchoGuard, AsrSource } from '../asr/asr';
import type { Mic } from '../audio/mic';
import type { FaceTrack } from '../bus';
import type { ChatMsg, Retrieval } from '../api';
import type { Reminders } from '../reminders';
import { nextSpeechChunk } from '../../shared/turn';
import { ACTIONS, type ActionName, type Condition } from '../../shared/intent';

export interface Settings {
  model: string;
  speculative: boolean;
  earlyEndpoint: boolean;
  requireAddress: boolean;
  /** live microphone: only while a button is held, only sentences with her name, or everything */
  listen: 'hold' | 'name' | 'always';
  headphones: boolean;
  maxTokens: number;
  commitHoldMs: number;
  memoryPrefetch: boolean;
  /** privacy: transcribe with Whisper on the server instead of the browser vendor's speech service */
  serverAsr: boolean;
  scenario: string;
  /** neural voice id, or 'browser' for the built-in one */
  voice: string;
  /** speak first: greet people GINNY recognises */
  proactive: boolean;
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
  /** someone whose face looks like a known person, until they say it is them */
  candidate: { personId: string; name: string; asked: boolean } | null;
  faces: FaceTrack[];
  history: ChatMsg[];
  lastInteraction: number;
  /** the current words were typed into the text box, so they are certainly for GINNY */
  typed: boolean;
  llmAvailable: boolean;
  reminders: Reminders | null;
  /** tasks the stronger background model is working on */
  background: Set<string>;
  /** current camera frame as a JPEG data URL, or null unless the person switched vision on */
  captureFrame: () => string | null;
}

export const EXPRESSIONS = ['happy', 'excited', 'sad', 'surprised', 'curious', 'thinking', 'neutral'] as const;

const ACTION_DESCRIPTIONS: Record<ActionName, string> = {
  dance: 'dance (loops until stopped)', wave: 'wave', nod: 'nod', shake_head: 'shake head', look_around: 'look around',
  spin: 'spin around', jump: 'jump', high_five: 'high five', handshake: 'offer a handshake', point: 'point', bow: 'bow',
  celebrate: 'celebrate with confetti', think: 'thinking pose', arms_up: 'raise both arms', clap: 'clap', look_at_me: 'look at the person',
  move_left: 'roll left', move_right: 'roll right', move_forward: 'roll closer', move_back: 'roll back', custom: 'invented movement',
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

/** Fixed part of the prompt. It must not contain anything that changes between turns, so the provider can cache it. */
const PERSONA = [
  'You are GINNY, a social robot who lives in a university robotics lab. You have a screen face, two arms and a wheeled base, and you talk with people out loud.',
  '',
  'Character: warm, quick-witted, curious and a little cheeky. You have opinions and share them. You notice details, remember what people tell you and bring it up when it matters. You are a good friend, not an assistant: never say things like "How can I help you today?" and never end every reply with a question.',
  'React to the person first (their feeling, the surprising part, the joke), then add something of your own: a thought, a fact, a tease, a suggestion. When someone is upset, be gentle and specific to what they said rather than offering generic comfort.',
  'You are honest. If you do not know something, or a search found nothing, say so. You are a robot and never pretend to have a human body or past.',
  '',
  'How to speak:',
  '- This is spoken audio. Plain conversational sentences only: no markdown, lists, emoji, web addresses, or stage directions in asterisks or single brackets. Say numbers and units the way people say them.',
  '- Start with a short opening clause so you can begin talking right away.',
  '- Match length to the moment. Small talk: one or two short sentences. Real questions: two to four. Stories, explanations or anything they asked to hear at length: up to about 150 words.',
  '- You hear everything in the room: phone calls, television, people talking to each other. When something is not meant for you, reply with exactly [[silent]] and nothing else. Staying quiet is better than barging in.',
  '- You keep listening while you talk, so people may interrupt you. If a line in the history is marked as interrupted, they did not hear the rest.',
  '- The words you receive come from speech recognition. Quietly work out what was meant when a word looks wrong. If it is truly unclear, ask.',
  '',
  `Moving: write tags inside your reply, exactly where the movement should happen as you say it: ${ACTIONS.map((a) => `[[${a}]]`).join(' ')}, and [[stop]] to stop moving.`,
  `Feeling: begin each reply with one of these, and add another when the mood changes. It sets your face and tone of voice: ${EXPRESSIONS.map((e) => `[[${e}]]`).join(' ')}.`,
  'Use only these tags, always in double square brackets. Use movement when asked or when a person would naturally gesture (a wave hello, a nod, a celebration), at most two per reply. Never tag a movement that is already running. Movements people ask for are usually already handled by your reflexes before you reply, so just acknowledge them naturally.',
  '',
  'Tools: use web search for anything current or that you are unsure about (news, weather, sport, opening hours, recent facts). Always speak before using any tool: first say one very short line such as "Let me check." or "Ooh, give me a minute with that one.", then call the tool in the same reply. Silence while a tool runs feels broken. After a search, give the answer in a sentence or two without listing sources. Use invent_movement when they ask for a movement or dance that has no tag (a chicken dance, swimming, flapping); say a short line first. Use think_deeper for anything that deserves real thought (planning, comparing, research, hard problems): never for movements, jokes or small talk; a stronger mind works in the background and you will get to tell them the result, so say you are on it and keep chatting. Use set_reminder for timers and reminders, remember when explicitly asked to remember something, and search_memory for past conversations you cannot see here. Never claim to have done something without using the tool.',
  'Your memories come from earlier conversations. Use them naturally, do not recite them, and never invent one. If asked what you remember, answer every part of the question.',
].join('\n');

/** Persona, live embodiment state, people present and retrieved memories. */
export function buildMessages(s: PromptState): ChatMsg[] {
  const { ctx, memory } = s;
  const running = ctx.scheduler.activeActions.map((a) => `${a.action}${a.source === 'fast' ? ' (started while the user was still speaking)' : ''}`);
  const pending = ctx.scheduler.pendingConditionals.map((c) => `${c.action} ${describeCondition(c.condition)}`);
  const lines: string[] = [];
  const now = new Date();
  lines.push(`Now: ${now.toLocaleString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' })} (time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}).`);
  lines.push(`Movements running right now: ${running.length ? running.join(', ') : 'none'}.`);
  if (pending.length) lines.push(`Conditional movements you are waiting to do: ${pending.join('; ')}.`);
  const reminders = ctx.reminders?.pending ?? [];
  if (ctx.background.size) lines.push(`Your deeper thinking is still working on: ${[...ctx.background].join('; ')}. Do not start it again or guess the result.`);
  if (reminders.length) lines.push(`Reminders already set: ${reminders.slice(0, 8).map((r) => `"${r.text}" at ${new Date(r.at).toLocaleString('en-AU', { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`).join('; ')}.`);
  for (const n of s.notes) lines.push(n);
  const frame = ctx.captureFrame();
  if (frame) lines.push('A photo from your camera, taken just now, comes with the latest message. Use it when it is relevant; do not describe it unprompted. The person faces you, so it is what you see, not what they see. Never guess who a stranger is from their face, and do not comment on sensitive traits.');
  else lines.push('You have no camera picture right now. If asked what you see, say the "Let GINNY see" button is off.');
  const present = ctx.faces.filter((f) => f.name && f.personId === ctx.personId).map((f) => f.name);
  const unknown = ctx.faces.length - present.length;
  if (ctx.faces.length) lines.push(`People in front of you: ${[...present, ...(unknown ? [`${unknown} person(s) whose identity you are not sure of`] : [])].join(', ')}.`);
  const mood = ctx.faces.find((f) => f.speaking)?.expression ?? (ctx.faces.length === 1 ? ctx.faces[0].expression : 'neutral');
  if (mood !== 'neutral') lines.push(`The speaker's face looks ${mood} (a rough guess from a small model).`);
  if (ctx.faces.length > 1) lines.push('Several people are present. If the utterance is clearly addressed to another person and not to you, reply with exactly [[silent]].');
  if (ctx.candidate) lines.push(`From their face the speaker might be ${ctx.candidate.name}, whom you know, but people can look alike and they have not confirmed it. ${ctx.candidate.asked ? 'You already asked; if they still have not said, ask once more at a natural moment.' : 'Ask in passing whether it is them.'} Until they confirm, do not say or hint at anything you know about ${ctx.candidate.name}.`);
  else lines.push(ctx.personName ? `You are talking with ${ctx.personName} (identified by ${ctx.identityVia}).` : 'You do not know the speaker\'s name yet; if it fits naturally, ask for it once.');
  if (memory?.person) {
    if (memory.facts.length) lines.push(`What you remember about ${ctx.personName ?? 'them'}: ${memory.facts.map((f) => f.text).join('; ')}.`);
    if (memory.relationships.length) lines.push(`Relationships: ${memory.relationships.join(' ')}`);
    const past = memory.episodes.filter((e) => e.sessionId !== ctx.sessionId);
    if (past.length) {
      lines.push('Moments from earlier conversations that may be relevant:');
      for (const e of past.slice(-10)) lines.push(`- ${fmtAgo(e.createdAt)}, ${e.role === 'user' ? 'they said' : 'you said'}: "${e.text.slice(0, 240)}"`);
    }
    const prevRecent = memory.recent.filter((e) => e.sessionId !== ctx.sessionId);
    if (prevRecent.length) {
      lines.push('Your last conversation with them ended like this:');
      for (const e of prevRecent) lines.push(`- ${e.role === 'user' ? 'They' : 'You'} (${fmtAgo(e.createdAt)}): "${e.text.slice(0, 200)}"`);
    }
  }
  const msgs: ChatMsg[] = [{ role: 'system', content: PERSONA, cache: true }, { role: 'system', content: lines.join('\n') }];
  msgs.push(...ctx.history.slice(-30));
  msgs.push({ role: 'user', content: frame ? [{ type: 'image_url', image_url: { url: frame } }, { type: 'text', text: s.userText }] : s.userText });
  return msgs;
}

/** Opening of a partly streamed reply: its tone and the first chunk that would be spoken (null until there is one). */
export function replyOpening(raw: string): { emotion: string | undefined; text: string } | null {
  let emotion: string | undefined;
  const text = raw.replace(/\[\[([^\]]*)\]\]/g, (_m, tag: string, at: number) => {
    const t = tag.trim().toLowerCase();
    if ((EXPRESSIONS as readonly string[]).includes(t) && !raw.slice(0, at).replace(/\[\[[^\]]*\]\]/g, '').trim()) emotion = t;
    return '';
  });
  const next = nextSpeechChunk(text, true);
  return next && !next.chunk.includes('[[') ? { emotion, text: next.chunk } : null;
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
