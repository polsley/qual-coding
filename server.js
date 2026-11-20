import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import mammoth from 'mammoth';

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
api('delete', '/tags/:id', req => {
  const r = run('DELETE FROM tags WHERE id = ? AND user_id = ?', +req.params.id, req.user.id);
  if (!r.changes) fail(403, 'You can only delete your own tags');
  return { ok: true };
});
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

// ---------- exports ----------
const csvCell = v => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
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

app.use('/api', (err, req, res, next) => {
  const unique = /UNIQUE constraint/.test(err.message);
  const status = err.status || (unique ? 409 : 500);
  if (status === 500) console.error(err);
  res.status(status).json({ error: unique ? 'That name is already in use' : err.message });
});

app.listen(PORT, () => console.log(`Qual coding app on http://localhost:${PORT}${PASSCODE ? '' : '  (no PASSCODE set — anyone can log in)'}`));
