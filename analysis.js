// Turns documents + highlights into units of analysis, then computes inter-rater reliability
// and code co-occurrence using the engine in stats.js.
import {
  association, bhAdjust, binaryAgreement, bootstrap, cohenKappa, fleissKappa, hashSeed, homogeneityTest, mulberry32, percentileCI, popcount,
} from './stats.js';

export const UNITS = ['turn', 'paragraph', 'sentence', 'character'];
export const GROUPINGS = ['code', 'theme', 'tagname'];
export const MAX_CODERS = 30;
const MAX_EXAMPLES = 25;
const PERMUTATIONS = 5000;
const SHIFTS = 200;
const MAX_QUOTES = 15;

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
  // cuts: labels and timestamps inside a turn, which are not part of what was said.
  const turns = [{ speaker: null, start: 0, end: marks[0].at, cuts: [] }];
  marks.forEach((m, i) => {
    const end = marks[i + 1]?.at ?? content.length, last = turns.at(-1);
    if (last.speaker && speakerKey(last.speaker) === speakerKey(m.name)) { last.end = end; last.cuts.push([m.at, m.from]); }
    else turns.push({ speaker: m.name, start: m.from, end, cuts: [] });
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
    turns.forEach(t => push(t.start, t.end, { speaker: t.speaker, cuts: t.cuts }));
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
    const docMarks = [...distinct.values()];
    for (const m of docMarks) marks.push(m);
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
      for (const m of docMarks) {
        for (let i = firstAtOrAfter(segs, m.start + 1, s => s.end); i < segs.length && segs[i].start < m.end; i++) {
          mark(m.key, base + i, coderBit.get(m.user_id));
          m.first ??= base + i;
          m.last = base + i;
        }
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

/**
 * Passages of one category: highlights that touch a common unit are chained together, across coders and however many
 * units they span. Someone who marks one remark and someone who marks the whole exchange around it share a passage.
 */
export function passages(ds, key, marks = ds.marks) {
  const discrete = ds.unit !== 'character', bit = new Map(ds.coders.map((c, i) => [c.id, 1 << i])), byDoc = new Map();
  for (const m of marks) {
    if (m.key !== key || (discrete && m.first === undefined)) continue;
    (byDoc.get(m.doc) || byDoc.set(m.doc, []).get(m.doc)).push(discrete ? { m, lo: m.first, hi: m.last } : { m, lo: m.start, hi: m.end - 1 });
  }
  const out = [];
  for (const [doc, spans] of byDoc) {
    let cur = null;
    for (const { m, lo, hi } of spans.sort((a, b) => a.lo - b.lo)) {
      if (!cur || lo > cur.last) out.push(cur = { doc, first: lo, last: hi, coded: 0, marks: [] });
      cur.last = Math.max(cur.last, hi);
      cur.coded |= bit.get(m.user_id);
      cur.marks.push(m);
    }
  }
  return out;
}

// Signatures when each passage is one unit and every unit outside a passage stays as it is.
function passageSignatures(ds, key, marks) {
  const sigs = [], rest = new Map(ds.docs.map(d => [d, d.units]));
  for (const p of passages(ds, key, marks)) {
    sigs.push({ present: p.doc.present, coded: p.coded, w: 1 });
    rest.set(p.doc, rest.get(p.doc) - (p.last - p.first + 1));
  }
  for (const [d, w] of rest) if (w > 0) sigs.push({ present: d.present, coded: 0, w });
  return mergeSignatures(sigs);
}

function mergeSignatures(sigs) {
  const out = new Map();
  for (const s of sigs) {
    const k = `${s.present}|${s.coded}`;
    (out.get(k) || out.set(k, { ...s, w: 0 }).get(k)).w += s.w;
  }
  return [...out.values()];
}

/**
 * Pooled passage-based alpha expected if coders placed the same highlights without regard to content: each coder's
 * highlights are rotated by a random amount within each document, keeping their number, lengths and spacing.
 */
export function chanceAlpha(ds, draws = SHIFTS) {
  const rand = mulberry32(hashSeed(`${ds.by}|${ds.unit}|shift`)), alphas = [];
  const placed = ds.marks.filter(m => m.first !== undefined);
  for (let b = 0; b < draws; b++) {
    const offset = new Map(), shifted = [];
    for (const m of placed) {
      const k = `${m.doc.id}|${m.user_id}`, n = m.doc.units, base = m.doc.first;
      if (!offset.has(k)) offset.set(k, Math.floor(rand() * n));
      const first = (m.first - base + offset.get(k)) % n, last = first + m.last - m.first;
      shifted.push({ ...m, first: base + first, last: base + Math.min(last, n - 1) });
      if (last >= n) shifted.push({ ...m, first: base, last: base + last - n });
    }
    const a = signatureStats(mergeSignatures(ds.cats.flatMap(c => passageSignatures(ds, c.key, shifted))), ds.coders.length).alpha;
    if (a != null) alphas.push(a);
  }
  return alphas.length ? sum2(alphas) / alphas.length : null;
}

// Of the times a coder applied the category, how often another coder did too (ignores units nobody coded).
function positiveAgreement(sigs) {
  let both = 0, any = 0;
  for (const { present, coded, w } of sigs) {
    const m = popcount(present), k = popcount(coded & present);
    if (m > 1) { both += k * (k - 1) * w; any += k * (m - 1) * w; }
  }
  return any ? both / any : null;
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

const EXAMPLE_CHARS = 600;

/** What was said between two positions, one entry per speaker turn, without timestamps or repeated speaker labels. */
function spoken(doc, start, end) {
  doc.turns ??= segment(doc.content, 'turn');
  return doc.turns.filter(t => t.start < end && t.end > start).map(t => {
    let text = '', at = Math.max(start, t.start);
    const stop = Math.min(end, t.end);
    for (const [from, to] of t.cuts || []) {
      if (to <= at || from >= stop) continue;
      text += doc.content.slice(at, Math.max(at, from)) + ' ';
      at = Math.min(to, stop);
    }
    return { speaker: t.speaker, text: (text + doc.content.slice(at, stop)).replace(/\s+/g, ' ').trim() };
  }).filter(t => t.text);
}
const dialogue = (parts, label) => parts.map(p => (parts.length > 1 && p.speaker ? `${label(p.speaker)}: ` : '') + p.text).join('\n');

// Text of a unit for display. Long units start at the first highlight in question, so the disputed passage is visible.
function exampleText(ds, u, key) {
  let from = u.start;
  if (u.end - u.start > EXAMPLE_CHARS) {
    const starts = ds.marks.filter(m => m.key === key && m.doc === u.doc && m.start < u.end && m.end > u.start).map(m => m.start);
    from = Math.max(u.start, Math.min(...starts));
  }
  const to = Math.min(u.end, from + EXAMPLE_CHARS);
  return (from > u.start ? '…' : '') + dialogue(spoken(u.doc, from, to), s => s) + (to < u.end ? '…' : '');
}

/**
 * Inter-rater reliability per category plus a pooled row. Returns null when fewer than two coders.
 * With `overlap`, overlapping highlights are compared as passages; the unit-by-unit alpha is kept as `strict_alpha`.
 */
export function computeIRR(ds, { bootstrap: B = 1000, maxDraws = 2e8, overlap = false } = {}) {
  const R = ds.coders.length;
  if (R < 2) return null;
  const independent = ds.unit !== 'character';
  const pairable = sum2(ds.units.filter(u => popcount(u.doc.present) >= 2).map(u => u.w));
  let Bused = independent ? Math.min(B, Math.floor(maxDraws / Math.max(1, pairable * ds.cats.length))) : 0;
  if (Bused < 200) Bused = 0;

  const flexible = overlap && independent;
  const allSigs = [], strictSigs = [];
  const rows = ds.cats.map(cat => {
    const strict = collectSignatures(ds, cat.key);
    const sigs = flexible ? passageSignatures(ds, cat.key) : strict;
    allSigs.push(...sigs);
    strictSigs.push(...strict);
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
      const reps = bootstrap(pop, Bused, hashSeed(`${ds.by}|${ds.unit}|${cat.key}|${ds.coders.map(c => c.id)}${flexible ? '|overlap' : ''}`), items => {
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
    const compared = flexible ? passages(ds, cat.key).map(p => ({ doc: p.doc, start: ds.units[p.first].start, end: ds.units[p.last].end, w: 1, coded: p.coded }))
      : ds.units.map((u, i) => ({ ...u, coded: app.get(i) || 0 }));
    compared.forEach(u => {
      const present = u.doc.present, coded = u.coded & present, m = popcount(present), k = popcount(coded);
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
      units_matched: sum2(sigs.filter(s => popcount(s.coded & s.present) >= 2).map(s => s.w)),
      positive_agreement: positiveAgreement(sigs), strict_alpha: flexible ? signatureStats(strict, R).alpha : null,
      coders_using: perCoder.filter(c => c.coded > 0).length, per_coder: perCoder,
      agreement: st.agreement, alpha: st.alpha, kappa: st.kappa, ci, disagreements, examples,
    };
  });
  const pooled = signatureStats(mergeSignatures(allSigs), R);
  if (!independent && pooled.kappa) Object.assign(pooled.kappa, { se: null, se0: null, z: null, p: null });
  const alphas = rows.map(r => r.alpha).filter(a => a != null);
  return {
    method: R === 2 ? 'cohen' : 'fleiss', independent_units: independent,
    bootstrap: { requested: independent ? B : 0, used: Bused },
    pairable_units: pairable, rows,
    overlap: flexible,
    pooled: {
      alpha: pooled.alpha, agreement: pooled.agreement, kappa: pooled.kappa, positive_agreement: positiveAgreement(allSigs),
      strict_alpha: flexible ? signatureStats(mergeSignatures(strictSigs), R).alpha : null,
      chance_alpha: flexible ? chanceAlpha(ds) : null,
    },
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
 * plus a permutation test of whether the share of coded units (or passages) differs between documents (BH-adjusted).
 */
export function computeCounts(ds, { permutations = PERMUTATIONS, overlap = false } = {}) {
  const total = ds.marks.length, discrete = ds.unit !== 'character';
  const rows = ds.cats.map(cat => {
    const marks = ds.marks.filter(m => m.key === cat.key);
    const perDoc = ds.docs.map(d => marks.filter(m => m.doc === d).length);
    const mean = marks.length / ds.docs.length;
    const found = passages(ds, cat.key);
    const row = {
      ...cat, highlights: marks.length, share: total ? marks.length / total : null,
      passages: found.length, passages_shared: found.filter(p => popcount(p.coded) >= 2).length,
      passages_per_document: ds.docs.map(d => found.filter(p => p.doc === d).length),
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
      // With overlap, a long highlight is one observation rather than one per unit it spans.
      const spanned = ds.docs.map(d => found.filter(p => p.doc === d).reduce((n, p) => n + p.last - p.first, 0));
      const [hits, totals] = overlap ? [row.passages_per_document, ds.docs.map((d, j) => d.units - spanned[j])] : [coded, ds.docs.map(d => d.units)];
      row.test = homogeneityTest(hits, totals, permutations, hashSeed(`${ds.by}|${ds.unit}|${cat.key}`));
    }
    return row;
  }).sort((a, b) => b.passages - a.passages || b.highlights - a.highlights || a.name.localeCompare(b.name));
  const tested = rows.filter(r => r.test);
  bhAdjust(tested.map(r => r.test.p)).forEach((q, i) => { tested[i].test.q = q; });
  return {
    total_highlights: total, total_passages: sum2(rows.map(r => r.passages)), uncategorized: ds.uncategorized, permutations,
    uneven_coders: new Set(ds.docs.map(d => popcount(d.present))).size > 1, rows,
  };
}

const words = s => s.split(/\s+/).length;
const GENERIC_SPEAKER = /^(interviewer|interviewee|speaker|participant|moderator|facilitator)\b/i;

/**
 * Candidate quotes per category, one per passage, best first: passages more coders marked, then those with the document's
 * most talkative speaker (normally the interviewee), then a single speaker, then quotable lengths.
 * Uses the shortest highlight that is still a full thought. Speaker names are replaced so quotes can be shared.
 */
export function computeQuotes(ds) {
  const mainSpeaker = new Map(ds.docs.map(d => {
    const said = new Map();
    for (const t of spoken(d, 0, d.content.length)) if (t.speaker) said.set(t.speaker, (said.get(t.speaker) || 0) + words(t.text));
    return [d.id, [...said].sort((a, b) => b[1] - a[1])[0]?.[0]];
  }));
  const rank = q => [q.marked_by.length, q.speakers.includes(mainSpeaker.get(q.doc_id)), q.speakers.length < 2, q.words >= 12 && q.words <= 80].map(Number);
  return Object.fromEntries(ds.cats.map(cat => [cat.key, passages(ds, cat.key).map(p => {
    const options = p.marks.map(m => ({ m, parts: spoken(p.doc, m.start, m.end) })).filter(o => o.parts.length)
      .map(o => ({ ...o, n: words(o.parts.map(t => t.text).join(' ')) })).sort((a, b) => a.n - b.n);
    const best = options.find(o => o.n >= 8) || options.at(-1);
    if (!best) return null;
    const names = [...new Set(best.parts.map(t => t.speaker))];
    return {
      doc_id: p.doc.id, doc_title: p.doc.title, start: best.m.start, end: best.m.end, words: best.n,
      speakers: names.filter(Boolean),
      text: dialogue(best.parts, s => (GENERIC_SPEAKER.test(s) ? s : `Speaker ${names.indexOf(s) + 1}`)),
      marked_by: ds.coders.filter((c, i) => p.coded & (1 << i)).map(c => c.name),
    };
  }).filter(Boolean).sort((a, b) => {
    const ra = rank(a), rb = rank(b), i = ra.findIndex((v, k) => v !== rb[k]);
    return i < 0 ? 0 : rb[i] - ra[i];
  }).slice(0, MAX_QUOTES)]));
}
