# Virtual GINNY

A browser-based social robot that listens, thinks, talks and moves **at the same time**.
It is inspired by Monash University's GINNY robot and the
[ARIS](https://github.com/stavyadatta/ARIS) framework (Social World Model,
relationship graph, persistent RAG memory). Its control loop is redesigned
around continuous, incremental processing instead of ARIS's
*record → transcribe → reason → execute* pipeline.

> Say **"GINNY, start dancing while I tell you about my day at university."**
> GINNY starts dancing about 1 s into the sentence, keeps listening, pulls up
> what she remembers about you while you are still talking, and replies while
> she keeps dancing.

![dashboard](docs/img/dashboard.png)

## What it does

| | |
|---|---|
| **Continuous listening** | Streaming speech recognition with partial transcripts. A voice activity detector (VAD) with an adaptive noise floor, plus clap detection. |
| **Acts before you finish** | An incremental intent engine re-parses every partial transcript. It starts actions mid-utterance and retracts them if later words negate, correct or make them conditional. |
| **Concurrency** | Body, arm and head animation tracks blend, so GINNY can dance, gesture, look at you and talk at once. Speech is streamed sentence by sentence while she moves. |
| **Interruptions** | Soft barge-in: her speech pauses the instant you start talking and is cancelled on your first real word. Backchannels such as "uh-huh" do not interrupt. "Stop", "never mind", "no, actually…" act immediately. |
| **Expressive voice** | Neural speech (ElevenLabs v3 via OpenRouter) whose tone follows her mood, streamed so it starts on the first clause. Lips follow the real audio and gestures land on the words they belong to. Falls back to the browser voice. |
| **Thinks in the background** | Hard questions go to a stronger model (Claude Opus 5.5) on a separate path. She keeps chatting and brings up the answer at the next gap. |
| **Tools** | Live web lookup, spoken reminders, "remember this", and search over everything you ever told her. |
| **Sees** | Off by default. With **Let GINNY see** on, one camera photo goes with each thing you say. |
| **Invents movements** | "Do a chicken dance": the model choreographs joint keyframes, which are validated and clamped. |
| **Your ChatGPT plan** | Settings > Continue with ChatGPT: conversation, thinking, web search and learning facts use your plan instead of OpenRouter credit. Voice, Whisper and search by meaning still need an OpenRouter key; without one she uses the built-in voice and word matching. |
| **Checks who you are** | A face only suggests a name. She asks "is that you, Lin?" and opens that person's memories once they agree. |
| **Passes on news** | Remembers harmless things people say about each other ("Amara told me you love falconry"), never complaints, secrets or private matters. |
| **Listening modes** | *Hold to talk* (default: button or spacebar, best with a television on), *When I say "Ginny"*, or *Everything* for a quiet room. In hold mode the microphone is muted unless you are holding the button. |
| **Turn-taking** | Waits when you stop mid-thought ("I went to the..."), nods while you tell a longer story, and remembers only the part of a reply you heard before interrupting. |
| **Conditionals** | "If I say banana, spin", "wave when someone arrives", "dance until I say stop", "bow in 5 seconds", "if I smile, wave", "if I clap, jump". She says so when she cannot perceive a condition ("if it rains"). |
| **Social memory** | People, relationships, facts and conversation history persist across sessions (SQLite), with semantic retrieval. The graph is updated by a background extractor after each turn. |
| **Recognition** | Opt-in face enrolment with explicit consent, multi-face tracking, majority-vote identity, and active-speaker detection from lip movement plus VAD. Without a face, people can be identified by saying their name (fuzzy-matched, as in ARIS). |
| **Group awareness** | Knows who is present and who is speaking. Stays silent when an utterance is addressed to someone else. |
| **Research dashboard** | Live perception, transcripts, intent events with timing, active and pending actions, retrieved memories, the relationship graph, per-turn latency and the event bus. CSV export. |
| **A/B baseline** | A faithful sequential **ARIS baseline** mode (same reasoner prompt, one API per turn, Whisper large-v3 ASR) for controlled comparison. |

