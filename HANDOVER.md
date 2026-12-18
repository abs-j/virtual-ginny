# Handover

**Objective:** make GINNY much more capable and natural while keeping replies fast; cost may rise.

**Done (branch `feat/smarter-ginny`):** Sonnet 5.5 live, Opus 5.5 background thinking, streaming
neural voice with lip-sync and timed gestures, tools (web, reminders, remember, memory search,
invented movements), opt-in vision, better turn-taking, interruption memory, fact replacement,
prompt caching, hedging, narrow-window layout fix.

**Verified:** see the top of `docs/RESULTS.md`.

**Found by testing in real Chrome (2026-12-18), fixed:** Chrome writes "Ginny" as "Jimmy"
(`fixName` in `shared/turn.ts`); overheard talk was answered, cut her off and was stored (she now
pauses, and resumes if it was not for her); the recogniser now uses the chosen microphone.

**Television in the room:** the user's TV was taken for the user, so *Hold to talk* is now the default
(`Settings.listen`). Not possible yet: telling the user's voice from others hands-free; that would
need speaker verification (with consent, as for faces).

**People tests** (`faces`, `people`, `memory-scale`): see RESULTS.md. Open: the face model confuses
look-alikes. A stronger one (ArcFace type) would help; check its licence and download size.

**ChatGPT plan:** connected and tested with a real Plus account (see RESULTS.md). OpenAI refuses JSON mode
unless the input mentions JSON; `tests/openai-mock.ts` now enforces that. Repository has no licence yet,
which matters because OpenAI offers this sign-in for open-source apps.

**Not verified:** a person speaking in a real room (echo of the neural voice without headphones
especially), real faces for recognition and greetings, and the `bench` comparison with the new models.

**Next:** test with a real microphone; re-run `bench` (needs espeak-ng and ffmpeg); when the
GPT-Live API is released, evaluate it behind the same event bus.
