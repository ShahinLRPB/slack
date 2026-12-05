import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import { config } from './config.js';
import { db, now, logEvent } from './db.js';
import { newId, sha256, isEmail, hashToken, safeEqual, SIGNER_COLORS } from './util.js';
import { loadUser, requireUser, requireAdmin, login, setSessionCookie, clearSession, hashPassword, validatePassword, pruneSessions } from './auth.js';
import { buildDocument, pageSizes, ACCEPTED_EXT } from './pdf.js';
import { ensureSealCertificate } from './seal.js';
import * as wf from './workflow.js';

const app = express();
app.set('trust proxy', process.env.TRUST_PROXY === 'false' ? false : 1);
app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:', 'blob:'], fontSrc: ["'self'", 'data:'], workerSrc: ["'self'", 'blob:'],
      connectSrc: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"], formAction: ["'self'"],
      upgradeInsecureRequests: config.production ? [] : null,
    },
  },
  crossOriginEmbedderPolicy: false,
  hsts: config.production,
}));
app.use(express.json({ limit: '3mb' }));
app.use(loadUser);

// CSRF protection: state-changing API calls must come from our own pages.
app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (origin && origin !== config.baseUrl && origin !== `${req.protocol}://${req.get('host')}`) {
    return res.status(403).json({ error: 'Cross-site request blocked.' });
  }
  if (!origin && req.get('sec-fetch-site') === 'cross-site') return res.status(403).json({ error: 'Cross-site request blocked.' });
  next();
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 20 } });
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many attempts. Try again in 15 minutes.' } });
const signLimiter = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false });
const codeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many access code attempts. Try again in 15 minutes.' } });
const ua = (req) => req.get('user-agent') || '';

// ---------- Auth ----------
app.post('/api/login', loginLimiter, ah(async (req, res) => {
  const result = await login(req.body.email, req.body.password);
  if (!result) return res.status(401).json({ error: 'Incorrect email or password.' });
  setSessionCookie(res, result.sessionId);
  res.json({ user: { id: result.user.id, name: result.user.name, email: result.user.email, is_admin: !!result.user.is_admin } });
}));
app.post('/api/logout', (req, res) => { clearSession(req, res); res.json({ ok: true }); });
app.get('/api/me', (req, res) => res.json({ user: req.user ? { ...req.user, is_admin: !!req.user.is_admin } : null, appName: config.appName, companyName: config.companyName }));
app.post('/api/me/password', requireUser, ah(async (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  const { compare } = await import('bcryptjs');
  if (!(await compare(String(req.body.current || ''), u.password_hash))) return res.status(400).json({ error: 'Current password is incorrect.' });
  const err = validatePassword(req.body.password);
  if (err) return res.status(400).json({ error: err });
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(req.body.password), u.id);
  res.json({ ok: true });
}));

// ---------- Users (admin) ----------
app.get('/api/users', requireUser, (req, res) => {
  res.json({ users: db.prepare('SELECT id, email, name, is_admin, active, created_at FROM users ORDER BY name').all() });
});
app.post('/api/users', requireAdmin, ah(async (req, res) => {
  const { name, email, password, is_admin } = req.body;
  if (!String(name || '').trim() || !isEmail(email)) return res.status(400).json({ error: 'Name and a valid email are required.' });
  const err = validatePassword(password);
  if (err) return res.status(400).json({ error: err });
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email.trim())) return res.status(400).json({ error: 'A user with this email already exists.' });
  const info = db.prepare('INSERT INTO users (email, name, password_hash, is_admin) VALUES (?,?,?,?)').run(email.trim(), name.trim(), await hashPassword(password), is_admin ? 1 : 0);
  res.json({ id: info.lastInsertRowid });
}));
app.patch('/api/users/:id', requireAdmin, ah(async (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'User not found.' });
  if (u.id === req.user.id && (req.body.active === false || req.body.is_admin === false)) return res.status(400).json({ error: 'You cannot deactivate or demote yourself.' });
  if (req.body.password !== undefined) {
    const err = validatePassword(req.body.password);
    if (err) return res.status(400).json({ error: err });
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(req.body.password), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  }
  if (req.body.active !== undefined) {
    db.prepare('UPDATE users SET active = ? WHERE id = ?').run(req.body.active ? 1 : 0, u.id);
    if (!req.body.active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
  }
  if (req.body.is_admin !== undefined) db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(req.body.is_admin ? 1 : 0, u.id);
  res.json({ ok: true });
}));

