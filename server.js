import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import mammoth from 'mammoth';
import { batchItems, chatJSON, collectMatches, SIMILAR_SCHEMA, SIMILAR_SYSTEM, similarPrompt, DEFINE_SCHEMA, DEFINE_SYSTEM, definePrompt, GROUP_SCHEMA, GROUP_SYSTEM, groupingPrompt, hostStatus, mergeGroups, parseHosts, wake } from './llm.js';
import { buildDataset, computeCooccurrence, computeCounts, computeIRR, computeQuotes, GROUPINGS, MAX_CODERS, UNITS } from './analysis.js';
import { counts, createSnapshot, listSnapshots, restoreSnapshot, snapshotPath } from './snapshots.js';

const PORT = Number(process.env.PORT) || 3000;
const PASSCODE = process.env.PASSCODE || '';
const DATA_DIR = process.env.DATA_DIR || path.join(import.meta.dirname, 'data');
const PALETTE = ['#f6c344', '#7cc576', '#5fb3e6', '#e57fb5', '#f08a4b', '#a58be0', '#4fc9b4', '#e45f5f', '#b5c94f', '#8fa3b8', '#d9a066', '#6fd0e8'];

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'qual.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL,
  uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS codes (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, color TEXT NOT NULL,
  definition TEXT NOT NULL DEFAULT '', inclusion TEXT NOT NULL DEFAULT '', exclusion TEXT NOT NULL DEFAULT '',
  parent_id INTEGER REFERENCES codes(id) ON DELETE SET NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE, color TEXT NOT NULL,
  code_id INTEGER REFERENCES codes(id) ON DELETE SET NULL, UNIQUE (user_id, name));
