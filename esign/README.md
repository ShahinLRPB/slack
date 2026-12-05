# LRPB Sign: self-hosted electronic signatures

LRPB Sign is our own replacement for DocuSign. Upload a document, place signature fields, send it to signers in order, track progress, and receive a sealed, tamper-evident PDF with a Certificate of Completion. Everything runs on a server we control. There are no per-user or per-envelope fees.

## What it does

| Feature | Details |
|---|---|
| Documents | Upload PDF, Word (.docx/.doc), RTF, text or images. Several files are merged into one document. Rotated pages are straightened and fillable PDF forms are flattened. |
| Fields | Signature, Initials, Date Signed (automatic), Full Name (automatic), Text (required or optional) and Checkbox. Click to place, drag to move, resize from the corner. |
| Recipients | Signers and CC (copy) recipients. A **signing order** (1, 2, 3...) sets who signs when: the same number means they sign at the same time. |
| Signer security | Each signer gets a unique, unguessable link by email. An optional **access code** (given by phone or text) can be required as well. |
| Signing experience | Works on phones and computers with no account or app. Signers agree to the ESIGN disclosure, then draw or type their signature, and can decline with a reason. |
| Tracking | Dashboard of envelopes waiting for others, completed, drafts, declined, voided and expired. Each envelope shows who has opened or signed it, with times and IP addresses. |
| Reminders & expiry | Automatic reminder emails every N days (default 2), automatic expiry after N days (default 30), and a manual "Remind" button. |
| Corrections | Fix a recipient's name or email after sending (the old link stops working), or void an envelope with a reason. |
| Completion | The signed PDF gets a Certificate of Completion (signers, IP addresses, devices, full event history, document fingerprints) and a **digital seal**, so any later change is detectable. Everyone, including CCs, is emailed the PDF. |
| Verify | `/verify` lets anyone check that a PDF is an authentic, unmodified completed document. |
| Templates | Save a document with its roles and fields (for example the PSA: Buyer Cody Dover signs 1st, Seller signs 2nd, Kris CC) and reuse it for each deal. |
| Team | Admins add team members, reset passwords and deactivate accounts. Every team member sees all company envelopes. |

## How the team uses it

1. **New envelope** → drop in the document.
2. In **Recipients**, enter each person's name and email. Use the order number for signing order, and choose *Receives a copy* for CCs. Add an access code if you want extra identity checking.
3. Click a recipient's card, pick a field type in **Fields**, then click on the page where it belongs. Repeat for each signer. Fields are colored per signer.
4. Optional: write a message, then set reminders and expiry.
5. **Send**. The first signer(s) get an email. Each next group is emailed automatically when the previous group finishes.
6. Track progress under **Envelopes → Waiting for others**. When everyone has signed, everyone receives the sealed PDF, which you can also download from the envelope page.

To set up our standard documents once, go to **Templates → New template**. Upload the PSA, add the role "Buyer" (Cody Dover, order 1), the role "Seller" (name left blank, order 2) and CCs (Kris, Shahin), then place the fields. For each deal, click **Use**, fill in the seller and send. You can also turn any draft or sent envelope into a template with **Save as template**.

## Deploying to production

**Recommended setup:** a small Linux VPS (for example DigitalOcean, Hetzner or Lightsail: 2 GB RAM, about $6–12/month) running Docker. Caddy gets the HTTPS certificate automatically.

1. Create the server (Ubuntu 24.04) and install Docker: `curl -fsSL https://get.docker.com | sh`
2. Add a DNS **A record**, for example `sign.propertybuyersar.com`, pointing to the server's IP address.
3. Copy this `esign` folder to the server, for example to `/opt/esign`.
4. `cp .env.example .env` and fill it in:
   - `DOMAIN` / `BASE_URL`: the address from step 2
   - `SEAL_CERT_PASSWORD`: a long random value. Store it in the password manager.
   - SMTP settings. For Google Workspace, create an **App Password** for the sending mailbox (Google Account → Security → 2-Step Verification → App passwords) and use `smtp.gmail.com`, port 465, `SMTP_SECURE=true`.
