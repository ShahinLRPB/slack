import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'esign-sched-'));
process.env.SMTP_HOST = '';
const { db } = await import('../../src/db.js');
const wf = await import('../../src/workflow.js');
const outbox = () => fs.readdirSync(path.join(process.env.DATA_DIR, 'outbox')).map((f) => fs.readFileSync(path.join(process.env.DATA_DIR, 'outbox', f), 'utf8'));

db.prepare("INSERT INTO users (id, email, name, password_hash) VALUES (1, 'owner@example.com', 'Owner', 'x')").run();
function envelope(id, { sentDaysAgo, reminderDays = 2, expireDays = 30 }) {
  const sent = new Date(Date.now() - sentDaysAgo * 864e5).toISOString();
  db.prepare(`INSERT INTO envelopes (id, title, status, owner_id, document_file, reminder_days, expire_days, sent_at) VALUES (?, ?, 'sent', 1, 'x.pdf', ?, ?, ?)`).run(id, `Env ${id}`, reminderDays, expireDays, sent);
  db.prepare(`INSERT INTO recipients (id, envelope_id, role, name, email, routing_order, status, sent_at) VALUES (?, ?, 'signer', 'Sam', ?, 1, 'sent', ?)`).run(`r-${id}`, id, `${id}@example.com`, sent);
}

test('sends a reminder when due, and not again right after', async () => {
  envelope('due', { sentDaysAgo: 3 });
  envelope('fresh', { sentDaysAgo: 1 });
  await wf.runScheduledTasks();
  assert.equal(outbox().filter((m) => m.includes('Reminder:') && m.includes('due@example.com')).length, 1);
  assert.equal(outbox().filter((m) => m.includes('fresh@example.com')).length, 0);
  await wf.runScheduledTasks();
  assert.equal(outbox().filter((m) => m.includes('Reminder:') && m.includes('due@example.com')).length, 1, 'no duplicate reminder');
  assert.ok(wf.findRecipientByToken('not-a-real-token-but-long-enough') === null);
});

test('expires envelopes past their expiry and notifies the sender', async () => {
  envelope('old', { sentDaysAgo: 31 });
  await wf.runScheduledTasks();
  assert.equal(wf.getEnvelope('old').status, 'expired');
  assert.ok(outbox().some((m) => m.includes('Expired: Env old')));
});