CREATE TABLE IF NOT EXISTS annotations (
  id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  start_pos INTEGER NOT NULL, end_pos INTEGER NOT NULL, quote TEXT NOT NULL, memo TEXT NOT NULL DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS ann_doc ON annotations(doc_id);
CREATE INDEX IF NOT EXISTS ann_tag ON annotations(tag_id);
`);

const all = (sql, ...p) => db.prepare(sql).all(...p);
const one = (sql, ...p) => db.prepare(sql).get(...p);
const run = (sql, ...p) => db.prepare(sql).run(...p);
const tx = fn => {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
};

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };
const str = (v, max = 10000) => String(v ?? '').trim().slice(0, max);
const color = (v, fallback) => (/^#[0-9a-f]{6}$/i.test(v || '') ? v : fallback);
const nextColor = (table, where = '', ...p) => PALETTE[one(`SELECT COUNT(*) AS n FROM ${table} ${where}`, ...p).n % PALETTE.length];

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(import.meta.dirname, 'public')));

const wrap = fn => async (req, res, next) => {
  try { const r = await fn(req, res); if (r !== undefined) res.json(r); } catch (e) { next(e); }
};
const getCookie = (req, name) =>
  (req.headers.cookie || '').split(';').map(s => s.trim().split('=')).find(([k]) => k === name)?.[1];
const auth = (req, res, next) => {
  const token = getCookie(req, 'qc_session');
  const user = token && one('SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?', token);
  if (!user) return res.status(401).json({ error: 'Not logged in' });
  req.user = user;
  next();
};
const api = (method, route, fn) => app[method]('/api' + route, auth, wrap(fn));

// ---------- auth ----------
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
app.get('/api/config', (req, res) => res.json({ passcodeRequired: !!PASSCODE }));
app.post('/api/login', wrap((req, res) => {
  const name = str(req.body.name, 60);
  if (!name) fail(400, 'Please enter your name');
  if (PASSCODE && !crypto.timingSafeEqual(sha(req.body.passcode || ''), sha(PASSCODE))) fail(403, 'Wrong passcode');
  run('INSERT OR IGNORE INTO users (name) VALUES (?)', name);
  const user = one('SELECT id, name FROM users WHERE name = ?', name);
  const token = crypto.randomBytes(32).toString('hex');
  run('INSERT INTO sessions (token, user_id) VALUES (?, ?)', token, user.id);
  res.cookie('qc_session', token, {
    httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 24 * 180, secure: process.env.SECURE_COOKIE === '1',
  });
  return user;
}));
api('post', '/logout', (req, res) => {
  run('DELETE FROM sessions WHERE token = ?', getCookie(req, 'qc_session'));
  res.clearCookie('qc_session');
  return { ok: true };
});
api('get', '/me', req => req.user);
api('get', '/users', () => all('SELECT id, name FROM users ORDER BY name'));

// ---------- documents ----------
api('get', '/documents', req => all(`
  SELECT d.id, d.title, d.created_at, u.name AS uploader, length(d.content) AS chars,
    (SELECT COUNT(*) FROM annotations a WHERE a.doc_id = d.id) AS annotations,
    (SELECT COUNT(*) FROM annotations a WHERE a.doc_id = d.id AND a.user_id = ?) AS my_annotations,
    (SELECT COUNT(DISTINCT a.user_id) FROM annotations a WHERE a.doc_id = d.id) AS coders
  FROM documents d LEFT JOIN users u ON u.id = d.uploaded_by
  ORDER BY d.title COLLATE NOCASE`, req.user.id));

api('post', '/documents', async req => {
  let { title, text, file } = req.body;
  if (file) {
    const buf = Buffer.from(String(file.data || ''), 'base64');
    const ext = path.extname(file.name || '').toLowerCase();
    if (ext === '.docx') text = (await mammoth.extractRawText({ buffer: buf })).value;
    else if (['.txt', '.md', '.markdown', '.text', '.csv', '.vtt', '.srt', ''].includes(ext)) text = buf.toString('utf8');
    else fail(400, `Unsupported file type "${ext}". Use .txt, .md or .docx (convert PDFs to .docx or .txt first).`);
    title ||= path.basename(file.name, ext);
  }
  text = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n');
  if (!text.trim()) fail(400, 'Document is empty');
  const r = run('INSERT INTO documents (title, content, uploaded_by) VALUES (?, ?, ?)',
    str(title, 200) || 'Untitled', text, req.user.id);
  return { id: Number(r.lastInsertRowid) };
});

api('get', '/documents/:id', req =>
  one('SELECT d.*, u.name AS uploader FROM documents d LEFT JOIN users u ON u.id = d.uploaded_by WHERE d.id = ?', +req.params.id)
  || fail(404, 'Document not found'));
api('patch', '/documents/:id', req => {
  run('UPDATE documents SET title = ? WHERE id = ?', str(req.body.title, 200) || 'Untitled', +req.params.id);
  return { ok: true };
});
api('delete', '/documents/:id', req => {
  run('DELETE FROM documents WHERE id = ?', +req.params.id);
  return { ok: true };
});

// ---------- annotations ----------
const ANN_SQL = `
  SELECT a.id, a.doc_id, a.user_id, a.tag_id, a.start_pos, a.end_pos, a.quote, a.memo, a.created_at,
    u.name AS coder, t.name AS tag, t.color AS tag_color, t.code_id, c.name AS code, c.color AS code_color,
    d.title AS doc_title
  FROM annotations a JOIN users u ON u.id = a.user_id JOIN tags t ON t.id = a.tag_id
  LEFT JOIN codes c ON c.id = t.code_id JOIN documents d ON d.id = a.doc_id`;

function resolveTag(userId, { tag_id, tag_name, code_id }) {
  if (tag_id) return one('SELECT * FROM tags WHERE id = ? AND user_id = ?', tag_id, userId) || fail(400, 'Unknown tag');
  if (code_id) {
    const code = one('SELECT * FROM codes WHERE id = ?', code_id) || fail(400, 'Unknown code');
    const existing = one('SELECT * FROM tags WHERE user_id = ? AND code_id = ? ORDER BY name = ? DESC', userId, code.id, code.name)
      || one('SELECT * FROM tags WHERE user_id = ? AND name = ?', userId, code.name);
    if (existing) {
      if (!existing.code_id) run('UPDATE tags SET code_id = ? WHERE id = ?', code.id, existing.id);
      return existing;
    }
    const r = run('INSERT INTO tags (user_id, name, color, code_id) VALUES (?, ?, ?, ?)', userId, code.name, code.color, code.id);
    return one('SELECT * FROM tags WHERE id = ?', r.lastInsertRowid);
  }
  const name = str(tag_name, 100);
  if (!name) fail(400, 'Tag name required');
  const existing = one('SELECT * FROM tags WHERE user_id = ? AND name = ?', userId, name);
  if (existing) return existing;
  const r = run('INSERT INTO tags (user_id, name, color) VALUES (?, ?, ?)',
    userId, name, nextColor('tags', 'WHERE user_id = ?', userId));
  return one('SELECT * FROM tags WHERE id = ?', r.lastInsertRowid);
}
const ownAnnotation = req =>
  one('SELECT * FROM annotations WHERE id = ? AND user_id = ?', +req.params.id, req.user.id)
  || fail(403, 'You can only change your own highlights');

api('get', '/documents/:id/annotations', req => all(`${ANN_SQL} WHERE a.doc_id = ? ORDER BY a.start_pos`, +req.params.id));

api('post', '/annotations', req => {
  const doc = one('SELECT content FROM documents WHERE id = ?', req.body.doc_id) || fail(404, 'Document not found');
  const s = Math.floor(req.body.start_pos), e = Math.floor(req.body.end_pos);
  if (!(s >= 0 && e > s && e <= doc.content.length)) fail(400, 'Invalid selection');
  return tx(() => {
    const tag = resolveTag(req.user.id, req.body);
    const r = run('INSERT INTO annotations (doc_id, user_id, tag_id, start_pos, end_pos, quote, memo) VALUES (?, ?, ?, ?, ?, ?, ?)',
      req.body.doc_id, req.user.id, tag.id, s, e, doc.content.slice(s, e), str(req.body.memo));
    return one(`${ANN_SQL} WHERE a.id = ?`, r.lastInsertRowid);
  });
});
api('patch', '/annotations/:id', req => {
  const ann = ownAnnotation(req);
  return tx(() => {
    if (req.body.memo !== undefined) run('UPDATE annotations SET memo = ? WHERE id = ?', str(req.body.memo), ann.id);
    if (req.body.tag_id || req.body.tag_name || req.body.code_id)
      run('UPDATE annotations SET tag_id = ? WHERE id = ?', resolveTag(req.user.id, req.body).id, ann.id);
    return one(`${ANN_SQL} WHERE a.id = ?`, ann.id);
  });
});
api('delete', '/annotations/:id', req => {
  run('DELETE FROM annotations WHERE id = ?', ownAnnotation(req).id);
  return { ok: true };
});

api('get', '/excerpts', req => {
  const { tag_id, tag_ids, code_id, user_id, doc_id } = req.query;
  const where = [], params = [];
  let prefix = '';
  if (code_id) {
    prefix = 'WITH RECURSIVE sub(id) AS (SELECT ? UNION ALL SELECT c.id FROM codes c JOIN sub ON c.parent_id = sub.id)';
    params.push(+code_id);
    where.push('t.code_id IN (SELECT id FROM sub)');
  }
  if (tag_id) { where.push('a.tag_id = ?'); params.push(+tag_id); }
  if (tag_ids) {
    const ids = String(tag_ids).split(',').map(Number).filter(Number.isInteger);
    where.push(`a.tag_id IN (${ids.map(() => '?').join(',') || 'NULL'})`);
    params.push(...ids);
  }
  if (user_id) { where.push('a.user_id = ?'); params.push(+user_id); }
  if (doc_id) { where.push('a.doc_id = ?'); params.push(+doc_id); }
  return all(`${prefix} ${ANN_SQL} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY d.title COLLATE NOCASE, a.start_pos`, ...params);
});

// ---------- tags (each coder's own labels) ----------
api('get', '/tags', req => all(`
  SELECT t.id, t.name, t.color, t.user_id, u.name AS coder, t.code_id, c.name AS code,
    (SELECT COUNT(*) FROM annotations a WHERE a.tag_id = t.id) AS uses,
    (SELECT COUNT(DISTINCT a.doc_id) FROM annotations a WHERE a.tag_id = t.id) AS docs
  FROM tags t JOIN users u ON u.id = t.user_id LEFT JOIN codes c ON c.id = t.code_id
  ${req.query.mine ? 'WHERE t.user_id = ' + req.user.id : ''}
  ORDER BY t.name COLLATE NOCASE, u.name`));

api('patch', '/tags/:id', req => {
  const tag = one('SELECT * FROM tags WHERE id = ?', +req.params.id) || fail(404, 'Tag not found');
  const { name, color: c, code_id } = req.body;
  if ((name !== undefined || c !== undefined) && tag.user_id !== req.user.id) fail(403, 'You can only rename your own tags');
  if (name !== undefined) run('UPDATE tags SET name = ? WHERE id = ?', str(name, 100) || tag.name, tag.id);
  if (c !== undefined) run('UPDATE tags SET color = ? WHERE id = ?', color(c, tag.color), tag.id);
  if (code_id !== undefined) run('UPDATE tags SET code_id = ? WHERE id = ?', code_id || null, tag.id);
  return { ok: true };
});
const DELETE_TAG = `DELETE FROM tags WHERE id = ? AND (user_id = ? OR NOT EXISTS (SELECT 1 FROM annotations a WHERE a.tag_id = tags.id))`;
api('delete', '/tags/:id', req => {
  if (!run(DELETE_TAG, +req.params.id, req.user.id).changes) fail(403, 'You can only delete your own tags, or other coders’ tags that have no highlights');
  return { ok: true };
});
api('post', '/tags/delete', req => tx(() => {
  const ids = (req.body.tag_ids || []).map(Number);
  const deleted = ids.reduce((n, id) => n + run(DELETE_TAG, id, req.user.id).changes, 0);
  return { deleted, skipped: ids.length - deleted };
}));
// Merges tags per coder: each coder's selected tags become one tag with the new name (their own existing tag
// of that name is reused). Highlights keep their coder, so IRR still compares coders correctly.
api('post', '/tags/merge', req => tx(() => {
  const name = str(req.body.name, 100) || fail(400, 'Give the merged tag a name');
  const ids = [...new Set((req.body.tag_ids || []).map(Number))];
  const sel = ids.length ? all(`SELECT * FROM tags WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids) : [];
  if (!sel.length) fail(400, 'Select tags to merge');
  const targets = [];
  for (const uid of new Set(sel.map(t => t.user_id))) {
    const mine = sel.filter(t => t.user_id === uid);
    const target = one('SELECT * FROM tags WHERE user_id = ? AND name = ?', uid, name) || mine[0];
    for (const t of mine.filter(t => t.id !== target.id)) {
      run('UPDATE annotations SET tag_id = ? WHERE tag_id = ?', target.id, t.id);
      run('DELETE FROM tags WHERE id = ?', t.id);
    }
    run('UPDATE tags SET name = ?, code_id = COALESCE(code_id, ?) WHERE id = ?', name, mine.find(t => t.code_id)?.code_id ?? null, target.id);
    targets.push(target.id);
  }
  return { tag_ids: targets };
}));
api('post', '/tags/assign', req => {
  const ids = (req.body.tag_ids || []).map(Number);
  const code = req.body.code_id ? +req.body.code_id : null;
  if (code && !one('SELECT id FROM codes WHERE id = ?', code)) fail(404, 'Code not found');
  tx(() => ids.forEach(id => run('UPDATE tags SET code_id = ? WHERE id = ?', code, id)));
  return { ok: true };
});

