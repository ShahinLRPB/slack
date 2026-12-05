import { api, h, toast, modal, confirmDialog, fmtDate, fmtDay, badge, recipientStatusLabel, STATUS_LABEL } from './common.js';
import { renderEditor } from './editor.js';

const root = document.getElementById('root');
const app = { me: null, appName: 'LRPB Sign' };

async function boot() {
  const r = await api('/api/me');
  app.me = r.user; app.appName = r.appName; app.company = r.companyName;
  document.title = app.appName;
  window.addEventListener('hashchange', router);
  router();
}

function shell(active, content, { full = false } = {}) {
  const link = (href, label, key) => h('a', { href, class: active === key ? 'active' : '' }, label);
  root.innerHTML = '';
  root.append(
    h('header', { class: 'topbar' },
      h('a', { class: 'brand', href: '#/' }, h('span', { class: 'logo' }, 'S'), app.appName),
      h('nav', {}, link('#/', 'Envelopes', 'home'), link('#/templates', 'Templates', 'templates'), app.me.is_admin ? link('#/users', 'Team', 'users') : null),
      h('div', { class: 'user' }, h('span', {}, app.me.name), h('a', { href: '#/account' }, 'Account'), h('a', { onclick: logout }, 'Sign out'))),
    full ? content : h('main', {}, content));
}

async function logout() { await api('/api/logout', { method: 'POST' }); app.me = null; location.hash = '#/'; router(); }

function loginView() {
  const email = h('input', { type: 'email', autocomplete: 'username', required: true });
  const pw = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const err = h('p', { class: 'err' });
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault(); err.textContent = '';
    try { const r = await api('/api/login', { method: 'POST', body: { email: email.value, password: pw.value } }); app.me = r.user; router(); }
    catch (ex) { err.textContent = ex.message; }
  } }, h('label', {}, 'Email'), email, h('label', {}, 'Password'), pw, err, h('button', { class: 'btn primary big', style: { width: '100%', marginTop: '8px' } }, 'Sign in'));
  root.innerHTML = '';
  root.append(h('div', { class: 'login-wrap' }, h('div', { class: 'card login' },
    h('div', { class: 'row', style: { marginBottom: '14px' } }, h('span', { class: 'badge', style: { background: '#fca311', color: '#14213d', fontSize: '15px' } }, 'S'), h('h1', { style: { margin: 0 } }, app.appName)),
    h('p', { class: 'muted' }, `${app.company} team sign-in`), form)));
  email.focus();
}

async function router() {
  if (!app.me) return loginView();
  const [, route, id] = (location.hash || '#/').split('/');
  try {
    if (!route) return await home();
    if (route === 'envelope') return await envelopeView(id);
    if (route === 'edit') return await editView(id);
    if (route === 'templates') return await templatesView();
    if (route === 'users') return await usersView();
    if (route === 'account') return accountView();
    location.hash = '#/';
  } catch (e) {
    if (e.status === 401) { app.me = null; return loginView(); }
    shell('', h('div', { class: 'card' }, h('p', { class: 'err' }, e.message)));
  }
}

