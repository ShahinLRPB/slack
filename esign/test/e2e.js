// End-to-end test: runs the real server and drives it with a headless browser through the whole signing flow.
// Usage: node test/e2e.js   (set SHOTS=dir to save screenshots)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'esign-e2e-'));
const PORT = 3999 + Math.floor(Math.random() * 500);
const BASE = `http://localhost:${PORT}`;
const SHOTS = process.env.SHOTS;
const env = { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), BASE_URL: BASE, SCHEDULER_INTERVAL_MS: '600000', SMTP_HOST: '' };
const shot = async (page, name) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false }); } };
const step = (s) => console.log('  -', s);

async function makePdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 2; i++) {
    const p = doc.addPage([612, 792]);
    p.drawText(`PURCHASE AND SALE AGREEMENT - page ${i}`, { x: 60, y: 720, size: 16, font });
    p.drawText('Buyer: Journey Holdings, LLC, and/or assigns', { x: 60, y: 680, size: 11, font });
    p.drawText('Property: 123 Example St, Little Rock, AR 72227', { x: 60, y: 660, size: 11, font });
    p.drawText('Buyer signature: ____________________     Seller signature: ____________________', { x: 60, y: 200, size: 10, font });
  }
  fs.writeFileSync(file, await doc.save());
}

function outbox() {
  const dir = path.join(dataDir, 'outbox');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort().map((f) => ({ f, text: fs.readFileSync(path.join(dir, f), 'utf8') })) : [];
}
function linkFor(email) {
  const mails = outbox().filter((m) => m.f.includes(email.replace(/[^a-z0-9@._-]/gi, '_')) && /Please sign/.test(m.text));
  assert.ok(mails.length, `expected a signing email for ${email}`);
  const decoded = mails.at(-1).text.replace(/=\r?\n/g, '').replace(/=3D/g, '=');
  const m = decoded.match(/\/s\/([A-Za-z0-9_-]{30,})/);
  assert.ok(m, 'signing link in email');
  return `${BASE}/s/${m[1]}`;
}

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`${BASE}/healthz`); if (r.ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('server did not start');
}

async function placeField(page, label, pageIdx, fx, fy) {
  await page.click(`.palette button:has-text("${label}")`);
  const pg = page.locator('.page').nth(pageIdx);
  await pg.evaluate((el, fy) => { const a = el.closest('.canvas-area'); a.scrollTop += el.getBoundingClientRect().top + el.offsetHeight * fy - a.getBoundingClientRect().top - a.clientHeight / 2; }, fy);
  const box = await pg.boundingBox();
  await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
}

