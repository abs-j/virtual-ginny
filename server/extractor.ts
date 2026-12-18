/**
 * Social knowledge extraction, run asynchronously after each user turn.
 *
 * ARIS ran two LLM modules (relationship_checker, attribute_finder) in
 * background threads and executed LLM-written Cypher. Here one structured
 * JSON call extracts names, relationships and facts, and the result is applied
 * with parameterised SQL. A rule-based extractor runs first so the common
 * patterns work with no API key and no latency.
 */
import { canChat, chat, modelFor } from './openrouter.ts';
import type { SocialWorldModel } from './memory.ts';

export interface Extraction {
  selfName?: string | null;
  relationships: { name: string; relation: string }[];
  facts: { category: 'preference' | 'occupation' | 'interest' | 'life_event' | 'attribute'; text: string }[];
  /** harmless things the speaker said about someone else, for when that person turns up */
  others?: { name: string; text: string }[];
  /** ids of stored facts this utterance makes untrue */
  outdated?: string[];
}

const REL_WORDS = 'friend|best friend|boyfriend|girlfriend|partner|husband|wife|mother|mom|mum|father|dad|brother|sister|son|daughter|cousin|uncle|aunt|grandmother|grandma|grandfather|grandpa|colleague|coworker|classmate|roommate|flatmate|housemate|supervisor|boss|manager|teacher|lecturer|professor|tutor|student|mentor|neighbour|neighbor|teammate|lab mate|labmate';
const NAME = "([A-Za-z][a-z'-]+)";
const NOT_NAMES = new Set(['she', 'he', 'they', 'her', 'him', 'them', 'it', 'there', 'here', 'very', 'really', 'so', 'not', 'a', 'an', 'the', 'my', 'your', 'tired', 'fine', 'good', 'great', 'okay', 'ok', 'sorry', 'back', 'happy', 'sad', 'busy', 'going', 'just', 'also', 'from', 'at', 'in', 'doing', 'still', 'is', 'was', 'and', 'who', 'has', 'had', 'said', 'says', 'told', 'went', 'came', 'will', 'would', 'can', 'could', 'took', 'gave', 'made', 'got', 'loves', 'likes', 'thinks', 'were', 'are', 'did', 'does', 'i', 'me', 'we', 'us', 'you', 'everyone', 'nobody', 'someone']);

function cleanName(n: string | undefined | null): string | null {
  if (!n) return null;
  const first = n.trim().split(/\s+/)[0].toLowerCase();
  if (NOT_NAMES.has(first) || first.length < 2) return null;
  return n.trim();
}

function normRel(r: string): string {
  const x = r.toLowerCase();
  const map: Record<string, string> = { mom: 'mother', mum: 'mother', dad: 'father', grandma: 'grandmother', grandpa: 'grandfather', coworker: 'colleague', 'lab mate': 'labmate', neighbor: 'neighbour', boss: 'supervisor' };
  return (map[x] ?? x).toUpperCase().replace(/\s+/g, '_');
}