## Quick start

Requirements: **Node.js 22.13+** (tested on 22.23; the built-in `node:sqlite` is used), an
[OpenRouter](https://openrouter.ai) API key, and **Chrome or Edge** for live streaming
speech recognition (other browsers fall back to per-utterance Whisper on the server).
No GPU is needed.

```bash
git clone <this repo> virtual-ginny
```

```bash
cd virtual-ginny && npm install
```

```bash
cp .env.example .env   # then put your OPENROUTER_API_KEY in .env
```

```bash
npm run build && npm start
```

Open http://127.0.0.1:8787, click **Start microphone** and talk. Use headphones,
or keep the default echo guard on (see *Limitations*).

For development with hot reload, run `npm run dev` and open http://localhost:5173.

Without an API key, the embodiment still works: listening, intents, actions,
conditionals, memory storage and face recognition. Only the conversation is offline.

### Try it without a microphone

Type into the box under the robot and press **Speak**. The text is streamed
word by word at speaking pace through exactly the same pipeline as live speech
recognition. The **Run scenario** menu has scripted demos: introduce yourself,
the acceptance test, negation, a conditional, a correction, an interruption and
memory recall.

## Using it

- **Real-time / ARIS baseline** toggle (top): switch the processing architecture live.
- **Start camera**: face tracking and gaze. Recognition only works for people who
  click **remember me…** and give consent; nothing about other faces is stored or sent.
- **Memory panel**: per-person facts, relationships and message counts, with
  *forget fact*, *forget person*, *revoke face*, *export* (JSON) and *delete all*.
- **Settings**:
  - model choice (any in the server's allow-list)
  - speculative LLM start
  - early endpointing
  - memory prefetch
  - wake-word requirement
  - headphones (full duplex)
  - commit-hold window
  - recognition language
  - privacy mode: Whisper on your server instead of the browser vendor's speech service

## Tests and measurements

```bash
npm test          # 146 unit tests: intent engine, memory, turn-taking, tools, hedging
```

```bash
npm run e2e       # 17 behavioural checks in headless Chromium against a running server
```

```bash
npm run voice     # real neural voice latency, tools, vision, background thinking (costs about US$0.30)
```

```bash
npm run faces         # face recognition with AI-generated people (a few cents)
npm run people        # memory of 12 AI-invented people (about US$0.30)
npm run memory-scale  # recall from 14,000 messages (about US$0.01)
```

**Warning:** `e2e` and `bench` delete all memories on the server they run against. Start a separate one:
`GINNY_DATA_DIR=/tmp/ginny-test PORT=8791 npm start`, then run with `GINNY_URL=http://127.0.0.1:8791`.

```bash
npm run bench -- --trials 5   # real-time vs ARIS baseline, real audio through a fake microphone
```

Headline numbers for the first version (Haiku 5.5, simulated voice; not re-run since the upgrade, see RESULTS.md) (5 trials per cell, same model, network and audio for both modes):

| | Real-time | ARIS baseline |
|---|---|---|
| Acceptance test: dance starts | 6.5 s **before** you finish | 2.8 s after you finish |
| Acceptance test: also replies while dancing | yes, 1.3 s after you finish | no (one API per turn) |
| Short command: action vs end of speech | +0.56 s | +3.0 s |
| Question: reply text ready after end of speech | 0.9 to 1.3 s | 3.1 to 3.8 s |
| Correct behaviour | 25/25 | 25/25 |

Results, method and caveats (including simulated streaming ASR in the benchmark) are in **[docs/RESULTS.md](docs/RESULTS.md)**.
Design and trade-offs are in **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**.

## What changed compared with ARIS

| ARIS | Virtual GINNY |
|---|---|
| Waits for the whole utterance (energy gate), then Whisper | Streaming partials; actions fire mid-utterance |
| One LLM "reasoner" call picks one API per turn | Fast rule-based intent pathway (under 0.1 ms per partial) **plus** the conversational LLM, which can also trigger actions through inline tags. Both run concurrently. |
| Dance **or** speak | Dance **and** speak (layered animation tracks) |
| No negation, conditionals or corrections | Negation, conditionals (8 trigger types), stop conditions, corrections with rollback |
| Robot does not listen while speaking | Full-duplex listening, soft barge-in, echo guard |
| Memory retrieved after transcription | Memory prefetched from partial transcripts while you talk |
| Reply generated in full, then spoken | Streamed tokens, then sentence-level speech; speculative generation during pauses |
| Neo4j server + LLM-written Cypher | Embedded SQLite with parameterised SQL; structured JSON extraction (no model-written queries) |
| GPU server (Whisper large-v3, InsightFace) + Pepper | Any laptop browser; face models on the CPU in the browser |
| Biometrics stored for everyone seen | Consent-gated enrolment, revocable separately from memory |

## Privacy, safety and cost

- **The API key stays on the server.** The browser only talks to `/api/*`. The
  server applies a model allow-list, caps `max_tokens`, and rate-limits LLM calls
  (default 120 per minute). It binds to `127.0.0.1` by default.
- **Biometric consent.** Face descriptors (128 numbers per sample, never images)
  are stored only after the person ticks an explicit consent box. They can be revoked
  without deleting conversation memory, or everything about a person can be deleted.
- **Data location.** Everything lives in `data/ginny.sqlite` and `data/trials.jsonl`
  on your machine. `data/` is git-ignored.
- **Speech recognition.** In Chrome and Edge, the Web Speech API sends microphone
  audio to the browser vendor's speech service. If that is not acceptable, enable the
  privacy setting (Whisper via your OpenRouter key, per utterance), at the cost of
  mid-utterance actions.
- **Vision.** With **Let GINNY see** on, camera photos are sent to the AI provider through
  OpenRouter. It resets to off on every page load, and photos are not stored by this app.
- **Cost.** A turn costs roughly US$0.01 to 0.02, mostly voice (about US$0.04 per 1,000
  characters). To spend less, choose the *Heart* or *Built-in* voice and Haiku in Settings.
  A web lookup or background thinking adds a few cents at most.
  Speculative starts add some aborted requests; switch them off in Settings to save money.

## Limitations (honest list)

- Mid-utterance actions need streaming partial transcripts. These currently come from
  the browser's Web Speech API (Chrome and Edge). Firefox, and the privacy mode, get
  per-utterance behaviour only.
- Without headphones, GINNY's voice can leak into the microphone. Mitigations: browser
  echo cancellation, a raised VAD threshold while she talks, and an echo filter that
  drops transcripts matching her recent words. Loud speakers can still cause false
  barge-ins.
- The rule-based intent engine covers the action vocabulary and common phrasings in
  English. Open-ended requests ("show me how you feel") are handled by the LLM after
  you finish speaking.
- Browser text-to-speech voices vary by OS; Chrome's network voices can take ~100–300 ms
  to start speaking.
- Face recognition with in-browser CPU models is suitable for a small enrolled group in
  decent lighting; it is not a security-grade biometric.
- No physical robot driver is included (the ARIS Pepper client could be adapted to
  consume the same `action.started` events).

## Project layout

```
server/            Express API, OpenRouter client, Social World Model (SQLite), extractor
src/shared/        incremental intent engine (pure, unit-tested)
src/client/        bus, robot renderer, action scheduler, mic/VAD, ASR, TTS, faces,
                   real-time and baseline dialogue modes, dashboard
tests/             vitest unit tests
scripts/           e2e.ts (behaviour), bench.ts (latency comparison)
docs/              ARCHITECTURE.md, RESULTS.md
```

## Acknowledgements

The ARIS architecture, Social World Model design, reasoner prompt and relationship
extraction approach come from the ARIS repository by Stavya Datta and colleagues at
Monash University. This project is an independent re-implementation for research
comparison and is not affiliated with them.