// ---------- Envelopes & templates (staff) ----------
const publicRecipient = (r) => ({
  id: r.id, role: r.role, label: r.label, name: r.name, email: r.email, routing_order: r.routing_order, color: r.color,
  status: r.status, has_access_code: !!r.access_code_hash, sent_at: r.sent_at, viewed_at: r.viewed_at, signed_at: r.signed_at,
  declined_at: r.declined_at, decline_reason: r.decline_reason, consented_at: r.consented_at, sign_ip: r.sign_ip, last_reminder_at: r.last_reminder_at,
});

function loadEnvelope(req, res, next) {
  const env = wf.getEnvelope(req.params.id);
  if (!env) return res.status(404).json({ error: 'Envelope not found.' });
  req.envelope = env;
  next();
}

app.get('/api/envelopes', requireUser, (req, res) => {
  const tpl = req.query.templates === '1' ? 1 : 0;
  const where = ['e.is_template = ?']; const args = [tpl];
  if (req.query.status && req.query.status !== 'all') {
    if (req.query.status === 'action') { where.push("e.status = 'sent'"); }
    else { where.push('e.status = ?'); args.push(req.query.status); }
  }
  if (req.query.q) {
    where.push('(e.title LIKE ? OR EXISTS (SELECT 1 FROM recipients r WHERE r.envelope_id = e.id AND (r.name LIKE ? OR r.email LIKE ?)))');
    const q = `%${String(req.query.q).slice(0, 100)}%`; args.push(q, q, q);
  }
  const rows = db.prepare(`SELECT e.id, e.title, e.status, e.created_at, e.updated_at, e.sent_at, e.completed_at, e.page_count, e.document_name, u.name AS owner_name
                           FROM envelopes e JOIN users u ON u.id = e.owner_id WHERE ${where.join(' AND ')} ORDER BY e.updated_at DESC LIMIT 500`).all(...args);
  const rs = db.prepare('SELECT name, email, role, status, routing_order, label FROM recipients WHERE envelope_id = ? ORDER BY routing_order, sort');
  const counts = db.prepare('SELECT status, COUNT(*) AS n FROM envelopes WHERE is_template = 0 GROUP BY status').all();
  res.json({ envelopes: rows.map((e) => ({ ...e, recipients: rs.all(e.id) })), counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) });
});

app.post('/api/envelopes', requireUser, (req, res) => {
  const id = newId();
  const isTpl = req.body.is_template ? 1 : 0;
  db.prepare('INSERT INTO envelopes (id, is_template, title, owner_id, reminder_days, expire_days) VALUES (?,?,?,?,?,?)')
    .run(id, isTpl, String(req.body.title || (isTpl ? 'Untitled template' : 'Untitled envelope')).slice(0, 200), req.user.id, config.defaultReminderDays, config.defaultExpireDays);
  if (!isTpl) logEvent({ envelopeId: id, actor: req.user.name, action: 'Envelope created', ip: req.ip });
  res.json({ id });
});

app.get('/api/envelopes/:id', requireUser, loadEnvelope, ah(async (req, res) => {
  const env = req.envelope;
  const sizes = env.document_file ? await pageSizes(fs.readFileSync(path.join(config.filesDir, env.document_file))) : [];
  res.json({
    envelope: { ...env, owner_name: db.prepare('SELECT name FROM users WHERE id = ?').get(env.owner_id)?.name },
    recipients: wf.getRecipients(env.id).map(publicRecipient),
    fields: wf.getFields(env.id),
    events: env.is_template ? [] : wf.getEvents(env.id),
    pages: sizes,
  });
}));

const requireDraft = (req, res, next) => (req.envelope.status === 'draft' ? next() : res.status(409).json({ error: 'Only drafts and templates can be edited.' }));

