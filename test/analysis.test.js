// Checks the optimized analysis pipeline against a deliberately naive re-implementation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDataset, computeCooccurrence, computeCounts, computeIRR, segment } from '../analysis.js';
import { cohenKappa, fisherExact, fleissKappa, homogeneityTest, krippendorffNominal, mulberry32 } from '../stats.js';

const close = (a, b, msg) => {
  if (a == null || b == null) return assert.equal(a ?? null, b ?? null, msg);
  assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} != ${b}`);
};

test('segmentation', () => {
  const text = 'Hello there. How are you?\n\n  I am "fine!" Thanks\nok';
  const cut = unit => segment(text, unit).map(s => text.slice(s.start, s.end));
  assert.deepEqual(cut('paragraph'), ['Hello there. How are you?', 'I am "fine!" Thanks', 'ok']);
  assert.deepEqual(cut('sentence'), ['Hello there.', 'How are you?', 'I am "fine!"', 'Thanks', 'ok']);
});

const cutTurns = text => segment(text, 'turn').map(s => [s.speaker, text.slice(s.start, s.end)]);

test('speaker turns join timestamped lines and split at mid-line and untimed speaker changes', () => {
  const text = ['0.03 2.5 -> Ann Lee: Hi there', '', 'No Time Stamp -> Bo: Okay sure 23.9 27.5 -> Ann Lee: Yes.', '',
    '27.6 28 -> Ann Lee: Note: go on.', 'unlabeled line', 'Bo: fine', 'Reminder: not a speaker'].join('\n');
  assert.deepEqual(cutTurns(text), [
    ['Ann Lee', 'Hi there'], ['Bo', 'Okay sure'],
    ['Ann Lee', 'Yes.\n\n27.6 28 -> Ann Lee: Note: go on.\nunlabeled line'], ['Bo', 'fine\nReminder: not a speaker'],
  ]);
});

test('speaker turns work without timestamps, with VTT cues, and fall back to lines', () => {
  assert.deepEqual(cutTurns('A: one\nA: two\nB: three\nB: four'), [['A', 'one\nA: two'], ['B', 'three\nB: four']]);
  const vtt = '1\n00:00:01,000 --> 00:00:02,000\nA: x\n\n2\n00:00:02,000 --> 00:00:03,000\nA: y\n\n3\n00:00:03,000 --> 00:00:04,000\nB: z\n\nB: w';
  assert.deepEqual(segment(vtt, 'turn').map(s => s.speaker), [null, 'A', 'B']);
  assert.deepEqual(cutTurns('Just prose.\nNote: one thing.\nMore.'), [[undefined, 'Just prose.'], [undefined, 'Note: one thing.'], [undefined, 'More.']]);
});

test('coders marking different lines of one turn agree by turn but not by line', () => {
  const content = '0 1 -> A: first part\n\n1 2 -> A: middle part\n\n2 3 -> A: last part\n\n3 4 -> B: reply\n\n4 5 -> A: other';
  const at = s => ({ start_pos: content.indexOf(s), end_pos: content.indexOf(s) + s.length });
  const p = {
    docs: [{ id: 1, title: 'D', content }], coders: [{ id: 1, name: 'x' }, { id: 2, name: 'y' }], codes: [{ id: 1, name: 'K', parent_id: null }],
    tags: [{ id: 1, name: 'k', code_id: 1 }, { id: 2, name: 'k', code_id: 1 }],
    anns: [{ doc_id: 1, user_id: 1, tag_id: 1, ...at('first') }, { doc_id: 1, user_id: 2, tag_id: 2, ...at('last') }],
  };
  const alpha = unit => computeIRR(buildDataset({ ...p, unit }), { bootstrap: 0 }).rows[0].alpha;
  assert.equal(alpha('turn'), 1);
  assert.ok(alpha('paragraph') < 0);
});

test('counts: totals add up, exact duplicates count once, uncategorized are reported', () => {
  const p = randomProject(8);
  p.anns.push({ ...p.anns.find(a => p.tags.find(t => t.id === a.tag_id).code_id), id: 9999 });
  const c = computeCounts(buildDataset({ ...p, unit: 'sentence', by: 'code' }), { permutations: 200 });
  const sum = xs => xs.reduce((s, x) => s + x, 0);
  assert.equal(c.total_highlights + c.uncategorized, new Set(p.anns.map(a => [a.doc_id, a.user_id, a.tag_id, a.start_pos, a.end_pos].join())).size);
  assert.equal(sum(c.rows.map(r => r.highlights)), c.total_highlights);
  for (const r of c.rows) {
    assert.equal(sum(r.per_coder), r.highlights);
    assert.equal(sum(r.per_document), r.highlights);
    assert.ok(r.test.q >= r.test.p && r.test.q <= 1);
    assert.equal(r.units, naiveRows(p, p.coders, 'sentence', 'code', r.key).filter(x => x.includes(1)).length);
  }
});

test('homogeneity test: chi-square by hand, permutation p matches Fisher for two equal groups', () => {
  const t = homogeneityTest([8, 2], [20, 20], 20000, 1);
  close(t.chi2, 4.8, 'chi2');
  close(t.v, Math.sqrt(4.8 / 40), 'V');
  const f = fisherExact(8, 12, 2, 18);
  assert.ok(Math.abs(t.p - (f.p ?? f)) < 0.015, `${t.p} vs ${f.p ?? f}`);
  assert.equal(homogeneityTest([3], [9], 10, 1), null);
  assert.equal(homogeneityTest([0, 0], [9, 9], 10, 1), null);
});

function randomProject(seed) {
  const rand = mulberry32(seed), ri = n => (rand() * n) | 0;
  const words = ['trust', 'money', 'stress', 'family', 'advisor', 'lab', 'time', 'help'];
  const docs = Array.from({ length: 4 }, (_, d) => {
    let s = '';
    for (let i = 0; i < 60; i++) s += words[ri(words.length)] + (rand() < 0.15 ? '. ' : rand() < 0.05 ? '\n\n' : rand() < 0.04 ? '\n' : ' ');
    return { id: d + 1, title: 'Doc ' + (d + 1), content: s };
  });
  const coders = [1, 2, 3].map(id => ({ id, name: 'C' + id }));
  const codes = [{ id: 1, name: 'A', parent_id: null }, { id: 2, name: 'B', parent_id: 1 }, { id: 3, name: 'C', parent_id: null }, { id: 4, name: 'D', parent_id: null }];
  const tags = [];
  coders.forEach(c => ['x', 'y', 'z', 'w'].forEach((n, i) => tags.push({ id: tags.length + 1, user_id: c.id, name: i === 3 ? `${n}${c.id}` : n, color: '#000000', code_id: i < 3 ? i + 1 : null })));
  tags.push({ id: 99, user_id: 1, name: 'X', color: '#000000', code_id: 4 });
  const anns = [];
  docs.forEach(d => coders.forEach(c => {
    if (d.id === 4 && c.id === 3) return; // coder 3 never coded doc 4 -> missing
    for (let i = 0; i < 12; i++) {
      const s = ri(d.content.length - 5), e = Math.min(d.content.length, s + 1 + ri(40));
      const own = tags.filter(t => t.user_id === c.id);
      anns.push({ id: anns.length + 1, doc_id: d.id, user_id: c.id, tag_id: own[ri(own.length)].id, start_pos: s, end_pos: e });
    }
  }));
  return { docs, coders, codes, tags, anns };
}

function naiveRows(p, coders, unit, by, catKey) {
  const codeById = new Map(p.codes.map(c => [c.id, c]));
  const catOf = t => {
    if (by === 'tagname') return 'tag:' + t.name.toLowerCase();
    let c = codeById.get(t.code_id);
    if (!c) return null;
    if (by === 'theme') while (c.parent_id) c = codeById.get(c.parent_id);
    return 'code:' + c.id;
  };
  const tagById = new Map(p.tags.map(t => [t.id, t]));
  const rows = [];
  for (const d of p.docs) {
    const da = p.anns.filter(a => a.doc_id === d.id && coders.some(c => c.id === a.user_id));
    const present = coders.map(c => da.some(a => a.user_id === c.id));
    if (!present.some(Boolean)) continue;
    const units = unit === 'character'
      ? [...d.content].map((ch, i) => ({ start: i, end: i + 1, ch })).filter(u => /\S/.test(u.ch))
      : segment(d.content, unit);
    for (const u of units) {
      rows.push(coders.map((c, r) => !present[r] ? null : da.some(a => a.user_id === c.id && catOf(tagById.get(a.tag_id)) === catKey &&
        (unit === 'character' ? a.start_pos <= u.start && a.end_pos >= u.end : a.start_pos < u.end && a.end_pos > u.start)) ? 1 : 0));
    }
  }
  return rows;
}

for (const seed of [1, 2, 3]) {
  for (const unit of ['paragraph', 'sentence', 'character']) {
    for (const by of ['code', 'theme', 'tagname']) {
      for (const nCoders of [2, 3]) {
        test(`IRR pipeline = naive (seed ${seed}, ${unit}, ${by}, ${nCoders} coders)`, () => {
          const p = randomProject(seed);
          const coders = p.coders.slice(0, nCoders);
          const ds = buildDataset({ ...p, coders, unit, by });
          const irr = computeIRR(ds, { bootstrap: 0 });
          assert.ok(irr.rows.length > 0);
          for (const row of irr.rows) {
            const rows = naiveRows(p, coders, unit, by, row.key);
            close(row.alpha, krippendorffNominal(rows), `alpha ${row.name}`);
            const pair = rows.filter(r => r.filter(v => v != null).length >= 2);
            assert.equal(row.units, pair.length);
            assert.equal(row.disagreements, pair.filter(r => new Set(r.filter(v => v != null)).size > 1).length);
            row.per_coder.forEach((pc, i) => assert.equal(pc.coded, rows.filter(r => r[i] === 1).length));
            if (nCoders === 2) {
              const t = [[0, 0], [0, 0]];
              rows.filter(r => r[0] != null && r[1] != null).forEach(r => t[r[0]][r[1]]++);
              close(row.kappa?.kappa, cohenKappa(t)?.kappa, `cohen ${row.name}`);
              if (unit !== 'character') close(row.kappa?.p, cohenKappa(t)?.p, `cohen p ${row.name}`);
            } else {
              const full = rows.filter(r => r.every(v => v != null));
              const f = fleissKappa(full.map(r => { const k = r.filter(v => v).length; return { counts: [3 - k, k], w: 1 }; }), 3);
              close(row.kappa?.kappa, f?.kappa, `fleiss ${row.name}`);
            }
          }
        });
      }
    }
  }
  test(`co-occurrence = naive (seed ${seed})`, () => {
    const p = randomProject(seed);
    const ds = buildDataset({ ...p, coders: p.coders, unit: 'sentence', by: 'code' });
    const co = computeCooccurrence(ds);
    const has = key => naiveRows(p, p.coders, 'sentence', 'code', key).map(r => r.some(v => v === 1));
    for (const pr of co.pairs) {
      const A = has(pr.a.key), B = has(pr.b.key);
      assert.equal(pr.both, A.filter((v, i) => v && B[i]).length);
      assert.equal(pr.a_only, A.filter((v, i) => v && !B[i]).length);
      assert.equal(pr.neither, A.filter((v, i) => !v && !B[i]).length);
      assert.ok(pr.q >= pr.p - 1e-15 && pr.q <= 1);
    }
  });
}

test('bootstrap CI brackets the estimate and is reproducible', () => {
  const p = randomProject(5);
  const ds = buildDataset({ ...p, coders: p.coders.slice(0, 2), unit: 'sentence', by: 'code' });
  const a = computeIRR(ds, { bootstrap: 500 }), b = computeIRR(ds, { bootstrap: 500 });
  assert.equal(a.bootstrap.used, 500);
  assert.deepEqual(a.rows.map(r => r.ci), b.rows.map(r => r.ci));
  for (const r of a.rows) if (r.ci?.alpha) assert.ok(r.ci.alpha[0] <= r.alpha + 0.05 && r.ci.alpha[1] >= r.alpha - 0.05);
});

test('character units never report p-values or bootstrap CIs', () => {
  const p = randomProject(6);
  const irr = computeIRR(buildDataset({ ...p, coders: p.coders.slice(0, 2), unit: 'character', by: 'code' }), { bootstrap: 1000 });
  assert.equal(irr.bootstrap.used, 0);
  irr.rows.forEach(r => { assert.equal(r.ci, null); assert.equal(r.kappa?.p ?? null, null); });
});

test('fewer than two coders -> no IRR, but co-occurrence still works', () => {
  const p = randomProject(7);
  const ds = buildDataset({ ...p, coders: p.coders.slice(0, 1), unit: 'sentence', by: 'code' });
  assert.equal(computeIRR(ds), null);
  assert.ok(computeCooccurrence(ds).pairs.length > 0);
});
