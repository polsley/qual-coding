// Small, dependency-free statistics engine (agreement + association statistics).
// Each function is checked against scipy / statsmodels / krippendorff in test/.

export const sum = xs => xs.reduce((s, x) => s + x, 0);

export function popcount(x) {
  let n = 0;
  for (; x; x &= x - 1) n++;
  return n;
}

// Deterministic PRNG so bootstrap results are reproducible.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashSeed(str) {
  let h = 2166136261;
  for (const ch of str) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
  return h >>> 0;
}

// Complementary error function (Numerical Recipes erfcc, fractional error < 1.2e-7).
export function erfc(x) {
  const z = Math.abs(x), t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 +
    t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}
export const pTwoSided = z => Math.min(1, erfc(Math.abs(z) / Math.SQRT2));

// Linear-interpolation quantile (R type 7 / numpy default) of an ascending array.
export function quantile(sorted, p) {
  if (!sorted.length) return null;
  const h = (sorted.length - 1) * p, lo = Math.floor(h);
  return lo + 1 < sorted.length ? sorted[lo] + (h - lo) * (sorted[lo + 1] - sorted[lo]) : sorted[lo];
}

/**
 * Cohen's kappa for a square contingency table of counts (rows = rater 1, cols = rater 2).
 * Standard errors follow Fleiss, Cohen & Everitt (1969), as in SAS PROC FREQ / statsmodels:
 * `se` is the asymptotic SE (for CIs), `se0` the SE under H0: kappa = 0 (for the z-test).
 */
export function cohenKappa(table) {
  const k = table.length, n = sum(table.map(sum));
  if (!n) return null;
  const p = table.map(r => r.map(v => v / n));
  const row = p.map(sum), col = p[0].map((_, j) => sum(p.map(r => r[j])));
  const po = sum(p.map((r, i) => r[i])), pe = sum(row.map((r, i) => r * col[i]));
  if (pe >= 1 - 1e-12) return { n, po, pe, kappa: null };
  const kappa = (po - pe) / (1 - pe);
  let A = 0, B = 0, s0 = 0;
  for (let i = 0; i < k; i++) {
    A += p[i][i] * (1 - (row[i] + col[i]) * (1 - kappa)) ** 2;
    s0 += row[i] * col[i] * (row[i] + col[i]);
    for (let j = 0; j < k; j++) if (i !== j) B += p[i][j] * (col[i] + row[j]) ** 2;
  }
  B *= (1 - kappa) ** 2;
  const C = (kappa - pe * (1 - kappa)) ** 2;
  const se = Math.sqrt(Math.max(0, A + B - C) / ((1 - pe) ** 2 * n));
  const se0 = Math.sqrt(Math.max(0, pe + pe * pe - s0) / ((1 - pe) ** 2 * n));
  const z = se0 > 0 ? kappa / se0 : null;
  return { n, po, pe, kappa, se, se0, z, p: z == null ? null : pTwoSided(z) };
}

/**
 * Fleiss' kappa. `items` = [{ counts: [n_cat0, n_cat1, ...], w }] where each counts array sums to m raters;
 * w is how many identical subjects the row stands for. SE under H0 from Fleiss, Nee & Landis (1979).
 */
export function fleissKappa(items, m) {
  const N = sum(items.map(it => it.w));
  if (!N || m < 2) return null;
  const q = items[0].counts.length;
  const pj = Array.from({ length: q }, (_, j) => sum(items.map(it => it.w * it.counts[j])) / (N * m));
  const Pbar = sum(items.map(it => it.w * sum(it.counts.map(c => c * (c - 1))))) / (N * m * (m - 1));
  const Pe = sum(pj.map(p => p * p));
  if (Pe >= 1 - 1e-12) return { n: N, po: Pbar, pe: Pe, kappa: null };
  const kappa = (Pbar - Pe) / (1 - Pe);
  const spq = sum(pj.map(p => p * (1 - p)));
  const var0 = (2 / (N * m * (m - 1))) * (spq ** 2 - sum(pj.map(p => p * (1 - p) * (1 - 2 * p)))) / spq ** 2;
  const se0 = Math.sqrt(Math.max(0, var0));
  const z = se0 > 0 ? kappa / se0 : null;
  return { n: N, po: Pbar, pe: Pe, kappa, se0, z, p: z == null ? null : pTwoSided(z) };
}

/**
 * Krippendorff's alpha, nominal metric, any number of coders, missing values allowed.
 * `rows` = one array per unit with each coder's value (null/undefined = missing).
 */
export function krippendorffNominal(rows) {
  const o = new Map(), nc = new Map();
  for (const row of rows) {
    const vals = row.filter(v => v != null);
    const m = vals.length;
    if (m < 2) continue;
    const cnt = new Map();
    vals.forEach(v => cnt.set(v, (cnt.get(v) || 0) + 1));
    for (const [c, a] of cnt) {
      nc.set(c, (nc.get(c) || 0) + a);
      for (const [k, b] of cnt) {
        if (c === k) continue;
        o.set(c, (o.get(c) || 0) + (a * b) / (m - 1));
      }
    }
  }
  const n = sum([...nc.values()]);
  const Do = sum([...o.values()]);
  const De = n * n - sum([...nc.values()].map(x => x * x));
  return De > 0 ? 1 - ((n - 1) * Do) / De : null;
}

/**
 * Binary-data summary used by the IRR report. `types` = [{ m, k, w }]: w units in which m coders gave a
 * value and k of them applied the code. Returns Krippendorff's alpha (nominal) and pairwise % agreement.
 */
