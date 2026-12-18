import { describe, expect, it } from 'vitest';
import { claimsFloor, fixName, identityAnswer, looksUnfinished, nextSpeechChunk } from '../src/shared/turn';
import { cleanKeyframes, poseAt } from '../src/shared/movement';
import { replyOpening, TagParser } from '../src/client/dialogue/context';
import { generationParams } from '../server/openrouter';
import { runTool, toolDefinitions } from '../server/tools';
import { SocialWorldModel } from '../server/memory';

describe('turn taking', () => {
  it.each(['I went to the', 'and then I was like', 'I was late because', 'so my friend and', 'well um', 'I think it was really', 'when I got home,'])('waits after "%s"', (t) => expect(looksUnfinished(t)).toBe(true));
  it.each(['what is this', 'how are you', 'what do you think about that', 'do you like her', 'I think so', 'tell me a joke', 'stop', 'dance with me', 'I had an exam today.', 'who am I', 'what are you thinking about', 'come in', ''])('answers after "%s"', (t) => expect(looksUnfinished(t)).toBe(false));
});

describe('interruptions', () => {
  it.each(['stop', 'Wait, what', 'GINNY', 'no, the other one', 'hold on a second', 'Actually'])('"%s" stops her at once', (t) => expect(claimsFloor(t)).toBe(true));
  it.each(['she displays outstanding leadership', 'is it a great', 'I know, right', 'and there is no milk'])('"%s" only pauses her', (t) => expect(claimsFloor(t)).toBe(false));
});

describe('speech chunks', () => {
  it('cuts the opening at the first clause', () => {
    expect(nextSpeechChunk('Aw, that really stings, especially when', true)).toEqual({ chunk: 'Aw, that really stings,', rest: 'especially when' });
    expect(nextSpeechChunk('Oh no! That', true)?.chunk).toBe('Oh no!');
    expect(nextSpeechChunk('That really', true)).toBeNull();
  });
  it('keeps later chunks long enough for natural intonation, and numbers whole', () => {
    expect(nextSpeechChunk('Sure. It is 18.1 degrees. ', false)).toBeNull();
    const r = nextSpeechChunk('Sure. It is 18.1 degrees in Melbourne right now, with a light breeze. Bring', false);
    expect(r?.chunk.endsWith('breeze.')).toBe(true);
    expect(r?.rest).toBe('Bring');
  });
  it('loses no text', () => {
    const text = 'Oh, hello there, friend! One. Two is a longer sentence that keeps going for a while, honestly. Three ends it. ';
    let rest = text, opening = true, out = '';
    for (let n = nextSpeechChunk(rest, opening); n; n = nextSpeechChunk(rest, opening)) { out += `${n.chunk} `; rest = n.rest; opening = false; }
    expect((out + rest).replace(/\s+/g, ' ').trim()).toBe(text.trim());
  });
  it('finds the opening of a partly streamed reply exactly as the speaker will request it', () => {
    expect(replyOpening('[[sad]] Aw, that really stings, and')).toEqual({ emotion: 'sad', text: 'Aw, that really stings,' });
    expect(replyOpening('[[sad]] Aw, that')).toBeNull();
    expect(replyOpening('[[ha')).toBeNull();
  });
  it('parses tags split across deltas', () => {
    const tags: string[] = []; let text = '';
    const p = new TagParser((t) => tags.push(t), (t) => { text += t; });
    for (const d of ['[', '[hap', 'py]', '] Hi ', '[[wave]]there']) p.push(d);
    p.end();
    expect(tags).toEqual(['happy', 'wave']);
    expect(text).toBe(' Hi there');
  });
});

describe('invented movements', () => {
  it('rejects junk and clamps joints', () => {
    expect(cleanKeyframes('nope')).toEqual([]);
    expect(cleanKeyframes([{ t: 'x' }, { t: 1, lShoulder: 99, evil: 5, rElbow: NaN }])).toEqual([{ t: 1, lShoulder: 3 }]);
  });
  it('interpolates and loops', () => {
    const f = cleanKeyframes([{ t: 0, lShoulder: 0 }, { t: 1, lShoulder: 2 }]);
    expect(poseAt(f, 0.5).lShoulder).toBeCloseTo(1);
    expect(poseAt(f, 1.5).lShoulder).toBeCloseTo(1);
    expect(poseAt([], 1)).toEqual({});
  });
});

describe('tools and model settings', () => {
  const swm = new SocialWorldModel(':memory:');
  it('validates tool arguments', async () => {
    await expect(runTool(swm, null, { id: '1', name: 'set_reminder', args: { seconds: -5, text: 'x' } })).rejects.toThrow();
    await expect(runTool(swm, null, { id: '1', name: 'set_reminder', args: { seconds: 60, text: 'pasta' } })).resolves.toContain('set');
    await expect(runTool(swm, null, { id: '1', name: 'rm_rf', args: {} })).rejects.toThrow('unknown');
  });
  it('does not store side effects on the server (the reply may be speculative)', async () => {
    const p = swm.createPerson('Alex');
    await runTool(swm, p.id, { id: '1', name: 'remember', args: { text: 'Parks on level 3' } });
    expect(swm.factsOf(p.id)).toHaveLength(0);
  });
  it('finds older conversations', async () => {
    const p = swm.createPerson('Kim');
    await swm.addMessage(p.id, 's1', 'user', 'My telescope arrived yesterday');
    expect(await runTool(swm, p.id, { id: '1', name: 'search_memory', args: { query: 'telescope' } })).toContain('telescope');
  });
  it('defines every tool', () => expect(toolDefinitions().length).toBeGreaterThanOrEqual(5));
  it('only disables reasoning where that is allowed', () => {
    expect(generationParams('anthropic/claude-haiku-5.5', 200)).toMatchObject({ max_tokens: 200, reasoning: { enabled: false } });
    expect(generationParams('anthropic/claude-sonnet-5.5', 200)).toMatchObject({ max_tokens: 800, reasoning: { effort: 'minimal' } });
  });
});

describe('her name as misheard by speech recognition', () => {
  it.each([
    ['Jimmy what is the most surprising thing about octopuses', 'Ginny what is the most surprising thing about octopuses'],
    ['Jimmy stock', 'Ginny stop'],
    ['hey Jimmy, wave at me', 'hey Ginny wave at me'],
    ['Jimmy', 'Ginny'],
  ])('"%s" is for her', (heard, meant) => expect(fixName(heard, true)).toBe(meant));
  it.each(['Jimmy is my brother', 'Jimmy and I went out', "Jimmy's car broke", 'I saw Jimmy today', 'Jimmy said hello', 'turn on the nuclear one'])('"%s" is left alone', (t) => expect(fixName(t, true)).toBe(t));
  it('waits for the next word before deciding', () => expect(fixName('Jimmy', false)).toBe('Jimmy'));
});

describe('"is that you, Lin?"', () => {
  it.each(['Yes', 'yeah it is', "It's me", 'Hi Ginny, yes!', "I'm Lin", 'Right, and I got the job', 'This is Lin'])('"%s" is a yes', (t) => expect(identityAnswer(t, 'Lin')).toBe('yes'));
  it.each(['No', "No, I'm Nina", "That's not me", 'My name is Nina', 'you must be thinking of someone else', "I'm not Lin", 'Nope'])('"%s" is a no', (t) => expect(identityAnswer(t, 'Lin')).toBe('no'));
  it.each(['What time is it?', 'Tell me a story', 'I know a good joke'])('"%s" is no answer', (t) => expect(identityAnswer(t, 'Lin')).toBeNull());
});
