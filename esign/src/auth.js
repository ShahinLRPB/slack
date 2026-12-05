import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { db } from './db.js';
import { config } from './config.js';

const COOKIE = 'esign_session';
const SESSION_DAYS = 14;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

export function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export async function hashPassword(pw) { return bcrypt.hash(pw, 12); }

export function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10) return 'Password must be at least 10 characters.';
  return null;
}

export async function login(email, password) {
  const user = db.prepare('SELECT * FROM users WHERE email = ? AND active = 1').get(String(email || '').trim());
  // Compare against a dummy hash when the user is unknown so timing does not reveal valid emails.
  const ok = await bcrypt.compare(String(password || ''), user?.password_hash || DUMMY_HASH);
  if (!user || !ok) return null;
  const id = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  db.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?,?,?)').run(id, user.id, expires);
  return { user, sessionId: id };
}

export function setSessionCookie(res, id) {
  res.setHeader('Set-Cookie', `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${config.production ? '; Secure' : ''}`);
}

export function clearSession(req, res) {
  const id = parseCookies(req)[COOKIE];
  if (id) db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

export function loadUser(req, _res, next) {
  const id = parseCookies(req)[COOKIE];
  if (id) {
    const row = db.prepare(`SELECT u.id, u.email, u.name, u.is_admin FROM sessions s JOIN users u ON u.id = s.user_id
                            WHERE s.id = ? AND s.expires_at > ? AND u.active = 1`).get(id, new Date().toISOString());
    if (row) req.user = row;
  }
  next();
}

export function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please sign in.' });
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.user?.is_admin) return res.status(403).json({ error: 'Admins only.' });
  next();
}

export function pruneSessions() {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date().toISOString());
}
