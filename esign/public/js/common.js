export async function api(url, opts = {}) {
  const o = { credentials: 'same-origin', ...opts, headers: { ...(opts.headers || {}) } };
  if (o.body && !(o.body instanceof FormData) && typeof o.body !== 'string') {
    o.body = JSON.stringify(o.body); o.headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, o);
  let data = {};
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, data });
  return data;
}

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

let toastTimer;
export function toast(msg, isError = false) {
  document.querySelector('.toast')?.remove();
  const t = h('div', { class: 'toast' + (isError ? ' error' : ''), role: 'status' }, msg);
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), isError ? 6000 : 3000);
}

export function modal(title, body, buttons = []) {
  return new Promise((resolve) => {
    const close = (v) => { bg.remove(); resolve(v); };
    const bg = h('div', { class: 'modal-bg', onmousedown: (e) => { if (e.target === bg) close(null); } },
      h('div', { class: 'modal', role: 'dialog' }, h('h2', {}, title), body,
        h('div', { class: 'actions' }, buttons.map((b) => h('button', { class: 'btn ' + (b.class || ''), onclick: async () => {
          if (b.onClick) { const r = await b.onClick(); if (r === false) return; close(r ?? b.value); } else close(b.value);
        } }, b.label)))));
    document.body.append(bg);
    bg.querySelector('input,textarea')?.focus();
  });
}

export const confirmDialog = (title, text, okLabel = 'OK', danger = false) =>
  modal(title, h('p', {}, text), [{ label: 'Cancel', value: false }, { label: okLabel, value: true, class: danger ? 'danger' : 'primary' }]);

export const fmtDate = (iso) => iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '';
export const fmtDay = (iso) => iso ? new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '';

export const STATUS_LABEL = {
  draft: 'Draft', sent: 'In progress', completed: 'Completed', declined: 'Declined', voided: 'Voided', expired: 'Expired',
  created: 'Waiting', viewed: 'Viewed', signed: 'Signed',
};
export const recipientStatusLabel = (r) => r.role === 'cc' ? (r.status === 'completed' ? 'Copy sent' : 'Gets a copy') : ({ created: 'Waiting', sent: 'Sent', viewed: 'Viewed', signed: 'Signed', declined: 'Declined' }[r.status] || r.status);
export const badge = (status, text) => h('span', { class: `badge ${status}` }, text || STATUS_LABEL[status] || status);

export const FIELD_TYPES = {
  signature: { label: 'Signature', w: 150, h: 40 },
  initials: { label: 'Initials', w: 60, h: 34 },
  date_signed: { label: 'Date Signed', w: 90, h: 18 },
  name: { label: 'Full Name', w: 140, h: 18 },
  text: { label: 'Text', w: 140, h: 18 },
  checkbox: { label: 'Checkbox', w: 14, h: 14 },
};
