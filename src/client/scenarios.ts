/** Scripted conversations used by the demo buttons, the e2e test and the benchmark. */
export type Step = { say: string } | { wait: number } | { waitForSpeech: number } | { waitForSpeechStart: number };

export interface Scenario { id: string; title: string; steps: Step[]; expect: string }

export const SCENARIOS: Scenario[] = [
  {
    id: 'introduce',
    title: 'Introduce yourself (seeds memory)',
    steps: [{ say: 'Hi GINNY, my name is Alex. My friend Sam studies with me, and I am a PhD student in robotics at Monash. I love jazz music.' }, { waitForSpeech: 12000 }],
    expect: 'Remembers name, friend Sam, occupation and preference in the memory panel.',
  },
  {
    id: 'acceptance',
    title: 'Acceptance: dance while I talk',
    steps: [{ say: 'GINNY, start dancing while I tell you about my day at university. I had my robotics exam this morning and I think it went really well.' }, { waitForSpeech: 12000 }],
    expect: 'Dances before the sentence ends, keeps dancing, replies about the exam using memory.',
  },
  {
    id: 'negation',
    title: 'Negation',
    steps: [{ say: "GINNY, please don't dance right now, just tell me a fun fact." }, { waitForSpeech: 10000 }],
    expect: 'No dance; a spoken fun fact.',
  },
  {
    id: 'conditional',
    title: 'Conditional command',
    steps: [{ say: 'GINNY, if I say banana, spin around.' }, { waitForSpeech: 8000 }, { wait: 1500 }, { say: 'banana' }, { wait: 2500 }],
    expect: 'Registers the condition, spins only when "banana" is heard.',
  },
  {
    id: 'correction',
    title: 'Correction',
    steps: [{ say: 'GINNY, wave at me, no, actually nod your head.' }, { waitForSpeech: 8000 }],
    expect: 'Wave starts, is cancelled, nod starts.',
  },
  {
    id: 'interrupt',
    title: 'Interruption',
    steps: [{ say: 'GINNY, tell me a long story about a robot who learns to dance.' }, { waitForSpeechStart: 10000 }, { wait: 1500 }, { say: 'GINNY stop.' }, { wait: 1500 }],
    expect: 'Speech stops immediately when the user says stop.',
  },
  {
    id: 'recall',
    title: 'Memory recall',
    steps: [{ say: 'GINNY, do you remember who my friend is and what I study?' }, { waitForSpeech: 10000 }],
    expect: 'Mentions Sam and robotics from earlier sessions.',
  },
];
