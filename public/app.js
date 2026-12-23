const view = document.getElementById('view');
const topbar = document.getElementById('topbar');
const PALETTE = ['#f6c344', '#7cc576', '#5fb3e6', '#e57fb5', '#f08a4b', '#a58be0', '#4fc9b4', '#e45f5f', '#b5c94f', '#8fa3b8', '#d9a066', '#6fd0e8'];
let me = null;
let cleanup = null;
let codebookState = null;
let analysisState = null;
let llmHosts = null;

// ---------- helpers ----------
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false || k === 'value') continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') Object.entries(v).forEach(([p, val]) => el.style.setProperty(p, val));
    else if (['checked', 'selected', 'disabled', 'hidden', 'open', 'draggable'].includes(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  appendKids(el, kids);
  if (props?.value != null) el.value = props.value;
  return el;
}
// Like el.append/replaceChildren, but flattens arrays and skips null/false (as h() does).
function appendKids(el, kids) {
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
}
function setKids(el, ...kids) {
  el.replaceChildren();
  appendKids(el, kids);
}
const dot = c => h('span', { class: 'dot', style: { '--c': c } });
const chip = (c, ...kids) => h('span', { class: 'chip', style: { '--c': c } }, ...kids);
const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const coderColor = id => PALETTE[(id * 7) % PALETTE.length];

let toastTimer;
function toast(msg, ok = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = ok ? 'ok' : '';
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 4000);
}
window.addEventListener('unhandledrejection', e => { if (!e.reason?.silent) toast(e.reason?.message || String(e.reason)); });

async function api(method, url, body) {
  const r = await fetch('api' + url, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  const data = r.headers.get('content-type')?.includes('json') ? await r.json() : null;
  if (r.status === 401 && url !== '/login') {
    showLogin();
    throw Object.assign(new Error('Not logged in'), { silent: true });
  }
  if (!r.ok) throw new Error(data?.error || r.statusText);
  return data;
}
const GET = u => api('GET', u);
const POST = (u, b) => api('POST', u, b || {});
const PATCH = (u, b) => api('PATCH', u, b);
const DEL = u => api('DELETE', u);

function b64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function modal(title, body, actions) {
  const dlg = h('dialog', { class: 'modal' },
    h('form', { method: 'dialog' }, h('h3', {}, title), body, h('div', { class: 'row end' }, actions)));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  return dlg;
}

// ---------- auth & routing ----------
async function showLogin() {
  me = null;
  cleanup?.();
  topbar.hidden = true;
  const cfg = await fetch('api/config').then(r => r.json());
  const name = h('input', { required: true, autofocus: true, autocomplete: 'name', placeholder: 'e.g. Maria' });
  const pass = cfg.passcodeRequired && h('input', { type: 'password', required: true });
  const err = h('p', { class: 'error' });
  view.replaceChildren(h('form', {
    class: 'card login',
    onsubmit: async e => {
      e.preventDefault();
      try { me = await POST('/login', { name: name.value, passcode: pass?.value }); start(); } catch (x) { err.textContent = x.message; }
    },
  },
  h('h1', {}, 'Qual Coding'),
  h('p', { class: 'muted' }, 'Use the same name every time so your highlights stay together.'),
  h('label', {}, 'Your name', name),
  pass && h('label', {}, 'Project passcode', pass),
  err,
  h('button', { class: 'primary' }, 'Continue')));
  name.focus();
}

function start() {
  topbar.hidden = false;
  document.getElementById('whoami').textContent = me.name;
  route();
}
document.getElementById('logout').onclick = async () => { await POST('/logout'); showLogin(); };

async function route() {
  if (!me) return;
  const [path, qs] = location.hash.replace(/^#\/?/, '').split('?');
  const [name, id] = path.split('/');
  const section = name === 'doc' ? 'docs' : name || 'docs';
  document.querySelectorAll('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === section));
  cleanup?.();
  cleanup = null;
  view.replaceChildren();
  if (name === 'doc') return docView(+id, new URLSearchParams(qs || ''));
  if (name === 'codebook') return codebookView();
  if (name === 'analysis') return analysisView();
  return docsView();
}
window.addEventListener('hashchange', route);

// ---------- documents list ----------
async function docsView() {
  const docs = await GET('/documents');
  const fileInput = h('input', {
    type: 'file', multiple: true, accept: '.txt,.md,.markdown,.docx,.text,.vtt,.srt', hidden: true,
    onchange: async () => {
      let n = 0;
      for (const f of fileInput.files) {
        try { await POST('/documents', { file: { name: f.name, data: b64(await f.arrayBuffer()) } }); n++; } catch (e) { toast(`${f.name}: ${e.message}`); }
      }
      if (n) toast(`Uploaded ${plural(n, 'document')}`, true);
      route();
    },
  });
  const title = h('input', { placeholder: 'Title' });
  const text = h('textarea', { rows: 8, placeholder: 'Paste transcript or field notes here' });

  const table = docs.length
    ? h('table', { class: 'docs' },
      h('thead', {}, h('tr', {}, ['Title', 'Uploaded by', 'Added', 'My highlights', 'All highlights', 'Coders', ''].map(t => h('th', {}, t)))),
      h('tbody', {}, docs.map(d => h('tr', {},
        h('td', {}, h('a', { href: `#/doc/${d.id}` }, d.title)),
        h('td', {}, d.uploader || '—'),
        h('td', {}, new Date(d.created_at.replace(' ', 'T') + 'Z').toLocaleDateString()),
        h('td', { class: 'num' }, d.my_annotations),
        h('td', { class: 'num' }, d.annotations),
        h('td', { class: 'num' }, d.coders),
        h('td', { class: 'actions' },
          h('button', { class: 'link', onclick: async () => {
            const t = prompt('Rename document', d.title);
            if (t) { await PATCH(`/documents/${d.id}`, { title: t }); route(); }
          } }, 'Rename'),
          h('button', { class: 'link danger', onclick: async () => {
            if (confirm(`Delete "${d.title}" and all ${d.annotations} highlights on it? This cannot be undone.`)) { await DEL(`/documents/${d.id}`); route(); }
          } }, 'Delete'))))))
    : h('div', { class: 'empty' }, 'No documents yet. Upload some files to get started.');

  view.append(h('section', { class: 'page' },
    h('div', { class: 'row' }, h('h2', {}, 'Documents'), h('div', { class: 'spacer' }),
      h('label', { class: 'button primary' }, 'Upload files…', fileInput)),
    h('p', { class: 'muted' }, 'Accepts .docx, .txt and .md (several at once). Text is extracted without formatting so highlights stay anchored. Convert PDFs to .docx or .txt first.'),
    table,
    h('details', { class: 'card paste' }, h('summary', {}, 'Or paste text'),
      title, text,
      h('button', { class: 'primary', onclick: async () => {
        await POST('/documents', { title: title.value, text: text.value });
        toast('Document added', true);
        route();
      } }, 'Add document'))));
}

// ---------- coding view ----------
async function docView(id, params) {
  let [doc, anns, myTags, codes, users] = await Promise.all([
    GET(`/documents/${id}`), GET(`/documents/${id}/annotations`), GET('/tags?mine=1'), GET('/codes'), GET('/users')]);
  const focusId = +params.get('ann') || null;
  const focusAnn = anns.find(a => a.id === focusId);
  const fs = +params.get('start'), fe = +params.get('end');
  const focusRange = fe > fs && fs >= 0 && fe <= doc.content.length ? { start_pos: fs, end_pos: fe, id: 'focus', focus: true } : null;
  const st = {
    show: focusRange || (focusAnn && focusAnn.user_id !== me.id) ? 'all' : localStorage.qcShow || 'mine',
    colorBy: localStorage.qcColorBy || 'tag',
    tagFilter: null,
    pending: null,
  };
  const ac = new AbortController();
  let pop = null;
  cleanup = () => { ac.abort(); closePop(); };

  const textEl = h('div', { class: 'doc-text' });
  const side = h('aside', { class: 'doc-side' });
  const showSel = h('select', { onchange: () => { st.show = localStorage.qcShow = showSel.value; st.tagFilter = null; renderAll(); } },
    h('option', { value: 'mine' }, 'My highlights'),
    h('option', { value: 'all' }, 'Everyone’s highlights'),
    users.filter(u => u.id !== me.id).map(u => h('option', { value: 'u:' + u.id }, `Only ${u.name}`)));
  showSel.value = st.show;
  const colorSel = h('select', { onchange: () => { st.colorBy = localStorage.qcColorBy = colorSel.value; renderAll(); } },
    h('option', { value: 'tag' }, 'Color by tag'), h('option', { value: 'coder' }, 'Color by coder'), h('option', { value: 'code' }, 'Color by codebook code'));
  colorSel.value = st.colorBy;

  view.append(h('div', { class: 'docview' },
    h('div', { class: 'doc-main' },
      h('div', { class: 'doc-toolbar' },
        h('a', { href: '#/docs', class: 'back' }, '← Documents'),
        h('h2', {}, doc.title), h('div', { class: 'spacer' }), showSel, colorSel),
      h('p', { class: 'muted hint' }, 'Select text to tag it. Click a highlight to see, edit or delete it.'),
      textEl),
    side));

  const inScope = a => st.show === 'mine' ? a.user_id === me.id : st.show === 'all' ? true : a.user_id === +st.show.slice(2);
  const visible = () => anns.filter(a => inScope(a) && (!st.tagFilter || a.tag_id === st.tagFilter));
  const colorOf = a => st.colorBy === 'coder' ? coderColor(a.user_id) : st.colorBy === 'code' ? a.code_color || '#cccccc' : a.tag_color;

  function renderText() {
    const list = visible();
    if (st.pending) list.push({ ...st.pending, id: 'pending', pending: true });
    if (focusRange) list.push(focusRange);
    const pts = [...new Set([0, doc.content.length, ...list.flatMap(a => [a.start_pos, a.end_pos])])].sort((a, b) => a - b);
    const frag = document.createDocumentFragment();
    for (let i = 0; i < pts.length - 1; i++) {
      const s = pts[i], e = pts[i + 1], t = doc.content.slice(s, e);
      const cov = list.filter(a => a.start_pos <= s && a.end_pos >= e);
      if (!cov.length) { frag.append(t); continue; }
      const real = cov.filter(a => !a.pending && !a.focus);
      const pending = cov.some(a => a.pending), focused = cov.some(a => a.focus);
      const top = real.length ? real.reduce((x, y) => (y.end_pos - y.start_pos < x.end_pos - x.start_pos ? y : x)) : null;
      const mark = h('mark', {
        class: 'hl' + (real.length > 1 ? ' overlap' : '') + (pending ? ' pending' : '') + (focused ? ' focus-range' : ''),
        'data-ids': real.map(a => a.id).join(' '),
        title: real.map(a => `${a.tag} (${a.coder})`).join(', '),
      }, t);
      if (top && !pending) mark.style.setProperty('--c', colorOf(top));
      frag.append(mark);
    }
    textEl.replaceChildren(frag);
  }

  function renderSide() {
    const scoped = anns.filter(inScope);
    const groups = new Map();
    scoped.forEach(a => {
      const g = groups.get(a.tag_id) || { id: a.tag_id, name: a.tag, color: colorOf(a), coder: a.coder, n: 0 };
      g.n++;
      groups.set(a.tag_id, g);
    });
    const tagList = [...groups.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
    const list = visible();
    setKids(side,
      h('h3', {}, 'Tags in view'),
      tagList.length ? h('div', { class: 'tag-list' }, tagList.map(g => h('button', {
        class: 'tag-row' + (st.tagFilter === g.id ? ' active' : ''),
        onclick: () => { st.tagFilter = st.tagFilter === g.id ? null : g.id; renderAll(); },
      }, dot(g.color), h('span', { class: 'grow' }, g.name, st.show !== 'mine' && h('span', { class: 'muted' }, ` · ${g.coder}`)), h('span', { class: 'count' }, g.n))))
        : h('p', { class: 'muted' }, 'No highlights yet.'),
      st.tagFilter && h('button', { class: 'link', onclick: () => { st.tagFilter = null; renderAll(); } }, 'Clear tag filter'),
      h('h3', {}, `Highlights (${list.length})`),
      h('div', { class: 'ann-list' }, list.map(a => h('div', { class: 'ann-item', onclick: () => scrollToAnn(a.id) },
        h('div', {}, chip(colorOf(a), a.tag), st.show !== 'mine' && h('span', { class: 'muted small' }, ' ' + a.coder)),
        h('div', { class: 'quote' }, trunc(a.quote, 140)),
        a.memo && h('div', { class: 'memo' }, a.memo)))));
  }

  function renderAll() { renderText(); renderSide(); }

  function scrollToAnn(aid) {
    const marks = textEl.querySelectorAll(`mark[data-ids~="${aid}"]`);
    if (!marks.length) return;
    marks[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
    marks.forEach(m => { m.classList.remove('flash'); void m.offsetWidth; m.classList.add('flash'); });
  }

  function closePop() {
    pop?.remove();
    pop = null;
    if (st.pending) { st.pending = null; renderText(); }
  }
  function openPop(rect, ...kids) {
    pop?.remove();
    pop = h('div', { class: 'popover' }, ...kids);
    document.body.append(pop);
    const w = pop.offsetWidth;
    pop.style.left = Math.max(8, Math.min(rect.left + window.scrollX, window.scrollX + document.documentElement.clientWidth - w - 8)) + 'px';
    pop.style.top = rect.bottom + window.scrollY + 8 + 'px';
    return pop;
  }

  function offsetOf(node, off) {
    const r = document.createRange();
    r.selectNodeContents(textEl);
    r.setEnd(node, off);
    return r.toString().length;
  }

  textEl.addEventListener('mouseup', e => setTimeout(() => {
    const sel = getSelection();
    if (!sel.rangeCount || sel.isCollapsed) {
      const mark = e.target.closest?.('mark.hl');
      if (mark?.dataset.ids) showAnnPopover(mark);
      return;
    }
    const r = sel.getRangeAt(0);
    if (!textEl.contains(r.commonAncestorContainer)) return;
    let s = offsetOf(r.startContainer, r.startOffset), en = offsetOf(r.endContainer, r.endOffset);
    while (s < en && /\s/.test(doc.content[s])) s++;
    while (en > s && /\s/.test(doc.content[en - 1])) en--;
    if (en <= s) return;
    const rect = r.getBoundingClientRect();
    sel.removeAllRanges();
    st.pending = { start_pos: s, end_pos: en };
    renderText();
    showTagPopover(rect);
  }), { signal: ac.signal });

  document.addEventListener('mousedown', e => { if (pop && !pop.contains(e.target)) closePop(); }, { signal: ac.signal });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closePop(); }, { signal: ac.signal });

  async function refreshTags() { myTags = await GET('/tags?mine=1'); }

  function tagPicker(onPick, placeholder) {
    const input = h('input', { placeholder, autocomplete: 'off' });
    const sorted = [...myTags].sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name));
    const tagChips = sorted.map(t => h('button', { type: 'button', class: 'chip', style: { '--c': t.color }, 'data-name': t.name.toLowerCase(), onclick: () => onPick({ tag_id: t.id }) }, t.name));
    const codeChips = codes.map(c => h('button', { type: 'button', class: 'chip', style: { '--c': c.color }, 'data-name': c.name.toLowerCase(), onclick: () => onPick({ code_id: c.id }) }, c.name));
    input.addEventListener('input', () => {
      const q = input.value.trim().toLowerCase();
      [...tagChips, ...codeChips].forEach(b => (b.hidden = q && !b.dataset.name.includes(q)));
    });
    input.addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (input.value.trim()) onPick({ tag_name: input.value.trim() });
    });
    return { input, el: [
      input,
      tagChips.length > 0 && h('div', { class: 'picker-section' }, h('div', { class: 'small muted' }, 'My tags'), h('div', { class: 'chips' }, tagChips)),
      codeChips.length > 0 && h('div', { class: 'picker-section' }, h('div', { class: 'small muted' }, 'Codebook codes'), h('div', { class: 'chips' }, codeChips)),
    ] };
  }

  function showTagPopover(rect) {
    const memo = h('textarea', { rows: 2, placeholder: 'Memo (optional)' });
    const save = async body => {
      const a = await POST('/annotations', { doc_id: id, ...st.pending, memo: memo.value, ...body });
      anns.push(a);
      anns.sort((x, y) => x.start_pos - y.start_pos);
      st.pending = null;
      closePop();
      renderAll();
      await refreshTags();
    };
    const picker = tagPicker(save, 'Type a new or existing tag, press Enter');
    openPop(rect,
      h('div', { class: 'quote small' }, '“' + trunc(doc.content.slice(st.pending.start_pos, st.pending.end_pos), 160) + '”'),
      picker.el, memo,
      h('div', { class: 'row end' },
        h('button', { onclick: closePop }, 'Cancel'),
        h('button', { class: 'primary', onclick: () => picker.input.value.trim() ? save({ tag_name: picker.input.value.trim() }) : toast('Type or pick a tag') }, 'Save')));
    picker.input.focus();
  }

  function showAnnPopover(mark) {
    const ids = mark.dataset.ids.split(' ').map(Number);
    const rect = mark.getBoundingClientRect();
    const update = (a, upd) => { Object.assign(a, upd); renderAll(); };
    const card = a => {
      const mine = a.user_id === me.id;
      const memoEl = h('div', { class: 'memo' }, a.memo || (mine ? h('span', { class: 'muted' }, 'No memo') : ''));
      const box = h('div', { class: 'ann-card' },
        h('div', { class: 'row' }, chip(colorOf(a), a.tag), h('span', { class: 'muted small' }, a.coder),
          a.code && h('span', { class: 'small badge' }, 'code: ' + a.code)),
        h('div', { class: 'quote small' }, trunc(a.quote, 200)),
        memoEl,
        mine && h('div', { class: 'row' },
          h('button', { class: 'link', onclick: () => {
            const ta = h('textarea', { rows: 3, value: a.memo });
            setKids(memoEl, ta, h('button', { class: 'primary small', onclick: async () => {
              update(a, await PATCH(`/annotations/${a.id}`, { memo: ta.value }));
              showAnnPopover(textEl.querySelector(`mark[data-ids~="${a.id}"]`));
            } }, 'Save memo'));
            ta.focus();
          } }, 'Edit memo'),
          h('button', { class: 'link', onclick: () => {
            const picker = tagPicker(async body => {
              update(a, await PATCH(`/annotations/${a.id}`, body));
              await refreshTags();
              closePop();
            }, 'New tag name, press Enter');
            setKids(box, h('div', { class: 'small muted' }, `Change tag for “${trunc(a.quote, 60)}”`), picker.el);
            picker.input.focus();
          } }, 'Change tag'),
          h('button', { class: 'link danger', onclick: async () => {
            if (!confirm('Delete this highlight?')) return;
            await DEL(`/annotations/${a.id}`);
            anns = anns.filter(x => x.id !== a.id);
            closePop();
            renderAll();
          } }, 'Delete')));
      return box;
    };
    openPop(rect, anns.filter(a => ids.includes(a.id)).map(card));
  }

  renderAll();
  if (focusId) setTimeout(() => scrollToAnn(focusId), 50);
  if (focusRange) setTimeout(() => textEl.querySelector('.focus-range')?.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50);
}

