import { api, h, fmtDate } from './common.js';
const out = document.getElementById('out');
document.getElementById('file').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  out.innerHTML = 'Checking...';
  const fd = new FormData(); fd.append('file', f);
  try {
    const r = await api('/api/verify', { method: 'POST', body: fd });
    out.innerHTML = '';
    if (r.match) {
      out.append(h('div', { class: 'card', style: { borderColor: '#86efac', background: '#f0fdf4' } },
        h('h2', { style: { color: '#166534' } }, 'Authentic and unchanged'),
        h('p', {}, h('b', {}, r.envelope.title)), h('p', {}, `Completed ${fmtDate(r.envelope.completed_at)}`),
        h('ul', {}, r.envelope.signers.map((s) => h('li', {}, `${s.name} - signed ${fmtDate(s.signed_at)}`))),
        h('p', { class: 'small muted', style: { wordBreak: 'break-all' } }, `SHA-256: ${r.sha256}`)));
    } else {
      out.append(h('div', { class: 'card', style: { borderColor: '#fecaca', background: '#fef2f2' } },
        h('h2', { style: { color: '#991b1b' } }, 'No match'),
        h('p', {}, 'This file does not match any completed document in our records. It may have been changed after signing, or it is not the final signed copy.'),
        h('p', { class: 'small muted', style: { wordBreak: 'break-all' } }, `SHA-256: ${r.sha256}`)));
    }
  } catch (err) { out.textContent = err.message; }
});
