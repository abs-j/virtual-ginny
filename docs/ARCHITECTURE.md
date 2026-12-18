# Architecture and design decisions

## 1. Starting point: ARIS

ARIS (github.com/stavyadatta/ARIS) is an edge–client–server system for a Pepper robot:

```
Pepper ──qi──► client.py ──gRPC(audio+frame)──► server
                                                 Whisper large-v3 (whole utterance)
                                                 InsightFace re-ID (majority vote over frames)
                                                 Reasoner LLM → one state: speak | silent | vision |
                                                                  standard movement | custom movement | bad input | no change
                                                 Executor → exactly one API
                                                 Neo4j Social World Model (Person, Message, relationship edges,
                                                                           HNSW vector index, RAG retrieval)
                                                 background threads: relationship_checker, attribute_finder
```

What we kept, almost one to one:

- **The Social World Model schema.** People, typed relationship edges ("Sam is Alex's FRIEND"), attributes and facts, and a chain of messages per person.
- **RAG retrieval** (`get_person_messages`): semantic nearest neighbours with a ±1-message window, merged in order with recent history.
- **Fuzzy name matching** (Levenshtein ratio) so ASR errors in names do not create duplicate people. Speakers can be identified by saying their name.
- **Majority-vote face identity** over recent frames.
- **Background social-knowledge extraction** after each turn.
- **The reasoner prompt and the one-API executor**, used verbatim in the baseline mode.

What we changed: the control loop. ARIS is strictly sequential: nothing happens
until the utterance ends, then each stage waits for the previous one, and only one
behaviour runs per turn. That is the structural reason it cannot "start dancing
while I tell you about my day".

## 2. Can a native audio / full-duplex API do this alone?

**Update (2026-12-18), after reading the sources:**