// ---------- local LLM helpers ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Server + model chooser. Pick a server first, then its models are fetched live.
// Remembers the last server and the last model used on each server; offers wake-on-LAN for sleeping servers.
function llmPicker() {
  const saved = JSON.parse(localStorage.qcLlm || '{}');
  const lastModel = saved.models || {};
  const hosts = llmHosts.hosts;
  const cur = () => hosts.find(x => String(x.id) === hostSel.value);
  const save = () => {
    const host = cur();
    if (host && modelSel.value) lastModel[host.name] = modelSel.value;
    localStorage.qcLlm = JSON.stringify({ host: host?.name, models: lastModel });
  };
  const info = h('span', { class: 'muted small' });
  const hostSel = h('select', { class: 'small', onchange: () => { save(); query(); } },
    h('option', { value: '' }, 'Choose a server…'),
    hosts.map(x => h('option', { value: String(x.id), title: x.url }, x.name)));
  const modelSel = h('select', { class: 'small', hidden: true, onchange: save });
  const retryBtn = h('button', { type: 'button', class: 'small', hidden: true, onclick: () => query() }, 'Retry');
  const wakeBtn = h('button', { type: 'button', class: 'small', hidden: true, onclick: async () => {
    const host = cur();
    await POST('/llm/wake', { host: host.id });
    for (let i = 0; i < 36 && el.isConnected && cur() === host; i++) {
      wakeBtn.hidden = retryBtn.hidden = true;
      info.textContent = `Wake signal sent. Waiting for ${host.name} to come up… (${i * 5}s)`;
      await sleep(5000);
      if (cur() !== host || await query()) return;
    }
  } }, 'Wake server');
  let seq = 0;
  // Returns true once the selected server has answered with its model list.
  async function query() {
    const host = cur(), n = ++seq;
    modelSel.hidden = wakeBtn.hidden = retryBtn.hidden = true;
    if (!host) { info.textContent = ''; return false; }
    info.textContent = `Asking ${host.name} for its models…`;
    const s = await GET(`/llm/hosts/${host.id}/models`);
    if (n !== seq) return false;
    if (!s.up || !s.models.length) {
      info.textContent = s.up ? `${host.name} has no models installed.` : `${host.name} is not responding.`;
      wakeBtn.hidden = s.up || !host.wake;
      retryBtn.hidden = false;
      return false;
    }
    setKids(modelSel, h('option', { value: '' }, 'Choose a model…'),
      s.models.map(m => h('option', { value: m.name }, m.params ? `${m.name} (${m.params})` : m.name)));
    if (s.models.some(m => m.name === lastModel[host.name])) modelSel.value = lastModel[host.name];
    modelSel.hidden = false;
    info.textContent = '';
    return true;
  }
  const el = h('div', { class: 'row' }, hostSel, modelSel, retryBtn, wakeBtn, info);
  const start = hosts.find(x => x.name === saved.host) || (hosts.length === 1 && hosts[0]);
  if (start) { hostSel.value = String(start.id); query(); }
  return {
    el,
    get() {
      if (!cur()) throw new Error('Choose a server first.');
      if (modelSel.hidden || !modelSel.value) throw new Error('Choose a model.');
      save();
      return { host: cur().id, model: modelSel.value };
    },
  };
}

// Polls a background LLM job until it finishes. Aborting the signal cancels it on the server.
async function runJob(id, onProgress, signal) {
  for (;;) {
    await sleep(1500);
    if (signal?.aborted) {
      DEL(`/llm/jobs/${id}`).catch(() => {});
      throw Object.assign(new Error('Cancelled'), { silent: true });
    }
    const j = await GET(`/llm/jobs/${id}`);
    if (j.status === 'done') return j.result;
    if (j.status !== 'running') throw new Error(j.error || `Job ${j.status}`);
    onProgress?.(j.progress);
  }
}

