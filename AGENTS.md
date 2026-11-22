# Qual Coding: notes for agents

- Run: `PASSCODE=... npm start` (Node >= 22.13; uses built-in `node:sqlite`). Data lives in `DATA_DIR` (default `./data`).
- Test: `npm test` (node:test; `test/stats.test.js` holds reference values from statsmodels/scipy/krippendorff, and `test/analysis.test.js` compares the pipeline to a naive implementation).
- Layout: `server.js` (Express API + SQLite), `stats.js` (pure statistics), `analysis.js` (units/categories -> IRR & co-occurrence), `public/` (vanilla JS SPA, no build step).
- Frontend: build DOM with `h()` and replace children with `setKids()`, never `el.replaceChildren(array)`, which stringifies arrays. Guard conditional children with booleans (`n > 0 && …`), not bare numbers, because `0` renders as text.
- Avoid CSS `text-transform` on text containing Greek letters (α/κ/φ turn into capitals).
- Frontend URLs must stay relative (`api/...`, not `/api/...`) so the app works behind a reverse proxy at a sub-path (see README nginx section).
