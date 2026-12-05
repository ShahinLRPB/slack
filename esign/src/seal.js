// Digital sealing of completed PDFs (PAdES-style PKCS#7 detached signature).
// Any change to a sealed PDF invalidates the seal in Adobe Reader and other viewers.
import fs from 'node:fs';
import path from 'node:path';
import forge from 'node-forge';
import { PDFDocument } from 'pdf-lib';
import { SignPdf } from '@signpdf/signpdf';
import { P12Signer } from '@signpdf/signer-p12';
import { pdflibAddPlaceholder } from '@signpdf/placeholder-pdf-lib';
import { config } from './config.js';

const p12Path = () => process.env.SEAL_CERT_PATH || path.join(config.dataDir, 'seal-cert.p12');

// Creates a self-signed sealing certificate on first run. For a certificate trusted by
// Adobe out of the box, put a CA-issued (AATL) .p12 at SEAL_CERT_PATH instead.
export function ensureSealCertificate() {
  const file = p12Path();
  if (fs.existsSync(file)) return file;
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01' + forge.util.bytesToHex(forge.random.getBytesSync(8));
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date();
  cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 10);
  const attrs = [
    { name: 'commonName', value: `${config.appName} Document Seal` },
    { name: 'organizationName', value: config.companyName },
    { name: 'countryName', value: 'US' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, nonRepudiation: true },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], config.sealPassword, { algorithm: '3des' });
  fs.writeFileSync(file, Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary'), { mode: 0o600 });
  return file;
}

export async function sealPdf(pdfBytes, { reason, location = config.companyName } = {}) {
  const pdfDoc = await PDFDocument.load(pdfBytes);
  pdflibAddPlaceholder({
    pdfDoc,
    reason: reason || 'Electronically signed document - tamper evident seal',
    contactInfo: config.baseUrl,
    name: `${config.appName} Document Seal`,
    location,
    appName: config.appName,
    signatureLength: 8192,
  });
  const withPlaceholder = await pdfDoc.save({ useObjectStreams: false });
  const signer = new P12Signer(fs.readFileSync(ensureSealCertificate()), { passphrase: config.sealPassword });
  return Buffer.from(await new SignPdf().sign(Buffer.from(withPlaceholder), signer));
}