// ---------- review & codebook ----------
async function codebookView() {
  const st = codebookState ||= { q: '', coder: '', unassigned: false, sort: 'name', selected: new Set(), focus: null };
  let tags = [], codes = [], users = [];
  const ac = new AbortController();
  cleanup = () => { ac.abort(); st.llmSimilar?.ctrl.abort(); };

  const cols = h('div', { class: 'codebook' });
  const excerptCol = h('section', { class: 'col excerpts' });
  view.append(h('section', { class: 'page wide' },
    h('div', { class: 'row' },
      h('h2', {}, 'Review & Codebook'), h('div', { class: 'spacer' }),
      h('button', { onclick: () => load() }, 'Refresh'),
      h('button', { onclick: snapshotDialog, title: 'Save or restore all highlights, tags and codes' }, 'Snapshots'),
      h('a', { class: 'button', href: 'api/export/codebook.csv' }, 'Codebook CSV'),
      h('a', { class: 'button', href: 'api/export/codebook.json' }, 'Codebook JSON'),
      h('a', { class: 'button', href: 'api/export/excerpts.csv' }, 'All excerpts CSV')),
    h('p', { class: 'muted' }, 'Everyone’s tags are listed on the left. Select tags (or drag them) onto a code to merge them. Drag a code onto another code to nest it. Click any tag or code to read its excerpts.'),
    cols));

  async function load() {
    [tags, codes, users, llmHosts] = await Promise.all([GET('/tags'), GET('/codes'), GET('/users'), llmHosts || GET('/llm/hosts')]);
    const ids = new Set(tags.map(t => t.id));
    st.selected.forEach(i => ids.has(i) || st.selected.delete(i));
    const f = st.focus;
    if (f && (f.type === 'selection' ? !st.selected.size : !(f.type === 'tag' ? tags : codes).some(x => x.id === f.id))) st.focus = null;
    render();
    loadExcerpts();
  }
  window.addEventListener('focus', () => { if (!document.querySelector('dialog[open]')) load(); }, { signal: ac.signal });

  const codeById = id => codes.find(c => c.id === id);
  const dragData = e => { try { return JSON.parse(e.dataTransfer.getData('text/plain')); } catch { return {}; } };
  function dropTarget(el, onDrop) {
    el.addEventListener('dragover', e => { e.preventDefault(); el.classList.add('over'); });
    el.addEventListener('dragleave', e => { if (!el.contains(e.relatedTarget)) el.classList.remove('over'); });
    el.addEventListener('drop', async e => { e.preventDefault(); e.stopPropagation(); el.classList.remove('over'); await onDrop(dragData(e)); });
    return el;
  }
  const dragTags = ids => e => {
    e.stopPropagation();
    e.dataTransfer.setData('text/plain', JSON.stringify({ tags: ids.some(i => st.selected.has(i)) ? [...new Set([...st.selected, ...ids])] : ids }));
  };
  async function assign(tagIds, codeId) {
    await POST('/tags/assign', { tag_ids: tagIds, code_id: codeId });
    tagIds.forEach(i => st.selected.delete(i));
    if (st.focus?.type === 'selection' && !st.selected.size && codeId) st.focus = { type: 'code', id: codeId };
    await load();
  }
  function setFocus(f) { st.focus = f; render(); loadExcerpts(); }
  function selChanged() {
    if (st.focus?.type === 'selection' && !st.selected.size) st.focus = null;
    render();
    loadExcerpts();
  }
  function codeSelect(ids, label = 'Add to code…') {
    const s = h('select', { class: 'small', onchange: async () => { if (s.value) await assign(ids, +s.value); } },
      h('option', { value: '' }, label), codes.map(c => h('option', { value: c.id }, c.name)));
    return s;
  }

  function render() { setKids(cols, tagsCol(), codesCol(), excerptCol); }

  function tagsCol() {
    const listEl = h('div', { class: 'tag-groups' });
    const fill = () => {
      const q = st.q.trim().toLowerCase();
      const filtered = tags.filter(t => (!q || t.name.toLowerCase().includes(q)) && (!st.coder || t.user_id === +st.coder) && (!st.unassigned || !t.code_id));
      const groups = new Map();
      filtered.forEach(t => { const k = t.name.toLowerCase(); groups.set(k, [...(groups.get(k) || []), t]); });
      const uses = g => g.reduce((n, t) => n + t.uses, 0);
      const sorted = [...groups.values()];
      if (st.sort !== 'name') sorted.sort((a, b) => (st.sort === 'most' ? uses(b) - uses(a) : uses(a) - uses(b)) || a[0].name.localeCompare(b[0].name));
      setKids(listEl, (sorted.length ? sorted.map(group => {
        const ids = group.map(t => t.id);
        const allSel = ids.every(i => st.selected.has(i));
        return h('div', { class: 'tag-group', draggable: true, ondragstart: dragTags(ids) },
          h('div', { class: 'group-head' },
            h('input', { type: 'checkbox', checked: allSel, title: 'Select all coders’ versions', onchange: () => {
              ids.forEach(i => (allSel ? st.selected.delete(i) : st.selected.add(i)));
              selChanged();
            } }),
            h('strong', {}, group[0].name),
            h('span', { class: 'muted small' }, `${group.length > 1 ? ` · ${group.length} coders` : ''} · ${plural(uses(group), 'excerpt')}`)),
          group.map(t => h('div', {
            class: 'tag-line' + (st.focus?.type === 'tag' && st.focus.id === t.id ? ' focused' : ''),
            draggable: true, ondragstart: dragTags([t.id]),
          },
          h('input', { type: 'checkbox', checked: st.selected.has(t.id), onchange: e => {
            e.target.checked ? st.selected.add(t.id) : st.selected.delete(t.id);
            selChanged();
          } }),
          dot(t.color),
          h('button', { class: 'link grow left', onclick: () => setFocus({ type: 'tag', id: t.id }) },
            t.coder, h('span', { class: 'muted small' }, ` · ${plural(t.uses, 'excerpt')}`)),
          t.code ? h('span', { class: 'badge clickable', title: 'Assigned code', onclick: () => setFocus({ type: 'code', id: t.code_id }) }, t.code)
            : h('span', { class: 'badge muted' }, 'unassigned'))));
      }) : [h('div', { class: 'empty' }, tags.length ? 'No tags match.' : 'No one has tagged anything yet.')]));
    };
    fill();

    const sel = [...st.selected];
    const unassigned = tags.filter(t => !t.code_id);
    const unused = tags.filter(t => !t.uses);

    return h('section', { class: 'col' },
      h('div', { class: 'col-head' }, h('h3', {}, `All tags (${tags.length})`),
        h('div', { class: 'row' },
          unused.length > 0 && h('button', { class: 'small danger', onclick: () => deleteTags(unused.map(t => t.id)), title: 'Delete tags that are not used by any highlight' }, `Delete unused (${unused.length})`),
          llmHosts.hosts.length > 0 && (unassigned.length > 0 || st.suggestions) && h('button', { class: 'small', onclick: suggestDialog, title: 'Ask a local LLM to propose codes from tag names and excerpts' },
            st.suggestions ? 'Review LLM suggestions' : 'Suggest codes (LLM)'))),
      h('div', { class: 'filters' },
        h('input', { type: 'search', placeholder: 'Search tags', value: st.q, oninput: e => { st.q = e.target.value; fill(); } }),
        h('select', { value: st.coder, onchange: e => { st.coder = e.target.value; fill(); } },
          h('option', { value: '' }, 'All coders'), users.map(u => h('option', { value: String(u.id) }, u.name))),
        h('select', { value: st.sort, 'aria-label': 'Sort tags', onchange: e => { st.sort = e.target.value; fill(); } },
          h('option', { value: 'name' }, 'Sort: name (A–Z)'), h('option', { value: 'most' }, 'Sort: most excerpts'), h('option', { value: 'fewest' }, 'Sort: fewest excerpts')),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.unassigned, onchange: e => { st.unassigned = e.target.checked; fill(); } }), 'Unassigned only')),
      sel.length > 0 && h('div', { class: 'selbar' },
        h('strong', {}, `${sel.length} selected`),
        h('button', { class: 'small', onclick: () => setFocus({ type: 'selection' }) }, 'Compare excerpts'),
        h('button', { class: 'primary small', onclick: () => codeDialog(null, sel) }, 'New code from selected'),
        h('button', { class: 'small', onclick: () => mergeDialog(sel), title: 'Combine the selected tags into one tag name' }, sel.length > 1 ? 'Merge tags' : 'Rename tag'),
        codes.length > 0 && codeSelect(sel),
        h('button', { class: 'small', onclick: () => assign(sel, null) }, 'Unassign'),
        h('button', { class: 'small danger', onclick: () => deleteTags(sel) }, 'Delete'),
        h('button', { class: 'link small', onclick: () => { st.selected.clear(); selChanged(); } }, 'Clear')),
      listEl);
  }

  function mergeDialog(ids) {
    const chosen = tags.filter(t => ids.includes(t.id));
    const focused = st.focus?.type === 'tag' && chosen.find(t => t.id === st.focus.id);
    const byUses = [...chosen].sort((a, b) => b.uses - a.uses)[0];
    const name = h('input', { required: true, value: (focused || byUses).name });
    const coders = [...new Set(chosen.map(t => t.coder))];
    const dlg = modal(chosen.length > 1 ? `Merge ${plural(chosen.length, 'tag')}` : 'Rename tag',
      h('div', { class: 'form' },
        h('label', {}, 'Merged tag name', name),
        h('datalist', { id: 'merge-names' }, [...new Set(chosen.map(t => t.name))].map(n => h('option', { value: n }))),
        h('div', { class: 'chips' }, chosen.map(t => chip(t.color, `${t.name} · ${t.coder} (${t.uses})`))),
        h('p', { class: 'muted small' },
          `Each coder’s selected tags become one tag with this name, and their highlights move to it. Highlights stay with the coder who made them, so reliability statistics are unaffected. `,
          coders.length > 1 && `This renames tags belonging to ${coders.join(', ')}. `,
          'No highlights are deleted.')),
      [h('button', { type: 'button', onclick: () => dlg.close() }, 'Cancel'), h('button', { class: 'primary' }, chosen.length > 1 ? 'Merge' : 'Rename')]);
    name.setAttribute('list', 'merge-names');
    name.select();
    dlg.querySelector('form').addEventListener('submit', async e => {
      e.preventDefault();
      try {
        const r = await POST('/tags/merge', { tag_ids: ids, name: name.value });
        dlg.close();
        ids.forEach(i => st.selected.delete(i));
        st.focus = r.tag_ids.length === 1 ? { type: 'tag', id: r.tag_ids[0] } : null;
        if (r.tag_ids.length > 1) { r.tag_ids.forEach(i => st.selected.add(i)); st.focus = { type: 'selection' }; }
        await load();
        toast(`Merged into “${name.value.trim()}”`, true);
      } catch (x) { toast(x.message); }
    });
  }

  async function deleteTags(ids) {
    const chosen = tags.filter(t => ids.includes(t.id));
    const ok = chosen.filter(t => t.user_id === me.id || !t.uses);
    const kept = chosen.length - ok.length;
    const lost = ok.reduce((n, t) => n + t.uses, 0);
    if (!ok.length) return toast('You can only delete your own tags, or other coders’ tags that have no highlights');
    if (!confirm([
      `Delete ${plural(ok.length, 'tag')}?`,
      lost > 0 && `This also deletes ${plural(lost, 'highlight')} you made with them.`,
      kept > 0 && `${plural(kept, 'tag')} from other coders still have highlights and will be kept.`,
      'This cannot be undone.',
    ].filter(Boolean).join('\n\n'))) return;
    const r = await POST('/tags/delete', { tag_ids: ok.map(t => t.id) });
    ids.forEach(i => st.selected.delete(i));
    await load();
    toast(`Deleted ${plural(r.deleted, 'tag')}`, true);
  }

  async function snapshotDialog() {
    const contents = s => [plural(s.highlights, 'highlight'), plural(s.tags, 'tag'), plural(s.codes, 'code')].join(', ');
    const name = h('input', { class: 'grow', required: true, maxlength: 100, placeholder: 'e.g. Before merging single-excerpt codes', 'aria-label': 'Snapshot name' });
    const save = h('button', { class: 'primary' }, 'Save snapshot');
    const now = h('p', { class: 'small' }), list = h('div', { class: 'form' });
    let current;
    const button = (label, cls, fn) => h('button', { type: 'button', class: 'small ' + cls, onclick: async e => {
      e.target.disabled = true;
      try { await fn(); } catch (x) { if (!x.silent) toast(x.message); } finally { e.target.disabled = false; }
    } }, label);
    const refresh = async () => {
      const r = await GET('/snapshots');
      current = r.current;
      now.textContent = `Right now: ${contents(current)}.`;
      setKids(list, r.snapshots.length ? r.snapshots.map(row) : h('p', { class: 'muted' }, 'No snapshots yet.'));
    };
    const row = s => h('div', { class: 'suggestion' },
      h('div', { class: 'row' }, h('strong', { class: 'grow' }, s.name), s.automatic && h('span', { class: 'badge' }, 'automatic')),
      h('div', { class: 'muted small' }, s.damaged ? 'This file cannot be read.'
        : `${new Date(s.created_at).toLocaleString()} · ${s.created_by} · ${contents(s)}`),
      h('div', { class: 'row' },
        !s.damaged && button('Restore', '', async () => {
          if (!confirm([`Go back to “${s.name}”?`,
            `This replaces everyone’s highlights, tags and codes (now ${contents(current)}) with the snapshot’s (${contents(s)}). Work that any coder did since then is removed.`,
            'The current state is saved as a snapshot first, so you can undo this. Documents added since then stay.'].join('\n\n'))) return;
          await POST(`/snapshots/${s.id}/restore`);
          st.suggestions = st.focus = null;
          st.llmSimilar?.ctrl.abort();
          st.llmSimilar = null;
          st.selected.clear();
          await Promise.all([load(), refresh()]);
          toast(`Restored “${s.name}”`, true);
        }),
        h('a', { class: 'button small', href: `api/snapshots/${s.id}/download` }, 'Download'),
        h('div', { class: 'spacer' }),
        button('Delete', 'danger', async () => {
          if (!confirm(`Delete the snapshot “${s.name}”? You will no longer be able to go back to it. Your current work is not affected.`)) return;
          await DEL(`/snapshots/${s.id}`);
          await refresh();
        })));
    const dlg = modal('Snapshots', h('div', { class: 'form' },
      h('p', { class: 'muted small' }, 'A snapshot saves every coder’s highlights, tags and the codebook, so you can go back after trying something.'),
      now, h('div', { class: 'row' }, name, save), list),
    h('button', { type: 'button', onclick: () => dlg.close() }, 'Close'));
    dlg.classList.add('wide');
    dlg.querySelector('form').addEventListener('submit', async e => {
      e.preventDefault();
      save.disabled = true;
      try {
        await POST('/snapshots', { name: name.value });
        name.value = '';
        await refresh();
        toast('Snapshot saved', true);
      } catch (x) { if (!x.silent) toast(x.message); } finally { save.disabled = false; }
    });
    await refresh();
  }

  function suggestDialog() {
    const sel = [...st.selected];
    const picker = llmPicker();
    const names = new Set(tags.filter(t => !t.code_id).map(t => t.name.toLowerCase())).size;
    const scope = h('select', {},
      sel.length > 0 && h('option', { value: 'sel' }, `The ${plural(sel.length, 'selected tag')}`),
      h('option', { value: 'all' }, `All unassigned tags (${plural(names, 'distinct name')})`));
    const btn = (label, onclick, cls = '') => h('button', { type: 'button', class: cls, onclick }, label);
    const body = h('div', { class: 'form' }), foot = h('div', { class: 'row' });
    let ctrl;
    const dlg = modal('Suggest codes with a local LLM', body, foot);
    dlg.classList.add('wide');
    dlg.addEventListener('close', () => ctrl?.abort());
    const close = () => dlg.close();
    const itemLabel = it => `${it.name} · ${it.coders > 1 ? `${it.coders} coders · ` : ''}${plural(it.uses, 'highlight')}`;

    function setup() {
      setKids(body,
        h('p', { class: 'muted small' }, 'The model reads each tag name plus up to 3 of its excerpts, then proposes codes with draft definitions. Large sets are sent in batches. Nothing changes until you review and apply. Data is sent only to the server you pick here.'),
        h('label', {}, 'Ollama server and model', picker.el),
        h('label', {}, 'Tags to group', scope));
      setKids(foot, btn('Cancel', close), btn('Suggest', run, 'primary'));
    }

    async function run() {
      let choice;
      try { choice = picker.get(); } catch (e) { return toast(e.message); }
      const status = h('p', {}, 'Starting…');
      const mine = ctrl = new AbortController();
      setKids(body, status, h('p', { class: 'muted small' }, 'Larger models can take a few minutes per batch, and the first request may also have to load the model into memory.'));
      setKids(foot, btn('Stop', () => { ctrl.abort(); setup(); }));
      try {
        const { id } = await POST('/llm/suggest-groups', { ...choice, tag_ids: scope.value === 'sel' ? sel : [] });
        const res = await runJob(id, p => { status.textContent = `Batch ${p.step} of ${p.steps} · ${p.chars.toLocaleString()} characters generated`; }, mine.signal);
        st.suggestions = { ...res, groups: res.groups.map(g => ({ ...g, accept: true })) };
        render();
        review();
      } catch (e) {
        if (!mine.signal.aborted) { toast(e.message); setup(); }
      }
    }

    function review() {
      const s = st.suggestions, top = dlg.scrollTop;
      const isExisting = g => codes.some(c => c.name.toLowerCase() === g.code.trim().toLowerCase());
      const accepted = s.groups.filter(g => g.accept && g.items.length && g.code.trim());
      const move = (it, from, to) => {
        from.splice(from.indexOf(it), 1);
        to.push(it);
        review();
      };
      const field = (g, k, label) => h('label', { class: 'small' }, label,
        h('textarea', { rows: 2, value: g[k], oninput: e => { g[k] = e.target.value; } }));
      const card = g => h('div', { class: 'suggestion' + (g.accept ? '' : ' off') },
        h('div', { class: 'row' },
          h('input', { type: 'checkbox', checked: g.accept, onchange: e => { g.accept = e.target.checked; review(); } }),
          h('input', { class: 'grow', value: g.code, 'aria-label': 'Code name', oninput: e => { g.code = e.target.value; }, onchange: review }),
          isExisting(g) && h('span', { class: 'badge' }, 'adds to existing code')),
        h('div', { class: 'chips' }, g.items.map(it => chip('#9fb3c8', itemLabel(it),
          h('button', { type: 'button', class: 'x', title: 'Not part of this code', onclick: () => move(it, g.items, s.ungrouped) }, '×')))),
        g.rationale && h('p', { class: 'muted small' }, g.rationale),
        !isExisting(g) && h('details', {}, h('summary', { class: 'small' }, 'Draft definition'),
          h('div', { class: 'form' }, field(g, 'definition', 'Definition'), field(g, 'inclusion', 'Inclusion criteria'), field(g, 'exclusion', 'Exclusion criteria'))));
      const addTo = it => h('select', { class: 'small', onchange: e => {
        const v = e.target.value;
        if (v === 'new') {
          s.groups.push({ code: it.name, items: [], accept: true, definition: '', inclusion: '', exclusion: '', rationale: '' });
          move(it, s.ungrouped, s.groups.at(-1).items);
        } else if (v) move(it, s.ungrouped, s.groups[+v].items);
      } }, h('option', { value: '' }, 'Add to…'), h('option', { value: 'new' }, '(new code)'),
      s.groups.map((g, i) => h('option', { value: String(i) }, g.code)));
      setKids(body,
        h('p', { class: 'muted small' }, `${s.model} on ${s.host} proposed ${plural(s.groups.length, 'code')}. Rename codes, remove tags with ×, and untick anything you don’t want. Definitions are drafts, so revise them later on the code cards.`),
        h('div', { class: 'row' },
          btn('Select all', () => { s.groups.forEach(g => { g.accept = true; }); review(); }, 'link small'),
          btn('Select none', () => { s.groups.forEach(g => { g.accept = false; }); review(); }, 'link small')),
        s.groups.map(card),
        s.ungrouped.length > 0 && h('div', { class: 'suggestion' },
          h('strong', {}, `Not grouped (${s.ungrouped.length})`),
          h('div', { class: 'stack' }, s.ungrouped.map(it => h('div', { class: 'row' }, h('span', { class: 'grow small' }, itemLabel(it)), addTo(it))))));
      setKids(foot,
        btn('Discard', () => { st.suggestions = null; close(); render(); }, 'danger'),
        btn('Keep for later', close),
        h('button', { type: 'button', class: 'primary', disabled: !accepted.length, onclick: apply }, `Apply ${plural(accepted.length, 'code')}`));
      dlg.scrollTop = top;
    }

    async function apply() {
      const todo = st.suggestions.groups.filter(g => g.accept && g.items.length && g.code.trim());
      const live = new Set(tags.map(t => t.id));
      for (const g of todo) {
        const tag_ids = g.items.flatMap(it => it.tag_ids).filter(i => live.has(i));
        const existing = codes.find(c => c.name.toLowerCase() === g.code.trim().toLowerCase());
        if (existing) await POST('/tags/assign', { tag_ids, code_id: existing.id });
        else codes.push(await POST('/codes', { name: g.code.trim(), definition: g.definition, inclusion: g.inclusion, exclusion: g.exclusion, tag_ids }));
      }
      st.suggestions = null;
      st.selected.clear();
      close();
      await load();
      toast(`Applied ${plural(todo.length, 'code')}`, true);
    }

    st.suggestions ? review() : setup();
  }

  async function clearCodebook() {
    if (!confirm(`Delete all ${plural(codes.length, 'code')} in the codebook? Every tag becomes unassigned. Tags and highlights are kept, but code names, definitions and nesting are lost. This cannot be undone.`)) return;
    await DEL('/codes');
    st.focus = null;
    st.selected.clear();
    await load();
    toast('Codebook cleared', true);
  }

  function codesCol() {
    const children = pid => codes.filter(c => (c.parent_id ?? null) === pid);
    const node = c => h('div', { class: 'code-node' }, codeCard(c), h('div', { class: 'code-children' }, children(c.id).map(node)));
    const totalUses = codes.reduce((n, c) => n + c.uses, 0);
    return h('section', { class: 'col' },
      h('div', { class: 'col-head' }, h('h3', {}, `Codebook (${codes.length})`),
        codes.length > 0 && h('button', { class: 'small danger', onclick: clearCodebook, title: 'Delete every code; tags and highlights are kept' }, 'Clear codebook'),
        h('button', { class: 'primary small', onclick: () => codeDialog(null, []) }, '+ New code')),
      dropTarget(h('div', { class: 'dropzone' }, 'Drop tags here to create a new code · drop a code here to un-nest it'), async d => {
        if (d.tags) codeDialog(null, d.tags);
        else if (d.code) { await PATCH(`/codes/${d.code}`, { parent_id: null }); load(); }
      }),
      codes.length ? h('div', { class: 'code-tree' }, children(null).map(node))
        : h('div', { class: 'empty' }, 'No codes yet. Select tags on the left and click “New code from selected”.'),
      codes.length > 0 && h('p', { class: 'muted small' }, `${totalUses} excerpts are covered by the codebook.`));
  }

  function codeCard(c) {
    const members = tags.filter(t => t.code_id === c.id);
    const el = h('div', {
      class: 'code-card' + (st.focus?.type === 'code' && st.focus.id === c.id ? ' focused' : ''),
      style: { '--c': c.color }, draggable: true,
      ondragstart: e => { e.stopPropagation(); e.dataTransfer.setData('text/plain', JSON.stringify({ code: c.id })); },
    },
    h('div', { class: 'code-head' },
      dot(c.color),
      h('button', { class: 'link strong left', onclick: () => setFocus({ type: 'code', id: c.id }) }, c.name),
      h('span', { class: 'muted small' }, `${plural(c.tag_count, 'tag')} · ${plural(c.uses, 'excerpt')}`),
      h('div', { class: 'spacer' }),
      h('button', { class: 'link small', onclick: () => codeDialog(c, []) }, 'Edit')),
    c.definition ? h('p', { class: 'def' }, c.definition) : h('p', { class: 'def muted' }, 'No definition yet'),
    members.length > 0 && h('div', { class: 'chips' }, members.map(t => chip(t.color, `${t.name} · ${t.coder}`,
      h('button', { class: 'x', title: 'Remove from this code', onclick: async () => { await PATCH(`/tags/${t.id}`, { code_id: null }); load(); } }, '×')))));
    return dropTarget(el, async d => {
      if (d.tags) await assign(d.tags, c.id);
      else if (d.code && d.code !== c.id) { await PATCH(`/codes/${d.code}`, { parent_id: c.id }); load(); }
    });
  }

  function codeDialog(c, tagIds) {
    const descendants = new Set();
    const walk = id => codes.filter(x => x.parent_id === id).forEach(x => { descendants.add(x.id); walk(x.id); });
    if (c) { descendants.add(c.id); walk(c.id); }
    const firstTag = tags.find(t => t.id === tagIds[0]);
    const f = {
      name: h('input', { required: true, value: c?.name ?? firstTag?.name ?? '' }),
      color: h('input', { type: 'color', value: c?.color ?? PALETTE[codes.length % PALETTE.length] }),
      parent_id: h('select', { value: c?.parent_id ? String(c.parent_id) : '' },
        h('option', { value: '' }, '(top level)'),
        codes.filter(x => !descendants.has(x.id)).map(x => h('option', { value: String(x.id) }, x.name))),
      definition: h('textarea', { rows: 3, value: c?.definition ?? '', placeholder: 'What does this code mean?' }),
      inclusion: h('textarea', { rows: 2, value: c?.inclusion ?? '', placeholder: 'When to apply it' }),
      exclusion: h('textarea', { rows: 2, value: c?.exclusion ?? '', placeholder: 'When NOT to apply it' }),
    };
    const aiCtrl = new AbortController();
    const aiBox = h('div', { class: 'form' });
    const aiDetails = llmHosts.hosts.length > 0 && (c ? c.uses > 0 : tagIds.length > 0) && h('details', { class: 'ai', ontoggle: e => {
      if (!e.target.open || aiBox.childNodes.length) return;
      const picker = llmPicker();
      const status = h('span', { class: 'muted small' });
      const go = h('button', { type: 'button', onclick: async () => {
        let choice;
        try { choice = picker.get(); } catch (x) { return toast(x.message); }
        go.disabled = true;
        status.textContent = 'Drafting…';
        try {
          const current = { definition: f.definition.value, inclusion: f.inclusion.value, exclusion: f.exclusion.value };
          const { id } = await POST('/llm/draft-definition', { ...choice, code_id: c?.id, tag_ids: tagIds, name: f.name.value, current });
          const r = await runJob(id, p => { status.textContent = `Drafting… ${p.chars.toLocaleString()} characters`; }, aiCtrl.signal);
          ['definition', 'inclusion', 'exclusion'].forEach(k => { if (r[k]) f[k].value = r[k]; });
          status.textContent = 'Draft filled in above. Review it before saving.';
        } catch (x) {
          if (aiCtrl.signal.aborted) return;
          status.textContent = '';
          toast(x.message);
        } finally { go.disabled = false; }
      } }, 'Draft definition & criteria');
      setKids(aiBox,
        h('p', { class: 'muted small' }, 'Sends the code name, its tag names, up to 15 excerpts and the other code names to your own Ollama server. Anything already in the fields is used as a starting point.'),
        picker.el, h('div', { class: 'row' }, go, status));
    } }, h('summary', {}, 'Draft with local LLM'), aiBox);
    const mergeSel = c && h('select', {}, h('option', { value: '' }, 'Merge into…'), codes.filter(x => x.id !== c.id && !descendants.has(x.id)).map(x => h('option', { value: x.id }, x.name)));
    const dlg = modal(c ? 'Edit code' : `New code${tagIds.length ? ` from ${plural(tagIds.length, 'tag')}` : ''}`,
      h('div', { class: 'form' },
        h('div', { class: 'row' }, h('label', { class: 'grow' }, 'Name', f.name), h('label', {}, 'Color', f.color)),
        h('label', {}, 'Parent code (theme)', f.parent_id),
        h('label', {}, 'Definition', f.definition),
        h('label', {}, 'Inclusion criteria', f.inclusion),
        h('label', {}, 'Exclusion criteria', f.exclusion),
        aiDetails,
        tagIds.length > 0 && h('div', { class: 'chips' }, tags.filter(t => tagIds.includes(t.id)).map(t => chip(t.color, `${t.name} · ${t.coder}`))),
        c && h('div', { class: 'row danger-zone' },
          mergeSel,
          h('button', { type: 'button', onclick: async () => {
            if (!mergeSel.value) return toast('Pick a code to merge into');
            if (!confirm(`Merge "${c.name}" into "${codeById(+mergeSel.value).name}"? Its tags and sub-codes move over and "${c.name}" is removed.`)) return;
            await POST(`/codes/${c.id}/merge`, { into_id: +mergeSel.value });
            dlg.close();
            if (st.focus?.id === c.id) st.focus = { type: 'code', id: +mergeSel.value };
            load();
          } }, 'Merge'),
          h('div', { class: 'spacer' }),
          h('button', { type: 'button', class: 'danger', onclick: async () => {
            if (!confirm(`Delete code "${c.name}"? Its tags become unassigned (no highlights are lost).`)) return;
            await DEL(`/codes/${c.id}`);
            dlg.close();
            load();
          } }, 'Delete code'))),
      [h('button', { type: 'button', onclick: e => e.target.closest('dialog').close() }, 'Cancel'), h('button', { class: 'primary', value: 'save' }, c ? 'Save' : 'Create code')]);
    dlg.addEventListener('close', () => aiCtrl.abort());
    dlg.querySelector('form').addEventListener('submit', async e => {
      e.preventDefault();
      const body = Object.fromEntries(Object.entries(f).map(([k, el]) => [k, el.value]));
      try {
        const saved = c ? await PATCH(`/codes/${c.id}`, body) : await POST('/codes', { ...body, tag_ids: tagIds });
        dlg.close();
        if (!c) st.selected.clear();
        st.focus = { type: 'code', id: saved.id };
        load();
      } catch (x) { toast(x.message); }
    });
    f.name.focus();
  }

  const tagLabel = t => `${t.name} · ${t.coder}`;
  const stats = ex => `${plural(ex.length, 'excerpt')} · ${plural(new Set(ex.map(a => a.doc_id)).size, 'document')} · ${plural(new Set(ex.map(a => a.user_id)).size, 'coder')}`;
  const panelHead = title => h('div', { class: 'col-head' }, h('h3', {}, title),
    h('button', { class: 'link small', onclick: () => setFocus(null) }, 'Close'));
  const excerptEl = a => h('div', { class: 'excerpt', style: { '--c': a.tag_color } },
    h('blockquote', {}, a.quote),
    h('div', { class: 'meta small' }, h('a', { href: `#/doc/${a.doc_id}?ann=${a.id}` }, a.doc_title), ' · ', a.coder, ' · ', chip(a.tag_color, a.tag)),
    a.memo && h('div', { class: 'memo' }, a.memo));
  function excerptsByTag(ex, tagList, remove) {
    return tagList.map(t => {
      const own = ex.filter(a => a.tag_id === t.id);
      return h('div', { class: 'excerpt-group' },
        h('div', { class: 'group-title' }, chip(t.color, tagLabel(t)),
          h('span', { class: 'muted small' }, plural(own.length, 'excerpt'), t.code && st.focus?.type !== 'code' ? ` · in “${t.code}”` : ''),
          h('div', { class: 'spacer' }),
          remove?.when(t) && h('button', { class: 'link small', onclick: () => remove.fn(t) }, remove.label)),
        own.length ? own.map(excerptEl) : h('p', { class: 'muted small' }, 'No excerpts.'));
    });
  }
  const stems = name => name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 3).map(w => w.slice(0, 5));
  function similarTags(t) {
    const n = t.name.toLowerCase(), mine = new Set(stems(t.name));
    return tags.filter(o => {
      if (o.id === t.id || (t.code_id && o.code_id === t.code_id)) return false;
      const on = o.name.toLowerCase();
      return on.includes(n) || n.includes(on) || stems(o.name).some(w => mine.has(w));
    }).sort((a, b) => (b.name.toLowerCase() === n) - (a.name.toLowerCase() === n) || b.uses - a.uses).slice(0, 12);
  }
  function compare(ids) {
    ids.forEach(i => st.selected.add(i));
    setFocus({ type: 'selection' });
  }

  function tagPanel(t, ex) {
    const selected = st.selected.has(t.id);
    const similar = similarTags(t);
    return [
      panelHead(`Tag: ${t.name}`),
      h('p', { class: 'muted small' }, `Coder: ${t.coder} · ${stats(ex)}`),
      h('div', { class: 'actions-bar' },
        t.code
          ? [h('span', { class: 'small' }, 'In code ', h('button', { class: 'link strong', onclick: () => setFocus({ type: 'code', id: t.code_id }) }, t.code)),
            h('button', { class: 'small', onclick: () => assign([t.id], null) }, 'Remove from code')]
          : h('button', { class: 'primary small', onclick: () => codeDialog(null, [t.id]) }, 'New code from this tag'),
        codes.length > 0 && codeSelect([t.id], t.code ? 'Move to code…' : 'Add to code…'),
        h('button', { class: 'small', onclick: () => { selected ? st.selected.delete(t.id) : st.selected.add(t.id); selChanged(); } },
          selected ? '✓ Selected' : 'Select')),
      similar.length > 0 && h('div', { class: 'similar' },
        h('div', { class: 'small muted' }, 'Similar tags (click one to compare excerpts side by side)'),
        h('div', { class: 'chips' }, similar.map(o => h('button', {
          class: 'chip', style: { '--c': o.color }, title: o.code ? `In code “${o.code}”` : 'Unassigned', onclick: () => compare([t.id, o.id]),
        }, tagLabel(o), h('span', { class: 'muted' }, ` (${o.uses})`))))),
      llmHosts.hosts.length > 0 && llmSimilarBox(t),
      ex.length ? ex.map(excerptEl) : h('div', { class: 'empty' }, 'This tag has no excerpts.'),
    ];
  }

  // Asks the local LLM which other tags mean the same as this one. Results survive panel re-renders.
  function llmSimilarBox(t) {
    const s = st.llmSimilar?.tagId === t.id ? st.llmSimilar : null;
    const body = h('div', { class: 'form' });
    const fill = () => {
      const picker = llmPicker();
      const status = h('span', { class: 'muted small', id: 'llm-sim-status' }, s?.running ? 'Asking the model…' : '');
      const go = h('button', { type: 'button', class: 'small', disabled: !!s?.running, onclick: async () => {
        let choice;
        try { choice = picker.get(); } catch (x) { return toast(x.message); }
        st.llmSimilar?.ctrl.abort();
        const job = st.llmSimilar = { tagId: t.id, running: true, ctrl: new AbortController() };
        go.disabled = true;
        status.textContent = 'Asking the model…';
        try {
          const { id } = await POST('/llm/similar-tags', { ...choice, tag_id: t.id });
          job.result = await runJob(id, p => {
            const el = document.getElementById('llm-sim-status');
            if (el) el.textContent = `Asking the model… batch ${p.step} of ${p.steps} · ${p.chars.toLocaleString()} characters`;
          }, job.ctrl.signal);
        } catch (x) {
          if (!job.ctrl.signal.aborted) toast(x.message);
          if (st.llmSimilar === job) st.llmSimilar = null;
        }
        job.running = false;
        if (st.focus?.type === 'tag' && st.focus.id === t.id) loadExcerpts();
      } }, s?.result ? 'Ask again' : 'Find similar tags');
      const live = m => tags.filter(x => m.tag_ids.includes(x.id));
      const matches = (s?.result?.matches || []).filter(m => live(m).length);
      const ids = strength => matches.filter(m => !strength || m.strength === strength).flatMap(m => live(m).map(x => x.id));
      setKids(body,
        h('p', { class: 'muted small' }, 'Sends this tag’s name and excerpts, plus every other tag name with one excerpt each, to your own Ollama server.'),
        picker.el, h('div', { class: 'row' }, go, status),
        s?.result && (matches.length ? [
          h('div', { class: 'small muted' }, `${s.result.model} on ${s.result.host}. Click a tag to compare excerpts side by side.`),
          matches.map(m => h('div', { class: 'llm-match' },
            h('div', { class: 'row' },
              h('button', { class: 'chip', style: { '--c': live(m)[0].color }, onclick: () => compare([t.id, ...live(m).map(x => x.id)]) },
                m.name, h('span', { class: 'muted' }, ` · ${live(m).map(x => x.coder).join(', ')}`)),
              h('span', { class: 'badge' + (m.strength === 'same' ? ' strong' : '') }, m.strength === 'same' ? 'same concept' : 'related'),
              live(m).filter(x => x.code).slice(0, 1).map(x => h('span', { class: 'muted small' }, `in “${x.code}”`))),
            h('div', { class: 'muted small' }, m.reason))),
          h('div', { class: 'row' },
            ids('same').length > 0 && h('button', { class: 'small primary', onclick: () => compare([t.id, ...ids('same')]) }, 'Compare all “same concept”'),
            h('button', { class: 'small', onclick: () => compare([t.id, ...ids()]) }, 'Compare all suggestions')),
        ] : h('p', { class: 'muted small' }, `${s.result.model} found no tags that mean the same as “${t.name}”.`)));
    };
    const open = !!(st.llmSimilarOpen || s);
    if (open) fill();
    return h('details', { class: 'ai', open, ontoggle: e => {
      st.llmSimilarOpen = e.target.open;
      if (e.target.open && !body.childNodes.length) fill();
    } }, h('summary', { class: 'small' }, 'Similar by meaning (local LLM)'), body);
  }

  function selectionPanel(selTags, ex) {
    const ids = selTags.map(t => t.id);
    return [
      panelHead(`Comparing ${plural(selTags.length, 'tag')}`),
      h('p', { class: 'muted small' }, stats(ex)),
      h('div', { class: 'actions-bar' },
        h('button', { class: 'primary small', onclick: () => codeDialog(null, ids) }, 'New code from these'),
        h('button', { class: 'small', onclick: () => mergeDialog(ids) }, 'Merge tags'),
        codes.length > 0 && codeSelect(ids),
        h('button', { class: 'link small', onclick: () => { st.selected.clear(); selChanged(); } }, 'Clear selection')),
      excerptsByTag(ex, selTags, { label: 'Remove', when: () => true, fn: t => { st.selected.delete(t.id); selChanged(); } }),
    ];
  }

  function codePanel(c, ex) {
    const tagIds = [...new Set(ex.map(a => a.tag_id))];
    const tagList = tags.filter(t => t.code_id === c.id || tagIds.includes(t.id))
      .sort((a, b) => (b.code_id === c.id) - (a.code_id === c.id) || a.name.localeCompare(b.name));
    return [
      panelHead(`Code: ${c.name}`),
      c.definition ? h('p', { class: 'def' }, c.definition) : h('p', { class: 'def muted' }, 'No definition yet'),
      c.inclusion && h('p', { class: 'small' }, h('strong', {}, 'Include: '), c.inclusion),
      c.exclusion && h('p', { class: 'small' }, h('strong', {}, 'Exclude: '), c.exclusion),
      h('p', { class: 'muted small' }, stats(ex), tagList.some(t => t.code_id !== c.id) ? ' (includes sub-codes)' : ''),
      h('div', { class: 'actions-bar' }, h('button', { class: 'small', onclick: () => codeDialog(c, []) }, 'Edit code')),
      tagList.length ? excerptsByTag(ex, tagList, { label: 'Remove from code', when: t => t.code_id === c.id, fn: t => assign([t.id], null) })
        : h('div', { class: 'empty' }, 'No tags in this code yet. Drag tags onto it, or select tags and use “Add to code…”.'),
    ];
  }

  let excerptReq = 0;
  async function loadExcerpts() {
    const req = ++excerptReq, fo = st.focus;
    if (!fo) {
      return setKids(excerptCol, h('div', { class: 'empty' },
        'Click a tag or code to read its excerpts. To compare tags before grouping them, tick several and click “Compare excerpts”.'));
    }
    const selTags = fo.type === 'selection' ? tags.filter(t => st.selected.has(t.id)) : [];
    const item = fo.type === 'tag' ? tags.find(t => t.id === fo.id) : fo.type === 'code' ? codeById(fo.id) : null;
    if (fo.type === 'selection' ? !selTags.length : !item) return;
    const ex = await GET('/excerpts?' + (fo.type === 'selection' ? `tag_ids=${selTags.map(t => t.id).join(',')}` : `${fo.type}_id=${fo.id}`));
    if (req !== excerptReq) return;
    setKids(excerptCol, fo.type === 'tag' ? tagPanel(item, ex) : fo.type === 'code' ? codePanel(item, ex) : selectionPanel(selTags, ex));
  }

  excerptCol.append(h('div', { class: 'empty' }, 'Loading…'));
  await load();
}

