// Stamps the Hallan C&C goods-in checklist and splits a scanned stack on the
// Code 128 barcode printed in the top right. Positions were measured from
// HCC_Goods_In_UPDATED.pdf (A4, origin at the bottom left).
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const bwipjs = require('bwip-js');
const {
  Code128Reader,
  DecodeHintType,
  RGBLuminanceSource,
  BinaryBitmap,
  HybridBinarizer
} = require('@zxing/library');

const TEMPLATE = path.join(__dirname, 'assets', 'HCC_Goods_In_UPDATED.pdf');

// Label baselines from the template. Values sit in the blank space those labels leave.
const DATE_FIELD = { x: 80, y: 752, size: 13, maxWidth: 72 };
const SUPPLIER_FIELD = { x: 198, y: 752, size: 13, maxWidth: 145 };
const SHORTAGES_FIELD = { x: 58, y: 586, size: 16, maxWidth: 480, bottom: 516 };
const DAMAGES_FIELD = { x: 58, y: 474, size: 16, maxWidth: 480, bottom: 418 };
const EXTRAS_FIELD = { x: 58, y: 379, size: 16, maxWidth: 480, bottom: 312 };

const INK = rgb(0.08, 0.1, 0.14);

function barcodeText(sheetId) {
  const n = Number(sheetId);
  if (!Number.isInteger(n) || n < 1) throw new Error('Bad sheet id');
  return 'FS' + String(n).padStart(5, '0');
}

function parseBarcode(text) {
  const match = String(text || '').trim().match(/^FS(\d+)$/i);
  if (!match) return null;
  const sheetId = Number(match[1]);
  if (!Number.isInteger(sheetId) || sheetId < 1) return null;
  return barcodeText(sheetId);
}

function pdfSafe(font, text) {
  let out = '';
  for (const ch of String(text || '')) {
    if (ch === '\n' || ch === '\r' || ch === '\t') { out += ch; continue; }
    try {
      font.encodeText(ch);
      out += ch;
    } catch (_) {
      out += '?';
    }
  }
  return out;
}

function wrapParagraph(font, text, size, maxWidth) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  const pushLong = (word) => {
    let chunk = '';
    for (const ch of word) {
      const next = chunk + ch;
      if (chunk && font.widthOfTextAtSize(next, size) > maxWidth) {
        lines.push(chunk);
        chunk = ch;
      } else chunk = next;
    }
    return chunk;
  };
  for (const word of words) {
    const next = line ? line + ' ' + word : word;
    if (font.widthOfTextAtSize(next, size) <= maxWidth) {
      line = next;
      continue;
    }
    if (line) lines.push(line);
    if (font.widthOfTextAtSize(word, size) > maxWidth) line = pushLong(word);
    else line = word;
  }
  if (line) lines.push(line);
  return lines;
}

function drawWrapped(page, font, field, text) {
  const safe = pdfSafe(font, text).replace(/\t/g, ' ');
  if (!safe.trim()) return;
  const paragraphs = safe.split(/\r?\n/);
  const lineHeight = field.size + 4;
  let y = field.y;
  for (const paragraph of paragraphs) {
    const lines = paragraph.trim() ? wrapParagraph(font, paragraph, field.size, field.maxWidth) : [''];
    for (const line of lines) {
      if (y < field.bottom) return;
      if (line) page.drawText(line, { x: field.x, y, size: field.size, font, color: INK });
      y -= lineHeight;
    }
  }
}

function drawSingle(page, font, field, text) {
  const safe = pdfSafe(font, text).replace(/[\r\n\t]/g, ' ').trim();
  if (!safe) return;
  let size = field.size;
  while (size > 6 && font.widthOfTextAtSize(safe, size) > field.maxWidth) size -= 0.5;
  let shown = safe;
  if (font.widthOfTextAtSize(shown, size) > field.maxWidth) {
    while (shown.length > 1 && font.widthOfTextAtSize(shown + '…', size) > field.maxWidth) shown = shown.slice(0, -1);
    shown += '…';
  }
  page.drawText(shown, { x: field.x, y: field.y, size, font, color: INK });
}

function ukDate(value) {
  if (value instanceof Date && !isNaN(value.getTime())) {
    const d = String(value.getDate()).padStart(2, '0');
    const m = String(value.getMonth() + 1).padStart(2, '0');
    return d + '/' + m + '/' + value.getFullYear();
  }
  const match = String(value || '').slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return String(value || '');
  return match[3] + '/' + match[2] + '/' + match[1];
}

