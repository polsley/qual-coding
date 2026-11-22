// Reference values computed with statsmodels 0.15, scipy 1.18 and krippendorff 0.8.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../stats.js';

const close = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} != ${b}`);

test('Cohen kappa, SEs and z match statsmodels', () => {
  const r = S.cohenKappa([[20, 5], [10, 15]]);
  close(r.kappa, 0.4);
  close(r.se, 0.12699606293110033);
  close(r.se0, 0.13856406460551018);
  close(r.z, 2.886751345948128);
  close(r.p, 0.003892, 1e-6);
});

test('Cohen kappa is undefined without variation', () => {
  assert.equal(S.cohenKappa([[10, 0], [0, 0]]).kappa, null);
  assert.equal(S.cohenKappa([[0, 0], [0, 0]]), null);
});

test('Fleiss kappa matches Fleiss (1971) example', () => {
  const rows = [[0, 0, 0, 0, 14], [0, 2, 6, 4, 2], [0, 0, 3, 5, 6], [0, 3, 9, 2, 0], [2, 2, 8, 1, 1],
    [7, 7, 0, 0, 0], [3, 2, 6, 3, 0], [2, 5, 3, 2, 2], [6, 5, 2, 1, 0], [0, 2, 2, 3, 7]];
  close(S.fleissKappa(rows.map(c => ({ counts: c, w: 1 })), 14).kappa, 0.20993070442195522);
});

test('Fleiss binary null SE is 2/(N m (m-1))', () => {
  const r = S.fleissKappa([{ counts: [3, 0], w: 4 }, { counts: [1, 2], w: 3 }, { counts: [0, 3], w: 5 }], 3);
  close(r.se0, Math.sqrt(2 / (12 * 3 * 2)));
});

test('Krippendorff alpha: canonical example (Krippendorff 2011) = .743', () => {
  const rows = [[1, 1, null, 1], [2, 2, 3, 2], [3, 3, 3, 3], [3, 3, 3, 3], [2, 2, 2, 2], [1, 2, 3, 4], [4, 4, 4, 4],
    [1, 1, 2, 1], [2, 2, 2, 2], [null, 5, 5, 5], [null, null, 1, 1], [null, 3, null, null]];
  assert.equal(Math.round(S.krippendorffNominal(rows) * 1000) / 1000, 0.743);
});

test('binary fast path equals generic alpha and krippendorff package', () => {
  const rows = [[1, 1, 1], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 0, null], [null, 1, 1]];
  const types = rows.map(r => { const v = r.filter(x => x != null); return { m: v.length, k: v.filter(x => x).length, w: 1 }; });
  const fast = S.binaryAgreement(types);
  close(fast.alpha, 0.4545454545454545);
  close(fast.alpha, S.krippendorffNominal(rows));
  close(fast.agreement, 10 / 14); // 14 coder pairs, 10 agreeing
});

test('Fisher exact test matches scipy', () => {
  close(S.fisherExact(8, 2, 1, 5), 0.034965034965034975);
  close(S.fisherExact(3, 1, 1, 3), 0.48571428571428565);
  close(S.fisherExact(0, 0, 0, 0), 1);
});

test('Benjamini-Hochberg', () => {
  assert.deepEqual(S.bhAdjust([0.01, 0.04, 0.03, 0.2]).map(q => +q.toFixed(6)), [0.04, 0.053333, 0.053333, 0.2]);
});

test('normal two-sided p', () => {
  close(S.pTwoSided(1.959963984540054), 0.05, 1e-8);
  close(S.pTwoSided(0), 1, 1e-8);
});

test('bootstrap is deterministic for a seed', () => {
  const items = [{ v: 1, w: 30 }, { v: 0, w: 20 }];
  const f = its => ({ mean: its.reduce((s, i) => s + i.v * i.w, 0) / its.reduce((s, i) => s + i.w, 0) });
  const a = S.bootstrap(items, 200, 7, f).mean, b = S.bootstrap(items, 200, 7, f).mean;
  assert.deepEqual(a, b);
  const [lo, hi] = S.percentileCI(a, 200);
  assert.ok(lo < 0.6 && hi > 0.6 && lo > 0.3 && hi < 0.9);
});
