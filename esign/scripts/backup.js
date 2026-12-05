// Consistent backup of the database, all documents and the sealing certificate into one .tar.gz.
// Usage:  node scripts/backup.js [backup-dir]        (default: DATA_DIR/backups, keeps the last 30)
// Docker: docker compose exec app node scripts/backup.js
// Copy the backup files off the server (e.g. to Google Drive) regularly.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { db } from '../src/db.js';
import { config } from '../src/config.js';

const out = path.resolve(process.argv[2] || path.join(config.dataDir, 'backups'));
fs.mkdirSync(out, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'esign-backup-'));
try {
  await db.backup(path.join(tmp, 'esign.db'));
  fs.cpSync(config.filesDir, path.join(tmp, 'files'), { recursive: true });
  for (const f of ['seal-cert.p12']) if (fs.existsSync(path.join(config.dataDir, f))) fs.copyFileSync(path.join(config.dataDir, f), path.join(tmp, f));
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const file = path.join(out, `esign-backup-${stamp}.tar.gz`);
  execFileSync('tar', ['-czf', file, '-C', tmp, '.']);
  const old = fs.readdirSync(out).filter((f) => f.startsWith('esign-backup-')).sort().reverse().slice(30);
  for (const f of old) fs.rmSync(path.join(out, f));
  console.log(`Backup written to ${file}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
