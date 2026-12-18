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
