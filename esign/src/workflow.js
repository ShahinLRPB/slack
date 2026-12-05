// Envelope lifecycle: sending, routing order, signing, declining, completion, reminders, expiry.
import fs from 'node:fs';
import path from 'node:path';
import { db, now, logEvent } from './db.js';
import { config } from './config.js';
import { newToken, hashToken, sha256, escapeHtml } from './util.js';
import { sendMail, layout } from './mail.js';
import { renderCompletedPdf } from './pdf.js';
import { sealPdf } from './seal.js';

export const getEnvelope = (id) => db.prepare('SELECT * FROM envelopes WHERE id = ?').get(id);
export const getRecipients = (envId) => db.prepare('SELECT * FROM recipients WHERE envelope_id = ? ORDER BY routing_order, sort').all(envId);
export const getFields = (envId) => db.prepare('SELECT * FROM fields WHERE envelope_id = ? ORDER BY page, y, x').all(envId);
export const getEvents = (envId) => db.prepare('SELECT * FROM events WHERE envelope_id = ? ORDER BY id').all(envId);

const signLink = (token) => `${config.baseUrl}/s/${token}`;
const ownerOf = (env) => db.prepare('SELECT * FROM users WHERE id = ?').get(env.owner_id);

export function validateForSend(envId) {
  const env = getEnvelope(envId);
  const recips = getRecipients(envId);
  const fields = getFields(envId);
  const errors = [];
  if (!env.document_file) errors.push('Upload a document first.');
  const signers = recips.filter((r) => r.role === 'signer');
  if (!signers.length) errors.push('Add at least one signer.');
  for (const r of recips) {
    if (!r.name.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email.trim())) errors.push(`Enter a name and a valid email for ${r.label || r.role} #${r.routing_order}.`);
  }
  for (const s of signers) {
    if (!fields.some((f) => f.recipient_id === s.id && f.type === 'signature')) errors.push(`${s.name || s.label || 'A signer'} needs at least one Signature field.`);
  }
  return errors;
}

async function notifySigner(env, r, { reminder = false } = {}) {
  const token = newToken();
  db.prepare('INSERT INTO recipient_tokens (token_hash, recipient_id, created_at) VALUES (?,?,?)').run(hashToken(token), r.id, now());
  db.prepare("UPDATE recipients SET status = CASE WHEN status = 'created' THEN 'sent' ELSE status END, sent_at = COALESCE(sent_at, ?) WHERE id = ?")
    .run(now(), r.id);
  const owner = ownerOf(env);
  const subject = `${reminder ? 'Reminder: ' : ''}${/^please sign/i.test(env.title) ? env.title : 'Please sign: ' + env.title}`;
  const html = layout({
    heading: `${owner.name} sent you a document to sign`,
    body: `<p>Hello ${escapeHtml(r.name)},</p><p><b>${escapeHtml(env.title)}</b></p>${env.message ? `<p style="white-space:pre-line">${escapeHtml(env.message)}</p>` : ''}${r.access_code_hash ? '<p>You will need the <b>access code</b> provided to you separately by the sender.</p>' : ''}`,
    button: 'Review & Sign', url: signLink(token),
  });
  await sendMail({ to: `"${r.name.replace(/"/g, '')}" <${r.email}>`, subject, html });
  return token;
}

// Sends the envelope to every signer in the lowest routing order that has not finished.
async function advance(envId) {
  const env = getEnvelope(envId);
  if (env.status !== 'sent') return;
  const signers = getRecipients(envId).filter((r) => r.role === 'signer');
  const pending = signers.filter((r) => r.status !== 'signed');
  if (!pending.length) return completeEnvelope(envId);
  const order = Math.min(...pending.map((r) => r.routing_order));
  for (const r of pending.filter((x) => x.routing_order === order && x.status === 'created')) {
    await notifySigner(env, r);
    logEvent({ envelopeId: envId, recipientId: r.id, actor: 'System', action: 'Sent to signer', detail: `${r.name} <${r.email}>` });
  }
}

