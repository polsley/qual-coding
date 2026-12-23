import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSnapshot, listSnapshots, restoreSnapshot, snapshotPath } from '../snapshots.js';

const SCHEMA = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8').match(/db\.exec\(`([\s\S]*?)`\)/)[1];

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qc-snap-')), dir = path.join(root, 'snapshots');
  const db = new DatabaseSync(path.join(root, 'qual.db'));
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true }); });
  db.exec(SCHEMA);
  db.exec(`INSERT INTO users VALUES (1,'Ana'),(2,'Ben'); INSERT INTO sessions (token,user_id) VALUES ('secret-token',1);
    INSERT INTO documents (id,title,content,uploaded_by) VALUES (1,'One','first text',1),(2,'Two','second text',2);
    INSERT INTO codes (id,name,color,parent_id) VALUES (5,'Child','#000000',9),(9,'Theme','#000000',NULL);
    INSERT INTO tags (id,user_id,name,color,code_id) VALUES (1,1,'a','#000000',5),(2,2,'b','#000000',NULL);
    INSERT INTO annotations (id,doc_id,user_id,tag_id,start_pos,end_pos,quote,memo) VALUES (1,1,1,1,0,5,'first','m'),(2,2,2,2,0,6,'second','')`);
  return { db, dir };
}
const state = db => JSON.stringify(['codes', 'tags', 'annotations'].map(t => db.prepare(`SELECT * FROM ${t} ORDER BY id`).all()));
const quotesFit = db => db.prepare('SELECT COUNT(*) AS n FROM annotations a JOIN documents d ON d.id = a.doc_id WHERE substr(d.content, a.start_pos + 1, a.end_pos - a.start_pos) <> a.quote').get().n === 0;

test('restore brings back merged tags, codes and highlights exactly, and can itself be undone', t => {
  const { db, dir } = setup(t), before = state(db);
  const id = createSnapshot(db, dir, { name: 'Before', by: 'Ana' });
  db.exec(`UPDATE annotations SET tag_id = 2; DELETE FROM tags WHERE id = 1; DELETE FROM codes; INSERT INTO codes (id,name,color) VALUES (5,'New','#111111');
    INSERT INTO annotations (doc_id,user_id,tag_id,start_pos,end_pos,quote) VALUES (1,2,2,0,5,'first')`);
  const after = state(db), undo = createSnapshot(db, dir, { name: 'Undo', automatic: true });
  assert.deepEqual(restoreSnapshot(db, snapshotPath(dir, id)), { highlights: 2, tags: 2, codes: 2, documents: 2 });
  assert.equal(state(db), before);
  restoreSnapshot(db, snapshotPath(dir, undo));
  assert.equal(state(db), after);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('documents: new and renamed ones stay, deleted ones return even if their id was reused', t => {
  const { db, dir } = setup(t), id = createSnapshot(db, dir, { name: 'x' });
  db.exec(`DELETE FROM documents WHERE id = 2; INSERT INTO documents (title,content) VALUES ('Different','other words'); UPDATE documents SET title = 'Renamed' WHERE id = 1`);
  assert.equal(db.prepare("SELECT id FROM documents WHERE title = 'Different'").get().id, 2);
  restoreSnapshot(db, snapshotPath(dir, id));
  assert.deepEqual(db.prepare('SELECT title FROM documents ORDER BY id').all().map(d => d.title), ['Renamed', 'Different', 'Two']);
  assert.equal(db.prepare('SELECT d.title FROM annotations a JOIN documents d ON d.id = a.doc_id WHERE a.id = 2').get().title, 'Two');
  assert.ok(quotesFit(db));
});

test('snapshots leave out login sessions and list their contents', t => {
  const { db, dir } = setup(t), id = createSnapshot(db, dir, { name: 'It’s "mine"', by: 'Ana' });
  assert.ok(!fs.readFileSync(snapshotPath(dir, id)).includes('secret-token'));
  const [s] = listSnapshots(dir);
  assert.deepEqual([s.name, s.created_by, s.automatic, s.highlights, s.tags, s.codes], ['It’s "mine"', 'Ana', false, 2, 2, 2]);
  assert.deepEqual(fs.readdirSync(dir), [`${id}.db`]);
});

test('bad ids and damaged files are refused without touching the data', t => {
  const { db, dir } = setup(t), before = state(db), id = createSnapshot(db, dir, { name: 'x' }), file = snapshotPath(dir, id);
  for (const bad of ['../qual', '..%2Fqual', '', '20260101-000000-00000000']) assert.equal(snapshotPath(dir, bad), null);
  fs.writeFileSync(file, 'garbage'.repeat(1000));
  assert.equal(listSnapshots(dir)[0].damaged, true);
  assert.throws(() => restoreSnapshot(db, file));
  assert.equal(state(db), before);
  const good = createSnapshot(db, dir, { name: 'y' });
  restoreSnapshot(db, snapshotPath(dir, good));
  assert.equal(state(db), before);
});
