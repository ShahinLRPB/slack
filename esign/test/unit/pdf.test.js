import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'esign-unit-'));
const { PDFDocument, degrees } = await import('pdf-lib');
const { buildDocument, winAnsi, pageSizes } = await import('../../src/pdf.js');
const { sealPdf } = await import('../../src/seal.js');

async function pdf(pages, rotate = 0) {
  const d = await PDFDocument.create();
  for (let i = 0; i < pages; i++) { const p = d.addPage([612, 792]); p.drawText(`page ${i + 1}`, { x: 50, y: 700 }); if (rotate) p.setRotation(degrees(rotate)); }
  return Buffer.from(await d.save());
}

test('merges several files into one document', async () => {
  const r = await buildDocument([{ originalname: 'a.pdf', buffer: await pdf(2) }, { originalname: 'b.pdf', buffer: await pdf(3) }]);
  assert.equal(r.pageCount, 5);
});

test('rejects unsupported and invalid files', async () => {
  await assert.rejects(buildDocument([{ originalname: 'x.exe', buffer: Buffer.from('MZ') }]), /Unsupported/);
  await assert.rejects(buildDocument([{ originalname: 'x.pdf', buffer: Buffer.from('not a pdf') }]), /not a valid PDF/);
});

test('rotated pages are made upright with swapped dimensions', async () => {
  const r = await buildDocument([{ originalname: 'r.pdf', buffer: await pdf(1, 90) }]);
  const doc = await PDFDocument.load(r.bytes);
  assert.equal(doc.getPage(0).getRotation().angle, 0);
  assert.deepEqual(await pageSizes(r.bytes), [{ width: 792, height: 612 }]);
});

test('converts Word documents with LibreOffice', { skip: !fs.existsSync('/usr/bin/soffice') && 'soffice not installed', timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esign-docx-'));
  fs.writeFileSync(path.join(dir, 'c.txt'), 'Purchase and Sale Agreement\nSeller: ____');
  execFileSync('soffice', ['--headless', `-env:UserInstallation=file://${dir}/p`, '--convert-to', 'docx', '--outdir', dir, path.join(dir, 'c.txt')], { timeout: 120000 });
  const r = await buildDocument([{ originalname: 'c.docx', buffer: fs.readFileSync(path.join(dir, 'c.docx')) }]);
  assert.ok(r.pageCount >= 1);
});

test('winAnsi replaces characters standard PDF fonts cannot draw', () => {
  assert.equal(winAnsi('José “quoted” — ok 😀'), 'José "quoted" - ok ??');
});

test('sealed PDF is valid and tampering is detected', { skip: !fs.existsSync('/usr/bin/pdfsig') && 'pdfsig not installed' }, async () => {
  const sealed = await sealPdf(await pdf(1));
  const f = path.join(process.env.DATA_DIR, 's.pdf');
  fs.writeFileSync(f, sealed);
  assert.match(execFileSync('pdfsig', [f]).toString(), /Signature is Valid/);
  const t = Buffer.from(sealed); t[t.indexOf('page 1') + 5] = 0x32; fs.writeFileSync(f, t);
  assert.match(execFileSync('pdfsig', [f]).toString(), /Digest Mismatch|Invalid/);
});
