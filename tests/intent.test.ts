import { describe, expect, it } from 'vitest';
import { IncrementalIntentTracker, parseUtterance, type IntentEvent } from '../src/shared/intent';

/** Feed an utterance word by word (simulating ASR partials every `stepMs`). */
function stream(text: string, opts: { stepMs?: number; engaged?: boolean; hold?: number } = {}) {
  const step = opts.stepMs ?? 200;
  const tracker = new IncrementalIntentTracker({ commitHoldMs: opts.hold ?? 250 }, () => !!opts.engaged);
  const words = text.split(' ');
  const timeline: { t: number; partial: string; events: IntentEvent[] }[] = [];
  let t = 0;
  for (let i = 1; i <= words.length; i++) {
    const partial = words.slice(0, i).join(' ');
    const ev = tracker.update(partial, t);
    timeline.push({ t, partial, events: ev });
    t += step;
    // ticks between partials
    const tickEv = tracker.tick(t - 1);
    if (tickEv.length) timeline.push({ t: t - 1, partial, events: tickEv });
  }
  const fin = tracker.finalize(text, t);
  timeline.push({ t, partial: text, events: fin });
  const all = timeline.flatMap((x) => x.events.map((e) => ({ ...e, t: x.t, partial: x.partial })));
  return { all, timeline };
}

describe('acceptance sentence', () => {
  it('starts dancing before the user finishes speaking and keeps going', () => {
    const s = 'GINNY, start dancing while I tell you about my day at university.';
    const { all } = stream(s);
    const start = all.find((e) => e.type === 'start');
    expect(start).toBeDefined();
    expect(start!.type === 'start' && start!.action).toBe('dance');
    // fired by the time "while" was heard, i.e. long before the end
    expect(start!.partial.split(' ').length).toBeLessThanOrEqual(4);
    expect(start!.type === 'start' && start!.params.duration).toBe(Infinity);
    expect(all.filter((e) => e.type === 'cancel')).toHaveLength(0);
    expect(all.filter((e) => e.type === 'start')).toHaveLength(1);
  });

  it('commits within the hold window even if the user pauses right after the command', () => {
    const tr = new IncrementalIntentTracker({ commitHoldMs: 250 });
    expect(tr.update('ginny start dancing', 0)).toHaveLength(0);
    const ev = tr.tick(260);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: 'start', action: 'dance' });
  });
});

describe('negation', () => {
  it.each([
    "GINNY don't dance",
    'GINNY do not start dancing',
    'GINNY, can you not wave please',
    'GINNY never jump',
    "Ginny I don't want you to dance",
  ])('%s -> no action', (s) => {
    const { all } = stream(s);
    expect(all.filter((e) => e.type === 'start')).toHaveLength(0);
  });

  it("don't stop dancing keeps dancing", () => {
    const { all } = stream("GINNY don't stop dancing");
    expect(all.filter((e) => e.type === 'stop')).toHaveLength(0);
    expect(all.find((e) => e.type === 'start')).toMatchObject({ action: 'dance' });
  });

  it('retracts a speculative action when negation arrives late', () => {
    const tr = new IncrementalIntentTracker({ commitHoldMs: 0 });
    const a = tr.update('ginny dance', 0);
    expect(a[0]).toMatchObject({ type: 'start', action: 'dance' });
    // ASR revises the hypothesis
    const b = tr.update("ginny don't dance", 300);
    expect(b[0]).toMatchObject({ type: 'cancel', action: 'dance', reason: 'negated' });
  });
});

describe('conditionals', () => {
  it('leading condition is registered, not executed', () => {
    const { all } = stream('GINNY, if I say banana, dance');
    expect(all.filter((e) => e.type === 'start')).toHaveLength(0);
    const c = all.find((e) => e.type === 'conditional');
    expect(c).toMatchObject({ action: 'dance', condition: { type: 'keyword', word: 'banana' } });
  });

  it('trailing condition rolls back a speculative start', () => {
    const tr = new IncrementalIntentTracker({ commitHoldMs: 0 });
    expect(tr.update('ginny wave', 0)[0]).toMatchObject({ type: 'start', action: 'wave' });
    const ev = tr.update('ginny wave if i smile', 400);
    expect(ev[0]).toMatchObject({ type: 'cancel', action: 'wave', reason: 'conditional' });
    const fin = tr.finalize('ginny wave if i smile', 600);
    expect(fin.find((e) => e.type === 'conditional')).toMatchObject({ condition: { type: 'expression', expression: 'happy' } });
  });

  it('the hold window avoids the rollback in the common case', () => {
    const { all } = stream('GINNY wave if I smile', { stepMs: 150 });
    expect(all.filter((e) => e.type === 'start')).toHaveLength(0);
    expect(all.find((e) => e.type === 'conditional')).toBeDefined();
  });

  it.each([
    ['GINNY when someone arrives, wave', { type: 'face_arrives' }],
    ['GINNY, wave in 5 seconds', { type: 'timer', seconds: 5 }],
    ['GINNY when I finish talking, bow', { type: 'end_of_turn' }],
    ['GINNY if I clap, jump', { type: 'clap' }],
  ])('%s', (s, cond) => {
    const { all } = stream(s);
    expect(all.filter((e) => e.type === 'start')).toHaveLength(0);
    expect(all.find((e) => e.type === 'conditional')).toMatchObject({ condition: cond });
  });

  it('flags conditions it cannot perceive', () => {
    const p = parseUtterance('ginny if it rains tomorrow, dance');
    const cmd = p.items.find((i) => i.kind === 'action');
    expect(cmd).toMatchObject({ condition: { type: 'unsupported' } });
  });

  it('until / unless become stop conditions', () => {
    const { all } = stream('GINNY dance until I say stop');
    const s = all.find((e) => e.type === 'start');
    expect(s).toMatchObject({ action: 'dance', stopCondition: { type: 'keyword', word: 'stop' } });
  });
});