// ---------------- Envelope list ----------------
const listState = { status: 'action', q: '' };
async function home() {
  const data = await api(`/api/envelopes?status=${listState.status}&q=${encodeURIComponent(listState.q)}`);
  const c = data.counts;
  const tab = (key, label, n) => h('a', { class: listState.status === key ? 'active' : '', onclick: () => { listState.status = key; home(); } }, label, n ? h('span', { class: 'n' }, n) : null);
  const search = h('input', { type: 'search', placeholder: 'Search by title, name or email', value: listState.q, style: { maxWidth: '320px' } });
  let t; search.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { listState.q = search.value; home().then(() => { const s = document.querySelector('input[type=search]'); s.focus(); s.setSelectionRange(s.value.length, s.value.length); }); }, 300); });
  const rows = data.envelopes.map((e) => h('tr', { class: 'click', onclick: () => { location.hash = e.status === 'draft' ? `#/edit/${e.id}` : `#/envelope/${e.id}`; } },
    h('td', {}, h('div', { style: { fontWeight: 600 } }, e.title), h('div', { class: 'small muted' }, e.recipients.filter((r) => r.role === 'signer').map((r) => r.name || r.label || '(no name)').join(', ') || 'No recipients yet')),
    h('td', {}, badge(e.status)),
    h('td', {}, progress(e)),
    h('td', { class: 'small muted' }, fmtDate(e.updated_at)),
    h('td', { class: 'small muted' }, e.owner_name)));
  shell('home', h('div', {},
    h('div', { class: 'row', style: { marginBottom: '16px' } }, h('h1', { style: { margin: 0 } }, 'Envelopes'), h('div', { class: 'right row' },
      h('button', { class: 'btn', onclick: useTemplatePicker }, 'Use a template'),
      h('button', { class: 'btn primary', onclick: newEnvelope }, '+ New envelope'))),
    h('div', { class: 'card', style: { padding: '0 20px 10px' } },
      h('div', { class: 'row wrap', style: { justifyContent: 'space-between' } },
        h('div', { class: 'tabs', style: { marginBottom: 0, borderBottom: 'none' } },
          tab('action', 'Waiting for others', c.sent), tab('completed', 'Completed'), tab('draft', 'Drafts', c.draft), tab('declined', 'Declined'), tab('voided', 'Voided'), tab('expired', 'Expired'), tab('all', 'All')),
        search),
      rows.length ? h('table', { class: 'list' }, h('thead', {}, h('tr', {}, h('th', {}, 'Subject'), h('th', {}, 'Status'), h('th', {}, 'Signed'), h('th', {}, 'Last change'), h('th', {}, 'Sender'))), h('tbody', {}, rows))
        : h('div', { class: 'empty' }, listState.q ? 'No envelopes match your search.' : 'Nothing here yet.'))));
}

function progress(e) {
  const signers = e.recipients.filter((r) => r.role === 'signer');
  if (!signers.length) return h('span', { class: 'muted small' }, '-');
  const done = signers.filter((r) => r.status === 'signed').length;
  return h('span', { class: 'small' }, `${done} of ${signers.length}`);
}

async function newEnvelope() {
  const { id } = await api('/api/envelopes', { method: 'POST', body: {} });
  location.hash = `#/edit/${id}`;
}

async function useTemplatePicker() {
  const { envelopes } = await api('/api/envelopes?templates=1');
  if (!envelopes.length) return modal('No templates yet', h('p', {}, 'Create a template from the Templates page first, or save any draft as a template.'), [{ label: 'OK', value: true, class: 'primary' }]);
  const list = h('div', {}, envelopes.map((t) => h('div', { class: 'recip' },
    h('div', { class: 'grow' }, h('b', {}, t.title), h('div', { class: 'small muted' }, `${t.page_count} pages - ${t.recipients.map((r) => r.label || r.name || r.role).join(', ')}`)),
    h('button', { class: 'btn primary small', onclick: () => useTemplate(t.id) }, 'Use'))));
  modal('Choose a template', list, [{ label: 'Close', value: null }]);
}

export async function useTemplate(id) {
  document.querySelector('.modal-bg')?.remove();
  const r = await api(`/api/envelopes/${id}/copy`, { method: 'POST', body: { as_template: false } });
  location.hash = `#/edit/${r.id}`;
}