// ---------- codebook (shared) ----------
api('get', '/codes', () => all(`
  SELECT c.*,
    (SELECT COUNT(*) FROM tags t WHERE t.code_id = c.id) AS tag_count,
    (SELECT COUNT(*) FROM annotations a JOIN tags t ON t.id = a.tag_id WHERE t.code_id = c.id) AS uses
  FROM codes c ORDER BY c.name COLLATE NOCASE`));

function checkParent(id, parentId) {
  for (let p = parentId; p; p = one('SELECT parent_id FROM codes WHERE id = ?', p)?.parent_id)
    if (p === id) fail(400, 'A code cannot be nested inside itself');
}
const codeFields = (b, cur = {}) => ({
  name: b.name !== undefined ? str(b.name, 100) : cur.name,
  color: color(b.color, cur.color),
  definition: b.definition !== undefined ? str(b.definition) : cur.definition ?? '',
  inclusion: b.inclusion !== undefined ? str(b.inclusion) : cur.inclusion ?? '',
  exclusion: b.exclusion !== undefined ? str(b.exclusion) : cur.exclusion ?? '',
  parent_id: b.parent_id !== undefined ? (b.parent_id ? +b.parent_id : null) : cur.parent_id ?? null,
});

api('post', '/codes', req => tx(() => {
  const f = codeFields(req.body, { color: nextColor('codes') });
  if (!f.name) fail(400, 'Code name required');
  const r = run('INSERT INTO codes (name, color, definition, inclusion, exclusion, parent_id) VALUES (?, ?, ?, ?, ?, ?)',
    f.name, f.color, f.definition, f.inclusion, f.exclusion, f.parent_id);
  const id = Number(r.lastInsertRowid);
  (req.body.tag_ids || []).forEach(t => run('UPDATE tags SET code_id = ? WHERE id = ?', id, +t));
  return one('SELECT * FROM codes WHERE id = ?', id);
}));
api('patch', '/codes/:id', req => {
  const cur = one('SELECT * FROM codes WHERE id = ?', +req.params.id) || fail(404, 'Code not found');
  const f = codeFields(req.body, cur);
  if (!f.name) fail(400, 'Code name required');
  checkParent(cur.id, f.parent_id);
  run('UPDATE codes SET name = ?, color = ?, definition = ?, inclusion = ?, exclusion = ?, parent_id = ? WHERE id = ?',
    f.name, f.color, f.definition, f.inclusion, f.exclusion, f.parent_id, cur.id);
  return one('SELECT * FROM codes WHERE id = ?', cur.id);
});
api('delete', '/codes', () => tx(() => {
  run('UPDATE tags SET code_id = NULL');
  return { ok: true, deleted: run('DELETE FROM codes').changes };
}));
api('delete', '/codes/:id', req => {
  run('DELETE FROM codes WHERE id = ?', +req.params.id);
  return { ok: true };
});
api('post', '/codes/:id/merge', req => {
  const from = +req.params.id, into = +req.body.into_id;
  if (from === into || !one('SELECT id FROM codes WHERE id = ?', into)) fail(400, 'Pick a different code to merge into');
  checkParent(from, into);
  tx(() => {
    run('UPDATE tags SET code_id = ? WHERE code_id = ?', into, from);
    run('UPDATE codes SET parent_id = ? WHERE parent_id = ?', into, from);
    run('DELETE FROM codes WHERE id = ?', from);
  });
  return { ok: true };
});