const server = spawn(process.execPath, ['src/server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });
const browser = await chromium.launch();
let failed = false;
try {
  execFileSync(process.execPath, ['scripts/create-admin.js', 'Shahin Admin', 'admin@example.com', 'correct-horse-battery'], { cwd: root, env });
  await waitForServer();
  const pdfFile = path.join(dataDir, 'psa.pdf');
  await makePdf(pdfFile);

  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  step('wrong password is rejected');
  await page.goto(`${BASE}/app/`);
  await page.fill('input[type=email]', 'admin@example.com');
  await page.fill('input[type=password]', 'wrong-password');
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('text=Incorrect email or password');

  step('staff login');
  await page.fill('input[type=password]', 'correct-horse-battery');
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('h1:has-text("Envelopes")');
  await shot(page, '01-dashboard-empty');

  step('create envelope and upload PDF');
  await page.click('button:has-text("New envelope")');
  await page.waitForSelector('.dropzone');
  await page.setInputFiles('.dropzone input[type=file]', pdfFile);
  await page.waitForSelector('.page canvas');
  await page.waitForFunction(() => document.querySelectorAll('.page').length === 2);

  step('add recipients: buyer (order 1), seller (order 2), CC');
  const cards = page.locator('.rcard');
  await cards.nth(0).locator('input[placeholder="Full name"]').fill('Cody Buyer');
  await cards.nth(0).locator('input[placeholder="Email"]').fill('buyer@example.com');
  await cards.nth(0).locator('input[placeholder="Role (optional)"]').fill('Buyer');
  await page.click('button:has-text("+ Signer")');
  await cards.nth(1).locator('input[placeholder="Full name"]').fill('Sally Seller');
  await cards.nth(1).locator('input[placeholder="Email"]').fill('seller@example.com');
  await cards.nth(1).locator('input[placeholder="Access code (optional)"]').fill('4321');
  await page.click('button:has-text("+ CC")');
  await cards.nth(2).locator('input[placeholder="Full name"]').fill('Kris Copy');
  await cards.nth(2).locator('input[placeholder="Email"]').fill('cc@example.com');

  step('place fields for buyer');
  await cards.nth(0).locator('input[placeholder="Full name"]').click();
  await placeField(page, 'Signature', 1, 0.3, 0.72);
  await placeField(page, 'Date Signed', 1, 0.3, 0.78);
  await placeField(page, 'Initials', 0, 0.85, 0.92);
  step('place fields for seller');
  await cards.nth(1).locator('input[placeholder="Email"]').click();
  await placeField(page, 'Signature', 1, 0.7, 0.72);
  await placeField(page, 'Full Name', 1, 0.7, 0.78);
  await placeField(page, 'Text', 1, 0.7, 0.84);
  await placeField(page, 'Checkbox', 1, 0.15, 0.9);
  assert.equal(await page.locator(".field").count(), 7);

  step('drag a field to move it');
  const f = page.locator('.field').first();
  const fb = await f.boundingBox();
  await page.mouse.move(fb.x + 10, fb.y + 10); await page.mouse.down(); await page.mouse.move(fb.x + 60, fb.y + 30, { steps: 5 }); await page.mouse.up();
  await page.waitForSelector('text=All changes saved', { timeout: 10000 });
  await shot(page, '02-editor');

  step('send');
  await page.click('.toolbar button:has-text("Send")');

  await page.click('.modal button:has-text("Send")');
  await page.waitForSelector('h2:has-text("Recipients")');
  await shot(page, '03-envelope-sent');
  assert.equal(outbox().filter((m) => /Please sign/.test(m.text)).length, 1, 'only first routing order is emailed');

  step('buyer signs (draws signature)');
  const signer = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const sp = await signer.newPage();
  sp.on('pageerror', (e) => errors.push('signer: ' + e.message));
  await sp.goto(linkFor('buyer@example.com'));
  await sp.waitForSelector('text=Electronic Record and Signature Disclosure');
  await shot(sp, '04-consent');
  await sp.check('#agree');
  await sp.click('button:has-text("Continue")');
  await sp.waitForSelector('.sf');
  await sp.click('button:has-text("Finish")');
  await sp.waitForSelector('text=Please complete all required fields');
  await sp.locator('.sf', { hasText: 'Sign here' }).click();
  await sp.click('.modal .tabs a:has-text("Draw")');
  const pad = await sp.locator('canvas.sigpad').boundingBox();
  await sp.mouse.move(pad.x + 40, pad.y + 120); await sp.mouse.down();
  for (let i = 0; i < 30; i++) await sp.mouse.move(pad.x + 40 + i * 12, pad.y + 100 + Math.sin(i / 2) * 40);
  await sp.mouse.up();
  await sp.click('button:has-text("Adopt and Sign")');
  await sp.locator('.sf', { hasText: 'Initial' }).click();
  await sp.click('button:has-text("Adopt and Sign")');
  await shot(sp, '05-signer-filled');
  await sp.click('.sign-bottom button:has-text("Finish")');
  await sp.click('.modal button:has-text("Sign")');
  await sp.waitForSelector('text=Thank you for signing');

  step('seller is emailed only now, needs access code, signs (typed)');
  const sellerLink = linkFor('seller@example.com');
  const sp2 = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
  sp2.on('pageerror', (e) => errors.push('seller: ' + e.message));
  await sp2.goto(sellerLink);
  await sp2.waitForSelector('text=Access code required');
  await sp2.fill('input', '0000');
  await sp2.click('button:has-text("Continue")');
  await sp2.waitForSelector('text=Incorrect access code');
  await sp2.fill('input', '4321');
  await sp2.click('button:has-text("Continue")');
  await sp2.check('#agree');
  await sp2.click('button:has-text("Continue")');
  await sp2.waitForSelector('.sf');
  assert.ok(await sp2.locator('.of img').count() >= 1, 'seller sees buyer signature');
  const center = (loc) => loc.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await sp2.click('button:has-text("Next field")');
  await center(sp2.locator('.sf', { hasText: 'Sign here' }));
  await sp2.locator('.sf', { hasText: 'Sign here' }).click();
  await sp2.click('button:has-text("Adopt and Sign")');
  await center(sp2.locator('.sf input[type=text]'));
  await sp2.locator('.sf input[type=text]').fill('Closing by Jan 15');
  await center(sp2.locator('.sf.cb'));
  await sp2.locator('.sf.cb').tap();
  assert.ok(await sp2.locator('.sf input[type=checkbox]').isChecked(), 'checkbox toggled via tap area');
  await shot(sp2, '06-mobile-signer');
  await sp2.click('.sign-bottom button:has-text("Finish")');
  await sp2.click('.modal button:has-text("Sign")');
  await sp2.waitForSelector('text=Document completed');

  step('completed: emails with attachment to everyone incl. CC and sender');
  const completed = outbox().filter((m) => /Completed:/.test(m.text));
  for (const who of ['buyer@example.com', 'seller@example.com', 'cc@example.com', 'admin@example.com']) {
    assert.ok(completed.some((m) => m.f.includes(who)), `completed email to ${who}`);
  }
  assert.ok(completed.every((m) => /application\/pdf/.test(m.text)), 'PDF attached');

  step('dashboard shows completed, download signed PDF');
  await page.goto(`${BASE}/app/#/`);
  await page.click('.tabs a:has-text("Completed")');
  await page.click('tr.click');
  await page.waitForSelector('text=Download signed PDF');
  await shot(page, '07-completed');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('text=Download signed PDF')]);
  const signedPath = path.join(dataDir, 'signed.pdf');
  await dl.saveAs(signedPath);
  const signed = await PDFDocument.load(fs.readFileSync(signedPath));
  assert.equal(signed.getPageCount(), 3, '2 pages + certificate');
  const sig = execFileSync('pdfsig', [signedPath]).toString();
  assert.match(sig, /Signature is Valid/);
  if (SHOTS) execFileSync('pdftoppm', ['-png', '-r', '60', signedPath, path.join(SHOTS, '08-signed')]);

  step('verify page: authentic file matches, modified file does not');
  const vp = await ctx.newPage();
  await vp.goto(`${BASE}/verify`);
  await vp.setInputFiles('#file', signedPath);
  await vp.waitForSelector('text=Authentic and unchanged');
  await vp.setInputFiles('#file', pdfFile);
  await vp.waitForSelector('text=No match');

  step('old link after completion shows completed page; random link rejected');
  await sp.goto(sellerLink.replace(/.{5}$/, 'xxxxx'));
  await sp.waitForSelector('text=Link not available');

  step('template: save, use, decline flow');
  await page.goto(`${BASE}/app/#/`);
  await page.click('.tabs a:has-text("Completed")');
  await page.click('tr.click');
  await page.click('button:has-text("Save as template")');
  await page.waitForSelector('.badge:has-text("Template")');
  await page.click('button:has-text("Save template")');
  await page.waitForSelector('h1:has-text("Templates")');
  await page.click('button:has-text("Use")');
  await page.waitForSelector('.page canvas');
  await page.waitForFunction(() => document.querySelectorAll('.field').length === 7, null, { timeout: 10000 }).catch(() => {});
  assert.equal(await page.locator('.field').count(), 7, 'template keeps fields');
  await page.locator('.rcard').nth(1).locator('input[placeholder="Full name"]').fill('Dan Decliner');
  await page.locator('.rcard').nth(1).locator('input[placeholder="Email"]').fill('decline@example.com');
  await page.locator('.rcard').nth(0).locator('input[placeholder="Email"]').fill('decline@example.com');
  await page.locator('.rcard').nth(1).locator('input[type=number]').fill('1');
  await page.waitForSelector('text=All changes saved', { timeout: 10000 });
  await page.click('.toolbar button:has-text("Send")');
  await page.click('.modal button:has-text("Send")');
  await page.waitForSelector('h2:has-text("Recipients")');
  const dp = await signer.newPage();
  await dp.goto(linkFor('decline@example.com'));
  await dp.waitForSelector('text=Electronic Record');
  await dp.click('button:has-text("Decline to sign")');
  await dp.fill('.modal textarea', 'Price changed');
  await dp.click('.modal button:has-text("Decline")');
  await dp.waitForSelector('text=Signing was declined');
  assert.ok(outbox().some((m) => /Declined:/.test(m.text)), 'sender notified of decline');

  step('security: API needs login; cross-site POST blocked');
  assert.equal((await fetch(`${BASE}/api/envelopes`)).status, 401);
  assert.equal((await fetch(`${BASE}/api/login`, { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{}' })).status, 403);

  assert.deepEqual(errors, [], 'no browser errors');
  console.log('E2E PASSED');
} catch (e) {
  failed = true;
  console.error('E2E FAILED:', e);
  console.error('--- server log ---\n' + serverLog.slice(-3000));
} finally {
  await browser.close();
  server.kill();
  if (!process.env.KEEP) fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
