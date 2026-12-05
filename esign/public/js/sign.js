import { api, h, toast, modal, fmtDate } from './common.js';
import { renderPdf, place } from './pdfview.js';
import { adoptSignature } from './sigpad.js';

const token = location.pathname.split('/').pop();
const root = document.getElementById('root');
let accessCode = sessionStorage.getItem('ac:' + token) || '';
const hdrs = () => (accessCode ? { 'X-Access-Code': accessCode } : {});
const call = (path, opts = {}) => api(`/api/sign/${token}${path}`, { ...opts, headers: { ...hdrs(), ...(opts.headers || {}) } });

const state = { data: null, signature: null, initials: null, values: {}, els: {} };

function screen(title, ...content) {
  root.innerHTML = '';
  root.append(h('div', { class: 'sign-top' }, h('div', { class: 'title' }, state.data?.envelope?.app || 'Document signing')),
    h('div', { class: 'card center-card' }, h('h1', {}, title), ...content));
}

async function load() {
  try { state.data = await call(''); }
  catch (e) {
    if (e.data?.needs_code) return askCode(e.status === 403 && accessCode ? 'Incorrect access code.' : '');
    return screen('Link not available', h('p', {}, e.message), h('p', { class: 'muted small' }, 'If you received a newer email for this document, use the link in that email. Otherwise contact the sender.'));
  }
  route();
}