// ---------- snapshots ----------
const SNAPSHOT_DIR = path.join(DATA_DIR, 'snapshots');
const snapshotFile = req => snapshotPath(SNAPSHOT_DIR, req.params.id) || fail(404, 'Snapshot not found');
api('get', '/snapshots', () => ({ current: counts(db), snapshots: listSnapshots(SNAPSHOT_DIR) }));
api('post', '/snapshots', req => ({
  id: createSnapshot(db, SNAPSHOT_DIR, { name: str(req.body.name, 100) || fail(400, 'Give the snapshot a name'), by: req.user.name }),
}));
api('post', '/snapshots/:id/restore', req => {
  const file = snapshotFile(req), { name } = listSnapshots(SNAPSHOT_DIR).find(s => s.id === req.params.id);
  const undo_id = createSnapshot(db, SNAPSHOT_DIR, { name: `Before restoring “${name}”`, by: req.user.name, automatic: true });
  return { ...restoreSnapshot(db, file), undo_id };
});
api('delete', '/snapshots/:id', req => { fs.rmSync(snapshotFile(req)); return { ok: true }; });
api('get', '/snapshots/:id/download', (req, res) => {
  const file = snapshotFile(req);
  res.setHeader('Content-Type', 'application/vnd.sqlite3');
  res.setHeader('Content-Disposition', `attachment; filename="qual-coding-${req.params.id}.db"`);
  res.send(fs.readFileSync(file));
});

