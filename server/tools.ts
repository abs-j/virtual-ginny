/**
 * Tools GINNY can use while she talks.
 *
 * Replies are often generated speculatively, before the person has finished
 * speaking, and may be thrown away. So tools with side effects are only
 * *forwarded* here: the browser applies them once it commits to the reply.
 * Read-only tools run on the server straight away.
 */
import { chatStream, config, modelFor, searchWeb, type ToolCall } from './openrouter.ts';
import { isPlanModel } from './chatgpt.ts';
import type { SocialWorldModel } from './memory.ts';
import { JOINT_LIMITS, cleanKeyframes } from '../src/shared/movement.ts';

const WEB_SEARCH = { type: 'openrouter:web_search', parameters: { engine: 'exa', max_results: 3, max_uses: 2 } };
const JOINT_GUIDE = `Joints and ranges: ${Object.entries(JOINT_LIMITS).map(([j, [lo, hi]]) => `${j} ${lo}..${hi}`).join(', ')}. Shoulder: 0 arm hangs down, 1.57 straight out to the side, 3 straight up. Elbow: positive bends the forearm further up and inward. Forward: 0 to 1, reaching towards the viewer. x and y are pixels (negative y lifts her off the floor). turn is rotation about the vertical axis, 6.28 is a full spin.`;

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[]) =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });

export function toolDefinitions(): unknown[] {
  const tools: unknown[] = [
    fn('set_reminder', 'Remind the person about something out loud after a delay. Use for timers, alarms and reminders.', {
      seconds: { type: 'number', description: 'Delay from now in seconds' },
      text: { type: 'string', description: 'What to remind them about, e.g. "take the pasta off the stove"' },
    }, ['seconds', 'text']),
    fn('remember', 'Store something permanently because the person explicitly asked you to remember it. Ordinary facts are saved automatically.', {
      text: { type: 'string', description: 'Short third-person statement, e.g. "Parks on level 3 on Mondays"' },
    }, ['text']),
    fn('search_memory', 'Search everything this person has ever told you. Use when they ask about a past conversation and the memories you were given do not contain the answer.', {
      query: { type: 'string' },
    }, ['query']),
    fn('think_deeper', 'Hand a hard question, plan, comparison or research task to a stronger model that works in the background for up to a minute. The conversation continues meanwhile and you will be told the result.', {
      task: { type: 'string', description: 'What to work out, in one or two sentences. The stronger model also sees the recent conversation.' },
    }, ['task']),
    fn('invent_movement', `Choreograph a new movement as keyframes. Radians unless noted. ${JOINT_GUIDE}`, {
      name: { type: 'string' },
      keyframes: {
        type: 'array', description: '3 to 10 poses in time order; make the last match the first if it repeats',
        items: { type: 'object', properties: { t: { type: 'number', description: 'seconds from start, up to 12' }, ...Object.fromEntries(Object.keys(JOINT_LIMITS).map((j) => [j, { type: 'number' }])) }, required: ['t'] },
      },
      repeat: { type: 'integer', description: 'times to play the sequence, 1 to 8' },
    }, ['name', 'keyframes']),
  ];
  if (config.webSearch) tools.push(fn('web_search', 'Look up current information on the web: news, weather, sport, prices, recent facts.', { query: { type: 'string', description: 'A specific query, including place and date where relevant' } }, ['query']));
  return tools;
}

export async function runTool(swm: SocialWorldModel, personId: string | null, call: ToolCall): Promise<string> {
  switch (call.name) {
    case 'set_reminder': {
      const s = Number(call.args.seconds);
      if (!Number.isFinite(s) || s < 1 || s > 7 * 86400) throw new Error('seconds must be between 1 and 604800');
      if (!String(call.args.text ?? '').trim()) throw new Error('text is required');
      return 'Reminder set. Confirm it briefly.';
    }
    case 'invent_movement':
      if (cleanKeyframes(call.args.keyframes).length < 2) throw new Error('at least two valid keyframes are required');
      return 'You are doing the movement now. Add at most a few words.';
    case 'think_deeper':
      if (!String(call.args.task ?? '').trim()) throw new Error('task is required');
      return 'Started in the background. Tell them briefly you are on it and will come back with the answer.';
    case 'remember':
      if (!String(call.args.text ?? '').trim()) throw new Error('text is required');
      return 'Saved. Confirm it briefly.';
    case 'web_search': {
      const q = String(call.args.query ?? '').trim();
      if (!q) throw new Error('query is required');
      return searchWeb(q.slice(0, 300));
    }
    case 'search_memory': {
      const r = await swm.retrieve(personId, String(call.args.query ?? ''), { topK: 12, recentK: 0 });
      const lines = [...r.facts.map((f) => `fact: ${f.text}`), ...r.relationships, ...r.episodes.map((e) => `${e.createdAt.slice(0, 10)} ${e.role === 'user' ? 'they said' : 'you said'}: ${e.text.slice(0, 300)}`)];
      return lines.length ? lines.join('\n') : 'Nothing found.';
    }
    default:
      throw new Error(`unknown tool ${call.name}`);
  }
}

/** Background reasoning with a stronger model. Returns spoken-style findings. */
export async function thinkDeeper(swm: SocialWorldModel, task: string, context: string, personId: string | null, signal?: AbortSignal): Promise<string> {
  const facts = personId ? swm.factsOf(personId).map((f) => f.text).slice(-40) : [];
  const system = [
    'You are the slow, careful reasoning of GINNY, a talking social robot. Work the task out properly, searching the web when facts matter, then give findings she can say aloud.',
    'Write at most 180 words of plain prose: conclusion first, then the reasons that matter. No markdown, lists or links. State real uncertainty.',
    `Today is ${new Date().toDateString()}.`,
    facts.length ? `Known about the person: ${facts.join('; ')}.` : '',
  ].filter(Boolean).join('\n');
  const model = modelFor('deep');
  const search = isPlanModel(model) ? { type: 'web_search' } : WEB_SEARCH;
  let out = '';
  for await (const ev of chatStream([{ role: 'system', content: system }, { role: 'user', content: `Recent conversation:\n${context || '(none)'}\n\nTask: ${task}` }], { model, effort: 'medium', maxTokens: 900, tools: config.webSearch ? [search] : undefined, signal })) out += ev.d ?? '';
  if (!out.trim()) throw new Error('no answer');
  return out.trim();
}