app.post('/api/envelopes/:id/document', requireUser, loadEnvelope, requireDraft, upload.array('files', 20), ah(async (req, res) => {
  if (!req.files?.length) return res.status(400).json({ error: 'Choose at least one file.' });
  let built;
  try { built = await buildDocument(req.files); }
  catch (e) { return res.status(400).json({ error: e.message }); }
  const env = req.envelope;
  fs.mkdirSync(path.join(config.filesDir, env.id), { recursive: true });
  const rel = path.join(env.id, 'original.pdf');
  fs.writeFileSync(path.join(config.filesDir, rel), built.bytes);
  const name = req.files.map((f) => f.originalname).join(', ').slice(0, 300);
  db.prepare('DELETE FROM fields WHERE envelope_id = ?').run(env.id);
  const title = env.title.startsWith('Untitled') ? `Please sign: ${req.files[0].originalname.replace(/\.[^.]+$/, '')}`.slice(0, 200) : env.title;
  db.prepare('UPDATE envelopes SET document_file = ?, document_name = ?, document_sha256 = ?, page_count = ?, title = ?, updated_at = ? WHERE id = ?')
    .run(rel, name, sha256(built.bytes), built.pageCount, title, now(), env.id);
  if (!env.is_template) logEvent({ envelopeId: env.id, actor: req.user.name, action: 'Document uploaded', detail: `${name} (${built.pageCount} pages)`, ip: req.ip });
  res.json({ ok: true, page_count: built.pageCount });
}));

const FIELD_TYPES = new Set(['signature', 'initials', 'date_signed', 'name', 'text', 'checkbox']);

app.put('/api/envelopes/:id', requireUser, loadEnvelope, requireDraft, ah(async (req, res) => {
  const env = req.envelope;
  const b = req.body || {};
  const recips = Array.isArray(b.recipients) ? b.recipients.slice(0, 30) : [];
  const fields = Array.isArray(b.fields) ? b.fields.slice(0, 1000) : [];
  const existing = Object.fromEntries(wf.getRecipients(env.id).map((r) => [r.id, r]));
  const sizes = env.document_file ? await pageSizes(fs.readFileSync(path.join(config.filesDir, env.document_file))) : [];
  const accessHash = async (code) => (await import('./auth.js')).hashPassword(code);

  const prepared = [];
  for (const [i, r] of recips.entries()) {
    const role = r.role === 'cc' ? 'cc' : 'signer';
    const email = String(r.email || '').trim().slice(0, 200);
    if (email && !isEmail(email)) return res.status(400).json({ error: `"${email}" is not a valid email address.` });
    let codeHash = existing[r.id]?.access_code_hash || null;
    if (r.access_code === '' || role === 'cc') codeHash = null;
    else if (typeof r.access_code === 'string' && r.access_code.trim()) codeHash = await accessHash(r.access_code.trim());
    prepared.push({
      id: existing[r.id] ? r.id : newId(), key: r.key ?? r.id, role, label: String(r.label || '').slice(0, 60),
      name: String(r.name || '').trim().slice(0, 120), email, routing_order: Math.max(1, Math.min(30, Number(r.routing_order) || 1)),
      codeHash, color: SIGNER_COLORS[i % SIGNER_COLORS.length], sort: i,
    });
  }
  const keyToId = Object.fromEntries(prepared.map((p) => [p.key, p.id]));
  const tx = db.transaction(() => {
    db.prepare('UPDATE envelopes SET title = ?, message = ?, reminder_days = ?, expire_days = ?, updated_at = ? WHERE id = ?').run(
      String(b.title ?? env.title).slice(0, 200) || 'Untitled', String(b.message ?? env.message).slice(0, 5000),
      Math.max(0, Math.min(30, Number(b.reminder_days ?? env.reminder_days) || 0)), Math.max(0, Math.min(365, Number(b.expire_days ?? env.expire_days) || 0)), now(), env.id);
    db.prepare('DELETE FROM fields WHERE envelope_id = ?').run(env.id);
    db.prepare(`DELETE FROM recipients WHERE envelope_id = ? AND id NOT IN (${prepared.map(() => '?').join(',') || "''"})`).run(env.id, ...prepared.map((p) => p.id));
    const up = db.prepare(`INSERT INTO recipients (id, envelope_id, role, label, name, email, routing_order, access_code_hash, color, sort) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET role=excluded.role, label=excluded.label, name=excluded.name, email=excluded.email, routing_order=excluded.routing_order,
      access_code_hash=excluded.access_code_hash, color=excluded.color, sort=excluded.sort`);
    for (const p of prepared) up.run(p.id, env.id, p.role, p.label, p.name, p.email, p.routing_order, p.codeHash, p.color, p.sort);
    const ins = db.prepare('INSERT INTO fields (id, envelope_id, recipient_id, type, page, x, y, width, height, required, label) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    for (const f of fields) {
      const rid = keyToId[f.recipient_key ?? f.recipient_id];
      const rec = prepared.find((p) => p.id === rid);
      const pg = sizes[Number(f.page)];
      if (!rec || rec.role !== 'signer' || !FIELD_TYPES.has(f.type) || !pg) continue;
      const w = Math.max(8, Math.min(pg.width, Number(f.width) || 0)), h = Math.max(8, Math.min(pg.height, Number(f.height) || 0));
      const x = Math.max(0, Math.min(pg.width - w, Number(f.x) || 0)), y = Math.max(0, Math.min(pg.height - h, Number(f.y) || 0));
      ins.run(newId(), env.id, rid, f.type, Number(f.page), x, y, w, h, f.required === false ? 0 : 1, String(f.label || '').slice(0, 80));
    }
  });
  tx();
  res.json({ ok: true, ids: keyToId, access: Object.fromEntries(prepared.map((p) => [p.id, !!p.codeHash])) });
}));