// ---------- local LLM assistance (Ollama on the team's own servers) ----------
const LLM_HOSTS = parseHosts(process.env.OLLAMA_HOSTS);
const NUM_CTX = Number(process.env.OLLAMA_NUM_CTX) || 16384;
const llmHost = id => LLM_HOSTS[+id] || fail(400, 'Unknown LLM server');
const llmModel = m => str(m, 200) || fail(400, 'Pick a model');
api('get', '/llm/hosts', () => ({ hosts: LLM_HOSTS.map(h => ({ id: h.id, name: h.name, url: h.url, wake: !!h.mac })) }));
api('get', '/llm/hosts/:id/models', req => hostStatus(llmHost(req.params.id)));
api('post', '/llm/wake', async req => {
  const h = llmHost(req.body.host);
  if (!h.mac) fail(400, 'No wake-on-LAN address configured for this server');
  await wake(h.mac, process.env.OLLAMA_WOL_BROADCAST);
  return { ok: true };
});

const jobs = new Map();
function startJob(fn) {
  for (const [id, j] of jobs) if (Date.now() - j.started > 6 * 3600e3) jobs.delete(id);
  const job = { id: crypto.randomUUID(), status: 'running', progress: { step: 1, steps: 1, chars: 0 }, started: Date.now(), ctrl: new AbortController() };
  jobs.set(job.id, job);
  fn(job).then(r => { job.result = r; job.status = 'done'; },
    e => { job.status = job.ctrl.signal.aborted ? 'cancelled' : 'error'; job.error = e.message; });
  return { id: job.id };
}
api('get', '/llm/jobs/:id', req => {
  const { id, status, progress, result, error } = jobs.get(req.params.id) || fail(404, 'This suggestion job is gone (the server may have restarted)');
  return { id, status, progress, result, error };
});
api('delete', '/llm/jobs/:id', req => { jobs.get(req.params.id)?.ctrl.abort(); return { ok: true }; });
const llmCall = (job, host, model, args) => chatJSON({
  url: host.url, model, numCtx: NUM_CTX, signal: job.ctrl.signal, onChunk: n => { job.progress.chars = n; }, ...args,
}).catch(e => {
  if (e.message === 'fetch failed') throw new Error(`Could not reach ${host.name}. It may be asleep or offline${host.mac ? '; try “Wake server”' : ''}.`);
  throw e;
});

// Prefer excerpts from different documents so samples show the range of a tag's use.
function pickSamples(anns, n) {
  const docs = new Set(), first = [], rest = [];
  for (const a of anns) (docs.has(a.doc_id) ? rest : (docs.add(a.doc_id), first)).push(a.quote);
  return [...first, ...rest].slice(0, n);
}
const annsForTags = ids => ids.length
  ? all(`SELECT tag_id, doc_id, quote FROM annotations WHERE tag_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ...ids) : [];

api('post', '/llm/suggest-groups', req => {
  const host = llmHost(req.body.host), model = llmModel(req.body.model);
  const ids = (req.body.tag_ids || []).map(Number);
  const rows = ids.length ? all(`SELECT id, name, user_id FROM tags WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids)
    : all('SELECT id, name, user_id FROM tags WHERE code_id IS NULL');
  if (!rows.length) fail(400, 'No tags to group');
  const anns = annsForTags(rows.map(r => r.id));
  const byName = new Map();
  for (const t of rows) {
    const it = byName.get(t.name.toLowerCase()) || { name: t.name, tag_ids: [], users: new Set() };
    it.tag_ids.push(t.id);
    it.users.add(t.user_id);
    byName.set(t.name.toLowerCase(), it);
  }
  const items = [...byName.values()].map(it => {
    const own = anns.filter(a => it.tag_ids.includes(a.tag_id));
    return { name: it.name, tag_ids: it.tag_ids, coders: it.users.size, uses: own.length, samples: pickSamples(own, 3) };
  }).sort((a, b) => a.name.localeCompare(b.name));
  const existing = all('SELECT id, name, definition FROM codes ORDER BY name COLLATE NOCASE');
  return startJob(async job => {
    const batches = batchItems(items), groups = [], used = new Set();
    job.progress.steps = batches.length;
    for (const [i, batch] of batches.entries()) {
      job.progress.step = i + 1;
      const known = [...existing, ...groups.filter(g => !g.existing_id).map(g => ({ name: g.code, definition: g.definition }))];
      mergeGroups(groups, batch, await llmCall(job, host, model, { system: GROUP_SYSTEM, prompt: groupingPrompt(batch, known), schema: GROUP_SCHEMA }), existing, used);
    }
    const view = ({ name, tag_ids, coders, uses }) => ({ name, tag_ids, coders, uses });
    return {
      model, host: host.name,
      groups: groups.map(g => ({ ...g, items: g.items.map(view) })),
      ungrouped: items.filter(it => !used.has(it)).map(view),
    };
  });
});