// ---------------- Envelope details ----------------
async function envelopeView(id) {
  const d = await api(`/api/envelopes/${id}`);
  const e = d.envelope;
  if (e.status === 'draft') { location.hash = `#/edit/${id}`; return; }
  const act = async (fn, msg) => { try { await fn(); if (msg) toast(msg); envelopeView(id); } catch (ex) { toast(ex.message, true); } };
  const voidIt = async () => {
    const ta = h('textarea', { rows: 3, placeholder: 'Reason (shown to recipients)' });
    if (await modal('Void this envelope?', h('div', {}, h('p', {}, 'Recipients can no longer sign it. Anyone who already received it will be notified.'), ta), [{ label: 'Cancel', value: false }, { label: 'Void', value: true, class: 'danger' }]))
      act(() => api(`/api/envelopes/${id}/void`, { method: 'POST', body: { reason: ta.value } }), 'Envelope voided.');
  };
  const correct = async (r) => {
    const name = h('input', { value: r.name }); const email = h('input', { type: 'email', value: r.email });
    if (await modal(`Correct ${r.name}`, h('div', {}, h('p', { class: 'small muted' }, 'The old signing link stops working and a new email is sent.'), h('label', {}, 'Name'), name, h('label', {}, 'Email'), email), [{ label: 'Cancel', value: false }, { label: 'Save and resend', value: true, class: 'primary' }]))
      act(() => api(`/api/envelopes/${id}/recipients/${r.id}`, { method: 'PATCH', body: { name: name.value, email: email.value } }), 'Recipient updated and email sent.');
  };
  const recips = d.recipients.map((r) => h('div', { class: 'recip' },
    h('div', { class: 'order' }, r.role === 'cc' ? 'CC' : r.routing_order),
    h('div', { class: 'grow' },
      h('div', {}, h('b', {}, r.name), ' ', h('span', { class: 'muted' }, `<${r.email}>`), r.label ? h('span', { class: 'muted small' }, ` - ${r.label}`) : null, r.has_access_code ? h('span', { class: 'badge', style: { marginLeft: '6px' } }, 'Access code') : null),
      h('div', { class: 'small muted' },
        r.signed_at ? `Signed ${fmtDate(r.signed_at)}${r.sign_ip ? ` from IP ${r.sign_ip}` : ''}` :
        r.declined_at ? `Declined ${fmtDate(r.declined_at)}: ${r.decline_reason}` :
        r.viewed_at ? `Viewed ${fmtDate(r.viewed_at)}` : r.sent_at ? `Sent ${fmtDate(r.sent_at)}` : r.role === 'cc' ? 'Receives a copy when completed' : 'Waiting for earlier signers')),
    badge(r.status === 'completed' ? 'completed' : r.status, recipientStatusLabel(r)),
    e.status === 'sent' && r.role === 'signer' && ['sent', 'viewed'].includes(r.status) ? h('div', { class: 'row' },
      h('button', { class: 'btn small', onclick: () => act(() => api(`/api/envelopes/${id}/recipients/${r.id}/remind`, { method: 'POST' }), 'Reminder sent.') }, 'Remind'),
      h('button', { class: 'btn small', onclick: () => correct(r) }, 'Correct')) : null));
  const events = d.events.slice().reverse().map((ev) => h('li', {}, h('span', { class: 't' }, fmtDate(ev.at)), h('span', {}, h('b', {}, ev.actor), ` ${ev.action}`, ev.detail ? h('span', { class: 'muted' }, ` - ${ev.detail}`) : null, ev.ip ? h('span', { class: 'muted small' }, ` (IP ${ev.ip})`) : null)));
  shell('home', h('div', {},
    h('p', {}, h('a', { href: '#/' }, '< All envelopes')),
    h('div', { class: 'card' },
      h('div', { class: 'row wrap' }, h('div', { class: 'grow' }, h('h1', { style: { marginBottom: '6px' } }, e.title), h('div', { class: 'muted small' }, `Sent by ${e.owner_name} on ${fmtDate(e.sent_at)} - ${e.document_name} (${e.page_count} pages)`)), badge(e.status)),
      e.voided_reason ? h('p', { class: 'err' }, `Voided: ${e.voided_reason}`) : null,
      h('div', { class: 'row wrap', style: { marginTop: '16px' } },
        e.completed_file ? h('a', { class: 'btn primary', href: `/api/envelopes/${id}/completed.pdf?download=1` }, 'Download signed PDF') : null,
        e.completed_file ? h('a', { class: 'btn', href: `/api/envelopes/${id}/completed.pdf`, target: '_blank' }, 'View signed PDF') : null,
        e.status === 'completed' && !e.completed_file ? h('span', { class: 'muted' }, 'Preparing the signed PDF... refresh in a moment.') : null,
        h('a', { class: 'btn', href: `/api/envelopes/${id}/original.pdf`, target: '_blank' }, 'View original'),
        h('button', { class: 'btn', onclick: () => act(async () => { const r = await api(`/api/envelopes/${id}/copy`, { method: 'POST', body: {} }); location.hash = `#/edit/${r.id}`; }) }, 'Copy to new envelope'),
        h('button', { class: 'btn', onclick: () => act(async () => { const r = await api(`/api/envelopes/${id}/copy`, { method: 'POST', body: { as_template: true, title: e.title } }); location.hash = `#/edit/${r.id}`; }) }, 'Save as template'),
        e.status === 'sent' ? h('button', { class: 'btn danger', onclick: voidIt }, 'Void') : null,
        app.me.is_admin && ['voided', 'declined', 'expired'].includes(e.status) ? h('button', { class: 'btn danger', onclick: async () => {
          if (await confirmDialog('Delete envelope?', 'This permanently removes the envelope, its document and history.', 'Delete', true)) act(async () => { await api(`/api/envelopes/${id}`, { method: 'DELETE' }); location.hash = '#/'; });
        } }, 'Delete') : null),
      e.completed_sha256 ? h('p', { class: 'small muted', style: { marginTop: '14px', wordBreak: 'break-all' } }, `Signed PDF fingerprint (SHA-256): ${e.completed_sha256}`) : null),
    h('div', { class: 'card' }, h('h2', {}, 'Recipients'), recips),
    h('div', { class: 'card' }, h('h2', {}, 'History (audit trail)'), h('ul', { class: 'timeline' }, events))));
}