// ---------- analysis (IRR + co-occurrence) ----------
const fmt = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(d));
const fmtP = p => (p == null ? '—' : p < 0.001 ? '< .001' : p.toFixed(3).replace(/^0/, ''));
const pct = v => (v == null ? '—' : (v * 100).toFixed(1) + '%');
const alphaClass = a => (a == null ? 'na' : a >= 0.8 ? 'good' : a >= 0.667 ? 'ok' : 'low');
const kappaLabel = k => k == null ? '' : k < 0 ? 'poor' : k <= 0.2 ? 'slight' : k <= 0.4 ? 'fair' : k <= 0.6 ? 'moderate' : k <= 0.8 ? 'substantial' : 'almost perfect';
const UNIT_LABEL = { turn: 'speaker turn', sentence: 'sentence', paragraph: 'line', character: 'character' };

function methodsText(r) {
  const { irr, cooccurrence: co, settings } = r;
  const unit = UNIT_LABEL[settings.unit];
  const by = {
    code: 'the shared codebook codes',
    theme: 'top-level codebook themes (sub-codes rolled up into their parent theme)',
    tagname: 'tag names, matched case-insensitively across coders',
  }[settings.by];
  const out = [
    `Coding by ${plural(r.coders.length, 'coder')} (${r.coders.map(c => c.name).join(', ')}) was compared across ${plural(r.documents.length, 'document')}, segmented into ${r.n_units} ${unit} units${settings.unit === 'character' ? ' (non-whitespace characters)' : settings.unit === 'turn' ? ' (all consecutive speech by one person until another person speaks)' : ''}.`,
    `Categories were ${by}. A unit counted as coded by a coder when one of their highlights in that category ${settings.unit === 'character' ? 'covered' : 'overlapped'} it; documents a coder did not code at all were treated as missing data for that coder.`,
  ];
  if (irr?.overlap) out.push(`Because coders differed in how much surrounding conversation they highlighted, reliability was assessed on passages: highlights of the same category that shared a ${unit} were joined into one unit, which each coder either had or had not marked. ${unit[0].toUpperCase()}${unit.slice(1)}s outside any such passage remained separate units.`);
  if (irr) {
    const kName = irr.method === 'cohen' ? 'Cohen’s κ' : 'Fleiss’ κ';
    const n = irr.rows.length, good = irr.rows.filter(x => x.alpha >= 0.8).length, ok = irr.rows.filter(x => x.alpha >= 0.667 && x.alpha < 0.8).length;
    out.push(`Inter-rater reliability for each of ${n} ${n === 1 ? 'category' : 'categories'} was assessed with Krippendorff’s α (nominal, presence/absence of the category in each unit) and ${kName}${irr.independent_units ? ', with κ tested against zero using its asymptotic standard error under the null hypothesis' : ''}.` +
      (irr.bootstrap.used ? ` 95% confidence intervals are percentile intervals from ${irr.bootstrap.used} bootstrap resamples of units.` : ''));
    out.push(`Pooled across categories, α = ${fmt(irr.pooled.alpha, 3)} and ${kName.split(' ')[0]} κ = ${fmt(irr.pooled.kappa?.kappa, 3)} (mean per-category α = ${fmt(irr.mean_alpha, 3)}); ${good} of ${n} categories reached α ≥ .800 and a further ${ok} reached .667 ≤ α < .800.` +
      (irr.overlap ? ` For comparison, α was ${fmt(irr.pooled.strict_alpha, 3)} when every ${unit} was compared separately, and averaged ${fmt(irr.pooled.chance_alpha, 3)} when each coder’s highlights were randomly repositioned within each document.` : ''));
  }
  if (co) {
    const sig = co.pairs.filter(p => p.q < 0.05).length;
    out.push(`Co-occurrence of categories within ${unit}s (counting a category as present if any coder applied it) was tested for each of ${plural(co.pairs.length, 'pair')} with Fisher’s exact test and Benjamini–Hochberg false-discovery-rate correction; ${plural(sig, 'pair')} had q < .05.`);
  }
  return out.join(' ');
}