api('post', '/llm/similar-tags', req => {
  const host = llmHost(req.body.host), model = llmModel(req.body.model);
  const target = one('SELECT id, name FROM tags WHERE id = ?', +req.body.tag_id) || fail(404, 'Tag not found');
  const key = target.name.toLowerCase();
  const rows = all('SELECT id, name FROM tags');
  const anns = annsForTags(rows.map(r => r.id));
  const byName = new Map();
  for (const t of rows) {
    const it = byName.get(t.name.toLowerCase()) || { name: t.name, tag_ids: [] };
    it.tag_ids.push(t.id);
    byName.set(t.name.toLowerCase(), it);
  }
  const samples = (ids, n) => pickSamples(anns.filter(a => ids.includes(a.tag_id)), n);
  const self = byName.get(key);
  const items = [...byName.entries()].filter(([k]) => k !== key)
    .map(([, it]) => ({ ...it, samples: samples(it.tag_ids, 1) })).sort((a, b) => a.name.localeCompare(b.name));
  if (!items.length) fail(400, 'There are no other tags to compare with');
  const targetInfo = { name: target.name, samples: samples(self.tag_ids, 8) };
  return startJob(async job => {
    const batches = batchItems(items, { maxItems: 150, maxChars: 24000 }), seen = new Set(), matches = [];
    job.progress.steps = batches.length;
    for (const [i, batch] of batches.entries()) {
      job.progress.step = i + 1;
      matches.push(...collectMatches(batch, await llmCall(job, host, model, { system: SIMILAR_SYSTEM, prompt: similarPrompt(targetInfo, batch), schema: SIMILAR_SCHEMA }), seen));
    }
    matches.sort((a, b) => (a.strength === 'same' ? 0 : 1) - (b.strength === 'same' ? 0 : 1));
    return { model, host: host.name, matches: matches.map(m => ({ name: m.item.name, tag_ids: m.item.tag_ids, strength: m.strength, reason: m.reason })) };
  });
});

api('post', '/llm/draft-definition', req => {
  const host = llmHost(req.body.host), model = llmModel(req.body.model);
  const code = req.body.code_id ? one('SELECT * FROM codes WHERE id = ?', +req.body.code_id) || fail(404, 'Code not found') : null;
  const tagIds = code ? all('SELECT id FROM tags WHERE code_id = ?', code.id).map(r => r.id) : (req.body.tag_ids || []).map(Number);
  const name = str(req.body.name, 100) || code?.name || fail(400, 'Give the code a name first');
  const tagNames = [...new Set(tagIds.map(id => one('SELECT name FROM tags WHERE id = ?', id)?.name).filter(Boolean))];
  const excerpts = pickSamples(annsForTags(tagIds), 15);
  if (!excerpts.length) fail(400, 'This code has no excerpts to learn from yet');
  const otherCodes = all('SELECT name, definition FROM codes WHERE id IS NOT ? ORDER BY name COLLATE NOCASE LIMIT 80', code?.id ?? null);
  const current = req.body.current && Object.fromEntries(['definition', 'inclusion', 'exclusion'].map(k => [k, str(req.body.current[k])]));
  return startJob(job => llmCall(job, host, model, {
    system: DEFINE_SYSTEM, schema: DEFINE_SCHEMA, prompt: definePrompt({ name, tagNames, excerpts, otherCodes, current }),
  }));
});

