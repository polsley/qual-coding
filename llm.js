// Talks only to the Ollama servers listed in OLLAMA_HOSTS. No project data is sent anywhere else.
import dgram from 'node:dgram';

// "Big GPU=http://192.168.1.7:11434#aa:bb:cc:dd:ee:ff, http://192.168.1.4:11434" -> [{ id, name, url, mac }]
// The name is optional and defaults to host:port; the #MAC enables wake-on-LAN.
export function parseHosts(spec = '') {
  return spec.split(',').map(s => s.trim()).filter(Boolean).map((s, id) => {
    const eq = s.indexOf('=');
    const named = eq > 0 && !s.slice(0, eq).includes('://');
    const [rawUrl, mac = ''] = (named ? s.slice(eq + 1) : s).trim().split('#');
    const url = rawUrl.trim().replace(/\/+$/, '');
    return {
      id, url, name: (named && s.slice(0, eq).trim()) || url.replace(/^https?:\/\//, ''),
      mac: /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(mac.trim()) ? mac.trim() : '',
    };
  });
}

export async function hostStatus(host, timeoutMs = 4000) {
  try {
    const r = await fetch(`${host.url}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(r.statusText);
    const { models = [] } = await r.json();
    return { up: true, models: models.map(m => ({ name: m.name, size: m.size, params: m.details?.parameter_size || '' })) };
  } catch {
    return { up: false, models: [] };
  }
}

export function wake(mac, broadcast = '255.255.255.255') {
  const bytes = Buffer.from(mac.replace(/[:-]/g, ''), 'hex');
  const packet = Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(bytes)]);
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', e => { sock.close(); reject(e); });
    sock.bind(() => {
      sock.setBroadcast(true);
      sock.send(packet, 9, broadcast, e => { sock.close(); e ? reject(e) : resolve(); });
    });
  });
}

// Streams so that slow, large models never hit fetch's header timeout and we can report progress.
export async function chatJSON({ url, model, system, prompt, schema, numCtx = 16384, signal, onChunk }) {
  const r = await fetch(`${url}/api/chat`, {
    method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model, stream: true, format: schema, options: { temperature: 0.2, num_ctx: numCtx },
      messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
    }),
  });
  if (!r.ok) throw new Error(`Ollama: ${(await r.text().catch(() => '')) || r.statusText}`);
  let buf = '', content = '', chars = 0;
  const handle = line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.error) throw new Error(`Ollama: ${msg.error}`);
    content += msg.message?.content || '';
    chars += (msg.message?.content || '').length + (msg.message?.thinking || '').length;
    onChunk?.(chars);
  };
  const decoder = new TextDecoder();
  for await (const part of r.body) {
    buf += decoder.decode(part, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    lines.forEach(handle);
  }
  handle(buf);
  try {
    return JSON.parse(content);
  } catch {
    throw new Error('The model did not return valid JSON. Try again or pick a larger model.');
  }
}

const clip = (s, n) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

// ---------- tag grouping ----------
export const GROUP_SCHEMA = {
  type: 'object', required: ['groups'],
  properties: {
    groups: {
      type: 'array',
      items: {
        type: 'object', required: ['code', 'tags', 'definition', 'inclusion', 'exclusion', 'rationale'],
        properties: {
          code: { type: 'string' }, tags: { type: 'array', items: { type: 'integer' } },
          definition: { type: 'string' }, inclusion: { type: 'string' }, exclusion: { type: 'string' }, rationale: { type: 'string' },
        },
      },
    },
  },
};

export const GROUP_SYSTEM = `You help a qualitative research team with inductive (bottom-up) coding.
Coders highlighted excerpts from documents and labeled each with a short free-text tag. Propose candidate codes for a codebook by grouping tags that express the same underlying concept.
Rules:
- Ground every group in the tag names and example excerpts. Do not invent concepts the data does not show.
- Group tags only when a careful coder would apply the same code to their excerpts. Keep distinct concepts apart; a group with one tag is fine.
- Merge spelling variants, synonyms, singular/plural forms, and different coders' wording for the same idea.
- If tags fit one of the EXISTING CODES, use that code's exact name.
- Code names: 1-5 words, descriptive, close to the coders' own language.
- definition: 1-2 sentences on what the code captures. inclusion: when to apply it. exclusion: what does not belong, and how it differs from similar codes.
- rationale: one short sentence on why these tags belong together. Refer to tags by name, never by number.
- Use each tag number in exactly one group.`;

const codeLine = c => `- ${c.name}${c.definition ? `: ${clip(c.definition, 200)}` : ''}`;

// items: [{ name, coders, uses, samples: [quote] }]
export function groupingPrompt(items, existing) {
  return [
    'EXISTING CODES:', existing.length ? existing.map(codeLine).join('\n') : '(none yet)', '',
    'TAGS:',
    ...items.map((it, i) => [
      `[${i + 1}] "${it.name}" (${it.coders} coder${it.coders === 1 ? '' : 's'}, ${it.uses} highlight${it.uses === 1 ? '' : 's'})`,
      ...it.samples.map(q => `    - "${clip(q, 240)}"`),
    ].join('\n')),
  ].join('\n');
}

// Split items into batches that fit comfortably in the context window.
export function batchItems(items, { maxItems = 40, maxChars = 14000 } = {}) {
  const batches = [];
  let cur = [], size = 0;
  for (const it of items) {
    const n = it.name.length + it.samples.reduce((a, q) => a + Math.min(q.length, 240) + 10, 40);
    if (cur.length && (cur.length >= maxItems || size + n > maxChars)) { batches.push(cur); cur = []; size = 0; }
    cur.push(it);
    size += n;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

// Folds one batch's model output into the running list of proposed groups.
// Each item is used at most once; codes with the same name (case-insensitive) are merged.
export function mergeGroups(groups, batch, output, existingCodes, used = new Set()) {
  for (const g of output?.groups || []) {
    const name = clip(g.code || '', 100);
    const members = [...new Set(g.tags || [])].map(n => batch[n - 1]).filter(it => it && !used.has(it));
    if (!name || !members.length) continue;
    members.forEach(it => used.add(it));
    const key = name.toLowerCase();
    let target = groups.find(x => x.code.toLowerCase() === key);
    if (!target) {
      const existing = existingCodes.find(c => c.name.toLowerCase() === key);
      target = {
        code: existing?.name ?? name, existing_id: existing?.id ?? null, items: [],
        definition: clip(g.definition || '', 2000), inclusion: clip(g.inclusion || '', 2000),
        exclusion: clip(g.exclusion || '', 2000), rationale: clip(g.rationale || '', 500),
      };
      groups.push(target);
    }
    target.items.push(...members);
  }
  return groups;
}

// ---------- similar tags for one target tag ----------
export const SIMILAR_SCHEMA = {
  type: 'object', required: ['matches'],
  properties: {
    matches: {
      type: 'array',
      items: {
        type: 'object', required: ['tag', 'strength', 'reason'],
        properties: { tag: { type: 'integer' }, strength: { type: 'string', enum: ['same', 'related'] }, reason: { type: 'string' } },
      },
    },
  },
};

export const SIMILAR_SYSTEM = `You help a qualitative research team clean up their tags before building a codebook.
Given one TARGET tag (with example excerpts) and a numbered list of CANDIDATE tags, find the candidates that could be merged with the target.
- strength "same": the candidate expresses the same concept (synonym, spelling variant, different wording), so a careful coder would apply one code to both.
- strength "related": clearly overlapping or a narrower/broader version of the target that the team should look at before deciding.
- Judge by meaning, using the excerpts, not by shared words alone. Leave out anything merely on the same broad topic.
- reason: one short sentence. Refer to tags by name, never by number.
- Return an empty list if nothing fits. Most candidates should NOT be listed.`;

export function similarPrompt(target, items) {
  return [
    `TARGET TAG: "${target.name}"`,
    'TARGET EXCERPTS:', target.samples.length ? target.samples.map(q => `- "${clip(q, 300)}"`).join('\n') : '(none)', '',
    'CANDIDATE TAGS:',
    ...items.map((it, i) => `[${i + 1}] "${it.name}"${it.samples[0] ? ` — e.g. "${clip(it.samples[0], 140)}"` : ''}`),
  ].join('\n');
}

// Maps the model's numbered matches back to candidate items, dropping invalid or repeated numbers.
export function collectMatches(batch, output, seen = new Set()) {
  const out = [];
  for (const m of output?.matches || []) {
    const it = batch[m.tag - 1];
    if (!it || seen.has(it)) continue;
    seen.add(it);
    out.push({ item: it, strength: m.strength === 'same' ? 'same' : 'related', reason: clip(m.reason || '', 300) });
  }
  return out;
}

// ---------- definition drafting ----------
export const DEFINE_SCHEMA = {
  type: 'object', required: ['definition', 'inclusion', 'exclusion'],
  properties: { definition: { type: 'string' }, inclusion: { type: 'string' }, exclusion: { type: 'string' } },
};

export const DEFINE_SYSTEM = `You help a qualitative research team write a codebook entry for one code, inductively from the coded excerpts.
Write in plain academic English, grounded only in the excerpts provided.
- definition: 1-3 sentences on what the code captures.
- inclusion: when to apply it, with the kinds of statements that qualify.
- exclusion: what does not belong, especially how it differs from the OTHER CODES listed.`;

export function definePrompt({ name, tagNames, excerpts, otherCodes, current }) {
  return [
    `CODE NAME: ${name}`,
    tagNames.length > 0 && `TAGS MERGED INTO IT: ${tagNames.join('; ')}`,
    current && (current.definition || current.inclusion || current.exclusion) &&
      `CURRENT DRAFT (improve it):\nDefinition: ${current.definition}\nInclusion: ${current.inclusion}\nExclusion: ${current.exclusion}`,
    'OTHER CODES:', otherCodes.length ? otherCodes.map(codeLine).join('\n') : '(none)', '',
    'EXCERPTS:', excerpts.length ? excerpts.map(q => `- "${clip(q, 300)}"`).join('\n') : '(none)',
  ].filter(Boolean).join('\n');
}