// ---------- figures for papers (plain SVG, downloadable) ----------
function svg(tag, attrs, ...kids) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  appendKids(el, kids);
  return el;
}
const svgRoot = (w, ht, ...kids) => svg('svg', { xmlns: 'http://www.w3.org/2000/svg', viewBox: `0 0 ${w} ${ht}`, width: w, height: ht, 'font-family': 'Arial, Helvetica, sans-serif', 'font-size': 13, fill: '#222' },
  svg('rect', { width: w, height: ht, fill: '#fff' }), ...kids);
const FIG_LABEL = 240;
const figLabel = (x, y) => svg('text', { x: FIG_LABEL - 10, y, 'text-anchor': 'end' }, trunc(x.name, 34));

function barFigure(rows, showShared) {
  const top = showShared ? 34 : 10, row = 24, w = 720, scale = (w - FIG_LABEL - 60) / rows[0].passages;
  const legend = (x, fill, label) => [svg('rect', { x, y: 8, width: 12, height: 12, fill }), svg('text', { x: x + 18, y: 19 }, label)];
  return svgRoot(w, top + rows.length * row + 8,
    showShared && [legend(FIG_LABEL, '#2b5c9e', 'Marked by 2+ coders'), legend(FIG_LABEL + 170, '#a9c4e6', 'Marked by one coder')],
    rows.map((x, i) => {
      const y = top + i * row, shared = showShared ? x.passages_shared * scale : x.passages * scale;
      return [figLabel(x, y + 15),
        shared > 0 && svg('rect', { x: FIG_LABEL, y: y + 3, width: shared, height: 16, fill: '#2b5c9e' }),
        showShared && x.passages > x.passages_shared && svg('rect', { x: FIG_LABEL + shared, y: y + 3, width: (x.passages - x.passages_shared) * scale, height: 16, fill: '#a9c4e6' }),
        svg('text', { x: FIG_LABEL + x.passages * scale + 6, y: y + 15 }, String(x.passages))];
    }));
}

