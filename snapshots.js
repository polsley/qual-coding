// Named copies of the database that highlights, tags and the codebook can be restored from.
// Each snapshot is a complete SQLite file (without login sessions), so it also works as a backup.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ID = /^\d{8}-\d{6}-[0-9a-f]{8}$/;

export const counts = (db, schema = 'main') => ({ ...db.prepare(`SELECT
  (SELECT COUNT(*) FROM ${schema}.annotations) AS highlights, (SELECT COUNT(*) FROM ${schema}.tags) AS tags,
  (SELECT COUNT(*) FROM ${schema}.codes) AS codes, (SELECT COUNT(*) FROM ${schema}.documents) AS documents`).get() });

/** Path of an existing snapshot, or null. Only ids in our own format are accepted, so requests cannot reach other files. */
export function snapshotPath(dir, id) {
  const file = path.join(dir, `${id}.db`);
  return ID.test(id) && fs.existsSync(file) ? file : null;
}

export function createSnapshot(db, dir, { name, by = '', automatic = false }) {
  fs.mkdirSync(dir, { recursive: true });
  const created_at = new Date().toISOString();
  const id = `${created_at.slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${crypto.randomBytes(4).toString('hex')}`;
  const file = path.join(dir, `${id}.db`), partial = `${file}.partial`;
  try {
    db.prepare('VACUUM INTO ?').run(partial);
    const copy = new DatabaseSync(partial);
    try {
      copy.exec(`PRAGMA secure_delete = ON; DELETE FROM sessions;
        CREATE TABLE snapshot_info (name TEXT, created_by TEXT, created_at TEXT, automatic INTEGER)`);
      copy.prepare('INSERT INTO snapshot_info VALUES (?, ?, ?, ?)').run(name, by, created_at, automatic ? 1 : 0);
    } finally { copy.close(); }
    fs.renameSync(partial, file);
  } finally { fs.rmSync(partial, { force: true }); }
  return id;
}

export function listSnapshots(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.db') && ID.test(f.slice(0, -3))).map(f => {
    const id = f.slice(0, -3), file = path.join(dir, f);
    let snap;
    try {
      snap = new DatabaseSync(file, { readOnly: true });
      const info = snap.prepare('SELECT * FROM snapshot_info').get();
      return { id, ...info, automatic: !!info.automatic, size: fs.statSync(file).size, ...counts(snap) };
    } catch {
      return { id, name: f, created_by: '', created_at: '', automatic: false, damaged: true };
    } finally { snap?.close(); }
  }).sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
}

/**
 * Replace all highlights, tags and codes with the snapshot's. Documents are never removed or changed: ones added
 * since stay (without highlights), and ones deleted since come back. All or nothing.
 */
export function restoreSnapshot(db, file) {
  db.prepare('ATTACH ? AS snap').run(file);
  try {
    if (db.prepare('PRAGMA snap.quick_check').get().quick_check !== 'ok') throw new Error('This snapshot file is damaged');
    const columns = t => db.prepare(`SELECT name FROM pragma_table_info(?, 'main') INTERSECT SELECT name FROM pragma_table_info(?, 'snap')`)
      .all(t, t).map(c => c.name);
    const copy = (table, mapped = {}) => {
      const cols = columns(table);
      db.exec(`INSERT INTO main.${table} (${cols.join(', ')}) SELECT ${cols.map(c => mapped[c] || `s.${c}`).join(', ')} FROM snap.${table} s`);
    };
    const user = col => `(SELECT m.id FROM main.users m JOIN snap.users u ON u.name = m.name WHERE u.id = s.${col})`;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`PRAGMA defer_foreign_keys = ON;
        DELETE FROM main.annotations; DELETE FROM main.tags; DELETE FROM main.codes;
        INSERT OR IGNORE INTO main.users (name) SELECT name FROM snap.users;
        CREATE TEMP TABLE doc_map (old INTEGER PRIMARY KEY, new INTEGER UNIQUE)`);
      // SQLite can reuse the id of a deleted document, so a document only counts as the same if its text is too.
      const same = db.prepare(`SELECT m.id FROM main.documents m JOIN snap.documents s ON s.id = ? AND s.content = m.content
        WHERE m.id NOT IN (SELECT new FROM doc_map) ORDER BY m.id = s.id DESC, m.title = s.title DESC LIMIT 1`);
      const link = db.prepare('INSERT INTO doc_map VALUES (?, ?)');
      const docs = db.prepare(`SELECT s.id FROM snap.documents s LEFT JOIN main.documents m ON m.id = s.id AND m.content = s.content
        ORDER BY m.id IS NULL, s.id`).all();
      for (const { id } of docs) {
        let now = same.get(id)?.id;
        if (now === undefined) {
          const free = !db.prepare('SELECT 1 FROM main.documents WHERE id = ?').get(id);
          now = db.prepare(`INSERT INTO main.documents (id, title, content, uploaded_by, created_at)
            SELECT ?, s.title, s.content, ${user('uploaded_by')}, s.created_at FROM snap.documents s WHERE s.id = ?`).run(free ? id : null, id).lastInsertRowid;
        }
        link.run(id, now);
      }
      copy('codes');
      copy('tags', { user_id: user('user_id') });
      copy('annotations', { user_id: user('user_id'), doc_id: '(SELECT new FROM doc_map WHERE old = s.doc_id)' });
      db.exec('DROP TABLE doc_map');
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  } finally { db.exec('DETACH snap'); }
  return counts(db);
}