export async function sendEnvelope(envId, user, ip) {
  const errors = validateForSend(envId);
  if (errors.length) throw Object.assign(new Error(errors.join(' ')), { status: 400 });
  db.prepare("UPDATE envelopes SET status = 'sent', sent_at = ?, updated_at = ? WHERE id = ?").run(now(), now(), envId);
  logEvent({ envelopeId: envId, actor: user.name, action: 'Envelope sent', ip });
  await advance(envId);
}

export function findRecipientByToken(token) {
  if (!token || token.length < 20) return null;
  return db.prepare('SELECT r.* FROM recipient_tokens t JOIN recipients r ON r.id = t.recipient_id WHERE t.token_hash = ?').get(hashToken(token)) || null;
}

export function markViewed(r, ip, ua) {
  if (!r.viewed_at) {
    db.prepare("UPDATE recipients SET viewed_at = ?, status = CASE WHEN status = 'sent' THEN 'viewed' ELSE status END WHERE id = ?").run(now(), r.id);
    logEvent({ envelopeId: r.envelope_id, recipientId: r.id, actor: r.name, action: 'Opened document', ip, userAgent: ua });
  }
}

export function recordConsent(r, ip, ua) {
  if (!r.consented_at) {
    db.prepare('UPDATE recipients SET consented_at = ? WHERE id = ?').run(now(), r.id);
    logEvent({ envelopeId: r.envelope_id, recipientId: r.id, actor: r.name, action: 'Agreed to use electronic records and signatures', ip, userAgent: ua });
  }
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
function decodePng(dataUrl) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > 600_000 || !buf.subarray(0, 4).equals(PNG_SIG)) return null;
  return buf;
}

export async function submitSignature(r, { signature, initials, values }, ip, ua) {
  const env = getEnvelope(r.envelope_id);
  if (env.status !== 'sent') throw Object.assign(new Error('This envelope is no longer open for signing.'), { status: 409 });
  if (r.status === 'signed') throw Object.assign(new Error('You have already signed this document.'), { status: 409 });
  if (!r.consented_at) throw Object.assign(new Error('Please agree to the electronic signature disclosure first.'), { status: 400 });
  const myFields = getFields(env.id).filter((f) => f.recipient_id === r.id);
  const sigPng = decodePng(signature);
  const iniPng = decodePng(initials);
  if (myFields.some((f) => f.type === 'signature') && !sigPng) throw Object.assign(new Error('Please adopt your signature.'), { status: 400 });
  if (myFields.some((f) => f.type === 'initials') && !iniPng) throw Object.assign(new Error('Please adopt your initials.'), { status: 400 });
  const vals = values && typeof values === 'object' ? values : {};
  const upd = db.prepare('UPDATE fields SET value = ? WHERE id = ?');
  const tx = db.transaction(() => {
    for (const f of myFields) {
      if (f.type === 'text') {
        const v = String(vals[f.id] ?? '').slice(0, 500).trim();
        if (f.required && !v) throw Object.assign(new Error(`Please complete the field "${f.label || 'Text'}".`), { status: 400 });
        upd.run(v, f.id);
      } else if (f.type === 'checkbox') {
        const v = vals[f.id] === true || vals[f.id] === 'true';
        if (f.required && !v) throw Object.assign(new Error(`Please check the required box "${f.label || 'Checkbox'}".`), { status: 400 });
        upd.run(String(v), f.id);
      }
    }
    db.prepare(`UPDATE recipients SET status = 'signed', signed_at = ?, sign_ip = ?, sign_user_agent = ?, signature_png = ?, initials_png = ? WHERE id = ?`)
      .run(now(), ip, String(ua || '').slice(0, 300), sigPng, iniPng, r.id);
  });
  tx();
  logEvent({ envelopeId: env.id, recipientId: r.id, actor: r.name, action: 'Signed', ip, userAgent: ua });
  await advance(env.id);
}

