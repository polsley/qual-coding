# Qual Coding

A small self-hosted web app for team qualitative coding:

1. **Upload documents** (.docx, .txt, .md, or pasted text).
2. **Code on your own.** Each person selects text and tags it with their own tags and optional memos. By default you see only your own highlights. You can switch to everyone's highlights, or one person's, and color them by tag, coder, or codebook code.
3. **Review together.** The *Review & Codebook* page lists every coder's tags, with identical names grouped together. You can merge tags into one tag name ("Merge tags"; each coder keeps their own highlights), select tags or drag them onto a code to group them, nest codes under themes, and write definitions plus inclusion/exclusion criteria. Click any tag or code to read all its excerpts side by side.
4. **Export** the codebook (CSV/JSON) and every excerpt (CSV) for analysis or appendices.
5. **Analyze** on the *Analysis* page:
   - **Codebook table for the paper**: theme, code, definition, number of passages and interviews, and an example quote you pick from ranked suggestions, ready to paste into Word. **Figures** (code frequencies, codes by interview) download as PNG or SVG.
   - **Code counts**: passages and highlights per category (overall, per coder, per document), how many units and documents each one reaches, a test of whether its use differs between documents, and a ready-to-edit results paragraph.
   - **Inter-rater reliability** for each category: Krippendorff's α (nominal), Cohen's κ for 2 coders or Fleiss' κ for 3 or more, a z-test of κ against 0, pairwise % agreement, and bootstrap 95% CIs. Click a row to read the exact passages where coders disagreed, with links into each document.
   - **Code co-occurrence**: Fisher's exact test for each pair of categories, with Benjamini–Hochberg correction, lift, Jaccard, φ and odds ratios.
   - A ready-to-edit **methods paragraph** and CSV downloads of every table.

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
| `OLLAMA_HOSTS` | *(none)* | Comma-separated Ollama servers for optional LLM help, each written as `Name=URL#MAC`. The name and `#MAC` are optional: the name defaults to host:port, and a MAC address adds a "Wake server" button (wake-on-LAN). Example: `Big GPU=http://192.168.1.7:11434#aa:bb:cc:dd:ee:ff,Always on=http://192.168.1.4:11434` |
| `OLLAMA_NUM_CTX` | `16384` | Context window requested from Ollama |
| `OLLAMA_WOL_BROADCAST` | `255.255.255.255` | Broadcast address for wake-on-LAN packets |

Or with Docker:

```bash
docker build -t qual-coding .
docker run -d -p 3000:3000 -e PASSCODE=... -v qual-data:/data qual-coding
```

## Local LLM assistance (optional)

If `OLLAMA_HOSTS` is set, the Review & Codebook page gets three extra tools. Both run on your own Ollama servers: the app server makes the requests, and browsers never contact Ollama directly. No project data goes to any other service.

