// Draft/template editor: upload document, set recipients and routing order, place fields by clicking on pages.
import { api, h, toast, modal, confirmDialog, FIELD_TYPES } from './common.js';
import { renderPdf, place } from './pdfview.js';

let tmp = 0;
const tmpKey = () => `new-${Date.now()}-${tmp++}`;

export async function renderEditor(container, data, { me, reload }) {
  const env = data.envelope;
  const isTpl = !!env.is_template;
  const S = {
    title: env.title, message: env.message, reminder_days: env.reminder_days, expire_days: env.expire_days,
    recipients: data.recipients.map((r) => ({ key: r.id, id: r.id, role: r.role, label: r.label, name: r.name, email: r.email, routing_order: r.routing_order, color: r.color, has_access_code: r.has_access_code })),
    fields: data.fields.map((f) => ({ ...f, recipient_key: f.recipient_id, required: !!f.required })),
    active: null, armed: null, selected: null, pages: [], dirty: false, saving: null, remap: {},
  };
  if (!S.recipients.length) S.recipients.push({ key: tmpKey(), role: 'signer', label: isTpl ? 'Signer 1' : '', name: '', email: '', routing_order: 1 });
  S.active = S.recipients.find((r) => r.role === 'signer')?.key || null;
  const colors = ['#f5c400', '#4fc3f7', '#81c784', '#ff8a65', '#ba68c8', '#f06292', '#a1887f', '#90a4ae'];
  const colorOf = (key) => colors[Math.max(0, S.recipients.findIndex((r) => r.key === key)) % colors.length];

  // ---------- saving ----------
  let saveTimer;
  const status = h('span', { class: 'small muted' });
  const markDirty = () => { S.dirty = true; status.textContent = 'Unsaved changes'; clearTimeout(saveTimer); saveTimer = setTimeout(save, 900); };
  async function save() {
    clearTimeout(saveTimer);
    if (S.saving) { await S.saving; if (!S.dirty) return; }
    S.dirty = false; status.textContent = 'Saving...';
    const body = {
      title: S.title, message: S.message, reminder_days: S.reminder_days, expire_days: S.expire_days,
      recipients: S.recipients.map((r) => ({ id: r.id, key: r.key, role: r.role, label: r.label, name: r.name, email: r.email, routing_order: r.routing_order, access_code: r.access_code })),
      fields: S.fields.map((f) => ({ recipient_key: f.recipient_key, type: f.type, page: f.page, x: f.x, y: f.y, width: f.width, height: f.height, required: f.required, label: f.label })),
    };
    S.saving = api(`/api/envelopes/${env.id}`, { method: 'PUT', body }).then((res) => {
      let changed = false;
      for (const r of S.recipients) {
        const id = res.ids[r.key];
        if (!id) continue;
        if (r.has_access_code !== res.access[id] || r.access_code) changed = true;
        if (r.key !== id) { changed = true; S.remap[r.key] = id; for (const f of S.fields) if (f.recipient_key === r.key) f.recipient_key = id; if (S.active === r.key) S.active = id; }
        r.key = id; r.id = id; r.has_access_code = res.access[id]; delete r.access_code;
      }
      status.textContent = S.dirty ? 'Unsaved changes' : 'All changes saved';
      if (changed) drawSide();
    }).catch((e) => { S.dirty = true; status.textContent = 'Not saved'; toast(e.message, true); }).finally(() => { S.saving = null; });
    await S.saving;
  }

  // ---------- layout ----------
  const titleInput = h('input', { value: S.title, style: { flex: '1 1 220px', maxWidth: '460px', width: 'auto', fontWeight: 600 }, 'aria-label': 'Title' });
  titleInput.addEventListener('input', () => { S.title = titleInput.value; markDirty(); });
  const side = h('div', { class: 'side' });
  const pagesEl = h('div', { class: 'pages ed' });
  const area = h('div', { class: 'canvas-area' }, pagesEl);
  const sendBtn = isTpl
    ? h('button', { class: 'btn primary', onclick: async () => { await save(); toast('Template saved.'); location.hash = '#/templates'; } }, 'Save template')
    : h('button', { class: 'btn primary', onclick: send }, 'Send');
  container.append(h('div', { class: 'toolbar' },
    h('a', { href: isTpl ? '#/templates' : '#/', class: 'btn small', onclick: async (e) => { e.preventDefault(); await save(); location.hash = isTpl ? '#/templates' : '#/'; } }, '< Back'),
    isTpl ? h('span', { class: 'badge' }, 'Template') : h('span', { class: 'badge draft' }, 'Draft'),
    titleInput, status,
    h('div', { class: 'right row' },
      !isTpl ? h('button', { class: 'btn', onclick: async () => { await save(); const r = await api(`/api/envelopes/${env.id}/copy`, { method: 'POST', body: { as_template: true, title: S.title.replace(/^Please sign:\s*/, '') } }); toast('Saved as a new template.'); location.hash = `#/edit/${r.id}`; } }, 'Save as template') : null,
      h('button', { class: 'btn danger', onclick: async () => {
        if (await confirmDialog(isTpl ? 'Delete template?' : 'Discard draft?', 'This cannot be undone.', 'Delete', true)) { await api(`/api/envelopes/${env.id}`, { method: 'DELETE' }); location.hash = isTpl ? '#/templates' : '#/'; }
      } }, 'Delete'),
      sendBtn)),
    h('div', { class: 'editor', style: { height: 'calc(100vh - 56px - 57px)' } }, side, area));

  // ---------- side panel ----------
  function drawSide() {
    let focused = document.activeElement && side.contains(document.activeElement) ? document.activeElement.dataset.k : null;
    if (focused) { const [k, p] = focused.split(':'); if (S.remap[k]) focused = `${S.remap[k]}:${p}`; }
    side.innerHTML = '';
    // Document
    const fileInput = h('input', { type: 'file', multiple: true, accept: '.pdf,.doc,.docx,.odt,.rtf,.txt,.png,.jpg,.jpeg', class: 'hidden' });
    fileInput.addEventListener('change', () => uploadFiles([...fileInput.files]));
    side.append(h('div', { class: 'section-title' }, '1. Document'));
    if (env.document_file) {
      side.append(h('div', { class: 'small' }, h('b', {}, env.document_name), h('div', { class: 'muted' }, `${env.page_count} pages`)),
        h('button', { class: 'btn small', style: { marginTop: '6px' }, onclick: () => fileInput.click() }, 'Replace document'), fileInput);
    } else side.append(h('p', { class: 'small muted' }, 'Upload a PDF or Word file to start.'), fileInput);

    // Recipients
    side.append(h('div', { class: 'section-title' }, '2. Recipients'));
    S.recipients.forEach((r, i) => {
      const inp = (prop, attrs = {}) => {
        const el = h('input', { value: r[prop] ?? '', 'data-k': `${r.key}:${prop}`, ...attrs });
        el.addEventListener('input', () => { r[prop] = el.value; markDirty(); if (prop === 'name' || prop === 'label') drawFields(); });
        return el;
      };
      const role = h('select', { 'data-k': `${r.key}:role` }, h('option', { value: 'signer', selected: r.role === 'signer' }, 'Needs to sign'), h('option', { value: 'cc', selected: r.role === 'cc' }, 'Receives a copy'));
      role.addEventListener('change', () => {
        r.role = role.value;
        if (r.role === 'cc') { S.fields = S.fields.filter((f) => f.recipient_key !== r.key); if (S.active === r.key) S.active = S.recipients.find((x) => x.role === 'signer')?.key || null; }
        markDirty(); drawSide(); drawFields();
      });
      role.addEventListener('click', (e) => e.stopPropagation());
      const order = h('input', { type: 'number', min: 1, max: 30, value: r.routing_order, title: 'Signing order', style: { width: '58px' }, 'data-k': `${r.key}:order` });
      order.addEventListener('input', () => { r.routing_order = Math.max(1, Number(order.value) || 1); markDirty(); });
      const code = h('input', { type: 'text', placeholder: r.has_access_code ? 'Access code set (type to change)' : 'Access code (optional)', value: r.access_code || '', 'data-k': `${r.key}:code` });
      code.addEventListener('input', () => { r.access_code = code.value; markDirty(); });
      const count = S.fields.filter((f) => f.recipient_key === r.key).length;
      side.append(h('div', { class: 'rcard' + (S.active === r.key ? ' active' : ''), style: { borderLeftColor: r.role === 'signer' ? colorOf(r.key) : '#d1d5db' }, onclick: (e) => { if (r.role === 'signer' && S.active !== r.key && e.target.tagName !== 'SELECT') { S.active = r.key; drawSide(); } } },
        h('div', { class: 'row' }, r.role === 'cc' ? h('span', { class: 'badge', title: 'Gets a copy when completed' }, 'CC') : order, inp('label', { placeholder: isTpl ? 'Role, e.g. Seller' : 'Role (optional)' }),
          h('button', { class: 'btn link small', title: 'Remove recipient', onclick: (e) => { e.stopPropagation(); removeRecipient(r); } }, 'x')),
        h('div', { style: { marginTop: '6px' } }, inp('name', { placeholder: isTpl ? 'Name (blank = fill in per deal)' : 'Full name' })),
        h('div', { style: { marginTop: '6px' } }, inp('email', { type: 'email', placeholder: 'Email' })),
        h('div', { class: 'grid2' }, role, r.role === 'signer' ? code : h('span')),
        r.role === 'signer' ? h('div', { class: 'small muted', style: { marginTop: '6px' } }, S.active === r.key ? `Placing fields for this signer - ${count} field${count === 1 ? '' : 's'}` : `${count} field${count === 1 ? '' : 's'} - click to place fields`) : null));
    });
    side.append(h('div', { class: 'row wrap' },
      h('button', { class: 'btn small', onclick: () => addRecipient('signer') }, '+ Signer'),
      h('button', { class: 'btn small', onclick: () => addRecipient('cc') }, '+ CC (gets a copy)'),
      !S.recipients.some((r) => r.email.toLowerCase() === me.email.toLowerCase()) ? h('button', { class: 'btn small', onclick: () => addRecipient('signer', { name: me.name, email: me.email }) }, '+ Add me') : null),
    h('p', { class: 'small muted' }, 'Same order number = sign at the same time. Lower numbers sign first.'));

    // Fields
    side.append(h('div', { class: 'section-title' }, '3. Fields'));
    if (!env.document_file) side.append(h('p', { class: 'small muted' }, 'Upload a document first.'));
    else if (!S.active) side.append(h('p', { class: 'small muted' }, 'Add a signer to place fields.'));
    else {
      const who = S.recipients.find((r) => r.key === S.active);
      side.append(h('p', { class: 'small' }, 'Pick a field, then click on the page. For: ', h('b', { style: { borderBottom: `3px solid ${colorOf(S.active)}` } }, who.name || who.label || 'Signer')),
        h('div', { class: 'palette' }, Object.entries(FIELD_TYPES).map(([type, t]) => h('button', { class: S.armed === type ? 'armed' : '', onclick: () => { S.armed = S.armed === type ? null : type; area.classList.toggle('armed-cursor', !!S.armed); drawSide(); } }, t.label))));
    }
    const sel = S.fields.find((f) => f === S.selected);
    if (sel) {
      const req = h('input', { type: 'checkbox', checked: sel.required, disabled: !['text', 'checkbox'].includes(sel.type) });
      req.addEventListener('change', () => { sel.required = req.checked; markDirty(); });
      const lbl = h('input', { value: sel.label || '', placeholder: 'Label shown to the signer' });
      lbl.addEventListener('input', () => { sel.label = lbl.value; markDirty(); drawFields(); });
      const owner = h('select', {}, S.recipients.filter((r) => r.role === 'signer').map((r) => h('option', { value: r.key, selected: r.key === sel.recipient_key }, r.name || r.label || 'Signer')));
      owner.addEventListener('change', () => { sel.recipient_key = owner.value; markDirty(); drawFields(); drawSide(); });
      side.append(h('div', { class: 'card', style: { padding: '12px', marginTop: '12px' } },
        h('h3', {}, `Selected: ${FIELD_TYPES[sel.type].label}`), h('label', {}, 'Assigned to'), owner,
        ['text', 'checkbox'].includes(sel.type) ? h('div', {}, h('label', {}, 'Label'), lbl, h('p', { class: 'row small' }, req, 'Required')) : h('p', { class: 'small muted' }, sel.type === 'date_signed' ? 'Filled automatically with the signing date.' : sel.type === 'name' ? 'Filled automatically with the signer name.' : 'Required.'),
        h('button', { class: 'btn small danger', onclick: () => { S.fields = S.fields.filter((f) => f !== sel); S.selected = null; markDirty(); drawFields(); drawSide(); } }, 'Remove field')));
    }

    // Message & settings
    side.append(h('div', { class: 'section-title' }, '4. Email message & settings'));
    const msg = h('textarea', { rows: 4, placeholder: 'Optional message to recipients', 'data-k': 'msg' }, S.message || '');
    msg.addEventListener('input', () => { S.message = msg.value; markDirty(); });
    const rem = h('input', { type: 'number', min: 0, max: 30, value: S.reminder_days, 'data-k': 'rem' });
    rem.addEventListener('input', () => { S.reminder_days = Number(rem.value) || 0; markDirty(); });
    const exp = h('input', { type: 'number', min: 0, max: 365, value: S.expire_days, 'data-k': 'exp' });
    exp.addEventListener('input', () => { S.expire_days = Number(exp.value) || 0; markDirty(); });
    side.append(msg, h('div', { class: 'grid2', style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } },
      h('div', {}, h('label', {}, 'Remind every (days)'), rem), h('div', {}, h('label', {}, 'Expire after (days)'), exp)),
      h('p', { class: 'small muted' }, '0 = never.'));
    if (focused) { const el = side.querySelector(`[data-k="${CSS.escape(focused)}"]`); if (el) { el.focus(); if (el.setSelectionRange && el.type !== 'number' && el.type !== 'email') el.setSelectionRange(el.value.length, el.value.length); } }
  }

  function addRecipient(role, preset = {}) {
    const maxOrder = Math.max(0, ...S.recipients.filter((r) => r.role === 'signer').map((r) => r.routing_order));
    const n = S.recipients.filter((r) => r.role === role).length + 1;
    const r = { key: tmpKey(), role, label: isTpl ? (role === 'cc' ? `Copy ${n}` : `Signer ${n}`) : '', name: '', email: '', routing_order: role === 'cc' ? Math.max(1, maxOrder) : maxOrder + 1, ...preset };
    S.recipients.push(r);
    if (role === 'signer') S.active = r.key;
    markDirty(); drawSide();
  }
  async function removeRecipient(r) {
    const n = S.fields.filter((f) => f.recipient_key === r.key).length;
    if (n && !(await confirmDialog('Remove recipient?', `This also removes their ${n} field(s).`, 'Remove', true))) return;
    S.recipients = S.recipients.filter((x) => x !== r);
    S.fields = S.fields.filter((f) => f.recipient_key !== r.key);
    if (S.active === r.key) S.active = S.recipients.find((x) => x.role === 'signer')?.key || null;
    markDirty(); drawSide(); drawFields();
  }

  async function uploadFiles(files) {
    if (!files.length) return;
    if (S.fields.length && !(await confirmDialog('Replace document?', 'Replacing the document removes all fields you placed.', 'Replace', true))) return;
    await save();
    const fd = new FormData();
    files.forEach((f) => fd.append('files', f));
    status.textContent = files.some((f) => !/\.pdf$/i.test(f.name)) ? 'Converting and uploading...' : 'Uploading...';
    try { await api(`/api/envelopes/${env.id}/document`, { method: 'POST', body: fd }); reload(); }
    catch (e) { status.textContent = ''; toast(e.message, true); }
  }

  // ---------- pages & fields ----------
  function drawFields() {
    for (const pg of S.pages) pg.overlay.innerHTML = '';
    for (const f of S.fields) {
      const pg = S.pages[f.page]; if (!pg) continue;
      const r = S.recipients.find((x) => x.key === f.recipient_key);
      const color = colorOf(f.recipient_key);
      const el = h('div', { class: 'field' + (S.selected === f ? ' sel' : ''), style: { borderColor: color, background: color + '40' }, title: `${FIELD_TYPES[f.type].label} - ${r?.name || r?.label || 'Signer'}` },
        h('span', { class: 'lbl' }, f.type === 'checkbox' ? '' : (f.label && f.type === 'text' ? f.label : FIELD_TYPES[f.type].label)),
        h('button', { class: 'del', title: 'Remove', onpointerdown: (e) => e.stopPropagation(), onclick: (e) => { e.stopPropagation(); S.fields = S.fields.filter((x) => x !== f); S.selected = null; markDirty(); drawFields(); drawSide(); } }, 'x'),
        h('div', { class: 'rs' }));
      place(el, f, pg);
      el.style.fontSize = `${Math.max(8, Math.min(12, (f.height / pg.height) * pg.el.clientHeight * 0.55))}px`;
      el.addEventListener('pointerdown', (e) => startDrag(e, f, pg, el, e.target.classList.contains('rs')));
      pg.overlay.append(el);
    }
  }

  function startDrag(e, f, pg, el, resize) {
    e.preventDefault(); e.stopPropagation();
    if (S.selected !== f) { S.selected = f; S.active = f.recipient_key; drawFields(); drawSide(); el = pg.overlay.querySelector('.field.sel'); }
    const scale = pg.width / pg.el.clientWidth;
    const sx = e.clientX, sy = e.clientY, ox = f.x, oy = f.y, ow = f.width, oh = f.height;
    let moved = false;
    const move = (ev) => {
      const dx = (ev.clientX - sx) * scale, dy = (ev.clientY - sy) * scale;
      if (Math.abs(dx) + Math.abs(dy) > 1) moved = true;
      if (resize) {
        f.width = Math.max(10, Math.min(pg.width - f.x, ow + dx));
        f.height = f.type === 'checkbox' ? f.width : Math.max(10, Math.min(pg.height - f.y, oh + dy));
      } else {
        f.x = Math.max(0, Math.min(pg.width - f.width, ox + dx));
        f.y = Math.max(0, Math.min(pg.height - f.height, oy + dy));
      }
      place(el, f, pg);
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); if (moved) markDirty(); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  }

  function onPageClick(e, pg) {
    if (e.target !== pg.overlay) return;
    if (!S.armed || !S.active) { if (S.selected) { S.selected = null; drawFields(); drawSide(); } return; }
    const rect = pg.overlay.getBoundingClientRect();
    const scale = pg.width / rect.width;
    const t = FIELD_TYPES[S.armed];
    const f = {
      recipient_key: S.active, type: S.armed, page: pg.index, width: t.w, height: t.h, required: true, label: '',
      x: Math.max(0, Math.min(pg.width - t.w, (e.clientX - rect.left) * scale - t.w / 2)),
      y: Math.max(0, Math.min(pg.height - t.h, (e.clientY - rect.top) * scale - t.h / 2)),
    };
    S.fields.push(f); S.selected = f;
    if (!e.shiftKey) { S.armed = null; area.classList.remove('armed-cursor'); }
    markDirty(); drawFields(); drawSide();
  }

  const onKey = (e) => {
    if (!document.body.contains(container)) return window.removeEventListener('keydown', onKey);
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && S.selected) { S.fields = S.fields.filter((f) => f !== S.selected); S.selected = null; markDirty(); drawFields(); drawSide(); e.preventDefault(); }
    if (e.key === 'Escape') { S.armed = null; S.selected = null; area.classList.remove('armed-cursor'); drawFields(); drawSide(); }
  };
  window.addEventListener('keydown', onKey);
  window.addEventListener('beforeunload', (e) => { if (S.dirty && document.body.contains(container)) { save(); e.preventDefault(); } });

  async function send() {
    await save();
    if (S.dirty) return;
    const { errors } = await api(`/api/envelopes/${env.id}/validate`);
    if (errors.length) return modal('Almost ready', h('ul', {}, errors.map((x) => h('li', {}, x))), [{ label: 'OK', value: true, class: 'primary' }]);
    const signers = S.recipients.filter((r) => r.role === 'signer').sort((a, b) => a.routing_order - b.routing_order);
    const ccs = S.recipients.filter((r) => r.role === 'cc');
    const ok = await modal('Send for signature?', h('div', {},
      h('p', {}, h('b', {}, S.title)),
      h('ol', {}, signers.map((r) => h('li', {}, `${r.name} <${r.email}>`, ` - order ${r.routing_order}`))),
      ccs.length ? h('p', { class: 'small' }, 'Copies to: ', ccs.map((r) => r.name).join(', ')) : null,
      h('p', { class: 'small muted' }, 'Signers in the first order get an email now. Each next group is emailed when the previous one has signed.')),
      [{ label: 'Cancel', value: false }, { label: 'Send', value: true, class: 'primary' }]);
    if (!ok) return;
    try { await api(`/api/envelopes/${env.id}/send`, { method: 'POST' }); toast('Sent!'); location.hash = `#/envelope/${env.id}`; }
    catch (e) { toast(e.message, true); }
  }

  drawSide();
  if (!env.document_file) {
    const fi = h('input', { type: 'file', multiple: true, accept: '.pdf,.doc,.docx,.odt,.rtf,.txt,.png,.jpg,.jpeg', class: 'hidden' });
    fi.addEventListener('change', () => uploadFiles([...fi.files]));
    const dz = h('div', { class: 'dropzone', style: { maxWidth: '640px', margin: '60px auto' }, onclick: () => fi.click() },
      h('h2', {}, 'Drop your document here'), h('p', { class: 'muted' }, 'PDF, Word (.docx), or images. Several files are combined into one document in the order you select them.'),
      h('button', { class: 'btn primary' }, 'Choose files'), fi);
    dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('over'); });
    dz.addEventListener('dragleave', () => dz.classList.remove('over'));
    dz.addEventListener('drop', (e) => { e.preventDefault(); dz.classList.remove('over'); uploadFiles([...e.dataTransfer.files]); });
    pagesEl.append(dz);
    return;
  }
  pagesEl.append(h('p', { class: 'muted' }, 'Loading document...'));
  S.pages = await renderPdf(pagesEl, `/api/envelopes/${env.id}/original.pdf`, { maxWidth: 860 });
  for (const pg of S.pages) pg.overlay.addEventListener('click', (e) => onPageClick(e, pg));
  drawFields();
}
