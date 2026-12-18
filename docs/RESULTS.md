# Results

## Second version (2026-12-18, MacBook, home connection)

Measured with `npm run e2e` and `npm run voice`. Speech input is simulated (160 wpm, 250 ms
recognition lag); models and voice are real. Small samples: treat as indicative.

| Check | First version | Second version |
|---|---|---|
| Unit tests | 55/55 | 132/132 |
| `e2e` (same machine, run side by side) | 16/17: failed *memory recall* | 17/17 in every run |
| Reply text ready after end of speech, median of 8 e2e turns | 1371 ms (Haiku 5.5) | 1296 ms (Sonnet 5.5) |
| Speculative reply used | 0/8 | 7/8 |
| `voice` (real neural speech) | n/a | 17/17 in the last run |
| End of speech until sound, median of 5 | not measured | 1.94 s [1.78 to 2.45]; the run before: 1.85 s |

- Real Chrome, television-style speech around real questions (one run, virtual audio device): in
  *Hold to talk* the recogniser received none of it; in *name* mode it was transcribed but ignored,
  including "stop right there" while she was talking. A real television was not tested.
- Real Chrome with Web Speech, synthetic speaker through a virtual audio device (one run of six
  lines): ignored talk before her name was used, answered, paused and resumed around unrelated
  talk, stopped on "Ginny, stop", answered a follow-up without her name, danced and told a joke.
  Sound started roughly 2 to 3.3 s after the speaker finished.
- The neural voice adds about 0.5 to 0.7 s that the browser voice does not need.
- Speculation never ran in time before because typed speech reported silence only after the VAD
  hangover. The simulator now reports when the voice stops, as a microphone does, so part of the
  gain applies to typed input only.
- Opening connections early saves about 80 ms per call in isolation (466 vs 545 ms median, 5
  runs), but made no measurable difference to the end-to-end figure.
- The recall failure was a bug: the last few messages of an earlier session were excluded from
  retrieval as "recent" and then dropped from the prompt once a conversation was under way.

The old version's browser voice has no comparable figure here: it was not measured with real audio.
Everything below is from the first version and has not been re-run.

## On a ChatGPT Plus plan (2026-12-18)

No OpenRouter key: built-in browser voice, memory search by word matching.

| Check | Result |
|---|---|
| `e2e` | 17/17 |
| `voice` | 16/16, mouth check skipped (needs the neural voice) |
| `people` | all pass, the same scores as with OpenRouter |
| Background talk during a story / real reactions (gpt-6.2-sol, one run) | 6/6 ignored / 6/6 answered |
| First word, one request at a time | 1.2 to 1.4 s |
| End of speech until sound, median of 5, `voice` suite (several sessions at once) | 1.9 to 3.5 s over four runs |

First word in conversation, four questions per model, all models at once: gpt-6.2-sol 1.1 to 1.6 s,
gpt-6.1-terra 1.0 to 1.8 s, gpt-6.3-astra 1.9 to 2.7 s, gpt-6-luna 0.9 to 6.1 s. Live chat uses sol,
background thinking the top model, learning facts and web search luna. With about nine sessions at
once replies took 10 s or more, so run the suites one at a time on a plan. All testing together used
roughly 20% of one five-hour Plus allowance.

## People: memory and faces (2026-12-18)

All people are invented by AI; nobody real was used.

**Memory** (`npm run people`, 12 people in 6 pairs, one run after the fix)

| Check | Before | After |
|---|---|---|
| Knows who told her about a newcomer | 6/6 | 6/6 |
| Knows what she was told about them | 0/6 | 6/6 |
| Recalls a personal fact in a later session | 12/12 | 12/12 |
| Uses the new fact after a change | 6/6 | 6/6 |
| One record per person (including Maya and Mia) | 12/12 | 12/12 |

`npm run memory-scale`: 20/20 old facts found by paraphrased questions among 14,000 messages;
the search took 76 ms (median) and 279 ms (slowest), without network and model time. The filler is
synthetic and simple, which makes this easier than a real long history.

**Faces** (`npm run faces`, 10 enrolled from one photo each, 4 strangers, 6 photos per person)

| Check | Result |
|---|---|
| Face found | 84/84 photos (old detector setting: 75/84) |
| Enrolled person recognised in new photos | 50/50 |
| Enrolled people confused with each other | 0/50 |
| Strangers matched to an enrolled person | **14/20** |