- **Suggest codes (LLM)**: the model reads each unassigned tag name, or only the tags you selected, together with up to 3 excerpts per tag. It then proposes codes that group similar tags, with draft definitions and inclusion/exclusion criteria. Large tag sets are sent in batches, and codes from earlier batches are passed along so names stay consistent. You review every suggestion: rename codes, remove tags, add ungrouped tags, untick groups, then apply. Suggestions are kept until you apply or discard them, as long as the page stays open.
- **Similar by meaning** (in a tag's panel, below the word-based "Similar tags"): sends the tag's name and excerpts, plus every other tag name with one excerpt each. The model lists tags that express the *same concept*, or are *related* and worth checking, each with a short reason. Click one, or "Compare all", to read the excerpts side by side, then merge them into a code as usual.
- **Draft with local LLM** (in the code editor): drafts or improves a code's definition and criteria from its tags, up to 15 excerpts, and the names of the other codes.

In each tool you first choose a server by name. The app then asks that server which models it has installed, and you pick one. The last server you used, and the last model on each server, are remembered in your browser.

Jobs run in the background on the server and the page polls for progress, so slow models never hit proxy timeouts. Wake-on-LAN sends a broadcast packet from the app server, so it only works if that machine is on the same LAN (under Docker, use `--network host`).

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
- **Units**: speaker turns (the default), sentences or lines. A speaker turn is everything one person says until someone else speaks, however many timestamped lines that spans, so two coders who mark different parts of the same answer count as overlapping. Speakers are recognized from `12.3 15.8 -> Name:` or `No Time Stamp -> Name:` (also in the middle of a line), and from `Name:` at the start of a line. Documents without recognizable speakers fall back to lines. "How the documents were split" in the results lists the speakers found; a misspelled name counts as another person. Long turns are a lenient unit, because coders can agree on a turn while marking different passages in it, so report which unit you used.
- **Overlapping highlights** ("Treat overlapping highlights as agreement", on by default): highlights of the same category that touch a common unit are joined into one *passage*, across coders and speakers. A coder who marks one remark and a coder who marks the whole exchange around it therefore agree. A passage only one coder marked is one disagreement however long it is, and all other units stay separate. Because passages are built from the highlights themselves, this is more lenient than comparing unit by unit. The page and the methods paragraph therefore also report the strict α and the average passage-based α when each coder's highlights are rotated to random positions (200 draws). A random-placement α well above 0 means highlights are long or dense enough to overlap by luck.
- **Positive agreement**: when one coder applied a category, how often another did too. Unlike overall agreement, it is not inflated by units nobody coded.
- **Quotes and labels**: quotes drop timestamps and replace speaker names, but not names spoken in the conversation. Interviews are labeled P1, P2… in upload order; the private key is under the table. Quote choices are stored in your browser.
- **Code counts**: a passage counts once however many people coded it, while highlights are counted per coder. The between-documents test compares the rate of passages (or, with overlap off, the share of coded units) per document using chi-square with a seeded permutation p-value (reliable for small counts), Cramér's V as effect size, and Benjamini–Hochberg correction. It treats units as independent, and is exploratory.
- **Overlap**: a unit counts as coded by a coder when one of their highlights in that category overlaps it. Character units are also available, in the style of NVivo. They are descriptive only: because characters aren't independent, p-values, CIs and co-occurrence tests are not reported for them.
- **Missing data**: if a coder made no highlights in a document, their values for that document are treated as missing rather than "not coded". Krippendorff's α handles missing data. Cohen's κ uses only units both coders coded, and Fleiss' κ uses only units every coder coded.
- **Bootstrap**: CIs are percentile intervals from resampling units with a fixed seed, so results are reproducible. "P(α < .667)" is the share of resamples that fall below Krippendorff's threshold for tentative conclusions. The number of resamples is reduced automatically on very large projects, and the page tells you when that happens.
- **Verification**: the engine (`stats.js`, `analysis.js`) is checked against statsmodels, scipy and the `krippendorff` package, plus a naive re-implementation of the unit pipeline. Run `npm test`.

## Notes

- **Logins**: people enter their name plus the shared passcode. There are no per-user passwords, so anyone with the passcode can sign in under any name. That's fine for a trusted research team, but don't treat it as strong security. If you host on the internet, put it behind HTTPS (for example Caddy or nginx) and set `SECURE_COOKIE=1`.
- **Snapshots** (button on *Review & Codebook*): save every coder's highlights, tags and the codebook under a name, and go back to it later. Restoring affects the whole team and first saves the current state as an automatic snapshot, so it can be undone. Documents are never removed or renamed by a restore: ones added since stay, without highlights, and ones deleted since come back. After a restore, anyone with the app open should reload the page.
- **Snapshot files** are complete SQLite databases in `DATA_DIR/snapshots`, without login sessions. They contain full transcripts, so store downloads as carefully as the originals. Snapshots sit on the same disk as the database, so download one now and then as an off-machine backup. To recover from one, stop the server, move `qual.db`, `qual.db-wal` and `qual.db-shm` away, and put the snapshot in place as `qual.db`.
- **Backups**: all data lives in one SQLite file, `DATA_DIR/qual.db`. Copy it (along with the `-wal` file if present) to back up, or download a snapshot.
- **Documents** are stored as plain text, so formatting from .docx is dropped. This keeps highlight positions stable. Convert PDFs to .docx or .txt first.
- You can only edit or delete your own highlights and tags. Exceptions: "Merge tags" can rename any coder's tags, but it never moves highlights between coders. Also, anyone can delete another coder's tag once it has no highlights left ("Delete unused"). Deleting your own tag also deletes the highlights made with it. Anyone can edit the shared codebook, and "Clear codebook" removes every code while keeping all tags and highlights.
