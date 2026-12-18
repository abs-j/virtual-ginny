/**
 * Does memory still work after thousands of messages? ARIS reported under 4 s for retrieval
 * plus reply at 14,000 messages. This hides 20 facts in a long invented history (in memory,
 * nothing is saved) and asks for them in other words. Costs about US$0.01 of embeddings.
 */
import { SocialWorldModel } from '../server/memory.ts';
import { embed } from '../server/openrouter.ts';

const NEEDLES: [string, string, string][] = [
  ['My grandmother taught me to make dumplings with pumpkin.', 'Who showed me how to cook those filled parcels?', 'grandmother'], ['I broke my left wrist falling off a horse.', 'What injury did I have from riding?', 'wrist'],
  ['The password hint for my old diary was the word marmalade.', 'What word was the clue for my journal?', 'marmalade'], ['My flight to Reykjavik was cancelled because of ash.', 'Why did my Iceland trip fall through?', 'ash'],
  ['I proposed to Dana on the Ferris wheel.', 'Where did I ask my partner to marry me?', 'ferris'], ['Our first dog was a whippet called Comet.', 'What breed was my childhood pet?', 'whippet'],
  ['I failed my driving test three times.', 'How many attempts at getting a licence went wrong?', 'three'], ['I am terrified of moths.', 'Which insect scares me?', 'moth'],
  ['My thesis supervisor is Professor Okonkwo.', 'Who is guiding my research degree?', 'okonkwo'], ['I inherited a cello from my uncle.', 'What instrument did I get from a relative?', 'cello'],
  ['I was born during a snowstorm in Quebec.', 'What was the weather like on the day of my birth?', 'snowstorm'], ['My locker number at the pool is 418.', 'Which number do I use at the swimming centre?', '418'],
  ['I swapped coffee for roasted barley tea.', 'What do I drink these days instead of espresso?', 'barley'], ['My sister Ines is training to be a pilot.', 'Who in my family wants to fly planes?', 'ines'],
  ['I won a spelling contest with the word rhododendron.', 'Which word earned me a prize at school?', 'rhododendron'], ['My car is a green 1987 Volvo.', 'What do I drive?', 'volvo'],
  ['I get migraines from fluorescent lights.', 'What triggers my headaches?', 'fluorescent'], ['I once shared a lift with an astronaut.', 'Which unusual person did I meet in an elevator?', 'astronaut'],
  ['I hid the spare key under the blue flowerpot.', 'Where is the extra key to my house?', 'flowerpot'], ['My favourite film is about a lighthouse in Brittany.', 'What movie do I like most?', 'lighthouse'],
];
const A = ['the bus', 'lunch', 'the meeting', 'my laptop', 'the weather', 'a lecture', 'the gym', 'the printer', 'the garden', 'dinner', 'a podcast', 'the train', 'my neighbour', 'the supermarket', 'a spreadsheet', 'the laundry', 'the library', 'a long walk', 'the football match', 'the new café'];
const V = ['was late', 'was better than expected', 'took all morning', 'was quite boring', 'surprised me', 'went fine', 'was cancelled', 'was too loud', 'made me laugh', 'cost too much', 'was crowded', 'needs fixing', 'kept me busy', 'was relaxing', 'could be worse'];
const W = ['on Monday', 'on Tuesday', 'on Wednesday', 'on Thursday', 'on Friday', 'at the weekend', 'this morning', 'last night', 'after work', 'before class', 'again', 'as usual'];
const T = ['', 'Honestly, ', 'You know, ', 'So, '];
const filler = [...T].flatMap((t) => A.flatMap((a) => V.flatMap((v) => W.map((w) => `${t}${a} ${v} ${w}.`))));
// spread the 14,400 combinations so neighbours differ
const N = 14000, texts = Array.from({ length: N }, (_, i) => filler[(i * 7919) % filler.length]);
NEEDLES.forEach(([f], i) => { texts[Math.floor(((i + 0.5) / NEEDLES.length) * 900)] = f; }); // all facts are old

const vec = new Map<string, Float32Array>();
const uniq = [...new Set(texts)], batches = Array.from({ length: Math.ceil(uniq.length / 500) }, (_, i) => uniq.slice(i * 500, (i + 1) * 500));
await Promise.all(Array.from({ length: 6 }, async () => { for (let b; (b = batches.shift());) (await embed(b)).forEach((e, i) => vec.set(b![i], e)); }));
let failed = 0;
for (const n of [1000, N]) {
  const m = new SocialWorldModel(':memory:', embed), p = m.createPerson('Robin');
  const ins = m.db.prepare('INSERT INTO messages (id, person_id, session_id, role, text, created_at, seq, embedding) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  m.db.exec('BEGIN');
  for (let i = 0; i < n; i++) { const e = vec.get(texts[i])!; ins.run(`m${i}`, p.id, `s${Math.floor(i / 40)}`, 'user', texts[i], new Date(Date.now() - (N - i) * 60000).toISOString(), i + 1, new Uint8Array(e.buffer, e.byteOffset, e.byteLength)); }
  m.db.exec('COMMIT');
  await embed(NEEDLES.map(([, q]) => q)); // network time is measured elsewhere: this is the search itself
  const ms: number[] = [], miss: string[] = [];
  for (const [, q, key] of NEEDLES) { const t = performance.now(); const r = await m.retrieve(p.id, q); ms.push(performance.now() - t); if (!r.episodes.some((e) => e.text.toLowerCase().includes(key))) miss.push(q); }
  ms.sort((a, b) => a - b);
  const ok = NEEDLES.length - miss.length;
  console.log(`${ok >= 18 && ms[10] < 150 ? 'PASS' : 'FAIL'}  ${n} messages: found ${ok}/${NEEDLES.length}, search median ${ms[10].toFixed(0)} ms, slowest ${ms.at(-1)!.toFixed(0)} ms ${miss.length ? '| missed: ' + miss.join(' / ') : ''}`);
  if (ok < 18 || ms[10] >= 150) failed++;
}
process.exit(failed ? 1 : 0);