| Source | What it states | What GINNY does with it |
|---|---|---|
| [GPT-Live](https://openai.com/index/continuous-voice-interaction-with-gpt-live/) | Full-duplex voice model; slow work runs on a separate asynchronous path and cannot stall the conversation; the stronger session is prepared in advance and uses prompt caching; short acknowledgements are not turns. Its API is described as *upcoming*. | `think_deeper` runs Opus 5.5 in the background while Sonnet keeps talking; cached persona and tools; connections opened while the person speaks; backchannels ignored. Full duplex is approximated (listening never stops, but it is not a speech-to-speech model). |
| [Skydive](https://openai.com/index/meet-skydive/) | Computer-use agent that often starts the first step while you are still speaking and always gives user input priority. No developer API is mentioned. | Same principle: the intent engine acts on partial transcripts, and any real word interrupts her. |
| [ARIS paper](https://arxiv.org/html/2605.00943v1) | 20 nearest messages with neighbours plus 20 recent; vision on demand; LLM-written joint movements; name errors from ASR as a stated limitation. | 12 nearest with neighbours, recent history, `search_memory` for more; opt-in camera frames; `invent_movement`. |

The table below was written before those pages were available, from training
knowledge plus checks against OpenRouter.

| API | Relevant behaviour | Can it act on an *unfinished* utterance? |
|---|---|---|
| OpenAI Realtime API (`gpt-realtime`, WebRTC/WebSocket) | Speech-to-speech, server or semantic VAD, streaming input transcription deltas, function calling, `response.cancel` and audio truncation for barge-in | Not natively. Function calls happen inside a model response, which is created at end of turn. You can commit the audio buffer early and force `response.create`, but that ends the user's turn. (High confidence for the 2025 GA API; unknown for anything newer, e.g. "GPT Live".) |
| Google Gemini Live API | Native-audio models, VAD, tool calls, asynchronous (non-blocking) function execution | Tools still run on model turns. Async execution lets the conversation continue *while a tool runs*, which is not the same as acting before the user finishes. (Medium-high confidence.) |
| Full-duplex research models (e.g. Kyutai Moshi) | True simultaneous listen/speak | No tool or action interface. (High confidence.) |
| OpenRouter (what this build uses) | Chat completions (streaming), audio-input chat models, `/audio/transcriptions` (incl. whisper-large-v3), `/embeddings` | No realtime audio session endpoint. **Verified** by listing models and calling the endpoints. |

**Decision:** implement a **parallel incremental intent pathway**, as the brief
anticipated. It does not depend on any vendor's turn-taking model, it costs
nothing per partial, and its latency is bounded by the ASR's partial latency
rather than by end-of-turn detection plus a model round trip. The conversational
LLM runs concurrently and can trigger actions too (inline `[[tags]]`), so
open-ended requests are still covered.

If a native speech-to-speech session becomes available (e.g. adding an OpenAI
key), it slots in behind the same bus events. Its transcription deltas feed
`asr.partial`, its audio replaces the browser TTS, and the intent tracker, the
scheduler and the memory pathways stay unchanged.

## 3. Real-time architecture

Everything communicates over one typed, synchronous-dispatch, asynchronous-work
event bus (`src/client/bus.ts`). No module calls another's pipeline stage
directly, so stages overlap in time.

```
             ┌──────────── Mic (AudioWorklet) ──────────────┐
             │ VAD (adaptive floor) · clap · utterance WAV  │
             └──┬──────────────┬────────────────────────────┘
      vad.start/end            │ (baseline/privacy: WAV → Whisper)
                │     Web Speech (streaming)  /  Simulator
                │              │ asr.partial (every ~100–300 ms)
                ▼              ▼
   ┌───────── Realtime orchestrator ───────────────────────────────────────────┐
   │ IncrementalIntentTracker ─► ActionScheduler ─► Robot tracks (body/arms/head)│  ← acts mid-utterance
   │ memory prefetch (debounced, on new content words) ─► /api/memory/retrieve  │  ← while you talk
   │ pause detected (VAD quiet ≥220 ms) ─► speculative LLM stream (buffered)    │
   │ VAD end + ASR settled (150 ms) ─► early endpoint ─► adopt or restart LLM   │
   │ LLM deltas ─► TagParser ─► actions / expressions                           │
   │            └► Speaker: sentence chunks ─► speechSynthesis                  │
   │ voice onset while speaking ─► pause; first real word ─► cancel (barge-in)  │
   │ after reply ─► store messages ─► /api/memory/extract (background)          │
   └────────────────────────────────────────────────────────────────────────────┘
   Faces (5–8 Hz on CPU) ─► tracks, identity vote, active speaker, expressions ─► gaze, identity, conditions
```

### 3.1 Incremental intent engine (`src/shared/intent.ts`)

- **Re-parse the whole partial every time** (a pure function) instead of
  consuming tokens. ASR revisions of earlier words are handled for free. A
  reconcile step diffs the desired set of actions against what is already running
  and emits `start`, `cancel`, `update`, `stop`, `conditional` and `cancel_last`.
- **Clause segmentation** on punctuation and conjunctions (`and`, `then`,
  `while`, `but`). `while` marks "keep doing this while I talk", so the action runs
  until stopped.
- **Imperative detection.** Strip openers ("could you please", "I want you to",
  "let's") and wrappers ("start", "keep", "do a little", "give me a"), then require
  the action verb at the head of what remains. Descriptive speech ("I was dancing",
  "my friend likes dancing", "the dance club") is rejected.
- **Negation**: "don't", "do not", "never", "can you not", "I don't want you to".
  "Don't stop dancing" is treated as *keep*.
- **Conditionals**: leading ("if I say banana, spin") and trailing ("wave if I
  smile"). There are 8 trigger types: keyword, facial expression, face arrives,
  face leaves, end of turn, timer, clap, plus *unsupported*, which GINNY tells you
  she cannot sense. `until` and `unless` become **stop conditions** on a running
  action.
- **Corrections**: "no", "actually", "I mean", "instead", "scratch that", "never
  mind". A correction cancels the previous command in the utterance, or the most
  recent action if the utterance has none.
- **Speculative execution with rollback.** A command at the very end of a partial
  is held for `commitHoldMs` (default 250 ms), or until the next words show the
  user has moved on, so that a trailing "if…" or "not" can still arrive. If the
  modifier arrives after the action has started, the action is rolled back (the
  dashboard shows `cancel · conditional`). This trades about 250 ms of reflex
  latency on sentence-final commands for far fewer visible false starts.
- **Addressing**: acts on the wake word (with ASR variants: Jenny, Genie…) or when
  the conversation is engaged (an interaction within 45 s, or a recognised speaker
  is talking). "Stop" always works.

### 3.2 Action scheduler and robot (`actions/scheduler.ts`, `robot/robot.ts`)

- Every action owns one or more **tracks**: body, arms or head. A new action
  pre-empts others on the same track, except that arm and head gestures layer *over*
  a dance and the dance resumes when they finish. Speech, mouth and facial
  expression are independent of all tracks.
- Poses are blended with eased weights, so stopping is smooth (300 ms fade).
- Conditionals are watched by bus subscriptions (keyword in any later utterance,
  face events, expressions, clap, end of turn, timers). An instruction never
  triggers itself.
- The renderer is procedural Canvas 2D (about 0.1 ms per frame). It runs at 60 fps
  in software-rendered headless Chromium, with no GPU or WebGL needed for the robot.

### 3.3 Dialogue (`dialogue/realtime.ts`)

- **Memory prefetch**: retrieval runs on partial transcripts whenever ≥2 new content
  words appear (at most every 500 ms). By the end of the utterance the context is
  usually ready; the measured wait is about 1 ms. If the final retrieval is slower
  than 700 ms, the reply uses the last completed partial retrieval instead of waiting.
- **Speculative generation**: when the user pauses (VAD quiet ≥220 ms) the LLM is
  started on the current transcript and its tokens are buffered, not spoken. If the
  final transcript matches, the stream is adopted, saving the gap between the pause
  and the end of the 550 ms VAD hangover. Otherwise it is aborted, which stops
  billing for the remaining tokens.
- **Early endpointing**: end the turn when the VAD declares silence *and* the
  recogniser has produced no new words for 150 ms, rather than waiting for the
  browser recogniser's own final (often 0.5–1.5 s later). Words the recogniser later
  appends are treated as a new utterance, not lost.
- **Prompt**: persona, embodiment state (what is already running, so the LLM
  acknowledges instead of re-triggering), pending conditionals, unsupported-condition
  notes, people present, the identified speaker, retrieved facts, relationships and
  dated past episodes, and the session history.
- **Group conversation**: with several faces present the LLM may answer
  `[[silent]]` when the utterance is addressed to someone else. Messages are stored
  under the active speaker's identity.

### 3.3b Models, voice and tools (second version)

- **Live model: Claude Sonnet 5.5 at minimal reasoning.** Its median first token matched Haiku
  5.5 (607 vs 575 ms, 5 runs each); Opus 5.5 needed about 1.7 s, so it only works in the background.
- **Prompt caching** covers the persona and tool definitions (about 2,600 tokens), so the
  persona must never contain anything that changes. OpenRouter's built-in search tool stopped
  caching (US$0.0097 vs 0.002 per turn), so web search is an ordinary function tool (`searchWeb`).
- **Tools and speculation** (`server/tools.ts`): a speculative reply may be thrown away, so tools
  with side effects are only forwarded to the browser, which applies them once the reply is used.
- **Hedged requests** (`server/hedge.ts`): if a live reply or voice clip is silent for 1.3 s, an
  identical backup request starts and the first to answer wins.
- **Voice** (`speech/tts.ts`): the first clause is synthesised at once, later text in longer
  pieces for better intonation and ahead of time, so playback has no gaps. The opening of a
  speculative reply is synthesised before the turn ends. Tags become marks that fire with the audio.
- **Turn end** (`shared/turn.ts`): if the transcript stops mid-thought, wait up to 1.1 s longer.

- **Listening modes** (`Settings.listen`): words alone cannot show whether a sentence came from the
  user or a television. *Hold to talk* disables the audio track unless the button is held, so the
  recogniser gets silence too, and letting go ends the turn. *Name* ignores every sentence without
  her name, even mid-conversation. *Everything* uses the rules below. Typed input is unaffected.
- **ChatGPT plan** (`server/chatgpt.ts`): OpenAI's Sign in with ChatGPT for locally hosted open-source
  apps, calling the Responses API directly. Models are named `chatgpt/<slug>`; `modelFor()` picks one
  per job. Tokens live in `~/.config/virtual-ginny/chatgpt.json` (owner-only), never in the browser.
  Billing never switches to OpenRouter by itself: the person picks an OpenRouter model in Settings.
- **Identity** (`Ctx.candidate`): a face match is a guess. The visitor stays an anonymous guest, whose
  memory is empty, until `identityAnswer` hears a yes; then the guest is merged into that person.
  An unknown face replacing a recognised one starts a new guest after 2 s.
- **Second-hand facts:** `others` in the extractor stores friendly facts on the person they are
  about, with who said so. The prompt excludes anything private; the model decides, so it can err.
- **Deletion:** `secure_delete` plus a WAL checkpoint, so forgotten people leave no text on disk.
  The latency log (`trials.jsonl`) stores timings but no words for live conversation.
- **Overheard speech (*Everything* mode):** while GINNY talks, other words only pause her (`claimsFloor` lists the ones
  that stop her at once). The model then answers or replies `[[silent]]`, in which case she
  resumes. Overheard words are not stored, but during a conversation they do reach the model.

### 3.4 Social World Model (`server/memory.ts`, `server/extractor.ts`)

- SQLite tables: `persons`, `relationships`, `facts` (embedded), `messages` (embedded).
- Retrieval: brute-force cosine search in JS (5,000 messages × 1,536 dimensions in
  well under the 400 ms test budget), with lexical fallback when embeddings are
  unavailable.
- Extraction: rules first (free, instant: name, relationships, preferences,
  occupation), then one structured-JSON LLM call. Results are applied with
  parameterised SQL. ARIS executed LLM-generated Cypher, which is an injection risk;
  this design avoids it.
- Identity merging: an anonymous session speaker who says "my name is Alex" is
  merged into the existing Alex record. A person previously only *mentioned*
  ("Sam is my friend") who later enrols is merged too.

### 3.5 Baseline mode (`dialogue/baseline.ts`)

The baseline follows the ARIS order, with no overlap:
1. VAD end, using a 1 s gate like ARIS's energy gate.
2. Whole-utterance Whisper large-v3 transcription.
3. The ARIS reasoner prompt.
4. One API: dance, custom movement (an extra LLM call that picks the movement), or speak.
5. For "speak": retrieval, then full non-streamed generation, then speech.

It ignores input while busy and speaking. The same model, memory store and
renderer are used, so differences come from the architecture, not the components.

Faithfulness notes:
- ARIS keeps the previous state on "no change". Here, "no change" after a movement
  maps to "speak", rather than repeating the dance on every later utterance.
- ARIS used GPT models for the reasoner; here the same Claude Haiku 5.5 is used in
  both modes, for a fair comparison.

## 4. Trade-offs

| Decision | Benefit | Cost |
|---|---|---|
| Browser Web Speech for partials | Free, ~100–300 ms partials, no server audio streaming | Chrome/Edge only; audio goes to the browser vendor (privacy mode available) |
| Rule-based fast pathway | Sub-millisecond, deterministic, testable, free | Finite vocabulary; English only; paraphrases outside the grammar fall back to the LLM after the turn |
| Commit hold (250 ms) | Fewer visible false starts on "wave if…" | Sentence-final commands start ~250 ms later |
| Speculative LLM | Saves part of the pause-to-endpoint gap | Extra aborted requests (small cost) |
| Browser `speechSynthesis` | Zero cost, instant, offline | Voice quality depends on the OS |
| SQLite instead of Neo4j | No server to run, single file, transactional | No Cypher graph queries; fine at social-robot scale |
| Canvas 2D robot | Runs anywhere, ~0.1 ms per frame | 2.5D look, not a 3D model |
| face-api (TinyFaceDetector + 128-d descriptors) on CPU | Private (on-device), no GPU | Less accurate than InsightFace; 5–8 Hz on a laptop CPU |
| OpenRouter only | One key, many models, cheap | No realtime speech-to-speech session; TTS is the browser's |

## 5. Extending

- **New action**: add a pattern in `ACTION_PATTERNS`, an animation in `ANIMS`, and
  an entry in `ACTION_DESCRIPTIONS`. The LLM learns the tag from the prompt
  automatically.
- **New condition**: extend `Condition`, `parseCondition` and a watcher in `ActionScheduler`.
- **Physical robot**: subscribe to `action.started` and `action.ended` (and
  `tts.*`) and forward them to the robot's SDK.
