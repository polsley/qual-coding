// Turns documents + highlights into units of analysis, then computes inter-rater reliability
// and code co-occurrence using the engine in stats.js.
import {
  association, bhAdjust, binaryAgreement, bootstrap, cohenKappa, fleissKappa, hashSeed, homogeneityTest, percentileCI, popcount,
} from './stats.js';

export const UNITS = ['turn', 'paragraph', 'sentence', 'character'];
export const GROUPINGS = ['code', 'theme', 'tagname'];
export const MAX_CODERS = 30;
const MAX_EXAMPLES = 25;
const PERMUTATIONS = 5000;

// "12.3 15.8 -> Name:" or "No Time Stamp -> Name:", which can also appear in the middle of a line.
const STAMP = /(?:\d[\d:.,]*[ \t]+\d[\d:.,]*|No Time ?Stamp)[ \t]*-{1,2}>[ \t]*(\p{L}[^:\n]{0,59}):/giu;
// "Name:" at the start of a line, optionally after a single timestamp such as "[00:01:02]".
const LABEL = /^[ \t]*(?:[[(]?\d[\d:.,]*[\])]?[ \t]+)?(\p{L}[^:\n]{0,39}):(?=\s)/gmu;
const speakerKey = s => s.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Split a transcript into speaker turns: everything one person says until someone else speaks, however many
 * timestamped lines that spans. Returns null when no speakers can be recognized. Untimed "Name:" labels count only
 * if the name also appears with a timestamp or, in transcripts without timestamps, if at least two labels recur.
 */
export function speakerTurns(content) {
  const found = (re, extra = () => true) => [...content.matchAll(re)].filter(extra)
    .map(m => ({ at: m.index, from: m.index + m[0].length, name: m[1].trim().replace(/\s+/g, ' ') }));
  const stamped = found(STAMP);
  let labels = found(LABEL, m => m[1].trim().split(/\s+/).length <= 4);
  if (stamped.length) {
    const known = new Set(stamped.map(m => speakerKey(m.name)));
    labels = labels.filter(l => known.has(speakerKey(l.name)));
  } else {
    const uses = new Map();
    labels.forEach(l => uses.set(speakerKey(l.name), (uses.get(speakerKey(l.name)) || 0) + 1));
    labels = labels.filter(l => uses.get(speakerKey(l.name)) >= 2);
    if (new Set(labels.map(l => speakerKey(l.name))).size < 2) return null;
  }
  const marks = [...stamped, ...labels].sort((a, b) => a.at - b.at);
  const turns = [{ speaker: null, start: 0, end: marks[0].at }];
  marks.forEach((m, i) => {
    const end = marks[i + 1]?.at ?? content.length, last = turns.at(-1);
    if (last.speaker && speakerKey(last.speaker) === speakerKey(m.name)) last.end = end;
    else turns.push({ speaker: m.name, start: m.from, end });
  });
  return turns;
}

