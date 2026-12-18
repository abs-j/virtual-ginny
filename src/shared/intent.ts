/**
 * Incremental intent engine.
 *
 * The fast pathway of the real-time architecture. It re-parses the *whole*
 * current partial transcript on every ASR update (pure function `parseUtterance`)
 * and a stateful tracker (`IncrementalIntentTracker`) reconciles the parse with
 * what has already been executed, emitting start / cancel / stop / conditional
 * events. Re-parsing the whole utterance makes the engine robust to ASR
 * revisions of earlier words, and lets later words (negation, correction,
 * trailing conditionals) retract an action that was already started
 * speculatively.
 *
 * It is deliberately rule-based: it runs in well under 1 ms per partial, costs
 * nothing, and is predictable. Open-ended requests ("show me how you feel")
 * are left to the conversational LLM, which can emit action tags itself.
 */

export type ActionName =
  | 'dance' | 'wave' | 'nod' | 'shake_head' | 'look_around' | 'spin' | 'jump'
  | 'high_five' | 'handshake' | 'point' | 'bow' | 'celebrate' | 'think'
  | 'arms_up' | 'clap' | 'look_at_me' | 'move_left' | 'move_right'
  | 'move_forward' | 'move_back'
  /** choreographed by the LLM from keyframes; never produced by the rules */
  | 'custom';

export const ACTIONS: ActionName[] = [
  'dance', 'wave', 'nod', 'shake_head', 'look_around', 'spin', 'jump', 'high_five',
  'handshake', 'point', 'bow', 'celebrate', 'think', 'arms_up', 'clap', 'look_at_me',
  'move_left', 'move_right', 'move_forward', 'move_back',
];

export type Condition =
  | { type: 'keyword'; word: string }
  | { type: 'expression'; expression: 'happy' | 'sad' | 'surprised' | 'angry' }
  | { type: 'face_arrives' }
  | { type: 'face_leaves' }
  | { type: 'end_of_turn' }
  | { type: 'timer'; seconds: number }
  | { type: 'clap' }
  | { type: 'unsupported'; text: string };

/** One pose of an invented movement; joints left out stay neutral. */
export interface Keyframe { t: number; [joint: string]: number }

export interface ActionParams {
  /** custom movements only */
  name?: string;
  keyframes?: Keyframe[];
  style?: string;
  /** seconds; undefined = action default; Infinity = until stopped */
  duration?: number;
}

export interface ParsedCommand {
  kind: 'action';
  action: ActionName;
  params: ActionParams;
  negated: boolean;
  condition?: Condition;
  /** stop this action when the condition becomes true ("dance until I say stop") */
  stopCondition?: Condition;
  /** char offset of the end of the clause in the normalised text */
  end: number;
  /** clause text */
  text: string;
  /** a later clause corrected this command */
  corrected: boolean;
  /** words spoken after the action verb in the same clause */
  tail: string[];
}

export interface ParsedStop {
  kind: 'stop';
  target: 'all' | 'speech' | ActionName;
  end: number;
  text: string;
}

export interface ParsedCorrection {
  kind: 'correction';
  /** cancel the previous command (in this utterance, or the most recent one) */
  end: number;
  text: string;
}

export type ParsedItem = ParsedCommand | ParsedStop | ParsedCorrection;

export interface ParseResult {
  normalized: string;
  addressed: boolean;
  items: ParsedItem[];
}

// ---------------------------------------------------------------------------
// Lexicon
// ---------------------------------------------------------------------------

export const WAKE_RE = /\b(ginny|ginnie|ginni|jenny|jennie|genie|jeanie|jinny|ginger|guinea)\b/;

const NUM_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, fifteen: 15, twenty: 20, thirty: 30, a: 1, an: 1,
};

interface ActionPattern { action: ActionName; re: RegExp }