5. Start it: `docker compose up -d --build`
6. Create the first admin:
   `docker compose exec app node scripts/create-admin.js "Full Name" you@propertybuyersar.com 'a-strong-password'`
7. Open `https://sign.propertybuyersar.com`, sign in and add the team under **Team**.

**Email deliverability:** make sure the sending domain's SPF and DKIM records include Google (already true if the mailbox is Google Workspace). Send a test envelope to a Gmail and an Outlook address and check that it does not land in spam.

### Backups (important)

All data is in the `data/` folder: the database, documents and the sealing certificate. Back it up daily and keep copies off the server:

```
# crontab -e   (daily at 3:15am)
15 3 * * * cd /opt/esign && docker compose exec -T app node scripts/backup.js
```

Backups are written to `data/backups/` and the last 30 are kept. Copy them off the server regularly, for example with `rclone` to Google Drive, and also turn on your VPS provider's snapshot backups. To restore, unpack a backup into `data/` and start the app.

### Updating

`git pull && docker compose up -d --build`. Data in `data/` is kept.

## Running locally (development)

Requirements: Node.js 20+ and LibreOffice (only for Word uploads).

```
npm install
npm run create-admin -- "Your Name" you@example.com 'a-strong-password'
npm start            # http://localhost:3000
```

Without SMTP settings, emails are not sent. They are saved as `.eml` files in `data/outbox/`, so you can open them and click the signing links.

Tests: `npm test` runs the unit tests and a full browser test (upload → place fields → send → two signers sign in order, one using an access code on a phone-sized screen → completion → seal check → verify → template → decline).

## Legal & security notes

- **Legal basis.** Electronic signatures are valid in the U.S. under the ESIGN Act and UETA (Arkansas has adopted UETA). The app records the four elements these laws look for: consent to do business electronically (disclosure + checkbox), intent to sign (adopt signature + "Sign" confirmation), association of the signature with the record, and record retention (sealed PDF + audit trail). **Have your real estate attorney review the disclosure text** in `public/js/sign.js` once before going live.
- **Not suitable for:** documents that must be notarized or recorded with a wet signature (deeds to be recorded, some mortgage instruments), and wills and other ESIGN exclusions. For these, keep using your title company's process.
- **Digital seal.** The app creates its own sealing certificate. Adobe Reader shows the seal as valid but the signer as "unknown" until you trust that certificate. To get the green check automatically, buy an Adobe-trusted (AATL) document-signing certificate, about $200–500/year and optional, then set `SEAL_CERT_PATH`. Our `/verify` page and the SHA-256 fingerprint work either way.
- **Security measures.** Passwords are hashed with bcrypt. Login and access-code attempts are rate-limited. Signing links are 256-bit random tokens, stored only as hashes. Cookies are HttpOnly and SameSite. Cross-site requests are blocked. Security headers and a Content Security Policy are set. Uploads are size-limited and converted on the server. HTTPS is enforced through Caddy.
- **Data at rest.** Documents are stored unencrypted on the server disk. Choose a VPS provider with encrypted volumes, and restrict SSH to key-based login.

## Project layout

```
src/server.js     HTTP routes (staff API, signer API, verify, static pages)
src/workflow.js   envelope lifecycle: send, routing order, sign, decline, void, complete, reminders, expiry
src/pdf.js        upload conversion/merging, stamping fields, Certificate of Completion
src/seal.js       digital seal (PKCS#7) of completed PDFs
src/db.js         SQLite schema        src/auth.js  team login/sessions        src/mail.js  email
public/           web pages: app.html (team), sign.html (signers), verify.html
scripts/          create-admin.js, backup.js
test/             unit tests + end-to-end browser test
```
