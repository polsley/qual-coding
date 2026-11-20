# Qual Coding

A small self-hosted web app for team qualitative coding:

1. **Upload documents** (.docx, .txt, .md, or pasted text).
2. **Code on your own.** Each person selects text and tags it with their own tags and optional memos. By default you see only your own highlights. You can switch to everyone's highlights, or one person's, and color them by tag, coder, or codebook code.
3. **Review together.** The *Review & Codebook* page lists every coder's tags, with identical names grouped together. You can select tags or drag them onto a code to merge them, nest codes under themes, and write definitions plus inclusion/exclusion criteria. Click any tag or code to read all its excerpts side by side.
4. **Export** the codebook (CSV/JSON) and every excerpt (CSV) for analysis or appendices.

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

## Notes

- **Logins**: people enter their name plus the shared passcode. There are no per-user passwords, so anyone with the passcode can sign in under any name. That's fine for a trusted research team, but don't treat it as strong security. If you host on the internet, put it behind HTTPS (for example Caddy or nginx) and set `SECURE_COOKIE=1`.
- **Backups**: all data lives in one SQLite file, `DATA_DIR/qual.db`. Copy it (along with the `-wal` file if present) to back up.
- **Documents** are stored as plain text, so formatting from .docx is dropped. This keeps highlight positions stable. Convert PDFs to .docx or .txt first.
- You can only edit or delete your own highlights and tags. Anyone can edit the shared codebook.