// ---------- exports ----------
const csvCell = v => {
  let s = String(v ?? '');
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
};
const sendCsv = (res, name, header, rows) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send('\uFEFF' + [header, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n'));
};
function codebookData() {
  const codes = all('SELECT * FROM codes ORDER BY name COLLATE NOCASE');
  const tags = all(`SELECT t.id, t.name, t.code_id, u.name AS coder FROM tags t JOIN users u ON u.id = t.user_id WHERE t.code_id IS NOT NULL`);
  const anns = all(`${ANN_SQL} WHERE t.code_id IS NOT NULL ORDER BY a.created_at`);
  const byId = new Map(codes.map(c => [c.id, c]));
  const path = c => (c.parent_id && byId.get(c.parent_id) ? path(byId.get(c.parent_id)) + ' > ' : '') + c.name;
  return codes.map(c => {
    const ex = anns.filter(a => a.code_id === c.id);
    return {
      ...c, path: path(c), parent: byId.get(c.parent_id)?.name ?? '',
      tags: tags.filter(t => t.code_id === c.id).map(t => ({ name: t.name, coder: t.coder })),
      excerpts: ex.length, documents: new Set(ex.map(a => a.doc_id)).size, coders: new Set(ex.map(a => a.user_id)).size,
      examples: ex.slice(0, 3).map(a => ({ quote: a.quote, document: a.doc_title, coder: a.coder })),
    };
  });
}
api('get', '/export/codebook.csv', (req, res) => {
  sendCsv(res, 'codebook.csv',
    ['Code', 'Parent', 'Full path', 'Definition', 'Inclusion criteria', 'Exclusion criteria', 'Merged tags',
      'Excerpts', 'Documents', 'Coders', 'Example excerpt'],
    codebookData().sort((a, b) => a.path.localeCompare(b.path)).map(c => [
      c.name, c.parent, c.path, c.definition, c.inclusion, c.exclusion,
      c.tags.map(t => `${t.name} (${t.coder})`).join('; '), c.excerpts, c.documents, c.coders, c.examples[0]?.quote ?? '']));
});
api('get', '/export/codebook.json', (req, res) => {
  const codes = codebookData();
  const tree = parent => codes.filter(c => (c.parent_id ?? null) === parent).map(({ id, parent_id, path, parent, ...c }) =>
    ({ ...c, children: tree(id) }));
  res.setHeader('Content-Disposition', 'attachment; filename="codebook.json"');
  res.json({ exported_at: new Date().toISOString(), codes: tree(null) });
});
api('get', '/export/excerpts.csv', (req, res) => {
  const codes = new Map(all('SELECT id, name, parent_id FROM codes').map(c => [c.id, c]));
  sendCsv(res, 'excerpts.csv',
    ['Document', 'Coder', 'Tag', 'Code', 'Parent code', 'Excerpt', 'Memo', 'Start', 'End', 'Created'],
    all(`${ANN_SQL} ORDER BY d.title COLLATE NOCASE, a.start_pos`).map(a => [
      a.doc_title, a.coder, a.tag, a.code ?? '', codes.get(codes.get(a.code_id)?.parent_id)?.name ?? '',
      a.quote, a.memo, a.start_pos, a.end_pos, a.created_at]));
});

// ---------- analysis (IRR + co-occurrence) ----------
api('get', '/analysis/options', () => ({
  coders: all(`SELECT u.id, u.name, COUNT(a.id) AS annotations, COUNT(DISTINCT a.doc_id) AS documents
    FROM users u JOIN annotations a ON a.user_id = u.id GROUP BY u.id ORDER BY u.name COLLATE NOCASE`),
  documents: all(`SELECT d.id, d.title, COUNT(DISTINCT a.user_id) AS coders
    FROM documents d LEFT JOIN annotations a ON a.doc_id = d.id GROUP BY d.id ORDER BY d.title COLLATE NOCASE`),
  codes: one('SELECT COUNT(*) AS n FROM codes').n,
}));

function runAnalysis(q) {
  const by = GROUPINGS.includes(q.by) ? q.by : 'code';
  const unit = UNITS.includes(q.unit) ? q.unit : 'turn';
  const ids = v => (v === undefined ? null : String(v).split(',').filter(Boolean).map(Number).filter(Number.isInteger));
  const overlap = q.overlap !== '0' && unit !== 'character';
  const coderIds = ids(q.coders), docIds = ids(q.docs);
  const bootstrap = Math.max(0, Math.min(5000, Math.floor(Number(q.bootstrap ?? 1000)) || 0));
  const coders = all(`SELECT DISTINCT u.id, u.name FROM users u JOIN annotations a ON a.user_id = u.id
    ORDER BY u.name COLLATE NOCASE`).filter(c => !coderIds || coderIds.includes(c.id));
  if (coders.length > MAX_CODERS) fail(400, `Select at most ${MAX_CODERS} coders`);
  // Participant numbers follow upload order over all documents, so they do not change with the selection.
  const labels = new Map(all('SELECT id FROM documents ORDER BY id').map((d, i) => [d.id, `P${i + 1}`]));
  const docs = all('SELECT id, title, content FROM documents ORDER BY title COLLATE NOCASE').filter(d => !docIds || docIds.includes(d.id));
  const codes = all('SELECT id, name, color, parent_id, definition FROM codes');
  const ds = buildDataset({
    docs, coders, by, unit,
    anns: all('SELECT doc_id, user_id, tag_id, start_pos, end_pos FROM annotations'),
    tags: all('SELECT id, name, color, code_id FROM tags'),
    codes,
  });
  const byId = new Map(codes.map(c => [c.id, c]));
  const themeOf = c => { let r = c; while (byId.has(r.parent_id)) r = byId.get(r.parent_id); return r === c ? '' : r.name; };
  const used = new Set(ds.cats.map(c => c.code_id)), parents = new Set(codes.map(c => c.parent_id));
  return {
    codebook: Object.fromEntries(ds.cats.filter(c => c.code_id).map(c => [c.key, { theme: themeOf(byId.get(c.code_id)), definition: byId.get(c.code_id).definition }])),
    unused_codes: by === 'code' ? codes.filter(c => !used.has(c.id) && !parents.has(c.id)).map(c => c.name) : [],
    quotes: computeQuotes(ds),
    settings: { by, unit, bootstrap, overlap }, coders,
    documents: ds.docs.map(d => ({ id: d.id, title: d.title, label: labels.get(d.id), units: d.units, speakers: d.speakers })),
    n_units: ds.units.length,
    counts: computeCounts(ds, { overlap }),
    irr: computeIRR(ds, { bootstrap, overlap }),
    cooccurrence: computeCooccurrence(ds),
  };
}
const num = v => (v == null || !Number.isFinite(v) ? '' : Number(v.toPrecision(6)));

api('get', '/analysis', req => runAnalysis(req.query));
api('get', '/analysis/irr.csv', (req, res) => {
  const r = runAnalysis(req.query), irr = r.irr || fail(400, 'Inter-rater reliability needs at least two coders');
  const kName = irr.method === 'cohen' ? "Cohen's kappa" : "Fleiss' kappa";
  const row = (name, x, per) => [
    name, x.units ?? '', x.units_coded ?? '', ...per, num(x.agreement), num(x.kappa?.kappa), num(x.kappa?.se0), num(x.kappa?.z),
    num(x.kappa?.p), num(x.ci?.kappa?.[0]), num(x.ci?.kappa?.[1]), num(x.alpha), num(x.ci?.alpha?.[0]), num(x.ci?.alpha?.[1]),
    num(x.ci?.alpha_below_667), x.disagreements ?? '', x.units_matched ?? '', num(x.positive_agreement), num(x.strict_alpha)];
  sendCsv(res, 'irr.csv',
    ['Category', 'Units (2+ coders)', 'Units coded by anyone', ...r.coders.map(c => `Share coded: ${c.name}`), 'Pairwise agreement',
      kName, `${kName} SE (H0)`, 'z', 'p (H0: kappa = 0)', 'Kappa 95% CI low', 'Kappa 95% CI high', "Krippendorff's alpha",
      'Alpha 95% CI low', 'Alpha 95% CI high', 'P(alpha < .667)', 'Disagreement units', 'Units coded by 2+ coders',
      'Positive agreement', 'Alpha comparing unit by unit'],
    [...irr.rows.map(x => row(x.name, x, x.per_coder.map(c => num(c.rate)))),
      row('(pooled across categories)', irr.pooled, r.coders.map(() => ''))]);
});
api('get', '/analysis/counts.csv', (req, res) => {
  const { counts, coders, documents, settings } = runAnalysis({ ...req.query, bootstrap: 0 });
  sendCsv(res, 'code-counts.csv',
    ['Category', 'Passages', 'Passages marked by 2+ coders', 'Highlights', 'Share of highlights', `Units coded (${settings.unit})`, 'Share of units', 'Documents with category',
      'Documents analyzed', 'Mean per document', 'SD per document', ...coders.map(c => `Highlights by ${c.name}`),
      ...documents.map(d => `Highlights in ${d.title}`), ...documents.map(d => `Passages in ${d.title}`), 'Chi-square across documents', "Cramer's V", 'Permutation p', 'BH q'],
    counts.rows.map(r => [r.name, r.passages, r.passages_shared, r.highlights, num(r.share), r.units ?? '', num(r.unit_share), r.documents, documents.length,
      num(r.mean_per_document), num(r.sd_per_document), ...r.per_coder, ...r.per_document, ...r.passages_per_document,
      num(r.test?.chi2), num(r.test?.v), num(r.test?.p), num(r.test?.q)]));
});
api('get', '/analysis/cooccurrence.csv', (req, res) => {
  const co = runAnalysis(req.query).cooccurrence || fail(400, 'Co-occurrence needs speaker turn, sentence or line units');
  sendCsv(res, 'cooccurrence.csv',
    ['Code A', 'Code B', 'Both', 'A only', 'B only', 'Neither', 'Expected both', 'Lift', 'Jaccard', 'Phi', 'Odds ratio',
      'OR uses +0.5 correction', 'Fisher p', 'BH q'],
    co.pairs.map(p => [p.a.name, p.b.name, p.both, p.a_only, p.b_only, p.neither, num(p.expected), num(p.lift), num(p.jaccard),
      num(p.phi), num(p.odds_ratio), p.odds_ratio_corrected ? 'yes' : 'no', num(p.p), num(p.q)]));
});

app.use('/api', (err, req, res, next) => {
  const unique = /UNIQUE constraint/.test(err.message);
  const status = err.status || (unique ? 409 : 500);
  if (status === 500) console.error(err);
  res.status(status).json({ error: unique ? 'That name is already in use' : err.message });
});

app.listen(PORT, () => console.log(`Qual coding app on http://localhost:${PORT}${PASSCODE ? '' : '  (no PASSCODE set — anyone can log in)'}`));