async function buildFrontSheetPdf(sheet) {
  const code = sheet.barcode || barcodeText(sheet.sheet_id);
  const doc = await PDFDocument.load(fs.readFileSync(TEMPLATE));
  const page = doc.getPages()[0];
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  drawSingle(page, font, DATE_FIELD, ukDate(sheet.sheet_date));
  drawSingle(page, font, SUPPLIER_FIELD, sheet.supplier_name);
  drawWrapped(page, font, SHORTAGES_FIELD, sheet.missing_items);
  drawWrapped(page, font, DAMAGES_FIELD, sheet.damages);
  drawWrapped(page, font, EXTRAS_FIELD, sheet.extras);

  const png = await bwipjs.toBuffer({
    bcid: 'code128',
    text: code,
    scale: 3,
    height: 12,
    includetext: false,
    paddingwidth: 10,
    paddingheight: 6,
    backgroundcolor: 'FFFFFF'
  });
  const image = await doc.embedPng(png);
  const pageW = page.getWidth();
  const pageH = page.getHeight();
  let imgW = 150;
  let imgH = (image.height / image.width) * imgW;
  const maxH = 52;
  if (imgH > maxH) {
    imgW = imgW * (maxH / imgH);
    imgH = maxH;
  }
  const x = pageW - 16 - imgW;
  const y = pageH - 12 - imgH;
  page.drawImage(image, { x, y, width: imgW, height: imgH });
  const captionW = font.widthOfTextAtSize(code, 12);
  page.drawText(code, { x: x + (imgW - captionW) / 2, y: y - 14, size: 12, font, color: INK });
  return Buffer.from(await doc.save());
}

let pdfjsPromise;
function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs').then((pdfjs) => {
      const worker = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
      pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(worker).href;
      return pdfjs;
    });
  }
  return pdfjsPromise;
}

function decodeCrop(data, width, height) {
  const lum = new Uint8ClampedArray(width * height);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    lum[p] = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
  }
  const reader = new Code128Reader();
  const hints = new Map();
  hints.set(DecodeHintType.TRY_HARDER, true);
  try {
    const result = reader.decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(lum, width, height))), hints);
    return parseBarcode(result.getText());
  } catch (_) {
    return null;
  }
}

async function barcodeOnPage(doc, page) {
  const scale = 2.4;
  const viewport = page.getViewport({ scale });
  const canvasAndContext = doc.canvasFactory.create(viewport.width, viewport.height);
  try {
    await page.render({ canvasContext: canvasAndContext.context, viewport }).promise;
    const canvas = canvasAndContext.canvas;
    const width = canvas.width;
    const height = canvas.height;
    const crops = [
      { right: 0.34, top: 0.18 },
      { right: 0.45, top: 0.28 }
    ];
    for (const crop of crops) {
      const w = Math.max(1, Math.round(width * crop.right));
      const h = Math.max(1, Math.round(height * crop.top));
      const image = canvasAndContext.context.getImageData(width - w, 0, w, h);
      const code = decodeCrop(image.data, image.width, image.height);
      if (code) return code;
    }
    return null;
  } finally {
    doc.canvasFactory.destroy(canvasAndContext);
  }
}

async function splitUploadedPdf(buffer) {
  const bytes = Buffer.from(buffer);
  const pdfjs = await loadPdfjs();
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    disableFontFace: true
  }).promise;
  const found = [];
  let leadingPages = 0;
  let started = false;
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      let code = null;
      try { code = await barcodeOnPage(doc, page); }
      finally { page.cleanup(); }
      if (code) {
        started = true;
        found.push({ barcode: code, pageIndexes: [n - 1] });
      } else if (!started) {
        leadingPages += 1;
      } else {
        found[found.length - 1].pageIndexes.push(n - 1);
      }
    }
  } finally {
    await doc.destroy();
  }

  const src = await PDFDocument.load(bytes);
  const groups = [];
  for (const group of found) {
    const out = await PDFDocument.create();
    const pages = await out.copyPages(src, group.pageIndexes);
    pages.forEach((p) => out.addPage(p));
    groups.push({
      barcode: group.barcode,
      pages: group.pageIndexes.length,
      pdf: Buffer.from(await out.save())
    });
  }
  return { groups, leadingPages };
}

module.exports = { barcodeText, parseBarcode, buildFrontSheetPdf, splitUploadedPdf };