/** Split text into speaker turn, paragraph (= non-empty line) or sentence units, returned as trimmed [start, end) ranges. */
export function segment(content, unit) {
  const out = [];
  const push = (s, e, extra) => {
    while (s < e && /\s/.test(content[s])) s++;
    while (e > s && /\s/.test(content[e - 1])) e--;
    if (e > s) out.push({ start: s, end: e, ...extra });
  };
  if (unit === 'turn') {
    const turns = speakerTurns(content);
    if (!turns) return segment(content, 'paragraph');
    turns.forEach(t => push(t.start, t.end, { speaker: t.speaker }));
    return out;
  }
  const lineRe = /[^\n]+/g;
  let m;
  while ((m = lineRe.exec(content))) {
    const base = m.index, line = m[0];
    if (unit === 'paragraph') { push(base, base + line.length); continue; }
    const endRe = /[.!?…]+["'”’)\]]*(?=\s|$)/g;
    let last = 0, e;
    while ((e = endRe.exec(line))) {
      push(base + last, base + e.index + e[0].length);
      last = e.index + e[0].length;
    }
    push(base + last, base + line.length);
  }
  return out;
}

/** Map each tag to an analysis category: its codebook code, its top-level theme, or its (case-insensitive) name. */
function categorize(by, tags, codes) {
  const codeById = new Map(codes.map(c => [c.id, c]));
  const root = c => {
    const seen = new Set();
    while (c.parent_id && codeById.has(c.parent_id) && !seen.has(c.id)) { seen.add(c.id); c = codeById.get(c.parent_id); }
    return c;
  };
  const cats = new Map(), tagCat = new Map();
  for (const t of tags) {
    let key, info;
    if (by === 'tagname') {
      key = 'tag:' + t.name.toLowerCase();
      info = { name: t.name, color: t.color };
    } else {
      const c = t.code_id && codeById.get(t.code_id);
      if (!c) continue;
      const r = by === 'theme' ? root(c) : c;
      key = 'code:' + r.id;
      info = { name: r.name, color: r.color, code_id: r.id };
    }
    tagCat.set(t.id, key);
    if (!cats.has(key)) cats.set(key, { key, ...info });
  }
  return { cats, tagCat };
}

const firstAtOrAfter = (arr, x, get = v => v) => {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (get(arr[mid]) < x) lo = mid + 1; else hi = mid; }
  return lo;
};

/**
 * Build the unit-by-coder data. A coder counts as having coded a document if they made any highlight in it;
 * otherwise their values for that document are missing (not "absent"). A unit is coded with a category by a
 * coder if one of their highlights in that category overlaps it (turn/sentence/paragraph) or covers it (character).
 * Character units are the non-whitespace characters, grouped into runs with identical coding.
 */
export function buildDataset({ docs, anns, tags, codes, coders, by = 'code', unit = 'sentence' }) {
  if (coders.length > MAX_CODERS) throw new Error(`At most ${MAX_CODERS} coders can be compared at once`);
  const coderBit = new Map(coders.map((c, i) => [c.id, 1 << i]));
  const { cats, tagCat } = categorize(by, tags, codes);
  const annsByDoc = new Map();
  for (const a of anns) if (coderBit.has(a.user_id)) annsByDoc.set(a.doc_id, [...(annsByDoc.get(a.doc_id) || []), a]);

  const units = [], docRecs = [], applied = new Map(), marks = [];
  let uncategorized = 0;
  const mark = (key, u, bit) => {
    const m = applied.get(key) || applied.set(key, new Map()).get(key);
    m.set(u, (m.get(u) || 0) | bit);
  };

  for (const doc of docs) {
    const dAnns = annsByDoc.get(doc.id) || [];
    const present = dAnns.reduce((mask, a) => mask | coderBit.get(a.user_id), 0);
    if (!present) continue;
    const rec = { id: doc.id, title: doc.title, content: doc.content, present, first: units.length };
    docRecs.push(rec);
    const mapped = dAnns.filter(a => tagCat.has(a.tag_id));
    uncategorized += dAnns.length - mapped.length;
    // Merging tags can leave a coder with the same category twice on the same passage; count that once.
    const distinct = new Map(mapped.map(a => {
      const key = tagCat.get(a.tag_id);
      return [`${key}|${a.user_id}|${a.start_pos}|${a.end_pos}`, { key, doc: rec, user_id: a.user_id, start: a.start_pos, end: a.end_pos }];
    }));
    for (const m of distinct.values()) marks.push(m);
    if (unit === 'character') {
      const text = doc.content, pre = new Int32Array(text.length + 1);
      for (let i = 0; i < text.length; i++) pre[i + 1] = pre[i] + (/\s/.test(text[i]) ? 0 : 1);
      const pts = [...new Set([0, text.length, ...mapped.flatMap(a => [a.start_pos, a.end_pos])])]
        .filter(p => p >= 0 && p <= text.length).sort((a, b) => a - b);
      const unitOf = [];
      for (let i = 0; i < pts.length - 1; i++) {
        const w = pre[pts[i + 1]] - pre[pts[i]];
        unitOf.push(w > 0 ? units.push({ doc: rec, start: pts[i], end: pts[i + 1], w }) - 1 : -1);
      }
      for (const a of mapped) {
        for (let i = firstAtOrAfter(pts, a.start_pos); i < pts.length - 1 && pts[i + 1] <= a.end_pos; i++)
          if (unitOf[i] >= 0) mark(tagCat.get(a.tag_id), unitOf[i], coderBit.get(a.user_id));
      }
    } else {
      const segs = segment(doc.content, unit);
      if (unit === 'turn') {
        const speakers = new Map();
        for (const s of segs) if (s.speaker) speakers.set(s.speaker, (speakers.get(s.speaker) || 0) + 1);
        rec.speakers = [...speakers].map(([name, turns]) => ({ name, turns }));
      }
      const base = units.length;
      segs.forEach(s => units.push({ doc: rec, start: s.start, end: s.end, w: 1 }));
      for (const a of mapped) {
        for (let i = firstAtOrAfter(segs, a.start_pos + 1, s => s.end); i < segs.length && segs[i].start < a.end_pos; i++)
          mark(tagCat.get(a.tag_id), base + i, coderBit.get(a.user_id));
      }
    }
    rec.units = units.length - rec.first;
  }
  const catList = [...cats.values()].filter(c => applied.has(c.key)).sort((a, b) => a.name.localeCompare(b.name));
  return { by, unit, coders, units, docs: docRecs, cats: catList, applied, marks, uncategorized };
}