function askCode(errorText) {
  const input = h('input', { type: 'text', autocomplete: 'one-time-code', placeholder: 'Access code' });
  const err = h('p', { class: 'err' }, errorText || '');
  const go = async () => {
    accessCode = input.value.trim();
    try { await call('/verify-code', { method: 'POST' }); sessionStorage.setItem('ac:' + token, accessCode); load(); }
    catch (e) { err.textContent = e.message; }
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  screen('Access code required', h('p', {}, 'The sender protected this document with an access code. They gave it to you separately (for example by phone or text message).'), input, err, h('p', {}, h('button', { class: 'btn primary big', onclick: go }, 'Continue')));
}

function route() {
  const { envelope: env, recipient: r, can_sign } = state.data;
  document.title = `${env.title} - ${env.app}`;
  if (env.status === 'voided') return screen('This document was voided', h('p', {}, `${env.sender.name} cancelled this document. No action is needed.`));
  if (env.status === 'expired') return screen('This document has expired', h('p', {}, `Contact ${env.sender.name} (${env.sender.email}) if you still need to sign.`));
  if (r.status === 'declined' || env.status === 'declined') return screen('Signing was declined', h('p', {}, 'This document was declined and can no longer be signed.'));
  if (env.completed) return done(true);
  if (r.status === 'signed') return done(false);
  if (!can_sign) return screen('Not ready yet', h('p', {}, 'This document is waiting for someone else to sign first. You will get an email when it is your turn.'));
  if (!r.consented) return consent();
  signView();
}

function consent() {
  const { envelope: env, recipient: r } = state.data;
  const cb = h('input', { type: 'checkbox', id: 'agree' });
  const btn = h('button', { class: 'btn primary big', disabled: true, onclick: async () => {
    btn.disabled = true;
    try { await call('/consent', { method: 'POST' }); state.data.recipient.consented = true; signView(); }
    catch (e) { toast(e.message, true); btn.disabled = false; }
  } }, 'Continue');
  cb.addEventListener('change', () => { btn.disabled = !cb.checked; });
  root.innerHTML = '';
  root.append(h('div', { class: 'sign-top' }, h('div', { class: 'title' }, env.title)),
    h('div', { class: 'card', style: { maxWidth: '640px', margin: '30px auto' } },
      h('h1', {}, `Hello ${r.name},`),
      h('p', {}, `${env.sender.name} (${env.company}) sent you a document to review and sign.`),
      env.message ? h('p', { style: { whiteSpace: 'pre-line', background: '#f9fafb', padding: '10px', borderRadius: '6px' } }, env.message) : null,
      h('h3', {}, 'Electronic Record and Signature Disclosure'),
      h('div', { class: 'disclosure' },
        h('p', {}, `${env.company} would like to provide you with documents and obtain your signature electronically. Please read this disclosure and confirm that you agree.`),
        h('p', {}, h('b', {}, 'Paper copies. '), `You may request a paper copy of any document by contacting ${env.sender.name} at ${env.sender.email}. You may download and print the signed document after signing.`),
        h('p', {}, h('b', {}, 'Withdrawing consent. '), 'You may withdraw your consent to receive documents electronically at any time before signing by choosing "Decline to sign" or by contacting the sender. Withdrawing consent does not affect documents you have already signed.'),
        h('p', {}, h('b', {}, 'Scope. '), 'This consent applies to the documents in this signing request only.'),
        h('p', {}, h('b', {}, 'Requirements. '), 'You need a current web browser, an email account, and the ability to download or print PDF files.'),
        h('p', {}, h('b', {}, 'Legal effect. '), 'Your electronic signature has the same legal effect as a handwritten signature under the U.S. ESIGN Act and the Uniform Electronic Transactions Act (UETA). Your IP address, device information and the time of each action are recorded in an audit trail attached to the completed document.')),
      h('p', { class: 'row', style: { marginTop: '14px' } }, cb, h('label', { for: 'agree', style: { margin: 0, fontWeight: 500 } }, 'I agree to use electronic records and signatures.')),
      h('div', { class: 'row' }, btn, h('button', { class: 'btn link right', onclick: decline }, 'Decline to sign'))));
}

const myFields = () => state.data.fields.filter((f) => f.mine);
const isDone = (f) => {
  if (f.type === 'signature') return !!state.signature;
  if (f.type === 'initials') return !!state.initials;
  if (f.type === 'text') return !!String(state.values[f.id] || '').trim();
  if (f.type === 'checkbox') return !!state.values[f.id];
  return true;
};
const remaining = () => myFields().filter((f) => f.required && !isDone(f));

async function signView() {
  const { envelope: env, recipient: r } = state.data;
  const pagesEl = h('div', { class: 'pages' });
  const counter = h('span', { class: 'grow' });
  const finishBtn = h('button', { class: 'btn primary big', onclick: finish }, 'Finish');
  const nextBtn = h('button', { class: 'btn dark', onclick: next }, 'Next field');
  root.innerHTML = '';
  root.append(
    h('div', { class: 'sign-top' }, h('div', { class: 'title' }, env.title),
      h('button', { class: 'btn small', onclick: () => openPdf(`/api/sign/${token}/document.pdf`, false) }, 'View PDF'),
      h('button', { class: 'btn small', onclick: decline }, 'Decline')),
    h('div', { class: 'sign-body' }, pagesEl),
    h('div', { class: 'sign-bottom' }, counter, nextBtn, finishBtn));
  const update = () => {
    const left = remaining().length;
    counter.textContent = left ? `${left} required field${left > 1 ? 's' : ''} left` : 'All required fields are complete. Click Finish.';
    nextBtn.classList.toggle('hidden', !left);
    for (const f of myFields()) {
      const el = state.els[f.id]; if (!el) continue;
      el.classList.toggle('done', isDone(f));
      if (f.type === 'signature' || f.type === 'initials') {
        const png = f.type === 'signature' ? state.signature : state.initials;
        el.innerHTML = '';
        el.append(png ? h('img', { src: png, alt: f.type }) : (f.type === 'signature' ? 'Sign here' : 'Initial'));
      }
    }
  };
  state.update = update;
  let pages;
  try { pages = await renderPdf(pagesEl, `/api/sign/${token}/document.pdf`, { headers: hdrs() }); }
  catch (e) { return toast(e.message, true); }
  const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: '2-digit', day: '2-digit' });
  for (const f of state.data.fields) {
    const pg = pages[f.page]; if (!pg) continue;
    let el;
    if (!f.mine) {
      el = h('div', { class: 'of' });
      if (f.image) el.append(h('img', { src: f.image, alt: `${f.signer_name} signature` }));
      else if (f.type === 'checkbox') el.textContent = f.value === 'true' ? 'X' : '';
      else if (f.type === 'date_signed') el.textContent = f.value ? new Date(f.value).toLocaleDateString('en-US') : '';
      else el.textContent = f.value || '';
    } else if (f.type === 'signature' || f.type === 'initials') {
      el = h('div', { class: 'sf' + (f.required ? ' req' : ''), tabindex: 0, role: 'button', title: f.type === 'signature' ? 'Click to sign' : 'Click to initial' });
      const act = async () => {
        const key = f.type === 'signature' ? 'signature' : 'initials';
        if (!state[key]) { const png = await adoptSignature(key, r.name); if (!png) return; state[key] = png; }
        else if (await modal('Change ' + key + '?', h('p', {}, `Your adopted ${key} is applied to every ${key} field. Do you want to change it?`), [{ label: 'Keep', value: false }, { label: 'Change', value: true, class: 'primary' }])) {
          const png = await adoptSignature(key, r.name); if (png) state[key] = png;
        }
        update();
      };
      el.addEventListener('click', act);
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); act(); } });
    } else if (f.type === 'text') {
      const input = h('input', { type: 'text', placeholder: f.label || (f.required ? 'Required' : 'Optional'), 'aria-label': f.label || 'Text field', maxlength: 500 });
      input.addEventListener('input', () => { state.values[f.id] = input.value; update(); });
      el = h('div', { class: 'sf' + (f.required ? ' req' : '') }, input);
      el.style.padding = '0';
    } else if (f.type === 'checkbox') {
      const cb = h('input', { type: 'checkbox', 'aria-label': f.label || 'Checkbox' });
      cb.addEventListener('change', () => { state.values[f.id] = cb.checked; update(); });
      el = h('div', { class: 'sf cb' + (f.required ? ' req' : '') }, cb);
      // The box can be tiny on phones: tapping anywhere in its enlarged area toggles it.
      el.addEventListener('click', (e) => { if (e.target !== cb) { cb.checked = !cb.checked; cb.dispatchEvent(new Event('change')); } });
    } else {
      el = h('div', { class: 'sf done', title: f.type === 'name' ? 'Filled automatically' : 'Filled automatically when you finish' }, f.type === 'name' ? r.name : today);
      el.style.fontWeight = '500'; el.style.color = '#0c1a5a';
    }
    place(el, f, pg);
    const fs = Math.max(8, Math.min(14, (f.height / pg.height) * pg.el.clientHeight * 0.6));
    el.style.fontSize = `${fs}px`;
    pg.overlay.append(el);
    if (f.mine) state.els[f.id] = el;
  }
  update();
}

