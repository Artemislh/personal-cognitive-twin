# Same-page local model acceptance (invented data only)
This is a disposable managed Sites preview, not the user Site. Copy the
preview server and static pages into a separate workspace fixture; use its
`npm run dev` script only through `sites-preview start`. Bundle
`web/local-engine-worker.mjs` as `static/engine.js`, and copy
`web/local-dialogue.mjs` and `web/context.mjs` beside it. Only publicly
released Wllama 4.0.0 WASM and Qwen weights with the hashes in `run.mjs` are
served as fixtures; do not substitute user files or publish the test server.
No account session, model API, DB, production log or sign-in is needed.
Three invented turns separately exercise local generation, using exactly one
permitted same-page turn, and citing one separately allowed document excerpt.
The procedure checks what was actually produced, not just what was in the
prompt. It does not establish quality for combined questions or on other
devices; a grouped two-question run with the former prompt only answered the
second part. Keep synthetic reference numbers scoped to their own turn.

## Clarification acceptance fixture

Copy `clarification.html` and `clarification.mjs` next to the usual fixture
assets in the managed preview. Open `clarification.html` and run three turns.
The invented words are intentionally not prompt-engineered. On the pinned
0.5B CPU experiment, the first two answers both repeated “决定以后周末复盘。”
and the third said “会改掉现在的安排。” Genuine inference ran, but useful
clarification, retaining the two-week limit, and counterfactual handling did
not pass this case. No archive excerpts and only 0/1/2 opted-in prior turns
were supplied; no evidence or retrieval about an actual user was involved.
The application’s separate bounded rule and its tests are not model results.
