import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import { config } from './config.js';

const run = promisify(execFile);

// Standard PDF fonts only cover WinAnsi; replace anything else so stamping never fails.
export const winAnsi = (s) => String(s ?? '')
  .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
  .replace(/[^\x20-\x7E\xA0-\xFF\n]/g, '?');

const OFFICE_EXT = new Set(['.doc', '.docx', '.odt', '.rtf', '.txt', '.xls', '.xlsx', '.ppt', '.pptx']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg']);
export const ACCEPTED_EXT = ['.pdf', ...OFFICE_EXT, ...IMAGE_EXT];

async function officeToPdf(buffer, ext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esign-conv-'));
  try {
    const src = path.join(dir, 'input' + ext);
    fs.writeFileSync(src, buffer);
    await run(process.env.SOFFICE_PATH || 'soffice',
      ['--headless', '--norestore', `-env:UserInstallation=file://${dir}/profile`, '--convert-to', 'pdf', '--outdir', dir, src],
      { timeout: 120000 });
    return fs.readFileSync(path.join(dir, 'input.pdf'));
  } catch (e) {
    throw new Error('Could not convert the Word/Office file to PDF. Please upload a PDF instead.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Converts each uploaded file to PDF and merges them, in order, into one document.
export async function buildDocument(files) {
  const out = await PDFDocument.create();
  for (const f of files) {
    const ext = path.extname(f.originalname || '').toLowerCase();
    if (!ACCEPTED_EXT.includes(ext)) throw new Error(`Unsupported file type: ${f.originalname}`);
    if (IMAGE_EXT.has(ext)) {
      const img = ext === '.png' ? await out.embedPng(f.buffer) : await out.embedJpg(f.buffer);
      const scale = Math.min(612 / img.width, 792 / img.height, 1);
      const page = out.addPage([612, 792]);
      const w = img.width * scale, h = img.height * scale;
      page.drawImage(img, { x: (612 - w) / 2, y: (792 - h) / 2, width: w, height: h });
      continue;
    }
    const pdfBytes = ext === '.pdf' ? f.buffer : await officeToPdf(f.buffer, ext);
    let src;
    try { src = await PDFDocument.load(pdfBytes); }
    catch (e) {
      if (/encrypt/i.test(e.message)) throw new Error(`${f.originalname} is password-protected. Remove the password and upload again.`);
      throw new Error(`${f.originalname} is not a valid PDF.`);
    }
    // Fillable PDF forms: bake the current values into the page so nothing hides our signatures.
    try { src.getForm().flatten(); } catch { /* no form or unsupported form: keep as is */ }
    const pages = await out.copyPages(src, src.getPageIndices());
    pages.forEach((p) => out.addPage(p));
  }
  if (out.getPageCount() === 0) throw new Error('The document has no pages.');
  await normalizeRotation(out);
  return { bytes: Buffer.from(await out.save()), pageCount: out.getPageCount() };
}

// Pages with a /Rotate value are redrawn upright, so field coordinates always match what people see.
async function normalizeRotation(doc) {
  for (let i = 0; i < doc.getPageCount(); i++) {
    const page = doc.getPage(i);
    const angle = ((page.getRotation().angle % 360) + 360) % 360;
    if (!angle) continue;
    const box = page.getCropBox();
    const emb = await doc.embedPage(page, { left: box.x, bottom: box.y, right: box.x + box.width, top: box.y + box.height });
    const w = box.width, h = box.height;
    const upright = angle === 180 ? [w, h] : [h, w];
    const np = doc.insertPage(i, upright);
    if (angle === 90) np.drawPage(emb, { x: 0, y: w, rotate: degrees(-90) });
    else if (angle === 180) np.drawPage(emb, { x: w, y: h, rotate: degrees(180) });
    else np.drawPage(emb, { x: h, y: 0, rotate: degrees(90) });
    doc.removePage(i + 1);
  }
}

export async function pageSizes(pdfBytes) {
  const doc = await PDFDocument.load(pdfBytes);
  return doc.getPages().map((p) => { const { width, height } = p.getCropBox(); return { width, height }; });
}

const fmtDate = (iso) => new Date(iso).toLocaleDateString('en-US', { timeZone: process.env.TZ || 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' });
const fmtDateTime = (iso) => iso ? new Date(iso).toLocaleString('en-US', { timeZone: process.env.TZ || 'America/Chicago', dateStyle: 'medium', timeStyle: 'long' }) : '-';

function fitText(font, text, maxWidth, size) {
  while (size > 5 && font.widthOfTextAtSize(text, size) > maxWidth) size -= 0.5;
  return size;
}

// Draws every completed field onto the original PDF, then appends the Certificate of Completion.
export async function renderCompletedPdf({ envelope, recipients, fields, events }) {
  const original = fs.readFileSync(path.join(config.filesDir, envelope.document_file));
  const doc = await PDFDocument.load(original);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const pages = doc.getPages();
  const byId = Object.fromEntries(recipients.map((r) => [r.id, r]));
  const imgCache = new Map();
  const embed = async (key, png) => {
    if (!imgCache.has(key)) imgCache.set(key, await doc.embedPng(png));
    return imgCache.get(key);
  };

  for (const f of fields) {
    const r = byId[f.recipient_id];
    const page = pages[f.page];
    if (!page || !r) continue;
    const box = page.getCropBox();
    const x = box.x + f.x;
    const y = box.y + box.height - f.y - f.height;
    if (f.type === 'signature' || f.type === 'initials') {
      const png = f.type === 'signature' ? r.signature_png : r.initials_png;
      if (!png) continue;
      const img = await embed(`${r.id}:${f.type}`, png);
      const s = Math.min(f.width / img.width, f.height / img.height);
      const w = img.width * s, h = img.height * s;
      page.drawImage(img, { x: x + (f.width - w) / 2, y: y + (f.height - h) / 2, width: w, height: h });
      page.drawText(`ID: ${r.id.slice(0, 8).toUpperCase()}`, { x, y: y - 6, size: 5, font, color: rgb(0.35, 0.35, 0.45) });
    } else if (f.type === 'checkbox') {
      if (f.value === 'true') {
        page.drawText('X', { x: x + f.width * 0.18, y: y + f.height * 0.18, size: Math.min(f.width, f.height) * 0.85, font: bold });
      }
    } else {
      let text = f.value || '';
      if (f.type === 'date_signed') text = r.signed_at ? fmtDate(r.signed_at) : '';
      if (f.type === 'name') text = r.name;
      text = winAnsi(text).replace(/\n/g, ' ');
      if (!text) continue;
      const size = fitText(font, text, f.width - 2, Math.min(11, f.height * 0.75));
      page.drawText(text, { x: x + 1, y: y + (f.height - size) / 2 + size * 0.2, size, font, color: rgb(0.05, 0.1, 0.35) });
    }
  }

  await appendCertificate(doc, { envelope, recipients, events, font, bold, embed });
  doc.setTitle(envelope.title);
  doc.setProducer(config.appName);
  doc.setCreator(config.appName);
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

async function appendCertificate(doc, { envelope, recipients, events, font, bold, embed }) {
  const W = 612, H = 792, M = 48;
  let page, y;
  const newPage = () => {
    page = doc.addPage([W, H]); y = H - M;
    page.drawText('Certificate of Completion', { x: M, y, size: 18, font: bold }); y -= 16;
    page.drawText(`${config.appName} - ${config.companyName}`, { x: M, y, size: 9, font, color: rgb(0.4, 0.4, 0.4) }); y -= 10;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1, color: rgb(0.8, 0.8, 0.8) }); y -= 18;
  };
  const ensure = (h) => { if (y - h < M) newPage(); };
  const line = (label, value, opts = {}) => {
    const size = opts.size || 9;
    const maxW = W - M * 2 - 130;
    const words = winAnsi(value).split(/\s+/);
    const rows = [];
    let cur = '';
    for (const w of words) {
      const t = cur ? cur + ' ' + w : w;
      if (font.widthOfTextAtSize(t, size) > maxW && cur) { rows.push(cur); cur = w; } else cur = t;
    }
    rows.push(cur);
    ensure(rows.length * (size + 3));
    if (label) page.drawText(winAnsi(label), { x: M, y, size, font: bold });
    for (const r of rows) { page.drawText(r, { x: M + 130, y, size, font }); y -= size + 3; }
  };
  const heading = (t) => { ensure(30); y -= 6; page.drawText(t, { x: M, y, size: 12, font: bold }); y -= 16; };

  newPage();
  heading('Envelope');
  line('Envelope ID', envelope.id);
  line('Subject', envelope.title);
  line('Document', envelope.document_name || '');
  line('Pages', `${envelope.page_count} (plus this certificate)`);
  line('Original SHA-256', envelope.document_sha256 || '');
  line('Status', 'Completed');
  line('Sent', fmtDateTime(envelope.sent_at));
  line('Completed', fmtDateTime(envelope.completed_at));
  line('Time zone', process.env.TZ || 'America/Chicago');

  heading('Signers');
  for (const r of recipients.filter((x) => x.role === 'signer')) {
    ensure(110);
    page.drawText(winAnsi(`${r.name} <${r.email}>`), { x: M, y, size: 10, font: bold }); y -= 14;
    const top = y;
    if (r.signature_png) {
      const img = await embed(`${r.id}:signature`, r.signature_png);
      const s = Math.min(150 / img.width, 40 / img.height);
      page.drawRectangle({ x: M + 360, y: top - 48, width: 156, height: 52, borderColor: rgb(0.8, 0.8, 0.8), borderWidth: 0.5 });
      page.drawImage(img, { x: M + 363, y: top - 45, width: img.width * s, height: img.height * s });
    }
    const sub = (l, v) => { page.drawText(winAnsi(l), { x: M + 10, y, size: 8, font: bold }); page.drawText(winAnsi(v), { x: M + 110, y, size: 8, font }); y -= 11; };
    sub('Signer ID', r.id);
    sub('Routing order', String(r.routing_order));
    sub('Authentication', r.access_code_hash ? 'Email link + access code' : 'Email link');
    sub('E-sign consent', fmtDateTime(r.consented_at));
    sub('Viewed', fmtDateTime(r.viewed_at));
    sub('Signed', fmtDateTime(r.signed_at));
    sub('IP address', r.sign_ip || '-');
    sub('Device', (r.sign_user_agent || '-').slice(0, 60));
    y -= 6;
  }
  const ccs = recipients.filter((x) => x.role === 'cc');
  if (ccs.length) {
    heading('Copies sent to');
    for (const r of ccs) line('', `${r.name} <${r.email}>`);
  }

  heading('Event history');
  for (const e of events) line(fmtDateTime(e.at), `${e.actor}: ${e.action}${e.detail ? ' - ' + e.detail : ''}${e.ip ? ` (IP ${e.ip})` : ''}`, { size: 8 });

  heading('Electronic record and signature disclosure');
  line('', 'Each signer agreed to conduct this transaction electronically and to use electronic records and signatures under the U.S. ESIGN Act (15 U.S.C. 7001) and the Uniform Electronic Transactions Act. Each signer was identified by a unique link delivered to their email address. This document is sealed with a digital certificate; any modification after completion invalidates the seal. The SHA-256 fingerprint of this completed file can be verified at ' + config.baseUrl + '/verify', { size: 8 });
}
