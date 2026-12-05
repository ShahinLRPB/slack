// Usage: npm run create-admin -- "Full Name" email@example.com 'a-strong-password'
import { db } from '../src/db.js';
import { hashPassword, validatePassword } from '../src/auth.js';

const [name, email, password] = process.argv.slice(2);
if (!name || !email || !password) {
  console.error('Usage: npm run create-admin -- "Full Name" email@example.com \'a-strong-password\'');
  process.exit(1);
}
const err = validatePassword(password);
if (err) { console.error(err); process.exit(1); }
const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
if (existing) {
  db.prepare('UPDATE users SET name = ?, password_hash = ?, is_admin = 1, active = 1 WHERE id = ?').run(name, await hashPassword(password), existing.id);
  console.log(`Updated ${email} (admin, password reset).`);
} else {
  db.prepare('INSERT INTO users (email, name, password_hash, is_admin) VALUES (?,?,?,1)').run(email, name, await hashPassword(password));
  console.log(`Created admin ${email}.`);
}
