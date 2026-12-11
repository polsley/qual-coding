import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchItems, collectMatches, groupingPrompt, mergeGroups, parseHosts, similarPrompt } from '../llm.js';

test('parseHosts reads optional names, URLs and optional wake-on-LAN MACs', () => {
  assert.deepEqual(parseHosts(' Big GPU = http://a:11434/#AA:BB:CC:DD:EE:FF , http://b:11434,'), [
    { id: 0, name: 'Big GPU', url: 'http://a:11434', mac: 'AA:BB:CC:DD:EE:FF' },
    { id: 1, name: 'b:11434', url: 'http://b:11434', mac: '' },
  ]);
  assert.equal(parseHosts('http://a:1/?x=1')[0].name, 'a:1/?x=1');
  assert.deepEqual(parseHosts(''), []);
  assert.equal(parseHosts('http://a#nope')[0].mac, '');
});

const item = (name, n = 1) => ({ name, tag_ids: [name.length], coders: 1, uses: n, samples: Array(n).fill('x'.repeat(100)) });

test('batchItems respects item and size limits and keeps order', () => {
  const items = Array.from({ length: 25 }, (_, i) => item('t' + i, 3));
  const batches = batchItems(items, { maxItems: 10, maxChars: 100000 });
  assert.deepEqual(batches.map(b => b.length), [10, 10, 5]);
  assert.deepEqual(batches.flat(), items);
  assert.ok(batchItems(items, { maxItems: 100, maxChars: 1000 }).every(b => b.length <= 3));
});

test('groupingPrompt numbers tags from 1 and lists existing codes', () => {
  const p = groupingPrompt([item('stress'), item('worry')], [{ name: 'Anxiety', definition: 'Feeling anxious' }]);
  assert.match(p, /- Anxiety: Feeling anxious/);
  assert.match(p, /\[1\] "stress"/);
  assert.match(p, /\[2\] "worry"/);
});

test('mergeGroups validates indices, uses each tag once and merges by name', () => {
  const a = item('stress'), b = item('worry'), c = item('money');
  const existing = [{ id: 7, name: 'Finances' }];
  const groups = [], used = new Set();
  mergeGroups(groups, [a, b, c], { groups: [
    { code: 'Anxiety', tags: [1, 2, 2, 99], definition: 'd' },
    { code: 'finances', tags: [3, 1] },
    { code: 'Empty', tags: [42] },
  ] }, existing, used);
  assert.deepEqual(groups.map(g => [g.code, g.existing_id, g.items.map(i => i.name)]),
    [['Anxiety', null, ['stress', 'worry']], ['Finances', 7, ['money']]]);
  const d = item('nerves');
  mergeGroups(groups, [d], { groups: [{ code: 'ANXIETY', tags: [1] }] }, existing, used);
  assert.deepEqual(groups[0].items.map(i => i.name), ['stress', 'worry', 'nerves']);
  assert.equal(used.size, 4);
  assert.deepEqual(mergeGroups([], [a], null, existing), []);
});

test('similarPrompt lists target excerpts and numbered candidates', () => {
  const p = similarPrompt({ name: 'stress', samples: ['I am stressed'] }, [item('worry'), { ...item('money'), samples: [] }]);
  assert.match(p, /TARGET TAG: "stress"/);
  assert.match(p, /- "I am stressed"/);
  assert.match(p, /\[1\] "worry" — e\.g\./);
  assert.match(p, /\[2\] "money"$/m);
});

test('collectMatches drops invalid and repeated numbers and normalizes strength', () => {
  const a = item('worry'), b = item('nerves');
  const seen = new Set();
  const out = collectMatches([a, b], { matches: [
    { tag: 2, strength: 'same', reason: 'r' }, { tag: 2, strength: 'related' }, { tag: 0 }, { tag: 7 }, { tag: 1, strength: 'weird' },
  ] }, seen);
  assert.deepEqual(out.map(m => [m.item.name, m.strength]), [['nerves', 'same'], ['worry', 'related']]);
  assert.deepEqual(collectMatches([a, b], { matches: [{ tag: 1, strength: 'same' }] }, seen), []);
  assert.deepEqual(collectMatches([a], null), []);
});
