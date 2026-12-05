import path from 'node:path';
import fs from 'node:fs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const dataDir = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));

export const config = {
  root,
  port: Number(process.env.PORT || 3000),
  // Public URL used in emailed links, e.g. https://sign.propertybuyersar.com
  baseUrl: (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, ''),
  production: process.env.NODE_ENV === 'production',
  dataDir,
  filesDir: path.join(dataDir, 'files'),
  outboxDir: path.join(dataDir, 'outbox'),
  dbPath: path.join(dataDir, 'esign.db'),
  companyName: process.env.COMPANY_NAME || 'Little Rock Property Buyers',
  appName: process.env.APP_NAME || 'LRPB Sign',
  smtp: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.MAIL_FROM || 'LRPB Sign <no-reply@localhost>',
    replyTo: process.env.MAIL_REPLY_TO || '',
  },
  // Password protecting the PKCS#12 sealing certificate stored in DATA_DIR
  sealPassword: process.env.SEAL_CERT_PASSWORD || 'change-me-seal-password',
  defaultReminderDays: Number(process.env.REMINDER_DAYS || 2),
  defaultExpireDays: Number(process.env.EXPIRE_DAYS || 30),
  maxUploadMb: Number(process.env.MAX_UPLOAD_MB || 25),
};

for (const d of [config.dataDir, config.filesDir, config.outboxDir]) fs.mkdirSync(d, { recursive: true });
