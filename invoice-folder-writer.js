// Shop PC only. The website server cannot see OneDrive, so the page sends
// each saved invoice here and this program writes it into Hallan supplier invoices.
const http = require('http');
const invoiceFiles = require('./invoice-files');

const PORT = 3921;

function allowedOrigin(origin) {
  if (!origin) return '';
  let host = '';
  try { host = new URL(origin).hostname; } catch (_) { return ''; }
  if (host === 'localhost' || host === '127.0.0.1' || host === 'hallans.co.uk' || host.endsWith('.hallans.co.uk')) return origin;
  return '';
}

function send(res, status, body, origin) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
    headers['Access-Control-Allow-Private-Network'] = 'true';
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const origin = allowedOrigin(req.headers.origin || '');
  if (req.method === 'OPTIONS') {
    const headers = {
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Invoice-Rel',
      'Access-Control-Allow-Private-Network': 'true',
      'Access-Control-Max-Age': '600'
    };
    if (origin) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Vary'] = 'Origin';
    }
    res.writeHead(204, headers);
    res.end();
    return;
  }
  const pathOnly = String(req.url || '').split('?')[0];
  if (req.method !== 'POST' || pathOnly !== '/invoices') {
    send(res, 404, { error: 'Not found' }, origin);
    return;
  }
  if (!origin) {
    send(res, 403, { error: 'This folder only accepts invoices from the Hallan page' }, '');
    return;
  }
  const rel = String(req.headers['x-invoice-rel'] || '');
  const chunks = [];
  let size = 0;
  let tooBig = false;
  req.on('data', chunk => {
    size += chunk.length;
    if (size > 140 * 1024 * 1024) {
      tooBig = true;
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('error', () => send(res, 400, { error: 'Upload failed' }, origin));
  req.on('end', async () => {
    if (tooBig) {
      send(res, 400, { error: 'That PDF is too large' }, origin);
      return;
    }
    try {
      const buffer = Buffer.concat(chunks);
      if (buffer.slice(0, 4).toString('ascii') !== '%PDF') {
        send(res, 400, { error: 'That file is not a PDF' }, origin);
        return;
      }
      const parts = rel.split('/');
      if (parts.length !== 2) {
        send(res, 400, { error: 'Bad invoice path' }, origin);
        return;
      }
      const saved = await invoiceFiles.savePdf({ dateFolder: parts[0], filename: parts[1], buffer });
      send(res, 200, { ok: true, file_rel: saved }, origin);
    } catch (e) {
      send(res, 400, { error: e.message || 'Could not save the invoice' }, origin);
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('Invoice folder writer listening on 127.0.0.1:' + PORT);
});