Same-person distances were 0.21 to 0.42 and the closest stranger was 0.27, so no threshold fixes
this. The strangers were written to resemble enrolled people, and image generators tend to draw
similar faces, so the rate among random people should be lower; it was not measured. All 14 were
women of South Asian, East Asian or West African descent, but the sample is too small to separate
the recogniser's bias from the generator's. Hence the confirmation question. A look-alike
who lies ("yes, that's me"), or anyone who gives someone else's name, still gets in.

# First version

Measured on 2026-12-17 in a cloud Linux container (no GPU), headless Chromium 1.63
(Playwright), server on the same machine, OpenRouter reached through an HTTPS proxy.
Treat absolute numbers as indicative: a laptop on a home connection will differ by a few
hundred milliseconds either way. The *comparison* between modes is the meaningful part,
because both modes ran on the same machine, model, network and audio.

## Headline

| | Real-time (this project) | ARIS-style baseline |
|---|---|---|
| Acceptance test: dance starts | **6.5 s before** you finish speaking | 2.8 s after you finish |
| Dances *and* replies in the acceptance test | yes (reply 1.3 s after you finish) | no: one API per turn, so it dances silently |
| Short command (wave): action vs end of speech | +0.56 s | +3.0 s |
| Correction ("wave, no, actually nod"): action | +0.60 s (nod only, wave rolled back) | +3.8 s (nod) |
| Reply text ready after end of speech (questions) | 0.9 to 1.3 s | 3.1 to 3.8 s |
| Correct behaviour, 25 trials each | 25/25 | 25/25 |
| Listens while speaking, interruptible | yes (e2e: cancelled within one partial) | no |

## Benchmark method (`npm run bench`)

- Five utterances were synthesised with `espeak-ng` (48 kHz, 1.5 s lead silence, 4 s padding)
  and fed to Chromium as a **fake microphone** (`--use-file-for-fake-audio-capture`).
  Real VAD therefore runs on real audio in both modes.
- **Baseline** (ARIS port): energy VAD with a 1000 ms hangover, then the WAV goes to
  `whisper-large-v3` (the ASR ARIS used), then the ARIS reasoner prompt picks
  one of speak / standard movement / custom movement, then one executor
  (dance; or an extra LLM call to choose the movement; or RAG plus a full non-streamed reply).
- **Real-time**: Chromium's fake microphone cannot drive the Web Speech API headlessly,
  so streaming partials come from `SimulatedASR`. It is started on the real `vad.start`
  and emits words at 160 wpm with a 130 ms lag and a final transcript 1.1 s after the
  last word. These are typical of Chrome's cloud recogniser on a good connection. This
  is the largest assumption in the benchmark: with real Web Speech, partials can lag by
  300 to 800 ms on a slow connection.
- Text-to-speech is simulated (`?simtts=1`). "Reply text ready" is the time when the first
  sentence would be handed to the speech engine. Browser voices then add 50 to 300 ms
  depending on the OS.
- The memory was seeded through the API before each trial (name, friend, studies, exam).
- 5 trials per cell, the same model for both modes: `anthropic/claude-haiku-5.5`, with
  reasoning disabled.

### Full table

`action vs end of speech`: negative means the action started before the speaker finished.
The end of speech is the VAD voice-end time minus the measured trailing silence.

| scenario | mode | correct | action vs end of speech, ms (median [min, max]) | reply text vs end of speech, ms (median [min, max]) | LLM TTFT ms (browser / server) | ASR ms | reasoner ms | memory wait ms | speculative hits |
|---|---|---|---|---|---|---|---|---|---|
| acceptance | realtime | 5/5 | -6496 [-6498, -6495] | 1310 [940, 1510] | 619 / 616 | n/a | n/a | 1 | 3/5 |
| acceptance | baseline | 5/5 | 2803 [2470, 3004] | n/a (no reply) | n/a | 1282 | 486 | n/a | n/a |
| short-command | realtime | 5/5 | 560 [555, 587] | 979 [912, 1240] | 461 / 458 | n/a | n/a | 1 | 5/5 |
| short-command | baseline | 5/5 | 2974 [2891, 3558] | n/a | n/a | 914 | 1026 | n/a | n/a |
| negation | realtime | 5/5 | none (correct) | 1167 [915, 1328] | 660 / 655 | n/a | n/a | 1 | 5/5 |
| negation | baseline | 5/5 | none (correct) | 3550 [3087, 3739] | 826 (non-streamed) | 944 | 510 | 4 | n/a |
| correction | realtime | 5/5 | 599 [566, 601] | 1089 [1080, 1291] | 608 / 604 | n/a | n/a | 1 | 4/5 |
| correction | baseline | 5/5 | 3824 [3044, 3935] | n/a | n/a | 1667 | 1138 | n/a | n/a |
| question | realtime | 5/5 | n/a | 1238 [903, 1298] | 711 / 706 | n/a | n/a | 1 | 5/5 |
| question | baseline | 5/5 | n/a | 3339 [3173, 3796] | 679 (non-streamed) | 1016 | 525 | 5 | n/a |

