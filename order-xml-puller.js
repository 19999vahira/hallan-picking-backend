const fs = require('fs');
const path = require('path');

// Shop PC only. The API cannot see C:\hallan-orders. This script asks for
// orders that have not been exported, writes each Vector file into the FTP
// folder, and marks the order exported after the write succeeds.
// Vector writes its own reply into C:\hallan-orders\ftp\orders. This script
// does not touch that folder.
const API_BASE = (process.env.ORDER_XML_API_BASE || 'http://localhost:3000').replace(/\/$/, '');
const SECRET = process.env.LOCAL_SYNC_SECRET || '';
const OUT_DIR = process.env.ORDER_XML_DIR || 'C:\\hallan-orders\\ftp';
const INTERVAL_MS = Number(process.env.ORDER_XML_POLL_MS || 120000);

function safeFileName(name) {
  const base = path.basename(String(name || ''));
  if (!/^[0-9]+-order-[0-9]+\.xml$/i.test(base)) return null;
  return base;
}

function writeOrderFile(dir, fileName, xml) {
  const base = safeFileName(fileName);
  if (!base || xml === null || xml === undefined || String(xml).trim() === '') return false;
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, base);
  const tmp = dest + '.part';
  fs.writeFileSync(tmp, String(xml), 'utf8');
  fs.renameSync(tmp, dest);
  return true;
}

async function pullOnce(options = {}) {
  const dir = options.dir || OUT_DIR;
  const base = options.apiBase || API_BASE;
  const secret = options.secret !== undefined ? options.secret : SECRET;
  if (!secret) {
    console.error('LOCAL_SYNC_SECRET is not set');
    return { ok: false, written: 0 };
  }
  const pending = await fetch(base + '/api/restaurant/orders/pending-xml', {
    headers: { 'x-sync-secret': secret }
  });
  if (!pending.ok) {
    console.error('pending-xml failed: ' + pending.status);
    return { ok: false, written: 0 };
  }
  const body = await pending.json();
  const orders = Array.isArray(body.orders) ? body.orders : [];
  let written = 0;
  for (const order of orders) {
    if (!writeOrderFile(dir, order.file_name, order.xml)) {
      console.error('Skipped order ' + order.order_id + ' (no till file)');
      continue;
    }
    const marked = await fetch(base + '/api/restaurant/orders/' + encodeURIComponent(order.order_id) + '/mark-exported', {
      method: 'POST',
      headers: { 'x-sync-secret': secret }
    });
    if (!marked.ok) {
      console.error('Wrote ' + order.file_name + ' but mark-exported failed: ' + marked.status);
      continue;
    }
    written += 1;
    console.log('Wrote ' + order.file_name);
  }
  return { ok: true, written };
}

if (require.main === module) {
  const once = process.argv.includes('--once');
  const run = () => pullOnce().catch(err => console.error(err.message));
  run();
  if (!once) setInterval(run, INTERVAL_MS);
}

module.exports = { writeOrderFile, pullOnce, safeFileName };