// Stats for one category from its unit "signatures" (which coders were present, which applied the code).
function signatureStats(sigs, R) {
  const full = 2 ** R - 1;
  const types = [], cohen = [[0, 0], [0, 0]], fleiss = new Map();
  for (const { present, coded, w } of sigs) {
    const m = popcount(present), k = popcount(coded);
    types.push({ m, k, w });
    if (R === 2 && present === 3) cohen[coded & 1][(coded >> 1) & 1] += w;
    if (R > 2 && present === full) fleiss.set(k, (fleiss.get(k) || 0) + w);
  }
  const ag = binaryAgreement(types);
  const kappa = R === 2
    ? cohenKappa(cohen)
    : fleissKappa([...fleiss].map(([k, w]) => ({ counts: [R - k, k], w })), R);
  return { ...ag, kappa: kappa && { ...kappa, method: R === 2 ? 'cohen' : 'fleiss' } };
}

function collectSignatures(ds, key) {
  const app = ds.applied.get(key) || new Map(), sigs = new Map();
  ds.units.forEach((u, i) => {
    const present = u.doc.present, coded = (app.get(i) || 0) & present, k = `${present}|${coded}`;
    const s = sigs.get(k) || sigs.set(k, { present, coded, w: 0 }).get(k);
    s.w += u.w;
  });
  return [...sigs.values()];
}

const EXAMPLE_CHARS = 400;
// Text of a unit for display. Long units start at the first highlight in question, so the disputed passage is visible.
function exampleText(ds, u, key) {
  let from = u.start;
  if (u.end - u.start > EXAMPLE_CHARS) {
    const starts = ds.marks.filter(m => m.key === key && m.doc === u.doc && m.start < u.end && m.end > u.start).map(m => m.start);
    from = Math.max(u.start, Math.min(...starts));
  }
  const to = Math.min(u.end, from + EXAMPLE_CHARS);
  let text = u.doc.content.slice(from, to);
  if (ds.unit === 'turn') text = text.replace(STAMP, ' ').replace(/\s+/g, ' ').trim();
  return (from > u.start ? '…' : '') + text + (to < u.end ? '…' : '');
}