export function binaryAgreement(types) {
  let n0 = 0, n1 = 0, Do = 0, agree = 0, pairs = 0, units = 0;
  for (const { m, k, w } of types) {
    if (m < 2 || !w) continue;
    units += w;
    n1 += w * k;
    n0 += w * (m - k);
    Do += (w * 2 * k * (m - k)) / (m - 1);
    agree += w * ((k * (k - 1)) / 2 + ((m - k) * (m - k - 1)) / 2);
    pairs += (w * m * (m - 1)) / 2;
  }
  const n = n0 + n1;
  return {
    units,
    alpha: n0 > 0 && n1 > 0 ? 1 - ((n - 1) * Do) / (2 * n0 * n1) : null,
    agreement: pairs ? agree / pairs : null,
  };
}

/**
 * Fisher's exact test for a 2x2 table [[a, b], [c, d]], two-sided p computed like R's fisher.test:
 * sum of the probabilities of all tables (same margins) no more likely than the observed one.
 */
const logFact = [0];
function lf(n) {
  for (let i = logFact.length; i <= n; i++) logFact[i] = logFact[i - 1] + Math.log(i);
  return logFact[n];
}
export function fisherExact(a, b, c, d) {
  const r1 = a + b, r2 = c + d, c1 = a + c, c2 = b + d, n = r1 + r2;
  const base = lf(r1) + lf(r2) + lf(c1) + lf(c2) - lf(n);
  const logP = x => base - lf(x) - lf(r1 - x) - lf(c1 - x) - lf(r2 - c1 + x);
  const obs = logP(a);
  let p = 0;
  for (let x = Math.max(0, c1 - r2); x <= Math.min(r1, c1); x++) {
    const v = logP(x);
    if (v <= obs + 1e-7) p += Math.exp(v);
  }
  return Math.min(1, p);
}

// Benjamini–Hochberg false discovery rate adjustment.
export function bhAdjust(ps) {
  const m = ps.length, order = ps.map((_, i) => i).sort((i, j) => ps[i] - ps[j]), q = new Array(m);
  let min = 1;
  for (let r = m - 1; r >= 0; r--) {
    min = Math.min(min, (ps[order[r]] * m) / (r + 1));
    q[order[r]] = min;
  }
  return q;
}

// Association measures for a 2x2 table [[a, b], [c, d]].
export function association(a, b, c, d) {
  const n = a + b + c + d, r1 = a + b, r2 = c + d, c1 = a + c, c2 = b + d;
  const den = Math.sqrt(r1 * r2 * c1 * c2);
  const zero = !a || !b || !c || !d;
  const [A, B, C, D] = zero ? [a + 0.5, b + 0.5, c + 0.5, d + 0.5] : [a, b, c, d];
  const expected = n ? (r1 * c1) / n : 0;
  return {
    jaccard: a + b + c ? a / (a + b + c) : null,
    phi: den ? (a * d - b * c) / den : null,
    odds_ratio: (A * D) / (B * C),
    odds_ratio_corrected: zero,
    expected,
    lift: expected ? a / expected : null,
    p: fisherExact(a, b, c, d),
  };
}

/**
 * Nonparametric bootstrap over units. `items` = [{ w, ...}] (integer weights); `statFn(items)` returns an
 * object of numbers (or nulls). Returns, for each stat, the replicate values that were defined.
 */
export function bootstrap(items, B, seed, statFn) {
  const total = sum(items.map(it => it.w));
  const idx = new Int32Array(total);
  let pos = 0;
  items.forEach((it, i) => { idx.fill(i, pos, pos + it.w); pos += it.w; });
  const rand = mulberry32(seed), counts = new Float64Array(items.length), out = {};
  for (let b = 0; b < B; b++) {
    counts.fill(0);
    for (let i = 0; i < total; i++) counts[idx[(rand() * total) | 0]]++;
    const res = statFn(items.map((it, i) => ({ ...it, w: counts[i] })));
    for (const [k, v] of Object.entries(res)) (out[k] ||= []).push(v);
  }
  return out;
}

// Percentile CI from bootstrap replicates; null if too many replicates were undefined (e.g. no variation).
export function percentileCI(values, B, level = 0.95) {
  const ok = values.filter(v => v != null && Number.isFinite(v)).sort((a, b) => a - b);
  if (!B || ok.length < 0.9 * B) return null;
  return [quantile(ok, (1 - level) / 2), quantile(ok, 1 - (1 - level) / 2)];
}

/**
 * Does the share of coded units differ between documents? coded[j] of totals[j] units in document j are coded.
 * Pearson chi-square with a Monte Carlo permutation p-value (valid for small counts) and Cramér's V.
 */
export function homogeneityTest(coded, totals, B, seed) {
  const n = sum(coded), N = sum(totals);
  if (totals.filter(t => t > 0).length < 2 || n === 0 || n === N) return null;
  const spread = (counts, k) => counts.reduce((s, o, j) => (totals[j] ? s + (o - (k * totals[j]) / N) ** 2 / totals[j] : s), 0);
  const observed = spread(coded, n);
  const chi2 = observed * N * (1 / n + 1 / (N - n));
  const pool = totals.flatMap((t, j) => Array(t).fill(j));
  const draws = Math.min(n, N - n), rand = mulberry32(seed);
  let extreme = 0;
  for (let b = 0; b < B; b++) {
    const counts = totals.map(() => 0);
    for (let i = 0; i < draws; i++) {
      const k = i + Math.floor(rand() * (N - i));
      [pool[i], pool[k]] = [pool[k], pool[i]];
      counts[pool[i]]++;
    }
    if (spread(counts, draws) >= observed - 1e-9) extreme++;
  }
  return { chi2, v: Math.sqrt(chi2 / N), p: (extreme + 1) / (B + 1) };
}
