import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { config } from './config.js';
import { escapeHtml } from './util.js';

let transport = null;
const smtpConfigured = () => Boolean(config.smtp.host);

function getTransport() {
  if (!transport) {
    transport = smtpConfigured()
      ? nodemailer.createTransport({
          host: config.smtp.host, port: config.smtp.port, secure: config.smtp.secure,
          auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
        })
      // No SMTP configured (development/testing): save each email as a .eml file in DATA_DIR/outbox.
      : nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  }
  return transport;
}

export function layout({ heading, body, button, url, footer }) {
  return `<!doctype html><html><body style="margin:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#111">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
  <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;overflow:hidden">
   <tr><td style="background:#14213d;color:#fff;padding:18px 28px;font-size:18px;font-weight:bold">${escapeHtml(config.appName)}</td></tr>
   <tr><td style="padding:28px">
     <h2 style="margin:0 0 14px;font-size:20px">${escapeHtml(heading)}</h2>
     <div style="font-size:15px;line-height:1.5">${body}</div>
     ${button ? `<p style="margin:26px 0"><a href="${escapeHtml(url)}" style="background:#fca311;color:#14213d;text-decoration:none;padding:13px 26px;border-radius:5px;font-weight:bold;display:inline-block">${escapeHtml(button)}</a></p>` : ''}
     <p style="font-size:12px;color:#666;line-height:1.5">${footer || 'Do not forward this email: the link is unique to you and gives access to the document.'}</p>
   </td></tr>
   <tr><td style="background:#f9fafb;padding:14px 28px;font-size:11px;color:#888">Sent by ${escapeHtml(config.companyName)} using ${escapeHtml(config.appName)}.</td></tr>
  </table></td></tr></table></body></html>`;
}

export async function sendMail({ to, subject, html, text, attachments = [] }) {
  const info = await getTransport().sendMail({
    from: config.smtp.from, replyTo: config.smtp.replyTo || undefined,
    to, subject, html, text: text || html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), attachments,
  });
  if (!smtpConfigured()) {
    const safe = String(to).replace(/[^a-z0-9@._-]/gi, '_');
    const file = path.join(config.outboxDir, `${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${safe}.eml`);
    fs.writeFileSync(file, info.message);
    if (!config.production) console.log(`[mail] (no SMTP configured) saved email to ${file}: ${subject}`);
  }
  return info;
}