/** Inter-rater reliability per category plus a pooled row. Returns null when fewer than two coders. */
export function computeIRR(ds, { bootstrap: B = 1000, maxDraws = 2e8 } = {}) {
  const R = ds.coders.length;
  if (R < 2) return null;
  const independent = ds.unit !== 'character';
  const pairable = sum2(ds.units.filter(u => popcount(u.doc.present) >= 2).map(u => u.w));
  let Bused = independent ? Math.min(B, Math.floor(maxDraws / Math.max(1, pairable * ds.cats.length))) : 0;
  if (Bused < 200) Bused = 0;

  const allSigs = new Map();
  const rows = ds.cats.map(cat => {
    const sigs = collectSignatures(ds, cat.key);
    sigs.forEach(s => {
      const k = `${s.present}|${s.coded}`;
      (allSigs.get(k) || allSigs.set(k, { ...s, w: 0 }).get(k)).w += s.w;
    });
    const st = signatureStats(sigs, R);
    const perCoder = ds.coders.map((c, r) => {
      const bit = 1 << r;
      const present = sum2(sigs.filter(s => s.present & bit).map(s => s.w));
      const coded = sum2(sigs.filter(s => s.coded & bit).map(s => s.w));
      return { id: c.id, name: c.name, coded, present, rate: present ? coded / present : null };
    });
    let ci = null;
    if (Bused) {
      const pop = sigs.filter(s => popcount(s.present) >= 2 && s.w > 0);
      const reps = bootstrap(pop, Bused, hashSeed(`${ds.by}|${ds.unit}|${cat.key}|${ds.coders.map(c => c.id)}`), items => {
        const r = signatureStats(items, R);
        return { alpha: r.alpha, kappa: r.kappa?.kappa ?? null };
      });
      const okAlpha = reps.alpha.filter(v => v != null);
      ci = {
        alpha: percentileCI(reps.alpha, Bused),
        kappa: percentileCI(reps.kappa, Bused),
        alpha_below_667: okAlpha.length >= 0.9 * Bused ? okAlpha.filter(v => v < 0.667).length / okAlpha.length : null,
      };
    }
    const app = ds.applied.get(cat.key);
    const examples = [];
    let disagreements = 0;
    ds.units.forEach((u, i) => {
      const present = u.doc.present, coded = (app.get(i) || 0) & present, m = popcount(present), k = popcount(coded);
      if (m < 2 || k === 0 || k === m) return;
      disagreements += u.w;
      if (examples.length >= MAX_EXAMPLES) return;
      const names = test => ds.coders.filter((c, r) => test(1 << r)).map(c => c.name);
      examples.push({
        doc_id: u.doc.id, doc_title: u.doc.title, start: u.start, end: u.end,
        text: exampleText(ds, u, cat.key),
        applied_by: names(b => coded & b), not_applied_by: names(b => present & b && !(coded & b)),
      });
    });
    if (!independent && st.kappa) Object.assign(st.kappa, { se: null, se0: null, z: null, p: null });
    return {
      ...cat, units: st.units, units_coded: sum2(sigs.filter(s => s.coded && popcount(s.present) >= 2).map(s => s.w)),
      coders_using: perCoder.filter(c => c.coded > 0).length, per_coder: perCoder,
      agreement: st.agreement, alpha: st.alpha, kappa: st.kappa, ci, disagreements, examples,
    };
  });
  const pooled = signatureStats([...allSigs.values()], R);
  if (!independent && pooled.kappa) Object.assign(pooled.kappa, { se: null, se0: null, z: null, p: null });
  const alphas = rows.map(r => r.alpha).filter(a => a != null);
  return {
    method: R === 2 ? 'cohen' : 'fleiss', independent_units: independent,
    bootstrap: { requested: independent ? B : 0, used: Bused },
    pairable_units: pairable, rows,
    pooled: { alpha: pooled.alpha, agreement: pooled.agreement, kappa: pooled.kappa },
    mean_alpha: alphas.length ? alphas.reduce((s, a) => s + a, 0) / alphas.length : null,
  };
}
const sum2 = xs => xs.reduce((s, x) => s + x, 0);