function heatFigure(rows, docs) {
  const top = 28, row = 24, col = 48, max = Math.max(...rows.flatMap(x => x.passages_per_document));
  const mix = (a, b, t) => Math.round(a + (b - a) * t);
  return svgRoot(FIG_LABEL + docs.length * col + 10, top + rows.length * row + 8,
    docs.map((d, j) => svg('text', { x: FIG_LABEL + j * col + col / 2, y: 18, 'text-anchor': 'middle', 'font-weight': 'bold' }, d.label)),
    rows.map((x, i) => [figLabel(x, top + i * row + 16), x.passages_per_document.map((v, j) => {
      const t = v / max, at = { x: FIG_LABEL + j * col, y: top + i * row };
      return [svg('rect', { ...at, width: col - 2, height: row - 2, fill: v ? `rgb(${mix(222, 43, t)},${mix(233, 92, t)},${mix(246, 158, t)})` : '#f5f5f5' }),
        svg('text', { x: at.x + col / 2 - 1, y: at.y + 16, 'text-anchor': 'middle', fill: t > 0.55 ? '#fff' : v ? '#222' : '#777' }, String(v))];
    })]));
}

function saveAs(blob, name) {
  const url = URL.createObjectURL(blob);
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
async function saveFigure(fig, name, type) {
  const blob = new Blob([new XMLSerializer().serializeToString(fig)], { type: 'image/svg+xml' });
  if (type === 'svg') return saveAs(blob, `${name}.svg`);
  const url = URL.createObjectURL(blob), img = new Image();
  img.src = url;
  await img.decode();
  const scale = 3, canvas = h('canvas', { width: fig.getAttribute('width') * scale, height: fig.getAttribute('height') * scale });
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  URL.revokeObjectURL(url);
  saveAs(await new Promise(r => canvas.toBlob(r, 'image/png')), `${name}.png`);
}

// Copies an element with its formatting. Works over plain http too, where navigator.clipboard is unavailable.
function copyRich(el) {
  const box = h('div', { style: { position: 'fixed', left: '-9999px', background: '#fff', color: '#000' } }, el);
  document.body.append(box);
  const sel = getSelection(), range = document.createRange();
  range.selectNodeContents(box);
  sel.removeAllRanges();
  sel.addRange(range);
  const ok = document.execCommand('copy');
  sel.removeAllRanges();
  box.remove();
  toast(ok ? 'Copied' : 'Copying was blocked by the browser', ok);
}

function countsText(r) {
  const { counts, settings } = r, nDocs = r.documents.length, [first] = counts.rows;
  const word = settings.by === 'theme' ? 'theme' : settings.by === 'tagname' ? 'tag' : 'code';
  const item = x => `${x.name} (${plural(x.passages, 'passage')}; ${x.documents} of ${plural(nDocs, 'document')})`;
  const list = xs => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
  const top = counts.rows.slice(0, 3), everywhere = counts.rows.filter(x => x.documents === nDocs);
  const out = [`Across ${plural(nDocs, 'document')}, ${plural(r.coders.length, 'coder')} applied ${plural(counts.rows.length, word)} to ${plural(counts.total_passages, 'coded passage')}, counting a passage once per ${word} however many coders marked it.`,
    top.length > 1 ? `The most frequently applied were ${list(top.map(item))}.` : `The only ${word} applied was ${item(first)}.`];
  if (nDocs > 1) {
    out.push(`${everywhere.length} of ${plural(counts.rows.length, word)} appeared in every document.`);
    const tested = counts.rows.filter(x => x.test), differ = tested.filter(x => x.test.q < 0.05);
    if (tested.length) out.push(`${settings.overlap ? 'How often passages occurred, relative to the length of each conversation,' : `The share of ${UNIT_LABEL[settings.unit]}s coded`} differed across documents for ${differ.length} of ${plural(tested.length, word)} tested (chi-square with ${counts.permutations.toLocaleString()} permutations, Benjamini–Hochberg q < .05)${differ.length ? `: ${list(differ.map(x => `${x.name} (V = ${fmt(x.test.v)}, q ${x.test.q < 0.001 ? '< .001' : '= ' + fmtP(x.test.q)})`))}` : ''}.`);
  }
  return out.join(' ');
}

async function analysisView() {
  const opts = await GET('/analysis/options');
  const st = analysisState ||= {
    by: 'code', unit: 'turn', overlap: true, bootstrap: 1000, coders: null, docs: null, result: null, query: null,
    quoteOpen: null, hideSingle: false, onlyCo: true, onlySig: false, open: new Set(),
  };
  if (!opts.codes && st.by !== 'tagname' && !st.result) st.by = 'tagname';
  const coderSel = new Set((st.coders ?? opts.coders.map(c => c.id)).filter(id => opts.coders.some(c => c.id === id)));
  const docSel = new Set((st.docs ?? opts.documents.map(d => d.id)).filter(id => opts.documents.some(d => d.id === id)));
  const out = h('div', { class: 'analysis-results' });

  const radio = (name, value, label, hint) => h('label', { class: 'check' },
    h('input', { type: 'radio', name, value, checked: st[name] === value, onchange: () => { st[name] = value; } }),
    label, hint && h('span', { class: 'muted small' }, ' — ' + hint));
  const unitSel = h('select', { value: st.unit, onchange: () => { st.unit = unitSel.value; } },
    h('option', { value: 'turn' }, 'Speaker turn (recommended for transcripts)'), h('option', { value: 'sentence' }, 'Sentence'), h('option', { value: 'paragraph' }, 'Line'),
    h('option', { value: 'character' }, 'Character (descriptive only)'));
  const bootSel = h('select', { value: String(st.bootstrap), onchange: () => { st.bootstrap = +bootSel.value; } },
    [0, 500, 1000, 2000].map(n => h('option', { value: String(n) }, n ? `${n} resamples` : 'Off')));
  const docCount = h('span', {});
  const updateDocCount = () => (docCount.textContent = ` (${docSel.size} of ${opts.documents.length} selected)`);
  updateDocCount();
  const checkList = (items, sel, label, key) => h('div', { class: 'checklist' }, items.map(it => h('label', { class: 'check' },
    h('input', { type: 'checkbox', checked: sel.has(it.id), onchange: e => { e.target.checked ? sel.add(it.id) : sel.delete(it.id); st[key] = [...sel]; updateDocCount(); } }),
    it.name ?? it.title, h('span', { class: 'muted small' }, ' ' + label(it)))));

  async function run() {
    if (!docSel.size) return toast('Select at least one document');
    if (!coderSel.size) return toast('Select at least one coder');
    const q = new URLSearchParams({ by: st.by, unit: st.unit, overlap: st.overlap ? 1 : 0, bootstrap: st.bootstrap, coders: [...coderSel].join(','), docs: [...docSel].join(',') });
    setKids(out, h('div', { class: 'empty' }, 'Computing…'));
    try {
      st.result = await GET('/analysis?' + q);
      st.query = q.toString();
      st.open.clear();
    } catch (e) { setKids(out, h('div', { class: 'empty' }, e.message)); throw Object.assign(e, { silent: true }); }
    renderResults();
  }

  view.append(h('section', { class: 'page wide analysis' },
    h('div', { class: 'row' }, h('h2', {}, 'Analysis'), h('div', { class: 'spacer' })),
    h('p', { class: 'muted' }, 'Code counts (how often and where each category was used), inter-rater reliability (how consistently coders applied it) and code co-occurrence (which categories show up together more or less often than chance).'),
    opts.coders.length === 0 ? h('div', { class: 'empty' }, 'Nobody has highlighted anything yet.') : h('div', { class: 'card settings' },
      h('div', { class: 'setting' }, h('strong', {}, 'Compare by'),
        radio('by', 'code', 'Codebook codes', opts.codes ? 'after merging tags into codes' : 'no codebook yet'),
        radio('by', 'theme', 'Top-level themes', 'sub-codes rolled up into their parent'),
        radio('by', 'tagname', 'Identical tag names', 'before a codebook exists')),
      h('div', { class: 'setting' }, h('strong', {}, 'Unit of analysis'), unitSel,
        h('span', { class: 'muted small' }, 'A unit counts as coded when a highlight overlaps any part of it. A speaker turn is everything one person says until someone else speaks, even across many timestamped lines.'),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.overlap, onchange: e => { st.overlap = e.target.checked; } }), 'Treat overlapping highlights as agreement'),
        h('span', { class: 'muted small' }, 'If one coder marks part of an exchange and another marks all of it with the same code, that is one shared passage, even across speakers. The strict score is shown alongside. Does not apply to character units.')),
      h('div', { class: 'setting' }, h('strong', {}, 'Bootstrap 95% CIs'), bootSel),
      h('div', { class: 'setting' }, h('strong', {}, 'Coders'),
        checkList(opts.coders, coderSel, c => `(${plural(c.annotations, 'highlight')}, ${plural(c.documents, 'doc')})`, 'coders')),
      h('details', { class: 'setting' }, h('summary', {}, h('strong', {}, 'Documents'), docCount),
        checkList(opts.documents, docSel, d => `(${plural(d.coders, 'coder')})`, 'docs')),
      h('div', { class: 'row' }, h('button', { class: 'primary', onclick: run }, 'Run analysis'))),
    out));

  function renderResults() {
    const r = st.result;
    if (!r) return setKids(out);
    const { irr, cooccurrence: co } = r;
    const notes = [];
    if (!irr) notes.push('Select at least two coders to compute inter-rater reliability.');
    if (r.settings.unit === 'character') notes.push('Characters are not independent observations, so p-values, confidence intervals and co-occurrence tests are not reported for character units. Use speaker turn or sentence units for inference.');
    if (irr && irr.bootstrap.requested && irr.bootstrap.used < irr.bootstrap.requested)
      notes.push(irr.bootstrap.used ? `Bootstrap reduced to ${irr.bootstrap.used} resamples to keep the analysis fast.` : 'Bootstrap skipped because the dataset is too large; point estimates are still exact.');
    if (irr && !irr.rows.length) notes.push(r.settings.by === 'tagname' ? 'No tags found for these coders.' : 'No highlights use codebook codes yet. Merge tags into codes on the Review & Codebook page, or compare by identical tag names.');
    const unsplit = r.settings.unit === 'turn' ? r.documents.filter(d => !d.speakers?.length) : [];
    if (unsplit.length) notes.push(`No speaker names were recognized in ${unsplit.map(d => d.title).join(', ')}, so each line was used as a unit there.`);
    const qs = st.query;
    setKids(out,
      h('div', { class: 'stat-cards' },
        [['Coders', r.coders.length], ['Documents', r.documents.length], [`Units (${UNIT_LABEL[r.settings.unit]})`, r.n_units],
          ['Categories', irr ? irr.rows.length : co?.frequencies.length ?? '—'],
          irr && ['Pooled α', fmt(irr.pooled.alpha), alphaClass(irr.pooled.alpha)],
          irr && ['Mean α', fmt(irr.mean_alpha), alphaClass(irr.mean_alpha)],
          irr && [`Pooled ${irr.method === 'cohen' ? 'Cohen' : 'Fleiss'} κ`, fmt(irr.pooled.kappa?.kappa)],
          irr && ['Positive agreement', pct(irr.pooled.positive_agreement)],
          irr?.overlap && ['α, strict (unit by unit)', fmt(irr.pooled.strict_alpha)],
          irr?.overlap && ['α, random placement', fmt(irr.pooled.chance_alpha)]]
          .filter(Boolean).map(([label, value, cls]) => h('div', { class: 'stat-card ' + (cls || '') }, h('div', { class: 'value' }, value), h('div', { class: 'label' }, label)))),
      notes.length > 0 && h('ul', { class: 'notes' }, notes.map(n => h('li', {}, n))),
      r.settings.unit === 'turn' && h('details', { class: 'card' }, h('summary', {}, 'How the documents were split'),
        h('p', { class: 'muted small' }, 'Check the speaker names here. A misspelled name counts as a different person and splits a turn.'),
        r.documents.map(d => h('p', { class: 'small' }, h('strong', {}, d.title), `: ${plural(d.units, 'unit')}`,
          d.speakers?.length > 0 && ` · ${d.speakers.map(s => `${s.name} (${plural(s.turns, 'turn')})`).join(', ')}`))),
      r.counts.rows.length > 0 && [paperSection(r), figuresSection(r), countsSection(r, qs)],
      irr && irr.rows.length > 0 && irrSection(r, qs),
      coSection(r, qs),
      h('section', { class: 'card methods' },
        h('div', { class: 'col-head' }, h('h3', {}, 'Methods summary'),
          h('button', { class: 'small', onclick: async () => { await navigator.clipboard.writeText(methodsText(r)); toast('Copied', true); } }, 'Copy')),
        h('p', {}, methodsText(r)),
        h('p', { class: 'muted small' }, 'Thresholds: Krippendorff (2004) recommends α ≥ .800 for reliable conclusions and α ≥ .667 for tentative ones. κ labels follow Landis & Koch (1977). The κ p-value only tests whether agreement beats chance, which is a low bar; the confidence interval is more informative.')));
  }

  const quoteId = q => `${q.doc_id}:${q.start}:${q.end}`;
  const quoteChoices = () => JSON.parse(localStorage.qcQuotes || '{}');

  function paperSection(r) {
    const choices = quoteChoices(), nDocs = r.documents.length, info = x => r.codebook[x.key] || { theme: '', definition: '' };
    const label = q => r.documents.find(d => d.id === q.doc_id).label;
    const chosen = x => {
      const list = r.quotes[x.key] || [], id = choices[x.key];
      return id === 'none' ? null : list.find(q => quoteId(q) === id) || list[0] || null;
    };
    const choose = (x, id) => {
      localStorage.qcQuotes = JSON.stringify({ ...quoteChoices(), [x.key]: id });
      st.quoteOpen = null;
      renderResults();
    };
    const themeSize = new Map();
    r.counts.rows.forEach(x => { const t = info(x).theme || x.name; themeSize.set(t, (themeSize.get(t) || 0) + x.passages); });
    const themeKey = x => info(x).theme || x.name;
    const rows = [...r.counts.rows].sort((a, b) => themeSize.get(themeKey(b)) - themeSize.get(themeKey(a)) || themeKey(a).localeCompare(themeKey(b)) || b.passages - a.passages);
    const hasTheme = rows.some(x => info(x).theme), hasDef = rows.some(x => info(x).definition);
    const head = [hasTheme && 'Theme', r.settings.by === 'theme' ? 'Theme' : r.settings.by === 'tagname' ? 'Tag' : 'Code', hasDef && 'Definition', 'Passages', 'Interviews', 'Example quote'].filter(Boolean);
    const cells = x => [hasTheme && info(x).theme, x.name, hasDef && info(x).definition, String(x.passages), `${x.documents} of ${nDocs}`].filter(v => v !== false);
    const quoteText = q => (q ? `“${q.text}” (${label(q)})` : '');
    const copy = () => {
      const cell = { border: '1px solid #999', padding: '4px 6px', 'vertical-align': 'top', 'text-align': 'left' };
      copyRich(h('table', { style: { 'border-collapse': 'collapse', font: '10pt "Times New Roman", serif' } },
        h('tr', {}, head.map(t => h('th', { style: cell }, t))),
        rows.map(x => h('tr', {}, [...cells(x), quoteText(chosen(x))].map(t => h('td', { style: cell }, t))))));
    };
    return h('section', { class: 'card' },
      h('div', { class: 'col-head' }, h('h3', {}, 'Codebook table for the paper'), h('button', { class: 'small', onclick: copy }, 'Copy for Word')),
      h('p', { class: 'muted small' }, 'Quotes marked by more coders are suggested first, then those from whoever talks most in the interview. Timestamps are removed and speaker names replaced, but names mentioned in the conversation are not, so check each quote before publishing. Interviews assumes one interview per document.',
        r.unused_codes.length > 0 && ` Not shown because nobody applied them: ${r.unused_codes.join(', ')}.`),
      h('div', { class: 'table-wrap' }, h('table', { class: 'stats paper' },
        h('thead', {}, h('tr', {}, head.map(t => h('th', {}, t)))),
        h('tbody', {}, rows.map(x => {
          const list = r.quotes[x.key] || [], q = chosen(x), open = st.quoteOpen === x.key;
          return [h('tr', {}, cells(x).map(t => h('td', {}, t)),
            h('td', {}, h('div', { class: 'quote' }, quoteText(q)),
              list.length > 0 && h('button', { class: 'link small', onclick: () => { st.quoteOpen = open ? null : x.key; renderResults(); } }, open ? 'Close' : `Choose quote (${list.length})`))),
          open && h('tr', { class: 'detail' }, h('td', { colspan: String(head.length) }, h('div', { class: 'disagreements' },
            list.map(o => h('div', { class: 'excerpt', style: { '--c': x.color || '#cccccc' } }, h('blockquote', {}, o.text),
              h('div', { class: 'meta small' }, h('button', { class: 'small', disabled: o === q, onclick: () => choose(x, quoteId(o)) }, o === q ? 'In use' : 'Use this'),
                h('a', { href: `#/doc/${o.doc_id}?start=${o.start}&end=${o.end}` }, `${label(o)}: ${o.doc_title}`), o.speakers.length > 0 && ` · said by ${o.speakers.join(', ')}`, ` · marked by ${o.marked_by.join(', ')}`))),
            h('button', { class: 'small', onclick: () => choose(x, 'none') }, 'Leave the quote blank'))))];
        })))),
      h('details', {}, h('summary', {}, 'Interview labels (keep private)'), r.documents.map(d => h('p', { class: 'small' }, `${d.label} = ${d.title}`))));
  }

  function figuresSection(r) {
    const rows = r.counts.rows.slice(0, 30), cut = r.counts.rows.length - rows.length;
    const figure = (title, name, fig) => h('div', { class: 'figure' },
      h('div', { class: 'col-head' }, h('strong', {}, title), h('div', { class: 'row' },
        h('button', { class: 'small', onclick: () => saveFigure(fig, name, 'png') }, 'PNG'), h('button', { class: 'small', onclick: () => saveFigure(fig, name, 'svg') }, 'SVG'))),
      h('div', { class: 'table-wrap' }, fig));
    return h('section', { class: 'card' }, h('h3', {}, 'Figures'),
      cut > 0 && h('p', { class: 'muted small' }, `Showing the 30 most frequent; ${cut} more are in the tables.`),
      figure('Coded passages', 'code-frequencies', barFigure(rows, r.coders.length > 1)),
      r.documents.length > 1 && figure('Coded passages by interview', 'codes-by-interview', heatFigure(rows, r.documents)));
  }

  function countsSection(r, qs) {
    const { counts } = r, unit = UNIT_LABEL[r.settings.unit], nDocs = r.documents.length;
    const max = counts.rows[0].passages, hasUnits = r.settings.unit !== 'character', tested = counts.rows.some(x => x.test);
    const name = x => h('td', {}, dot(x.color || '#cccccc'), ' ', x.name);
    const n = (...v) => h('td', { class: 'num' }, ...v);
    const table = (head, rows) => h('div', { class: 'table-wrap' }, h('table', { class: 'stats' }, h('thead', {}, h('tr', {}, head)), h('tbody', {}, rows)));
    const th = (label, title) => h('th', { title }, label);
    return h('section', { class: 'card' },
      h('div', { class: 'col-head' }, h('h3', {}, 'Code counts'),
        h('a', { class: 'button small', href: 'api/analysis/counts.csv?' + qs }, 'Download CSV')),
      table([
        th('Category'), th('Passages', 'Overlapping highlights count once, whoever made them'), th(''), r.coders.length > 1 && th('Marked by 2+', 'Passages marked by at least two coders'), th('Highlights'),
        hasUnits && [th(`${unit[0].toUpperCase()}${unit.slice(1)}s`, `Distinct ${unit}s coded by anyone`), th(`% of ${unit}s`)],
        th('Documents'), nDocs > 1 && th('Highlights per doc, mean (SD)', 'Highlights per document'),
        r.coders.length > 1 && r.coders.map(c => th(c.name, `Highlights by ${c.name}`)),
        tested && [th('V', 'Cramér’s V: how much the rate of use differs between documents (0 = not at all)'), th('q', 'Permutation test of equal rates across documents, Benjamini–Hochberg corrected')],
      ], counts.rows.map(x => h('tr', {}, name(x), n(String(x.passages)),
        h('td', { class: 'bar-cell' }, h('div', { class: 'bar', style: { '--c': x.color || '#cccccc', width: `${(100 * x.passages) / max}%` } })),
        r.coders.length > 1 && n(String(x.passages_shared)), n(String(x.highlights)), hasUnits && [n(String(x.units)), n(pct(x.unit_share))], n(`${x.documents} / ${nDocs}`),
        nDocs > 1 && n(`${fmt(x.mean_per_document, 1)} (${fmt(x.sd_per_document, 1)})`),
        r.coders.length > 1 && x.per_coder.map(v => n(String(v))),
        tested && [n(fmt(x.test?.v)), n(fmtP(x.test?.q))]))),
      h('p', { class: 'muted small' }, 'Use passages when reporting how often something came up: a passage two people coded counts once. Highlights count it twice.',
        counts.uncategorized > 0 && ` ${plural(counts.uncategorized, 'highlight')} not in any code ${counts.uncategorized === 1 ? 'is' : 'are'} left out.`,
        tested && ' q < .05 suggests a category is used more in some documents than others.',
        tested && counts.uneven_coders && ' Your documents were not all coded by the same number of people, which can create such differences by itself.'),
      h('div', { class: 'methods' },
        h('div', { class: 'col-head' }, h('strong', {}, 'Results summary'),
          h('button', { class: 'small', onclick: async () => { await navigator.clipboard.writeText(countsText(r)); toast('Copied', true); } }, 'Copy')),
        h('p', {}, countsText(r))));
  }

  function irrSection(r, qs) {
    const irr = r.irr;
    const rows = irr.rows.filter(x => !st.hideSingle || x.coders_using >= 2);
    const ncols = 11 + r.coders.length;
    const kName = irr.method === 'cohen' ? 'Cohen’s κ' : 'Fleiss’ κ';
    return h('section', { class: 'card' },
      h('div', { class: 'col-head' }, h('h3', {}, 'Inter-rater reliability'),
        h('a', { class: 'button small', href: 'api/analysis/irr.csv?' + qs }, 'Download CSV')),
      h('div', { class: 'row small' },
        h('span', { class: 'legend good' }, 'α ≥ .800 reliable'), h('span', { class: 'legend ok' }, '.667–.800 tentative'),
        h('span', { class: 'legend low' }, '< .667 low'), h('div', { class: 'spacer' }),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.hideSingle, onchange: e => { st.hideSingle = e.target.checked; renderResults(); } }), 'Hide categories only one coder used')),
      h('div', { class: 'table-wrap' }, h('table', { class: 'stats' },
        h('thead', {}, h('tr', {},
          h('th', {}, 'Category'), h('th', { title: `${irr.overlap ? 'Passages' : 'Units'} marked by at least two coders / marked by anyone, in documents with 2+ coders` }, irr.overlap ? 'Passages matched' : 'Units matched'),
          r.coders.map(c => h('th', { title: `Share of units ${c.name} coded with this category` }, c.name)),
          h('th', { title: 'When one coder applied the category, how often another did too' }, 'Positive agreement'), h('th', { title: 'Includes units nobody coded, so it is high for rare categories' }, 'Overall agreement'), h('th', {}, kName), h('th', { title: 'H0: κ = 0' }, 'p'), h('th', { title: kName + ' bootstrap 95% CI' }, 'κ 95% CI'),
          h('th', {}, 'Krippendorff’s α'), h('th', {}, 'α 95% CI'), h('th', { title: 'Share of bootstrap resamples with α below .667' }, 'P(α < .667)'),
          h('th', {}, 'Disagreements'))),
        h('tbody', {}, rows.map(x => {
          const open = st.open.has(x.key);
          return [
            h('tr', { class: 'clickable' + (open ? ' open' : ''), onclick: () => { open ? st.open.delete(x.key) : st.open.add(x.key); renderResults(); } },
              h('td', {}, dot(x.color || '#cccccc'), ' ', x.name),
              h('td', { class: 'num' }, `${x.units_matched} / ${x.units_coded}`),
              x.per_coder.map(c => h('td', { class: 'num' }, pct(c.rate))),
              h('td', { class: 'num' }, pct(x.positive_agreement)),
              h('td', { class: 'num' }, pct(x.agreement)),
              h('td', { class: 'num' }, fmt(x.kappa?.kappa), x.kappa?.kappa != null && h('div', { class: 'muted tiny' }, kappaLabel(x.kappa.kappa))),
              h('td', { class: 'num' }, fmtP(x.kappa?.p)),
              h('td', { class: 'num' }, x.ci?.kappa ? `${fmt(x.ci.kappa[0])} – ${fmt(x.ci.kappa[1])}` : '—'),
              h('td', { class: 'num' }, h('span', { class: 'alpha ' + alphaClass(x.alpha) }, fmt(x.alpha)), irr.overlap && h('div', { class: 'muted tiny' }, `strict ${fmt(x.strict_alpha)}`)),
              h('td', { class: 'num' }, x.ci?.alpha ? `${fmt(x.ci.alpha[0])} – ${fmt(x.ci.alpha[1])}` : '—'),
              h('td', { class: 'num' }, x.ci?.alpha_below_667 == null ? '—' : pct(x.ci.alpha_below_667)),
              h('td', { class: 'num' }, x.disagreements, ' ', h('span', { class: 'muted' }, open ? '▾' : '▸'))),
            open && h('tr', { class: 'detail' }, h('td', { colspan: String(ncols) }, disagreementList(x, r))),
          ];
        }),
        h('tr', { class: 'pooled' },
          h('td', {}, 'All categories (pooled)'), h('td', {}), r.coders.map(() => h('td', {})),
          h('td', { class: 'num' }, pct(irr.pooled.positive_agreement)), h('td', { class: 'num' }, pct(irr.pooled.agreement)), h('td', { class: 'num' }, fmt(irr.pooled.kappa?.kappa)),
          h('td', { class: 'num' }, fmtP(irr.pooled.kappa?.p)), h('td', {}),
          h('td', { class: 'num' }, h('span', { class: 'alpha ' + alphaClass(irr.pooled.alpha) }, fmt(irr.pooled.alpha)), irr.overlap && h('div', { class: 'muted tiny' }, `strict ${fmt(irr.pooled.strict_alpha)}`)),
          h('td', {}), h('td', {}), h('td', {}))))),
      h('p', { class: 'muted small' }, irr.overlap && 'Matching passages is more lenient than comparing unit by unit, so report the strict α too (the methods summary does). ', 'Click a row to read the units where coders disagreed. Pooled p-values treat every unit × category pair as independent, so read them cautiously.'));
  }

  function disagreementList(x, r) {
    if (!x.examples.length) return h('p', { class: 'muted' }, 'No disagreements: every unit was coded the same way by all coders who coded that document.');
    const unitWord = r.settings.unit === 'character' ? 'characters' : r.irr.overlap ? 'passages' : 'units';
    return h('div', { class: 'disagreements' },
      h('p', { class: 'muted small' }, x.disagreements > x.examples.length
        ? `Showing the first ${x.examples.length} disagreements (${x.disagreements} ${unitWord} in total).`
        : `${x.disagreements} ${unitWord} with disagreement.`),
      x.examples.map(e => h('div', { class: 'excerpt', style: { '--c': x.color || '#cccccc' } },
        h('blockquote', {}, e.text),
        h('div', { class: 'meta small' },
          h('a', { href: `#/doc/${e.doc_id}?start=${e.start}&end=${e.end}` }, e.doc_title), ' · ',
          h('span', {}, 'Applied by ', h('strong', {}, e.applied_by.join(', '))), ' · ',
          h('span', {}, 'Not by ', h('strong', {}, e.not_applied_by.join(', ')))))));
  }

  function coSection(r, qs) {
    const co = r.cooccurrence;
    if (!co) return null;
    const pairs = co.pairs.filter(p => (!st.onlyCo || p.both > 0) && (!st.onlySig || p.q < 0.05));
    const shown = pairs.slice(0, 200);
    return h('section', { class: 'card' },
      h('div', { class: 'col-head' }, h('h3', {}, 'Code co-occurrence'),
        h('a', { class: 'button small', href: 'api/analysis/cooccurrence.csv?' + qs }, 'Download CSV')),
      h('p', { class: 'muted small' }, `A ${UNIT_LABEL[r.settings.unit]} has a category if any selected coder applied it there. Lift > 1 means the two categories appear together more often than expected by chance; p is Fisher’s exact test and q is the Benjamini–Hochberg corrected value across all ${co.pairs.length} pairs. Highlights spanning several ${UNIT_LABEL[r.settings.unit]}s count in each one, which makes p-values look stronger than they are, so treat this as exploratory.`),
      co.pairs.length === 0 ? h('p', { class: 'muted' }, 'Need at least two categories to compare.') : [
        h('div', { class: 'row small' },
          h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.onlyCo, onchange: e => { st.onlyCo = e.target.checked; renderResults(); } }), 'Only pairs that co-occur'),
          h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.onlySig, onchange: e => { st.onlySig = e.target.checked; renderResults(); } }), 'Only q < .05'),
          h('span', { class: 'muted' }, `${pairs.length} of ${co.pairs.length} pairs`)),
        h('div', { class: 'table-wrap' }, h('table', { class: 'stats' },
          h('thead', {}, h('tr', {}, ['Category A', 'Category B', 'Both', 'A only', 'B only', 'Expected both', 'Lift', 'Jaccard', 'φ', 'Odds ratio', 'p', 'q'].map(t => h('th', {}, t)))),
          h('tbody', {}, shown.map(p => h('tr', { class: p.q < 0.05 ? 'sig' : '' },
            h('td', {}, dot(p.a.color || '#cccccc'), ' ', p.a.name), h('td', {}, dot(p.b.color || '#cccccc'), ' ', p.b.name),
            h('td', { class: 'num' }, p.both), h('td', { class: 'num' }, p.a_only), h('td', { class: 'num' }, p.b_only),
            h('td', { class: 'num' }, fmt(p.expected, 1)), h('td', { class: 'num' }, fmt(p.lift)), h('td', { class: 'num' }, fmt(p.jaccard)),
            h('td', { class: 'num' }, fmt(p.phi)),
            h('td', { class: 'num', title: p.odds_ratio_corrected ? 'A cell was zero, so 0.5 was added to every cell' : '' }, fmt(p.odds_ratio), p.odds_ratio_corrected ? '*' : ''),
            h('td', { class: 'num' }, fmtP(p.p)), h('td', { class: 'num' }, fmtP(p.q))))))),
        pairs.length > shown.length && h('p', { class: 'muted small' }, `Showing the first ${shown.length}; download the CSV for all pairs.`),
        co.pairs.some(p => p.odds_ratio_corrected) && h('p', { class: 'muted small' }, '* Odds ratio computed with 0.5 added to each cell because one cell was zero.'),
      ]);
  }

  renderResults();
}

// ---------- boot ----------
GET('/me').then(u => { me = u; start(); }).catch(() => {});
