/**
 * Turn-taking heuristics on (partial) transcripts. Pure and unit-tested.
 */

const DANGLING = new Set(('a an the my your his her our their its this these and but or so because if when while that which who whose with without of to for from in on at by about into than as '
  + 'is are was were am be been i we they he she im i\'m we\'re they\'re he\'s she\'s it\'s there\'s um uh er erm hmm like well maybe actually basically just very really quite').split(/\s+/));

/** Verbs and prepositions that are often a complete ending, so they never count as dangling. */
const COMPLETE_ENDINGS = /\b(what (is|was|are) (this|that|these)|look at (this|that|these|her)|like (this|that|these|her)|who (am i|is (she|he|this|that))|how (are|is) (they|he|she)|(what|who) (it|this|that|he|she) (is|was)|(where|who|what|how) (i am|we are|they are|you are)|i (really|just) (am|was|do)|thinking about|talking about|(looking|listening) (at|to)|(this|that) (on|in)|come (on|in)|(do|did|know|see|want|try|love|like|about|is|was) (this|that|these|her)|so|as well|very well|(oh|not) really)$/;

/**
 * Does the transcript stop mid-thought ("I went to the", "because", "um")?
 * Then GINNY waits longer before taking the turn instead of cutting in.
 */
export function looksUnfinished(text: string): boolean {
  const raw = text.trim();
  if (!raw) return false;
  if (/[.!?]$/.test(raw)) return false;
  if (/[,;:-]$/.test(raw)) return true;
  const t = raw.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = t.split(' ');
  const last = words[words.length - 1];
  if (words.length < 2) return /^(um|uh|er|erm|and|but|because|so)$/.test(last);
  if (!DANGLING.has(last)) return false;
  return !COMPLETE_ENDINGS.test(t);
}

/**
 * Words that clearly claim the floor while GINNY is talking. Anything else only
 * pauses her until it is known whether it was meant for her.
 */
export function claimsFloor(text: string): boolean {
  return /\b(stop|wait|hold on|hang on|pause|quiet|shut up|enough|never ?mind|excuse me|ginny|jenny|genie|jinny)\b/.test(text.toLowerCase())
    || /^\W*(no|actually|sorry|but)\b/i.test(text);
}

/**
 * Split off the next piece of text to synthesise, or null if more text is needed.
 * The opening piece is cut at the first clause so speech starts sooner; later
 * pieces are longer because natural intonation needs context.
 */
export function nextSpeechChunk(buffer: string, opening: boolean): { chunk: string; rest: string } | null {
  if (opening) {
    const m = buffer.match(/^\s*(.{2,}?[.!?…]+["')]*|.{14,}?[,;:–])\s+/s);
    return m ? { chunk: m[1].trim(), rest: buffer.slice(m[0].length) } : null;
  }
  const re = /[.!?…]+["')]*\s+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(buffer))) {
    const end = m.index + m[0].length;
    if (end >= 60) return { chunk: buffer.slice(0, end).trim(), rest: buffer.slice(end) };
  }
  if (buffer.length > 220) {
    const cut = buffer.lastIndexOf(', ');
    if (cut > 60) return { chunk: buffer.slice(0, cut + 1).trim(), rest: buffer.slice(cut + 2) };
  }
  return null;
}

/**
 * Speech recognisers rarely know the name GINNY and write a common one instead
 * (Chrome: "Jimmy"). Put it right, but only where someone is being called:
 * "Jimmy, what time is it" yes, "Jimmy is my brother" no. While the words are still
 * arriving a bare "Jimmy" is left alone, because the next word decides.
 */
export function fixName(text: string, final: boolean): string {
  const m = text.match(/^(\s*(?:(?:hey|hi|hello|ok|okay|so|um|uh|oh|and|thanks|thank you|good morning|good night)[\s,]+)*)(jimmy|jimi|jimmie|jeannie|jinnie|jinni|gini|jimny|jini|chinny|jeanne|jenna)\b(?!['’])[\s,]*(.*)$/is);
  if (!m) return text;
  const [, lead, , rest] = m;
  if (!rest.trim()) return final ? `${lead}Ginny` : text;
  // talking about a person of that name
  if (/^(and|or|is|isn|was|wasn|has|had|hasn|says|said|told|went|goes|got|gets|came|comes|likes|loves|hates|wants|wanted|thinks|thought|knows|knew|works|worked|lives|lived|plays|played|studies|made|makes|took|takes|asked|asks|will|won|would|doesn|didn|does|did|from|who|also|just)\b/i.test(rest)) return text;
  // "Ginny, stop" comes out as "Jimmy stock"
  return `${lead}Ginny ${/^(stock|stopped|stuck|stops)\W*$/i.test(rest) ? 'stop' : rest}`;
}

/**
 * Answer to "is that you, Lin?". Faces of different people can look the same to the
 * recogniser, so a name suggested by a face counts only once the person agrees.
 */
export function identityAnswer(text: string, name: string): 'yes' | 'no' | null {
  const t = text.toLowerCase().replace(/[’]/g, "'").replace(/[^a-z' ]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^((hey|hi|hello|oh|um|uh|ginny) )+/, '');
  const n = name.toLowerCase().split(/\s+/)[0].replace(/[^a-z']/g, '');
  if (/^(no|nope|nah|wrong|not really)\b/.test(t) || /\b(not me|wrong person|someone else|never met|don't know you|you don't know me)\b/.test(t) || new RegExp(`\\b(not|isn't|ain't) ${n}\\b`).test(t)) return 'no';
  if (new RegExp(`\\b(i'm|i am|it's|it is|this is|name is|name's) ${n}\\b`).test(t)) return 'yes';
  // gives another name instead
  if (/\b(my name is|my name's|call me|i'm called)\b/.test(t)) return 'no';
  if (/^(yes|yeah|yep|yup|yea|correct|right|exactly|of course|sure|indeed|absolutely|that's right|it is|it's me|that's me|the one and only)\b/.test(t) || /\b(it's|that's|it is) me\b/.test(t)) return 'yes';
  return null;
}
