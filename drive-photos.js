// Product pictures live in a folder on disk, not in Oracle and not in Google Drive.
// The shop PC keeps the real files in its OneDrive folder (camera, pulled, edited).
// PHOTO_DIR on the API is only a short-term copy: thumbs stay, full files move to the PC.
const fs = require('fs');
const path = require('path');

const FOLDERS = new Set(['camera', 'pulled', 'edited']);

function configured() {
  return !!String(process.env.PHOTO_DIR || '').trim();
}

function rootDir() {
  const dir = String(process.env.PHOTO_DIR || '').trim();
  if (!dir) throw new Error('PHOTO_DIR is not set, so the picture was not saved');
  return path.resolve(dir);
}

function assertFolder(name) {
  if (!FOLDERS.has(name)) throw new Error('Unknown photo folder');
  return name;
}

function safeRel(rel) {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!/^(camera|pulled|edited)\/[^/]+$/.test(clean) || clean.includes('..')) throw new Error('Bad picture path');
  const full = path.resolve(rootDir(), ...clean.split('/'));
  const relToRoot = path.relative(rootDir(), full);
  if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) throw new Error('Bad picture path');
  return { rel: clean, full };
}

function fileName(stockId, productName, label, ext) {
  let name = String(productName || '').replace(/[\\/:*?"<>|\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
  if (name.length > 80) name = name.slice(0, 80).trim();
  if (!name) name = 'product';
  const safeLabel = String(label || 'photo').replace(/[\\/:*?"<>|\r\n]/g, ' ').replace(/\s+/g, ' ').trim() || 'photo';
  let suffix = ext || '.jpg';
  if (!suffix.startsWith('.')) suffix = '.' + suffix;
  return stockId + ' - ' + name + ' - ' + safeLabel + suffix;
}

function mimeFor(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
}

async function ensureFolders() {
  const root = rootDir();
  await fs.promises.mkdir(root, { recursive: true });
  for (const name of FOLDERS) await fs.promises.mkdir(path.join(root, name), { recursive: true });
}

async function uploadBuffer({ folder, filename, buffer }) {
  assertFolder(folder);
  await ensureFolders();
  const base = path.basename(String(filename || 'photo.jpg'));
  const saved = safeRel(folder + '/' + base);
  await fs.promises.writeFile(saved.full, Buffer.from(buffer));
  return { id: saved.rel, name: base };
}

async function download(fileId) {
  if (!fileId) return null;
  let saved;
  try { saved = safeRel(fileId); } catch (_) { return null; }
  try {
    const buffer = await fs.promises.readFile(saved.full);
    return { buffer, mime: mimeFor(saved.full), name: path.basename(saved.full) };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function rename(fileId, filename) {
  if (!fileId || !filename) return fileId;
  const current = safeRel(fileId);
  const folder = current.rel.split('/')[0];
  const next = safeRel(folder + '/' + path.basename(String(filename)));
  if (current.full === next.full) return current.rel;
  await fs.promises.mkdir(path.dirname(next.full), { recursive: true });
  await fs.promises.rename(current.full, next.full);
  return next.rel;
}

async function trash(fileId) {
  if (!fileId) return;
  try {
    const saved = safeRel(fileId);
    await fs.promises.unlink(saved.full);
  } catch (e) {
    if (e.code !== 'ENOENT' && e.message !== 'Bad picture path') console.error('[photos] could not delete ' + fileId + ': ' + e.message);
  }
}

module.exports = { configured, fileName, uploadBuffer, download, rename, trash, FOLDERS };