Where the time goes in the baseline (median, questions): about 1.0 s of VAD hangover,
about 1.0 s for Whisper, about 0.5 s for the reasoner, then about 0.7 s for a non-streamed
reply. The real-time mode removes the first three from the critical path. Actions are
decided from partial transcripts. The endpoint is declared 150 ms after the recogniser
settles. Memory is fetched while the person is talking, and the reply is usually already
being generated speculatively during the trailing pause (22 of 25 trials reused it).

Short commands still take about 0.56 s in real-time mode. The final word ("please",
"head") arrives with the simulated ASR lag, and the commit hold waits 250 ms to see
whether the next word negates or modifies the command. Increasing the hold makes
"wave... actually no" safer but slower.

## Behavioural checks (`npm run e2e`)

17 checks in headless Chromium against the real server and model. Results of five
consecutive runs are recorded below. Checks include: the acceptance dance starting before
the end of speech, memory prefetched before the end of speech, a reply that uses memory
while still dancing, negation, a keyword conditional, correction with rollback,
interruption, cross-session recall, the baseline taking no action before the end, 60 fps
rendering, and no page errors.

| Runs | Checks passed | Notes |
|---|---|---|
| 1 to 5 (before fix) | 84/85 | Run 1 failed *recall*: the final memory lookup took 1.29 s (slow embedding call), hit the 700 ms budget, and the fallback discarded the completed partial-transcript retrieval, so the model said it remembered nothing. |
| 6 to 10 (after fix) | 85/85 | On timeout, the reply now uses the last completed partial retrieval. |

Five runs are too few to claim the remaining flake rate is zero. LLM wording varies
between runs, and the recall and "uses memory" checks match on keywords.

## Unit tests (`npm test`)

55 tests, all passing: the intent engine (44, including word-by-word streaming of the
acceptance sentence, five negation phrasings, conditionals, corrections, and parse speed
under 1 ms) and memory and extraction (11, including vector search over 5,000 messages
in under 400 ms).

## Rendering cost

Canvas 2D, no WebGL: 60 fps at about 0.1 ms per frame of drawing in headless Chromium on
a container CPU. Face recognition (optional) runs in a lazily loaded 1.3 MB chunk on the
CPU and is throttled to a few detections per second.

## API cost

The whole development session (probing models, about 10 e2e runs, two full 50-trial
benchmarks, and manual tests) used **US$0.055** of OpenRouter credit. A conversational
turn costs roughly US$0.0002 to 0.0005 (Haiku 5.5 reply with about 1.5k prompt tokens,
plus a background extraction call and embeddings). Whisper transcription is only used
by the baseline and by the optional server-ASR mode.

## Findings worth knowing

- **Hidden reasoning tokens.** Through OpenRouter, Haiku 5.5 spends its `max_tokens`
  budget on hidden reasoning unless reasoning is disabled. With a 10-token cap the ARIS
  reasoner returned an empty string, and this project's first benchmark wrongly showed
  the baseline failing 15 of 25 trials. With reasoning left on, browser-measured time to
  first token was 1.2 to 1.7 s. With `reasoning: { enabled: false }` it is 0.46 to 0.71 s,
  and baseline accuracy is 25/25. All numbers above are from the corrected run.
- **Whisper language.** `whisper-large-v3` once transcribed espeak English as Welsh. The
  language is now pinned to English (`GINNY_ASR_LANGUAGE`).
- **Audio models as ASR.** `gpt-audio-mini` sometimes *answered* the audio instead of
  transcribing it, so the dedicated transcription endpoint is used instead.

## What was not measured

- Real microphones, rooms, accents, and real Web Speech partial timing. The bench uses
  synthetic speech and simulated partials.
- Face recognition accuracy on real people. The pipeline (detection, descriptors,
  tracking, voting, consent) is implemented and exercised in the browser, but the
  container has no camera, so there is no accuracy figure.
- Multi-party conversations with real overlapping speakers. Active-speaker selection
  (lip motion during VAD) is implemented but untested on video.
- Long-term memory quality over weeks of use.
