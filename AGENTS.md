# Virtual GINNY: notes for coding agents

Browser social robot. TypeScript, Express server (`server/`), Vite client (`src/client/`),
pure shared logic (`src/shared/`). Design: `docs/ARCHITECTURE.md`. State of work: `HANDOVER.md`.

## Commands (Node 22.13+)
- `npm run typecheck`, `npm test`, `npm run build` (free)
- `npm run e2e`, `npm run voice` (need a running server and spend OpenRouter credit)

## Rules
- `voice`, `people` and `e2e` together cost about US$1 in credit: check the key's limit first.
- Never log, print or commit ChatGPT tokens, and never approve a sign-in for the user (open the page only if they asked to connect). `tests/openai-mock.ts` stands in for OpenAI.
- Never open someone's memories on a face match alone (see Identity in the architecture notes).
- `e2e` and `bench` **delete all memories** on the target server. Never point them at the user's
  server on port 8787. Use a separate `GINNY_DATA_DIR` and `PORT`, and set `GINNY_URL`.
- `PERSONA` in `dialogue/context.ts` and the tool definitions must stay constant between turns, or
  prompt caching breaks. Live state goes in the second system message.
- Tools with side effects must not act on the server: replies are speculative. Apply them in
  `RealtimeMode.applyTool`.
- The live reply must stay fast: nothing slow on its path. Slow work goes through `think_deeper`.
- The ARIS baseline mode is a research comparison. Do not "improve" it.
- Camera frames are sent only when vision is switched on; face data only with consent.
- Server files are run by tsx/Node: import with the `.ts` extension there.
