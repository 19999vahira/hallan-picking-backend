// Split goods-in invoices live in the shop PC OneDrive folder named by INVOICE_DIR.
// The API only reads and writes files inside that folder. A missing setting is a
// clear error: these PDFs are the copy that stays, so they are not written to a temp directory.
const fs = require('fs');
const path = require('path');

const DEFAULT_INVOICE_DIR = 'C:\\Users\\Hallancc\\OneDrive - Hallan Cash & carry\\Hallan supplier invoices';

function invoiceDir() {
  const dir = String(process.env.INVOICE_DIR || '').trim();
  if (dir) return dir;
  if (fs.existsSync(DEFAULT_INVOICE_DIR)) return DEFAULT_INVOICE_DIR;
  return '';
}

function configured() {
  return !!invoiceDir();
}

function rootDir() {
  const dir = invoiceDir();
  if (!dir) throw new Error('INVOICE_DIR is not set. Set it to the OneDrive folder before saving invoices.');
  return path.resolve(dir);
}

function safeFileName(supplierName, barcode) {
  let name = String(supplierName || '').replace(/[\\/:*?"<>|\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
  name = name.replace(/\.+/g, '.').replace(/^\.+|\.+$/g, '');
  if (name.length > 80) name = name.slice(0, 80).trim();
  if (!name || name === '.' || name === '..') name = 'supplier';
  const code = String(barcode || '').replace(/[^A-Za-z0-9]/g, '');
  if (!/^FS\d+$/.test(code)) throw new Error('Bad barcode');
  return name + ' - ' + code + '.pdf';
}

function safeJoin(dateFolder, filename) {
  const folder = String(dateFolder || '');
  const base = path.basename(String(filename || ''));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(folder) || !base || base !== filename || !/\.pdf$/i.test(base) || base.includes('..')) {
    throw new Error('Bad invoice path');
  }
  const rel = folder + '/' + base;
  const full = path.resolve(rootDir(), folder, base);
  const relToRoot = path.relative(rootDir(), full);
  if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) throw new Error('Bad invoice path');
  return { rel, full };
}

function safeStored(rel) {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = clean.split('/');
  if (parts.length !== 2) throw new Error('Bad invoice path');
  return safeJoin(parts[0], parts[1]);
}

async function savePdf({ dateFolder, filename, buffer }) {
  const saved = safeJoin(dateFolder, filename);
  await fs.promises.mkdir(path.dirname(saved.full), { recursive: true });
  await fs.promises.writeFile(saved.full, Buffer.from(buffer));
  return saved.rel;
}

async function readPdf(rel) {
  let saved;
  try { saved = safeStored(rel); } catch (_) { return null; }
  try {
    return await fs.promises.readFile(saved.full);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function removePdf(rel) {
  if (!rel) return;
  try {
    const saved = safeStored(rel);
    await fs.promises.unlink(saved.full);
  } catch (e) {
    if (e.code !== 'ENOENT' && e.message !== 'Bad invoice path') throw e;
  }
}

module.exports = { configured, safeFileName, savePdf, readPdf, removePdf };
