import Database from 'better-sqlite3';
import { config } from './config.js';

export const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS envelopes (
  id TEXT PRIMARY KEY,
  is_template INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',  -- draft|sent|completed|declined|voided|expired
  owner_id INTEGER NOT NULL REFERENCES users(id),
  document_file TEXT,                    -- original merged PDF (relative to files dir)
  document_name TEXT,
  document_sha256 TEXT,
  page_count INTEGER NOT NULL DEFAULT 0,
  completed_file TEXT,
  completed_sha256 TEXT,
  reminder_days INTEGER NOT NULL DEFAULT 2,
  expire_days INTEGER NOT NULL DEFAULT 30,
  sent_at TEXT, completed_at TEXT, voided_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS recipients (
  id TEXT PRIMARY KEY,
  envelope_id TEXT NOT NULL REFERENCES envelopes(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'signer',   -- signer|cc
  label TEXT NOT NULL DEFAULT '',        -- role label for templates, e.g. "Seller"
  name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  routing_order INTEGER NOT NULL DEFAULT 1,
  access_code_hash TEXT,
  status TEXT NOT NULL DEFAULT 'created', -- created|sent|viewed|signed|declined|completed(cc)
  color TEXT NOT NULL DEFAULT '#f5c400',
  consented_at TEXT, sent_at TEXT, viewed_at TEXT, signed_at TEXT, declined_at TEXT,
  decline_reason TEXT, last_reminder_at TEXT,
  sign_ip TEXT, sign_user_agent TEXT,
  signature_png BLOB, initials_png BLOB,
  sort INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS fields (
  id TEXT PRIMARY KEY,
  envelope_id TEXT NOT NULL REFERENCES envelopes(id) ON DELETE CASCADE,
  recipient_id TEXT NOT NULL REFERENCES recipients(id) ON DELETE CASCADE,
  type TEXT NOT NULL,                    -- signature|initials|date_signed|name|text|checkbox
  page INTEGER NOT NULL,                 -- 0-based
  x REAL NOT NULL, y REAL NOT NULL,      -- PDF points from top-left of page
  width REAL NOT NULL, height REAL NOT NULL,
  required INTEGER NOT NULL DEFAULT 1,
  label TEXT NOT NULL DEFAULT '',
  value TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  envelope_id TEXT NOT NULL REFERENCES envelopes(id) ON DELETE CASCADE,
  recipient_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  ip TEXT, user_agent TEXT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS recipient_tokens (
  token_hash TEXT PRIMARY KEY,
  recipient_id TEXT NOT NULL REFERENCES recipients(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recipients_env ON recipients(envelope_id);
CREATE INDEX IF NOT EXISTS idx_fields_env ON fields(envelope_id);
CREATE INDEX IF NOT EXISTS idx_events_env ON events(envelope_id);
`);

export const now = () => new Date().toISOString();

export function logEvent({ envelopeId, recipientId = null, actor, action, detail = '', ip = null, userAgent = null }) {
  db.prepare(`INSERT INTO events (envelope_id, recipient_id, actor, action, detail, ip, user_agent, at)
              VALUES (?,?,?,?,?,?,?,?)`).run(envelopeId, recipientId, actor, action, detail, ip, userAgent, now());
}