/** Ordered: more specific patterns first. Patterns match the verb phrase. */
const ACTION_PATTERNS: ActionPattern[] = [
  { action: 'high_five', re: /\bhigh[\s-]?fives?\b/ },
  { action: 'handshake', re: /\b(shake (my |our )?hands?|hand ?shake|shake hands)\b/ },
  { action: 'shake_head', re: /\bshake (your )?head\b|\bshake your head\b/ },
  { action: 'look_around', re: /\blook(ing)? (around|about)\b/ },
  { action: 'look_at_me', re: /\blook(ing)? at (me|us)\b/ },
  { action: 'arms_up', re: /\b(raise|put|lift) (your |both )?(arms|hands)( up)?\b|\b(hands|arms) up\b/ },
  { action: 'move_left', re: /\b(move|step|go|slide|walk)( to( the)?)? left\b/ },
  { action: 'move_right', re: /\b(move|step|go|slide|walk)( to( the)?)? right\b/ },
  { action: 'move_forward', re: /\b(move|step|go|walk|come) (forward|closer)\b|\bcome here\b/ },
  { action: 'move_back', re: /\b(move|step|go|walk) (back|backwards|away)\b|\bback up\b/ },
  { action: 'dance', re: /\b(danc(e|es|ing)|boogie|groove|grooving|bust a move|headbang(ing)?|disco)\b/ },
  { action: 'wave', re: /\b(wav(e|es|ing)|say (hi|hello|bye|goodbye))\b/ },
  { action: 'nod', re: /\bnod(s|ding)?\b/ },
  { action: 'spin', re: /\b(spin(ning)?|twirl(ing)?|turn (a)?round|do a (360|three sixty))\b/ },
  { action: 'jump', re: /\b(jump(ing)?|hop(ping)?)\b/ },
  { action: 'point', re: /\bpoint(ing)?\b/ },
  { action: 'bow', re: /\b(bow(ing)?|take a bow)\b/ },
  { action: 'celebrate', re: /\b(celebrat(e|ing)|cheer(ing)?|do a victory)\b/ },
  { action: 'think', re: /\b(thinking pose|look thoughtful|think hard|ponder)\b/ },
  { action: 'clap', re: /\bclap(ping)?\b/ },
];

const DANCE_STYLES = ['robot', 'disco', 'salsa', 'slow', 'fast', 'happy', 'crazy', 'headbang', 'macarena', 'twist'];

/** Phrases that open an imperative directed at the robot. */
const OPENER_RE = new RegExp(
  '^(?:(?:hey|hi|ok|okay|oh|so|um|uh|erm|right|alright|and|then|also|now|please|just|yes|yeah)\\s+)*' +
  '(?:(?:can|could|would|will|wo) you(?: please)?(?: just)?|you can|you could|you should|i want you to|i\'?d like you to|' +
  'i would like you to|i need you to|i wish you would|go ahead and|why don\'?t you|how about you|' +
  'let\'?s|let us|it\'?s time to|time to|feel free to)?\\s*(?:please\\s+)?(?:just\\s+)?',
);

/** Verbs that wrap an action ("start dancing", "do a dance", "give me a wave"). */
const WRAPPER_RE = /^(?:(?:start|begin|keep|continue|carry on|go on|go|try|resume|be)(?: to)?(?: on)?\s+|(?:do|give|show|make|perform|bust)(?: me| us| them)?(?: a| an| the| some| your| little| quick| big| short)*\s+)*/;