// ---------------- Editor ----------------
async function editView(id) {
  const d = await api(`/api/envelopes/${id}`);
  if (d.envelope.status !== 'draft') { location.hash = `#/envelope/${id}`; return; }
  const container = h('div');
  shell(d.envelope.is_template ? 'templates' : 'home', container, { full: true });
  await renderEditor(container, d, { me: app.me, reload: () => editView(id) });
}

// ---------------- Templates ----------------
async function templatesView() {
  const { envelopes } = await api('/api/envelopes?templates=1');
  const create = async () => { const r = await api('/api/envelopes', { method: 'POST', body: { is_template: true } }); location.hash = `#/edit/${r.id}`; };
  shell('templates', h('div', {},
    h('div', { class: 'row', style: { marginBottom: '16px' } }, h('h1', { style: { margin: 0 } }, 'Templates'), h('button', { class: 'btn primary right', onclick: create }, '+ New template')),
    h('p', { class: 'muted' }, 'Templates hold a document, its recipient roles (for example Buyer: Cody Dover, Seller: blank) and the signature fields, ready to reuse for each deal.'),
    h('div', { class: 'card' }, envelopes.length ? h('table', { class: 'list' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Template'), h('th', {}, 'Roles'), h('th', {}, 'Pages'), h('th', {}, 'Updated'), h('th', {}, ''))),
      h('tbody', {}, envelopes.map((t) => h('tr', {},
        h('td', {}, h('b', {}, t.title)),
        h('td', { class: 'small' }, t.recipients.map((r) => `${r.label || r.role}${r.name ? ` (${r.name})` : ''}`).join(', ')),
        h('td', {}, t.page_count),
        h('td', { class: 'small muted' }, fmtDay(t.updated_at)),
        h('td', {}, h('div', { class: 'row' },
          h('button', { class: 'btn primary small', onclick: () => useTemplate(t.id) }, 'Use'),
          h('a', { class: 'btn small', href: `#/edit/${t.id}` }, 'Edit'),
          h('button', { class: 'btn small danger', onclick: async () => {
            if (await confirmDialog('Delete template?', `Delete "${t.title}"? Envelopes already sent are not affected.`, 'Delete', true)) { await api(`/api/envelopes/${t.id}`, { method: 'DELETE' }); templatesView(); }
          } }, 'Delete')))))))
      : h('div', { class: 'empty' }, 'No templates yet. Create one for your PSA, Assignment, Addendum and other common documents.'))));
}

// ---------------- Team (admin) ----------------
async function usersView() {
  const { users } = await api('/api/users');
  const add = async () => {
    const name = h('input'); const email = h('input', { type: 'email' }); const pw = h('input', { type: 'text', placeholder: 'At least 10 characters' });
    const admin = h('input', { type: 'checkbox' }); const err = h('p', { class: 'err' });
    await modal('Add team member', h('div', {}, h('label', {}, 'Full name'), name, h('label', {}, 'Email'), email, h('label', {}, 'Temporary password'), pw,
      h('p', { class: 'row' }, admin, h('span', {}, 'Admin (can manage team members)')), err), [
      { label: 'Cancel', value: null },
      { label: 'Add', class: 'primary', onClick: async () => {
        try { await api('/api/users', { method: 'POST', body: { name: name.value, email: email.value, password: pw.value, is_admin: admin.checked } }); return true; }
        catch (e) { err.textContent = e.message; return false; }
      } }]);
    usersView();
  };
  const patch = async (u, body, msg) => { try { await api(`/api/users/${u.id}`, { method: 'PATCH', body }); toast(msg); usersView(); } catch (e) { toast(e.message, true); } };
  const reset = async (u) => {
    const pw = h('input', { type: 'text', placeholder: 'At least 10 characters' });
    if (await modal(`Reset password for ${u.name}`, h('div', {}, h('label', {}, 'New password'), pw), [{ label: 'Cancel', value: false }, { label: 'Reset', value: true, class: 'primary' }])) patch(u, { password: pw.value }, 'Password reset.');
  };
  shell('users', h('div', {},
    h('div', { class: 'row', style: { marginBottom: '16px' } }, h('h1', { style: { margin: 0 } }, 'Team'), h('button', { class: 'btn primary right', onclick: add }, '+ Add team member')),
    h('div', { class: 'card' }, h('table', { class: 'list' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Email'), h('th', {}, 'Role'), h('th', {}, 'Status'), h('th', {}, ''))),
      h('tbody', {}, users.map((u) => h('tr', {},
        h('td', {}, u.name), h('td', {}, u.email), h('td', {}, u.is_admin ? 'Admin' : 'Sender'),
        h('td', {}, u.active ? badge('completed', 'Active') : badge('voided', 'Deactivated')),
        h('td', {}, h('div', { class: 'row' },
          h('button', { class: 'btn small', onclick: () => reset(u) }, 'Reset password'),
          u.id !== app.me.id ? h('button', { class: 'btn small', onclick: () => patch(u, { is_admin: !u.is_admin }, 'Role updated.') }, u.is_admin ? 'Make sender' : 'Make admin') : null,
          u.id !== app.me.id ? h('button', { class: 'btn small ' + (u.active ? 'danger' : ''), onclick: () => patch(u, { active: !u.active }, u.active ? 'Deactivated.' : 'Reactivated.') }, u.active ? 'Deactivate' : 'Reactivate') : null)))))))));
}

function accountView() {
  const cur = h('input', { type: 'password', autocomplete: 'current-password' }); const pw = h('input', { type: 'password', autocomplete: 'new-password' }); const pw2 = h('input', { type: 'password', autocomplete: 'new-password' });
  const save = async () => {
    if (pw.value !== pw2.value) return toast('New passwords do not match.', true);
    try { await api('/api/me/password', { method: 'POST', body: { current: cur.value, password: pw.value } }); toast('Password changed.'); cur.value = pw.value = pw2.value = ''; }
    catch (e) { toast(e.message, true); }
  };
  shell('', h('div', { class: 'card', style: { maxWidth: '480px' } }, h('h1', {}, 'Account'), h('p', {}, `${app.me.name} - ${app.me.email}`),
    h('h2', {}, 'Change password'), h('label', {}, 'Current password'), cur, h('label', {}, 'New password'), pw, h('label', {}, 'Confirm new password'), pw2,
    h('p', {}, h('button', { class: 'btn primary', onclick: save }, 'Change password'))));
}

boot();