app.post('/api/envelopes/:id/send', requireUser, loadEnvelope, requireDraft, ah(async (req, res) => {
  if (req.envelope.is_template) return res.status(400).json({ error: 'Templates cannot be sent. Use the template to create an envelope.' });
  await wf.sendEnvelope(req.envelope.id, req.user, req.ip);
  res.json({ ok: true });
}));
app.get('/api/envelopes/:id/validate', requireUser, loadEnvelope, (req, res) => res.json({ errors: wf.validateForSend(req.envelope.id) }));

app.post('/api/envelopes/:id/void', requireUser, loadEnvelope, ah(async (req, res) => {
  await wf.voidEnvelope(req.envelope.id, req.user, req.body.reason, req.ip);
  res.json({ ok: true });
}));
app.post('/api/envelopes/:id/recipients/:rid/remind', requireUser, loadEnvelope, ah(async (req, res) => {
  await wf.resendToRecipient(req.envelope.id, req.params.rid, req.user, req.ip);
  res.json({ ok: true });
}));
app.patch('/api/envelopes/:id/recipients/:rid', requireUser, loadEnvelope, ah(async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 120); const email = String(req.body.email || '').trim();
  if (!name || !isEmail(email)) return res.status(400).json({ error: 'Name and a valid email are required.' });
  await wf.updateRecipientContact(req.envelope.id, req.params.rid, { name, email }, req.user, req.ip);
  res.json({ ok: true });
}));