/**
 * Code co-occurrence across units: a unit "has" a category if any selected coder applied it there.
 * Each pair is tested with Fisher's exact test; q-values are Benjamini–Hochberg adjusted across all pairs.
 */
export function computeCooccurrence(ds) {
  if (ds.unit === 'character') return null;
  const N = ds.units.length;
  const members = ds.cats.map(cat => {
    const app = ds.applied.get(cat.key), set = new Uint8Array(N), docs = new Set();
    let n = 0;
    for (const [u, mask] of app) if (mask & ds.units[u].doc.present) { set[u] = 1; n++; docs.add(ds.units[u].doc.id); }
    return { cat, set, n, docs: docs.size };
  }).filter(m => m.n > 0);
  const pairs = [];
  for (let i = 0; i < members.length; i++) {
    for (let j = i + 1; j < members.length; j++) {
      const A = members[i], Bm = members[j];
      let a = 0;
      for (let u = 0; u < N; u++) a += A.set[u] & Bm.set[u];
      const b = A.n - a, c = Bm.n - a, d = N - A.n - Bm.n + a;
      pairs.push({ a: A.cat, b: Bm.cat, both: a, a_only: b, b_only: c, neither: d, ...association(a, b, c, d) });
    }
  }
  const q = bhAdjust(pairs.map(p => p.p));
  pairs.forEach((p, i) => (p.q = q[i]));
  pairs.sort((x, y) => x.p - y.p || y.both - x.both);
  return {
    n_units: N,
    frequencies: members.map(m => ({ ...m.cat, units: m.n, share: N ? m.n / N : null, documents: m.docs }))
      .sort((x, y) => y.units - x.units),
    pairs,
  };
}

/**
 * Descriptive counts per category: highlights (overall, per coder, per document), units and documents reached,
 * plus a permutation test of whether the share of coded units differs between documents (BH-adjusted).
 */
export function computeCounts(ds, { permutations = PERMUTATIONS } = {}) {
  const total = ds.marks.length, discrete = ds.unit !== 'character';
  const rows = ds.cats.map(cat => {
    const marks = ds.marks.filter(m => m.key === cat.key);
    const perDoc = ds.docs.map(d => marks.filter(m => m.doc === d).length);
    const mean = marks.length / ds.docs.length;
    const row = {
      ...cat, highlights: marks.length, share: total ? marks.length / total : null,
      documents: perDoc.filter(n => n > 0).length,
      per_coder: ds.coders.map(c => marks.filter(m => m.user_id === c.id).length), per_document: perDoc,
      mean_per_document: mean,
      sd_per_document: ds.docs.length > 1 ? Math.sqrt(sum2(perDoc.map(n => (n - mean) ** 2)) / (ds.docs.length - 1)) : null,
      units: null, unit_share: null, test: null,
    };
    if (discrete) {
      const coded = ds.docs.map(() => 0), docIndex = new Map(ds.docs.map((d, j) => [d, j]));
      for (const u of ds.applied.get(cat.key).keys()) coded[docIndex.get(ds.units[u].doc)]++;
      row.units = sum2(coded);
      row.unit_share = row.units / ds.units.length;
      row.test = homogeneityTest(coded, ds.docs.map(d => d.units), permutations, hashSeed(`${ds.by}|${ds.unit}|${cat.key}`));
    }
    return row;
  }).sort((a, b) => b.highlights - a.highlights || a.name.localeCompare(b.name));
  const tested = rows.filter(r => r.test);
  bhAdjust(tested.map(r => r.test.p)).forEach((q, i) => { tested[i].test.q = q; });
  return {
    total_highlights: total, uncategorized: ds.uncategorized, permutations,
    uneven_coders: new Set(ds.docs.map(d => popcount(d.present))).size > 1, rows,
  };
}