function next() {
  const f = remaining()[0]; if (!f) return;
  const el = state.els[f.id];
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  el.querySelector('input')?.focus({ preventScroll: true });
}

async function finish() {
  if (remaining().length) { toast('Please complete all required fields.', true); return next(); }
  const ok = await modal('Finish signing?', h('p', {}, 'By clicking Sign, you are signing this document electronically. You agree your electronic signature is the legal equivalent of your handwritten signature.'), [{ label: 'Review again', value: false }, { label: 'Sign', value: true, class: 'primary' }]);
  if (!ok) return;
  try {
    await call('/submit', { method: 'POST', body: { signature: state.signature, initials: state.initials, values: state.values } });
    state.data = await call('');
    route();
  } catch (e) { toast(e.message, true); }
}

async function decline() {
  const ta = h('textarea', { rows: 4, placeholder: 'Reason (optional)' });
  const ok = await modal('Decline to sign?', h('div', {}, h('p', {}, 'The sender will be notified and the document will be cancelled for everyone.'), ta), [{ label: 'Cancel', value: false }, { label: 'Decline', value: true, class: 'danger' }]);
  if (!ok) return;
  try { await call('/decline', { method: 'POST', body: { reason: ta.value } }); state.data = await call(''); route(); }
  catch (e) { toast(e.message, true); }
}

function done(completed) {
  const { envelope: env } = state.data;
  const dl = (download) => `/api/sign/${token}/document.pdf?completed=1${download ? '&download=1' : ''}`;
  if (completed) {
    screen('Document completed',
      h('p', {}, `All parties have signed "${env.title}". A copy was emailed to you.`),
      h('p', { class: 'row', style: { justifyContent: 'center' } },
        h('button', { class: 'btn primary big', onclick: () => openPdf(dl(true), true) }, 'Download signed PDF'),
        h('button', { class: 'btn big', onclick: () => openPdf(dl(false), false) }, 'View')));
  } else {
    screen('Thank you for signing!', h('p', {}, `You signed "${env.title}".`), h('p', { class: 'muted' }, 'You will receive the completed document by email once everyone has signed.'));
  }
}

// Fetch with the access-code header (if any) so protected documents can also be downloaded.
async function openPdf(url, download) {
  const res = await fetch(url, { headers: hdrs() });
  if (!res.ok) return toast('The file is not available yet.', true);
  const blobUrl = URL.createObjectURL(await res.blob());
  if (download) { const a = h('a', { href: blobUrl, download: `${state.data.envelope.title} - signed.pdf` }); document.body.append(a); a.click(); a.remove(); }
  else window.open(blobUrl, '_blank', 'noopener');
}

load();