// Copies an envelope or template into a new draft (use a template, save as template, or resend a copy).
app.post('/api/envelopes/:id/copy', requireUser, loadEnvelope, (req, res) => {
  const src = req.envelope;
  const asTpl = req.body.as_template ? 1 : 0;
  const id = newId();
  const tx = db.transaction(() => {
    db.prepare(`INSERT INTO envelopes (id, is_template, title, message, owner_id, document_name, document_sha256, page_count, reminder_days, expire_days)
                VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, asTpl, String(req.body.title || src.title).slice(0, 200), src.message, req.user.id, src.document_name, src.document_sha256, src.page_count, src.reminder_days, src.expire_days);
    if (src.document_file) {
      fs.mkdirSync(path.join(config.filesDir, id), { recursive: true });
      const rel = path.join(id, 'original.pdf');
      fs.copyFileSync(path.join(config.filesDir, src.document_file), path.join(config.filesDir, rel));
      db.prepare('UPDATE envelopes SET document_file = ? WHERE id = ?').run(rel, id);
    }
    const map = {};
    for (const r of wf.getRecipients(src.id)) {
      map[r.id] = newId();
      // Templates keep role labels and default people (e.g. Cody as buyer); blanks are filled in per deal.
      db.prepare('INSERT INTO recipients (id, envelope_id, role, label, name, email, routing_order, access_code_hash, color, sort) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(map[r.id], id, r.role, r.label, r.name, r.email, r.routing_order, asTpl ? null : r.access_code_hash, r.color, r.sort);
    }
    for (const f of wf.getFields(src.id)) {
      db.prepare('INSERT INTO fields (id, envelope_id, recipient_id, type, page, x, y, width, height, required, label) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(newId(), id, map[f.recipient_id], f.type, f.page, f.x, f.y, f.width, f.height, f.required, f.label);
    }
  });
  tx();
  if (!asTpl) logEvent({ envelopeId: id, actor: req.user.name, action: src.is_template ? 'Envelope created from template' : 'Envelope created as a copy', detail: src.title, ip: req.ip });
  res.json({ id });
});

app.delete('/api/envelopes/:id', requireUser, loadEnvelope, (req, res) => {
  const env = req.envelope;
  const deletable = env.is_template || env.status === 'draft' || (req.user.is_admin && ['voided', 'declined', 'expired'].includes(env.status));
  if (!deletable) return res.status(409).json({ error: 'Sent and completed envelopes are kept as records. Void it instead, or ask an admin.' });
  db.prepare('DELETE FROM envelopes WHERE id = ?').run(env.id);
  fs.rmSync(path.join(config.filesDir, env.id), { recursive: true, force: true });
  res.json({ ok: true });
});

function sendPdf(res, rel, filename, inline) {
  const file = path.join(config.filesDir, rel);
  if (!rel || !fs.existsSync(file)) return res.status(404).json({ error: 'File not available.' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${filename.replace(/[^\w\s.-]/g, '').trim() || 'document'}.pdf"`);
  fs.createReadStream(file).pipe(res);
}
app.get('/api/envelopes/:id/original.pdf', requireUser, loadEnvelope, (req, res) => sendPdf(res, req.envelope.document_file, req.envelope.title, req.query.download !== '1'));
app.get('/api/envelopes/:id/completed.pdf', requireUser, loadEnvelope, (req, res) => sendPdf(res, req.envelope.completed_file, `${req.envelope.title} - signed`, req.query.download !== '1'));

// ---------- Signing (recipients, token-based) ----------
async function loadSigner(req, res, next) {
  const r = wf.findRecipientByToken(req.params.token);
  if (!r) return res.status(404).json({ error: 'This signing link is invalid or has been replaced by a newer one.' });
  req.recipient = r;
  req.envelope = wf.getEnvelope(r.envelope_id);
  next();
}
async function requireCode(req, res, next) {
  const r = req.recipient;
  if (!r.access_code_hash) return next();
  const code = String(req.get('x-access-code') || '').trim();
  const { compare } = await import('bcryptjs');
  if (code && (await compare(code, r.access_code_hash))) return next();
  if (code) logEvent({ envelopeId: r.envelope_id, recipientId: r.id, actor: r.name, action: 'Incorrect access code entered', ip: req.ip, userAgent: ua(req) });
  return res.status(403).json({ error: code ? 'Incorrect access code.' : 'Access code required.', needs_code: true });
}

app.use('/api/sign/:token', signLimiter);
app.get('/api/sign/:token', loadSigner, ah(requireCode), ah(async (req, res) => {
  const r = req.recipient, env = req.envelope;
  const owner = db.prepare('SELECT name, email FROM users WHERE id = ?').get(env.owner_id);
  const canSign = env.status === 'sent' && ['sent', 'viewed'].includes(r.status);
  if (canSign) wf.markViewed(r, req.ip, ua(req));
  const recips = wf.getRecipients(env.id);
  const byId = Object.fromEntries(recips.map((x) => [x.id, x]));
  const fields = wf.getFields(env.id).map((f) => {
    const owner = byId[f.recipient_id];
    const mine = f.recipient_id === r.id;
    const doneOther = !mine && owner.status === 'signed';
    if (!mine && !doneOther) return null;
    const out = { id: f.id, type: f.type, page: f.page, x: f.x, y: f.y, width: f.width, height: f.height, required: !!f.required, label: f.label, mine, signer_name: owner.name };
    if (doneOther) {
      out.value = f.type === 'name' ? owner.name : f.type === 'date_signed' ? owner.signed_at : f.value;
      if (f.type === 'signature' && owner.signature_png) out.image = 'data:image/png;base64,' + owner.signature_png.toString('base64');
      if (f.type === 'initials' && owner.initials_png) out.image = 'data:image/png;base64,' + owner.initials_png.toString('base64');
    }
    return out;
  }).filter(Boolean);
  res.json({
    envelope: { title: env.title, message: env.message, status: env.status, completed: env.status === 'completed' && !!env.completed_file, sender: owner, company: config.companyName, app: config.appName },
    recipient: { name: r.name, email: r.email, status: r.status, consented: !!r.consented_at, role: r.role },
    can_sign: canSign,
    pages: ['sent', 'completed'].includes(env.status) ? await pageSizes(fs.readFileSync(path.join(config.filesDir, env.document_file))) : [],
    fields: ['sent', 'completed'].includes(env.status) ? fields : [],
  });
}));
app.get('/api/sign/:token/document.pdf', loadSigner, ah(requireCode), (req, res) => {
  const env = req.envelope;
  if (!['sent', 'completed'].includes(env.status)) return res.status(410).json({ error: 'This document is no longer available.' });
  if (req.query.completed === '1') return sendPdf(res, env.status === 'completed' ? env.completed_file : null, `${env.title} - signed`, req.query.download !== '1');
  sendPdf(res, env.document_file, env.title, true);
});
app.post('/api/sign/:token/verify-code', codeLimiter, loadSigner, ah(requireCode), (req, res) => res.json({ ok: true }));
app.post('/api/sign/:token/consent', loadSigner, ah(requireCode), (req, res) => {
  if (req.envelope.status !== 'sent') return res.status(409).json({ error: 'This envelope is no longer open for signing.' });
  wf.recordConsent(req.recipient, req.ip, ua(req));
  res.json({ ok: true });
});
app.post('/api/sign/:token/submit', loadSigner, ah(requireCode), ah(async (req, res) => {
  await wf.submitSignature(req.recipient, req.body || {}, req.ip, ua(req));
  res.json({ ok: true });
}));
app.post('/api/sign/:token/decline', loadSigner, ah(requireCode), ah(async (req, res) => {
  await wf.declineEnvelope(req.recipient, req.body.reason, req.ip, ua(req));
  res.json({ ok: true });
}));

// ---------- Public verification ----------
app.post('/api/verify', rateLimit({ windowMs: 60 * 1000, limit: 20 }), upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Choose a PDF file.' });
  const hash = sha256(req.file.buffer);
  const env = db.prepare("SELECT * FROM envelopes WHERE completed_sha256 = ? AND status = 'completed'").get(hash);
  if (!env) return res.json({ match: false, sha256: hash });
  const signers = wf.getRecipients(env.id).filter((r) => r.role === 'signer').map((r) => ({ name: r.name, signed_at: r.signed_at }));
  res.json({ match: true, sha256: hash, envelope: { id: env.id, title: env.title, completed_at: env.completed_at, signers } });
});

// ---------- Static pages ----------
const pub = path.join(config.root, 'public');
app.use('/vendor/pdfjs', express.static(path.join(config.root, 'node_modules/pdfjs-dist/build'), { maxAge: '7d' }));
app.use('/vendor/fonts', express.static(path.join(config.root, 'node_modules/@fontsource/dancing-script/files'), { maxAge: '30d' }));
app.use(express.static(pub, { index: false, maxAge: config.production ? '1h' : 0 }));
app.get('/', (req, res) => res.redirect('/app/'));
app.get('/app', (req, res) => (req.originalUrl.startsWith('/app/') ? res.sendFile(path.join(pub, 'app.html')) : res.redirect('/app/')));
app.get('/s/:token', (req, res) => { res.setHeader('Referrer-Policy', 'no-referrer'); res.sendFile(path.join(pub, 'sign.html')); });
app.get('/verify', (req, res) => res.sendFile(path.join(pub, 'verify.html')));
app.get('/healthz', (req, res) => res.json({ ok: true }));

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `Files must be under ${config.maxUploadMb} MB.` : err.message });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong. Please try again.' : err.message });
});

export function start() {
  if (config.production) {
    const problems = [];
    if (!process.env.BASE_URL || !config.baseUrl.startsWith('https://')) problems.push('BASE_URL must be set to the https:// address of this site.');
    if (!process.env.SEAL_CERT_PASSWORD || config.sealPassword.length < 12) problems.push('SEAL_CERT_PASSWORD must be set (12+ characters).');
    if (!config.smtp.host) console.warn('WARNING: SMTP_HOST is not set, so emails are only saved to DATA_DIR/outbox and NOT delivered.');
    if (problems.length) { console.error('Configuration error:\n - ' + problems.join('\n - ')); process.exit(1); }
  }
  ensureSealCertificate();
  const server = app.listen(config.port, () => console.log(`${config.appName} running at ${config.baseUrl} (port ${config.port})`));
  const tick = () => { pruneSessions(); wf.runScheduledTasks().catch((e) => console.error('[scheduler]', e)); };
  setTimeout(tick, 5000);
  setInterval(tick, Number(process.env.SCHEDULER_INTERVAL_MS || 60 * 60 * 1000)).unref();
  if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) console.log('No users yet. Create the first admin with: npm run create-admin');
  return server;
}

export { app, ACCEPTED_EXT };
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) start();
