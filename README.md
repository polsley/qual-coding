# Qual Coding

A small self-hosted web app for team qualitative coding:

1. **Upload documents** (.docx, .txt, .md, or pasted text).
2. **Code on your own.** Each person selects text and tags it with their own tags and optional memos. By default you see only your own highlights. You can switch to everyone's highlights, or one person's, and color them by tag, coder, or codebook code.
3. **Review together.** The *Review & Codebook* page lists every coder's tags, with identical names grouped together. You can select tags or drag them onto a code to merge them, nest codes under themes, and write definitions plus inclusion/exclusion criteria. Click any tag or code to read all its excerpts side by side.
4. **Export** the codebook (CSV/JSON) and every excerpt (CSV) for analysis or appendices.
5. **Analyze** on the *Analysis* page:
   - **Inter-rater reliability** for each category: Krippendorff's α (nominal), Cohen's κ for 2 coders or Fleiss' κ for 3 or more, a z-test of κ against 0, pairwise % agreement, and bootstrap 95% CIs. Click a row to read the exact passages where coders disagreed, with links into each document.
   - **Code co-occurrence**: Fisher's exact test for each pair of categories, with Benjamini–Hochberg correction, lift, Jaccard, φ and odds ratios.
   - A ready-to-edit **methods paragraph** and CSV downloads of both tables.

After the codebook exists, the "Codebook codes" section of the tagging popup lets coders apply shared codes directly in later rounds of coding.

## Run it

Requires Node.js 22.13+ (uses the built-in SQLite, so there are no native dependencies).

```bash
npm install
PASSCODE=choose-a-team-passcode npm start      # http://localhost:3000
```

Environment variables:

| Var | Default | Purpose |
| --- | --- | --- |
| `PASSCODE` | *(none)* | Shared passcode needed to log in. **Set this on any public server.** |
| `PORT` | `3000` | HTTP port |
| `DATA_DIR` | `./data` | Where `qual.db` (all data) is stored |
| `SECURE_COOKIE` | *(off)* | Set to `1` when served over HTTPS |

Or with Docker:

```bash
docker build -t qual-coding .
docker run -d -p 3000:3000 -e PASSCODE=... -v qual-data:/data qual-coding
```

## Hosting behind nginx at a sub-path (e.g. `/qual-coding/`)

The frontend uses relative URLs, so the app works under any prefix as long as nginx strips the prefix before forwarding:

```nginx
location = /qual-coding { return 301 /qual-coding/; }

location /qual-coding/ {
    proxy_pass http://127.0.0.1:3000/;   # the trailing slash strips /qual-coding/
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 50m;            # allow large .docx uploads
    proxy_read_timeout 120s;             # big analyses can take a few seconds
}
```

The trailing `/` on `proxy_pass` matters. Without it, nginx forwards `/qual-coding/...` unchanged and the app answers "Cannot GET /qual-coding". Serving it at the root of a domain works too (`location / { proxy_pass http://127.0.0.1:3000; }`).

## How the analysis works

- **Categories**: you can compare codebook codes, top-level themes (with sub-codes rolled up into their parent), or identical tag names (case-insensitive). Tag names are useful before a codebook exists.
- **Units**: sentences or paragraphs/lines. A unit counts as coded by a coder when one of their highlights in that category overlaps it. Character units are also available, in the style of NVivo. They are descriptive only: because characters aren't independent, p-values, CIs and co-occurrence tests are not reported for them.
- **Missing data**: if a coder made no highlights in a document, their values for that document are treated as missing rather than "not coded". Krippendorff's α handles missing data. Cohen's κ uses only units both coders coded, and Fleiss' κ uses only units every coder coded.
- **Bootstrap**: CIs are percentile intervals from resampling units with a fixed seed, so results are reproducible. "P(α < .667)" is the share of resamples that fall below Krippendorff's threshold for tentative conclusions. The number of resamples is reduced automatically on very large projects, and the page tells you when that happens.
- **Verification**: the engine (`stats.js`, `analysis.js`) is checked against statsmodels, scipy and the `krippendorff` package, plus a naive re-implementation of the unit pipeline. Run `npm test`.

## Notes

- **Logins**: people enter their name plus the shared passcode. There are no per-user passwords, so anyone with the passcode can sign in under any name. That's fine for a trusted research team, but don't treat it as strong security. If you host on the internet, put it behind HTTPS (for example Caddy or nginx) and set `SECURE_COOKIE=1`.
- **Backups**: all data lives in one SQLite file, `DATA_DIR/qual.db`. Copy it (along with the `-wal` file if present) to back up.
- **Documents** are stored as plain text, so formatting from .docx is dropped. This keeps highlight positions stable. Convert PDFs to .docx or .txt first.
- You can only edit or delete your own highlights and tags. Anyone can edit the shared codebook.