/** Fast deterministic extraction for the most common patterns. */
export function ruleExtract(text: string): Extraction {
  const out: Extraction = { relationships: [], facts: [] };
  const t = text.replace(/\s+/g, ' ').trim();
  let m = t.match(new RegExp(`\\b(?:my name is|my name's|call me|i am called|i'm called|this is) ${NAME}`, 'i'));
  if (!m) m = t.match(new RegExp(`^(?:hi|hello|hey)?[, ]*(?:ginny[, ]*)?(?:i am|i'm) ${NAME}(?:[.,!]|$)`, 'i'));
  if (m) out.selfName = cleanName(m[1]);

  const relRe1 = new RegExp(`\\b${NAME} is my (${REL_WORDS})\\b`, 'gi');
  for (const r of t.matchAll(relRe1)) { const n = cleanName(r[1]); if (n) out.relationships.push({ name: n, relation: normRel(r[2]) }); }
  const relRe2 = new RegExp(`\\bmy (${REL_WORDS})(?:'s name is|,? (?:is )?(?:called|named)|,?) ${NAME}`, 'gi');
  for (const r of t.matchAll(relRe2)) { const n = cleanName(r[2]); if (n) out.relationships.push({ name: n, relation: normRel(r[1]) }); }
  const relRe3 = new RegExp(`\\b(?:a|my) (${REL_WORDS}) (?:named|called) ${NAME}`, 'gi');
  for (const r of t.matchAll(relRe3)) { const n = cleanName(r[2]); if (n && !out.relationships.some((x) => x.name === n)) out.relationships.push({ name: n, relation: normRel(r[1]) }); }

  for (const f of t.matchAll(/\bi (?:really )?(love|like|enjoy|adore|hate|dislike|prefer) ([^.,!?]{3,60})/gi)) {
    if (/\b(you|to dance|that)\b/i.test(f[2]) && f[2].length < 8) continue;
    out.facts.push({ category: 'preference', text: `${/hate|dislike/i.test(f[1]) ? 'Dislikes' : 'Likes'} ${f[2].trim()}` });
  }
  m = t.match(/\bi(?:'m| am) (?:a |an )?((?:phd |masters? |undergrad(?:uate)? |first[- ]year |second[- ]year |third[- ]year |final[- ]year )?(?:student|researcher|engineer|developer|teacher|lecturer|nurse|doctor|designer|scientist)[^.,!?]{0,40})/i);
  if (m) out.facts.push({ category: 'occupation', text: `Is a ${m[1].trim()}` });
  m = t.match(/\bi (?:study|am studying|'m studying|major in|am majoring in|'m majoring in) ([^.,!?]{3,50})/i);
  if (m) out.facts.push({ category: 'occupation', text: `Studies ${m[1].trim()}` });
  m = t.match(/\bi work (?:at|for|as) ([^.,!?]{3,50})/i);
  if (m) out.facts.push({ category: 'occupation', text: `Works ${m[0].slice(7).trim()}` });
  m = t.match(/\bmy favou?rite ([a-z ]{3,20}) is ([^.,!?]{2,40})/i);
  if (m) out.facts.push({ category: 'preference', text: `Favourite ${m[1].trim()} is ${m[2].trim()}` });
  return out;
}

const SYSTEM = `You extract durable social knowledge about the SPEAKER from one utterance said to a social robot named GINNY.
Return JSON only: {"selfName": string|null, "relationships": [{"name": string, "relation": string}], "facts": [{"category": "preference"|"occupation"|"interest"|"life_event"|"attribute", "text": string}]}
Rules:
- selfName: only if the speaker states their own name.
- relationships: only when a NAMED person is related to the speaker ("Sam is my friend" -> {"name":"Sam","relation":"FRIEND"}). Saying they know someone personally ("I know Aryan and Jimmy") makes each an ACQUAINTANCE; knowing of a celebrity, character or brand does not. Relation in UPPER_SNAKE_CASE from the other person's role (MOTHER, FRIEND, SUPERVISOR, CLASSMATE...). Never use pronouns or roles as names. No name -> no relationship.
- facts: short third-person statements worth remembering across sessions (preferences, studies, job, interests, notable events like "Had an exam on robotics today"). Skip small talk, commands to the robot and transient states.
- Use GINNY's previous line only to understand short answers ("Yes, two cats" after "Do you have pets?" -> "Has two cats"). Extract only what the speaker said or confirmed.
- others: friendly facts about a NAMED other person that they would be happy to hear repeated ("Tomas loves falconry" -> {"name":"Tomas","text":"Loves falconry"}): hobbies, job, studies, talents. GINNY may tell that person. Never include complaints, opinions about them, secrets, surprises, or anything about health, money, love life, conflict or private trouble.
- KNOWN lists numbered facts already stored. Do not repeat them. If the speaker now contradicts or updates one, put its number in "outdated" and add the new fact.
- If nothing, return empty arrays. Include "outdated": number[] and "others": [{"name": string, "text": string}] in the JSON.`;

export async function llmExtract(text: string, known: { id: string; text: string }[] = [], previous?: string, signal?: AbortSignal): Promise<Extraction | null> {
  if (!canChat()) return null;
  const user = [
    known.length ? `KNOWN:\n${known.map((f, i) => `${i + 1}. ${f.text}`).join('\n')}` : '',
    previous ? `GINNY's previous line: ${previous}` : '',
    `SPEAKER: ${text}`,
  ].filter(Boolean).join('\n\n');
  const raw = await chat([{ role: 'system', content: SYSTEM }, { role: 'user', content: user }], { model: modelFor('extract'), json: true, maxTokens: 600, temperature: 0, signal });
  try {
    const j = JSON.parse(raw.replace(/^```(json)?|```$/g, '').trim());
    return {
      selfName: cleanName(j.selfName),
      relationships: Array.isArray(j.relationships) ? j.relationships.filter((r: any) => r?.name && r?.relation && cleanName(r.name)) : [],
      facts: Array.isArray(j.facts) ? j.facts.filter((f: any) => f?.text).slice(0, 6) : [],
      others: Array.isArray(j.others) ? j.others.filter((o: any) => cleanName(o?.name) && typeof o?.text === 'string' && o.text.trim()).slice(0, 4) : [],
      outdated: Array.isArray(j.outdated) ? j.outdated.map((n: unknown) => known[Number(n) - 1]?.id).filter(Boolean) : [],
    };
  } catch {
    return null;
  }
}

export interface ApplyResult { personId: string; renamed?: string; merged?: boolean; relationships: string[]; facts: string[]; source: 'rules' | 'llm' | 'rules+llm' }

export async function extractAndApply(swm: SocialWorldModel, personId: string, text: string, useLlm = true, previous?: string): Promise<ApplyResult> {
  const rules = ruleExtract(text);
  let llm: Extraction | null = null;
  if (useLlm) {
    try { llm = await llmExtract(text, swm.factsOf(personId).slice(-60), previous); } catch (e) { console.warn(`learning from what was said failed: ${(e as Error).message.slice(0, 200)}`); }
  }
  const merged: Extraction = {
    selfName: llm?.selfName ?? rules.selfName ?? null,
    relationships: [...rules.relationships, ...(llm?.relationships ?? [])],
    facts: llm ? llm.facts : rules.facts,
  };
  const result: ApplyResult = { personId, relationships: [], facts: [], source: llm ? (rules.relationships.length || rules.selfName ? 'rules+llm' : 'llm') : 'rules' };
  if (merged.selfName) {
    const r = swm.setName(personId, merged.selfName);
    result.personId = r.id;
    result.renamed = merged.selfName;
    result.merged = r.merged;
  }
  const seen = new Set<string>();
  for (const rel of merged.relationships) {
    const key = `${rel.name.toLowerCase()}|${normRel(rel.relation)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    swm.addRelationship(result.personId, rel.name, normRel(rel.relation), text);
    result.relationships.push(`${rel.name} is ${normRel(rel.relation)}`);
  }
  // drop superseded facts only when something replaces them
  if (llm?.outdated?.length && merged.facts.length) for (const id of llm.outdated) swm.deleteFact(id);
  for (const f of merged.facts) {
    const added = await swm.addFact(result.personId, f.category, f.text);
    if (added) result.facts.push(added.text);
  }
  // Second-hand knowledge: lets GINNY greet a newcomer with "Amara told me you love falconry".
  const teller = swm.getPerson(result.personId)?.name;
  for (const o of llm?.others ?? []) {
    const other = swm.findByName(o.name);
    if (other && other.id !== result.personId) await swm.addFact(other.id, 'attribute', `${o.text.trim().replace(/\.$/, '').slice(0, 200)} (${teller ? `${teller} said so` : 'someone said so'})`);
  }
  return result;
}
