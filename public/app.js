const view = document.getElementById('view');
const topbar = document.getElementById('topbar');
const PALETTE = ['#f6c344', '#7cc576', '#5fb3e6', '#e57fb5', '#f08a4b', '#a58be0', '#4fc9b4', '#e45f5f', '#b5c94f', '#8fa3b8', '#d9a066', '#6fd0e8'];
let me = null;
let cleanup = null;
let codebookState = null;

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
  const r = await fetch('/api' + url, {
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
  const cfg = await fetch('/api/config').then(r => r.json());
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
  const st = {
    show: focusAnn && focusAnn.user_id !== me.id ? 'all' : localStorage.qcShow || 'mine',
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
    const pts = [...new Set([0, doc.content.length, ...list.flatMap(a => [a.start_pos, a.end_pos])])].sort((a, b) => a - b);
    const frag = document.createDocumentFragment();
    for (let i = 0; i < pts.length - 1; i++) {
      const s = pts[i], e = pts[i + 1], t = doc.content.slice(s, e);
      const cov = list.filter(a => a.start_pos <= s && a.end_pos >= e);
      if (!cov.length) { frag.append(t); continue; }
      const top = cov.find(a => a.pending) || cov.reduce((x, y) => (y.end_pos - y.start_pos < x.end_pos - x.start_pos ? y : x));
      const real = cov.filter(a => !a.pending);
      const mark = h('mark', {
        class: 'hl' + (real.length > 1 ? ' overlap' : '') + (top.pending ? ' pending' : ''),
        'data-ids': real.map(a => a.id).join(' '),
        title: real.map(a => `${a.tag} (${a.coder})`).join(', '),
      }, t);
      if (!top.pending) mark.style.setProperty('--c', colorOf(top));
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
}

// ---------- review & codebook ----------
async function codebookView() {
  const st = codebookState ||= { q: '', coder: '', unassigned: false, selected: new Set(), focus: null };
  let tags = [], codes = [], users = [];
  const ac = new AbortController();
  cleanup = () => ac.abort();

  const cols = h('div', { class: 'codebook' });
  const excerptCol = h('section', { class: 'col excerpts' });
  view.append(h('section', { class: 'page wide' },
    h('div', { class: 'row' },
      h('h2', {}, 'Review & Codebook'), h('div', { class: 'spacer' }),
      h('button', { onclick: () => load() }, 'Refresh'),
      h('a', { class: 'button', href: '/api/export/codebook.csv' }, 'Codebook CSV'),
      h('a', { class: 'button', href: '/api/export/codebook.json' }, 'Codebook JSON'),
      h('a', { class: 'button', href: '/api/export/excerpts.csv' }, 'All excerpts CSV')),
    h('p', { class: 'muted' }, 'Everyone’s tags are listed on the left. Select tags (or drag them) onto a code to merge them. Drag a code onto another code to nest it. Click any tag or code to read its excerpts.'),
    cols));

  async function load() {
    [tags, codes, users] = await Promise.all([GET('/tags'), GET('/codes'), GET('/users')]);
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
      setKids(listEl, (groups.size ? [...groups.values()].map(group => {
        const ids = group.map(t => t.id);
        const allSel = ids.every(i => st.selected.has(i));
        return h('div', { class: 'tag-group', draggable: true, ondragstart: dragTags(ids) },
          h('div', { class: 'group-head' },
            h('input', { type: 'checkbox', checked: allSel, title: 'Select all coders’ versions', onchange: () => {
              ids.forEach(i => (allSel ? st.selected.delete(i) : st.selected.add(i)));
              selChanged();
            } }),
            h('strong', {}, group[0].name),
            group.length > 1 && h('span', { class: 'muted small' }, ` · ${group.length} coders`)),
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

    return h('section', { class: 'col' },
      h('div', { class: 'col-head' }, h('h3', {}, `All tags (${tags.length})`),
        unassigned.length > 0 && h('button', { class: 'small', onclick: autoGroup, title: 'Create one code per tag name and merge identical names across coders' }, 'Auto-group identical names')),
      h('div', { class: 'filters' },
        h('input', { type: 'search', placeholder: 'Search tags', value: st.q, oninput: e => { st.q = e.target.value; fill(); } }),
        h('select', { value: st.coder, onchange: e => { st.coder = e.target.value; fill(); } },
          h('option', { value: '' }, 'All coders'), users.map(u => h('option', { value: String(u.id) }, u.name))),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: st.unassigned, onchange: e => { st.unassigned = e.target.checked; fill(); } }), 'Unassigned only')),
      sel.length > 0 && h('div', { class: 'selbar' },
        h('strong', {}, `${sel.length} selected`),
        h('button', { class: 'small', onclick: () => setFocus({ type: 'selection' }) }, 'Compare excerpts'),
        h('button', { class: 'primary small', onclick: () => codeDialog(null, sel) }, 'New code from selected'),
        codes.length > 0 && codeSelect(sel),
        h('button', { class: 'small', onclick: () => assign(sel, null) }, 'Unassign'),
        h('button', { class: 'link small', onclick: () => { st.selected.clear(); selChanged(); } }, 'Clear')),
      listEl);
  }

  async function autoGroup() {
    const byName = new Map();
    tags.filter(t => !t.code_id).forEach(t => { const k = t.name.toLowerCase(); byName.set(k, [...(byName.get(k) || []), t]); });
    if (!confirm(`Create or reuse ${plural(byName.size, 'code')} for ${plural([...byName.values()].flat().length, 'unassigned tag')}, merging identical names across coders?`)) return;
    for (const group of byName.values()) {
      const existing = codes.find(c => c.name.toLowerCase() === group[0].name.toLowerCase());
      const ids = group.map(t => t.id);
      if (existing) await POST('/tags/assign', { tag_ids: ids, code_id: existing.id });
      else codes.push(await POST('/codes', { name: group[0].name, tag_ids: ids }));
    }
    st.selected.clear();
    await load();
    toast('Grouped', true);
  }

  function codesCol() {
    const children = pid => codes.filter(c => (c.parent_id ?? null) === pid);
    const node = c => h('div', { class: 'code-node' }, codeCard(c), h('div', { class: 'code-children' }, children(c.id).map(node)));
    const totalUses = codes.reduce((n, c) => n + c.uses, 0);
    return h('section', { class: 'col' },
      h('div', { class: 'col-head' }, h('h3', {}, `Codebook (${codes.length})`),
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
    const mergeSel = c && h('select', {}, h('option', { value: '' }, 'Merge into…'), codes.filter(x => x.id !== c.id && !descendants.has(x.id)).map(x => h('option', { value: x.id }, x.name)));
    const dlg = modal(c ? 'Edit code' : `New code${tagIds.length ? ` from ${plural(tagIds.length, 'tag')}` : ''}`,
      h('div', { class: 'form' },
        h('div', { class: 'row' }, h('label', { class: 'grow' }, 'Name', f.name), h('label', {}, 'Color', f.color)),
        h('label', {}, 'Parent code (theme)', f.parent_id),
        h('label', {}, 'Definition', f.definition),
        h('label', {}, 'Inclusion criteria', f.inclusion),
        h('label', {}, 'Exclusion criteria', f.exclusion),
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
      ex.length ? ex.map(excerptEl) : h('div', { class: 'empty' }, 'This tag has no excerpts.'),
    ];
  }

  function selectionPanel(selTags, ex) {
    const ids = selTags.map(t => t.id);
    return [
      panelHead(`Comparing ${plural(selTags.length, 'tag')}`),
      h('p', { class: 'muted small' }, stats(ex)),
      h('div', { class: 'actions-bar' },
        h('button', { class: 'primary small', onclick: () => codeDialog(null, ids) }, 'New code from these'),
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

// ---------- boot ----------
GET('/me').then(u => { me = u; start(); }).catch(() => {});