const NEGATION_RE = /\b(don'?t|do not|dont|never|no need to|not|shouldn'?t|should not|mustn'?t|won'?t|stop|quit|cease|no more|refrain from|avoid)\b/;
/** "don't stop dancing" / "never stop" means keep going */
const DOUBLE_NEG_RE = /\b(don'?t|do not|dont|never)\s+(stop|quit)\b/;

const CORRECTION_RE = /^(?:no+|nope|nah|actually|sorry|oops|i mean|i meant|wait|rather|scratch that|on second thought|not that|cancel that|never ?mind|forget (it|that)|undo( that)?)\b/;
const CORRECTION_ONLY_RE = /^(?:no+|nope|nah|actually|sorry|oops|wait|scratch that|on second thought|not that|cancel that|never ?mind|forget (it|that)|undo( that)?|no wait|wait no|no no)(?:\s+(?:no|wait|sorry|actually|ginny|please|that|it))*$/;

const STOP_ALL_RE = /^(?:(?:ok|okay|ginny|please|hey|now|alright|right|and)\s+)*(?:stop|halt|freeze|enough|that'?s enough|stop it|stop everything|stop that|cut it out|quit it|cancel everything|stop all)(?:\s+(?:now|please|ginny|it|that|everything|right now))*$/;
const STOP_SPEECH_RE = /\b(be quiet|be silent|shut up|stop talking|stop speaking|hush|shush|quiet please|silence|zip it|pause)\b/;
const STOP_ACTION_RE = /\b(?:stop|quit|cease|halt|end|finish|no more)\s+(?:the\s+|your\s+|that\s+)?/;

const CONDITION_LEAD_RE = /^(?:only\s+)?(if|when|whenever|once|as soon as|after|unless|until)\b\s*(.*)$/;
const CONDITION_TRAIL_RE = /\b(?:only\s+)?(if|when|whenever|once|as soon as|after|unless|until|till)\b\s+(.*)$/;

const DURATION_RE = /\bfor (\d+|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|a|an) (second|seconds|sec|secs|minute|minutes|min)\b/;
const DELAY_RE = /\bin (\d+|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|a|an) (second|seconds|sec|secs|minute|minutes)\b/;
const SUSTAIN_RE = /\b(start|keep|continue|carry on|begin|go on|while|until|all the time|nonstop|non-stop)\b/;

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[“”"]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function toNumber(word: string): number {
  const n = Number(word);
  return Number.isFinite(n) ? n : NUM_WORDS[word] ?? 1;
}

function parseCondition(text: string): Condition {
  const t = text.replace(/^(then|,|\s)+/, '').trim();
  let m = t.match(/\bi say ["']?([a-z0-9' -]+?)["']?(?:\s*,|\s+then|$|\s+(?:you|please|ginny))/) ?? t.match(/\bi say ["']?([a-z0-9'-]+)/);
  if (m) return { type: 'keyword', word: m[1].trim().replace(/\s+(then|you)$/, '') };
  if (/\bi (smile|laugh|look happy|am happy|'m happy)/.test(t)) return { type: 'expression', expression: 'happy' };
  if (/\bi (frown|look sad|am sad|'m sad|cry)/.test(t)) return { type: 'expression', expression: 'sad' };
  if (/\bi (look surprised|am surprised|'m surprised|gasp)/.test(t)) return { type: 'expression', expression: 'surprised' };
  if (/\bi (look angry|am angry|'m angry)/.test(t)) return { type: 'expression', expression: 'angry' };
  if (/\b(someone|somebody|anyone|anybody|a person|another person|my friend|people)( else)? (comes|arrives|joins|appears|walks in|shows up|enters)/.test(t)) return { type: 'face_arrives' };
  if (/\b(i|we) (leave|go away|walk away|am gone|'m gone)/.test(t)) return { type: 'face_leaves' };
  if (/\b(i|we)('m| am| are)? (finish|finished|done|stop talking|am done talking|'m done)/.test(t)) return { type: 'end_of_turn' };
  if (/\b(i|we) clap/.test(t)) return { type: 'clap' };
  m = t.match(/(\d+|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|a|an) (second|seconds|sec|secs|minute|minutes)/);
  if (m && /\b(in|after)\b/.test(t)) return { type: 'timer', seconds: toNumber(m[1]) * (m[2].startsWith('min') ? 60 : 1) };
  return { type: 'unsupported', text: t };
}

/** Remove a wake word + filler at the start of a clause. */
function stripAddress(clause: string): string {
  return clause
    .replace(/^(?:(?:hey|hi|ok|okay|oh|so|um|uh|right|alright|and|now|yo)\s+)*/, '')
    .replace(new RegExp('^' + WAKE_RE.source + '\\s*,?\\s*'), '')
    .replace(new RegExp('\\s*,?\\s*' + WAKE_RE.source + '\\s*$'), '')
    .trim();
}

/**
 * Is this clause an imperative directed at the robot that has the action as
 * its main verb? We strip polite openers and wrapper verbs and require the
 * action to start within the first couple of words of what remains.
 */
function findImperativeAction(clause: string): { action: ActionName; index: number; negated: boolean } | null {
  let c = stripAddress(clause);
  let negated = false;

  // negation prefix (keeps track but continues parsing)
  const doubleNeg = DOUBLE_NEG_RE.test(c);
  const negLead = c.match(/^(?:(?:please|ginny|and|but|so|just)\s+)*(?:(?:can you|could you|would you|will you|you should|i want you to|i'?d like you to|please)\s+)?(don'?t|do not|dont|never|no need to|not|stop|quit|you shouldn'?t|you should not|i don'?t want you to|i do not want you to|no more|please don'?t|let'?s not|avoid|refrain from)\b\s*/);
  if (negLead && !doubleNeg) {
    negated = true;
    c = c.slice(negLead[0].length);
  } else if (doubleNeg) {
    c = c.replace(DOUBLE_NEG_RE, 'keep');
  }

  c = c.replace(OPENER_RE, '');
  // "can you not dance" / "would you please not dance"
  const innerNeg = c.match(/^(?:not|never)\s+/);
  if (innerNeg) { negated = true; c = c.slice(innerNeg[0].length); }
  c = c.replace(WRAPPER_RE, '');
  // allow a few adjectives between wrapper and action noun: "do a little robot dance"
  for (const p of ACTION_PATTERNS) {
    const m = c.match(p.re);
    if (!m || m.index === undefined) continue;
    const before = c.slice(0, m.index).trim();
    const words = before ? before.split(' ') : [];
    // reject descriptive sentences: "i was dancing", "my friend dances", "we danced"
    if (/^(i|we|he|she|they|it|my|our|his|her|their|the|this|that|there|people|everyone|somebody|someone)\b/.test(before)) return null;
    if (/\b(was|were|is|are|am|had|has|have|did|went|used to|like|likes|love|loves|enjoy|enjoys)\s*$/.test(before)) return null;
    if (words.length > 3) continue;
    // "for me", "for us" etc are fine. reject e.g. "the dance club"
    if (p.action === 'dance' && /\b(club|class|floor|party|teacher|lessons?|studio|music|competition)\b/.test(c.slice(m.index, m.index + m[0].length + 12))) continue;
    return { action: p.action, index: m.index, negated };
  }
  return null;
}

function extractParams(action: ActionName, clause: string): ActionParams {
  const params: ActionParams = {};
  if (action === 'dance') {
    for (const s of DANCE_STYLES) if (new RegExp(`\\b${s}`).test(clause)) { params.style = s; break; }
    if (/headbang/.test(clause)) params.style = 'headbang';
  }
  const d = clause.match(DURATION_RE);
  if (d) params.duration = toNumber(d[1]) * (d[2].startsWith('min') ? 60 : 1);
  else if (SUSTAIN_RE.test(clause) && (action === 'dance' || action === 'clap' || action === 'look_around' || action === 'spin' || action === 'nod' || action === 'jump')) params.duration = Infinity;
  return params;
}

/** Split into sentences and then clauses, keeping offsets into the normalised text. */
interface Segment { text: string; end: number; sentence: number }

function segment(norm: string): Segment[] {
  const out: Segment[] = [];
  const sentRe = /[^.!?]+[.!?]*/g;
  let sm: RegExpExecArray | null;
  let sIdx = 0;
  while ((sm = sentRe.exec(norm))) {
    const sentence = sm[0];
    const base = sm.index;
    // split on commas, semicolons and coordinating conjunctions, but not on
    // conditional markers (handled later at sentence level).
    const clauseRe = /[^,;]+|[,;]/g;
    let cm: RegExpExecArray | null;
    const parts: { text: string; start: number }[] = [];
    while ((cm = clauseRe.exec(sentence))) {
      if (cm[0] === ',' || cm[0] === ';') continue;
      // further split on " and then ", " then ", " and ", " but ", " while ", " instead "
      const sub = cm[0];
      const subRe = /\s+(?:and then|and also|then|and|but|while|plus|after that|or rather)\s+/g;
      let last = 0;
      let mm: RegExpExecArray | null;
      while ((mm = subRe.exec(sub))) {
        parts.push({ text: sub.slice(last, mm.index), start: cm.index + last });
        // keep "while"/"and" marker text on the next clause for context
        last = mm.index + mm[0].length;
        if (/while/.test(mm[0])) parts.push({ text: 'while ' + sub.slice(last), start: cm.index + mm.index });
        if (/while/.test(mm[0])) { last = sub.length; break; }
      }
      if (last < sub.length) parts.push({ text: sub.slice(last), start: cm.index + last });
    }
    for (const p of parts) {
      const t = p.text.replace(/[.!?]+$/, '').trim();
      if (t) out.push({ text: t, end: base + p.start + p.text.length, sentence: sIdx });
    }
    sIdx++;
  }
  return out;
}

/** Pure parse of a (possibly partial) utterance. */
export function parseUtterance(raw: string): ParseResult {
  const normalized = normalize(raw);
  const addressed = WAKE_RE.test(normalized);
  const segs = segment(normalized);
  const items: ParsedItem[] = [];

  // pending leading condition ("if i smile, wave"): applies to the next command in the sentence
  let pendingLead: { cond: Condition; kind: string; sentence: number } | null = null;

  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    let clause = stripAddress(seg.text);
    if (!clause) continue;
    if (pendingLead && pendingLead.sentence !== seg.sentence) pendingLead = null;

    // --- stop / silence (highest priority, never held back) ---
    if (STOP_ALL_RE.test(clause)) {
      items.push({ kind: 'stop', target: 'all', end: seg.end, text: clause });
      continue;
    }
    if (STOP_SPEECH_RE.test(clause) && !/\b(don'?t|do not)\b/.test(clause)) {
      items.push({ kind: 'stop', target: 'speech', end: seg.end, text: clause });
      continue;
    }

    // --- correction markers ---
    const corr = clause.match(CORRECTION_RE);
    if (corr) {
      if (CORRECTION_ONLY_RE.test(clause)) {
        items.push({ kind: 'correction', end: seg.end, text: clause });
        continue;
      }
      // "no, wave instead" -> correction + new command
      items.push({ kind: 'correction', end: seg.end, text: corr[0] });
      clause = clause.slice(corr[0].length).replace(/^[\s,]+/, '');
      clause = stripAddress(clause);
    }
    if (/\binstead\b/.test(clause) && !corr) {
      items.push({ kind: 'correction', end: seg.end, text: 'instead' });
    }
    clause = clause.replace(/\s*\binstead\b\s*/g, ' ').trim();

    // --- leading conditional clause: "if i smile" (command may be in this clause or the next) ---
    const lead = clause.match(CONDITION_LEAD_RE);
    if (lead) {
      const marker = lead[1];
      const rest = lead[2];
      // "if i say banana then dance" in a single clause
      const thenSplit = rest.split(/\s+then\s+|\s*,\s*/);
      const condText = thenSplit[0];
      const cmdText = thenSplit.slice(1).join(' ');
      const cond = parseCondition(condText);
      if (cmdText) {
        const cmd = buildCommand(cmdText, seg.end);
        if (cmd) {
          applyCondition(cmd, marker, cond);
          items.push(cmd);
          continue;
        }
      }
      pendingLead = { cond, kind: marker, sentence: seg.sentence };
      continue;
    }

    // --- stop a specific action: "stop dancing" ---
    const stopAct = clause.match(STOP_ACTION_RE);
    if (stopAct && !DOUBLE_NEG_RE.test(clause)) {
      const restAfter = clause.slice((stopAct.index ?? 0) + stopAct[0].length);
      const target = ACTION_PATTERNS.find((p) => p.re.test(restAfter));
      if (target) {
        items.push({ kind: 'stop', target: target.action, end: seg.end, text: clause });
        continue;
      }
    }

    // --- command, possibly with trailing condition: "wave if i smile" ---
    let condPart: { marker: string; cond: Condition } | null = null;
    const trail = clause.match(CONDITION_TRAIL_RE);
    let cmdClause = clause;
    if (trail && trail.index !== undefined && trail.index > 0) {
      condPart = { marker: trail[1], cond: parseCondition(trail[2]) };
      cmdClause = clause.slice(0, trail.index).trim();
    }
    const cmd = buildCommand(cmdClause, seg.end, clause);
    if (!cmd) continue;
    // delays: "wave in 5 seconds"
    const delay = clause.match(DELAY_RE);
    if (delay && !condPart) cmd.condition = { type: 'timer', seconds: toNumber(delay[1]) * (delay[2].startsWith('min') ? 60 : 1) };
    if (condPart) applyCondition(cmd, condPart.marker, condPart.cond);
    else if (pendingLead) { applyCondition(cmd, pendingLead.kind, pendingLead.cond); pendingLead = null; }
    items.push(cmd);
  }

  // corrections retract the preceding command in the same utterance
  for (let i = 0; i < items.length; i++) {
    if (items[i].kind !== 'correction') continue;
    for (let j = i - 1; j >= 0; j--) {
      const prev = items[j];
      if (prev.kind === 'action' && !prev.corrected) { prev.corrected = true; break; }
    }
  }

  return { normalized, addressed, items };
}

function applyCondition(cmd: ParsedCommand, marker: string, cond: Condition) {
  if (marker === 'unless' || marker === 'until' || marker === 'till') {
    cmd.stopCondition = cond;
    if (cmd.params.duration === undefined) cmd.params.duration = Infinity;
  } else {
    cmd.condition = cond;
  }
}

function buildCommand(cmdClause: string, end: number, fullClause = cmdClause): ParsedCommand | null {
  const found = findImperativeAction(cmdClause);
  if (!found) return null;
  const pat = ACTION_PATTERNS.find((p) => p.action === found.action)!;
  const m = fullClause.match(pat.re);
  const tailText = m && m.index !== undefined ? fullClause.slice(m.index + m[0].length).trim() : '';
  return {
    tail: tailText ? tailText.split(' ') : [],
    kind: 'action',
    action: found.action,
    params: extractParams(found.action, fullClause),
    negated: found.negated,
    end,
    text: cmdClause,
    corrected: false,
  };
}

// ---------------------------------------------------------------------------
// Incremental tracker (stateful, time-injected for testability)
// ---------------------------------------------------------------------------

export type IntentEvent =
  | { type: 'start'; id: string; action: ActionName; params: ActionParams; speculative: boolean; stopCondition?: Condition; text: string }
  | { type: 'cancel'; id: string; action: ActionName; reason: 'negated' | 'corrected' | 'retracted' | 'conditional' }
  | { type: 'stop'; target: 'all' | 'speech' | ActionName; text: string }
  | { type: 'cancel_last'; reason: 'corrected' }
  | { type: 'conditional'; id: string; action: ActionName; params: ActionParams; condition: Condition; text: string }
  | { type: 'conditional_cancel'; id: string }
  | { type: 'update'; id: string; action: ActionName; params: ActionParams; stopCondition?: Condition };

export interface TrackerOptions {
  /** hold an action at the very end of a partial this long waiting for a trailing "if"/"not" (ms) */
  commitHoldMs: number;
  /** require the wake word or an engaged conversation to act */
  requireAddress: boolean;
}

export const DEFAULT_TRACKER_OPTIONS: TrackerOptions = { commitHoldMs: 250, requireAddress: true };

interface Started { id: string; action: ActionName; at: number }

/**
 * Turns successive partial transcripts of one utterance into intent events.
 * Create one tracker per utterance; call `update(text, now)` on every partial
 * and `tick(now)` periodically (for commit holds), `finalize(text, now)` at the end.
 */
export class IncrementalIntentTracker {
  private started = new Map<string, Started>();
  private conditionals = new Map<string, string>();
  private stopsSeen = 0;
  private correctionsSeen = 0;
  private held = new Map<string, ParsedCommand>();
  private lastText = '';
  private lastChangeAt = 0;
  private startedSig = new Map<string, string>();
  private lastParse: ParseResult | null = null;
  private opts: TrackerOptions;

  constructor(opts: Partial<TrackerOptions> = {}, private engaged: () => boolean = () => false) {
    this.opts = { ...DEFAULT_TRACKER_OPTIONS, ...opts };
  }

  get parse(): ParseResult | null { return this.lastParse; }

  update(text: string, now: number, final = false): IntentEvent[] {
    const parsed = parseUtterance(text);
    this.lastParse = parsed;
    if (parsed.normalized !== this.lastText) { this.lastText = parsed.normalized; this.lastChangeAt = now; }
    const events: IntentEvent[] = [];
    const addressed = parsed.addressed || this.engaged() || !this.opts.requireAddress;

    // stops and corrections fire immediately, once each
    const stops = parsed.items.filter((i): i is ParsedStop => i.kind === 'stop');
    for (let k = this.stopsSeen; k < stops.length; k++) {
      // a bare "stop" in an unaddressed utterance still counts: safety first
      events.push({ type: 'stop', target: stops[k].target, text: stops[k].text });
    }
    this.stopsSeen = Math.max(this.stopsSeen, stops.length);

    const corrections = parsed.items.filter((i) => i.kind === 'correction');
    const actionsBeforeFirstCorrection = (idx: number) => {
      const pos = parsed.items.indexOf(corrections[idx]);
      return parsed.items.slice(0, pos).some((i) => i.kind === 'action');
    };
    for (let k = this.correctionsSeen; k < corrections.length; k++) {
      // a correction with no command before it in this utterance cancels the
      // most recent action of the previous utterance
      if (!actionsBeforeFirstCorrection(k)) events.push({ type: 'cancel_last', reason: 'corrected' });
    }
    this.correctionsSeen = Math.max(this.correctionsSeen, corrections.length);

    // desired action set
    const counts = new Map<string, number>();
    const desired = new Map<string, ParsedCommand>();
    const desiredConditional = new Map<string, ParsedCommand>();
    const cancelReasons = new Map<string, 'negated' | 'corrected' | 'conditional'>();
    for (const item of parsed.items) {
      if (item.kind !== 'action') continue;
      const n = (counts.get(item.action) ?? 0) + 1;
      counts.set(item.action, n);
      const id = `${item.action}#${n}`;
      if (item.negated) { cancelReasons.set(id, 'negated'); continue; }
      if (item.corrected) { cancelReasons.set(id, 'corrected'); continue; }
      if (!addressed) continue;
      if (item.condition) { desiredConditional.set(id, item); cancelReasons.set(id, 'conditional'); continue; }
      desired.set(id, item);
    }

    // cancel started actions that are no longer desired
    for (const [id, s] of this.started) {
      if (!desired.has(id)) {
        events.push({ type: 'cancel', id, action: s.action, reason: cancelReasons.get(id) ?? 'retracted' });
        this.started.delete(id);
        this.startedSig.delete(id);
      } else {
        // parameters may be refined by later words ("dance ... for 10 seconds")
        const cmd = desired.get(id)!;
        const sig = commandSig(cmd);
        if (sig !== this.startedSig.get(id)) {
          this.startedSig.set(id, sig);
          events.push({ type: 'update', id, action: cmd.action, params: cmd.params, stopCondition: cmd.stopCondition });
        }
      }
    }
    for (const id of [...this.held.keys()]) if (!desired.has(id)) this.held.delete(id);

    // start new desired actions (with a short hold if they are the last thing said)
    for (const [id, cmd] of desired) {
      if (this.started.has(id)) continue;
      const atEnd = cmd.end >= parsed.normalized.length - 1;
      if (!final && atEnd && this.opts.commitHoldMs > 0 && !tailIsNarration(cmd.tail)) {
        this.held.set(id, cmd);
        continue;
      }
      this.held.delete(id);
      events.push(this.startEvent(id, cmd, now, !final));
    }
    events.push(...this.tick(now));

    // conditionals: register / unregister
    for (const [id, cmd] of desiredConditional) {
      if (this.conditionals.has(id)) continue;
      // trailing conditionals may still be growing ("if i say ban..."): only register at final
      if (!final && cmd.end >= parsed.normalized.length - 1) continue;
      this.conditionals.set(id, JSON.stringify(cmd.condition));
      events.push({ type: 'conditional', id, action: cmd.action, params: cmd.params, condition: cmd.condition!, text: cmd.text });
    }
    for (const id of [...this.conditionals.keys()]) {
      if (!desiredConditional.has(id)) { events.push({ type: 'conditional_cancel', id }); this.conditionals.delete(id); }
    }
    return events;
  }

  /** Release held commands whose hold window expired. */
  tick(now: number): IntentEvent[] {
    const out: IntentEvent[] = [];
    if (now - this.lastChangeAt < this.opts.commitHoldMs) return out;
    for (const [id, cmd] of this.held) {
      this.held.delete(id);
      out.push(this.startEvent(id, cmd, now, true));
    }
    return out;
  }

  finalize(text: string, now: number): IntentEvent[] {
    return this.update(text, now, true);
  }

  private startEvent(id: string, cmd: ParsedCommand, now: number, speculative: boolean): IntentEvent {
    this.started.set(id, { id, action: cmd.action, at: now });
    this.startedSig.set(id, commandSig(cmd));
    return { type: 'start', id, action: cmd.action, params: cmd.params, speculative, stopCondition: cmd.stopCondition, text: cmd.text };
  }
}

/** Words that may introduce a modifier of the preceding command. */
const MODIFIER_LEAD = new Set(['if', 'when', 'whenever', 'once', 'unless', 'until', 'till', 'as', 'after', 'in', 'for', 'not', 'without', 'only', 'but', 'no', 'slowly', 'quickly', 'again', 'like']);

/**
 * The words after the verb show the user has moved on to something else
 * (e.g. "start dancing i want to tell you..."), so there is no point waiting
 * for a trailing "if"/"not".
 */
function tailIsNarration(tail: string[]): boolean {
  if (tail.length >= 4) return true;
  // a conjunction right after the verb closes the command clause
  if (tail.length >= 1 && ['while', 'and', 'then', 'so', 'because', 'cause', "'cause", 'as'].includes(tail[0]) && tail[0] !== 'as') return true;
  if (tail.length >= 2 && !MODIFIER_LEAD.has(tail[0]) && !['me', 'us', 'please', 'now', 'a', 'the', 'with', 'to', 'at', 'around', 'for'].includes(tail[0])) return true;
  return false;
}

function commandSig(cmd: ParsedCommand): string {
  return JSON.stringify([cmd.params.style, cmd.params.duration === Infinity ? 'inf' : cmd.params.duration, cmd.stopCondition]);
}