export async function declineEnvelope(r, reason, ip, ua) {
  const env = getEnvelope(r.envelope_id);
  if (env.status !== 'sent' || r.status === 'signed') throw Object.assign(new Error('This envelope can no longer be declined.'), { status: 409 });
  const why = String(reason || '').slice(0, 1000).trim() || 'No reason given';
  db.prepare("UPDATE recipients SET status = 'declined', declined_at = ?, decline_reason = ? WHERE id = ?").run(now(), why, r.id);
  db.prepare("UPDATE envelopes SET status = 'declined', updated_at = ? WHERE id = ?").run(now(), env.id);
  logEvent({ envelopeId: env.id, recipientId: r.id, actor: r.name, action: 'Declined to sign', detail: why, ip, userAgent: ua });
  const owner = ownerOf(env);
  await sendMail({
    to: owner.email, subject: `Declined: ${env.title}`,
    html: layout({ heading: `${r.name} declined to sign`, body: `<p><b>${escapeHtml(env.title)}</b></p><p>Reason: ${escapeHtml(why)}</p>`, button: 'View envelope', url: `${config.baseUrl}/app/#/envelope/${env.id}`, footer: ' ' }),
  });
}

export async function voidEnvelope(envId, user, reason, ip) {
  const env = getEnvelope(envId);
  if (env.status !== 'sent') throw Object.assign(new Error('Only envelopes in progress can be voided.'), { status: 409 });
  const why = String(reason || '').slice(0, 1000).trim() || 'No reason given';
  db.prepare("UPDATE envelopes SET status = 'voided', voided_reason = ?, updated_at = ? WHERE id = ?").run(why, now(), envId);
  logEvent({ envelopeId: envId, actor: user.name, action: 'Voided envelope', detail: why, ip });
  for (const r of getRecipients(envId).filter((x) => x.role === 'signer' && ['sent', 'viewed', 'signed'].includes(x.status))) {
    await sendMail({ to: r.email, subject: `Voided: ${env.title}`,
      html: layout({ heading: 'This document has been voided', body: `<p>${escapeHtml(user.name)} voided <b>${escapeHtml(env.title)}</b>. No further action is needed.</p><p>Reason: ${escapeHtml(why)}</p>`, footer: ' ' }) });
  }
}

export async function completeEnvelope(envId) {
  const changed = db.prepare("UPDATE envelopes SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = ? AND status = 'sent'").run(now(), now(), envId).changes;
  if (!changed) return;
  logEvent({ envelopeId: envId, actor: 'System', action: 'Envelope completed', detail: 'All signers have signed' });
  try { await finalizeCompleted(envId); }
  catch (e) {
    console.error('[complete]', envId, e);
    logEvent({ envelopeId: envId, actor: 'System', action: 'Building the signed PDF failed; will retry', detail: e.message });
  }
}

// Builds, seals and distributes the completed PDF. Safe to retry.
export async function finalizeCompleted(envId) {
  const env = getEnvelope(envId);
  const recipients = getRecipients(envId);
  const pdf = await renderCompletedPdf({ envelope: env, recipients, fields: getFields(envId), events: getEvents(envId) });
  const sealed = await sealPdf(pdf, { reason: `Completed envelope ${env.id}` });
  const rel = path.join(env.id, 'completed.pdf');
  fs.writeFileSync(path.join(config.filesDir, rel), sealed);
  const hash = sha256(sealed);
  db.prepare('UPDATE envelopes SET completed_file = ?, completed_sha256 = ? WHERE id = ?').run(rel, hash, envId);
  logEvent({ envelopeId: envId, actor: 'System', action: 'Completed PDF sealed', detail: `SHA-256 ${hash}` });
  db.prepare("UPDATE recipients SET status = 'completed' WHERE envelope_id = ? AND role = 'cc'").run(envId);

  const fileName = `${env.title.replace(/[^\w\s.-]/g, '').trim() || 'document'} - signed.pdf`;
  const owner = ownerOf(env);
  const to = new Map();
  to.set(owner.email.toLowerCase(), owner.name);
  for (const r of recipients) to.set(r.email.toLowerCase(), r.name);
  for (const [email, name] of to) {
    await sendMail({
      to: email, subject: `Completed: ${env.title}`,
      html: layout({ heading: 'All parties have signed', body: `<p>Hello ${escapeHtml(name)},</p><p><b>${escapeHtml(env.title)}</b> has been completed by all parties. The signed document with its Certificate of Completion is attached.</p>`, footer: `Keep this copy for your records. Document fingerprint (SHA-256): ${hash}` }),
      attachments: [{ filename: fileName, content: sealed, contentType: 'application/pdf' }],
    });
  }
  logEvent({ envelopeId: envId, actor: 'System', action: 'Completed copies emailed', detail: [...to.keys()].join(', ') });
}

