# Handover

**Objective:** make GINNY much more capable and natural while keeping replies fast; cost may rise.

**Done (branch `feat/smarter-ginny`):** Sonnet 5.5 live, Opus 5.5 background thinking, streaming
neural voice with lip-sync and timed gestures, tools (web, reminders, remember, memory search,
invented movements), opt-in vision, better turn-taking, interruption memory, fact replacement,
prompt caching, hedging, narrow-window layout fix.

**Verified:** see the top of `docs/RESULTS.md`.

**Not verified:** a real microphone in a real room (echo of the neural voice without headphones
especially), real faces for recognition and greetings, and the `bench` comparison with the new models.

**Next:** test with a real microphone; re-run `bench` (needs espeak-ng and ffmpeg); when the
GPT-Live API is released, evaluate it behind the same event bus.