describe('corrections and interruptions', () => {
  it('wave, no, nod', () => {
    const { all } = stream('GINNY wave, no, nod', { hold: 0 });
    const types = all.map((e) => `${e.type}:${'action' in e ? e.action : ''}`);
    expect(types).toContain('start:wave');
    expect(types).toContain('cancel:wave');
    expect(types).toContain('start:nod');
  });

  it('actually ... instead', () => {
    const { all } = stream('GINNY dance, actually spin instead', { hold: 0 });
    expect(all.find((e) => e.type === 'cancel')).toMatchObject({ action: 'dance', reason: 'corrected' });
    expect(all.filter((e) => e.type === 'start').map((e) => 'action' in e && e.action)).toEqual(['dance', 'spin']);
  });

  it('a bare correction cancels the previous utterance action', () => {
    const { all } = stream('never mind');
    expect(all.find((e) => e.type === 'cancel_last')).toBeDefined();
  });

  it.each([
    ['GINNY stop', 'all'],
    ['stop', 'all'],
    ['okay stop now', 'all'],
    ['GINNY stop dancing', 'dance'],
    ['GINNY be quiet', 'speech'],
    ['stop talking please', 'speech'],
  ])('%s -> stop %s', (s, target) => {
    const tr = new IncrementalIntentTracker();
    const ev = tr.update(s, 0);
    expect(ev.find((e) => e.type === 'stop')).toMatchObject({ target });
  });
});

describe('addressing and descriptive speech', () => {
  it.each([
    'I was dancing at the party yesterday',
    'my friend likes dancing',
    'we went to the dance club',
    'she waved at me',
  ])('%s -> no action even when engaged', (s) => {
    const { all } = stream(s, { engaged: true });
    expect(all.filter((e) => e.type === 'start')).toHaveLength(0);
  });

  it('requires address when not engaged', () => {
    expect(stream('dance').all.filter((e) => e.type === 'start')).toHaveLength(0);
    expect(stream('dance', { engaged: true }).all.filter((e) => e.type === 'start')).toHaveLength(1);
  });

  it('handles ASR spelling variants of the name', () => {
    expect(stream('Jenny, wave at me').all.find((e) => e.type === 'start')).toMatchObject({ action: 'wave' });
    expect(stream('hey genie can you do a little robot dance').all.find((e) => e.type === 'start')).toMatchObject({ action: 'dance', params: { style: 'robot' } });
  });
});

describe('composition and parameters', () => {
  it('multiple actions in one utterance', () => {
    const { all } = stream('GINNY wave and then nod');
    expect(all.filter((e) => e.type === 'start').map((e) => 'action' in e && e.action)).toEqual(['wave', 'nod']);
  });

  it('durations', () => {
    const { all } = stream('GINNY dance for 10 seconds');
    expect(all.find((e) => e.type === 'start')).toMatchObject({ params: { duration: 10 } });
  });

  it.each([
    ['GINNY give me a high five', 'high_five'],
    ['GINNY shake my hand', 'handshake'],
    ['GINNY look around', 'look_around'],
    ['GINNY could you please raise your arms', 'arms_up'],
    ['GINNY move to the left', 'move_left'],
    ['GINNY take a bow', 'bow'],
    ['GINNY turn around', 'spin'],
    ["Ginny let's celebrate", 'celebrate'],
  ])('%s -> %s', (s, action) => {
    expect(stream(s).all.find((e) => e.type === 'start')).toMatchObject({ action });
  });

  it('parses in well under a millisecond', () => {
    const s = 'GINNY, start dancing while I tell you about my day at university, and if I say banana then spin, no wait, jump';
    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) parseUtterance(s);
    const per = (performance.now() - t0) / 1000;
    expect(per).toBeLessThan(1);
  });
});