export async function resendToRecipient(envId, recipientId, user, ip) {
  const env = getEnvelope(envId);
  const r = db.prepare('SELECT * FROM recipients WHERE id = ? AND envelope_id = ?').get(recipientId, envId);
  if (!r || env.status !== 'sent' || r.role !== 'signer' || !['sent', 'viewed'].includes(r.status)) throw Object.assign(new Error('This recipient cannot be reminded right now.'), { status: 409 });
  await notifySigner(env, r, { reminder: true });
  db.prepare('UPDATE recipients SET last_reminder_at = ? WHERE id = ?').run(now(), r.id);
  logEvent({ envelopeId: envId, recipientId: r.id, actor: user ? user.name : 'System', action: 'Reminder sent', detail: `${r.name} <${r.email}>`, ip });
}

export async function updateRecipientContact(envId, recipientId, { name, email }, user, ip) {
  const env = getEnvelope(envId);
  const r = db.prepare('SELECT * FROM recipients WHERE id = ? AND envelope_id = ?').get(recipientId, envId);
  if (!r || env.status !== 'sent' || ['signed', 'declined'].includes(r.status)) throw Object.assign(new Error('This recipient can no longer be changed.'), { status: 409 });
  db.prepare('UPDATE recipients SET name = ?, email = ? WHERE id = ?').run(name, email, r.id);
  db.prepare('DELETE FROM recipient_tokens WHERE recipient_id = ?').run(r.id); // old links stop working
  logEvent({ envelopeId: envId, recipientId: r.id, actor: user.name, action: 'Corrected recipient', detail: `${r.name} <${r.email}> -> ${name} <${email}>`, ip });
  if (r.role === 'signer' && ['sent', 'viewed'].includes(r.status)) {
    await notifySigner(env, { ...r, name, email });
    logEvent({ envelopeId: envId, recipientId: r.id, actor: 'System', action: 'Sent to signer', detail: `${name} <${email}>` });
  }
}

// Runs periodically: automatic reminders and expiry.
export async function runScheduledTasks() {
  for (const env of db.prepare("SELECT id FROM envelopes WHERE status = 'completed' AND completed_file IS NULL").all()) {
    try { await finalizeCompleted(env.id); } catch (e) { console.error('[scheduler] finalize', env.id, e.message); }
  }
  const open = db.prepare("SELECT * FROM envelopes WHERE status = 'sent' AND is_template = 0").all();
  for (const env of open) {
    try {
      if (env.expire_days > 0 && Date.now() - Date.parse(env.sent_at) > env.expire_days * 864e5) {
        db.prepare("UPDATE envelopes SET status = 'expired', updated_at = ? WHERE id = ?").run(now(), env.id);
        logEvent({ envelopeId: env.id, actor: 'System', action: 'Envelope expired', detail: `Not completed within ${env.expire_days} days` });
        const owner = ownerOf(env);
        await sendMail({ to: owner.email, subject: `Expired: ${env.title}`, html: layout({ heading: 'Envelope expired', body: `<p><b>${escapeHtml(env.title)}</b> was not completed within ${env.expire_days} days.</p>`, button: 'View envelope', url: `${config.baseUrl}/app/#/envelope/${env.id}`, footer: ' ' }) });
        continue;
      }
      if (env.reminder_days > 0) {
        for (const r of getRecipients(env.id).filter((x) => x.role === 'signer' && ['sent', 'viewed'].includes(x.status))) {
          const last = Date.parse(r.last_reminder_at || r.sent_at);
          if (Date.now() - last > env.reminder_days * 864e5) await resendToRecipient(env.id, r.id, null, null);
        }
      }
    } catch (e) { console.error('[scheduler]', env.id, e.message); }
  }
}
