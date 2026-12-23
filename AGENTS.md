# Qual Coding: notes for agents

- Run: `PASSCODE=... npm start` (Node >= 22.13; uses built-in `node:sqlite`). Data lives in `DATA_DIR` (default `./data`).
- Test: `npm test` (node:test; `test/stats.test.js` holds reference values from statsmodels/scipy/krippendorff, and `test/analysis.test.js` compares the pipeline to a naive implementation).
- Layout: `server.js` (Express API + SQLite), `stats.js` (pure statistics), `analysis.js` (units/categories -> IRR & co-occurrence), `llm.js` (Ollama client, prompts, and pure batching/merging helpers tested in `test/llm.test.js`), `public/` (vanilla JS SPA, no build step).
- Transcripts look like `12.3 15.8 -> Name: text`, one short timestamped line per phrase, sometimes with a second speaker mid-line or no timestamp. `speakerTurns()` in `analysis.js` joins these into the default `turn` unit.
- `passages()` in `analysis.js` joins overlapping same-category highlights; IRR (`overlap: true`), counts and quotes all build on it. Keep reporting strict α alongside the overlap-based one.
- `snapshots.js`: named DB copies in `DATA_DIR/snapshots` and restore (tested in `test/snapshots.test.js`). If you add a table holding coding data, add it to `restoreSnapshot()`.
- LLM: project data may only go to the servers in `OLLAMA_HOSTS`. The client sends a host *index*, never a URL. Long calls run as in-memory background jobs (`/api/llm/jobs/:id`) that the page polls.
- Frontend: build DOM with `h()` and replace children with `setKids()`, never `el.replaceChildren(array)`, which stringifies arrays. Guard conditional children with booleans (`n > 0 && …`), not bare numbers, because `0` renders as text.
- Avoid CSS `text-transform` on text containing Greek letters (α/κ/φ turn into capitals).
- Frontend URLs must stay relative (`api/...`, not `/api/...`) so the app works behind a reverse proxy at a sub-path (see README nginx section).
