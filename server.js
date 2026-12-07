const express = require('express');
const cors = require('cors');
let compression;
try {
  compression = require('compression');
} catch (e) {
  console.warn('compression package not installed — responses will not be gzipped. Run: npm install compression');
  compression = null;
}
const oracledb = require('oracledb');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rotaSecurity = require('./rota-security');
const drivePhotos = require('./drive-photos');
const invoiceFiles = require('./invoice-files');
const frontSheetPdf = require('./front-sheet-pdf');
const Busboy = require('busboy');


const PORTAL_PUBLIC_BASE_URL = (process.env.WHATSAPP_PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || 'https://hallan-picking-backend.onrender.com').replace(/\/$/, '');

// ---- Restaurant order XML export (pull-based) ----
// Render can't reach the shop's local network directly (no port forwarding
// set up, and we deliberately avoided it for security). So instead of
// Render pushing files via FTP, a small script running ON the shop PC
// (order-xml-puller.js, separate file) polls the endpoint below every
// couple of minutes, asks "what's new", and writes each OrderMessage file
// into C:\hallan-orders\ftp. Vector reads that folder and writes its reply
// into C:\hallan-orders\ftp\orders. This shared secret is just so that endpoint can't
// be called by randoms on the internet; set the same value in
// LOCAL_SYNC_SECRET here and in order-xml-puller.js on the shop PC.
const LOCAL_SYNC_SECRET = process.env.LOCAL_SYNC_SECRET || '';

function xmlEscape(v) {
  return String(v === undefined || v === null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function vectorDateTime(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// Vector Customer Orders Import reads OrderMessage, and matches the customer
// from AccountNumber plus the file name. The till prices the lines itself,
// so this file does not carry a price. customerName is kept on the signature
// because the pending export still has it; the till does not read it here.
function buildOrderXml(orderId, customerId, customerName, items) {
  void customerName;
  const lines = [];
  for (const it of items) {
    const code = String(it.product_code || it.stockno || '').trim();
    const qty = Number(it.qty);
    if (!code || !Number.isFinite(qty) || qty === 0) continue;
    lines.push(`   <Line>
      <LineNumber>${lines.length + 1}</LineNumber>
      <ProductCode>${xmlEscape(code)}</ProductCode>
      <PackSize>1</PackSize>
      <Quantity>${xmlEscape(qty)}</Quantity>
   </Line>`);
  }
  if (lines.length === 0) return null;
  return `<?xml version="1.0" ?>
<OrderMessage>
<Header>
   <TerminalID>Back office</TerminalID>
   <ProductCodeType>PCD</ProductCodeType>
   <OrderType>N</OrderType>
   <DateTimeSent>${xmlEscape(vectorDateTime(new Date()))}</DateTimeSent>
</Header>
<Order>
   <AccountNumber>${xmlEscape(customerId)}</AccountNumber>
   <OrderSourceReference>${xmlEscape(orderId)}</OrderSourceReference>
   <OrderReference>${xmlEscape(orderId)}</OrderReference>
${lines.join('\n')}
</Order>
</OrderMessage>
`;
}

function requireLocalSyncSecret(req, res, next) {
  const provided = req.headers['x-sync-secret'] || '';
  if (!LOCAL_SYNC_SECRET || provided !== LOCAL_SYNC_SECRET) {
    return res.status(401).json({ error: 'Invalid or missing sync secret' });
  }
  next();
}

 
/* ---------------------------------------------------------
   TIME ZONE: everything in this app (shelf replenishment
   timestamps in particular) is UK time. Pinning process.env.TZ
   here — instead of trusting whatever timezone the host happens
   to be set to — makes every `new Date()` / date formatting call
   in this file behave as UK wall-clock time (GMT in winter, BST
   in summer), consistently, regardless of the server's own default.
   This must be set before anything else touches Date/Oracle.
   --------------------------------------------------------- */
process.env.TZ = 'Europe/London';

const app = express();
// Render sits in front of this app as a reverse proxy, so without this,
// req.ip always resolves to Render's internal proxy address instead of the
// real visitor's IP — which would silently break the IP allowlist below.
app.set('trust proxy', 1);
app.use(cors());
// Gzip every response — index.html alone is 200KB+ of inline JS, and every
// JSON list (stock search, print data, HR records...) benefits. This is a
// pure network-transfer-time win and costs nothing on the DB side.
if (compression) app.use(compression());
// Body size limit. A single 140mb limit applies to every route, globally.
// The webhook gets its own tiny parser that also keeps the raw bytes,
// needed to verify Meta's signature (see requireWhatsappSignature below).
const jsonParserLarge = express.json({ limit: '140mb' });
const jsonParserWebhook = express.json({
  limit: '1mb',
  verify: (req, res, buf) => { req.rawBody = buf; }
});
app.use((req, res, next) => {
  const normalizedPath = req.path.length > 1 && req.path.endsWith('/')
    ? req.path.slice(0, -1)
    : req.path;
  if (normalizedPath === '/api/whatsapp/webhook') return jsonParserWebhook(req, res, next);
  // This upload is multipart, not JSON. Every other path still uses the JSON parser.
  if (req.method === 'POST' && (normalizedPath === '/api/invoices/front-sheets/upload' || normalizedPath === '/api/goodsin/scan-sheets/upload')) return next();
  return jsonParserLarge(req, res, next);
});

// Serves the staff portal's static frontend (rewired index.html) at /staff-portal/
// maxAge caches genuinely static files (images, fonts, etc.) in the browser so
// they aren't re-fetched on every page load; index.html itself is excluded
// (setHeaders below) since it changes whenever you redeploy and staff should
// always get the latest version, not a stale cached copy.
app.use('/staff-portal', express.static(path.join(__dirname, 'staff-portal-frontend'), {
  maxAge: '1d',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  }
}));

// Serves the standalone WhatsApp Embedded Signup / coexistence connect page
// at /whatsapp-connect/ — a one-off setup page, not part of the main portal,
// used once to link a phone number for coexistence with the Cloud API.
app.use('/whatsapp-connect', express.static(path.join(__dirname, 'whatsapp-connect-frontend'), {
  maxAge: '1d',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
  }
}));
 
const PORT = process.env.PORT || 3000;
if (!process.env.JWT_SECRET) {
  console.error('FATAL: JWT_SECRET is not set. Refusing to start — a missing secret used to fall back to a hardcoded string, which would let anyone forge an admin/management/staff token.');
  process.exit(1);
}
const JWT_SECRET = process.env.JWT_SECRET;
// Sessions expire on the server. Closing the browser is not the expiry.
// Staff, management, and restaurant tokens stay at 12 hours. A picking-sheets
// portal token lasts 10 years so a signed-in browser opens straight back in.
// Passcode change and deactivation still revoke it via TOKEN_VERSION.
// A token already issued with a 12-hour exp keeps that exp until the next sign-in.
const TOKEN_TTL = '12h';
const PORTAL_TOKEN_TTL = '3650d';
const SESSION_MAX_AGE_SEC = 12 * 60 * 60;
const PORTAL_SESSION_MAX_AGE_SEC = 3650 * 24 * 60 * 60;
// The shop-floor clock is a device credential ({ type: 'kiosk' }), not a
// person's staff login. It can only check a PIN and write that person's
// punch. HR withdraws it by bumping KIOSK_TOKEN_VERSION, without rotating
// JWT_SECRET. It must not be a personal rota_token left on the till.
const KIOSK_TOKEN_TTL = '3650d';

function tokenIsFresh(payload, maxAgeSec = SESSION_MAX_AGE_SEC) {
  if (!payload || typeof payload.iat !== 'number') return false;
  return (Math.floor(Date.now() / 1000) - payload.iat) <= maxAgeSec;
}

function splitModules(value) {
  return String(value || '').split(',').map(s => s.trim()).filter(Boolean);
}

async function ensureTokenVersionColumns() {
  const statements = [
    `ALTER TABLE PORTAL_USERS ADD (TOKEN_VERSION NUMBER DEFAULT 0 NOT NULL)`,
    `ALTER TABLE STAFF_AUTH ADD (TOKEN_VERSION NUMBER DEFAULT 0 NOT NULL)`,
    `ALTER TABLE MANAGEMENT_USERS ADD (TOKEN_VERSION NUMBER DEFAULT 0 NOT NULL)`,
    `ALTER TABLE RESTAURANT_CUSTOMERS ADD (TOKEN_VERSION NUMBER DEFAULT 0 NOT NULL)`
  ];
  for (const sql of statements) {
    try {
      await withConnection(conn => conn.execute(sql, {}, { autoCommit: true }));
    } catch (e) {
      if (e.errorNum !== 1430) console.error('[token-version] column migration error:', e.message);
    }
  }
}

// Remembered picking-sheets browsers. The secret itself is never stored.
// Created on boot; ORA-00955 means an earlier boot already made the table.
async function ensurePortalTrustedDevices() {
  const statements = [
    `CREATE TABLE PORTAL_TRUSTED_DEVICES (
       DEVICE_ID      NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       USER_ID        NUMBER NOT NULL,
       SECRET_HASH    VARCHAR2(64) NOT NULL,
       TOKEN_VERSION  NUMBER DEFAULT 0 NOT NULL,
       CREATED_AT     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
       LAST_USED_AT   TIMESTAMP
     )`,
    // One row per browser an admin has ticked "Skip email verification
    // on this device". Not tied to one user. The secret itself is never stored.
    `CREATE TABLE PORTAL_SKIP_EMAIL_DEVICES (
       DEVICE_ID         NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       SECRET_HASH       VARCHAR2(64) NOT NULL,
       CREATED_BY        NUMBER,
       CREATED_AT        TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
       LAST_USED_AT      TIMESTAMP
     )`
  ];
  for (const sql of statements) {
    try {
      await withConnection(conn => conn.execute(sql, {}, { autoCommit: true }));
    } catch (e) {
      if (e.errorNum !== 955) console.error('[portal-trusted-devices] schema error:', e.message);
    }
  }
}

// Remembered rota browsers. The secret itself is never stored.
// Created on boot; ORA-00955 means an earlier boot already made the table.
// Separate from PORTAL_TRUSTED_DEVICES so a picking-sheets secret cannot
// sign a person into the rota.
async function ensureStaffTrustedDevices() {
  const statements = [
    `CREATE TABLE STAFF_TRUSTED_DEVICES (
       DEVICE_ID      NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       EMPLOYEE_ID    VARCHAR2(50) NOT NULL,
       SECRET_HASH    VARCHAR2(64) NOT NULL,
       TOKEN_VERSION  NUMBER DEFAULT 0 NOT NULL,
       CREATED_AT     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
       LAST_USED_AT   TIMESTAMP
     )`
  ];
  for (const sql of statements) {
    try {
      await withConnection(conn => conn.execute(sql, {}, { autoCommit: true }));
    } catch (e) {
      if (e.errorNum !== 955) console.error('[staff-trusted-devices] schema error:', e.message);
    }
  }
}
 
/* ---------------------------------------------------------
   STEP 1: Unpack the wallet (sent as base64 env var) to disk
   --------------------------------------------------------- */
const WALLET_DIR = path.join('/tmp', 'wallet');
 
function setupWallet() {
  if (fs.existsSync(WALLET_DIR)) return; // already unpacked (warm instance)
  const b64 = process.env.WALLET_ZIP_BASE64;
  if (!b64) {
    console.error('WALLET_ZIP_BASE64 environment variable is not set!');
    return;
  }
  fs.mkdirSync(WALLET_DIR, { recursive: true });
  const zipPath = path.join('/tmp', 'wallet.zip');
  fs.writeFileSync(zipPath, Buffer.from(b64, 'base64'));
  const zip = new AdmZip(zipPath);
  zip.extractAllTo(WALLET_DIR, true);
  console.log('Wallet unpacked to', WALLET_DIR);
}
setupWallet();
 
/* ---------------------------------------------------------
   STEP 2: Create a connection pool at startup
   --------------------------------------------------------- */
let pool;
async function initPool() {
  pool = await oracledb.createPool({
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    connectString: process.env.DB_CONNECT_STRING, // e.g. hallandatabase_high
    configDir: WALLET_DIR,
    walletLocation: WALLET_DIR,
    walletPassword: process.env.WALLET_PASSWORD,
    // Was poolMin:1/poolMax:4 with no statement caching — under a handful of
    // staff hitting the portal at once, every request past the 4th just queued
    // behind whichever query was running, and every query was reparsed from
    // scratch. Raising the ceiling and turning on stmtCacheSize (this app
    // reuses the same SQL text constantly — the search/location/replenishment
    // endpoints in particular — so Oracle can skip reparsing and reuse the
    // cached execution plan) are both safe, no-schema-change wins.
    poolMin: 2,
    poolMax: 15,
    poolIncrement: 1,
    poolTimeout: 60,       // seconds an idle extra connection is kept open before being closed
    queueTimeout: 15000,   // ms a request waits for a free connection before failing loudly instead of hanging
    stmtCacheSize: 40
  });
  console.log('Oracle connection pool created');
}
 
oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
// BLOB columns (currently only STOCK_IMAGES.IMAGEDATA, for Restaurant Order
// product photos) come back as a plain Buffer instead of a Lob stream —
// simpler to serve straight out to an <img> tag.
oracledb.fetchAsBuffer = [oracledb.BLOB];
 
async function withConnection(fn) {
  const conn = await pool.getConnection();
  try {
    return await fn(conn);
  } finally {
    await conn.close();
  }
}
 
function lower(rows) {
  // convert column names to lowercase to match frontend expectations
  return rows.map(r => {
    const out = {};
    for (const k in r) out[k.toLowerCase()] = r[k];
    return out;
  });
}

/* ---------------------------------------------------------
   OUTBOUND EMAIL (used by the Wholesale Pricing schedule below to send
   status updates once a scheduled CSV run finishes, since a scheduled
   run has nobody watching the screen the way a manual "Download CSV"
   click does).

   Sends over Brevo's HTTPS Transactional Email API (https://api.brevo.com)
   rather than raw SMTP. This is a deliberate choice, not a style
   preference: Render blocks ALL outbound SMTP traffic (ports 25/465/587)
   on free-tier services as of 26 Sep 2025 — that applies to Gmail, Brevo's
   own SMTP relay, or any other SMTP provider equally, so no SMTP
   host/port combination can ever work there. An HTTPS API call on port
   443 sidesteps that block entirely, since 443 is never restricted.
   nodemailer is no longer used for this — Node 18+ (see package.json
   "engines") has fetch() built in, so no extra dependency is needed.

   Configure via environment variables — nothing is hardcoded:
     BREVO_API_KEY   — from Brevo → Settings → SMTP & API → API Keys
     MAIL_FROM       — the "from" address (must be a verified sender in
                        Brevo — Settings → Senders, Domains & Dedicated IPs)
     MAIL_FROM_NAME  — optional display name, e.g. "Hallan Wholesale Pricing"
   If these aren't set, sendMail() logs a warning and resolves without
   throwing — a schedule still runs and updates its own status/history in
   the app, it just can't email out until Brevo is configured.
   --------------------------------------------------------- */
async function sendMail({ to, subject, text, html, from, fromName }) {
  const apiKey = process.env.BREVO_API_KEY;
  const fromEmail = from || process.env.MAIL_FROM;
  if (!apiKey || !fromEmail) {
    console.warn('sendMail skipped (BREVO_API_KEY / MAIL_FROM not configured):', subject, '->', to);
    return { sent: false, reason: 'BREVO_API_KEY / MAIL_FROM not configured' };
  }
  const recipients = (Array.isArray(to) ? to : [to]).map(email => ({ email }));
  const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'accept': 'application/json',
      'content-type': 'application/json',
      'api-key': apiKey
    },
    body: JSON.stringify({
      sender: { email: fromEmail, name: fromName || process.env.MAIL_FROM_NAME || 'Hallan Wholesale Pricing' },
      to: recipients,
      subject,
      textContent: text,
      htmlContent: html || `<p>${String(text || '').replace(/\n/g, '<br>')}</p>`
    })
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new Error(`Brevo API error ${resp.status}: ${body.slice(0, 500)}`);
  }
  return { sent: true };
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}
 
/* ---------------------------------------------------------
   Lenient search helpers: split into words, match any order,
   tolerate small spelling differences (e.g. "masoori" vs "masroori")
   --------------------------------------------------------- */
function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[m][n];
}
 
function wordFuzzyMatches(queryWord, nameWords) {
  // exact substring match (fast path) or small edit-distance match against any word in the name
  const qLower = queryWord.toLowerCase();
  const maxEdits = qLower.length <= 3 ? 0 : qLower.length <= 6 ? 1 : 2;
  for (const nw of nameWords) {
    if (nw.includes(qLower) || qLower.includes(nw)) return true;
    if (levenshtein(qLower, nw) <= maxEdits) return true;
  }
  return false;
}
 
function scoreMatch(query, name) {
  const queryWords = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const nameWords = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  let matchedCount = 0;
  let totalDistance = 0;
  for (const qw of queryWords) {
    // Previously: `if (!wordFuzzyMatches(...)) return null` — every single
    // query word had to fuzzy-match something in the name, or the product
    // was dropped from results entirely. That meant one extra/misphrased
    // word (a size, a brand qualifier, plural vs singular) hid the exact
    // product staff were looking for. Now: count how many words matched
    // instead of requiring all of them, and only drop items where NOTHING
    // in the query matched anything in the name.
    if (!wordFuzzyMatches(qw, nameWords)) continue;
    matchedCount++;
    let best = Infinity;
    for (const nw of nameWords) best = Math.min(best, levenshtein(qw, nw));
    totalDistance += best;
  }
  if (matchedCount === 0) return null; // nothing in the query matched anything in this name
  // Rank fully-matching names above partial ones, then by tightness of match.
  const unmatchedPenalty = (queryWords.length - matchedCount) * 5;
  return { matchedCount, distance: totalDistance + unmatchedPenalty };
}
 
 
 
/* ===========================================================
   PORTAL LOGIN + IP ALLOWLIST + PER-SECTION PERMISSIONS

   Replaces the old single shared "site password" (checked only in the
   browser, in index.html) with real per-person passcodes issued by an
   admin, checked here on the server, plus an IP allowlist (also
   server-side — a leaked passcode alone is no longer enough) and
   per-section (module) access so a given staff passcode can be limited
   to just the sections an admin ticks for them.

   Requires two new Oracle tables — run this once (e.g. via DBeaver):

     CREATE TABLE PORTAL_USERS (
       USER_ID        NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       NAME           VARCHAR2(100) NOT NULL,
       EMAIL          VARCHAR2(200) NOT NULL,               -- used for the 2FA code on every login
       PASSCODE_HASH  VARCHAR2(200) NOT NULL,
       ROLE           VARCHAR2(20) DEFAULT 'staff' NOT NULL, -- 'admin' or 'staff'
       MODULES        VARCHAR2(500),                          -- comma-separated module keys; ignored for admin (admin = everything)
       ACTIVE         NUMBER(1) DEFAULT 1 NOT NULL,
       CREATED_AT     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
     );

     CREATE TABLE PORTAL_ALLOWED_IPS (
       IP_ID       NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       IP_ADDRESS  VARCHAR2(45) NOT NULL,
       LABEL       VARCHAR2(100),
       ADDED_BY    VARCHAR2(100),
       CREATED_AT  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
     );

     -- Holds the one-time 2FA code between step 1 (username+passcode) and
     -- step 2 (code entry) of login. A user only ever has one *live* row —
     -- each new login attempt deletes any previous row for that user first.
     CREATE TABLE PORTAL_LOGIN_OTP (
       OTP_ID      NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       USER_ID     NUMBER NOT NULL,
       CODE_HASH   VARCHAR2(200) NOT NULL,
       EXPIRES_AT  TIMESTAMP NOT NULL,
       ATTEMPTS    NUMBER(2) DEFAULT 0 NOT NULL,
       CREATED_AT  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
     );

   ALREADY HAVE PORTAL_USERS WITHOUT AN EMAIL COLUMN? Run this once instead
   of recreating the table (fill in a real email per existing user
   afterwards — NAME here must match exactly):

     ALTER TABLE PORTAL_USERS ADD (EMAIL VARCHAR2(200));
     UPDATE PORTAL_USERS SET EMAIL = 'shyamanth@yourdomain.com' WHERE NAME = 'Shyamanth';
     COMMIT;
     ALTER TABLE PORTAL_USERS MODIFY (EMAIL NOT NULL);

   Create your own first admin row once these tables exist, e.g.:

     -- passcode here is a PLACEHOLDER — you must replace :hash with a real
     -- bcrypt hash (10 rounds) of your chosen passcode; easiest is to run
     -- `node -e "console.log(require('bcryptjs').hashSync('YOUR-PASSCODE',10))"`
     -- locally and paste the output in below.
     INSERT INTO PORTAL_USERS (NAME, EMAIL, PASSCODE_HASH, ROLE, MODULES, ACTIVE)
     VALUES ('Shyamanth', 'shyamanth@yourdomain.com', '<paste bcrypt hash here>', 'admin', NULL, 1);
     COMMIT;
   =========================================================== */

// The sections shown as tiles on the home screen. 'key' is what gets stored
// in PORTAL_USERS.MODULES and checked against on every API call; 'label' is
// only used to render checkboxes in Manage Users. Warehouse List, Retail
// List and Making List share one 'picking' key below because they share
// the same underlying /api/retail/* endpoints server-side — ticking
// "Picking Lists" grants all three together.
const PORTAL_MODULES = [
  { key: 'picking',       label: 'Picking Lists (Warehouse / Retail / Making)' },
  { key: 'wholesale',     label: 'Wholesale Pricing' },
  { key: 'location',      label: 'Location Management' },
  { key: 'replenishment', label: 'Shelf Replenishment' },
  { key: 'stockinfo',     label: 'Stock Info' },
  { key: 'supplier',      label: 'Suppliers (Supplier Orders / Credit Notes)' },
  { key: 'invoices',      label: 'Invoices' },
  { key: 'restaurant',    label: 'Restaurant Orders' },
  { key: 'whatsapp',      label: 'WhatsApp Broadcast' },
  { key: 'returns',       label: 'Returns' },
  { key: 'labels',        label: 'Label Printer' },
  { key: 'goodsin',       label: 'Goods In' }
];

// IPv4-mapped IPv6 addresses (::ffff:203.0.113.4) show up when Node's under
// certain proxy configs — strip the prefix so what's stored/compared/shown
// to the admin is the plain IPv4 form they'd expect from "what's my IP".
//
// req.ip alone isn't reliable here: Express's "trust proxy" setting only
// trusts a fixed number of hops, and Render's proxy chain can be longer
// than that. X-Forwarded-For is read directly. The first (leftmost) entry
// is the visitor address this allow-list was built with. A later change
// took the last entry instead, which is Render's own 10.x hop — those
// random addresses are not the shop network.
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const raw = forwarded ? forwarded.split(',')[0].trim() : (req.ip || '');
  return String(raw).replace(/^::ffff:/, '');
}

// Which route this request belongs to, for the per-section permission
// check. Returns null for routes that aren't tied to a specific home-screen
// section (e.g. the /api/portal/* self-service endpoints) — those are only
// gated by login, not by module.
function resolvePortalModule(req) {
  const p = req.path;
  // Goods In home section. This prefix is /api/goodsin/, not /api/goods-in/
  // (scan goods), which stays on picking further down.
  if (p.startsWith('/api/goodsin/')) return 'goodsin';
  if (p.startsWith('/api/wholesale/')) return 'wholesale';
  if (p.startsWith('/api/location/')) return p.includes('/replenishment') ? 'replenishment' : 'location';
  if (p.startsWith('/api/stock/') || p.startsWith('/api/stock-images/')) return 'stockinfo';
  if (p.startsWith('/api/suppliers/') || p.startsWith('/api/supplier-orders/')) return 'supplier';
  if (p.startsWith('/api/invoices/')) return 'invoices';
  if (p.startsWith('/api/restaurant/')) return 'restaurant';
  if (p.startsWith('/api/whatsapp/')) return 'whatsapp';
  if (p.startsWith('/api/returns/')) return 'returns';
  if (p.startsWith('/api/labels')) return 'labels';
  if (p.startsWith('/api/retail/') || p.startsWith('/api/categories') || p.startsWith('/api/items')
    || p.startsWith('/api/goods-in/') || p.startsWith('/api/departments/margins')
    || p.startsWith('/api/vector-import/')) return 'picking';
  return null;
}

// A few screens call a route that was filed under a different section.
// Those paths accept the original section and the section that draws the
// screen. Everything else stays on resolvePortalModule. Location edits are
// not in this list: shelf replenishment can read zones and shelves only.
function extraPortalModules(req) {
  const method = req.method;
  const p = String(req.path || '').replace(/\/+$/, '');
  if (method === 'GET' && (p === '/api/location/zones' || /^\/api\/location\/zones\/[^/]+\/shelves$/.test(p))) {
    return ['location', 'replenishment'];
  }
  if (method === 'GET' && p === '/api/stock/search') {
    return ['stockinfo', 'picking', 'location', 'returns', 'invoices', 'labels', 'goodsin'];
  }
  if (method === 'GET' && /^\/api\/stock\/barcode\/[^/]+$/.test(p)) {
    return ['stockinfo', 'picking', 'location', 'labels'];
  }
  if (method === 'GET' && p === '/api/stock/item') return ['stockinfo', 'picking'];
  if (method === 'GET' && /^\/api\/stock\/[^/]+\/retail-price$/.test(p)) return ['stockinfo', 'returns'];
  if (method === 'GET' && /^\/api\/stock\/[^/]+\/label-info$/.test(p)) return ['stockinfo', 'labels'];
  if (method === 'PUT' && (p === '/api/stock/level-overrides/bulk' || /^\/api\/stock\/[^/]+\/level-override$/.test(p))) {
    return ['stockinfo', 'supplier'];
  }
  if (method === 'GET' && p === '/api/suppliers/search') return ['supplier', 'invoices', 'returns'];
  if (method === 'GET' && p === '/api/departments/margins') return ['picking', 'invoices', 'goodsin'];
  if (method === 'PUT' && p === '/api/departments/margins') return ['picking', 'invoices'];
  if (p.startsWith('/api/vector-import/')) {
    if (method === 'POST' && p === '/api/vector-import/queue') return ['picking', 'goodsin'];
    if (method === 'GET' && /^\/api\/vector-import\/[^/]+\/status$/.test(p)) return ['picking', 'goodsin'];
  }
  if (p.startsWith('/api/goods-in/')) {
    if (method === 'GET' && p === '/api/goods-in/expiry-list') return ['picking', 'invoices', 'stockinfo'];
    if (method === 'POST' && p === '/api/goods-in/quick-add') return ['picking', 'invoices', 'stockinfo'];
    if (method === 'DELETE' && /^\/api\/goods-in\/items\/[^/]+$/.test(p)) return ['picking', 'invoices', 'stockinfo'];
    return ['picking', 'invoices', 'goodsin'];
  }
  return null;
}

function portalModulesForRequest(req) {
  const extra = extraPortalModules(req);
  if (extra) return extra;
  const one = resolvePortalModule(req);
  return one ? [one] : null;
}

// Routes that must stay completely outside the new login+IP gate:
//  - /health: Render's own uptime check, must always respond
//  - /api/portal/login: you can't require login to reach the login endpoint
//  - /api/staff/*, /api/management/*: separate existing login systems (HR
//    portal, management checklist) — untouched by this change
//  - the few endpoints already called by unattended scripts on shop/till
//    PCs (the XML order puller, the Vector import poller) rather than by
//    a browser — they carry no staff login token and can't be made to
function isPortalFullyExempt(req) {
  if (req.path === '/health') return true;
  if (req.path === '/api/portal/login') return true;
  if (req.path === '/api/portal/login/verify') return true;
  if (req.path.startsWith('/api/staff/')) return true;
  if (req.path.startsWith('/api/management/')) return true;
  // Restaurant customer flow: customers sign in with their own passcode and
  // carry a separate 'restaurant' JWT, which the portal (staff) auth below
  // would reject as the wrong token type -> instant "Session expired".
  // These routes are protected by restaurantAuthMiddleware instead. The
  // admin routes (/api/restaurant/admin/*) are NOT exempt and stay behind
  // the normal staff login.
  if (req.path === '/api/restaurant/login') return true;
  if (req.path.startsWith('/api/restaurant/order/')) return true;
  // Product photos are used as plain <img src> (no Authorization header possible)
  if (req.method === 'GET' && /^\/api\/stock-images\/[^/]+$/.test(req.path)) return true;
  if (req.path === '/api/restaurant/orders/pending-xml') return true;
  if (/^\/api\/restaurant\/orders\/[^/]+\/mark-exported$/.test(req.path)) return true;
  if (req.path === '/api/vector-import/next') return true;
  if (req.method === 'POST' && /^\/api\/vector-import\/[^/]+\/status$/.test(req.path)) return true;
  if (req.method === 'POST' && /^\/api\/retail\/lists\/[^/]+\/track-time$/.test(req.path)) return true;
  // Meta calls this directly (GET to verify, POST for webhook events) — it
  // can't carry a portal login token, so it must bypass auth/IP/module
  // checks entirely, same as the other machine-to-machine endpoints above.
  if (req.path === '/api/whatsapp/webhook') return true;
  // Public PDF library links (used as WhatsApp template "Visit Website"
  // button URLs) — Meta's servers and customers' phones fetch these
  // directly with no portal login of any kind, so this must bypass
  // auth/IP/module checks the same way the webhook does above. Note this
  // ONLY matches the '/file/<name>' serve path (GET) — the sibling
  // upload/list/delete routes under '/api/wholesale/flyer/pdfs' deliberately
  // do NOT match this and stay behind the normal staff login below.
  if (req.method === 'GET' && /^\/api\/wholesale\/flyer\/pdfs\/file\/[^/]+$/.test(req.path)) return true;
  // Hallan-WooSync on the shop PC. Exact paths only. Each handler checks WOO_SYNC_KEY.
  if (req.path === '/api/internal/woo/website-photo') return true;
  if (req.method === 'GET' && /^\/api\/internal\/woo\/content-image\/[^/]+$/.test(req.path)) return true;
  if (req.path === '/api/internal/drive/migrate') return true;
  if (req.path === '/api/internal/photos/mirror') return true;
  if (req.path === '/api/internal/photos/file') return true;
  if (req.path === '/api/internal/photos/mirrored') return true;
  if (req.path === '/api/internal/photos/needed') return true;
  if (req.path === '/api/internal/photos/provide') return true;
  return false;
}
// The portal's own self-service endpoints (see who am I, see my IP, and —
// admin only — manage the allowlist/users). These require a valid login
// but deliberately skip the IP-allowlist and module checks below them,
// otherwise an admin logging in from a brand-new network could never
// reach the "add my IP" screen to fix that.
function isPortalSelfServiceRoute(req) {
  return req.path.startsWith('/api/portal/') && req.path !== '/api/portal/login';
}

async function portalAuthMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not signed in', portalAuthRequired: true });
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
    if (payload.type !== 'portal') throw new Error('wrong token type');
  } catch (e) {
    return res.status(401).json({ error: 'Session expired — please sign in again', portalAuthRequired: true });
  }
  if (!tokenIsFresh(payload, PORTAL_SESSION_MAX_AGE_SEC)) {
    return res.status(401).json({ error: 'Session expired — please sign in again', portalAuthRequired: true });
  }
  try {
    const userResult = await withConnection(conn => conn.execute(
      `SELECT USER_ID, NAME, ROLE, MODULES, ACTIVE, NVL(TOKEN_VERSION, 0) AS TOKEN_VERSION
         FROM PORTAL_USERS WHERE USER_ID = :userId`,
      { userId: payload.userId }
    ));
    const user = lower(userResult.rows)[0];
    if (!user || Number(user.active) !== 1) {
      return res.status(401).json({ error: 'Session expired — please sign in again', portalAuthRequired: true });
    }
    if (Number(user.token_version) !== Number(payload.tv || 0)) {
      return res.status(401).json({ error: 'Session expired — please sign in again', portalAuthRequired: true });
    }
    req.portalUser = {
      type: 'portal',
      userId: user.user_id,
      name: user.name,
      role: user.role,
      modules: splitModules(user.modules),
      tv: Number(user.token_version)
    };
    next();
  } catch (e) {
    console.error('portalAuthMiddleware error', e);
    return res.status(500).json({ error: 'Could not check this session' });
  }
}

// portalIpGate runs on almost every /api/* request (see app.use below), and
// until now it ran a fresh PORTAL_ALLOWED_IPS query — a full pool checkout —
// on every single one of them, on top of whatever query the actual route
// handler needed. Under real concurrent staff usage that doubles DB
// connection pressure across the whole portal, which is exactly the kind
// of thing that tips a busy pool into NJS-040 (connection request timeout)
// even though poolMax (15) would otherwise be enough for the handlers
// alone. The allowed-IP list only ever changes when an admin adds/removes
// one via the endpoints below, so it's cached in memory and only re-read
// from Oracle every ALLOWED_IPS_CACHE_MS, or immediately after an admin
// change (see invalidateAllowedIpsCache calls below) — same access rules,
// far fewer round trips.
const ALLOWED_IPS_CACHE_MS = 30 * 1000;
let allowedIpsCache = { set: null, at: 0 };
function invalidateAllowedIpsCache() {
  allowedIpsCache = { set: null, at: 0 };
}
async function getAllowedIpsSet() {
  const now = Date.now();
  if (allowedIpsCache.set && (now - allowedIpsCache.at) < ALLOWED_IPS_CACHE_MS) {
    return allowedIpsCache.set;
  }
  const result = await withConnection(conn => conn.execute(`SELECT IP_ADDRESS FROM PORTAL_ALLOWED_IPS`));
  const set = new Set(lower(result.rows).map(r => r.ip_address));
  allowedIpsCache = { set, at: now };
  return set;
}
async function isIpAllowed(ip) {
  const set = await getAllowedIpsSet();
  return set.has(ip);
}

async function portalIpGate(req, res, next) {
  try {
    const ip = getClientIp(req);
    const allowed = await isIpAllowed(ip);
    if (allowed) return next();
    if (req.portalUser && req.portalUser.role === 'admin') {
      // Admins get told their IP so the frontend can offer "add this
      // network" instead of just a dead end.
      return res.status(403).json({ error: 'This network is not on the allowed list yet.', ipNotAllowed: true, yourIp: ip });
    }
    return res.status(403).json({ error: 'This portal cannot be used from this network. Ask an admin to add it.', ipNotAllowed: true });
  } catch (e) {
    console.error('portalIpGate error', e);
    return res.status(500).json({ error: 'Could not verify network access' });
  }
}

function portalModuleGate(req, res, next) {
  const mods = portalModulesForRequest(req);
  if (!mods || !mods.length) return next(); // not tied to a specific section
  if (req.portalUser.role === 'admin') return next();
  const modules = req.portalUser.modules || [];
  if (mods.some(mod => modules.includes(mod))) return next();
  return res.status(403).json({ error: 'You do not have access to this section.' });
}

function requirePortalAdmin(req, res, next) {
  if (!req.portalUser || req.portalUser.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
}

// Applied to every /api/* request, in order: logged in? -> on an allowed
// network (unless self-service or admin fixing that right now)? -> allowed
// to see this section (unless self-service)?
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/') || isPortalFullyExempt(req)) return next();
  return portalAuthMiddleware(req, res, next);
});
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/') || isPortalFullyExempt(req) || isPortalSelfServiceRoute(req)) return next();
  return portalIpGate(req, res, next);
});
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/') || isPortalFullyExempt(req) || isPortalSelfServiceRoute(req)) return next();
  return portalModuleGate(req, res, next);
});

// A shared wholesale or Manage-Customers password is not a session. Verify
// mints a 15-minute grant for that portal user, and every price or customer
// record request has to present it again.
const SENSITIVE_GRANT_TTL = '15m';
const SHARED_PASSWORD_MIN_LENGTH = 8;

function signSensitiveGrant(kind, userId) {
  return jwt.sign({ type: kind, userId }, JWT_SECRET, { expiresIn: SENSITIVE_GRANT_TTL });
}

function sensitiveGrantKind(req) {
  const p = req.path;
  if (p.startsWith('/api/wholesale/auth/')) return null;
  if (p === '/api/wholesale/pricing' || p.startsWith('/api/wholesale/price-lock') || p.startsWith('/api/wholesale/price-changes')) {
    return 'wholesale-grant';
  }
  if (p.startsWith('/api/restaurant/admin/auth/')) return null;
  if (p.startsWith('/api/restaurant/admin/customers')) return 'restaurant-admin-grant';
  return null;
}

function requireSensitiveGrant(req, res, next) {
  const kind = sensitiveGrantKind(req);
  if (!kind) return next();
  const headerName = kind === 'wholesale-grant' ? 'x-wholesale-grant' : 'x-restaurant-admin-grant';
  try {
    const payload = jwt.verify(String(req.headers[headerName] || ''), JWT_SECRET);
    if (payload.type !== kind) throw new Error('wrong grant');
    if (!req.portalUser || String(payload.userId) !== String(req.portalUser.userId)) throw new Error('wrong user');
    next();
  } catch (e) {
    return res.status(403).json({ error: 'Enter the password again.', grantRequired: true });
  }
}

app.use((req, res, next) => {
  if (!req.path.startsWith('/api/') || isPortalFullyExempt(req)) return next();
  return requireSensitiveGrant(req, res, next);
});

// ---- Login, step 1: { name, passcode } -> emails a 6-digit code.
// The passcode alone is not a token. A browser that is not remembered
// still needs the emailed code. A browser that already chose "remember
// this device" may also send that device secret; when it matches, this
// step returns the portal JWT and does not send a new email. ----
const OTP_TTL_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;

function generateOtpCode() {
  // 6 digits, zero-padded (e.g. "042613"), via crypto for unpredictability.
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function presentedPortalDevice(body) {
  const deviceId = Number(body && body.deviceId);
  const deviceSecret = String((body && body.deviceSecret) || '');
  if (!Number.isInteger(deviceId) || deviceId <= 0 || !deviceSecret) return null;
  return { deviceId, deviceSecret };
}

function presentedSkipEmailDevice(body) {
  const deviceId = Number(body && body.skipDeviceId);
  const deviceSecret = String((body && body.skipDeviceSecret) || '');
  if (!Number.isInteger(deviceId) || deviceId <= 0 || !deviceSecret) return null;
  return { deviceId, deviceSecret };
}

function hashDeviceSecret(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest('hex');
}

function deviceSecretMatches(storedHash, presented) {
  const a = Buffer.from(String(storedHash || ''), 'hex');
  const b = Buffer.from(hashDeviceSecret(presented), 'hex');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function portalSessionPayload(matched, req) {
  const modules = splitModules(matched.modules);
  const token = jwt.sign(
    { type: 'portal', userId: matched.user_id, name: matched.name, role: matched.role, modules, tv: Number(matched.token_version || 0) },
    JWT_SECRET,
    { expiresIn: PORTAL_TOKEN_TTL }
  );
  const yourIp = getClientIp(req);
  const ipAllowed = await isIpAllowed(yourIp);
  return { token, name: matched.name, role: matched.role, modules, ipAllowed, yourIp };
}

// True only when this secret was issued for this user and the passcode
// has not changed since. A miss falls through to the email code.
async function consumeTrustedPortalDevice(matched, device) {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT DEVICE_ID, SECRET_HASH, NVL(TOKEN_VERSION, 0) AS TOKEN_VERSION
         FROM PORTAL_TRUSTED_DEVICES
        WHERE DEVICE_ID = :deviceId AND USER_ID = :userId`,
      { deviceId: device.deviceId, userId: matched.user_id }
    ));
    const row = lower(result.rows)[0];
    if (!row) return false;
    if (Number(row.token_version) !== Number(matched.token_version || 0)) return false;
    if (!deviceSecretMatches(row.secret_hash, device.deviceSecret)) return false;
    await withConnection(conn => conn.execute(
      `UPDATE PORTAL_TRUSTED_DEVICES SET LAST_USED_AT = CURRENT_TIMESTAMP WHERE DEVICE_ID = :deviceId`,
      { deviceId: row.device_id },
      { autoCommit: true }
    ));
    return true;
  } catch (e) {
    console.error('trusted device check failed', e);
    return false;
  }
}

// True only when this browser holds a skip-email secret an admin issued.
// A miss falls through to the per-user device check's email code.
// Returns null on a database error so a blip does not look like a revoked secret.
async function consumeSkipEmailDevice(device) {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT DEVICE_ID, SECRET_HASH FROM PORTAL_SKIP_EMAIL_DEVICES WHERE DEVICE_ID = :deviceId`,
      { deviceId: device.deviceId }
    ));
    const row = lower(result.rows)[0];
    if (!row) return false;
    if (!deviceSecretMatches(row.secret_hash, device.deviceSecret)) return false;
    await withConnection(conn => conn.execute(
      `UPDATE PORTAL_SKIP_EMAIL_DEVICES SET LAST_USED_AT = CURRENT_TIMESTAMP WHERE DEVICE_ID = :deviceId`,
      { deviceId: row.device_id },
      { autoCommit: true }
    ));
    return true;
  } catch (e) {
    console.error('skip-email device check failed', e);
    return null;
  }
}

app.post('/api/portal/login', async (req, res) => {
  const { name, passcode } = req.body || {};
  const enteredName = String(name || '').trim();
  const enteredPasscode = String(passcode || '').trim();
  if (!enteredName || !enteredPasscode) return res.status(400).json({ error: 'Enter your username or email and passcode' });
  try {
    // The name on the account is the normal login. The email shown on
    // Manage Users is accepted only when one active account has it.
    // Management and Shop share info@hallan.co.uk, so that address matches
    // nobody and those two still sign in with their usernames.
    const byEmail = enteredName.includes('@');
    const result = await withConnection(conn => conn.execute(
      byEmail
        ? `SELECT USER_ID, NAME, EMAIL, PASSCODE_HASH, ROLE, MODULES, NVL(TOKEN_VERSION, 0) AS TOKEN_VERSION
             FROM PORTAL_USERS
            WHERE ACTIVE = 1 AND UPPER(EMAIL) = UPPER(:name)`
        : `SELECT USER_ID, NAME, EMAIL, PASSCODE_HASH, ROLE, MODULES, NVL(TOKEN_VERSION, 0) AS TOKEN_VERSION
             FROM PORTAL_USERS
            WHERE ACTIVE = 1 AND UPPER(NAME) = UPPER(:name)`,
      { name: enteredName }
    ));
    const users = lower(result.rows);
    if (byEmail && users.length !== 1) return res.status(401).json({ error: 'Username or passcode not recognised' });
    // Username is looked up first (not scanned like the old passcode-only
    // flow), then the passcode is checked only against that one user —
    // matches how a normal username+password login behaves.
    const matched = users[0];
    let passcodeOk = false;
    if (matched && matched.passcode_hash) {
      try { passcodeOk = await bcrypt.compare(enteredPasscode, String(matched.passcode_hash)); }
      catch (compareErr) { passcodeOk = false; }
    }
    if (!matched || !passcodeOk) return res.status(401).json({ error: 'Username or passcode not recognised' });
    if (!matched.email) return res.status(500).json({ error: 'No email on file for this account — ask an admin to add one before you can sign in' });

    const device = presentedPortalDevice(req.body);
    if (device && await consumeTrustedPortalDevice(matched, device)) {
      return res.json(await portalSessionPayload(matched, req));
    }

    // Device-wide skip from Manage Users. The passcode already matched.
    // A wrong or missing secret falls through to the emailed code.
    let skipRejected = false;
    const skipDevice = presentedSkipEmailDevice(req.body);
    if (skipDevice) {
      const skipOk = await consumeSkipEmailDevice(skipDevice);
      if (skipOk === true) return res.json(await portalSessionPayload(matched, req));
      if (skipOk === false) skipRejected = true;
    }

    const code = generateOtpCode();
    const codeHash = await bcrypt.hash(code, 10);
    // BUG FIX: this DELETE was missing { autoCommit: true }. withConnection()
    // closes the connection right after the query runs, and a pooled
    // connection release implicitly rolls back any uncommitted transaction —
    // so this delete of the user's old OTP row was never actually
    // persisted. Old rows piled up in PORTAL_LOGIN_OTP on every login
    // attempt instead of being cleared, and the verify step below could
    // then match against a stale row instead of the one just emailed.
    // That's what was producing "Incorrect code" even for a correct code.
    await withConnection(conn => conn.execute(
      `DELETE FROM PORTAL_LOGIN_OTP WHERE USER_ID = :userId`, { userId: matched.user_id },
      { autoCommit: true }
    ));
    await withConnection(conn => conn.execute(
      `INSERT INTO PORTAL_LOGIN_OTP (USER_ID, CODE_HASH, EXPIRES_AT)
       VALUES (:userId, :codeHash, CURRENT_TIMESTAMP + INTERVAL '${OTP_TTL_MINUTES}' MINUTE)`,
      { userId: matched.user_id, codeHash },
      { autoCommit: true }
    ));
    let mailed = null;
    let mailErr = null;
    try {
      mailed = await sendMail({
        to: matched.email,
        subject: 'Hallan Portal — your sign-in code',
        text: `Your sign-in code is ${code}. It expires in ${OTP_TTL_MINUTES} minutes. If this wasn't you, ignore this email.`
      });
    } catch (err) {
      mailErr = err;
    }
    // sendMail resolves without throwing when Brevo is not configured.
    // That used to tell the person a code was on the way when nothing was sent.
    if (mailErr || !mailed || mailed.sent === false) {
      console.error('portal OTP email failed', mailErr || (mailed && mailed.reason));
      await withConnection(conn => conn.execute(
        `DELETE FROM PORTAL_LOGIN_OTP WHERE USER_ID = :userId`, { userId: matched.user_id },
        { autoCommit: true }
      ));
      return res.status(500).json({ error: "Couldn't send the code email — check BREVO_API_KEY/MAIL_FROM, or try again" });
    }
    // Deliberately no token yet, and the name isn't echoed back beyond
    // what the user already typed — step 2 needs userId, which is safe
    // to hand back since it's meaningless without the emailed code too.
    res.json({ requiresOtp: true, userId: matched.user_id, skipRejected });
  } catch (e) {
    console.error('portal login error', e);
    res.status(500).json({ error: 'Login failed, please try again' });
  }
});

// ---- Login, step 2: { userId, code } -> JWT. ----
app.post('/api/portal/login/verify', async (req, res) => {
  const { userId, code } = req.body || {};
  const enteredCode = String(code || '').trim();
  if (!userId || !enteredCode) return res.status(400).json({ error: 'Enter the code from your email' });
  try {
    // Defensive ordering: even after the autoCommit fix above, any rows left
    // over from before this fix shipped (or a rare concurrent-login race)
    // should never win over the code that was actually just emailed — so
    // always take the newest row (highest OTP_ID) and discard the rest.
    const otpResult = await withConnection(conn => conn.execute(
      `SELECT OTP_ID, CODE_HASH, EXPIRES_AT, ATTEMPTS FROM PORTAL_LOGIN_OTP WHERE USER_ID = :userId ORDER BY OTP_ID DESC`,
      { userId }
    ));
    const otpRows = lower(otpResult.rows);
    const otp = otpRows[0];
    if (!otp) return res.status(401).json({ error: 'No code pending — please sign in again' });
    if (otpRows.length > 1) {
      // Clean up stale duplicates so they can't interfere with a future login.
      await withConnection(conn => conn.execute(
        `DELETE FROM PORTAL_LOGIN_OTP WHERE USER_ID = :userId AND OTP_ID != :keepId`,
        { userId, keepId: otp.otp_id },
        { autoCommit: true }
      ));
    }
    if (new Date(otp.expires_at).getTime() < Date.now()) {
      await withConnection(conn => conn.execute(`DELETE FROM PORTAL_LOGIN_OTP WHERE OTP_ID = :id`, { id: otp.otp_id }, { autoCommit: true }));
      return res.status(401).json({ error: 'Code expired — please sign in again' });
    }
    if (otp.attempts >= OTP_MAX_ATTEMPTS) {
      await withConnection(conn => conn.execute(`DELETE FROM PORTAL_LOGIN_OTP WHERE OTP_ID = :id`, { id: otp.otp_id }, { autoCommit: true }));
      return res.status(401).json({ error: 'Too many attempts — please sign in again' });
    }
    const codeOk = await bcrypt.compare(enteredCode, otp.code_hash);
    if (!codeOk) {
      await withConnection(conn => conn.execute(
        `UPDATE PORTAL_LOGIN_OTP SET ATTEMPTS = ATTEMPTS + 1 WHERE OTP_ID = :id`, { id: otp.otp_id }, { autoCommit: true }
      ));
      return res.status(401).json({ error: 'Incorrect code' });
    }

    const userResult = await withConnection(conn => conn.execute(
      `SELECT USER_ID, NAME, ROLE, MODULES, NVL(TOKEN_VERSION, 0) AS TOKEN_VERSION
         FROM PORTAL_USERS WHERE USER_ID = :userId AND ACTIVE = 1`, { userId }
    ));
    const matched = lower(userResult.rows)[0];
    if (!matched) return res.status(401).json({ error: 'Account no longer active' });

    await withConnection(conn => conn.execute(`DELETE FROM PORTAL_LOGIN_OTP WHERE OTP_ID = :id`, { id: otp.otp_id }, { autoCommit: true }));

    res.json(await portalSessionPayload(matched, req));
  } catch (e) {
    console.error('portal login verify error', e);
    res.status(500).json({ error: 'Verification failed, please try again' });
  }
});

// Issued only after a portal session exists, which itself exists only after
// an emailed code (or a device secret that was issued after one). The raw
// secret is returned once. The table keeps the SHA-256 hash.
app.post('/api/portal/devices/remember', async (req, res) => {
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO PORTAL_TRUSTED_DEVICES (USER_ID, SECRET_HASH, TOKEN_VERSION)
       VALUES (:userId, :secretHash, :tv)
       RETURNING DEVICE_ID INTO :deviceId`,
      {
        userId: req.portalUser.userId,
        secretHash: hashDeviceSecret(secret),
        tv: Number(req.portalUser.tv || 0),
        deviceId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
      },
      { autoCommit: true }
    ));
    res.json({ deviceId: result.outBinds.deviceId[0], deviceSecret: secret });
  } catch (e) {
    console.error('portal remember device error', e);
    res.status(500).json({ error: 'Could not remember this device' });
  }
});

// Admin-only. Issues a secret that lets every portal user on this browser
// skip the emailed code. The passcode is still required at login. The raw
// secret is returned once. The table keeps the SHA-256 hash.
app.post('/api/portal/devices/skip-email', requirePortalAdmin, async (req, res) => {
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO PORTAL_SKIP_EMAIL_DEVICES (SECRET_HASH, CREATED_BY)
       VALUES (:secretHash, :createdBy)
       RETURNING DEVICE_ID INTO :deviceId`,
      {
        secretHash: hashDeviceSecret(secret),
        createdBy: req.portalUser.userId,
        deviceId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
      },
      { autoCommit: true }
    ));
    res.json({ deviceId: result.outBinds.deviceId[0], deviceSecret: secret });
  } catch (e) {
    console.error('portal skip-email device error', e);
    res.status(500).json({ error: 'Could not skip email verification on this device' });
  }
});

// Deletes this browser's skip row only when the secret matches. A missing
// row is already off. A wrong secret does not delete anything.
app.post('/api/portal/devices/skip-email/revoke', requirePortalAdmin, async (req, res) => {
  const device = presentedSkipEmailDevice(req.body);
  if (!device) return res.json({ ok: true });
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT DEVICE_ID, SECRET_HASH FROM PORTAL_SKIP_EMAIL_DEVICES WHERE DEVICE_ID = :deviceId`,
      { deviceId: device.deviceId }
    ));
    const row = lower(result.rows)[0];
    if (!row) return res.json({ ok: true });
    if (!deviceSecretMatches(row.secret_hash, device.deviceSecret)) {
      return res.status(403).json({ error: 'This device secret does not match' });
    }
    await withConnection(conn => conn.execute(
      `DELETE FROM PORTAL_SKIP_EMAIL_DEVICES WHERE DEVICE_ID = :deviceId`,
      { deviceId: row.device_id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error('portal skip-email revoke error', e);
    res.status(500).json({ error: 'Could not turn email verification back on for this device' });
  }
});

app.get('/api/portal/me', (req, res) => {
  res.json({ name: req.portalUser.name, role: req.portalUser.role, modules: req.portalUser.modules || [] });
});

// Lets the frontend show "your current IP is X" without relying on an
// external "what's my IP" site — this is the actual IP the server sees,
// which is the one that matters for the allowlist.
app.get('/api/portal/my-ip', (req, res) => {
  res.json({ ip: getClientIp(req) });
});

app.get('/api/portal/modules', requirePortalAdmin, (req, res) => {
  res.json({ modules: PORTAL_MODULES });
});

// ---- Allowed IPs: admin only ----
app.get('/api/portal/allowed-ips', requirePortalAdmin, async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT IP_ID, IP_ADDRESS, LABEL, ADDED_BY, CREATED_AT FROM PORTAL_ALLOWED_IPS ORDER BY CREATED_AT DESC`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.post('/api/portal/allowed-ips', requirePortalAdmin, async (req, res) => {
  const ip = String((req.body || {}).ip_address || '').trim();
  const label = String((req.body || {}).label || '').trim() || null;
  if (!ip) return res.status(400).json({ error: 'ip_address is required' });
  try {
    const existing = await withConnection(conn => conn.execute(
      `SELECT 1 FROM PORTAL_ALLOWED_IPS WHERE IP_ADDRESS = :ip`, { ip }
    ));
    if (existing.rows.length) return res.status(409).json({ error: 'That IP is already on the list' });
    await withConnection(conn => conn.execute(
      `INSERT INTO PORTAL_ALLOWED_IPS (IP_ADDRESS, LABEL, ADDED_BY) VALUES (:ip, :label, :addedBy)`,
      { ip, label, addedBy: req.portalUser.name },
      { autoCommit: true }
    ));
    invalidateAllowedIpsCache();
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.delete('/api/portal/allowed-ips/:id', requirePortalAdmin, async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM PORTAL_ALLOWED_IPS WHERE IP_ID = :id`,
      { id: req.params.id }, { autoCommit: true }
    ));
    invalidateAllowedIpsCache();
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Users: admin only ----
app.get('/api/portal/users', requirePortalAdmin, async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT USER_ID, NAME, EMAIL, ROLE, MODULES, ACTIVE, CREATED_AT FROM PORTAL_USERS ORDER BY NAME`
    ));
    res.json({ items: lower(result.rows).map(u => ({ ...u, modules: (u.modules || '').split(',').map(s => s.trim()).filter(Boolean) })) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.post('/api/portal/users', requirePortalAdmin, async (req, res) => {
  const { name, email, passcode, role, modules } = req.body || {};
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim();
  const cleanPasscode = String(passcode || '').trim();
  if (!cleanName || !cleanEmail || !cleanPasscode) return res.status(400).json({ error: 'name, email and passcode are required' });
  if (!isValidEmail(cleanEmail)) return res.status(400).json({ error: 'Enter a valid email address' });
  if (cleanPasscode.length < 4) return res.status(400).json({ error: 'Passcode should be at least 4 characters' });
  const cleanRole = role === 'admin' ? 'admin' : 'staff';
  const modulesStr = Array.isArray(modules) ? modules.filter(Boolean).join(',') : '';
  try {
    const hash = await bcrypt.hash(cleanPasscode, 10);
    await withConnection(conn => conn.execute(
      `INSERT INTO PORTAL_USERS (NAME, EMAIL, PASSCODE_HASH, ROLE, MODULES, ACTIVE) VALUES (:name, :email, :hash, :role, :modules, 1)`,
      { name: cleanName, email: cleanEmail, hash, role: cleanRole, modules: modulesStr },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.patch('/api/portal/users/:id', requirePortalAdmin, async (req, res) => {
  const { name, email, passcode, role, modules, active } = req.body || {};
  const sets = [];
  const binds = { id: req.params.id };
  if (name && String(name).trim()) { sets.push('NAME = :name'); binds.name = String(name).trim(); }
  if (email !== undefined) {
    const cleanEmail = String(email || '').trim();
    if (!isValidEmail(cleanEmail)) return res.status(400).json({ error: 'Enter a valid email address' });
    sets.push('EMAIL = :email'); binds.email = cleanEmail;
  }
  if (role) { sets.push('ROLE = :role'); binds.role = role === 'admin' ? 'admin' : 'staff'; }
  if (Array.isArray(modules)) { sets.push('MODULES = :modules'); binds.modules = modules.filter(Boolean).join(','); }
  if (typeof active === 'boolean') { sets.push('ACTIVE = :active'); binds.active = active ? 1 : 0; }
  if (passcode && String(passcode).trim()) {
    if (String(passcode).trim().length < 4) return res.status(400).json({ error: 'Passcode should be at least 4 characters' });
    binds.hash = await bcrypt.hash(String(passcode).trim(), 10);
    sets.push('PASSCODE_HASH = :hash');
  }
  if ((passcode && String(passcode).trim()) || active === false) {
    sets.push('TOKEN_VERSION = NVL(TOKEN_VERSION, 0) + 1');
  }
  if (sets.length === 0) return res.status(400).json({ error: 'Nothing to update' });
  try {
    await withConnection(conn => conn.execute(
      `UPDATE PORTAL_USERS SET ${sets.join(', ')} WHERE USER_ID = :id`,
      binds, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.delete('/api/portal/users/:id', requirePortalAdmin, async (req, res) => {
  if (String(req.params.id) === String(req.portalUser.userId)) {
    return res.status(400).json({ error: "You can't delete your own account while signed in as it" });
  }
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM PORTAL_USERS WHERE USER_ID = :id`,
      { id: req.params.id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.get('/health', (req, res) => res.json({ status: 'ok' }));
 
// ---- Stock search (autocomplete) — lenient: matches words in any order, tolerates small typos ----
app.get('/api/stock/search', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ items: [] });
  try {
    // Pull a broad candidate set, ranked by how many query words each row matches,
    // so common words (like "10kg" or "atta") don't crowd out the actual target
    // before our precise fuzzy-matching step gets to see it.
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const binds = {};
    const matchExprs = words.map((w, i) => {
      binds['w' + i] = w;
      return `CASE WHEN UPPER(NAME) LIKE '%' || UPPER(:w${i}) || '%' THEN 1 ELSE 0 END`;
    });
    const orClauses = words.map((w, i) => `UPPER(NAME) LIKE '%' || UPPER(:w${i}) || '%'`).join(' OR ');
    const matchCountExpr = matchExprs.join(' + ');
 
    const result = await withConnection(conn => conn.execute(
      `SELECT STOCKID, NAME, QUANTITY, REORDERLEVEL, MAXSTOCKLEVEL, DEPTID
       FROM (
         SELECT STOCKID, NAME, QUANTITY, REORDERLEVEL, MAXSTOCKLEVEL, DEPTID,
                (${matchCountExpr}) AS MATCH_COUNT
         FROM VESTOCK
         WHERE ${orClauses}
       )
       ORDER BY MATCH_COUNT DESC
       FETCH FIRST 800 ROWS ONLY`,
      binds
    ));
 
    const candidates = lower(result.rows);
    const scored = candidates
      .map(row => ({ row, score: scoreMatch(q, row.name) }))
      .filter(x => x.score !== null)
      .sort((a, b) => b.score.matchedCount - a.score.matchedCount || a.score.distance - b.score.distance)
      .slice(0, 40)
      .map(x => x.row);

    // Retail price (PRICEID = 1) for just the rows we are returning, so the scan / search box can show it.
    if (scored.length) {
      try {
        const pBinds = {};
        const pPh = scored.map((r, i) => { pBinds['p' + i] = r.stockid; return ':p' + i; }).join(',');
        const pr = await withConnection(conn => conn.execute(
          `SELECT STOCKID, MAX(PRICE_NET) AS PRICE_NET FROM STOCK_PRICES WHERE PRICEID = 1 AND STOCKID IN (${pPh}) GROUP BY STOCKID`,
          pBinds
        ));
        const priceMap = {};
        lower(pr.rows).forEach(r => { priceMap[r.stockid] = r.price_net; });
        scored.forEach(r => { r.retail_price = priceMap[r.stockid] !== undefined ? priceMap[r.stockid] : null; });
      } catch (pe) { console.error('stock/search price lookup', pe); }
    }
 
    res.json({ items: scored });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Single item live stock ----
app.get('/api/stock/item', async (req, res) => {
  const name = req.query.name || '';
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT NAME, QUANTITY, REORDERLEVEL, MAXSTOCKLEVEL, DEPTID FROM VESTOCK WHERE NAME = :name`,
      { name }
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Current retail price for one stockid (PRICEID = 1 = Retail) — used
//      when staff re-points a Create Invoice line at a different product,
//      so the Retail Price box updates to the newly-matched product's price
//      instead of keeping the old match's price. ----
app.get('/api/stock/:stockid/retail-price', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT PRICE_NET FROM STOCK_PRICES WHERE STOCKID = :stockid AND PRICEID = 1`,
      { stockid: req.params.stockid }
    ));
    const rows = lower(result.rows);
    res.json({ retail_price: rows[0] ? rows[0].price_net : null });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Label Printer "Add product": name, all barcodes and the retail price (PRICEID = 1, same price the rest of the portal calls Retail) for one stockid ----
app.get('/api/stock/:stockid/label-info', async (req, res) => {
  try {
    const out = await withConnection(async conn => {
      const st = await conn.execute(`SELECT STOCKID, NAME FROM VESTOCK WHERE STOCKID = :id`, { id: req.params.stockid });
      const bc = await conn.execute(`SELECT BARCODE FROM VEBARCODES WHERE STOCKID = :id ORDER BY BARCODE`, { id: req.params.stockid });
      const pr = await conn.execute(`SELECT PRICE_NET FROM STOCK_PRICES WHERE STOCKID = :id AND PRICEID = 1`, { id: req.params.stockid });
      const s0 = lower(st.rows)[0];
      const p0 = lower(pr.rows)[0];
      return {
        stockid: s0 ? s0.stockid : null,
        name: s0 ? s0.name : null,
        barcodes: lower(bc.rows).map(r => String(r.barcode || '').trim()).filter(Boolean),
        retail_price: p0 ? p0.price_net : null
      };
    });
    res.json(out);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Barcode lookup: barcode -> stock item ----
// Requires a VEBARCODE table (BARCODE, STOCKID) synced from Firebird. See test_oracle.py.
app.get('/api/stock/barcode/:code', async (req, res) => {
  const code = (req.params.code || '').trim();
  if (!code) return res.json({ item: null });
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT s.STOCKID, s.NAME, s.QUANTITY, s.REORDERLEVEL, s.MAXSTOCKLEVEL, s.DEPTID, b.BARCODE,
              (SELECT MAX(p.PRICE_NET) FROM STOCK_PRICES p WHERE p.STOCKID = s.STOCKID AND p.PRICEID = 1) AS RETAIL_PRICE
       FROM VEBARCODES b
       JOIN VESTOCK s ON s.STOCKID = b.STOCKID
       WHERE b.BARCODE = :code`,
      { code }
    ));
    const rows = lower(result.rows);
    // One product: same { item } the scanner already uses. More than one
    // product shares this barcode: item stays empty and items lists every
    // match so the scanner can ask which one.
    if (rows.length > 1) return res.json({ item: null, items: rows });
    res.json({ item: rows[0] || null });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
/* ---------------------------------------------------------
   STOCK INFO: one search box, barcode or name, returns
   Stock Name / Barcode / Location / In Stock / retail Price in one shot.
   Price is PRICEID 1 (retail) only. Cost and wholesale prices are not selected.
   "Location" is pulled from LOCATION_ROW_ITEMS (see the
   Store Locations section below) if the item has been filed
   in a zone/shelf/row; otherwise it comes back blank.
   --------------------------------------------------------- */
app.get('/api/stock/info', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ items: [] });
  try {
    const items = await withConnection(async conn => {
      // 1) Exact barcode match, if any — always ranked first
      const barcodeResult = await conn.execute(
        `SELECT s.STOCKID FROM VEBARCODES b JOIN VESTOCK s ON s.STOCKID = b.STOCKID WHERE b.BARCODE = :q`,
        { q }
      );
      const barcodeMatchIds = lower(barcodeResult.rows).map(r => r.stockid);

      // 2) Fuzzy multi-word name match, same ranking approach as /api/stock/search
      const words = q.toLowerCase().split(/\s+/).filter(Boolean);
      const binds = {};
      const matchExprs = words.map((w, i) => {
        binds['w' + i] = w;
        return `CASE WHEN UPPER(NAME) LIKE '%' || UPPER(:w${i}) || '%' THEN 1 ELSE 0 END`;
      });
      const orClauses = words.map((w, i) => `UPPER(NAME) LIKE '%' || UPPER(:w${i}) || '%'`).join(' OR ');
      const nameResult = orClauses ? await conn.execute(
        `SELECT STOCKID FROM (
           SELECT STOCKID, (${matchExprs.join(' + ')}) AS MATCH_COUNT
           FROM VESTOCK WHERE ${orClauses}
         )
         ORDER BY MATCH_COUNT DESC
         FETCH FIRST 40 ROWS ONLY`,
        binds
      ) : { rows: [] };

      // Merge: barcode match(es) first, then name matches, de-duplicated, order preserved
      const seen = new Set();
      const orderedIds = [];
      barcodeMatchIds.forEach(id => { if (!seen.has(id)) { seen.add(id); orderedIds.push(id); } });
      lower(nameResult.rows).forEach(r => { if (!seen.has(r.stockid)) { seen.add(r.stockid); orderedIds.push(r.stockid); } });
      if (orderedIds.length === 0) return [];

      // 3) Pull full detail for the matched stockids: name, quantity, all barcodes, location.
      //    These used to be LEFT JOINs against subqueries that GROUP BY the *entire*
      //    VEBARCODES / LOCATION_ROW_ITEMS tables before filtering — meaning every
      //    search re-aggregated every barcode and every filed location in the whole
      //    database, no matter how few stockids matched. Correlated subqueries scoped
      //    to `= s.STOCKID` do the same aggregation but only for the handful of rows
      //    that matched, so this scales with the search result, not the table size.
      const idBinds = {};
      const idPlaceholders = orderedIds.map((id, i) => { idBinds['id' + i] = id; return ':id' + i; }).join(',');
      const detailResult = await conn.execute(
        `SELECT s.STOCKID, s.NAME, s.QUANTITY,
                (SELECT LISTAGG(b.BARCODE, ', ') WITHIN GROUP (ORDER BY b.BARCODE)
                 FROM VEBARCODES b WHERE b.STOCKID = s.STOCKID) AS BARCODES,
                COALESCE(
                  (SELECT LISTAGG(z.ZONE_NAME || ' / ' || sh.SHELF_NAME || ' / Row ' || a.ROW_NAME, '; ')
                          WITHIN GROUP (ORDER BY z.ZONE_NAME, sh.SHELF_NAME, a.ROW_NAME)
                   FROM LOCATION_ROW_ITEMS li
                   JOIN LOCATION_ROWS a ON a.ROW_ID = li.ROW_ID
                   JOIN LOCATION_SHELVES sh ON sh.SHELF_ID = a.SHELF_ID
                   JOIN LOCATION_ZONES z ON z.ZONE_ID = sh.ZONE_ID
                   WHERE li.STOCKID = s.STOCKID),
                  (SELECT LISTAGG(z.ZONE_NAME || ' / ' || sh.SHELF_NAME || ' / Row ' || a.ROW_NAME, '; ')
                          WITHIN GROUP (ORDER BY z.ZONE_NAME, sh.SHELF_NAME, a.ROW_NAME)
                   FROM LOCATION_ROW_ITEMS li
                   JOIN LOCATION_ROWS a ON a.ROW_ID = li.ROW_ID
                   JOIN LOCATION_SHELVES sh ON sh.SHELF_ID = a.SHELF_ID
                   JOIN LOCATION_ZONES z ON z.ZONE_ID = sh.ZONE_ID
                   WHERE li.STOCKID IS NULL AND li.ITEM_NAME = s.NAME)
                ) AS LOCATIONS,
                (SELECT MAX(p.PRICE_NET) FROM STOCK_PRICES p
                 WHERE p.STOCKID = s.STOCKID AND p.PRICEID = 1) AS RETAIL_PRICE
         FROM VESTOCK s
         WHERE s.STOCKID IN (${idPlaceholders})`,
        idBinds
      );
      const byId = new Map(lower(detailResult.rows).map(r => [r.stockid, r]));
      return orderedIds.map(id => byId.get(id)).filter(Boolean);
    });
    res.json({ items });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
/* ---------------------------------------------------------
   WHOLESALE PRICING LIST (read-only reference list)
   Populated by test_oracle.py from the Wholesale/Trade 3 CTE query
   against Firebird — this endpoint just reads the synced Oracle table.
   Requires the WHOLESALE_PRICING table — see the CREATE TABLE statement
   noted alongside this file.

   PERFORMANCE (load-time fix): the query below used to run three
   correlated subqueries (barcode, pack size, supplier name) PER ROW of
   WHOLESALE_PRICING, each one independently re-scanning VESTOCK /
   SUPPLIER_STOCK / SUPPLIERS from scratch with a non-sargable
   UPPER(TRIM(...)) comparison. For a few hundred wholesale rows against
   a multi-thousand-row VESTOCK table, that's effectively an N×M nested
   loop three times over — the actual cause of the slow load, not
   network/frontend rendering. Rewritten below to compute the
   name-normalisation ONCE per VESTOCK row (name_norm CTE), aggregate
   barcodes/suppliers ONCE with GROUP BY / ROW_NUMBER(), and then LEFT
   JOIN those pre-computed sets onto WHOLESALE_PRICING a single time.
   Same matching rules, same tie-breaks, same result set — just computed
   as set-based joins instead of row-by-row subqueries, which lets
   Oracle use a hash/merge join and a couple of full scans instead of
   thousands of tiny lookups. If DBA access is available, these two
   indexes make it faster still (optional, not required):
     CREATE INDEX IDX_VESTOCK_NAME_NORM ON VESTOCK (UPPER(TRIM(NAME)));
     CREATE INDEX IDX_SUPPLIER_STOCK_STOCKID ON SUPPLIER_STOCK (STOCKID);

   Also cached in-memory for WHOLESALE_PRICING_CACHE_MS (see below) since
   the underlying table only changes when test_oracle.py runs its sync —
   not on every page open — so repeat opens of the list by different
   staff don't each re-run the full query. Pass ?refresh=1 to bypass the
   cache and force a fresh read straight after a sync.
   --------------------------------------------------------- */
const WHOLESALE_PRICING_SQL = `
  WITH name_norm AS (
    SELECT STOCKID, UPPER(TRIM(NAME)) AS NKEY, QUANTITY FROM VESTOCK
  ),
  barcode_pick AS (
    SELECT nn.NKEY, MIN(b.BARCODE) AS BARCODE
    FROM name_norm nn
    JOIN VEBARCODES b ON b.STOCKID = nn.STOCKID
    GROUP BY nn.NKEY
  ),
  -- Feature 4 (Stock button): live on-hand quantity, matched the same way
  -- as everything else on this page — by normalised STOCK_NAME, not
  -- STOCKID (WHOLESALE_PRICING has no STOCKID of its own). SUM covers the
  -- rare case of more than one VESTOCK row sharing a normalised name, same
  -- as barcode_pick above aggregates per NKEY instead of assuming 1:1.
  stock_pick AS (
    SELECT NKEY, SUM(QUANTITY) AS QUANTITY
    FROM name_norm
    GROUP BY NKEY
  ),
  supplier_ranked AS (
    SELECT wp.STOCK_NAME AS SNAME, ss.PACKSIZE, sup.NAME AS SUPPLIER_NAME,
           ROW_NUMBER() OVER (
             PARTITION BY wp.STOCK_NAME
             ORDER BY ABS(NVL(ss.COST_NET, 0) - NVL(wp.SUPPCOST_NET, 0)), ss.SUPPID
           ) AS RN
    FROM WHOLESALE_PRICING wp
    JOIN name_norm nn ON nn.NKEY = UPPER(TRIM(wp.STOCK_NAME))
    JOIN SUPPLIER_STOCK ss ON ss.STOCKID = nn.STOCKID
    JOIN SUPPLIERS sup ON sup.SUPPID = ss.SUPPID
  )
  SELECT wp.STOCK_NAME, wp.SUPPCOST_NET,
         CASE WHEN wp.VATID = 1 AND wp.PRICE_VAT = 0 THEN wp.PRICE_NET / 1.2 ELSE wp.PRICE_NET END AS PRICE_NET,
         wp.PRICENAME, wp.DEPARTMENT_NAME, wp.VATID,
         bp.BARCODE,
         sr.PACKSIZE AS PACK_SIZE,
         -- Kit items are never stocked directly, so their VESTOCK.QUANTITY
         -- (and therefore sp.QUANTITY here) always comes back 0/NULL even
         -- when the kit's components are in stock. wp.KIT_STOCK_QTY is the
         -- buildable-kit count computed from those components on the
         -- Firebird side (test_oracle.py's KITSTOCK CTE) and is NULL for
         -- non-kit items, so this only ever substitutes for a kit, never
         -- masks a genuinely out-of-stock non-kit item.
         CASE
           WHEN NVL(sp.QUANTITY, 0) = 0 AND wp.KIT_STOCK_QTY IS NOT NULL THEN wp.KIT_STOCK_QTY
           ELSE sp.QUANTITY
         END AS STOCK_QUANTITY,
         -- Kit items have no SUPPLIER_STOCK row of their own (see the
         -- KITSUPPLIER CTE comment in test_oracle.py), so supplier_ranked
         -- above misses for them. KIT_SUPPLIER_NAME is resolved on the
         -- Firebird side from the kit's actual components — this COALESCE
         -- is the only place that value gets used.
         COALESCE(sr.SUPPLIER_NAME, wp.KIT_SUPPLIER_NAME) AS SUPPLIER_NAME
  FROM WHOLESALE_PRICING wp
  LEFT JOIN barcode_pick bp ON bp.NKEY = UPPER(TRIM(wp.STOCK_NAME))
  LEFT JOIN stock_pick sp ON sp.NKEY = UPPER(TRIM(wp.STOCK_NAME))
  LEFT JOIN supplier_ranked sr ON sr.SNAME = wp.STOCK_NAME AND sr.RN = 1
  ORDER BY wp.DEPARTMENT_NAME, wp.STOCK_NAME`;

const WHOLESALE_PRICING_CACHE_MS = 3 * 60 * 1000; // 3 minutes — plenty fresh vs. the sync's own schedule
let wholesalePricingCache = { rows: null, at: 0 };

async function fetchWholesalePricingRows(conn) {
  const result = await conn.execute(WHOLESALE_PRICING_SQL);
  return lower(result.rows);
}
// Shared by the GET endpoint below and the scheduled CSV runner, so both
// paths always see the exact same cost/price data.
async function getWholesalePricingRows(forceRefresh) {
  const now = Date.now();
  if (!forceRefresh && wholesalePricingCache.rows && (now - wholesalePricingCache.at) < WHOLESALE_PRICING_CACHE_MS) {
    return wholesalePricingCache.rows;
  }
  const rows = await withConnection(conn => fetchWholesalePricingRows(conn));
  wholesalePricingCache = { rows, at: now };
  return rows;
}

app.get('/api/wholesale/pricing', async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === '1';
    const rows = await getWholesalePricingRows(forceRefresh);
    res.json({ items: rows });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/* ---------------------------------------------------------
   WHOLESALE SELLING PRICE LOCK ("Block" / "Release")
   Lets staff lock in the selling prices they've manually typed on the
   Wholesale Pricing List so a fresh Firebird sync (new cost/list price
   from test_oracle.py) doesn't silently overwrite them on next page
   load. Supplier Cost always reflects the latest sync regardless —
   only the Selling Price / Margin the frontend seeds into each row is
   affected by this.
     - "Block": snapshots whatever is currently on screen into
       WHOLESALE_PRICE_LOCK and flips WHOLESALE_PRICES_BLOCKED on in
       APP_SETTINGS. While blocked, every further edit a person makes to
       a row's price/margin is also saved here immediately (see
       /price-lock/update), so it survives the next refresh too.
     - "Release": clears every locked row and flips the flag back off,
       so the list goes back to always showing the freshly-synced
       default price on load (today's behaviour).
   Requires:
     CREATE TABLE WHOLESALE_PRICE_LOCK (
       STOCK_NAME     VARCHAR2(500) PRIMARY KEY,
       LOCKED_PRICE   NUMBER,
       LOCKED_MARGIN  NUMBER,
       CHANGED_FLAG   NUMBER(1) DEFAULT 0 NOT NULL,
       LOCKED_AT      TIMESTAMP DEFAULT SYSTIMESTAMP
     );
   If this table already exists from before CHANGED_FLAG was added, run:
     ALTER TABLE WHOLESALE_PRICE_LOCK ADD (CHANGED_FLAG NUMBER(1) DEFAULT 0 NOT NULL);
   CHANGED_FLAG distinguishes "this row was actually edited after Block"
   from "this row simply has a snapshot because Block saves every row that
   was on screen at the time" — without it, every locked row looked
   identical to a genuinely-edited one on the next reload, which made the
   on-screen "price changed" indicator meaningless. It's only ever set to 1
   from /price-lock/update (fired by a real price/margin edit while
   blocked) or when the initial Block snapshot already carried a change
   made earlier in the same session; it's never implied purely by a row
   having a lock record. Release wipes it along with everything else in
   this table.
   Reuses the existing APP_SETTINGS table (see the Wholesale Pricing
   Password section above) for the WHOLESALE_PRICES_BLOCKED flag — no
   extra table needed for that part.
   --------------------------------------------------------- */
async function getWholesaleBlockedFlag(conn) {
  const v = await getStoredSetting(conn, 'WHOLESALE_PRICES_BLOCKED');
  return v === '1';
}
async function setWholesaleBlockedFlag(conn, blocked) {
  await conn.execute(
    `MERGE INTO APP_SETTINGS s
     USING (SELECT 'WHOLESALE_PRICES_BLOCKED' AS k, :v AS v FROM dual) d
     ON (s.SETTING_KEY = d.k)
     WHEN MATCHED THEN UPDATE SET s.SETTING_VALUE = d.v
     WHEN NOT MATCHED THEN INSERT (SETTING_KEY, SETTING_VALUE) VALUES (d.k, d.v)`,
    { v: blocked ? '1' : '0' }
  );
}
async function getWholesalePriceLocks(conn) {
  const result = await conn.execute(`SELECT STOCK_NAME, LOCKED_PRICE, LOCKED_MARGIN, CHANGED_FLAG FROM WHOLESALE_PRICE_LOCK`);
  const map = {};
  for (const r of lower(result.rows)) {
    map[r.stock_name] = { price: r.locked_price, margin: r.locked_margin, changed: r.changed_flag === 1 };
  }
  return map;
}
async function upsertWholesalePriceLock(conn, stockName, price, margin, changed) {
  await conn.execute(
    `MERGE INTO WHOLESALE_PRICE_LOCK t
     USING (SELECT :name AS n FROM dual) d
     ON (t.STOCK_NAME = d.n)
     WHEN MATCHED THEN UPDATE SET t.LOCKED_PRICE = :price, t.LOCKED_MARGIN = :margin, t.CHANGED_FLAG = :changed, t.LOCKED_AT = SYSTIMESTAMP
     WHEN NOT MATCHED THEN INSERT (STOCK_NAME, LOCKED_PRICE, LOCKED_MARGIN, CHANGED_FLAG) VALUES (:name, :price, :margin, :changed)`,
    { name: stockName, price: price === null || price === undefined || price === '' ? null : Number(price),
      margin: margin === null || margin === undefined || margin === '' ? null : Number(margin),
      changed: changed ? 1 : 0 }
  );
}
// The "Block" button snapshots EVERY row currently on screen — for the full
// Wholesale list that can be hundreds/thousands of rows. The original code
// looped upsertWholesalePriceLock() one row at a time, i.e. one network
// round-trip to Oracle per row — that serial round-tripping, not the
// browser or the query itself, was the actual cause of "Block" taking a
// long time with nothing visible happening. Rewritten to use oracledb's
// executeMany(), which sends the whole batch as ONE round-trip instead of
// N, the same fix in spirit as the earlier N+1 query rewrite for load speed.
async function upsertWholesalePriceLocksBulk(conn, prices) {
  const clean = prices.filter(p => p && p.stock_name);
  if (clean.length === 0) return;
  const binds = clean.map(p => ({
    name: p.stock_name,
    price: p.price === null || p.price === undefined || p.price === '' ? null : Number(p.price),
    margin: p.margin === null || p.margin === undefined || p.margin === '' ? null : Number(p.margin),
    // Carries over whatever the browser already knew about this row at the
    // moment Block was clicked (true only if it was edited earlier in the
    // same session) — Block itself never manufactures a "changed" row.
    changed: p.changed ? 1 : 0
  }));
  await conn.executeMany(
    `MERGE INTO WHOLESALE_PRICE_LOCK t
     USING (SELECT :name AS n FROM dual) d
     ON (t.STOCK_NAME = d.n)
     WHEN MATCHED THEN UPDATE SET t.LOCKED_PRICE = :price, t.LOCKED_MARGIN = :margin, t.CHANGED_FLAG = :changed, t.LOCKED_AT = SYSTIMESTAMP
     WHEN NOT MATCHED THEN INSERT (STOCK_NAME, LOCKED_PRICE, LOCKED_MARGIN, CHANGED_FLAG) VALUES (:name, :price, :margin, :changed)`,
    binds
  );
}

// ---- Current lock state: whether blocked, and every locked price/margin. ----
app.get('/api/wholesale/price-lock', async (req, res) => {
  try {
    const data = await withConnection(async conn => {
      const blocked = await getWholesaleBlockedFlag(conn);
      const prices = await getWholesalePriceLocks(conn);
      return { blocked, prices };
    });
    res.json(data);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
// ---- "Block" button: snapshot whatever's currently on screen and turn locking on. ----
app.post('/api/wholesale/price-lock/block', async (req, res) => {
  const { prices } = req.body || {};
  try {
    await withConnection(async conn => {
      if (Array.isArray(prices) && prices.length) {
        await upsertWholesalePriceLocksBulk(conn, prices);
      }
      await setWholesaleBlockedFlag(conn, true);
      await conn.commit();
    });
    res.json({ ok: true, blocked: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
// ---- Saves one row's edit while blocked, so it survives the next refresh
//      without waiting for the person to click Block again. ----
app.post('/api/wholesale/price-lock/update', async (req, res) => {
  const { stock_name, price, margin } = req.body || {};
  if (!stock_name) return res.status(400).json({ error: 'stock_name is required' });
  try {
    await withConnection(async conn => {
      // This endpoint only ever fires from an actual price/margin edit while
      // blocked (see persistWholesaleLockIfBlocked in the frontend), so it's
      // always a genuine change — unlike the initial Block snapshot, which
      // isn't.
      await upsertWholesalePriceLock(conn, stock_name, price, margin, true);
      await conn.commit();
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
// ---- "Release" button: clear every lock and turn locking off. ----
app.post('/api/wholesale/price-lock/release', async (req, res) => {
  try {
    await withConnection(async conn => {
      await conn.execute(`DELETE FROM WHOLESALE_PRICE_LOCK`);
      await setWholesaleBlockedFlag(conn, false);
      await conn.commit();
    });
    res.json({ ok: true, blocked: false });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/* ---------------------------------------------------------
   WHOLESALE PRICE CHANGES SHEET
   Backs the "Price Changes Sheet" button on the Wholesale Pricing List.
   Logs every price/margin edit the moment it happens, regardless of
   Block/Release above (WHOLESALE_PRICE_LOCK only ever saves while
   Blocked) — always against ORIGINAL_PRICE/ORIGINAL_MARGIN, the value
   actually synced from Vector the first time a given item was edited —
   so the sheet keeps reading "was £X, now £Y" for whoever updates Vector
   by hand, however many times a price gets tweaked in between. One row
   per item (STOCK_NAME is the primary key): a repeat edit just updates
   NEW_PRICE/NEW_MARGIN/LAST_CHANGED_AT via the MERGE below, rather than
   piling up duplicate history rows. Cleared out entirely once someone
   confirms the new prices are actually live in Vector (see
   /price-changes/clear) — this is a working sheet, not a permanent log.
   Requires:
     CREATE TABLE WHOLESALE_PRICE_CHANGE_LOG (
       STOCK_NAME        VARCHAR2(500) PRIMARY KEY,
       BARCODE           VARCHAR2(100),
       DEPARTMENT_NAME   VARCHAR2(300),
       ORIGINAL_PRICE    NUMBER,
       ORIGINAL_MARGIN   NUMBER,
       NEW_PRICE         NUMBER,
       NEW_MARGIN        NUMBER,
       IS_VAT            NUMBER(1) DEFAULT 0,
       FIRST_CHANGED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP,
       LAST_CHANGED_AT   TIMESTAMP DEFAULT SYSTIMESTAMP
     );
   --------------------------------------------------------- */
app.get('/api/wholesale/price-changes', async (req, res) => {
  try {
    const items = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT STOCK_NAME, BARCODE, DEPARTMENT_NAME, ORIGINAL_PRICE, ORIGINAL_MARGIN,
                NEW_PRICE, NEW_MARGIN, IS_VAT, FIRST_CHANGED_AT, LAST_CHANGED_AT
         FROM WHOLESALE_PRICE_CHANGE_LOG ORDER BY DEPARTMENT_NAME, STOCK_NAME`
      );
      return lower(result.rows).map(r => ({
        stock_name: r.stock_name,
        barcode: r.barcode,
        department: r.department_name,
        original_price: r.original_price,
        original_margin: r.original_margin,
        new_price: r.new_price,
        new_margin: r.new_margin,
        is_vat: r.is_vat === 1
      }));
    });
    res.json({ items });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/wholesale/price-changes/log', async (req, res) => {
  const { stock_name, barcode, department, original_price, original_margin, new_price, new_margin, is_vat } = req.body || {};
  if (!stock_name) return res.status(400).json({ error: 'stock_name is required' });
  try {
    await withConnection(async conn => {
      await conn.execute(
        `MERGE INTO WHOLESALE_PRICE_CHANGE_LOG t
         USING (SELECT :name AS n FROM dual) d
         ON (t.STOCK_NAME = d.n)
         WHEN MATCHED THEN UPDATE SET t.NEW_PRICE = :new_price, t.NEW_MARGIN = :new_margin, t.LAST_CHANGED_AT = SYSTIMESTAMP
         WHEN NOT MATCHED THEN INSERT (STOCK_NAME, BARCODE, DEPARTMENT_NAME, ORIGINAL_PRICE, ORIGINAL_MARGIN, NEW_PRICE, NEW_MARGIN, IS_VAT)
           VALUES (:name, :barcode, :department, :original_price, :original_margin, :new_price, :new_margin, :is_vat)`,
        {
          name: stock_name,
          barcode: barcode || null,
          department: department || null,
          original_price: (original_price === null || original_price === undefined) ? null : Number(original_price),
          original_margin: (original_margin === null || original_margin === undefined) ? null : Number(original_margin),
          new_price: (new_price === null || new_price === undefined) ? null : Number(new_price),
          new_margin: (new_margin === null || new_margin === undefined) ? null : Number(new_margin),
          is_vat: is_vat ? 1 : 0
        },
        { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/wholesale/price-changes/clear', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(`DELETE FROM WHOLESALE_PRICE_CHANGE_LOG`, {}, { autoCommit: true }));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/* ---------------------------------------------------------
   WHOLESALE FLYER — PUBLISH AS A GITHUB PAGES WEBSITE
   Backs "Update Wholesale Flyer Webpage" / "Update Veg Flyer Website" on
   the Wholesale Pricing List. The browser already builds the full,
   self-contained flyer HTML (same images/prices as Download Colour
   Flyer — see buildFlyerWebpageHTML in index.html) and POSTs it here;
   this endpoint just commits it straight to a GitHub Pages repo.

   Deliberately NOT served from this portal: portal.hallans.co.uk sits
   behind the IP allowlist (PORTAL_ALLOWED_IPS) and isn't reachable from a
   customer tapping a WhatsApp link, and a PDF doesn't get a link preview
   or open cleanly inside WhatsApp the way a normal webpage does. GitHub
   Pages is public with no login wall, and is what's already used to host
   pages like this one.

   Needs three environment variables set on this server (Render → your
   service → Environment):
     GITHUB_TOKEN   a GitHub personal access token with Contents
                    read/write on the Pages repo (classic token: "repo"
                    scope; fine-grained token: Contents permission)
     GITHUB_OWNER   the GitHub username/org that owns the Pages repo
     GITHUB_REPO    the repo name
   Optional:
     GITHUB_BRANCH          defaults to "main"
     GITHUB_PAGES_BASE_URL  set this if the repo's Pages site is on a
                            custom domain instead of the default
                            https://<owner>.github.io/<repo>

   Until those are set, this doesn't fail the request — it reports
   configured:false so the button falls back to downloading the HTML file
   for you to add to the repo by hand (drag-and-drop on github.com, or
   `git add` + `git commit` + `git push`) in the meantime.

   Each publish writes up to two files: the flyer page itself, and — only
   if a cover image was supplied — a plain JPEG/PNG file for it. WhatsApp's
   link-preview crawler fetches og:image over plain HTTP and can't read a
   data: URI, so the cover needs its own real file/URL for a WhatsApp
   preview to show a picture at all; every other image on the page
   (layout, department photos) stays embedded as a data: URI, which is
   fine since those are only ever viewed inside the page itself.
   No new database table needed — nothing here is stored in Oracle at all.
   --------------------------------------------------------- */
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';
const GITHUB_OWNER = process.env.GITHUB_OWNER || '';
const GITHUB_REPO = process.env.GITHUB_REPO || '';
const GITHUB_BRANCH = process.env.GITHUB_BRANCH || 'main';
const GITHUB_PAGES_BASE_URL = (process.env.GITHUB_PAGES_BASE_URL ||
  (GITHUB_OWNER && GITHUB_REPO ? `https://${GITHUB_OWNER}.github.io/${GITHUB_REPO}` : '')
).replace(/\/$/, '');

function githubPagesConfigured() {
  return !!(GITHUB_TOKEN && GITHUB_OWNER && GITHUB_REPO);
}

// Creates or updates one file in the Pages repo via GitHub's Contents API.
// GitHub rejects an update with no SHA (it reads as "you're overwriting
// something you haven't seen"), so the current SHA is fetched first —
// a 404 there just means the file doesn't exist yet, which is fine.
async function githubPutFile(filePath, contentBase64, commitMessage) {
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${encodeURIComponent(filePath)}`;
  const headers = {
    'Authorization': `Bearer ${GITHUB_TOKEN}`,
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'hallan-picking-backend'
  };
  let sha;
  const existing = await fetch(`${url}?ref=${encodeURIComponent(GITHUB_BRANCH)}`, { headers });
  if (existing.ok) {
    sha = (await existing.json()).sha;
  } else if (existing.status !== 404) {
    throw new Error(`GitHub GET ${filePath} failed: ${existing.status} ${await existing.text()}`);
  }
  const put = await fetch(url, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: commitMessage,
      content: contentBase64,
      branch: GITHUB_BRANCH,
      ...(sha ? { sha } : {})
    })
  });
  if (!put.ok) {
    throw new Error(`GitHub PUT ${filePath} failed: ${put.status} ${await put.text()}`);
  }
  return put.json();
}
// Swaps the content="" of one <meta property="..."> tag for a new value —
// used to drop the real, publicly-reachable GitHub Pages URL into
// og:url/og:image after upload, since only this server knows the final
// URL (the browser doesn't know GITHUB_PAGES_BASE_URL). Leaves the HTML
// untouched if that meta tag isn't present for some reason.
function replaceMetaContent(html, property, newContent) {
  const re = new RegExp(`(<meta[^>]*property=["']${property}["'][^>]*content=)["'][^"']*["']`, 'i');
  return re.test(html) ? html.replace(re, `$1"${newContent.replace(/"/g, '&quot;')}"`) : html;
}
// Does the actual publish (used by both the immediate route below and the
// scheduled runner further down). Throws on bad input (with .status set)
// or on a GitHub API failure; returns { ok:false, configured:false, message }
// when GitHub Pages just isn't set up yet — that's not an error, just
// nothing to do.
async function publishWholesaleFlyerWebpage({ mode, html, cover_image_base64 }) {
  if (mode !== 'whole' && mode !== 'veg') {
    const err = new Error("mode must be 'whole' or 'veg'");
    err.status = 400;
    throw err;
  }
  if (!html) {
    const err = new Error('html is required');
    err.status = 400;
    throw err;
  }
  if (!githubPagesConfigured()) {
    return {
      ok: false,
      configured: false,
      message: 'GitHub Pages publishing isn\'t set up on the server yet (set GITHUB_TOKEN / GITHUB_OWNER / GITHUB_REPO in Render\'s Environment tab). Downloaded the file instead so you can add it to the repo by hand for now.'
    };
  }
  const pageFile = mode === 'whole' ? 'wholesale-flyer.html' : 'veg-flyer.html';
  const pageUrl = `${GITHUB_PAGES_BASE_URL}/${pageFile}`;
  let coverUrl = null;
  if (cover_image_base64) {
    const m = /^data:image\/(png|jpe?g);base64,(.+)$/i.exec(cover_image_base64);
    if (m) {
      const ext = /png/i.test(m[1]) ? 'png' : 'jpg';
      const coverFile = (mode === 'whole' ? 'wholesale-flyer-cover' : 'veg-flyer-cover') + '.' + ext;
      await githubPutFile(coverFile, m[2], `Update ${coverFile}`);
      coverUrl = `${GITHUB_PAGES_BASE_URL}/${coverFile}`;
    }
  }
  let finalHtml = replaceMetaContent(html, 'og:url', pageUrl);
  if (coverUrl) finalHtml = replaceMetaContent(finalHtml, 'og:image', coverUrl);
  await githubPutFile(pageFile, Buffer.from(finalHtml, 'utf8').toString('base64'), `Update ${pageFile}`);
  return { ok: true, configured: true, url: pageUrl, coverUrl };
}

app.post('/api/wholesale/flyer/publish-webpage', async (req, res) => {
  try {
    const result = await publishWholesaleFlyerWebpage(req.body || {});
    res.json(result);
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

/* ---------------------------------------------------------
   WHOLESALE FLYER WEBPAGE — SCHEDULED PUBLISH
   Lets "Update Wholesale Flyer Webpage" / "Update Veg Flyer Website" be
   scheduled for a future date/time instead of only ever running from a
   click — e.g. queue Monday's price update on Friday afternoon so it goes
   live at 6am Monday without anyone needing to be at a screen.

   Same shape as the WHOLESALE_WA_SCHEDULES runner above: a table, a poll
   loop that claims due rows, and stale-RUNNING recovery on boot.

   Table created automatically on boot by
   ensureWholesaleFlyerWebpageScheduleTable():
     CREATE TABLE WHOLESALE_FLYER_WEBPAGE_SCHEDULES (
       SCHEDULE_ID         NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       RUN_AT              TIMESTAMP NOT NULL,
       FLYER_MODE          VARCHAR2(10) NOT NULL, -- WHOLE | VEG (column can't be called MODE — it's an Oracle reserved word)
       HTML                CLOB NOT NULL,
       COVER_IMAGE_BASE64  CLOB,
       STATUS              VARCHAR2(20) DEFAULT 'PENDING' NOT NULL, -- PENDING|RUNNING|DONE|FAILED|CANCELLED
       RESULT_URL          VARCHAR2(500),
       LAST_RUN_AT         TIMESTAMP,
       LAST_RESULT         VARCHAR2(4000),
       CREATED_AT          TIMESTAMP DEFAULT SYSTIMESTAMP
     );
   --------------------------------------------------------- */

const WHOLESALE_FLYER_WEB_SCHEDULE_POLL_MS = 60 * 1000; // how often to check for due schedules

async function ensureWholesaleFlyerWebpageScheduleTable() {
  const statements = [
    `CREATE TABLE WHOLESALE_FLYER_WEBPAGE_SCHEDULES (
       SCHEDULE_ID        NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       RUN_AT             TIMESTAMP NOT NULL,
       FLYER_MODE         VARCHAR2(10) NOT NULL,
       HTML               CLOB NOT NULL,
       COVER_IMAGE_BASE64 CLOB,
       STATUS             VARCHAR2(20) DEFAULT 'PENDING' NOT NULL,
       RESULT_URL         VARCHAR2(500),
       LAST_RUN_AT        TIMESTAMP,
       LAST_RESULT        VARCHAR2(4000),
       CREATED_AT         TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `CREATE INDEX WHOLESALE_FLYER_WEB_SCHED_IX ON WHOLESALE_FLYER_WEBPAGE_SCHEDULES (STATUS, RUN_AT)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[wholesale-flyer-web-schedule] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        // 955 = object already exists (made on an earlier boot) — expected.
        if (e.errorNum !== 955) console.error('[wholesale-flyer-web-schedule] setup error:', e.message);
      }
    }
  });
}

// ---- Schedules: list / create / cancel ----
app.get('/api/wholesale/flyer/publish-webpage/schedule', async (req, res) => {
  try {
    const rows = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT SCHEDULE_ID, RUN_AT, FLYER_MODE AS "MODE", STATUS, RESULT_URL, LAST_RUN_AT, LAST_RESULT, CREATED_AT
           FROM WHOLESALE_FLYER_WEBPAGE_SCHEDULES ORDER BY RUN_AT DESC`
      );
      return lower(result.rows);
    });
    res.json({ schedules: rows });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/wholesale/flyer/publish-webpage/schedule', async (req, res) => {
  const { mode, html, cover_image_base64, run_at } = req.body || {};
  if (mode !== 'whole' && mode !== 'veg') return res.status(400).json({ error: "mode must be 'whole' or 'veg'" });
  if (!html) return res.status(400).json({ error: 'html is required' });
  const runAtDate = run_at ? new Date(run_at) : null;
  if (!runAtDate || isNaN(runAtDate.getTime())) return res.status(400).json({ error: 'A valid run_at date/time is required' });
  if (runAtDate.getTime() <= Date.now()) return res.status(400).json({ error: "run_at must be in the future — use Publish for an immediate update" });
  try {
    const scheduleId = await withConnection(async conn => {
      const result = await conn.execute(
        `INSERT INTO WHOLESALE_FLYER_WEBPAGE_SCHEDULES (RUN_AT, FLYER_MODE, HTML, COVER_IMAGE_BASE64)
         VALUES (:runAt, :mode, :html, :cover)
         RETURNING SCHEDULE_ID INTO :scheduleId`,
        {
          runAt: runAtDate,
          mode: mode.toUpperCase(),
          html,
          cover: cover_image_base64 || null,
          scheduleId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        },
        { autoCommit: true }
      );
      return result.outBinds.scheduleId[0];
    });
    res.json({ ok: true, schedule_id: scheduleId });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.delete('/api/wholesale/flyer/publish-webpage/schedule/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'valid schedule id is required' });
  try {
    const result = await withConnection(conn =>
      conn.execute(
        `UPDATE WHOLESALE_FLYER_WEBPAGE_SCHEDULES SET STATUS = 'CANCELLED' WHERE SCHEDULE_ID = :id AND STATUS = 'PENDING'`,
        { id },
        { autoCommit: true }
      )
    );
    if (result.rowsAffected === 0) return res.status(400).json({ error: 'Only a pending, not-yet-run schedule can be cancelled' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.delete('/api/wholesale/flyer/publish-webpage/schedule/:id/dismiss', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'valid schedule id is required' });
  try {
    const result = await withConnection(conn =>
      conn.execute(`DELETE FROM WHOLESALE_FLYER_WEBPAGE_SCHEDULES WHERE SCHEDULE_ID = :id`, { id }, { autoCommit: true })
    );
    if (result.rowsAffected === 0) return res.status(404).json({ error: 'Schedule not found' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

async function runOneWholesaleFlyerWebpageSchedule(schedule) {
  let finalStatus = 'DONE';
  let resultUrl = null;
  let resultMessage = 'Published successfully.';
  try {
    const html = await clobToString(schedule.html);
    const cover = schedule.cover_image_base64 ? await clobToString(schedule.cover_image_base64) : null;
    const result = await publishWholesaleFlyerWebpage({
      mode: String(schedule.mode || '').toLowerCase(),
      html,
      cover_image_base64: cover
    });
    if (!result.ok) {
      finalStatus = 'FAILED';
      resultMessage = result.message || 'Publishing is not configured on the server.';
    } else {
      resultUrl = result.url;
    }
  } catch (e) {
    console.error('Scheduled wholesale flyer webpage publish failed', e);
    finalStatus = 'FAILED';
    resultMessage = e.message || 'Publish failed';
  }
  await withConnection(conn =>
    conn.execute(
      `UPDATE WHOLESALE_FLYER_WEBPAGE_SCHEDULES
         SET STATUS = :status, RESULT_URL = :url, LAST_RUN_AT = SYSTIMESTAMP, LAST_RESULT = :result
       WHERE SCHEDULE_ID = :id`,
      { status: finalStatus, url: resultUrl, result: resultMessage.slice(0, 4000), id: schedule.schedule_id },
      { autoCommit: true }
    )
  );
}

let wholesaleFlyerWebScheduleRunning = false;
async function pollWholesaleFlyerWebpageSchedules() {
  if (wholesaleFlyerWebScheduleRunning) return; // don't overlap if a previous tick is still mid-run
  wholesaleFlyerWebScheduleRunning = true;
  try {
    const due = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT SCHEDULE_ID, RUN_AT, FLYER_MODE AS "MODE", HTML, COVER_IMAGE_BASE64
           FROM WHOLESALE_FLYER_WEBPAGE_SCHEDULES
          WHERE STATUS = 'PENDING' AND RUN_AT <= SYSTIMESTAMP
          ORDER BY RUN_AT`
      );
      return lower(result.rows);
    });
    for (const schedule of due) {
      // Atomically claim it so a second overlapping tick/instance can't
      // publish the same schedule twice.
      const claimed = await withConnection(async conn => {
        const result = await conn.execute(
          `UPDATE WHOLESALE_FLYER_WEBPAGE_SCHEDULES SET STATUS = 'RUNNING' WHERE SCHEDULE_ID = :id AND STATUS = 'PENDING'`,
          { id: schedule.schedule_id },
          { autoCommit: true }
        );
        return result.rowsAffected === 1;
      });
      if (!claimed) continue;
      await runOneWholesaleFlyerWebpageSchedule(schedule);
    }
  } catch (e) {
    console.error('Wholesale flyer webpage schedule poll failed', e);
  } finally {
    wholesaleFlyerWebScheduleRunning = false;
  }
}

// A server restart / redeploy mid-publish leaves that row stuck on RUNNING
// forever — close it off as FAILED with an explanatory note so it shows up
// in the schedule list instead of silently vanishing.
async function recoverStaleWholesaleFlyerWebpageRuns() {
  const note = 'Interrupted by a server restart while publishing — check the webpage and re-schedule or publish again if needed.';
  await withConnection(async conn => {
    await conn.execute(
      `UPDATE WHOLESALE_FLYER_WEBPAGE_SCHEDULES
         SET STATUS = 'FAILED', LAST_RUN_AT = SYSTIMESTAMP, LAST_RESULT = :result
       WHERE STATUS = 'RUNNING'`,
      { result: note },
      { autoCommit: true }
    );
  });
}

/* ---------------------------------------------------------
   WHOLESALE PRICING — SCHEDULED CSV DOWNLOAD + EMAIL NOTIFICATIONS
   Lets "Download CSV" / "Test Download CSV" be scheduled for a future
   date/time (once, daily, or weekly) instead of only ever running from a
   click. Since nobody's looking at the screen when a schedule fires, the
   result (queued / picked up by the till / imported / failed) is emailed
   instead of shown in the on-screen import-status modal.

   Saved email addresses (WHOLESALE_NOTIFY_EMAILS) persist so staff pick
   from a list instead of retyping addresses every time; they stay until
   someone deletes them.

   Requires two tables:
     CREATE TABLE WHOLESALE_NOTIFY_EMAILS (
       EMAIL       VARCHAR2(255) PRIMARY KEY,
       CREATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP
     );
     CREATE TABLE WHOLESALE_SCHEDULES (
       SCHEDULE_ID   NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       RUN_AT        TIMESTAMP NOT NULL,
       RECURRENCE    VARCHAR2(20) DEFAULT 'ONCE' NOT NULL, -- ONCE | DAILY | WEEKLY
       TEST_ONLY     NUMBER(1) DEFAULT 0 NOT NULL,
       FLYER_MODE    VARCHAR2(10) DEFAULT 'WHOLE' NOT NULL, -- WHOLE | VEG — see isWholesaleVegRowServer
       EMAILS        VARCHAR2(1000) NOT NULL,               -- comma-separated
       STATUS        VARCHAR2(20) DEFAULT 'PENDING' NOT NULL, -- PENDING|RUNNING|DONE|FAILED|CANCELLED
       LAST_RUN_AT   TIMESTAMP,
       LAST_RESULT   VARCHAR2(4000),
       CREATED_AT    TIMESTAMP DEFAULT SYSTIMESTAMP
     );

     -- FLYER_MODE was added after WHOLESALE_SCHEDULES already existed in
     -- production. Run this once against the live table before deploying
     -- this version — Oracle backfills existing rows with the default
     -- ('WHOLE') even though the column is NOT NULL, so it's safe to run
     -- against a table that already has schedules in it:
     --   ALTER TABLE WHOLESALE_SCHEDULES ADD (FLYER_MODE VARCHAR2(10) DEFAULT 'WHOLE' NOT NULL);
   --------------------------------------------------------- */

// Created on boot, same as the WhatsApp schedule table. A portal that was
// never given these tables otherwise answers the email list with an error,
// and the page then looks as if nothing was ever saved.
async function ensureWholesaleCsvScheduleTables() {
  const statements = [
    `CREATE TABLE WHOLESALE_NOTIFY_EMAILS (
       EMAIL       VARCHAR2(255) PRIMARY KEY,
       CREATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `CREATE TABLE WHOLESALE_SCHEDULES (
       SCHEDULE_ID   NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       RUN_AT        TIMESTAMP NOT NULL,
       RECURRENCE    VARCHAR2(20) DEFAULT 'ONCE' NOT NULL,
       TEST_ONLY     NUMBER(1) DEFAULT 0 NOT NULL,
       FLYER_MODE    VARCHAR2(10) DEFAULT 'WHOLE' NOT NULL,
       EMAILS        VARCHAR2(1000) NOT NULL,
       STATUS        VARCHAR2(20) DEFAULT 'PENDING' NOT NULL,
       LAST_RUN_AT   TIMESTAMP,
       LAST_RESULT   VARCHAR2(4000),
       CREATED_AT    TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `ALTER TABLE WHOLESALE_SCHEDULES ADD (FLYER_MODE VARCHAR2(10) DEFAULT 'WHOLE' NOT NULL)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[wholesale-schedule] applied:', sql.trim().split(/\s+/).slice(0, 4).join(' '));
      } catch (e) {
        // 955 = object already exists. 1430 = column already exists.
        if (e.errorNum !== 955 && e.errorNum !== 1430) {
          console.error('[wholesale-schedule] schema error:', e.message);
        }
      }
    }
  });
}

// ---- Saved email list ----
app.get('/api/wholesale/schedule/emails', async (req, res) => {
  try {
    const rows = await withConnection(async conn => {
      const result = await conn.execute(`SELECT EMAIL FROM WHOLESALE_NOTIFY_EMAILS ORDER BY EMAIL`);
      return lower(result.rows).map(r => r.email);
    });
    res.json({ emails: rows });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.post('/api/wholesale/schedule/emails', async (req, res) => {
  const email = String((req.body || {}).email || '').trim().toLowerCase();
  if (!isValidEmail(email)) return res.status(400).json({ error: 'A valid email address is required' });
  try {
    await withConnection(async conn => {
      await conn.execute(
        `MERGE INTO WHOLESALE_NOTIFY_EMAILS t
         USING (SELECT :email AS e FROM dual) d
         ON (t.EMAIL = d.e)
         WHEN NOT MATCHED THEN INSERT (EMAIL) VALUES (:email)`,
        { email },
        { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.delete('/api/wholesale/schedule/emails/:email', async (req, res) => {
  // req.params.email is already URL-decoded by Express's router.
  const email = String(req.params.email).trim().toLowerCase();
  try {
    await withConnection(async conn => {
      await conn.execute(`DELETE FROM WHOLESALE_NOTIFY_EMAILS WHERE EMAIL = :email`, { email }, { autoCommit: true });
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Schedules: list / create / cancel ----
app.get('/api/wholesale/schedule', async (req, res) => {
  try {
    const rows = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT SCHEDULE_ID, RUN_AT, RECURRENCE, TEST_ONLY, FLYER_MODE, EMAILS, STATUS, LAST_RUN_AT, LAST_RESULT, CREATED_AT
         FROM WHOLESALE_SCHEDULES ORDER BY RUN_AT DESC`
      );
      return lower(result.rows);
    });
    res.json({ schedules: rows });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.post('/api/wholesale/schedule', async (req, res) => {
  try {
    const { run_at, recurrence, test_only, flyer_mode, emails } = req.body || {};
    const runAtDate = new Date(run_at);
    if (!run_at || isNaN(runAtDate.getTime())) {
      return res.status(400).json({ error: 'A valid run_at date/time is required' });
    }
    const rec = ['ONCE', 'DAILY', 'WEEKLY'].includes(String(recurrence || '').toUpperCase())
      ? String(recurrence).toUpperCase() : 'ONCE';
    // Same Whole (every dept except Wholesale Vegetable) / Veg (Wholesale
    // Vegetable only) choice as the on-screen toggle — see
    // setWholesaleFlyerMode / isWholesaleVegRowServer. Defaults to WHOLE
    // for anything unrecognised, matching the column's DB default.
    const flyerMode = String(flyer_mode || '').toUpperCase() === 'VEG' ? 'VEG' : 'WHOLE';
    const emailList = (Array.isArray(emails) ? emails : []).map(e => String(e).trim().toLowerCase()).filter(isValidEmail);
    if (emailList.length === 0) {
      return res.status(400).json({ error: 'At least one valid recipient email is required' });
    }
    const scheduleId = await withConnection(async conn => {
      const result = await conn.execute(
        `INSERT INTO WHOLESALE_SCHEDULES (RUN_AT, RECURRENCE, TEST_ONLY, FLYER_MODE, EMAILS)
         VALUES (:runAt, :recurrence, :testOnly, :flyerMode, :emails)
         RETURNING SCHEDULE_ID INTO :scheduleId`,
        {
          runAt: runAtDate,
          recurrence: rec,
          testOnly: test_only ? 1 : 0,
          flyerMode,
          emails: emailList.join(','),
          scheduleId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        },
        { autoCommit: true }
      );
      return result.outBinds.scheduleId[0];
    });
    res.json({ ok: true, schedule_id: scheduleId });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.delete('/api/wholesale/schedule/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'valid schedule id is required' });
  try {
    const result = await withConnection(conn => conn.execute(
      `UPDATE WHOLESALE_SCHEDULES SET STATUS = 'CANCELLED' WHERE SCHEDULE_ID = :id AND STATUS = 'PENDING'`,
      { id },
      { autoCommit: true }
    ));
    if (result.rowsAffected === 0) {
      return res.status(400).json({ error: 'Only a pending, not-yet-run schedule can be cancelled' });
    }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- "×" on a history entry: permanently removes it from the schedule
//      list so old Done/Failed/Cancelled runs stop cluttering the list.
//      Different from the cancel endpoint above, which only ever flips a
//      still-PENDING row to CANCELLED (it doesn't remove anything) — this
//      one actually deletes the row and works on any status, including one
//      that's currently RUNNING (dismissing it from view doesn't affect
//      the run already in flight, which keeps going and just won't have
//      anywhere to write its result back to).
app.delete('/api/wholesale/schedule/:id/dismiss', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'valid schedule id is required' });
  try {
    const result = await withConnection(conn => conn.execute(
      `DELETE FROM WHOLESALE_SCHEDULES WHERE SCHEDULE_ID = :id`,
      { id },
      { autoCommit: true }
    ));
    if (result.rowsAffected === 0) {
      return res.status(404).json({ error: 'Schedule not found' });
    }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---- Server-side reproduction of the on-screen "Download CSV" export
   logic (see downloadWholesaleCSV / wholesaleExportRows / wholesaleCsvSellingPrice
   in the frontend), so a scheduled run produces byte-for-byte the same
   kind of file a manual click would — including respecting any Blocked
   selling prices from WHOLESALE_PRICE_LOCK. Only difference: a scheduled
   run always covers every row (a manual click's "Test" mode only takes
   whatever's first in the currently-searched/filtered table on someone's
   screen, which doesn't apply here). ---- */
function wholesaleIncVatPriceServer(netPrice, isVat) {
  const STANDARD_VAT_RATE = 0.20;
  return isVat ? netPrice * (1 + STANDARD_VAT_RATE) : netPrice;
}
function csvEscapeField(v) {
  return '"' + String(v === undefined || v === null ? '' : v).replace(/"/g, '""') + '"';
}
// Mirrors isWholesaleVegRow on the frontend, same case-insensitive match on
// the department name so a scheduled Veg run and a manual Flyer Veg
// download always agree on which rows count as "Wholesale Vegetable".
function isWholesaleVegRowServer(r) {
  return /vegetable/i.test(r.department_name || '');
}
function buildWholesaleCsvText(pricingRows, locks, testOnly) {
  const headers = ['Description as per Vector', 'Qty per Box', 'Cost / Unit', 'Selling Price', 'Barcode', 'Department', 'Supplier'];
  const dataRows = pricingRows.map(r => {
    const lock = locks[r.stock_name];
    // Default (unlocked) selling price is the freshly-synced Trade 3 net
    // price, exactly like a row nobody has touched on screen yet. A locked
    // row uses whatever selling price was blocked/last saved for it.
    const netPrice = lock && lock.price !== null && lock.price !== undefined
      ? Number(lock.price)
      : (r.price_net === null || r.price_net === undefined ? null : Number(r.price_net));
    const isVat = r.vatid === 1;
    return {
      'Description as per Vector': r.stock_name,
      'Qty per Box': r.pack_size === null || r.pack_size === undefined ? '' : r.pack_size,
      'Cost / Unit': r.suppcost_net === null || r.suppcost_net === undefined ? '' : Number(r.suppcost_net).toFixed(2),
      'Selling Price': netPrice === null ? '' : wholesaleIncVatPriceServer(netPrice, isVat).toFixed(2),
      'Barcode': r.barcode || '',
      'Department': r.department_name || '',
      'Supplier': r.supplier_name || ''
    };
  });
  const rows = testOnly ? dataRows.slice(0, 1) : dataRows;
  const csvLines = [headers.join(',')].concat(rows.map(row => headers.map(h => csvEscapeField(row[h])).join(',')));
  return { headers, rows, csvText: csvLines.join('\n') };
}

// ---- Background runner: checks every WHOLESALE_SCHEDULE_POLL_MS for due
//      schedules, queues the CSV the same way a manual click does, waits
//      for the till to process it, then emails the outcome. ----
const WHOLESALE_SCHEDULE_POLL_MS = 60 * 1000;       // how often to check for due schedules
const WHOLESALE_IMPORT_POLL_MS = 15 * 1000;         // how often to check the till's progress on a queued file
const WHOLESALE_IMPORT_TIMEOUT_MS = 15 * 60 * 1000; // give up waiting after this long (till may be offline)

function nextRecurrenceRunAt(fromDate, recurrence) {
  const next = new Date(fromDate);
  const stepMs = recurrence === 'WEEKLY' ? 7 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  // Keep stepping forward until it's back in the future — avoids a burst
  // of catch-up runs if the server was offline when one or more
  // occurrences were due.
  while (next.getTime() <= Date.now()) next.setTime(next.getTime() + stepMs);
  return next;
}

async function runOneWholesaleSchedule(schedule) {
  // Safety net: the flyer choice (Whole / Veg) must always come from the saved
  // schedule row. If the caller didn't load it, read it here rather than
  // silently defaulting to WHOLE (that default is what caused Veg schedules
  // to update the normal list).
  if (schedule.flyer_mode === undefined || schedule.flyer_mode === null) {
    try {
      const fm = await withConnection(async conn => {
        const r = await conn.execute(`SELECT FLYER_MODE FROM WHOLESALE_SCHEDULES WHERE SCHEDULE_ID = :id`, { id: schedule.schedule_id });
        return r.rows.length ? lower(r.rows)[0].flyer_mode : null;
      });
      if (fm) schedule.flyer_mode = fm;
    } catch (e) { console.error('Could not re-read FLYER_MODE for schedule', schedule.schedule_id, e.message); }
  }
  const emails = (schedule.emails || '').split(',').map(e => e.trim()).filter(Boolean);
  const testOnly = !!schedule.test_only;
  const flyerMode = String(schedule.flyer_mode || 'WHOLE').toUpperCase() === 'VEG' ? 'VEG' : 'WHOLE';
  const flyerModeLabel = flyerMode === 'VEG' ? 'Flyer Veg' : 'Flyer Whole';
  let finalStatus = 'DONE';
  let resultMessage = '';
  try {
    const allPricingRows = await getWholesalePricingRows(true); // always fresh for a scheduled run
    // Same Whole/Veg split as the on-screen toggle: Whole = every department
    // except Wholesale Vegetable, Veg = Wholesale Vegetable only.
    const pricingRows = allPricingRows.filter(r => flyerMode === 'VEG' ? isWholesaleVegRowServer(r) : !isWholesaleVegRowServer(r));
    const locks = await withConnection(conn => getWholesalePriceLocks(conn));
    const { rows, csvText } = buildWholesaleCsvText(pricingRows, locks, testOnly);
    const deptSummary = Array.from(new Set(rows.map(r => r['Department'] || 'Other'))).slice(0, 6).join(', ');
    console.log(`[wholesale-schedule ${schedule.schedule_id}] mode=${flyerMode} rows=${rows.length} depts=${deptSummary}`);
    if (rows.length === 0) {
      finalStatus = 'FAILED';
      resultMessage = `Nothing to export — the ${flyerModeLabel} list was empty at run time.`;
    } else {
      // Veg runs use their own file name so it's obvious in Vector's File Import
      // window (and the queue/logs) which list is being imported. The till
      // scripts take the name from the queue, so nothing there depends on it.
      const filePrefix = flyerMode === 'VEG' ? 'wholesale-veg-price-update' : 'wholesale-price-update';
      const fileName = testOnly ? `${filePrefix}-test.csv` : `${filePrefix}.csv`;
      const queueId = await withConnection(conn => queueVectorImport(conn, { file_name: fileName, csv_content: csvText, type: 'WHOLESALE' }));

      // Wait for the till's poller + vector_price_import.ps1 to pick it up
      // and finish, same states the on-screen status modal watches for.
      const startedAt = Date.now();
      let last = { status: 'QUEUED', status_message: '', error_message: '' };
      while (Date.now() - startedAt < WHOLESALE_IMPORT_TIMEOUT_MS) {
        await sleep(WHOLESALE_IMPORT_POLL_MS);
        const row = await withConnection(async conn => {
          const result = await conn.execute(
            `SELECT STATUS, STATUS_MESSAGE, ERROR_MESSAGE FROM VECTOR_IMPORT_QUEUE WHERE QUEUE_ID = :id`,
            { id: queueId }
          );
          return result.rows.length ? lower(result.rows)[0] : null;
        });
        if (!row) break;
        last = row;
        if (row.status === 'COMPLETED' || row.status === 'FAILED') break;
      }
      if (last.status === 'COMPLETED') {
        finalStatus = 'DONE';
        resultMessage = `Queued ${rows.length} row(s) (${flyerModeLabel}; ${deptSummary}) as ${fileName} and Vector confirmed the import completed. ` + (last.status_message || '');
      } else if (last.status === 'FAILED') {
        finalStatus = 'FAILED';
        resultMessage = `Vector import failed: ${last.error_message || last.status_message || 'no further detail given'}`;
      } else {
        finalStatus = 'FAILED';
        resultMessage = `Queued ${rows.length} row(s) (${flyerModeLabel}; ${deptSummary}) as ${fileName}, but the till had not picked it up/finished within ${Math.round(WHOLESALE_IMPORT_TIMEOUT_MS / 60000)} minutes (last status: ${last.status}). Check that the till's poller and vector_price_import.ps1 are running.`;
      }
    }
  } catch (e) {
    console.error('Scheduled wholesale export failed', e);
    finalStatus = 'FAILED';
    resultMessage = 'Unexpected error: ' + e.message;
  }

  if (emails.length) {
    const subject = `Wholesale ${testOnly ? 'Test ' : ''}Price Update (${flyerModeLabel}) — ${finalStatus === 'DONE' ? 'Completed' : 'Failed'}`;
    const bodyText = `Scheduled Wholesale Pricing List ${testOnly ? 'test ' : ''}CSV run: ${finalStatus}\n\n${resultMessage}\n\nRun at: ${new Date().toLocaleString('en-GB', { timeZone: 'Europe/London' })} (UK time)`;
    try {
      const mailResult = await sendMail({ to: emails, subject, text: bodyText, html: `<p>${bodyText.replace(/\n/g, '<br>')}</p>` });
      // Surfaced in the "Scheduled & recent runs" list in the UI, so a
      // missing email isn't a silent mystery — if SMTP isn't configured
      // (or nodemailer isn't installed) this makes that visible right next
      // to the run instead of only appearing in the server console log.
      resultMessage += mailResult.sent
        ? ` (emailed to ${emails.join(', ')})`
        : ` (email NOT sent — ${mailResult.reason || 'unknown reason'}; check BREVO_API_KEY and MAIL_FROM env vars)`;
    } catch (e) {
      console.error('Could not send wholesale schedule result email', e);
      resultMessage += ` (email NOT sent — ${e.message})`;
    }
  }

  await withConnection(async conn => {
    if (schedule.recurrence === 'ONCE') {
      await conn.execute(
        `UPDATE WHOLESALE_SCHEDULES SET STATUS = :status, LAST_RUN_AT = SYSTIMESTAMP, LAST_RESULT = :result WHERE SCHEDULE_ID = :id`,
        { status: finalStatus, result: resultMessage.slice(0, 4000), id: schedule.schedule_id },
        { autoCommit: true }
      );
    } else {
      const nextRun = nextRecurrenceRunAt(schedule.run_at, schedule.recurrence);
      await conn.execute(
        `UPDATE WHOLESALE_SCHEDULES SET STATUS = 'PENDING', RUN_AT = :nextRun, LAST_RUN_AT = SYSTIMESTAMP, LAST_RESULT = :result WHERE SCHEDULE_ID = :id`,
        { nextRun, result: resultMessage.slice(0, 4000), id: schedule.schedule_id },
        { autoCommit: true }
      );
    }
  });
}

let wholesaleSchedulerRunning = false;
async function pollWholesaleSchedules() {
  if (wholesaleSchedulerRunning) return; // don't overlap if a previous tick is still mid-run
  wholesaleSchedulerRunning = true;
  try {
    const due = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT SCHEDULE_ID, RUN_AT, RECURRENCE, TEST_ONLY, FLYER_MODE, EMAILS
         FROM WHOLESALE_SCHEDULES WHERE STATUS = 'PENDING' AND RUN_AT <= SYSTIMESTAMP`
      );
      return lower(result.rows);
    });
    for (const schedule of due) {
      // Atomically claim it (guards against a second overlapping tick / instance
      // picking up the same row) before doing the slow queue-and-wait work.
      const claimed = await withConnection(async conn => {
        const result = await conn.execute(
          `UPDATE WHOLESALE_SCHEDULES SET STATUS = 'RUNNING' WHERE SCHEDULE_ID = :id AND STATUS = 'PENDING'`,
          { id: schedule.schedule_id },
          { autoCommit: true }
        );
        return result.rowsAffected === 1;
      });
      if (!claimed) continue;
      await runOneWholesaleSchedule(schedule);
    }
  } catch (e) {
    console.error('Wholesale schedule poll failed', e);
  } finally {
    wholesaleSchedulerRunning = false;
  }
}
// Started from the initPool().then(...) block at the bottom of this file,
// once the connection pool actually exists — see STARTUP.

/* ---------------------------------------------------------
   WHOLESALE PRICING — SCHEDULED WHATSAPP FLYER SEND
   Sits next to the CSV "Schedule" above: lets staff pick a flyer image
   (Wholesale Colour Flyer / Wholesale Veg Flyer), write the message, tick
   which contact lists ("groups") it goes to, and choose a date/time — the
   server then sends it automatically at that time, exactly the way the
   WhatsApp Broadcast page's Image send does (same approved templates, same
   env vars, same per-contact results), just without anyone clicking Send.

   Which image goes out:
     - If the schedule was created with a custom image, that image is
       stored on the schedule row and sent as-is.
     - Otherwise the flyer's saved default image (WHATSAPP_FLYER_IMAGES,
       the same one the Broadcast page uses) is looked up at SEND time — so
       if someone updates the default between scheduling and sending, the
       newer image goes out.

   Every route below lives under /api/wholesale/, so the existing
   "wholesale" permission (see resolvePortalModule) is all a staff member
   needs — they do NOT also need the separate "WhatsApp Broadcast" section
   ticked. That's also why the contact lists and saved flyer images are
   exposed through /options below rather than reusing /api/whatsapp/*.

   Table (created automatically on boot by ensureWholesaleWhatsappScheduleTable
   — no manual SQL needed; shown here for reference only):
     CREATE TABLE WHOLESALE_WA_SCHEDULES (
       SCHEDULE_ID    NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       RUN_AT         TIMESTAMP NOT NULL,
       RECURRENCE     VARCHAR2(20) DEFAULT 'ONCE' NOT NULL,   -- ONCE | DAILY | WEEKLY
       FLYER_KEY      VARCHAR2(20) NOT NULL,                  -- colour | veg
       MESSAGE        VARCHAR2(4000) NOT NULL,                -- fills the template's {{1}}
       LIST_IDS       VARCHAR2(1000) NOT NULL,                -- comma-separated WHATSAPP_LISTS.LIST_ID
       IMAGE_DATA     CLOB,                                   -- optional custom image (data URL); NULL = use the flyer's saved default
       IMAGE_FILENAME VARCHAR2(300),
       STATUS         VARCHAR2(20) DEFAULT 'PENDING' NOT NULL, -- PENDING|RUNNING|DONE|FAILED|CANCELLED
       LAST_RUN_AT    TIMESTAMP,
       LAST_RESULT    VARCHAR2(4000),
       CREATED_BY     VARCHAR2(200),
       CREATED_AT     TIMESTAMP DEFAULT SYSTIMESTAMP
     );

   Depends on the WHATSAPP_LISTS / WHATSAPP_CONTACTS / WHATSAPP_FLYER_IMAGES
   tables and the WHATSAPP_* env vars already documented under WHATSAPP
   BROADCAST further down this file.
   --------------------------------------------------------- */
const WA_SCHEDULE_FLYERS = {
  colour: { label: 'Wholesale Colour Flyer' },
  veg:    { label: 'Wholesale Veg Flyer' }
};
const WA_SCHEDULE_MAX_IMAGE_BYTES = 5 * 1024 * 1024; // WhatsApp's own image limit
const WA_SCHEDULE_MAX_MESSAGE_CHARS = 1024;          // Meta's limit for a template body variable
const WHOLESALE_WA_SCHEDULE_POLL_MS = 60 * 1000;     // how often to check for due WhatsApp schedules

// Oracle hands a CLOB back as a Lob stream unless it's read explicitly; this
// accepts either shape (same handling as GET /api/whatsapp/flyer-images).
async function clobToString(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return v;
  return await v.getData();
}

// Splits a "data:image/png;base64,...." URL into its parts. Only JPEG/PNG
// are accepted because those are the only image types WhatsApp's Cloud API
// takes — anything else (WebP, GIF, HEIC…) would only fail later at send
// time with nobody watching, so it's rejected up front instead.
function parseImageDataUrl(dataUrl) {
  const s = String(dataUrl || '');
  const comma = s.indexOf(',');
  if (comma < 0) return null;
  const header = /^data:(image\/(?:jpeg|jpg|png));base64$/i.exec(s.slice(0, comma));
  if (!header) return null;
  const base64 = s.slice(comma + 1);
  if (!base64) return null;
  const mime = header[1].toLowerCase();
  return {
    mimeType: mime === 'image/jpg' ? 'image/jpeg' : mime,
    base64,
    bytes: Math.floor(base64.length * 3 / 4)
  };
}

// Which approved template (and language) a given flyer goes out under.
// Deliberately identical to the resolution inside POST /api/whatsapp/send
// for an Image message, so a scheduled send and a manual Broadcast send of
// the same flyer always use the same template. Throws with a readable
// message if the env var for that flyer isn't set.
function whatsappFlyerTemplateFor(flyerKey) {
  const templateEnvKey = flyerKey === 'veg' ? 'WHATSAPP_TEMPLATE_IMAGE_VEG' : 'WHATSAPP_TEMPLATE_IMAGE_COLOUR';
  const templateName = process.env[templateEnvKey]
    || (flyerKey === 'colour' ? process.env.WHATSAPP_TEMPLATE_IMAGE : undefined);
  if (!templateName) {
    throw new Error(`No approved template configured for this flyer — set the ${templateEnvKey} environment variable to your approved template name.`);
  }
  const languageEnvKey = flyerKey === 'veg' ? 'WHATSAPP_TEMPLATE_LANGUAGE_IMAGE_VEG' : 'WHATSAPP_TEMPLATE_LANGUAGE_IMAGE_COLOUR';
  const languageCode = process.env[languageEnvKey]
    || (flyerKey === 'colour' ? process.env.WHATSAPP_TEMPLATE_LANGUAGE_IMAGE : undefined)
    || process.env.WHATSAPP_TEMPLATE_LANGUAGE
    || 'en_GB';
  return { templateName, languageCode };
}

function parseWaScheduleListIds(str) {
  return String(str || '').split(',').map(s => Number(s.trim())).filter(n => Number.isInteger(n) && n > 0);
}

async function ensureWholesaleWaFlyerPrefs() {
  const sql = `CREATE TABLE WHOLESALE_WA_FLYER_PREFS (
       FLYER_KEY  VARCHAR2(20) PRIMARY KEY,
       MESSAGE    VARCHAR2(4000),
       UPDATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP
     )`;
  await withConnection(async conn => {
    try {
      await conn.execute(sql, {}, { autoCommit: true });
      console.log('[wholesale-wa-schedule] applied: CREATE TABLE WHOLESALE_WA_FLYER_PREFS');
    } catch (e) {
      if (e.errorNum !== 955) console.error('[wholesale-wa-schedule] prefs schema error:', e.message);
    }
  });
}

async function ensureWholesaleWhatsappScheduleTable() {
  const statements = [
    `CREATE TABLE WHOLESALE_WA_SCHEDULES (
       SCHEDULE_ID    NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       RUN_AT         TIMESTAMP NOT NULL,
       RECURRENCE     VARCHAR2(20) DEFAULT 'ONCE' NOT NULL,
       FLYER_KEY      VARCHAR2(20) NOT NULL,
       MESSAGE        VARCHAR2(4000) NOT NULL,
       LIST_IDS       VARCHAR2(1000) NOT NULL,
       IMAGE_DATA     CLOB,
       IMAGE_FILENAME VARCHAR2(300),
       STATUS         VARCHAR2(20) DEFAULT 'PENDING' NOT NULL,
       LAST_RUN_AT    TIMESTAMP,
       LAST_RESULT    VARCHAR2(4000),
       CREATED_BY     VARCHAR2(200),
       CREATED_AT     TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `CREATE INDEX WHOLESALE_WA_SCHED_IX ON WHOLESALE_WA_SCHEDULES (STATUS, RUN_AT)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[wholesale-wa-schedule] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        // 955 = object already exists (made on an earlier boot) — expected.
        if (e.errorNum !== 955) console.error('[wholesale-wa-schedule] schema error:', e.message);
      }
    }
  });
}

// A server restart / redeploy in the middle of a send leaves that row stuck
// on RUNNING forever. It can't be safely re-run automatically (some contacts
// may already have the message — re-sending would double-message them), so
// on boot such rows are closed off with an explanatory note instead: a ONCE
// schedule becomes FAILED, a repeating one goes back to PENDING for its next
// occurrence.
async function recoverStaleWholesaleWhatsappRuns() {
  const note = 'Interrupted by a server restart while sending — some contacts may already have received it, so check before re-scheduling.';
  await withConnection(async conn => {
    const result = await conn.execute(
      `SELECT SCHEDULE_ID, RUN_AT, RECURRENCE FROM WHOLESALE_WA_SCHEDULES WHERE STATUS = 'RUNNING'`
    );
    for (const s of lower(result.rows)) {
      if (s.recurrence === 'ONCE') {
        await conn.execute(
          `UPDATE WHOLESALE_WA_SCHEDULES SET STATUS = 'FAILED', LAST_RUN_AT = SYSTIMESTAMP, LAST_RESULT = :result WHERE SCHEDULE_ID = :id`,
          { result: note, id: s.schedule_id },
          { autoCommit: true }
        );
      } else {
        await conn.execute(
          `UPDATE WHOLESALE_WA_SCHEDULES SET STATUS = 'PENDING', RUN_AT = :nextRun, LAST_RUN_AT = SYSTIMESTAMP, LAST_RESULT = :result WHERE SCHEDULE_ID = :id`,
          { nextRun: nextRecurrenceRunAt(s.run_at, s.recurrence), result: note, id: s.schedule_id },
          { autoCommit: true }
        );
      }
      console.warn('[wholesale-wa-schedule] recovered stale RUNNING schedule', s.schedule_id);
    }
  });
}

// ---- Everything the "WhatsApp Schedule" modal needs to draw itself: the
//      contact lists (with live counts) and each flyer's saved default image. ----
app.get('/api/wholesale/whatsapp-schedule/options', async (req, res) => {
  try {
    const out = await withConnection(async conn => {
      const listsResult = await conn.execute(
        `SELECT L.LIST_ID, L.NAME, COUNT(C.CONTACT_ID) AS CONTACT_COUNT
           FROM WHATSAPP_LISTS L
           LEFT JOIN WHATSAPP_CONTACTS C ON C.LIST_ID = L.LIST_ID
          GROUP BY L.LIST_ID, L.NAME
          ORDER BY L.NAME`
      );
      const imgResult = await conn.execute(`SELECT FLYER_KEY, IMAGE_DATA, FILENAME FROM WHATSAPP_FLYER_IMAGES`);
      const msgResult = await conn.execute(`SELECT FLYER_KEY, MESSAGE FROM WHOLESALE_WA_FLYER_PREFS`);
      const flyers = {};
      for (const r of lower(imgResult.rows)) {
        flyers[r.flyer_key] = { data: await clobToString(r.image_data), filename: r.filename || null };
      }
      const messages = {};
      for (const r of lower(msgResult.rows)) messages[r.flyer_key] = r.message || '';
      return { lists: lower(listsResult.rows), flyers, messages };
    });
    res.json({ ...out, configured: whatsappConfigured() });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// The picture and message stay with the flyer until someone replaces them.
// The picture is the same saved default the broadcast page uses, so a later
// Replace is what a pending schedule sends. The message is scheduler-only.
app.post('/api/wholesale/whatsapp-schedule/flyer', async (req, res) => {
  const body = req.body || {};
  const flyerKey = String(body.flyer || '').toLowerCase();
  if (!WA_SCHEDULE_FLYERS[flyerKey]) {
    return res.status(400).json({ error: 'Choose the Wholesale Colour Flyer or the Wholesale Veg Flyer' });
  }
  const hasImage = body.image && body.image.data;
  const hasMessage = typeof body.message === 'string';
  if (!hasImage && !hasMessage) {
    return res.status(400).json({ error: 'Send a picture or a message to save' });
  }
  let imageData = null;
  let imageFilename = null;
  if (hasImage) {
    const parsed = parseImageDataUrl(body.image.data);
    if (!parsed) {
      return res.status(400).json({ error: 'The chosen image must be a JPG or PNG — those are the only image types WhatsApp accepts' });
    }
    if (parsed.bytes > WA_SCHEDULE_MAX_IMAGE_BYTES) {
      return res.status(400).json({ error: 'The chosen image is too large — WhatsApp allows up to 5MB for an image' });
    }
    imageData = body.image.data;
    imageFilename = String(body.image.filename || '').slice(0, 300) || null;
  }
  const message = hasMessage ? String(body.message).slice(0, WA_SCHEDULE_MAX_MESSAGE_CHARS) : null;
  try {
    await withConnection(async conn => {
      if (hasImage) {
        const existing = await conn.execute(
          `SELECT FLYER_KEY FROM WHATSAPP_FLYER_IMAGES WHERE FLYER_KEY = :flyerKey`,
          { flyerKey }
        );
        if (existing.rows.length === 0) {
          await conn.execute(
            `INSERT INTO WHATSAPP_FLYER_IMAGES (FLYER_KEY, IMAGE_DATA, FILENAME, UPDATED_AT)
             VALUES (:flyerKey, :imageData, :filename, SYSTIMESTAMP)`,
            { flyerKey, imageData: { val: imageData, type: oracledb.CLOB }, filename: imageFilename },
            { autoCommit: true }
          );
        } else {
          await conn.execute(
            `UPDATE WHATSAPP_FLYER_IMAGES
                SET IMAGE_DATA = :imageData, FILENAME = :filename, UPDATED_AT = SYSTIMESTAMP
              WHERE FLYER_KEY = :flyerKey`,
            { flyerKey, imageData: { val: imageData, type: oracledb.CLOB }, filename: imageFilename },
            { autoCommit: true }
          );
        }
      }
      if (hasMessage) {
        await conn.execute(
          `MERGE INTO WHOLESALE_WA_FLYER_PREFS t
           USING (SELECT :flyerKey AS k FROM dual) d
           ON (t.FLYER_KEY = d.k)
           WHEN MATCHED THEN UPDATE SET t.MESSAGE = :message, t.UPDATED_AT = SYSTIMESTAMP
           WHEN NOT MATCHED THEN INSERT (FLYER_KEY, MESSAGE) VALUES (:flyerKey, :message)`,
          { flyerKey, message },
          { autoCommit: true }
        );
      }
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Schedules: list / create / cancel / dismiss ----
app.get('/api/wholesale/whatsapp-schedule', async (req, res) => {
  try {
    const out = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT SCHEDULE_ID, RUN_AT, RECURRENCE, FLYER_KEY, MESSAGE, LIST_IDS, IMAGE_FILENAME,
                CASE WHEN IMAGE_DATA IS NULL THEN 0 ELSE 1 END AS HAS_CUSTOM_IMAGE,
                STATUS, LAST_RUN_AT, LAST_RESULT, CREATED_BY, CREATED_AT
           FROM WHOLESALE_WA_SCHEDULES
          ORDER BY RUN_AT DESC
          FETCH FIRST 100 ROWS ONLY`
      );
      const listsResult = await conn.execute(`SELECT LIST_ID, NAME FROM WHATSAPP_LISTS`);
      const nameById = {};
      for (const l of lower(listsResult.rows)) nameById[l.list_id] = l.name;
      return lower(result.rows).map(s => ({
        ...s,
        list_names: parseWaScheduleListIds(s.list_ids).map(id => nameById[id] || '(deleted list)')
      }));
    });
    res.json({ schedules: out });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/wholesale/whatsapp-schedule', async (req, res) => {
  try {
    if (!whatsappConfigured()) {
      return res.status(500).json({
        error: 'WhatsApp is not configured on the server yet — add WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID as environment variables.'
      });
    }
    const { run_at, recurrence, flyer, message, list_ids, image } = req.body || {};

    const runAtDate = new Date(run_at);
    if (!run_at || isNaN(runAtDate.getTime())) {
      return res.status(400).json({ error: 'A valid date/time is required' });
    }
    // A minute of grace so "right now" from a slow click isn't rejected. Sending
    // straight away is what the WhatsApp Broadcast page is for.
    if (runAtDate.getTime() < Date.now() - 60 * 1000) {
      return res.status(400).json({ error: 'That date/time is in the past — pick a time in the future (to send right now, use the WhatsApp Broadcast page)' });
    }
    const rec = ['ONCE', 'DAILY', 'WEEKLY'].includes(String(recurrence || '').toUpperCase())
      ? String(recurrence).toUpperCase() : 'ONCE';

    const flyerKey = String(flyer || '').toLowerCase();
    if (!WA_SCHEDULE_FLYERS[flyerKey]) {
      return res.status(400).json({ error: 'Choose which flyer to send — Wholesale Colour Flyer or Wholesale Veg Flyer' });
    }
    // Fail now (while someone's looking at the screen) rather than at send
    // time (when nobody is) if this flyer has no approved template set up.
    try { whatsappFlyerTemplateFor(flyerKey); }
    catch (e) { return res.status(400).json({ error: e.message }); }

    const text = String(message || '').trim();
    if (!text) {
      // Same rule as the Broadcast page: the message fills the template's
      // {{1}} variable and Meta rejects a template send with it left blank.
      return res.status(400).json({ error: 'Write a message — it fills the template, so it\'s required even when sending an image' });
    }
    if (text.length > WA_SCHEDULE_MAX_MESSAGE_CHARS) {
      return res.status(400).json({ error: `Message is too long — WhatsApp allows up to ${WA_SCHEDULE_MAX_MESSAGE_CHARS} characters here` });
    }

    const listIds = [...new Set((Array.isArray(list_ids) ? list_ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
    if (listIds.length === 0) {
      return res.status(400).json({ error: 'Select at least one contact group to send to' });
    }

    // Optional custom image for this schedule.
    let imageData = null;
    let imageFilename = null;
    if (image && image.data) {
      const parsed = parseImageDataUrl(image.data);
      if (!parsed) {
        return res.status(400).json({ error: 'The chosen image must be a JPG or PNG — those are the only image types WhatsApp accepts' });
      }
      if (parsed.bytes > WA_SCHEDULE_MAX_IMAGE_BYTES) {
        return res.status(400).json({ error: 'The chosen image is too large — WhatsApp allows up to 5MB for an image' });
      }
      imageData = image.data;
      imageFilename = String(image.filename || '').slice(0, 300) || null;
    }

    const createdBy = (req.portalUser && req.portalUser.name) ? String(req.portalUser.name).slice(0, 200) : null;
    const outcome = await withConnection(async conn => {
      if (!imageData) {
        const def = await conn.execute(
          `SELECT COUNT(*) AS N FROM WHATSAPP_FLYER_IMAGES WHERE FLYER_KEY = :k AND IMAGE_DATA IS NOT NULL`,
          { k: flyerKey }
        );
        if (Number(lower(def.rows)[0].n) === 0) {
          return { error: `No saved image for the ${WA_SCHEDULE_FLYERS[flyerKey].label} yet — choose an image for this schedule (or save a default one on the WhatsApp Broadcast page)` };
        }
      }
      const placeholders = listIds.map((_, i) => `:id${i}`).join(',');
      const binds = {};
      listIds.forEach((id, i) => { binds[`id${i}`] = id; });
      const cnt = await conn.execute(
        `SELECT COUNT(DISTINCT PHONE) AS N FROM WHATSAPP_CONTACTS WHERE LIST_ID IN (${placeholders})`,
        binds
      );
      if (Number(lower(cnt.rows)[0].n) === 0) {
        return { error: 'The selected group(s) have no saved contacts to send to' };
      }
      const result = await conn.execute(
        `INSERT INTO WHOLESALE_WA_SCHEDULES
           (RUN_AT, RECURRENCE, FLYER_KEY, MESSAGE, LIST_IDS, IMAGE_DATA, IMAGE_FILENAME, CREATED_BY)
         VALUES (:runAt, :recurrence, :flyerKey, :message, :listIds, :imageData, :imageFilename, :createdBy)
         RETURNING SCHEDULE_ID INTO :scheduleId`,
        {
          runAt: runAtDate,
          recurrence: rec,
          flyerKey,
          message: text,
          listIds: listIds.join(','),
          imageData: { val: imageData, type: oracledb.CLOB },
          imageFilename,
          createdBy,
          scheduleId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        },
        { autoCommit: true }
      );
      return { scheduleId: result.outBinds.scheduleId[0] };
    });
    if (outcome.error) return res.status(400).json({ error: outcome.error });
    res.json({ ok: true, schedule_id: outcome.scheduleId });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.delete('/api/wholesale/whatsapp-schedule/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'valid schedule id is required' });
  try {
    const result = await withConnection(conn => conn.execute(
      `UPDATE WHOLESALE_WA_SCHEDULES SET STATUS = 'CANCELLED' WHERE SCHEDULE_ID = :id AND STATUS = 'PENDING'`,
      { id },
      { autoCommit: true }
    ));
    if (result.rowsAffected === 0) {
      return res.status(400).json({ error: 'Only a pending, not-yet-run schedule can be cancelled' });
    }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// "×" on a history entry — permanently removes the row (same idea as
// /api/wholesale/schedule/:id/dismiss above).
app.delete('/api/wholesale/whatsapp-schedule/:id/dismiss', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'valid schedule id is required' });
  try {
    const result = await withConnection(conn => conn.execute(
      `DELETE FROM WHOLESALE_WA_SCHEDULES WHERE SCHEDULE_ID = :id`,
      { id },
      { autoCommit: true }
    ));
    if (result.rowsAffected === 0) {
      return res.status(404).json({ error: 'Schedule not found' });
    }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- The actual send for one due schedule. Mirrors POST /api/whatsapp/send
//      (Image type): upload the image to Meta once, then one approved-template
//      message per contact across the chosen lists, de-duplicated by phone so
//      the same number saved in two lists is only messaged (and billed) once. ----
async function runOneWholesaleWhatsappSchedule(schedule) {
  let finalStatus = 'DONE';
  let resultMessage = '';
  try {
    if (!whatsappConfigured()) {
      throw new Error('WhatsApp is not configured on the server (WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID missing).');
    }
    const flyerKey = WA_SCHEDULE_FLYERS[schedule.flyer_key] ? schedule.flyer_key : null;
    if (!flyerKey) throw new Error(`Unknown flyer "${schedule.flyer_key}".`);
    const flyerLabel = WA_SCHEDULE_FLYERS[flyerKey].label;
    const { templateName, languageCode } = whatsappFlyerTemplateFor(flyerKey);
    const listIds = parseWaScheduleListIds(schedule.list_ids);
    if (listIds.length === 0) throw new Error('This schedule has no contact groups selected.');

    // Load the image (custom one on the schedule, else the flyer's current
    // saved default) and the recipients in one connection.
    const { imageDataUrl, imageFilename, contacts, listNames } = await withConnection(async conn => {
      let dataUrl = null;
      let filename = null;
      if (schedule.has_custom_image) {
        const r = await conn.execute(
          `SELECT IMAGE_DATA, IMAGE_FILENAME FROM WHOLESALE_WA_SCHEDULES WHERE SCHEDULE_ID = :id`,
          { id: schedule.schedule_id }
        );
        const row = lower(r.rows)[0];
        if (row) { dataUrl = await clobToString(row.image_data); filename = row.image_filename; }
      } else {
        const r = await conn.execute(
          `SELECT IMAGE_DATA, FILENAME FROM WHATSAPP_FLYER_IMAGES WHERE FLYER_KEY = :k`,
          { k: flyerKey }
        );
        const row = lower(r.rows)[0];
        if (row) { dataUrl = await clobToString(row.image_data); filename = row.filename; }
      }

      const placeholders = listIds.map((_, i) => `:id${i}`).join(',');
      const binds = {};
      listIds.forEach((id, i) => { binds[`id${i}`] = id; });
      const contactsResult = await conn.execute(
        `SELECT CONTACT_ID, NAME, PHONE FROM WHATSAPP_CONTACTS WHERE LIST_ID IN (${placeholders}) ORDER BY NAME`,
        binds
      );
      const seenPhones = new Set();
      const uniqueContacts = lower(contactsResult.rows).filter(c => {
        if (seenPhones.has(c.phone)) return false;
        seenPhones.add(c.phone);
        return true;
      });
      const namesResult = await conn.execute(
        `SELECT NAME FROM WHATSAPP_LISTS WHERE LIST_ID IN (${placeholders}) ORDER BY NAME`,
        binds
      );
      return {
        imageDataUrl: dataUrl,
        imageFilename: filename,
        contacts: uniqueContacts,
        listNames: lower(namesResult.rows).map(r => r.name)
      };
    });

    if (!imageDataUrl) {
      throw new Error(schedule.has_custom_image
        ? 'The image saved on this schedule could not be read.'
        : `No saved default image for the ${flyerLabel} — upload one on the WhatsApp Broadcast page or re-schedule with a custom image.`);
    }
    const parsed = parseImageDataUrl(imageDataUrl);
    if (!parsed) throw new Error('The image for this flyer is not a valid JPG/PNG.');
    if (contacts.length === 0) {
      throw new Error('No saved contacts in the selected group(s) at send time — they may have been emptied or deleted.');
    }

    // Upload once, reuse the same media id for every recipient.
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append(
      'file',
      new Blob([Buffer.from(parsed.base64, 'base64')], { type: parsed.mimeType }),
      imageFilename || (flyerKey + '-flyer.' + (parsed.mimeType === 'image/png' ? 'png' : 'jpg'))
    );
    const uploadData = await whatsappApi('/media', { method: 'POST', body: form });
    const mediaId = uploadData.id;

    const components = [
      { type: 'header', parameters: [{ type: 'image', image: { id: mediaId } }] },
      { type: 'body', parameters: [{ type: 'text', text: schedule.message }] }
    ];

    const failures = [];
    let okCount = 0;
    for (const c of contacts) {
      try {
        await whatsappApi('/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to: c.phone,
            type: 'template',
            template: { name: templateName, language: { code: languageCode }, components }
          })
        });
        okCount++;
      } catch (e) {
        failures.push({ name: c.name, phone: c.phone, error: e.message });
      }
    }

    resultMessage = `${flyerLabel} sent to ${okCount} of ${contacts.length} contact(s) in: ${listNames.join(', ') || '(no lists)'}.`;
    if (failures.length) {
      const shown = failures.slice(0, 5).map(f => `${f.name} (${f.phone}): ${f.error}`).join('; ');
      resultMessage += ` ${failures.length} failed — ${shown}${failures.length > 5 ? `; …and ${failures.length - 5} more` : ''}.`;
    }
    // Only a total failure counts as FAILED; a partial one is still DONE with
    // the failures spelled out above (e.g. a few numbers not on WhatsApp).
    if (okCount === 0) finalStatus = 'FAILED';
  } catch (e) {
    console.error('Scheduled wholesale WhatsApp send failed', e);
    finalStatus = 'FAILED';
    resultMessage = 'Could not send: ' + e.message;
  }

  await withConnection(async conn => {
    if (schedule.recurrence === 'ONCE') {
      await conn.execute(
        `UPDATE WHOLESALE_WA_SCHEDULES SET STATUS = :status, LAST_RUN_AT = SYSTIMESTAMP, LAST_RESULT = :result WHERE SCHEDULE_ID = :id`,
        { status: finalStatus, result: resultMessage.slice(0, 4000), id: schedule.schedule_id },
        { autoCommit: true }
      );
    } else {
      const nextRun = nextRecurrenceRunAt(schedule.run_at, schedule.recurrence);
      await conn.execute(
        `UPDATE WHOLESALE_WA_SCHEDULES SET STATUS = 'PENDING', RUN_AT = :nextRun, LAST_RUN_AT = SYSTIMESTAMP, LAST_RESULT = :result WHERE SCHEDULE_ID = :id`,
        { nextRun, result: resultMessage.slice(0, 4000), id: schedule.schedule_id },
        { autoCommit: true }
      );
    }
  });
}

let wholesaleWaSchedulerRunning = false;
async function pollWholesaleWhatsappSchedules() {
  if (wholesaleWaSchedulerRunning) return; // a big send can outlast one tick — don't overlap
  wholesaleWaSchedulerRunning = true;
  try {
    const due = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT SCHEDULE_ID, RUN_AT, RECURRENCE, FLYER_KEY, MESSAGE, LIST_IDS, IMAGE_FILENAME,
                CASE WHEN IMAGE_DATA IS NULL THEN 0 ELSE 1 END AS HAS_CUSTOM_IMAGE
           FROM WHOLESALE_WA_SCHEDULES
          WHERE STATUS = 'PENDING' AND RUN_AT <= SYSTIMESTAMP
          ORDER BY RUN_AT`
      );
      return lower(result.rows);
    });
    for (const schedule of due) {
      // Atomically claim it so a second overlapping tick/instance can't send
      // the same flyer twice.
      const claimed = await withConnection(async conn => {
        const result = await conn.execute(
          `UPDATE WHOLESALE_WA_SCHEDULES SET STATUS = 'RUNNING' WHERE SCHEDULE_ID = :id AND STATUS = 'PENDING'`,
          { id: schedule.schedule_id },
          { autoCommit: true }
        );
        return result.rowsAffected === 1;
      });
      if (!claimed) continue;
      await runOneWholesaleWhatsappSchedule(schedule);
    }
  } catch (e) {
    console.error('Wholesale WhatsApp schedule poll failed', e);
  } finally {
    wholesaleWaSchedulerRunning = false;
  }
}
// Started from the initPool().then(...) block at the bottom of this file,
// once the connection pool actually exists — see STARTUP.

/* ---------------------------------------------------------
   WHOLESALE PRICING PASSWORD
   Lets the password be changed from inside the portal instead of being
   hardcoded in the frontend, so it stays in sync across every device.
   The plaintext password is NEVER stored — only a salted scrypt hash
   (format "salt:hash", both hex) goes in APP_SETTINGS, so nobody reading
   the database directly — including with full DB access — can see it.
   Requires an APP_SETTINGS table:
     CREATE TABLE APP_SETTINGS (
       SETTING_KEY   VARCHAR2(50) PRIMARY KEY,
       SETTING_VALUE VARCHAR2(200)
     );
   No seed row is required — if the row is missing, verify/change fall
   back to comparing against the 'hallan2026' default; the very first
   successful password change writes the hashed row from then on.
   --------------------------------------------------------- */
const DEFAULT_WHOLESALE_PASSWORD = process.env.DEFAULT_WHOLESALE_PASSWORD;
const DEFAULT_RESTAURANT_ADMIN_PASSWORD = process.env.DEFAULT_RESTAURANT_ADMIN_PASSWORD;
const SCRYPT_KEYLEN = 64;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPasswordAgainstStored(password, stored, defaultPassword = DEFAULT_WHOLESALE_PASSWORD) {
  if (!stored) return password === defaultPassword;
  if (!stored.includes(':')) {
    // Row predates hashing (e.g. an earlier plaintext seed insert) — compare directly.
    // It gets upgraded to a hash automatically on the next successful password change.
    return password === stored;
  }
  const hash = crypto.scryptSync(password, stored.split(':')[0], SCRYPT_KEYLEN);
  const storedHash = Buffer.from(stored.split(':')[1], 'hex');
  return hash.length === storedHash.length && crypto.timingSafeEqual(hash, storedHash);
}
async function getStoredSetting(conn, key) {
  const result = await conn.execute(
    `SELECT SETTING_VALUE FROM APP_SETTINGS WHERE SETTING_KEY = :key`,
    { key }
  );
  const rows = lower(result.rows);
  return rows.length ? rows[0].setting_value : null;
}
async function getStoredWholesalePassword(conn) {
  return getStoredSetting(conn, 'WHOLESALE_PASSWORD');
}
app.post('/api/wholesale/auth/verify', async (req, res) => {
  const { password } = req.body || {};
  try {
    const stored = await withConnection(conn => getStoredWholesalePassword(conn));
    const ok = verifyPasswordAgainstStored(password, stored);
    if (!ok) return res.json({ ok: false });
    res.json({ ok: true, grant: signSensitiveGrant('wholesale-grant', req.portalUser.userId) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/wholesale/auth/change', async (req, res) => {
  const { old_password, new_password } = req.body || {};
  if (!new_password || String(new_password).trim().length < SHARED_PASSWORD_MIN_LENGTH) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  }
  try {
    await withConnection(async conn => {
      const stored = await getStoredWholesalePassword(conn);
      if (!verifyPasswordAgainstStored(old_password, stored)) {
        const err = new Error('Current password is incorrect');
        err.statusCode = 401;
        throw err;
      }
      await conn.execute(
        `MERGE INTO APP_SETTINGS s
         USING (SELECT 'WHOLESALE_PASSWORD' AS k, :new_hash AS v FROM dual) d
         ON (s.SETTING_KEY = d.k)
         WHEN MATCHED THEN UPDATE SET s.SETTING_VALUE = d.v
         WHEN NOT MATCHED THEN INSERT (SETTING_KEY, SETTING_VALUE) VALUES (d.k, d.v)`,
        { new_hash: hashPassword(new_password.trim()) },
        { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (e) {
    if (e.statusCode === 401) {
      return res.status(401).json({ error: e.message });
    }
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/* ---------------------------------------------------------
   WHOLESALE COLOUR FLYER — saved images
   Powers the "Upload Images" / "Download Colour Flyer" buttons on the
   Wholesale Pricing List. Each image (the cover/first page, the closing
   "thank you"/last page, and one layout image per department) is stored
   as a full data URL string (e.g. "data:image/jpeg;base64,...") in a
   CLOB, keyed by a SLOT_KEY:
     'FIRST_PAGE'            — the cover page background
     'LAST_PAGE'             — the closing page background
     'DEPT::<department>'    — that department's page background
   One row per slot (uploading again overwrites it, same idea as
   APP_SETTINGS/ROTA_STATE elsewhere in this file), so every device
   always sees the latest image without piling up old versions.
   Requires this table:
     CREATE TABLE WHOLESALE_FLYER_IMAGES (
       SLOT_KEY    VARCHAR2(300) PRIMARY KEY,
       IMAGE_DATA  CLOB NOT NULL,
       UPDATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP
     );
   --------------------------------------------------------- */
app.get('/api/wholesale/flyer/images', async (req, res) => {
  try {
    const images = await withConnection(async conn => {
      const result = await conn.execute(`SELECT SLOT_KEY, IMAGE_DATA FROM WHOLESALE_FLYER_IMAGES`);
      const rows = lower(result.rows);
      const out = {};
      for (const r of rows) {
        out[r.slot_key] = typeof r.image_data === 'string' ? r.image_data : await r.image_data.getData();
      }
      return out;
    });
    res.json({ images });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/wholesale/flyer/images', async (req, res) => {
  const { slot_key, image_data } = req.body || {};
  if (!slot_key || !image_data) {
    return res.status(400).json({ error: 'slot_key and image_data are required' });
  }
  try {
    await withConnection(async conn => {
      const existing = await conn.execute(
        `SELECT SLOT_KEY FROM WHOLESALE_FLYER_IMAGES WHERE SLOT_KEY = :slot_key`,
        { slot_key }
      );
      if (existing.rows.length === 0) {
        await conn.execute(
          `INSERT INTO WHOLESALE_FLYER_IMAGES (SLOT_KEY, IMAGE_DATA, UPDATED_AT) VALUES (:slot_key, :image_data, SYSTIMESTAMP)`,
          { slot_key, image_data: { val: image_data, type: oracledb.CLOB } },
          { autoCommit: true }
        );
      } else {
        await conn.execute(
          `UPDATE WHOLESALE_FLYER_IMAGES SET IMAGE_DATA = :image_data, UPDATED_AT = SYSTIMESTAMP WHERE SLOT_KEY = :slot_key`,
          { image_data: { val: image_data, type: oracledb.CLOB }, slot_key },
          { autoCommit: true }
        );
      }
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/wholesale/flyer/images/delete', async (req, res) => {
  // POST rather than a DELETE + path param on purpose — department names
  // (used as part of the slot key) can contain spaces/slashes that are
  // awkward to round-trip through a URL segment, so the key travels in the
  // body instead (same reasoning as the auth endpoints above).
  const { slot_key } = req.body || {};
  if (!slot_key) return res.status(400).json({ error: 'slot_key is required' });
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM WHOLESALE_FLYER_IMAGES WHERE SLOT_KEY = :slot_key`,
      { slot_key },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/* ---------------------------------------------------------
   WHOLESALE SPECIAL-OFFER PICTURES AND FLYER PAGES
   One picture per wholesale product name, stored as a file in the
   OneDrive "edited" folder. Hallan Woo Push already copies that folder,
   so an upload from any staff PC can be collected. Oracle keeps the path only.
   The Scheduler saves which animation (single or multiple) is inserted
   at which flyer page. Prices are not stored here.
   --------------------------------------------------------- */
function offerStockName(raw) {
  const name = String(raw || '').replace(/[\r\n]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 500) return '';
  return name;
}
function offerMime(raw) {
  const m = String(raw || '').toLowerCase();
  if (m === 'image/jpg' || m === 'image/jpeg') return 'image/jpeg';
  if (m === 'image/png') return 'image/png';
  if (m === 'image/webp') return 'image/webp';
  return '';
}
function offerDecode(data) {
  const strip = String(data || '').replace(/^data:[^;]+;base64,/, '');
  if (!strip) return Buffer.alloc(0);
  return Buffer.from(strip, 'base64');
}
async function ensureWholesaleOfferTables() {
  const statements = [
    `CREATE TABLE WHOLESALE_OFFER_IMAGES (
       STOCK_NAME          VARCHAR2(500) PRIMARY KEY,
       DRIVE_FILE_ID       VARCHAR2(400) NOT NULL,
       THUMB_DRIVE_FILE_ID VARCHAR2(400),
       MIME                VARCHAR2(40),
       UPDATED_AT          TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `CREATE TABLE WHOLESALE_FLYER_OFFERS (
       OFFER_ID        NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       FLYER_MODE      VARCHAR2(10) NOT NULL,
       ANIMATION       VARCHAR2(10) NOT NULL,
       INSERT_AT_PAGE  NUMBER NOT NULL,
       SORT_ORDER      NUMBER NOT NULL,
       PRODUCTS_JSON   CLOB NOT NULL,
       UPDATED_AT      TIMESTAMP DEFAULT SYSTIMESTAMP
     )`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[wholesale-offers] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        if (e.errorNum !== 955) console.error('[wholesale-offers] setup error:', e.message);
      }
    }
  });
}
async function offerStockId(name) {
  const row = await withConnection(async conn => {
    const result = await conn.execute(
      `SELECT MIN(STOCKID) AS STOCKID FROM VESTOCK WHERE UPPER(TRIM(NAME)) = UPPER(TRIM(:name))`,
      { name }
    );
    return lower(result.rows)[0] || null;
  });
  const id = row && row.stockid != null ? Number(row.stockid) : 0;
  return Number.isFinite(id) ? id : 0;
}

app.get('/api/wholesale/offer-images', async (req, res) => {
  try {
    const images = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT STOCK_NAME, MIME FROM WHOLESALE_OFFER_IMAGES ORDER BY STOCK_NAME`
      );
      return lower(result.rows).map(r => ({ stock_name: r.stock_name, mime: r.mime || '' }));
    });
    res.json({ images });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/wholesale/offer-images/file', async (req, res) => {
  const name = offerStockName(req.query.name);
  if (!name) return res.status(400).json({ error: 'A product name is required' });
  const wantThumb = String(req.query.thumb || '') === '1';
  try {
    const row = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT STOCK_NAME, DRIVE_FILE_ID, THUMB_DRIVE_FILE_ID, MIME FROM WHOLESALE_OFFER_IMAGES WHERE STOCK_NAME = :name`,
        { name }
      );
      return lower(result.rows)[0] || null;
    });
    if (!row) return res.status(404).json({ error: 'No picture for that product' });
    const stored = wantThumb && row.thumb_drive_file_id ? row.thumb_drive_file_id : row.drive_file_id;
    const rel = offerPcPath(stored);
    const got = await shReadPhotoFile(rel);
    if (!got) return res.status(404).json({ error: 'That picture is not available yet' });
    res.json({ stock_name: row.stock_name, mime: got.mime || row.mime || 'image/jpeg', data: got.buffer.toString('base64') });
  } catch (e) {
    console.error(e);
    res.status(503).json({ error: e.message || 'That picture could not be read' });
  }
});

app.post('/api/wholesale/offer-images', async (req, res) => {
  const name = offerStockName(req.body && req.body.stock_name);
  const mime = offerMime(req.body && req.body.mime);
  const buf = offerDecode(req.body && req.body.data);
  const thumbMime = offerMime(req.body && req.body.thumb_mime) || 'image/jpeg';
  const thumbBuf = offerDecode(req.body && req.body.thumb);
  if (!name) return res.status(400).json({ error: 'A product name is required' });
  if (!mime) return res.status(400).json({ error: 'Use a JPG, PNG, or WebP picture' });
  if (buf.length < 100) return res.status(400).json({ error: 'That picture is empty or unreadable' });
  if (buf.length > 9 * 1024 * 1024) return res.status(400).json({ error: 'That picture is too large (max 9 MB)' });
  try {
    if (!drivePhotos.configured()) return res.status(503).json({ error: 'PHOTO_DIR is not set, so the picture was not saved' });
    const stockId = await offerStockId(name);
    const full = await drivePhotos.uploadBuffer({
      folder: 'edited',
      filename: drivePhotos.fileName(stockId, name, 'offer', shPhotoExt(mime)),
      buffer: buf
    });
    let thumb = null;
    if (thumbBuf.length >= 100 && thumbBuf.length <= 1024 * 1024) {
      thumb = await drivePhotos.uploadBuffer({
        folder: 'edited',
        filename: drivePhotos.fileName(stockId, name, 'offer thumb', shPhotoExt(thumbMime)),
        buffer: thumbBuf
      });
    }
    await shNotePcCopy(full.id);
    if (thumb) await shNotePcCopy(thumb.id);
    const fullReady = await shWaitForPc(full.id);
    const thumbReady = thumb ? await shWaitForPc(thumb.id) : true;
    if (!fullReady || !thumbReady) {
      await shDropUncopied(full.id);
      if (thumb) await shDropUncopied(thumb.id);
      return res.status(503).json({ error: SH_PC_COPY_MISS });
    }
    const previous = await withConnection(async conn => {
      const existing = await conn.execute(
        `SELECT DRIVE_FILE_ID, THUMB_DRIVE_FILE_ID FROM WHOLESALE_OFFER_IMAGES WHERE STOCK_NAME = :name`,
        { name }
      );
      const prev = lower(existing.rows)[0] || null;
      if (!prev) {
        await conn.execute(
          `INSERT INTO WHOLESALE_OFFER_IMAGES (STOCK_NAME, DRIVE_FILE_ID, THUMB_DRIVE_FILE_ID, MIME, UPDATED_AT)
           VALUES (:name, :fid, :tid, :mime, SYSTIMESTAMP)`,
          { name, fid: full.id, tid: thumb ? thumb.id : null, mime },
          { autoCommit: true }
        );
      } else {
        await conn.execute(
          `UPDATE WHOLESALE_OFFER_IMAGES
              SET DRIVE_FILE_ID = :fid, THUMB_DRIVE_FILE_ID = :tid, MIME = :mime, UPDATED_AT = SYSTIMESTAMP
            WHERE STOCK_NAME = :name`,
          { name, fid: full.id, tid: thumb ? thumb.id : null, mime },
          { autoCommit: true }
        );
      }
      return prev;
    });
    if (previous) {
      if (previous.drive_file_id && previous.drive_file_id !== full.id) await drivePhotos.trash(previous.drive_file_id);
      if (previous.thumb_drive_file_id && (!thumb || previous.thumb_drive_file_id !== thumb.id)) await drivePhotos.trash(previous.thumb_drive_file_id);
    }
    res.json({ ok: true, stock_name: name, path: full.id });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/wholesale/offer-images/delete', async (req, res) => {
  const name = offerStockName(req.body && req.body.stock_name);
  if (!name) return res.status(400).json({ error: 'A product name is required' });
  try {
    const gone = await withConnection(async conn => {
      const existing = await conn.execute(
        `SELECT DRIVE_FILE_ID, THUMB_DRIVE_FILE_ID FROM WHOLESALE_OFFER_IMAGES WHERE STOCK_NAME = :name`,
        { name }
      );
      const row = lower(existing.rows)[0] || null;
      await conn.execute(
        `DELETE FROM WHOLESALE_OFFER_IMAGES WHERE STOCK_NAME = :name`,
        { name },
        { autoCommit: true }
      );
      return row;
    });
    if (gone) {
      await drivePhotos.trash(gone.drive_file_id);
      await drivePhotos.trash(gone.thumb_drive_file_id);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

function parseFlyerOffers(body) {
  const modeRaw = String((body && body.mode) || '').toLowerCase();
  const mode = modeRaw === 'veg' ? 'VEG' : (modeRaw === 'whole' ? 'WHOLE' : '');
  if (!mode) return { error: "mode must be 'whole' or 'veg'" };
  if (!Array.isArray(body && body.offers)) return { error: 'offers must be a list' };
  if (body.offers.length > 30) return { error: 'Too many special offer pages' };
  const offers = [];
  for (const row of body.offers) {
    const animation = row && row.animation === 'multi' ? 'multi' : (row && row.animation === 'single' ? 'single' : '');
    if (!animation) return { error: 'Each offer needs animation single or multi' };
    const page = Number(row && row.insert_at_page);
    if (!Number.isInteger(page) || page < 1 || page > 500) return { error: 'Each offer needs a page number' };
    const products = Array.isArray(row.products) ? row.products.map(offerStockName).filter(Boolean) : [];
    const unique = [...new Set(products)];
    if (unique.length !== products.length) return { error: 'The same product cannot be picked twice on one animation' };
    if (animation === 'single' && unique.length !== 1) return { error: 'A single animation needs one product' };
    if (animation === 'multi' && (unique.length < 2 || unique.length > 8)) return { error: 'A multiple animation needs 2 to 8 products' };
    offers.push({ animation, insert_at_page: page, products: unique });
  }
  return { mode, offers };
}

app.get('/api/wholesale/flyer/special-offers', async (req, res) => {
  const modeRaw = String(req.query.mode || '').toLowerCase();
  const mode = modeRaw === 'veg' ? 'VEG' : (modeRaw === 'whole' ? 'WHOLE' : '');
  if (!mode) return res.status(400).json({ error: "mode must be 'whole' or 'veg'" });
  try {
    const offers = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT ANIMATION, INSERT_AT_PAGE, SORT_ORDER, PRODUCTS_JSON
           FROM WHOLESALE_FLYER_OFFERS WHERE FLYER_MODE = :flyerMode ORDER BY SORT_ORDER, OFFER_ID`,
        { flyerMode: mode },
        { fetchInfo: { PRODUCTS_JSON: { type: oracledb.STRING } } }
      );
      const rows = lower(result.rows);
      const out = [];
      for (const r of rows) {
        let products = [];
        try {
          const text = typeof r.products_json === 'string' ? r.products_json : await clobToString(r.products_json);
          const parsed = JSON.parse(text || '[]');
          if (Array.isArray(parsed)) products = parsed.map(offerStockName).filter(Boolean);
        } catch (_) { products = []; }
        out.push({
          animation: r.animation === 'multi' ? 'multi' : 'single',
          insert_at_page: Number(r.insert_at_page),
          products
        });
      }
      return out;
    });
    res.json({ mode: mode.toLowerCase(), offers });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/wholesale/flyer/special-offers', async (req, res) => {
  const parsed = parseFlyerOffers(req.body || {});
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  try {
    const missing = await withConnection(async conn => {
      const names = [...new Set(parsed.offers.flatMap(o => o.products))];
      const absent = [];
      for (const name of names) {
        const found = await conn.execute(
          `SELECT STOCK_NAME FROM WHOLESALE_OFFER_IMAGES WHERE STOCK_NAME = :name`,
          { name }
        );
        if (!found.rows.length) absent.push(name);
      }
      if (absent.length) return absent;
      await conn.execute(`DELETE FROM WHOLESALE_FLYER_OFFERS WHERE FLYER_MODE = :flyerMode`, { flyerMode: parsed.mode });
      for (let i = 0; i < parsed.offers.length; i++) {
        const offer = parsed.offers[i];
        await conn.execute(
          `INSERT INTO WHOLESALE_FLYER_OFFERS (FLYER_MODE, ANIMATION, INSERT_AT_PAGE, SORT_ORDER, PRODUCTS_JSON)
           VALUES (:flyerMode, :animKind, :insertAt, :sortOrder, :products)`,
          {
            flyerMode: parsed.mode,
            animKind: offer.animation,
            insertAt: offer.insert_at_page,
            sortOrder: i,
            products: JSON.stringify(offer.products)
          }
        );
      }
      await conn.commit();
      return [];
    });
    if (missing.length) return res.status(400).json({ error: 'Upload an image for ' + missing[0] + ' first' });
    res.json({ ok: true, offers: parsed.offers });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/* ---------------------------------------------------------
   PDF LIBRARY — uploadable flyers/documents with a public link
   Lets staff upload any number of named PDFs (e.g. the wholesale colour
   flyer, weekly offers) and get back a permanent public URL for each —
   used as the "Visit Website" button link on WhatsApp templates, which
   Meta must be able to fetch with no login/session at all.

   Stored as a BLOB in Oracle rather than on Render's filesystem, because
   Render's disk is ephemeral — anything written directly to disk is wiped
   on every redeploy/restart. This follows the exact same "row per slot,
   re-upload overwrites" pattern as WHOLESALE_FLYER_IMAGES above, just
   with a BLOB instead of a CLOB since a PDF is binary, not a data-URL
   string.

   FILENAME doubles as both the primary key AND the public URL segment
   (see the serve route below), so it's sanitised on upload to only ever
   contain characters that are safe in a URL and in most filesystems —
   this also blocks path-traversal attempts like "../../something".

   Requires this table:
     CREATE TABLE WHOLESALE_FLYER_PDFS (
       FILENAME     VARCHAR2(300) PRIMARY KEY,
       PDF_DATA     BLOB NOT NULL,
       UPDATED_AT   TIMESTAMP DEFAULT SYSTIMESTAMP
     );
   --------------------------------------------------------- */
function sanitisePdfFilename(raw) {
  const base = String(raw || '').trim()
    .replace(/\.pdf$/i, '')              // strip a trailing .pdf if they typed one — added back below
    .replace(/[^a-zA-Z0-9._-]+/g, '-')   // anything not alphanumeric/dot/dash/underscore becomes a dash
    .replace(/^-+|-+$/g, '');            // trim leading/trailing dashes left over from the replace above
  return base ? `${base}.pdf` : '';
}

// ---- Upload (or overwrite) a PDF. Staff-only — sits behind the normal
// portal login + 'wholesale' module permission, same as everything else
// under /api/wholesale/. ----
// Body: { filename: 'wholesale-colour-flyer', pdf_base64: '<base64, no data: prefix>' }
app.post('/api/wholesale/flyer/pdfs', async (req, res) => {
  const { filename, pdf_base64 } = req.body || {};
  const safeName = sanitisePdfFilename(filename);
  if (!safeName) return res.status(400).json({ error: 'A valid filename is required' });
  if (!pdf_base64) return res.status(400).json({ error: 'pdf_base64 is required' });
  let buffer;
  try {
    buffer = Buffer.from(pdf_base64, 'base64');
    if (buffer.length === 0) throw new Error('empty file');
    // %PDF is the first 4 bytes of every real PDF — cheap sanity check so
    // an accidental non-PDF upload fails loudly here instead of silently
    // serving a broken file to customers later.
    if (buffer.slice(0, 4).toString('ascii') !== '%PDF') {
      return res.status(400).json({ error: 'That file does not look like a valid PDF' });
    }
  } catch (e) {
    return res.status(400).json({ error: 'pdf_base64 could not be decoded' });
  }
  try {
    await withConnection(async conn => {
      const existing = await conn.execute(
        `SELECT FILENAME FROM WHOLESALE_FLYER_PDFS WHERE FILENAME = :filename`,
        { filename: safeName }
      );
      if (existing.rows.length === 0) {
        await conn.execute(
          `INSERT INTO WHOLESALE_FLYER_PDFS (FILENAME, PDF_DATA, UPDATED_AT) VALUES (:filename, :pdf_data, SYSTIMESTAMP)`,
          { filename: safeName, pdf_data: { val: buffer, type: oracledb.BLOB } },
          { autoCommit: true }
        );
      } else {
        await conn.execute(
          `UPDATE WHOLESALE_FLYER_PDFS SET PDF_DATA = :pdf_data, UPDATED_AT = SYSTIMESTAMP WHERE FILENAME = :filename`,
          { pdf_data: { val: buffer, type: oracledb.BLOB }, filename: safeName },
          { autoCommit: true }
        );
      }
    });
    const publicUrl = `${PORTAL_PUBLIC_BASE_URL}/api/wholesale/flyer/pdfs/file/${encodeURIComponent(safeName)}`;
    res.json({ ok: true, filename: safeName, url: publicUrl });
  } catch (e) {
    console.error('PDF upload error', e);
    res.status(500).json({ error: e.message });
  }
});

// ---- List all uploaded PDFs (for the admin management screen). Staff-only. ----
app.get('/api/wholesale/flyer/pdfs', async (req, res) => {
  try {
    const files = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT FILENAME, UPDATED_AT FROM WHOLESALE_FLYER_PDFS ORDER BY UPDATED_AT DESC`
      );
      return lower(result.rows).map(r => ({
        filename: r.filename,
        updated_at: r.updated_at,
        url: `${PORTAL_PUBLIC_BASE_URL}/api/wholesale/flyer/pdfs/file/${encodeURIComponent(r.filename)}`
      }));
    });
    res.json({ files });
  } catch (e) {
    console.error('PDF list error', e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Delete a PDF. Staff-only. POST + body rather than a DELETE verb on
// the filename path, for the same reason as the flyer-images delete route
// above (keeps this one consistently behind normal auth, unlike the public
// serve route below which deliberately lives at a different path). ----
app.post('/api/wholesale/flyer/pdfs/delete', async (req, res) => {
  const { filename } = req.body || {};
  const safeName = sanitisePdfFilename(filename);
  if (!safeName) return res.status(400).json({ error: 'A valid filename is required' });
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM WHOLESALE_FLYER_PDFS WHERE FILENAME = :filename`,
      { filename: safeName },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error('PDF delete error', e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Public serve route — NO auth, NO login, NO IP allowlist. ----
// This is the one customers'/Meta's requests actually hit (via the
// WhatsApp template's "Visit Website" button, or any other shared link).
// It lives under its own '/file/' segment specifically so it can be
// exempted by an exact path-shape check in isPortalFullyExempt() below
// without accidentally also exempting the staff-only list/upload/delete
// routes above, which all share the '/api/wholesale/flyer/pdfs' prefix.
app.get('/api/wholesale/flyer/pdfs/file/:filename', async (req, res) => {
  const safeName = sanitisePdfFilename(req.params.filename);
  if (!safeName) return res.status(400).send('Invalid filename');
  try {
    const buffer = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT PDF_DATA FROM WHOLESALE_FLYER_PDFS WHERE FILENAME = :filename`,
        { filename: safeName }
      );
      if (result.rows.length === 0) return null;
      const lob = result.rows[0][0];
      // oracledb gives BLOBs back as a Lob stream by default — read it fully
      // into a Buffer before sending, same idea as the CLOB .getData() calls
      // used for the flyer images above, just for binary data instead.
      const chunks = [];
      return await new Promise((resolve, reject) => {
        lob.on('data', chunk => chunks.push(chunk));
        lob.on('end', () => resolve(Buffer.concat(chunks)));
        lob.on('error', reject);
      });
    });
    if (!buffer) return res.status(404).send('Not found');
    res.set('Content-Type', 'application/pdf');
    // 'inline' so it opens in-browser/in-WhatsApp's own PDF viewer rather
    // than forcing a download prompt — better fit for a "Visit Website"
    // button someone taps expecting to just see the flyer.
    res.set('Content-Disposition', `inline; filename="${safeName}"`);
    // These are public marketing PDFs, safe to let browsers/CDNs cache —
    // cuts repeat load time for a flyer that gets tapped by many customers.
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(buffer);
  } catch (e) {
    console.error('PDF serve error', e);
    res.status(500).send('Server error');
  }
});

/* ---------------------------------------------------------
   RESTAURANT ORDERS: ADMIN PASSWORD
   Same gate as Wholesale Pricing (a single shared password, hashed the
   same way, stored under its own APP_SETTINGS key) — protects the
   "Manage Customers" screen where passcodes are assigned/edited. This is
   NOT the same thing as a restaurant customer's own passcode (that gates
   the order sheet itself; see RESTAURANT_CUSTOMERS below).
   --------------------------------------------------------- */
app.post('/api/restaurant/admin/auth/verify', async (req, res) => {
  const { password } = req.body || {};
  try {
    const stored = await withConnection(conn => getStoredSetting(conn, 'RESTAURANT_ADMIN_PASSWORD'));
    const ok = verifyPasswordAgainstStored(password, stored, DEFAULT_RESTAURANT_ADMIN_PASSWORD);
    if (!ok) return res.json({ ok: false });
    res.json({ ok: true, grant: signSensitiveGrant('restaurant-admin-grant', req.portalUser.userId) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/restaurant/admin/auth/change', async (req, res) => {
  const { old_password, new_password } = req.body || {};
  if (!new_password || String(new_password).trim().length < SHARED_PASSWORD_MIN_LENGTH) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  }
  try {
    await withConnection(async conn => {
      const stored = await getStoredSetting(conn, 'RESTAURANT_ADMIN_PASSWORD');
      if (!verifyPasswordAgainstStored(old_password, stored, DEFAULT_RESTAURANT_ADMIN_PASSWORD)) {
        const err = new Error('Current password is incorrect');
        err.statusCode = 401;
        throw err;
      }
      await conn.execute(
        `MERGE INTO APP_SETTINGS s
         USING (SELECT 'RESTAURANT_ADMIN_PASSWORD' AS k, :new_hash AS v FROM dual) d
         ON (s.SETTING_KEY = d.k)
         WHEN MATCHED THEN UPDATE SET s.SETTING_VALUE = d.v
         WHEN NOT MATCHED THEN INSERT (SETTING_KEY, SETTING_VALUE) VALUES (d.k, d.v)`,
        { new_hash: hashPassword(new_password.trim()) },
        { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (e) {
    if (e.statusCode === 401) {
      return res.status(401).json({ error: e.message });
    }
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
/* ---------------------------------------------------------
   STORE LOCATIONS: Zone > Shelf > Row > Products
   Lets staff record exactly where stock physically sits — pick a zone,
   then a shelf within it, then a row (one row) within that shelf,
   then the products filed in that row.
   Requires these tables:
     CREATE TABLE LOCATION_ZONES (
       ZONE_ID    NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       ZONE_NAME  VARCHAR2(100) NOT NULL,
       CREATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP
     );
     CREATE TABLE LOCATION_SHELVES (
       SHELF_ID   NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       ZONE_ID    NUMBER NOT NULL REFERENCES LOCATION_ZONES(ZONE_ID),
       SHELF_NAME VARCHAR2(100) NOT NULL,
       CREATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP
     );
     CREATE TABLE LOCATION_ROWS (
       ROW_ID   NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       SHELF_ID   NUMBER NOT NULL REFERENCES LOCATION_SHELVES(SHELF_ID),
       ROW_NAME VARCHAR2(50) NOT NULL,
       CREATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP
     );
     CREATE TABLE LOCATION_ROW_ITEMS (
       ITEM_ROW_ID NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       ROW_ID    NUMBER NOT NULL REFERENCES LOCATION_ROWS(ROW_ID),
       ITEM_NAME   VARCHAR2(200) NOT NULL,
       STOCKID     NUMBER,
       BARCODE     VARCHAR2(100),
       ADDED_AT    TIMESTAMP DEFAULT SYSTIMESTAMP
     );
   --------------------------------------------------------- */

// ---- Zones: list (with shelf counts) ----
app.get('/api/location/zones', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT z.ZONE_ID, z.ZONE_NAME,
              (SELECT COUNT(*) FROM LOCATION_SHELVES sh WHERE sh.ZONE_ID = z.ZONE_ID) AS SHELF_COUNT
       FROM LOCATION_ZONES z ORDER BY z.ZONE_NAME`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Zones: create ----
app.post('/api/location/zones', async (req, res) => {
  const { zone_name } = req.body || {};
  if (!zone_name || !zone_name.trim()) return res.status(400).json({ error: 'zone_name is required' });
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO LOCATION_ZONES (ZONE_NAME) VALUES (:zone_name) RETURNING ZONE_ID INTO :new_id`,
      { zone_name: zone_name.trim(), new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
      { autoCommit: true }
    ));
    res.json({ new_id: result.outBinds.new_id[0] });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Zones: rename ----
app.put('/api/location/zones/:id', async (req, res) => {
  const { id } = req.params;
  const { zone_name } = req.body || {};
  if (!zone_name || !zone_name.trim()) return res.status(400).json({ error: 'zone_name is required' });
  try {
    await withConnection(conn => conn.execute(
      `UPDATE LOCATION_ZONES SET ZONE_NAME = :zone_name WHERE ZONE_ID = :id`,
      { zone_name: zone_name.trim(), id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Zones: delete (cascades to shelves, rows, and products under it) ----
app.delete('/api/location/zones/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(async conn => {
      await conn.execute(
        `DELETE FROM LOCATION_ROW_ITEMS WHERE ROW_ID IN (
           SELECT ROW_ID FROM LOCATION_ROWS WHERE SHELF_ID IN (
             SELECT SHELF_ID FROM LOCATION_SHELVES WHERE ZONE_ID = :id))`,
        { id }
      );
      await conn.execute(
        `DELETE FROM LOCATION_ROWS WHERE SHELF_ID IN (
           SELECT SHELF_ID FROM LOCATION_SHELVES WHERE ZONE_ID = :id)`,
        { id }
      );
      await conn.execute(`DELETE FROM LOCATION_SHELVES WHERE ZONE_ID = :id`, { id });
      await conn.execute(`DELETE FROM LOCATION_ZONES WHERE ZONE_ID = :id`, { id }, { autoCommit: true });
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Shelves: list within a zone (with row counts) ----
app.get('/api/location/zones/:zoneId/shelves', async (req, res) => {
  const { zoneId } = req.params;
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT s.SHELF_ID, s.ZONE_ID, s.SHELF_NAME,
              (SELECT COUNT(*) FROM LOCATION_ROWS a WHERE a.SHELF_ID = s.SHELF_ID) AS ROW_COUNT
       FROM LOCATION_SHELVES s WHERE s.ZONE_ID = :zoneId ORDER BY s.SHELF_NAME`,
      { zoneId }
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Shelves: create ----
app.post('/api/location/zones/:zoneId/shelves', async (req, res) => {
  const { zoneId } = req.params;
  const { shelf_name } = req.body || {};
  if (!shelf_name || !shelf_name.trim()) return res.status(400).json({ error: 'shelf_name is required' });
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO LOCATION_SHELVES (ZONE_ID, SHELF_NAME) VALUES (:zoneId, :shelf_name)
       RETURNING SHELF_ID INTO :new_id`,
      { zoneId, shelf_name: shelf_name.trim(), new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
      { autoCommit: true }
    ));
    res.json({ new_id: result.outBinds.new_id[0] });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Shelves: rename ----
app.put('/api/location/shelves/:id', async (req, res) => {
  const { id } = req.params;
  const { shelf_name } = req.body || {};
  if (!shelf_name || !shelf_name.trim()) return res.status(400).json({ error: 'shelf_name is required' });
  try {
    await withConnection(conn => conn.execute(
      `UPDATE LOCATION_SHELVES SET SHELF_NAME = :shelf_name WHERE SHELF_ID = :id`,
      { shelf_name: shelf_name.trim(), id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Shelves: delete (cascades to rows and products under it) ----
app.delete('/api/location/shelves/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(async conn => {
      await conn.execute(
        `DELETE FROM LOCATION_ROW_ITEMS WHERE ROW_ID IN (
           SELECT ROW_ID FROM LOCATION_ROWS WHERE SHELF_ID = :id)`,
        { id }
      );
      await conn.execute(`DELETE FROM LOCATION_ROWS WHERE SHELF_ID = :id`, { id });
      await conn.execute(`DELETE FROM LOCATION_SHELVES WHERE SHELF_ID = :id`, { id }, { autoCommit: true });
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Rows: list within a shelf (with product counts) ----
app.get('/api/location/shelves/:shelfId/rows', async (req, res) => {
  const { shelfId } = req.params;
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT a.ROW_ID, a.SHELF_ID, a.ROW_NAME,
              (SELECT COUNT(*) FROM LOCATION_ROW_ITEMS i WHERE i.ROW_ID = a.ROW_ID) AS ITEM_COUNT
       FROM LOCATION_ROWS a WHERE a.SHELF_ID = :shelfId ORDER BY a.ROW_NAME`,
      { shelfId }
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Rows: create ----
app.post('/api/location/shelves/:shelfId/rows', async (req, res) => {
  const { shelfId } = req.params;
  const { row_name } = req.body || {};
  if (!row_name || !row_name.trim()) return res.status(400).json({ error: 'row_name is required' });
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO LOCATION_ROWS (SHELF_ID, ROW_NAME) VALUES (:shelfId, :row_name)
       RETURNING ROW_ID INTO :new_id`,
      { shelfId, row_name: row_name.trim(), new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
      { autoCommit: true }
    ));
    res.json({ new_id: result.outBinds.new_id[0] });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Rows: rename ----
app.put('/api/location/rows/:id', async (req, res) => {
  const { id } = req.params;
  const { row_name } = req.body || {};
  if (!row_name || !row_name.trim()) return res.status(400).json({ error: 'row_name is required' });
  try {
    await withConnection(conn => conn.execute(
      `UPDATE LOCATION_ROWS SET ROW_NAME = :row_name WHERE ROW_ID = :id`,
      { row_name: row_name.trim(), id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Rows: delete (cascades to products under it) ----
app.delete('/api/location/rows/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(async conn => {
      await conn.execute(`DELETE FROM LOCATION_ROW_ITEMS WHERE ROW_ID = :id`, { id });
      await conn.execute(`DELETE FROM LOCATION_ROWS WHERE ROW_ID = :id`, { id }, { autoCommit: true });
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Helper: where (if anywhere) is this stockid already filed? Used to stop
//      the same product being filed at more than one location. ----
async function findExistingLocationForStockid(conn, stockid, excludeItemRowId) {
  if (!stockid) return null;
  const result = await conn.execute(
    `SELECT i.ITEM_ROW_ID, i.ROW_ID, a.ROW_NAME, sh.SHELF_ID, sh.SHELF_NAME, z.ZONE_ID, z.ZONE_NAME
     FROM LOCATION_ROW_ITEMS i
     JOIN LOCATION_ROWS a ON a.ROW_ID = i.ROW_ID
     JOIN LOCATION_SHELVES sh ON sh.SHELF_ID = a.SHELF_ID
     JOIN LOCATION_ZONES z ON z.ZONE_ID = sh.ZONE_ID
     WHERE i.STOCKID = :stockid
     ORDER BY i.ITEM_ROW_ID`,
    { stockid }
  );
  const rows = lower(result.rows).filter(r => r.item_row_id !== Number(excludeItemRowId));
  return rows.length ? rows[0] : null;
}

// ---- Row products: list (with live stock, matched by stockid or, failing that, by name) ----
app.get('/api/location/rows/:rowId/items', async (req, res) => {
  const { rowId } = req.params;
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT i.ITEM_ROW_ID, i.ROW_ID, i.ITEM_NAME, i.STOCKID, i.BARCODE,
              s.QUANTITY AS STOCK_AVAILABLE
       FROM LOCATION_ROW_ITEMS i
       LEFT JOIN VESTOCK s ON s.STOCKID = i.STOCKID OR (i.STOCKID IS NULL AND s.NAME = i.ITEM_NAME)
       WHERE i.ROW_ID = :rid ORDER BY i.ITEM_NAME`,
      { rid: rowId }
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Row products: add (via search or barcode scan).
//      DUPLICATE-LOCATION CHECK: a product should live at exactly one
//      location. If this stockid is already filed somewhere else, we
//      refuse (409) and tell the caller where it already is, instead of
//      silently creating a second entry. Pass force:true to move it —
//      the old entry is deleted and the new one inserted in the same
//      transaction, so the product is never present at two locations
//      at once. Items with no stockid (name-only entries) can't be
//      checked this way and are inserted as before. ----
app.post('/api/location/rows/:rowId/items', async (req, res) => {
  const { rowId } = req.params;
  const { item_name, stockid, barcode, force } = req.body || {};
  if (!item_name || !item_name.trim()) return res.status(400).json({ error: 'item_name is required' });
  try {
    const result = await withConnection(async conn => {
      if (stockid) {
        const existing = await findExistingLocationForStockid(conn, stockid, null);
        if (existing) {
          if (!force) {
            const err = new Error(
              `${item_name.trim()} is already filed at ${existing.zone_name} / ${existing.shelf_name} / Row ${existing.row_name}`
            );
            err.statusCode = 409;
            err.existing = existing;
            throw err;
          }
          // force: move it — remove the old filing so it's never in two places at once
          await conn.execute(
            `DELETE FROM LOCATION_ROW_ITEMS WHERE ITEM_ROW_ID = :id`,
            { id: existing.item_row_id }
          );
        }
      }
      const insertResult = await conn.execute(
        `INSERT INTO LOCATION_ROW_ITEMS (ROW_ID, ITEM_NAME, STOCKID, BARCODE)
         VALUES (:rid, :item_name, :stockid, :barcode)
         RETURNING ITEM_ROW_ID INTO :new_id`,
        {
          rid: rowId, item_name: item_name.trim(), stockid: stockid || null, barcode: barcode || null,
          new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        }
      );
      await conn.commit();
      return insertResult.outBinds.new_id[0];
    });
    res.json({ new_id: result });
  } catch (e) {
    if (e.statusCode === 409) {
      return res.status(409).json({ error: e.message, existing: e.existing });
    }
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- One-off cleanup: find stockids filed at more than one location and
//      collapse each down to a single filing (the earliest one added).
//      Run this once to clean up any duplicates that already exist from
//      before the check above was added; safe to call again later since
//      it's a no-op once everything is unique. ----
app.post('/api/location/dedupe-items', async (req, res) => {
  try {
    const removed = await withConnection(async conn => {
      const dupResult = await conn.execute(
        `SELECT STOCKID FROM LOCATION_ROW_ITEMS
         WHERE STOCKID IS NOT NULL
         GROUP BY STOCKID HAVING COUNT(*) > 1`
      );
      const dupStockIds = lower(dupResult.rows).map(r => r.stockid);
      const removedItems = [];
      for (const stockid of dupStockIds) {
        const rowsResult = await conn.execute(
          `SELECT i.ITEM_ROW_ID, i.ITEM_NAME, i.ADDED_AT, z.ZONE_NAME, sh.SHELF_NAME, a.ROW_NAME
           FROM LOCATION_ROW_ITEMS i
           JOIN LOCATION_ROWS a ON a.ROW_ID = i.ROW_ID
           JOIN LOCATION_SHELVES sh ON sh.SHELF_ID = a.SHELF_ID
           JOIN LOCATION_ZONES z ON z.ZONE_ID = sh.ZONE_ID
           WHERE i.STOCKID = :stockid
           ORDER BY i.ADDED_AT ASC, i.ITEM_ROW_ID ASC`,
          { stockid }
        );
        const rows = lower(rowsResult.rows);
        // Keep the first (earliest-added) filing, remove the rest
        const toRemove = rows.slice(1);
        for (const r of toRemove) {
          await conn.execute(`DELETE FROM LOCATION_ROW_ITEMS WHERE ITEM_ROW_ID = :id`, { id: r.item_row_id });
          removedItems.push(r);
        }
      }
      await conn.commit();
      return removedItems;
    });
    res.json({ ok: true, removed_count: removed.length, removed });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
// ---- Row products: remove ----
app.delete('/api/location/items/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM LOCATION_ROW_ITEMS WHERE ITEM_ROW_ID = :id`, { id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
 

/* ---------------------------------------------------------
   SHELF REPLENISHMENT
   A per-shelf "sales since I last checked" counter. Staff hit Begin at a
   shelf to start the clock; Print List becomes available and shows every
   sale (from VESALES) of a product filed under that shelf's rows since
   the clock started; printing resets the clock to that moment so the next
   print only shows what's sold since then. The last list that was printed
   is saved too, so it can be reprinted on demand without affecting the
   clock — useful if the printer jams and the original never came out.

   MINIMUM PRINT QUANTITY — an item only makes it onto the printed list once
   its total (this window's sales + anything carried over from before) is
   at least MIN_PRINT_QTY. Below that, it's saved as a carry-forward amount
   instead of printed, so a single stray sale doesn't trigger a special trip
   to restock just one item — it waits, silently accumulating, until there's
   enough of it (or it's joined by another sale of the same item) to be
   worth printing. Once an item crosses the threshold it prints in full
   (window sales + everything carried) and its carry-forward resets to zero.

   NOTE ON DUPLICATES: a product can now only be filed at one location
   (see the duplicate-location check on POST /api/location/rows/:rowId/items),
   so a stockid can no longer show up under two different shelves at once.
   The DISTINCT below still protects against the same stockid appearing
   twice within a single shelf's own rows.

   VESALES.TRANS_DATE (Oracle-side) holds the sale datetime, populated by
   test_oracle.py joining Firebird's VESALES to its VETRANS header table on
   TRANSID (VESALES itself has no date column — it's a line-items table).

   Requires these tables:
     CREATE TABLE VESALES (
       TRANSID    NUMBER,
       STOCKID    NUMBER,
       SELL_QTY   NUMBER,
       TRANS_DATE DATE
     );
     CREATE TABLE SHELF_REPLENISHMENT (
       SHELF_ID         NUMBER PRIMARY KEY REFERENCES LOCATION_SHELVES(SHELF_ID),
       STARTED_AT       TIMESTAMP,
       LAST_PRINT_ITEMS CLOB,
       LAST_PRINT_FROM  TIMESTAMP,
       LAST_PRINT_TO    TIMESTAMP
     );
     CREATE TABLE SHELF_REPLEN_CARRY (
       SHELF_ID  NUMBER NOT NULL REFERENCES LOCATION_SHELVES(SHELF_ID),
       STOCKID   NUMBER NOT NULL,
       CARRY_QTY NUMBER NOT NULL,
       PRIMARY KEY (SHELF_ID, STOCKID)
     );
   If you already created SHELF_REPLENISHMENT without the last three
   columns, add them instead of recreating the table:
     ALTER TABLE SHELF_REPLENISHMENT ADD (
       LAST_PRINT_ITEMS CLOB,
       LAST_PRINT_FROM  TIMESTAMP,
       LAST_PRINT_TO    TIMESTAMP
     );

   PERFORMANCE — Print List reads VESALES (an append-only table that only
   ever grows, never truncated — see test_oracle.py). Without an index,
   every single Print click does a full scan of that entire table, and it
   gets slower every day as more sales accumulate. Run this once:
     CREATE INDEX IDX_VESALES_STOCKID_DATE ON VESALES (STOCKID, TRANS_DATE);
   This is the fix for Print List being slow — not a cache. The whole
   point of this screen is "sales since the clock started," so a cache
   would just serve stale numbers; making the underlying query fast is the
   correct fix instead.
   --------------------------------------------------------- */
const REPLEN_MIN_PRINT_QTY = 2;

// ---- Shelf replenishment: get current status (started_at or null) ----
app.get('/api/location/shelves/:shelfId/replenishment', async (req, res) => {
  const { shelfId } = req.params;
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT STARTED_AT FROM SHELF_REPLENISHMENT WHERE SHELF_ID = :shelfId`,
      { shelfId }
    ));
    const rows = lower(result.rows);
    res.json({ started_at: rows.length ? rows[0].started_at : null });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Shelf replenishment: begin (or restart) the clock for a shelf.
//      Pass started_at (ISO datetime string) to set it manually instead of now —
//      e.g. after a printer issue, to backdate the clock to when it actually started.
//      Pass clear_carry: true to also wipe this shelf's carry-forward table —
//      a genuine restart should zero out everything, not just the clock, or
//      old carried-over quantities would quietly reappear in the next print.
//      Both changes happen in one transaction: either the clock resets and the
//      carry-forward clears together, or neither does. ----
app.post('/api/location/shelves/:shelfId/replenishment/begin', async (req, res) => {
  const { shelfId } = req.params;
  const { started_at, clear_carry } = req.body || {};
  let startedAt = new Date();
  if (started_at) {
    startedAt = new Date(started_at);
    if (isNaN(startedAt.getTime())) {
      return res.status(400).json({ error: 'Invalid date/time' });
    }
  }
  try {
    await withConnection(async conn => {
      await conn.execute(
        `MERGE INTO SHELF_REPLENISHMENT s
         USING (SELECT :shelfId AS k FROM dual) d
         ON (s.SHELF_ID = d.k)
         WHEN MATCHED THEN UPDATE SET s.STARTED_AT = :startedAt
         WHEN NOT MATCHED THEN INSERT (SHELF_ID, STARTED_AT) VALUES (d.k, :startedAt)`,
        { shelfId, startedAt }
      );
      if (clear_carry) {
        await conn.execute(
          `DELETE FROM SHELF_REPLEN_CARRY WHERE SHELF_ID = :shelfId`,
          { shelfId }
        );
      }
      await conn.commit();
    });
    res.json({ ok: true, carry_cleared: !!clear_carry });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Shelf replenishment: print — combines this window's sales with anything
//      carried over from before; only items whose total reaches
//      REPLEN_MIN_PRINT_QTY are printed (and have their carry-forward cleared).
//      Everything else is saved as a carry-forward amount for next time.
//      Always resets the clock to now, saves the printed snapshot for reprinting. ----
app.post('/api/location/shelves/:shelfId/replenishment/print', async (req, res) => {
  const { shelfId } = req.params;
  try {
    const items = await withConnection(async conn => {
      const stateResult = await conn.execute(
        `SELECT STARTED_AT FROM SHELF_REPLENISHMENT WHERE SHELF_ID = :shelfId`,
        { shelfId }
      );
      const stateRows = lower(stateResult.rows);
      if (!stateRows.length || !stateRows[0].started_at) {
        const err = new Error('Replenishment has not been started for this shelf yet');
        err.statusCode = 400;
        throw err;
      }
      const startedAt = stateRows[0].started_at;
      const printedAt = new Date();

      // New sales this window, grouped by stockid (DISTINCT-filtered first so a
      // product filed in more than one row under this shelf isn't double-counted)
      const salesResult = await conn.execute(
        `SELECT v.STOCKID, SUM(v.SELL_QTY) AS QTY_SOLD
         FROM VESALES v
         WHERE v.STOCKID IN (
           SELECT DISTINCT li.STOCKID
           FROM LOCATION_ROW_ITEMS li
           JOIN LOCATION_ROWS r ON r.ROW_ID = li.ROW_ID
           WHERE r.SHELF_ID = :shelfId AND li.STOCKID IS NOT NULL
         )
         AND v.TRANS_DATE >= :startedAt
         GROUP BY v.STOCKID`,
        { shelfId, startedAt }
      );
      const newSales = lower(salesResult.rows);

      // Whatever was below-threshold and carried over from previous prints
      const carryResult = await conn.execute(
        `SELECT STOCKID, CARRY_QTY FROM SHELF_REPLEN_CARRY WHERE SHELF_ID = :shelfId`,
        { shelfId }
      );
      const carryRows = lower(carryResult.rows);

      // Merge into one total per stockid
      const totals = new Map();
      newSales.forEach(r => totals.set(r.stockid, (totals.get(r.stockid) || 0) + Number(r.qty_sold)));
      carryRows.forEach(r => totals.set(r.stockid, (totals.get(r.stockid) || 0) + Number(r.carry_qty)));

      const toPrint = [];   // { stockid, total }
      const toCarry = [];   // { stockid, total } — total is always < REPLEN_MIN_PRINT_QTY here
      totals.forEach((total, stockid) => {
        if (total >= REPLEN_MIN_PRINT_QTY) toPrint.push({ stockid, total });
        else if (total > 0) toCarry.push({ stockid, total });
      });

      // Look up name + current stock for whatever's printable
      let printItems = [];
      if (toPrint.length) {
        const idBinds = {};
        const placeholders = toPrint.map((r, i) => { idBinds['id' + i] = r.stockid; return ':id' + i; }).join(',');
        const nameResult = await conn.execute(
          `SELECT STOCKID, NAME, QUANTITY FROM VESTOCK WHERE STOCKID IN (${placeholders})`,
          idBinds
        );
        const infoMap = new Map(lower(nameResult.rows).map(r => [r.stockid, r]));
        printItems = toPrint
          .map(r => {
            const info = infoMap.get(r.stockid);
            return {
              item_name: info ? info.name : ('Stock #' + r.stockid),
              qty_sold: r.total,
              stock_available: info ? info.quantity : null
            };
          })
          .sort((a, b) => a.item_name.localeCompare(b.item_name));

        // These have now been printed — clear their carry-forward
        const clearBinds = {};
        const clearPlaceholders = toPrint.map((r, i) => { clearBinds['cid' + i] = r.stockid; return ':cid' + i; }).join(',');
        await conn.execute(
          `DELETE FROM SHELF_REPLEN_CARRY WHERE SHELF_ID = :shelfId AND STOCKID IN (${clearPlaceholders})`,
          { shelfId, ...clearBinds }
        );
      }

      // Everything still below threshold gets saved (or re-saved) as the new carry amount
      for (const r of toCarry) {
        await conn.execute(
          `MERGE INTO SHELF_REPLEN_CARRY c
           USING (SELECT :shelfId AS s, :stockid AS k FROM dual) d
           ON (c.SHELF_ID = d.s AND c.STOCKID = d.k)
           WHEN MATCHED THEN UPDATE SET c.CARRY_QTY = :qty
           WHEN NOT MATCHED THEN INSERT (SHELF_ID, STOCKID, CARRY_QTY) VALUES (d.s, d.k, :qty)`,
          { shelfId, stockid: r.stockid, qty: r.total }
        );
      }

      await conn.execute(
        `UPDATE SHELF_REPLENISHMENT
         SET STARTED_AT = :printedAt,
             LAST_PRINT_ITEMS = :lastPrintItems,
             LAST_PRINT_FROM = :startedAt,
             LAST_PRINT_TO = :printedAt
         WHERE SHELF_ID = :shelfId`,
        { shelfId, startedAt, printedAt, lastPrintItems: JSON.stringify(printItems) },
        { autoCommit: true }
      );

      return printItems;
    });
    res.json({ items });
  } catch (e) {
    if (e.statusCode === 400) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Shelf replenishment: fetch the last list that was printed, to reprint it
//      (e.g. the printer jammed) without touching the clock ----
app.get('/api/location/shelves/:shelfId/replenishment/last-print', async (req, res) => {
  const { shelfId } = req.params;
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT LAST_PRINT_ITEMS, LAST_PRINT_FROM, LAST_PRINT_TO
       FROM SHELF_REPLENISHMENT WHERE SHELF_ID = :shelfId`,
      { shelfId }
    ));
    const rows = lower(result.rows);
    if (!rows.length || !rows[0].last_print_items) {
      return res.json({ items: null });
    }
    res.json({
      items: JSON.parse(rows[0].last_print_items),
      from: rows[0].last_print_from,
      to: rows[0].last_print_to
    });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Categories: list ----
app.get('/api/categories', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT CATEGORY_ID, CATEGORY_NAME, LIST_TYPE, SORT_ORDER
       FROM PICK_CATEGORIES ORDER BY LIST_TYPE, CATEGORY_NAME`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Categories: create ----
app.post('/api/categories', async (req, res) => {
  const { category_name, list_type } = req.body;
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO PICK_CATEGORIES (CATEGORY_NAME, LIST_TYPE)
       VALUES (:category_name, :list_type)
       RETURNING CATEGORY_ID INTO :new_id`,
      {
        category_name,
        list_type: list_type || 'WAREHOUSE',
        new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
      },
      { autoCommit: true }
    ));
    res.json({ new_id: result.outBinds.new_id[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Categories: rename ----
app.put('/api/categories/:id', async (req, res) => {
  const { id } = req.params;
  const { category_name } = req.body;
  if (!category_name || !category_name.trim()) {
    return res.status(400).json({ error: 'category_name is required' });
  }
  try {
    await withConnection(conn => conn.execute(
      `UPDATE PICK_CATEGORIES SET CATEGORY_NAME = :category_name WHERE CATEGORY_ID = :id`,
      { category_name: category_name.trim(), id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Categories: delete (also removes every item filed under it) ----
app.delete('/api/categories/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(async conn => {
      await conn.execute(
        `DELETE FROM PICK_CATEGORY_ITEMS WHERE CATEGORY_ID = :id`,
        { id }, { autoCommit: true }
      );
      await conn.execute(
        `DELETE FROM PICK_CATEGORIES WHERE CATEGORY_ID = :id`,
        { id }, { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Categories: reset every WAREHOUSE item's quantity to 0 (used by
//      "Create New List" on the Warehouse List hub). This does NOT delete
//      the item rows themselves — the item list, its categories, and its
//      alphabetical order all stay exactly as they are. Only QTY_REQUIRED
//      goes back to 0, so staff aren't re-adding every block from scratch
//      for each new list — they just start counting again from zero. ----
app.post('/api/categories/clear-warehouse-items', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `UPDATE PICK_CATEGORY_ITEMS
       SET QTY_REQUIRED = 0
       WHERE CATEGORY_ID IN (SELECT CATEGORY_ID FROM PICK_CATEGORIES WHERE LIST_TYPE = 'WAREHOUSE')`,
      {}, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Items: list ----
app.get('/api/items', async (req, res) => {
  try {
    // LOCATION mirrors the same lookup used in Stock Info: match by STOCKID
    // first, fall back to a name match for items filed without one. Left as
    // a COALESCE of two correlated subqueries rather than a JOIN so an item
    // with no location on file just comes back NULL (blank on the picking
    // sheet) instead of being dropped from the list entirely.
    const result = await withConnection(conn => conn.execute(
      `SELECT i.ITEM_ROW_ID, i.CATEGORY_ID, i.ITEM_NAME, i.QTY_REQUIRED,
              s.QUANTITY AS STOCK_AVAILABLE,
              COALESCE(
                (SELECT LISTAGG(z.ZONE_NAME || ' / ' || sh.SHELF_NAME || ' / Row ' || a.ROW_NAME, '; ')
                        WITHIN GROUP (ORDER BY z.ZONE_NAME, sh.SHELF_NAME, a.ROW_NAME)
                 FROM LOCATION_ROW_ITEMS li
                 JOIN LOCATION_ROWS a ON a.ROW_ID = li.ROW_ID
                 JOIN LOCATION_SHELVES sh ON sh.SHELF_ID = a.SHELF_ID
                 JOIN LOCATION_ZONES z ON z.ZONE_ID = sh.ZONE_ID
                 WHERE li.STOCKID = s.STOCKID),
                (SELECT LISTAGG(z.ZONE_NAME || ' / ' || sh.SHELF_NAME || ' / Row ' || a.ROW_NAME, '; ')
                        WITHIN GROUP (ORDER BY z.ZONE_NAME, sh.SHELF_NAME, a.ROW_NAME)
                 FROM LOCATION_ROW_ITEMS li
                 JOIN LOCATION_ROWS a ON a.ROW_ID = li.ROW_ID
                 JOIN LOCATION_SHELVES sh ON sh.SHELF_ID = a.SHELF_ID
                 JOIN LOCATION_ZONES z ON z.ZONE_ID = sh.ZONE_ID
                 WHERE li.STOCKID IS NULL AND li.ITEM_NAME = i.ITEM_NAME)
              ) AS LOCATION
       FROM PICK_CATEGORY_ITEMS i
       LEFT JOIN VESTOCK s ON s.NAME = i.ITEM_NAME
       ORDER BY i.CATEGORY_ID, i.ITEM_NAME`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Items: add ----
app.post('/api/items', async (req, res) => {
  const { category_id, item_name, qty_required } = req.body;
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO PICK_CATEGORY_ITEMS (CATEGORY_ID, ITEM_NAME, QTY_REQUIRED)
       VALUES (:category_id, :item_name, :qty_required)
       RETURNING ITEM_ROW_ID INTO :new_id`,
      {
        category_id,
        item_name,
        qty_required: qty_required || 1,
        new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
      },
      { autoCommit: true }
    ));
    res.json({ new_id: result.outBinds.new_id[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Items: update quantity ----
app.put('/api/items/:id', async (req, res) => {
  const { id } = req.params;
  const { qty_required } = req.body;
  try {
    await withConnection(conn => conn.execute(
      `UPDATE PICK_CATEGORY_ITEMS SET QTY_REQUIRED = :qty_required WHERE ITEM_ROW_ID = :id`,
      { qty_required, id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Items: delete ----
app.delete('/api/items/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM PICK_CATEGORY_ITEMS WHERE ITEM_ROW_ID = :id`,
      { id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
/* ---------------------------------------------------------
   SUPPLIER ORDERS
   Search a supplier, then:
     - Basic List: items that supplier supplies, ranked by sales over a
       chosen number of weeks (from VESALES, joined via SUPPLIER_STOCK).
     - Advanced List: a reorder suggestion per item — NOT real machine
       learning, to be upfront about it. It's a recency-weighted average of
       historical weekly sales (60% weight on the more recent half of the
       chosen lookback window, 40% on the older half), projected across the
       order cycle (time since last delivery, or 4 weeks if that isn't set
       yet). Also shows a plain flat-average estimate alongside it for
       comparison, current stock, and actual demand since the last delivery.
     - Compare: predicted vs previous-period vs current-period actual sales.
   Last delivery date is set manually per supplier (no delivery-records
   table identified yet) — same manual-time pattern as Shelf Replenishment.
   Requires these tables:
     CREATE TABLE SUPPLIERS (
       SUPPID NUMBER PRIMARY KEY,
       NAME   VARCHAR2(200)
     );
     CREATE TABLE SUPPLIER_STOCK (
       STOCKID   NUMBER NOT NULL,
       SUPPID    NUMBER NOT NULL,
       COST_NET  NUMBER,
       PACKSIZE  NUMBER,
       CATNO     VARCHAR2(100),   -- catalogue number, from VESUPPSTOCK.CATNO
       PREFERRED NUMBER(1),       -- 1 = preferred supplier for this item, else not
       STOCKNO   VARCHAR2(100),   -- product code, from VESTOCKNOS.STOCKNO
       PRIMARY KEY (STOCKID, SUPPID)
     );
     -- If SUPPLIER_STOCK already exists from before, run:
     --   ALTER TABLE SUPPLIER_STOCK ADD (CATNO VARCHAR2(100));
     --   ALTER TABLE SUPPLIER_STOCK ADD (PREFERRED NUMBER(1));
     --   ALTER TABLE SUPPLIER_STOCK ADD (STOCKNO VARCHAR2(100));
     CREATE TABLE SUPPLIER_LAST_DELIVERY (
       SUPPID           NUMBER PRIMARY KEY REFERENCES SUPPLIERS(SUPPID),
       LAST_DELIVERY_AT TIMESTAMP
     );

   Place Order — reorder level / max stock level overrides:
   VESTOCK.REORDERLEVEL / VESTOCK.MAXSTOCKLEVEL come from Vector and get
   overwritten by the CSV sync every ~5 minutes (and are frequently blank
   in Vector to begin with), so they can't be edited in place. Edits made
   on the Place Order screen are instead stored in this separate table,
   which the sync job never touches, and are joined back on top of the
   VESTOCK values (override wins when present, otherwise fall back to
   whatever VESTOCK currently has):
     CREATE TABLE STOCK_LEVEL_OVERRIDES (
       STOCKID         NUMBER PRIMARY KEY,
       REORDER_LEVEL   NUMBER,
       MAX_STOCK_LEVEL NUMBER,
       UPDATED_AT      TIMESTAMP DEFAULT SYSTIMESTAMP,
       UPDATED_BY      VARCHAR2(200)
     );
   --------------------------------------------------------- */
/* ---------------------------------------------------------
   SUPPLIERS > CREDIT NOTES
   (The old "Supplier Orders password" prompt and its /auth/verify and
   /auth/change routes have been removed — access to this whole section is
   already controlled by the 'supplier' module permission in Manage Users.)

   A credit note has a header row plus one or more lines (description,
   amount ex-VAT, VAT amount). Totals are stored on the header so lists
   don't have to add the lines up every time.

   Status flow:  PENDING  --(Completed button)-->  COMPLETED
   Only PENDING credit notes can be edited. Nothing is ever deleted.

   Tables (created automatically on boot by ensureSupplierCreditNoteTables):
     CREATE TABLE SUPPLIER_CREDIT_NOTES (
       CREDIT_NOTE_ID NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       SUPPLIER_NAME  VARCHAR2(200),
       REFERENCE      VARCHAR2(100),
       STATUS         VARCHAR2(20) DEFAULT 'PENDING' NOT NULL,
       CREATED_BY     VARCHAR2(200),
       CREATED_AT     TIMESTAMP DEFAULT SYSTIMESTAMP,
       UPDATED_AT     TIMESTAMP,
       UPDATED_BY     VARCHAR2(200),
       COMPLETED_AT   TIMESTAMP,
       COMPLETED_BY   VARCHAR2(200),
       NET_TOTAL      NUMBER(12,2) DEFAULT 0,
       VAT_TOTAL      NUMBER(12,2) DEFAULT 0,
       GROSS_TOTAL    NUMBER(12,2) DEFAULT 0
     );
     CREATE TABLE SUPPLIER_CREDIT_NOTE_LINES (
       LINE_ID        NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       CREDIT_NOTE_ID NUMBER NOT NULL REFERENCES SUPPLIER_CREDIT_NOTES(CREDIT_NOTE_ID),
       LINE_NO        NUMBER,
       DESCRIPTION    VARCHAR2(500) NOT NULL,
       AMOUNT         NUMBER(12,2) DEFAULT 0,
       VAT_AMOUNT     NUMBER(12,2) DEFAULT 0
     );
   --------------------------------------------------------- */
async function ensureSupplierCreditNoteTables() {
  const statements = [
    `CREATE TABLE SUPPLIER_CREDIT_NOTES (
       CREDIT_NOTE_ID NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       SUPPLIER_NAME  VARCHAR2(200),
       REFERENCE      VARCHAR2(100),
       STATUS         VARCHAR2(20) DEFAULT 'PENDING' NOT NULL,
       CREATED_BY     VARCHAR2(200),
       CREATED_AT     TIMESTAMP DEFAULT SYSTIMESTAMP,
       UPDATED_AT     TIMESTAMP,
       UPDATED_BY     VARCHAR2(200),
       COMPLETED_AT   TIMESTAMP,
       COMPLETED_BY   VARCHAR2(200),
       NET_TOTAL      NUMBER(12,2) DEFAULT 0,
       VAT_TOTAL      NUMBER(12,2) DEFAULT 0,
       GROSS_TOTAL    NUMBER(12,2) DEFAULT 0
     )`,
    `CREATE TABLE SUPPLIER_CREDIT_NOTE_LINES (
       LINE_ID        NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       CREDIT_NOTE_ID NUMBER NOT NULL REFERENCES SUPPLIER_CREDIT_NOTES(CREDIT_NOTE_ID),
       LINE_NO        NUMBER,
       DESCRIPTION    VARCHAR2(500) NOT NULL,
       AMOUNT         NUMBER(12,2) DEFAULT 0,
       VAT_AMOUNT     NUMBER(12,2) DEFAULT 0
     )`,
    `CREATE INDEX SUPP_CN_STATUS_IX ON SUPPLIER_CREDIT_NOTES (STATUS, CREDIT_NOTE_ID)`,
    `CREATE INDEX SUPP_CN_LINES_IX ON SUPPLIER_CREDIT_NOTE_LINES (CREDIT_NOTE_ID)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[supplier-credit-notes] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        // 955 = object already exists (made on an earlier boot)
        if (e.errorNum !== 955) console.error('[supplier-credit-notes] schema error:', e.message);
      }
    }
  });
}

function cnRound2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}
function cnUserName(req) {
  return (req.portalUser && req.portalUser.name) ? String(req.portalUser.name).slice(0, 200) : null;
}
// Validates the body of a create/edit request. Completely blank lines are
// ignored; everything else must have a description and a valid amount.
// VAT may be left blank (treated as 0). Returns { error } or { header, lines }.
function parseCreditNoteBody(body) {
  body = body || {};
  const supplierName = String(body.supplier_name || '').trim().slice(0, 200);
  const reference = String(body.reference || '').trim().slice(0, 100);
  const rawLines = Array.isArray(body.lines) ? body.lines : [];
  if (!supplierName) return { error: 'Choose a supplier' };
  if (!reference) return { error: 'Enter a reference number' };
  const lines = [];
  for (const l of rawLines) {
    const description = String((l && l.description) || '').trim().slice(0, 500);
    const amountBlank = !l || l.amount === '' || l.amount === null || l.amount === undefined;
    const vatBlank = !l || l.vat_amount === '' || l.vat_amount === null || l.vat_amount === undefined;
    if (!description && amountBlank && vatBlank) continue;
    if (!description) return { error: 'Every line needs a description' };
    if (amountBlank) return { error: 'Every line needs an amount' };
    const amount = cnRound2(l.amount);
    const vat = vatBlank ? 0 : cnRound2(l.vat_amount);
    if (!Number.isFinite(amount) || !Number.isFinite(vat)) return { error: 'Amount and VAT must be numbers' };
    if (amount < 0 || vat < 0) return { error: 'Amount and VAT cannot be negative' };
    lines.push({ description, amount, vat });
  }
  if (!lines.length) return { error: 'Add at least one line' };
  let netP = 0, vatP = 0;
  lines.forEach(l => { netP += Math.round(l.amount * 100); vatP += Math.round(l.vat * 100); });
  return {
    header: { supplierName, reference, net: netP / 100, vat: vatP / 100, gross: (netP + vatP) / 100 },
    lines
  };
}
async function insertCreditNoteLines(conn, creditNoteId, lines) {
  for (let i = 0; i < lines.length; i++) {
    await conn.execute(
      `INSERT INTO SUPPLIER_CREDIT_NOTE_LINES (CREDIT_NOTE_ID, LINE_NO, DESCRIPTION, AMOUNT, VAT_AMOUNT)
       VALUES (:id, :line_no, :description, :amount, :vat)`,
      { id: creditNoteId, line_no: i + 1, description: lines[i].description, amount: lines[i].amount, vat: lines[i].vat },
      { autoCommit: false }
    );
  }
}

// ---- Counts for the Credit Notes menu ----
app.get('/api/supplier-orders/credit-notes/summary', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT SUM(CASE WHEN STATUS = 'PENDING' THEN 1 ELSE 0 END) AS PENDING_COUNT,
              SUM(CASE WHEN STATUS = 'COMPLETED' THEN 1 ELSE 0 END) AS COMPLETED_COUNT
       FROM SUPPLIER_CREDIT_NOTES`
    ));
    const row = lower(result.rows)[0] || {};
    res.json({ pending: Number(row.pending_count) || 0, completed: Number(row.completed_count) || 0 });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- List by status (?status=PENDING | COMPLETED), newest first ----
app.get('/api/supplier-orders/credit-notes', async (req, res) => {
  const status = String(req.query.status || 'PENDING').toUpperCase();
  if (status !== 'PENDING' && status !== 'COMPLETED') return res.status(400).json({ error: 'status must be PENDING or COMPLETED' });
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT c.CREDIT_NOTE_ID, c.SUPPLIER_NAME, c.REFERENCE, c.STATUS, c.CREATED_BY, c.CREATED_AT,
              c.UPDATED_AT, c.COMPLETED_AT, c.COMPLETED_BY, c.NET_TOTAL, c.VAT_TOTAL, c.GROSS_TOTAL,
              (SELECT COUNT(*) FROM SUPPLIER_CREDIT_NOTE_LINES l WHERE l.CREDIT_NOTE_ID = c.CREDIT_NOTE_ID) AS LINE_COUNT
       FROM SUPPLIER_CREDIT_NOTES c
       WHERE c.STATUS = :status
       ORDER BY c.CREDIT_NOTE_ID DESC
       FETCH FIRST 500 ROWS ONLY`,
      { status }
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- One credit note with its lines (used by Edit and Download) ----
app.get('/api/supplier-orders/credit-notes/:id', async (req, res) => {
  try {
    const out = await withConnection(async conn => {
      const h = await conn.execute(
        `SELECT CREDIT_NOTE_ID, SUPPLIER_NAME, REFERENCE, STATUS, CREATED_BY, CREATED_AT, UPDATED_AT,
                COMPLETED_AT, COMPLETED_BY, NET_TOTAL, VAT_TOTAL, GROSS_TOTAL
         FROM SUPPLIER_CREDIT_NOTES WHERE CREDIT_NOTE_ID = :id`,
        { id: req.params.id }
      );
      const header = lower(h.rows)[0];
      if (!header) return null;
      const l = await conn.execute(
        `SELECT LINE_NO, DESCRIPTION, AMOUNT, VAT_AMOUNT
         FROM SUPPLIER_CREDIT_NOTE_LINES WHERE CREDIT_NOTE_ID = :id ORDER BY LINE_NO`,
        { id: req.params.id }
      );
      return { ...header, lines: lower(l.rows) };
    });
    if (!out) return res.status(404).json({ error: 'Credit note not found' });
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Create: always starts as PENDING ----
app.post('/api/supplier-orders/credit-notes', async (req, res) => {
  const parsed = parseCreditNoteBody(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const by = cnUserName(req);
  try {
    const newId = await withConnection(async conn => {
      try {
        const r = await conn.execute(
          `INSERT INTO SUPPLIER_CREDIT_NOTES (SUPPLIER_NAME, REFERENCE, STATUS, CREATED_BY, NET_TOTAL, VAT_TOTAL, GROSS_TOTAL)
           VALUES (:supplier_name, :reference, 'PENDING', :created_by, :net, :vat, :gross)
           RETURNING CREDIT_NOTE_ID INTO :new_id`,
          {
            supplier_name: { val: parsed.header.supplierName || null, type: oracledb.STRING },
            reference: { val: parsed.header.reference || null, type: oracledb.STRING },
            created_by: { val: by, type: oracledb.STRING },
            net: parsed.header.net,
            vat: parsed.header.vat,
            gross: parsed.header.gross,
            new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
          },
          { autoCommit: false }
        );
        const id = r.outBinds.new_id[0];
        await insertCreditNoteLines(conn, id, parsed.lines);
        await conn.commit();
        return id;
      } catch (e) {
        try { await conn.rollback(); } catch (_) {}
        throw e;
      }
    });
    res.json({ ok: true, credit_note_id: newId });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Edit: only while PENDING; replaces the header details and all lines ----
app.put('/api/supplier-orders/credit-notes/:id', async (req, res) => {
  const parsed = parseCreditNoteBody(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const by = cnUserName(req);
  try {
    const outcome = await withConnection(async conn => {
      try {
        const u = await conn.execute(
          `UPDATE SUPPLIER_CREDIT_NOTES
              SET SUPPLIER_NAME = :supplier_name, REFERENCE = :reference,
                  NET_TOTAL = :net, VAT_TOTAL = :vat, GROSS_TOTAL = :gross,
                  UPDATED_AT = SYSTIMESTAMP, UPDATED_BY = :updated_by
            WHERE CREDIT_NOTE_ID = :id AND STATUS = 'PENDING'`,
          {
            supplier_name: { val: parsed.header.supplierName || null, type: oracledb.STRING },
            reference: { val: parsed.header.reference || null, type: oracledb.STRING },
            net: parsed.header.net,
            vat: parsed.header.vat,
            gross: parsed.header.gross,
            updated_by: { val: by, type: oracledb.STRING },
            id: req.params.id
          },
          { autoCommit: false }
        );
        if (!u.rowsAffected) { await conn.rollback(); return 'not-editable'; }
        await conn.execute(`DELETE FROM SUPPLIER_CREDIT_NOTE_LINES WHERE CREDIT_NOTE_ID = :id`, { id: req.params.id }, { autoCommit: false });
        await insertCreditNoteLines(conn, req.params.id, parsed.lines);
        await conn.commit();
        return 'ok';
      } catch (e) {
        try { await conn.rollback(); } catch (_) {}
        throw e;
      }
    });
    if (outcome === 'not-editable') return res.status(409).json({ error: 'Only a pending credit note can be edited' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- "Completed": moves a PENDING credit note to the Completed list ----
app.post('/api/supplier-orders/credit-notes/:id/complete', async (req, res) => {
  const by = cnUserName(req);
  try {
    const r = await withConnection(conn => conn.execute(
      `UPDATE SUPPLIER_CREDIT_NOTES
          SET STATUS = 'COMPLETED', COMPLETED_AT = SYSTIMESTAMP, COMPLETED_BY = :completed_by
        WHERE CREDIT_NOTE_ID = :id AND STATUS = 'PENDING'`,
      { completed_by: { val: by, type: oracledb.STRING }, id: req.params.id },
      { autoCommit: true }
    ));
    if (!r.rowsAffected) return res.status(409).json({ error: 'This credit note is not pending (it may already be completed)' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   STOCK INFO > ONLINE DATA > SUPPLIER
   Tracks, per product, whether the three pieces of online-listing data
   are done: Images, Description, Other Details. A product is "complete"
   once all three are ticked; it can be sent back to "incomplete" (which
   clears the three ticks so it genuinely needs doing again).

   Products are grouped Preferred / Non-Preferred per supplier using the
   same SUPPLIER_STOCK.PREFERRED flag the Supplier Orders screens use.
   Completion is stored per PRODUCT (STOCKID), not per supplier-product,
   because images/description/details belong to the product — if the same
   product sits under two suppliers it only needs doing once.

   Routes live under /api/stock/ on purpose, so anyone with Stock Info
   access can use this without also needing the Supplier Orders module.

   Table (created automatically on boot by ensureOnlineDataChecksTable):
     CREATE TABLE ONLINE_DATA_CHECKS (
       STOCKID          NUMBER PRIMARY KEY,
       IMAGES_DONE      NUMBER(1) DEFAULT 0 NOT NULL,
       DESCRIPTION_DONE NUMBER(1) DEFAULT 0 NOT NULL,
       OTHER_DONE       NUMBER(1) DEFAULT 0 NOT NULL,
       IS_COMPLETE      NUMBER(1) DEFAULT 0 NOT NULL,
       COMPLETED_AT     TIMESTAMP,
       UPDATED_AT       TIMESTAMP DEFAULT SYSTIMESTAMP,
       UPDATED_BY       VARCHAR2(200)
     );
   --------------------------------------------------------- */
async function ensureOnlineDataChecksTable() {
  const statements = [
    `CREATE TABLE ONLINE_DATA_CHECKS (
       STOCKID          NUMBER PRIMARY KEY,
       IMAGES_DONE      NUMBER(1) DEFAULT 0 NOT NULL,
       DESCRIPTION_DONE NUMBER(1) DEFAULT 0 NOT NULL,
       OTHER_DONE       NUMBER(1) DEFAULT 0 NOT NULL,
       IS_COMPLETE      NUMBER(1) DEFAULT 0 NOT NULL,
       COMPLETED_AT     TIMESTAMP,
       UPDATED_AT       TIMESTAMP DEFAULT SYSTIMESTAMP,
       UPDATED_BY       VARCHAR2(200)
     )`,
    `CREATE INDEX ONLINE_DATA_CHECKS_IX ON ONLINE_DATA_CHECKS (IS_COMPLETE)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[online-data] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        // 955 = object already exists (made on an earlier boot) — expected.
        if (e.errorNum !== 955) console.error('[online-data] schema error:', e.message);
      }
    }
  });
}

// ---- Supplier search for the Online Data screen (same matching as
//      /api/suppliers/search, but under /api/stock/ so the Stock Info
//      permission is enough). ----
app.get('/api/stock/online-data/suppliers', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ items: [] });
  try {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const binds = {};
    const matchExprs = words.map((w, i) => {
      binds['w' + i] = w;
      return `CASE WHEN UPPER(NAME) LIKE '%' || UPPER(:w${i}) || '%' THEN 1 ELSE 0 END`;
    });
    const orClauses = words.map((w, i) => `UPPER(NAME) LIKE '%' || UPPER(:w${i}) || '%'`).join(' OR ');
    const result = await withConnection(conn => conn.execute(
      `SELECT SUPPID, NAME FROM (
         SELECT SUPPID, NAME, (${matchExprs.join(' + ')}) AS MATCH_COUNT
         FROM SUPPLIERS WHERE ${orClauses}
       )
       ORDER BY MATCH_COUNT DESC, NAME
       FETCH FIRST 25 ROWS ONLY`,
      binds
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Suppliers that already have Online Data progress (at least one product
//      with a tick, or completed), most recently worked on first — so the
//      Select Supplier screen can offer "continue where you left off". ----
app.get('/api/stock/online-data/started', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT SUPPID, NAME, TOTAL, DONE, PARTIAL, LAST_UPDATED FROM (
         SELECT sup.SUPPID, sup.NAME,
                COUNT(DISTINCT ss.STOCKID) AS TOTAL,
                COUNT(DISTINCT CASE WHEN c.IS_COMPLETE = 1 THEN ss.STOCKID END) AS DONE,
                COUNT(DISTINCT CASE WHEN NVL(c.IS_COMPLETE, 0) = 0
                                     AND NVL(c.IMAGES_DONE, 0) + NVL(c.DESCRIPTION_DONE, 0) + NVL(c.OTHER_DONE, 0) > 0
                                    THEN ss.STOCKID END) AS PARTIAL,
                MAX(c.UPDATED_AT) AS LAST_UPDATED
         FROM SUPPLIERS sup
         JOIN SUPPLIER_STOCK ss ON ss.SUPPID = sup.SUPPID
         LEFT JOIN ONLINE_DATA_CHECKS c ON c.STOCKID = ss.STOCKID
         GROUP BY sup.SUPPID, sup.NAME
       )
       WHERE DONE + PARTIAL > 0
       ORDER BY LAST_UPDATED DESC NULLS LAST, NAME`
    ));
    res.json({ items: lower(result.rows).map(r => ({
      suppid: r.suppid, name: r.name,
      total: Number(r.total) || 0, complete: Number(r.done) || 0, partial: Number(r.partial) || 0
    })) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ====================================================================
//  WOOCOMMERCE WEBSITE STATUS (Online Data > Supplier > product lists)
//  Reads every product from the WooCommerce REST API (read-only calls) and
//  matches it to our products so each row can show Published / Draft / etc.
//
//  Render environment variables (Environment tab of THIS backend service):
//    WC_URL              e.g. https://www.yourshop.co.uk   (no trailing slash needed)
//    WC_KEY              ck_xxxxxxxx   (WooCommerce > Settings > Advanced > REST API)
//    WC_SECRET           cs_xxxxxxxx
//    WC_CACHE_MINUTES    optional, default 10 — how long the product list is cached
//
//  Matching: a WooCommerce product matches when its SKU (or its GTIN/UPC/EAN
//  "global unique ID" field) equals one of our barcodes, or our supplier
//  catalogue no. / stock no. Leading zeros and spaces are ignored.
//  Anything with no match is reported as "not_found" (not on the website).
// ====================================================================
const WC_SITE_URL = (process.env.WC_URL || process.env.WC_SITE_URL || process.env.WOOCOMMERCE_URL || '').trim().replace(/\/+$/, '');
const WC_KEY = (process.env.WC_KEY || process.env.WC_CONSUMER_KEY || process.env.WOOCOMMERCE_CONSUMER_KEY || '').trim();
const WC_SECRET = (process.env.WC_SECRET || process.env.WC_CONSUMER_SECRET || process.env.WOOCOMMERCE_CONSUMER_SECRET || '').trim();
const WC_EXTRA_HEADER = (process.env.WC_EXTRA_HEADER || '').trim();
// This is the User-Agent DCS Digital's Cloudflare rule looks for.
// It is the default, so the env vars no longer have to carry it.
// Override with WC_USER_AGENT on Render only if Scott changes the rule.
const WC_USER_AGENT = (process.env.WC_USER_AGENT || 'X-Hallan-Sync').trim();
// WC_SOURCE = 'oracle' (default): website status is read from the WOO_PRODUCTS table that the PowerShell
// sync (Hallan-WooSync.ps1) keeps up to date, so this server never calls the website (no Cloudflare 403s).
// WC_SOURCE = 'direct': old behaviour, call the WooCommerce REST API from here (needs WC_URL/WC_KEY/WC_SECRET).
const WC_SOURCE = String(process.env.WC_SOURCE || 'oracle').trim().toLowerCase() === 'direct' ? 'direct' : 'oracle';
const WOO_STALE_MIN = Math.max(5, Number(process.env.WOO_STALE_MINUTES) || 30);
const WC_CACHE_MS = Math.max(1, Number(process.env.WC_CACHE_MINUTES) || (WC_SOURCE === 'oracle' ? 1 : 10)) * 60 * 1000;
const WC_PAGE_CONCURRENCY = 2;   // pages fetched at once (gentle on Cloudflare / the host)
const WC_MAX_ATTEMPTS = 4;       // tries per page before giving up

const wcCache = { fetchedAt: 0, syncedAt: 0, map: null, total: 0, error: null, inflight: null };

function wcConfigured() { return WC_SOURCE === 'oracle' ? true : !!(WC_SITE_URL && WC_KEY && WC_SECRET); }
function wcNormKey(v) { return String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, ''); }
function wcAltKey(k) { return k.replace(/^0+/, ''); }

function wcBuildHeaders() {
  const auth = Buffer.from(WC_KEY + ':' + WC_SECRET).toString('base64');
  const headers = {
    Authorization: 'Basic ' + auth,
    Accept: 'application/json',
    'User-Agent': WC_USER_AGENT
  };
  // Optional extra header, format  Header-Name:value
  // (If it is  User-Agent:something  it overrides the default above.)
  if (WC_EXTRA_HEADER.includes(':')) {
    const i = WC_EXTRA_HEADER.indexOf(':');
    const name = WC_EXTRA_HEADER.slice(0, i).trim();
    const value = WC_EXTRA_HEADER.slice(i + 1).trim();
    if (name && value) headers[name] = value;
  }
  return headers;
}

async function wcFetchPage(page, attempt = 1) {
  const url = WC_SITE_URL + '/wp-json/wc/v3/products'
    + '?per_page=100&page=' + page + '&status=any'
    + '&_fields=id,name,sku,status,permalink,global_unique_id';
  const headers = wcBuildHeaders();

  let r;
  try {
    r = await fetch(url, { headers, signal: AbortSignal.timeout(45000) });
  } catch (netErr) {
    // timeout / connection reset: retry
    if (attempt < WC_MAX_ATTEMPTS) {
      await new Promise(res => setTimeout(res, attempt * 1500));
      return wcFetchPage(page, attempt + 1);
    }
    throw new Error('WooCommerce page ' + page + ' network error: ' + netErr.message);
  }

  if (!r.ok) {
    // Transient block, rate limit or server error: wait and retry
    if ([403, 429, 500, 502, 503, 504].includes(r.status) && attempt < WC_MAX_ATTEMPTS) {
      await new Promise(res => setTimeout(res, attempt * 1500));
      return wcFetchPage(page, attempt + 1);
    }
    const t = await r.text().catch(() => '');
    const cfMitigated = r.headers.get('cf-mitigated') || 'none';
    const looksLikeCloudflare = cfMitigated !== 'none' || /just a moment|cf-chl|attention required/i.test(t);
    throw new Error(
      'WooCommerce API ' + r.status + ' on page ' + page
      + (looksLikeCloudflare ? ' (Cloudflare challenge)' : '')
      + ' | UA sent: ' + headers['User-Agent']
      + ' | cf-mitigated: ' + cfMitigated
      + ' | cf-ray: ' + (r.headers.get('cf-ray') || 'none')
      + ' | ' + t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150)
    );
  }

  const totalPages = Number(r.headers.get('x-wp-totalpages')) || 1;
  const total = Number(r.headers.get('x-wp-total')) || 0;
  const rows = await r.json();
  return { rows: Array.isArray(rows) ? rows : [], totalPages, total };
}

// Reads the website copy that Hallan-WooSync.ps1 keeps in Oracle (WOO_PRODUCTS).
async function wcLoadFromOracle() {
  const rows = lower((await withConnection(conn => conn.execute(
    `SELECT WOO_ID, SKU, GTIN, NAME, STATUS, PERMALINK FROM WOO_PRODUCTS`, [], { maxRows: 0 }))).rows);
  const state = {};
  lower((await withConnection(conn => conn.execute(`SELECT STATE_KEY, STATE_VALUE FROM WOO_SYNC_STATE`))).rows)
    .forEach(r => { state[r.state_key] = r.state_value; });
  if (!rows.length) throw new Error('No website products in Oracle yet - the PowerShell sync (Hallan-WooSync.ps1) has not loaded any. '
    + (state.LAST_PULL_ERROR ? 'Last sync error: ' + state.LAST_PULL_ERROR : ''));
  const map = new Map();
  const put = (key, p) => {
    if (!key) return;
    const entry = { id: Number(p.woo_id), status: p.status || 'unknown', permalink: p.permalink || '', name: p.name || '' };
    if (!map.has(key)) map.set(key, entry);
    const alt = wcAltKey(key);
    if (alt && !map.has(alt)) map.set(alt, entry);
  };
  rows.forEach(p => { put(wcNormKey(p.sku), p); put(wcNormKey(p.gtin), p); });
  const syncedAt = state.LAST_PULL_OK_AT ? Date.parse(state.LAST_PULL_OK_AT) || 0 : 0;
  let warning = null;
  if (state.LAST_PULL_ERROR) warning = 'The last website sync failed: ' + state.LAST_PULL_ERROR;
  else if (!syncedAt || (Date.now() - syncedAt) > WOO_STALE_MIN * 60 * 1000) {
    warning = 'The website sync has not run since ' + (syncedAt ? new Date(syncedAt).toISOString() : 'ever') + ' - is the PowerShell scheduled task running?';
  }
  return { map, total: rows.length, syncedAt, warning };
}

async function wcLoadAllProducts() {
  if (WC_SOURCE === 'oracle') return wcLoadFromOracle();
  const first = await wcFetchPage(1);
  let all = first.rows;
  const pages = [];
  for (let p = 2; p <= first.totalPages; p++) pages.push(p);
  for (let i = 0; i < pages.length; i += WC_PAGE_CONCURRENCY) {
    const batch = await Promise.all(pages.slice(i, i + WC_PAGE_CONCURRENCY).map(p => wcFetchPage(p)));
    batch.forEach(b => { all = all.concat(b.rows); });
    await new Promise(res => setTimeout(res, 150)); // short breather between batches
  }
  const map = new Map();
  const put = (key, p) => {
    if (!key) return;
    const entry = { id: p.id, status: p.status || 'unknown', permalink: p.permalink || '', name: p.name || '' };
    if (!map.has(key)) map.set(key, entry);
    const alt = wcAltKey(key);
    if (alt && !map.has(alt)) map.set(alt, entry);
  };
  all.forEach(p => {
    put(wcNormKey(p.sku), p);
    put(wcNormKey(p.global_unique_id), p);
  });
  return { map, total: all.length };
}

// Returns { map, configured, fetchedAt, total, error }. Never throws: if the
// website can't be reached the (possibly stale) cache is returned with the
// error alongside, so the page keeps working.
async function wcGetProducts(force) {
  if (!wcConfigured()) return { map: null, configured: false, fetchedAt: 0, total: 0, error: null };
  const fresh = wcCache.map && (Date.now() - wcCache.fetchedAt) < WC_CACHE_MS;
  if (fresh && !force) {
    return { map: wcCache.map, configured: true, fetchedAt: wcCache.syncedAt || wcCache.fetchedAt, total: wcCache.total, error: wcCache.error };
  }
  if (!wcCache.inflight) {
    wcCache.inflight = wcLoadAllProducts()
      .then(r => { wcCache.map = r.map; wcCache.total = r.total; wcCache.fetchedAt = Date.now(); wcCache.syncedAt = r.syncedAt || 0; wcCache.error = r.warning || null; })
      .catch(e => { wcCache.error = e.message; console.error('[woocommerce] fetch failed:', e.message); })
      .finally(() => { wcCache.inflight = null; });
  }
  if (wcCache.map && !force) {     // stale copy: answer now, refresh in the background
    return { map: wcCache.map, configured: true, fetchedAt: wcCache.syncedAt || wcCache.fetchedAt, total: wcCache.total, error: wcCache.error };
  }
  await wcCache.inflight;
  return { map: wcCache.map, configured: true, fetchedAt: wcCache.syncedAt || wcCache.fetchedAt, total: wcCache.total, error: wcCache.error };
}

// Works out the website status for one of our products.
function wcStatusFor(map, candidates) {
  if (!map) return { web_status: 'unknown', web_id: null, web_url: '' };
  for (const c of candidates) {
    const k = wcNormKey(c);
    if (!k) continue;
    const hit = map.get(k) || map.get(wcAltKey(k));
    if (hit) return { web_status: hit.status, web_id: hit.id, web_url: hit.permalink };
  }
  return { web_status: 'not_found', web_id: null, web_url: '' };
}

// ---- WordPress admin "Edit product" link --------------------------------------------------
// In WooCommerce a product IS a WordPress post (post type "product"), so the product id the REST API
// returns (WOO_PRODUCTS.WOO_ID, saved by Hallan-WooSync.ps1) is exactly the number in
//   https://hallans.co.uk/wp-admin/post.php?post=47794&action=edit      (47794 = the product's id)
// Site address: WP_ADMIN_URL env var if set, otherwise taken from the product's own permalink
// (so it always matches the live site, www or not), otherwise WC_URL.
const WP_ADMIN_URL = (process.env.WP_ADMIN_URL || '').trim().replace(/\/+$/, '').replace(/\/wp-admin$/i, '');
function wpEditUrl(wooId, permalink) {
  const id = Number(wooId);
  if (!Number.isFinite(id) || id <= 0) return '';
  let base = WP_ADMIN_URL;
  if (!base && permalink) { try { base = new URL(permalink).origin; } catch (e) { base = ''; } }
  if (!base) base = WC_SITE_URL;
  return base ? (base + '/wp-admin/post.php?post=' + Math.trunc(id) + '&action=edit') : '';
}

// stock id -> the website product it was pushed to (WOO_SYNC), with that product's current status.
async function wooLinkMap() {
  const m = new Map();
  try {
    const rows = lower((await withConnection(conn => conn.execute(
      `SELECT l.STOCKID, l.WOO_PRODUCT_ID, w.STATUS, w.PERMALINK
         FROM WOO_SYNC l JOIN WOO_PRODUCTS w ON w.WOO_ID = l.WOO_PRODUCT_ID`, [], { maxRows: 0 }))).rows);
    rows.forEach(r => m.set(Number(r.stockid), { id: Number(r.woo_product_id), status: r.status || 'unknown', permalink: r.permalink || '' }));
  } catch (e) { console.error('[woo] link map failed:', e.message); }
  return m;
}

// stock id -> state of its latest website send, only while it is waiting / running / failed.
async function wooQueueMap() {
  const m = new Map();
  try {
    const rows = lower((await withConnection(conn => conn.execute(
      `SELECT q.STOCKID, q.STATUS, q.MESSAGE FROM WOO_QUEUE q
        WHERE q.ID = (SELECT MAX(q2.ID) FROM WOO_QUEUE q2 WHERE q2.STOCKID = q.STOCKID AND q2.STATUS <> 'SUPERSEDED')
          AND q.STATUS IN ('PENDING', 'PROCESSING', 'ERROR')`, [], { maxRows: 0 }))).rows);
    rows.forEach(r => m.set(Number(r.stockid), { status: r.status, message: r.message || '' }));
  } catch (e) { console.error('[woo] queue map failed:', e.message); }
  return m;
}

// Which website product is this stock item?  Same order Hallan-WooSync.ps1 uses:
//   1) the product we pushed it to (WOO_SYNC)  2) website SKU = stock id  3) website GTIN = one of its barcodes.
// Catalogue / supplier numbers are deliberately NOT used: they could hit a different product.
function wooResolve(stockid, barcodes, linkMap, wcMap) {
  const link = linkMap && linkMap.get(Number(stockid));
  if (link) return { web_status: link.status, web_id: link.id, web_url: link.permalink, web_edit_url: wpEditUrl(link.id, link.permalink) };
  if (!wcMap) return { web_status: 'unknown', web_id: null, web_url: '', web_edit_url: '' };
  const w = wcStatusFor(wcMap, [String(stockid), ...(barcodes || [])]);
  return { web_status: w.web_status, web_id: w.web_id, web_url: w.web_url, web_edit_url: w.web_id ? wpEditUrl(w.web_id, w.web_url) : '' };
}

// ---- Quick check that the WooCommerce connection works (handy when setting up)
app.get('/api/stock/online-data/woo-status', async (req, res) => {
  try {
    const w = await wcGetProducts(req.query.refresh === '1');
    res.json({
      configured: w.configured,
      ok: w.configured && !w.error && !!w.map,
      source: WC_SOURCE,
      products_on_website: w.total,
      fetched_at: w.fetchedAt ? new Date(w.fetchedAt).toISOString() : null,
      error: w.error
    });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Counts for one supplier: Preferred / Non-Preferred x Incomplete / Complete ----
app.get('/api/stock/online-data/summary', async (req, res) => {
  const suppId = Number(req.query.suppid);
  if (!Number.isFinite(suppId)) return res.status(400).json({ error: 'suppid is required' });
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT CASE WHEN NVL(ss.PREFERRED, 0) = 1 THEN 1 ELSE 0 END AS PREF,
              CASE WHEN NVL(c.IS_COMPLETE, 0) = 1 THEN 1 ELSE 0 END AS DONE,
              COUNT(*) AS CNT
       FROM SUPPLIER_STOCK ss
       JOIN VESTOCK s ON s.STOCKID = ss.STOCKID
       LEFT JOIN ONLINE_DATA_CHECKS c ON c.STOCKID = ss.STOCKID
       WHERE ss.SUPPID = :suppId
       GROUP BY CASE WHEN NVL(ss.PREFERRED, 0) = 1 THEN 1 ELSE 0 END,
                CASE WHEN NVL(c.IS_COMPLETE, 0) = 1 THEN 1 ELSE 0 END`,
      { suppId }
    ));
    const out = {
      preferred:     { incomplete: 0, complete: 0 },
      non_preferred: { incomplete: 0, complete: 0 }
    };
    lower(result.rows).forEach(r => {
      const group = r.pref === 1 ? out.preferred : out.non_preferred;
      group[r.done === 1 ? 'complete' : 'incomplete'] = Number(r.cnt) || 0;
    });
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- The product list itself.
//      Query params:
//        suppid    - supplier
//        preferred - 'yes' | 'no'
//        status    - 'incomplete' | 'complete' ----
app.get('/api/stock/online-data/items', async (req, res) => {
  const suppId = Number(req.query.suppid);
  const preferred = (req.query.preferred || '').trim().toLowerCase();
  const status = (req.query.status || '').trim().toLowerCase();
  if (!Number.isFinite(suppId)) return res.status(400).json({ error: 'suppid is required' });
  if (preferred !== 'yes' && preferred !== 'no') return res.status(400).json({ error: "preferred must be 'yes' or 'no'" });
  if (status !== 'incomplete' && status !== 'complete') return res.status(400).json({ error: "status must be 'incomplete' or 'complete'" });
  try {
    const preferredClause = preferred === 'yes' ? 'AND ss.PREFERRED = 1' : 'AND NVL(ss.PREFERRED, 0) != 1';
    const statusClause = status === 'complete' ? 'AND NVL(c.IS_COMPLETE, 0) = 1' : 'AND NVL(c.IS_COMPLETE, 0) = 0';
    const result = await withConnection(conn => conn.execute(
      `SELECT s.STOCKID, s.NAME,
              (SELECT LISTAGG(b.BARCODE, ', ') WITHIN GROUP (ORDER BY b.BARCODE)
               FROM VEBARCODES b WHERE b.STOCKID = s.STOCKID) AS BARCODES,
              NVL(c.IMAGES_DONE, 0) AS IMAGES_DONE,
              NVL(c.DESCRIPTION_DONE, 0) AS DESCRIPTION_DONE,
              NVL(c.OTHER_DONE, 0) AS OTHER_DONE,
              NVL(c.IS_COMPLETE, 0) AS IS_COMPLETE,
              ss.CATNO, ss.STOCKNO
       FROM SUPPLIER_STOCK ss
       JOIN VESTOCK s ON s.STOCKID = ss.STOCKID
       LEFT JOIN ONLINE_DATA_CHECKS c ON c.STOCKID = ss.STOCKID
       WHERE ss.SUPPID = :suppId ${preferredClause} ${statusClause}
       ORDER BY s.NAME`,
      { suppId }
    ));
    // Website (WooCommerce) status — cached, so this is instant after the first load.
    // ?refresh=1 forces a fresh pull from the website.
    const web = await wcGetProducts(req.query.refresh === '1');
    const items = lower(result.rows).map(r => {
      const barcodeList = (r.barcodes || '').split(',').map(b => b.trim()).filter(Boolean);
      const w = wcStatusFor(web.map, [String(r.stockid), ...barcodeList, r.catno, r.stockno]);   // the website SKU is the stock id
      return {
        stockid: r.stockid,
        name: r.name,
        barcodes: r.barcodes || '',
        images_done: r.images_done === 1,
        description_done: r.description_done === 1,
        other_done: r.other_done === 1,
        is_complete: r.is_complete === 1,
        web_status: w.web_status,   // publish | draft | pending | private | future | not_found | unknown
        web_id: w.web_id,
        web_url: w.web_url
      };
    });
    res.json({
      items,
      web: {
        configured: web.configured,
        ok: web.configured && !web.error && !!web.map,
        error: web.error,
        total: web.total,
        fetched_at: web.fetchedAt ? new Date(web.fetchedAt).toISOString() : null
      }
    });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Save ticks for one product. Send any of images_done /
//      description_done / other_done (booleans); anything left out keeps its
//      current value. When all three end up ticked the product becomes
//      complete, i.e. moves from the Incomplete List to the Complete List. ----
app.put('/api/stock/online-data/items/:stockid', async (req, res) => {
  const stockid = Number(req.params.stockid);
  if (!Number.isFinite(stockid)) return res.status(400).json({ error: 'Invalid stock id' });
  const body = req.body || {};
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    const saved = await withConnection(async conn => {
      const cur = lower((await conn.execute(
        `SELECT IMAGES_DONE, DESCRIPTION_DONE, OTHER_DONE FROM ONLINE_DATA_CHECKS WHERE STOCKID = :id`,
        { id: stockid }
      )).rows)[0] || {};
      const pick = (key, current) => (body[key] === undefined ? (current === 1 ? 1 : 0) : (body[key] ? 1 : 0));
      const images = pick('images_done', cur.images_done);
      const description = pick('description_done', cur.description_done);
      const other = pick('other_done', cur.other_done);
      const complete = (images && description && other) ? 1 : 0;
      await conn.execute(
        `MERGE INTO ONLINE_DATA_CHECKS t
         USING (SELECT :id AS STOCKID FROM DUAL) src ON (t.STOCKID = src.STOCKID)
         WHEN MATCHED THEN UPDATE SET
           t.IMAGES_DONE = :img, t.DESCRIPTION_DONE = :descr, t.OTHER_DONE = :oth,
           t.IS_COMPLETE = :comp,
           t.COMPLETED_AT = CASE WHEN :comp2 = 1 THEN SYSTIMESTAMP ELSE NULL END,
           t.UPDATED_AT = SYSTIMESTAMP, t.UPDATED_BY = :updby
         WHEN NOT MATCHED THEN INSERT
           (STOCKID, IMAGES_DONE, DESCRIPTION_DONE, OTHER_DONE, IS_COMPLETE, COMPLETED_AT, UPDATED_AT, UPDATED_BY)
           VALUES (:id2, :img2, :descr2, :oth2, :comp3,
                   CASE WHEN :comp4 = 1 THEN SYSTIMESTAMP ELSE NULL END, SYSTIMESTAMP, :updby2)`,
        {
          id: stockid, img: images, descr: description, oth: other, comp: complete, comp2: complete, updby: by,
          id2: stockid, img2: images, descr2: description, oth2: other, comp3: complete, comp4: complete, updby2: by
        },
        { autoCommit: true }
      );
      return { stockid, images_done: !!images, description_done: !!description, other_done: !!other, is_complete: !!complete };
    });
    res.json({ item: saved });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Send a completed product back to the Incomplete List. Clears all
//      three ticks so it genuinely needs going through again (otherwise it
//      would instantly count as complete again). ----
app.post('/api/stock/online-data/items/:stockid/reopen', async (req, res) => {
  const stockid = Number(req.params.stockid);
  if (!Number.isFinite(stockid)) return res.status(400).json({ error: 'Invalid stock id' });
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    await withConnection(conn => conn.execute(
      `UPDATE ONLINE_DATA_CHECKS
       SET IMAGES_DONE = 0, DESCRIPTION_DONE = 0, OTHER_DONE = 0, IS_COMPLETE = 0,
           COMPLETED_AT = NULL, UPDATED_AT = SYSTIMESTAMP, UPDATED_BY = :updby
       WHERE STOCKID = :id`,
      { id: stockid, updby: by },
      { autoCommit: true }
    ));
    res.json({ item: { stockid, images_done: false, description_done: false, other_done: false, is_complete: false } });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ====================================================================
//  WOOCOMMERCE <-> ORACLE SYNC  (the PowerShell side is Hallan-WooSync.ps1)
//
//  Portal -> website:   Generate / Save / choosing a picture adds a row to WOO_QUEUE.
//                       Hallan-WooSync.ps1 (Task Scheduler, every 2 min) reads the queue, loads the
//                       product + SHOPIFY_CONTENT from Oracle and creates/updates the WooCommerce product.
//  Website -> portal:   the same script copies every WooCommerce product into WOO_PRODUCTS; the Online Data
//                       "Website status" column reads that table (WC_SOURCE=oracle, the default).
//
//  Tables (created on boot):
//    WOO_PRODUCTS    copy of the website catalogue (id, sku, status, link, price, stock, image count ...)
//    WOO_SYNC        stock id <-> WooCommerce product id, last push result, uploaded picture id/hash
//    WOO_QUEUE       outbox: PENDING -> PROCESSING -> DONE / ERROR (PUSH_MODE FILL = only fill blanks on
//                    existing products, FULL = replace our fields with the portal's content)
//    WOO_SYNC_STATE  heartbeat + last-pull markers written by the script
//
//  Optional env vars:  WOO_AUTO_QUEUE (default 1)   WOO_GENERATE_MODE (FULL|FILL, default FULL)
//                      WOO_STALE_MINUTES (default 30)   WC_SOURCE (oracle|direct)
//                      SH_IMAGE_SIZE (default 1200)   SH_IMAGE_FILL (default 0.85)
// ====================================================================
const WOO_AUTO_QUEUE = !['0', 'false', 'no', 'off'].includes(String(process.env.WOO_AUTO_QUEUE || '1').trim().toLowerCase());
const WOO_QUEUE_MAX_PER_REQUEST = 50;
// What Generate sends to the website. FULL (default) = the portal's text/picture replaces the website's, so the
// website matches what you checked here. Set WOO_GENERATE_MODE=FILL to only fill blanks on products already live.
const WOO_GENERATE_MODE = String(process.env.WOO_GENERATE_MODE || 'FULL').trim().toUpperCase() === 'FILL' ? 'FILL' : 'FULL';

async function ensureWooTables() {
  const ddls = [
    `CREATE TABLE WOO_PRODUCTS (
       WOO_ID NUMBER PRIMARY KEY, SKU VARCHAR2(200), GTIN VARCHAR2(100), NAME VARCHAR2(500),
       STATUS VARCHAR2(30), PRODUCT_TYPE VARCHAR2(30), PERMALINK VARCHAR2(1000),
       STOCK_STATUS VARCHAR2(30), MANAGE_STOCK NUMBER(1), STOCK_QTY NUMBER,
       PRICE NUMBER(12,2), REGULAR_PRICE NUMBER(12,2), SALE_PRICE NUMBER(12,2),
       IMAGE_COUNT NUMBER, IMAGE_URL VARCHAR2(1000), HAS_DESCRIPTION NUMBER(1), HAS_SHORT_DESC NUMBER(1),
       CATEGORIES VARCHAR2(1000), DATE_MODIFIED_GMT TIMESTAMP, SEEN_RUN NUMBER,
       SYNCED_AT TIMESTAMP DEFAULT SYSTIMESTAMP)`,
    `CREATE INDEX WOO_PRODUCTS_SKU_IX ON WOO_PRODUCTS (SKU)`,
    `CREATE INDEX WOO_PRODUCTS_GTIN_IX ON WOO_PRODUCTS (GTIN)`,
    `CREATE TABLE WOO_SYNC (
       STOCKID NUMBER PRIMARY KEY, WOO_PRODUCT_ID NUMBER, SKU VARCHAR2(200),
       IMAGE_HASH VARCHAR2(64), WOO_MEDIA_ID NUMBER, LAST_PUSHED_AT TIMESTAMP,
       LAST_ACTION VARCHAR2(30), LAST_ERROR VARCHAR2(2000))`,
    `CREATE TABLE WOO_QUEUE (
       ID NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, STOCKID NUMBER NOT NULL,
       PUSH_MODE VARCHAR2(10) DEFAULT 'FILL' NOT NULL, STATUS VARCHAR2(12) DEFAULT 'PENDING' NOT NULL,
       ATTEMPTS NUMBER DEFAULT 0 NOT NULL, REASON VARCHAR2(40),
       REQUESTED_AT TIMESTAMP DEFAULT SYSTIMESTAMP, REQUESTED_BY VARCHAR2(200),
       STARTED_AT TIMESTAMP, FINISHED_AT TIMESTAMP, RESULT_ACTION VARCHAR2(30),
       WOO_PRODUCT_ID NUMBER, MESSAGE VARCHAR2(2000))`,
    `CREATE INDEX WOO_QUEUE_ST_IX ON WOO_QUEUE (STATUS, STOCKID)`,
    `CREATE TABLE WOO_SYNC_STATE (
       STATE_KEY VARCHAR2(60) PRIMARY KEY, STATE_VALUE VARCHAR2(500), UPDATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP)`,
    // Website pictures -> portal photos (front / back). One row per product: PENDING = the "Pull from website"
    // button was pressed; DONE / NONE / ERROR = what Hallan-WooSync.ps1 did the last time it looked at the product.
    `CREATE TABLE WOO_PHOTO_IMPORT (
       STOCKID NUMBER PRIMARY KEY, STATUS VARCHAR2(12) DEFAULT 'PENDING' NOT NULL,
       REQUESTED_AT TIMESTAMP DEFAULT SYSTIMESTAMP, REQUESTED_BY VARCHAR2(200),
       FINISHED_AT TIMESTAMP, IMPORTED NUMBER DEFAULT 0, MESSAGE VARCHAR2(500))`
  ];
  for (const sql of ddls) {
    try {
      await withConnection(conn => conn.execute(sql, [], { autoCommit: true }));
      console.log('[woo] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
    } catch (e) {
      if (e.errorNum !== 955 && e.errorNum !== 1408) console.error('[woo] schema error:', e.message);   // 955/1408 = already there
    }
  }
}

// Adds products to the outbox. One PENDING row per product: a second request upgrades FILL -> FULL, never duplicates.
async function wooQueueProducts(stockids, by, mode, reason) {
  mode = mode === 'FULL' ? 'FULL' : 'FILL';
  const out = { queued: 0, upgraded: 0, already: 0 };
  await withConnection(async conn => {
    for (const id of stockids) {
      const ex = lower((await conn.execute(
        `SELECT ID, PUSH_MODE FROM WOO_QUEUE WHERE STOCKID = :id AND STATUS = 'PENDING'`, { id })).rows);
      if (ex.length) {
        if (mode === 'FULL' && ex.some(r => r.push_mode !== 'FULL')) {
          await conn.execute(`UPDATE WOO_QUEUE SET PUSH_MODE = 'FULL' WHERE STOCKID = :id AND STATUS = 'PENDING'`, { id }, { autoCommit: true });
          out.upgraded++;
        } else out.already++;
        continue;
      }
      // a failed earlier attempt is replaced by this fresh request
      await conn.execute(`UPDATE WOO_QUEUE SET STATUS = 'SUPERSEDED', FINISHED_AT = SYSTIMESTAMP WHERE STOCKID = :id AND STATUS = 'ERROR'`, { id }, { autoCommit: true });
      await conn.execute(
        `INSERT INTO WOO_QUEUE (STOCKID, PUSH_MODE, STATUS, REASON, REQUESTED_BY) VALUES (:id, :pm, 'PENDING', :why, :byu)`,
        { id, pm: mode, why: reason || null, byu: by || null }, { autoCommit: true });
      out.queued++;
    }
  });
  return out;
}

// Never throws: a problem with the website queue must not break Generate / Save.
async function wooAutoQueue(stockid, by, mode, reason) {
  if (!WOO_AUTO_QUEUE) return false;
  try {
    const has = lower((await withConnection(conn => conn.execute(
      `SELECT 1 AS X FROM SHOPIFY_CONTENT WHERE STOCKID = :id AND DBMS_LOB.GETLENGTH(DESCRIPTION) > 0`, { id: stockid }))).rows);
    if (!has.length) return false;
    await wooQueueProducts([stockid], by, mode, reason);
    return true;
  } catch (e) {
    console.error('[woo] could not queue stock ' + stockid + ' for the website:', e.message);
    return false;
  }
}

async function wooSyncState() {
  const st = {};
  lower((await withConnection(conn => conn.execute(`SELECT STATE_KEY, STATE_VALUE FROM WOO_SYNC_STATE`))).rows)
    .forEach(r => { st[r.state_key] = r.state_value; });
  const ts = st.LAST_RUN_AT ? Date.parse(st.LAST_RUN_AT) || 0 : 0;
  return {
    last_run_at: ts ? new Date(ts).toISOString() : null,
    last_run_ok: st.LAST_RUN_OK === '1',
    last_run_message: st.LAST_RUN_MSG || '',
    last_pull_at: st.LAST_PULL_OK_AT || null,
    last_pull_error: st.LAST_PULL_ERROR || '',
    stale: !ts || (Date.now() - ts) > WOO_STALE_MIN * 60 * 1000
  };
}

// Send products to the website queue now. Body: { stockids:[..], mode?:'FILL'|'FULL' (default FULL) }
app.post('/api/stock/woo/queue', async (req, res) => {
  const ids = [...new Set(((req.body && req.body.stockids) || []).map(Number).filter(Number.isFinite))];
  if (!ids.length) return res.status(400).json({ error: 'stockids is required' });
  if (ids.length > WOO_QUEUE_MAX_PER_REQUEST) return res.status(400).json({ error: 'Queue at most ' + WOO_QUEUE_MAX_PER_REQUEST + ' products per request' });
  const mode = (req.body && req.body.mode === 'FILL') ? 'FILL' : 'FULL';
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    const binds = {};
    const inList = ids.map((id, i) => { binds['i' + i] = id; return ':i' + i; }).join(',');
    const ready = new Set(lower((await withConnection(conn => conn.execute(
      `SELECT STOCKID FROM SHOPIFY_CONTENT WHERE STOCKID IN (${inList}) AND DBMS_LOB.GETLENGTH(DESCRIPTION) > 0`, binds))).rows).map(r => Number(r.stockid)));
    const todo = ids.filter(id => ready.has(id));
    const out = await wooQueueProducts(todo, by, mode, 'manual');
    res.json({ ok: true, ...out, skipped_no_content: ids.filter(id => !ready.has(id)) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Everything the portal needs to show "what happened on the website" for one product
app.get('/api/stock/woo/product/:stockid', async (req, res) => {
  const id = Number(req.params.stockid);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad stock id' });
  try {
    const data = await withConnection(async conn => {
      const queue = lower((await conn.execute(
        `SELECT ID, PUSH_MODE, STATUS, ATTEMPTS, REQUESTED_AT, FINISHED_AT, RESULT_ACTION, MESSAGE
           FROM WOO_QUEUE WHERE STOCKID = :id ORDER BY ID DESC FETCH FIRST 1 ROWS ONLY`, { id })).rows)[0] || null;
      const link = lower((await conn.execute(
        `SELECT l.WOO_PRODUCT_ID, l.LAST_PUSHED_AT, l.LAST_ACTION, l.LAST_ERROR, w.STATUS AS WOO_STATUS, w.PERMALINK
           FROM WOO_SYNC l LEFT JOIN WOO_PRODUCTS w ON w.WOO_ID = l.WOO_PRODUCT_ID WHERE l.STOCKID = :id`, { id })).rows)[0] || null;
      const stock = lower((await conn.execute(`${SH_STOCK_SELECT} WHERE s.STOCKID = :id`, { id })).rows)[0] || null;
      return { queue, link, stock };
    });
    let website = { status: 'unknown', url: '', edit_url: '', id: null };
    if (data.link && data.link.woo_status) {
      website = { status: data.link.woo_status, url: data.link.permalink || '', edit_url: wpEditUrl(data.link.woo_product_id, data.link.permalink), id: Number(data.link.woo_product_id) };
    } else if (data.stock) {
      const w = await wcGetProducts(false);
      const barcodes = String(data.stock.barcodes || '').split(',').map(b => b.trim()).filter(Boolean);
      const hit = wooResolve(id, barcodes, null, w.map);   // website SKU = stock id, then GTIN = barcode
      website = { status: hit.web_status, url: hit.web_url, edit_url: hit.web_edit_url, id: hit.web_id };
    }
    res.json({ stockid: id, queue: data.queue, link: data.link, website, sync: await wooSyncState(), auto_queue: WOO_AUTO_QUEUE });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Health of the whole website sync: queue counts, recent failures, heartbeat of the PowerShell task
app.get('/api/stock/woo/queue/status', async (req, res) => {
  try {
    const out = await withConnection(async conn => {
      const counts = {};
      lower((await conn.execute(`SELECT STATUS, COUNT(*) AS N FROM WOO_QUEUE WHERE STATUS <> 'SUPERSEDED' GROUP BY STATUS`)).rows)
        .forEach(r => { counts[r.status] = Number(r.n); });
      const errors = lower((await conn.execute(
        `SELECT q.STOCKID, s.NAME, q.ATTEMPTS, q.FINISHED_AT, q.MESSAGE
           FROM WOO_QUEUE q LEFT JOIN VESTOCK s ON s.STOCKID = q.STOCKID
          WHERE q.STATUS = 'ERROR' ORDER BY q.ID DESC FETCH FIRST 20 ROWS ONLY`)).rows);
      const mirror = lower((await conn.execute(`SELECT COUNT(*) AS N FROM WOO_PRODUCTS`)).rows)[0];
      return { counts, errors, products_on_website: Number(mirror.n) };
    });
    res.json({ ...out, sync: await wooSyncState() });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ====================================================================
//  SHOPIFY (Stock Info > Shopify)
//  Sends product details to the Shopify store through the Admin GraphQL API
//  and shows each product's Shopify status (Active / Draft / Archived /
//  Not on Shopify) — the same idea as the WooCommerce status above, but
//  this one can also WRITE: it creates or updates products.
//
//  Render environment variables (Environment tab of THIS backend service):
//    SHOPIFY_STORE            yourshop.myshopify.com   (the myshopify.com address, NOT the public domain)
//
//    -- Authentication: use ONE of these two options --
//    SHOPIFY_CLIENT_ID        Client ID      } Dev Dashboard app (recommended, new apps)
//    SHOPIFY_CLIENT_SECRET    Client secret  } the server fetches + refreshes the 24h token itself
//    SHOPIFY_ACCESS_TOKEN     shpat_xxx      (only if you already have a permanent token,
//                                             e.g. a legacy custom app made before 1 Jan 2026)
//
//    -- Optional --
//    SHOPIFY_API_VERSION      default 2026-04
//    SHOPIFY_NEW_PRODUCT_STATUS  DRAFT (default) | ACTIVE | ARCHIVED — status given to NEW products
//    SHOPIFY_PRICE_MODE       gross (default: adds VAT to VAT-rated items) | net (send price as stored)
//    SHOPIFY_VAT_RATE         default 0.2
//    SHOPIFY_VENDOR           vendor name to put on new products (blank = Shopify's default)
//    SHOPIFY_SYNC_STOCK       default on. Set 0 to stop pushing stock quantity.
//                             Needs SHOPIFY_LOCATION_ID + write_inventory scope.
//    SHOPIFY_LOCATION_ID      numeric location id (Shopify admin > Settings > Locations > click the location > number in the URL)
//    SHOPIFY_CACHE_MINUTES    default 10 — how long the Shopify product list is cached
//    SHOPIFY_STOCK_SYNC_MINUTES   default 10 — how often changed stock is pushed to Shopify in the
//                                 background (only runs when stock sync is on and SHOPIFY_LOCATION_ID is set).
//                                 0 = background sync off (stock then only goes out when a product is pushed)
//    SHOPIFY_STOCK_FULL_SYNC_HOURS  default 6 — every this many hours ALL linked products are re-sent, not just
//                                 the changed ones, to correct any drift (0 = never)
//
//  CONTINUOUS STOCK SYNC: every SHOPIFY_STOCK_SYNC_MINUTES the server compares each linked product's EPOS
//  quantity (VESTOCK.QUANTITY) with the quantity last sent (SHOPIFY_SYNC.LAST_QTY) and sends only the
//  differences to Shopify. Products not yet sent to Shopify (no row in SHOPIFY_SYNC) are not touched.
//  Status + manual trigger: GET /api/stock/shopify/stock-sync/status, POST /api/stock/shopify/stock-sync/run (admin).
//
//  What gets sent:  title (new products only), SKU, barcode, price, product type
//  (= our department), optionally stock quantity.  On an UPDATE only price,
//  barcode, SKU (and stock if enabled) are changed — titles, descriptions, images
//  and anything else edited in Shopify are never overwritten.
//
//  SKU used = the product's longest barcode, else stock no., else catalogue no.
//  Every product we send is remembered in SHOPIFY_SYNC (our stock id <-> Shopify
//  product/variant id), so the same product is never created twice.
//
//  Table (created automatically on boot by ensureShopifySyncTable):
//    CREATE TABLE SHOPIFY_SYNC (
//      STOCKID NUMBER PRIMARY KEY, SHOPIFY_PRODUCT_ID VARCHAR2(100), SHOPIFY_VARIANT_ID VARCHAR2(100),
//      SHOPIFY_INVENTORY_ITEM_ID VARCHAR2(100), SKU VARCHAR2(200),
//      LAST_PUSHED_AT TIMESTAMP, LAST_PUSHED_BY VARCHAR2(200), LAST_ACTION VARCHAR2(20)
//    );
// ====================================================================
const SHOPIFY_STORE = (() => {
  let s = (process.env.SHOPIFY_STORE || process.env.SHOPIFY_SHOP || '').trim()
    .replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
  if (s && !s.includes('.')) s += '.myshopify.com';
  return s;
})();
const SHOPIFY_CLIENT_ID = (process.env.SHOPIFY_CLIENT_ID || '').trim();
const SHOPIFY_CLIENT_SECRET = (process.env.SHOPIFY_CLIENT_SECRET || '').trim();
const SHOPIFY_STATIC_TOKEN = (process.env.SHOPIFY_ACCESS_TOKEN || '').trim();
const SHOPIFY_API_VERSION = (process.env.SHOPIFY_API_VERSION || '2026-04').trim();
const SHOPIFY_NEW_STATUS = (() => {
  const v = String(process.env.SHOPIFY_NEW_PRODUCT_STATUS || 'DRAFT').trim().toUpperCase();
  return ['ACTIVE', 'DRAFT', 'ARCHIVED'].includes(v) ? v : 'DRAFT';
})();
const SHOPIFY_PRICE_MODE = String(process.env.SHOPIFY_PRICE_MODE || 'gross').trim().toLowerCase() === 'net' ? 'net' : 'gross';
const SHOPIFY_VAT_RATE = (() => {
  const n = Number(process.env.SHOPIFY_VAT_RATE);
  return process.env.SHOPIFY_VAT_RATE && isFinite(n) && n >= 0 ? n : 0.2;
})();
const SHOPIFY_VENDOR = (process.env.SHOPIFY_VENDOR || '').trim();
const SHOPIFY_SYNC_STOCK = (() => {
  const raw = process.env.SHOPIFY_SYNC_STOCK;
  const v = (raw === undefined || String(raw).trim() === '') ? '1' : String(raw).trim().toLowerCase();
  return !['0', 'false', 'no', 'off'].includes(v);
})();
const SHOPIFY_LOCATION_GID = (() => {
  const v = (process.env.SHOPIFY_LOCATION_ID || '').trim();
  if (!v) return '';
  return v.startsWith('gid://') ? v : 'gid://shopify/Location/' + v.replace(/\D/g, '');
})();
const SH_CACHE_MS = Math.max(1, Number(process.env.SHOPIFY_CACHE_MINUTES) || 10) * 60 * 1000;
const SH_MAX_PUSH_PER_REQUEST = 25;
const SH_STOCK_SYNC_MS = (() => {
  const raw = process.env.SHOPIFY_STOCK_SYNC_MINUTES;
  const n = (raw === undefined || raw === '') ? 10 : Number(raw);
  return isFinite(n) && n > 0 ? Math.max(1, n) * 60 * 1000 : 0;
})();
const SH_STOCK_FULL_SYNC_MS = (() => {
  const raw = process.env.SHOPIFY_STOCK_FULL_SYNC_HOURS;
  const n = (raw === undefined || raw === '') ? 6 : Number(raw);
  return isFinite(n) && n > 0 ? n * 3600 * 1000 : 0;
})();
const SH_STOCK_BATCH = 100;   // inventorySetQuantities accepts up to 250 per call

const shToken = { value: '', expiresAt: 0, inflight: null };
const shCache = { fetchedAt: 0, map: null, byVariant: null, total: 0, error: null, inflight: null };
const shSleep = ms => new Promise(res => setTimeout(res, ms));

function shConfigured() {
  return !!(SHOPIFY_STORE && (SHOPIFY_STATIC_TOKEN || (SHOPIFY_CLIENT_ID && SHOPIFY_CLIENT_SECRET)));
}
function shNormKey(v) { return String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, ''); }
function shAltKey(k) { return k.replace(/^0+/, ''); }
function shNumericId(gid) { return String(gid || '').split('/').pop(); }
function shAdminUrl(productGid) {
  return 'https://admin.shopify.com/store/' + SHOPIFY_STORE.replace(/\.myshopify\.com$/, '') + '/products/' + shNumericId(productGid);
}

async function ensureShopifySyncTable() {
  const statements = [
    `CREATE TABLE SHOPIFY_SYNC (
       STOCKID                   NUMBER PRIMARY KEY,
       SHOPIFY_PRODUCT_ID        VARCHAR2(100),
       SHOPIFY_VARIANT_ID        VARCHAR2(100),
       SHOPIFY_INVENTORY_ITEM_ID VARCHAR2(100),
       SKU                       VARCHAR2(200),
       LAST_PUSHED_AT            TIMESTAMP,
       LAST_PUSHED_BY            VARCHAR2(200),
       LAST_ACTION               VARCHAR2(20)
     )`
  ];
  // Added for the continuous stock sync: the quantity last sent to Shopify, and when.
  const columns = [
    `ALTER TABLE SHOPIFY_SYNC ADD (LAST_QTY NUMBER)`,
    `ALTER TABLE SHOPIFY_SYNC ADD (LAST_QTY_AT TIMESTAMP)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[shopify] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        // 955 = object already exists (made on an earlier boot) — expected.
        if (e.errorNum !== 955) console.error('[shopify] schema error:', e.message);
      }
    }
    for (const sql of columns) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[shopify] applied:', sql.trim());
      } catch (e) {
        // 1430 = column already exists (made on an earlier boot) — expected.
        if (e.errorNum !== 1430) console.error('[shopify] schema error:', e.message);
      }
    }
  });
}

// ---- Access token. Static token if you have one; otherwise the Dev Dashboard
//      "client credentials" grant: POST client id + secret, get a token that
//      lasts 24 hours. It is cached and renewed automatically (5 min early). ----
async function shGetToken(force) {
  if (SHOPIFY_STATIC_TOKEN) return SHOPIFY_STATIC_TOKEN;
  if (!force && shToken.value && Date.now() < shToken.expiresAt) return shToken.value;
  if (!shToken.inflight) {
    shToken.inflight = (async () => {
      const r = await fetch('https://' + SHOPIFY_STORE + '/admin/oauth/access_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          client_id: SHOPIFY_CLIENT_ID, client_secret: SHOPIFY_CLIENT_SECRET, grant_type: 'client_credentials'
        }).toString(),
        signal: AbortSignal.timeout(30000)
      });
      const text = await r.text();
      let j = {};
      try { j = JSON.parse(text); } catch (_) { /* not JSON */ }
      if (!r.ok || !j.access_token) {
        throw new Error('Shopify token request failed (' + r.status + '): '
          + (j.error_description || j.error || text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)));
      }
      shToken.value = j.access_token;
      const ttl = Number(j.expires_in) || 86399;
      shToken.expiresAt = Date.now() + Math.max(60, ttl - 300) * 1000;
    })().finally(() => { shToken.inflight = null; });
  }
  await shToken.inflight;
  return shToken.value;
}

// ---- One GraphQL call, with retries for throttling / transient errors / expired token ----
async function shGraphQL(query, variables, attempt = 1) {
  const token = await shGetToken(false);
  const url = 'https://' + SHOPIFY_STORE + '/admin/api/' + SHOPIFY_API_VERSION + '/graphql.json';
  let r;
  try {
    r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Shopify-Access-Token': token },
      body: JSON.stringify({ query, variables: variables || {} }),
      signal: AbortSignal.timeout(45000)
    });
  } catch (netErr) {
    if (attempt < 4) { await shSleep(attempt * 1500); return shGraphQL(query, variables, attempt + 1); }
    throw new Error('Shopify network error: ' + netErr.message);
  }
  if (r.status === 401 && !SHOPIFY_STATIC_TOKEN && attempt < 3) {
    await shGetToken(true);                       // token expired/revoked: get a fresh one and retry
    return shGraphQL(query, variables, attempt + 1);
  }
  if ([429, 500, 502, 503, 504].includes(r.status) && attempt < 4) {
    await shSleep(attempt * 2000);
    return shGraphQL(query, variables, attempt + 1);
  }
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); }
  catch (_) { throw new Error('Shopify returned a non-JSON reply (' + r.status + '): ' + text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)); }
  if (!r.ok) throw new Error('Shopify API ' + r.status + ': ' + JSON.stringify(j.errors || j).slice(0, 300));
  if (j.errors && j.errors.length) {
    const throttled = j.errors.some(e => e.extensions && e.extensions.code === 'THROTTLED');
    if (throttled && attempt < 6) { await shSleep(attempt * 1500); return shGraphQL(query, variables, attempt + 1); }
    throw new Error('Shopify: ' + j.errors.map(e => e.message).join('; '));
  }
  return j.data;
}

function shUserErrors(errs) {
  return (errs || []).map(e => (e.field && e.field.length ? e.field.join('.') + ': ' : '') + e.message).join('; ');
}

// ---- Reads the whole Shopify catalogue (variants + their product's status) into a lookup
//      keyed by SKU and barcode. Cached; never throws — returns the error alongside. ----
const SH_VARIANTS_QUERY = `query($first:Int!,$after:String){
  productVariants(first:$first, after:$after){
    pageInfo{ hasNextPage endCursor }
    nodes{ id sku barcode product{ id status handle onlineStoreUrl } }
  }
}`;
function shEntryFromNode(n) {
  const p = n.product || {};
  return {
    productId: p.id, variantId: n.id,
    status: String(p.status || 'unknown').toLowerCase(),
    url: p.onlineStoreUrl || (p.id ? shAdminUrl(p.id) : ''),
    adminUrl: p.id ? shAdminUrl(p.id) : ''
  };
}
async function shLoadAllVariants() {
  const map = new Map();
  const byVariant = new Map();
  let after = null, total = 0;
  for (let page = 0; page < 400; page++) {
    const data = await shGraphQL(SH_VARIANTS_QUERY, { first: 250, after });
    const conn = data.productVariants;
    (conn.nodes || []).forEach(n => {
      total++;
      const entry = shEntryFromNode(n);
      byVariant.set(n.id, entry);
      [n.sku, n.barcode].forEach(raw => {
        const key = shNormKey(raw);
        if (!key) return;
        if (!map.has(key)) map.set(key, entry);
        const alt = shAltKey(key);
        if (alt && !map.has(alt)) map.set(alt, entry);
      });
    });
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return { map, byVariant, total };
}
async function shGetCatalogue(force) {
  if (!shConfigured()) return { configured: false, map: null, byVariant: null, fetchedAt: 0, total: 0, error: null };
  const fresh = shCache.map && (Date.now() - shCache.fetchedAt) < SH_CACHE_MS;
  if (fresh && !force) {
    return { configured: true, map: shCache.map, byVariant: shCache.byVariant, fetchedAt: shCache.fetchedAt, total: shCache.total, error: null };
  }
  if (!shCache.inflight) {
    shCache.inflight = shLoadAllVariants()
      .then(r => { shCache.map = r.map; shCache.byVariant = r.byVariant; shCache.total = r.total; shCache.fetchedAt = Date.now(); shCache.error = null; })
      .catch(e => { shCache.error = e.message; console.error('[shopify] catalogue fetch failed:', e.message); })
      .finally(() => { shCache.inflight = null; });
  }
  // Out of date but we have a copy: answer straight away with it and refresh in the background, so reloading the page
  // never waits for the whole Shopify catalogue to be downloaded again (only the very first load after a restart does).
  if (shCache.map && !force) {
    return { configured: true, map: shCache.map, byVariant: shCache.byVariant, fetchedAt: shCache.fetchedAt, total: shCache.total, error: shCache.error };
  }
  await shCache.inflight;
  return { configured: true, map: shCache.map, byVariant: shCache.byVariant, fetchedAt: shCache.fetchedAt, total: shCache.total, error: shCache.error };
}
// Keep the cache correct straight after a push, without re-reading the whole shop.
function shCachePut(skuKeys, entry) {
  if (!shCache.map) return;
  skuKeys.forEach(raw => {
    const key = shNormKey(raw);
    if (!key) return;
    shCache.map.set(key, entry);
    const alt = shAltKey(key);
    if (alt) shCache.map.set(alt, entry);
  });
  if (shCache.byVariant) shCache.byVariant.set(entry.variantId, entry);
}

// ---- Product row from our database, with everything we send to Shopify ----
const SH_STOCK_SELECT = `
  SELECT s.STOCKID, s.NAME, s.QUANTITY, s.VATID, d.NAME AS DEPARTMENT,
         (SELECT LISTAGG(b.BARCODE, ',') WITHIN GROUP (ORDER BY b.BARCODE)
            FROM VEBARCODES b WHERE b.STOCKID = s.STOCKID) AS BARCODES,
         (SELECT MAX(ss.CATNO)   FROM SUPPLIER_STOCK ss WHERE ss.STOCKID = s.STOCKID) AS CATNO,
         (SELECT MAX(ss.STOCKNO) FROM SUPPLIER_STOCK ss WHERE ss.STOCKID = s.STOCKID) AS STOCKNO,
         NVL(NULLIF(p3.PRICE_NET, 0), p1.PRICE_NET) AS PRICE_NET,
         NVL(c.IS_COMPLETE, 0) AS ONLINE_COMPLETE,
         NVL(ct.COMPLETED, 0) AS SH_COMPLETED,
         NVL(ct.DO_LATER, 0) AS SH_LATER,
         NVL(ct.FINISHED, 0) AS SH_FINISHED,
         NVL(ct.IN_GENERATE, 0) AS SH_GENERATE,
         CASE WHEN NVL(DBMS_LOB.GETLENGTH(ct.DESCRIPTION), 0) > 0 AND (NVL(DBMS_LOB.GETLENGTH(ct.IMAGE_DATA), 0) > 0 OR ct.IMAGE_DRIVE_FILE_ID IS NOT NULL) AND ct.IMAGE_SOURCE IS NOT NULL THEN 1 ELSE 0 END AS CONTENT_READY,
         NVL(ct.NEEDS_REVIEW, 0) AS CONTENT_REVIEW,
         ct.IMAGE_SOURCE,
         (SELECT COUNT(*) FROM SHOPIFY_PHOTOS ph WHERE ph.STOCKID = s.STOCKID) AS PHOTO_COUNT,
         l.SHOPIFY_PRODUCT_ID, l.SHOPIFY_VARIANT_ID, l.SHOPIFY_INVENTORY_ITEM_ID, l.LAST_PUSHED_AT
  FROM VESTOCK s
  LEFT JOIN VEDEPTS d ON d.DEPTID = s.DEPTID
  LEFT JOIN STOCK_PRICES p3 ON p3.STOCKID = s.STOCKID AND p3.PRICEID = 3
  LEFT JOIN STOCK_PRICES p1 ON p1.STOCKID = s.STOCKID AND p1.PRICEID = 1
  LEFT JOIN ONLINE_DATA_CHECKS c ON c.STOCKID = s.STOCKID
  LEFT JOIN SHOPIFY_CONTENT ct ON ct.STOCKID = s.STOCKID
  LEFT JOIN SHOPIFY_SYNC l ON l.STOCKID = s.STOCKID`;

function shBuildPayload(r) {
  const barcodes = String(r.barcodes || '').split(',').map(x => x.trim()).filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const barcode = barcodes[0] || '';
  const stockno = String(r.stockno || '').trim();
  const catno = String(r.catno || '').trim();
  const sku = barcode || stockno || catno;
  let price = (r.price_net === null || r.price_net === undefined) ? null : Number(r.price_net);
  if (price !== null && isFinite(price) && SHOPIFY_PRICE_MODE === 'gross' && Number(r.vatid) === 1) {
    price = price * (1 + SHOPIFY_VAT_RATE);   // VESTOCK.VATID 1 = VAT-rated (see returnsDefaultVatFromVatid)
  }
  const priceStr = (price === null || !isFinite(price) || price <= 0) ? null : (Math.round(price * 100) / 100).toFixed(2);
  return {
    stockid: r.stockid,
    title: String(r.name || '').trim(),
    sku, barcode,
    price: priceStr,
    qty: Math.max(0, Math.floor(Number(r.quantity) || 0)),
    productType: String(r.department || '').trim(),
    candidates: [...barcodes, stockno, catno].filter(Boolean)
  };
}
// Display price for the list (same number that would be sent)
function shDisplayPrice(r) { return shBuildPayload(r).price; }

// ---- Where does this product sit on Shopify? (linked variant first, then SKU/barcode) ----
function shStatusFor(cat, r) {
  if (!cat.map) return { shopify_status: 'unknown', shopify_url: '' };
  let hit = (r.shopify_variant_id && cat.byVariant && cat.byVariant.get(r.shopify_variant_id)) || null;
  if (!hit) {
    for (const c of shBuildPayload(r).candidates) {
      const k = shNormKey(c);
      if (!k) continue;
      hit = cat.map.get(k) || cat.map.get(shAltKey(k));
      if (hit) break;
    }
  }
  return hit ? { shopify_status: hit.status, shopify_url: hit.url } : { shopify_status: 'not_found', shopify_url: '' };
}

// ---- Live lookups used while pushing (so we never rely on a stale cache to decide create vs update) ----
const SH_VARIANT_FIELDS = `id sku barcode inventoryItem{ id } product{ id status handle onlineStoreUrl }`;
async function shGetVariantById(gid) {
  const data = await shGraphQL(`query($id:ID!){ productVariant(id:$id){ ${SH_VARIANT_FIELDS} } }`, { id: gid });
  return data.productVariant || null;
}
async function shFindVariantLive(p) {
  const keys = [];
  [p.sku, ...p.candidates].forEach(k => { if (k && !keys.includes(k)) keys.push(k); });
  for (const key of keys.slice(0, 3)) {
    const esc = key.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const data = await shGraphQL(
      `query($q:String!){ productVariants(first:10, query:$q){ nodes{ ${SH_VARIANT_FIELDS} } } }`,
      { q: `sku:"${esc}" OR barcode:"${esc}"` }
    );
    const want = shNormKey(key);
    const hit = ((data.productVariants && data.productVariants.nodes) || []).find(n =>
      shNormKey(n.sku) === want || shNormKey(n.barcode) === want ||
      shAltKey(shNormKey(n.sku)) === shAltKey(want) || shAltKey(shNormKey(n.barcode)) === shAltKey(want));
    if (hit) return hit;
  }
  return null;
}

const SH_PRODUCT_CREATE = `mutation($product:ProductCreateInput!,$media:[CreateMediaInput!]){
  productCreate(product:$product, media:$media){
    product{ id status handle onlineStoreUrl variants(first:1){ nodes{ id inventoryItem{ id } } } }
    userErrors{ field message }
  }
}`;
const SH_VARIANTS_BULK_UPDATE = `mutation($productId:ID!,$variants:[ProductVariantsBulkInput!]!){
  productVariantsBulkUpdate(productId:$productId, variants:$variants){
    productVariants{ id sku barcode price }
    userErrors{ field message }
  }
}`;
function shApiAtLeast(version) {
  const months = s => {
    const m = String(s || '').match(/^(\d{4})-(\d{2})/);
    return m ? Number(m[1]) * 12 + Number(m[2]) : 0;
  };
  return months(SHOPIFY_API_VERSION) >= months(version);
}
// 2026-04 rejects ignoreCompareQuantity and requires changeFromQuantity plus an idempotency key.
const SH_INVENTORY_SET = shApiAtLeast('2026-04')
  ? `mutation($input:InventorySetQuantitiesInput!,$idempotencyKey:String!){
  inventorySetQuantities(input:$input) @idempotent(key:$idempotencyKey){
    inventoryAdjustmentGroup{ id }
    userErrors{ field message }
  }
}`
  : `mutation($input:InventorySetQuantitiesInput!){
  inventorySetQuantities(input:$input){
    inventoryAdjustmentGroup{ id }
    userErrors{ field message }
  }
}`;

async function shSaveLink(stockid, ids, by, action) {
  await withConnection(async conn => {
    const up = await conn.execute(
      `UPDATE SHOPIFY_SYNC SET SHOPIFY_PRODUCT_ID = :pid, SHOPIFY_VARIANT_ID = :vid, SHOPIFY_INVENTORY_ITEM_ID = :iid,
              SKU = :sku, LAST_PUSHED_AT = SYSTIMESTAMP, LAST_PUSHED_BY = :byu, LAST_ACTION = :act,
              LAST_QTY = NVL(:qty, LAST_QTY), LAST_QTY_AT = CASE WHEN :qty2 IS NULL THEN LAST_QTY_AT ELSE SYSTIMESTAMP END
       WHERE STOCKID = :id`,
      { pid: ids.productId, vid: ids.variantId, iid: ids.inventoryItemId || null, sku: ids.sku || null, byu: by, act: action,
        qty: ids.qty === undefined ? null : ids.qty, qty2: ids.qty === undefined ? null : ids.qty, id: stockid },
      { autoCommit: true }
    );
    if (!up.rowsAffected) {
      await conn.execute(
        `INSERT INTO SHOPIFY_SYNC (STOCKID, SHOPIFY_PRODUCT_ID, SHOPIFY_VARIANT_ID, SHOPIFY_INVENTORY_ITEM_ID, SKU, LAST_PUSHED_AT, LAST_PUSHED_BY, LAST_ACTION, LAST_QTY, LAST_QTY_AT)
         VALUES (:id, :pid, :vid, :iid, :sku, SYSTIMESTAMP, :byu, :act, :qty, CASE WHEN :qty2 IS NULL THEN NULL ELSE SYSTIMESTAMP END)`,
        { id: stockid, pid: ids.productId, vid: ids.variantId, iid: ids.inventoryItemId || null, sku: ids.sku || null, byu: by, act: action,
          qty: ids.qty === undefined ? null : ids.qty, qty2: ids.qty === undefined ? null : ids.qty },
        { autoCommit: true }
      );
    }
  });
}

// ---- Create or update ONE product on Shopify. Throws on failure. ----
async function shPushOne(r, by, opts) {
  opts = opts || {};
  const p = shBuildPayload(r);
  if (!p.title) throw new Error('Product has no name');
  if (!p.sku) throw new Error('No barcode, stock no. or catalogue no. to use as the SKU');

  // Generated content (description, ingredients, nutrition, picture) saved by "Generate", if any
  const content = await shLoadContent(p.stockid, true);
  if (opts.requireContent && !(content && content.description_html && content.image)) {
    throw new Error('Content is not generated yet (description and picture are needed) — press Generate first');
  }
  const contentSent = { description: false, image: false };

  // 1) Is it already on Shopify? (saved link first, then a live SKU/barcode search)
  let found = null;
  if (r.shopify_variant_id) found = await shGetVariantById(r.shopify_variant_id);
  if (!found) found = await shFindVariantLive(p);

  let action, productId, variantId, inventoryItemId, status, url, warning = '';

  if (found) {
    action = 'updated';
    productId = found.product.id; variantId = found.id; inventoryItemId = found.inventoryItem && found.inventoryItem.id;
    status = String(found.product.status || '').toLowerCase();
    url = found.product.onlineStoreUrl || shAdminUrl(productId);
  } else {
    if (!p.price) throw new Error('No price on file (online or retail) — cannot create it on Shopify');
    action = 'created';
    const productInput = { title: p.title, status: SHOPIFY_NEW_STATUS, tags: ['hallan-portal'] };
    if (p.productType) productInput.productType = p.productType;
    if (SHOPIFY_VENDOR) productInput.vendor = SHOPIFY_VENDOR;
    let createMedia;
    if (content && content.description_html) {
      const f = shContentProductFields(content, true);
      Object.assign(productInput, f);
      productInput.tags = ['hallan-portal', ...(content.tags || [])].filter((t, i, a) => t && a.indexOf(t) === i).slice(0, 250);
      contentSent.description = true;
    }
    if (content && content.image) {
      createMedia = [await shMediaInput(content, p)];
      contentSent.image = true;
    }
    const created = (await shGraphQL(SH_PRODUCT_CREATE, createMedia ? { product: productInput, media: createMedia } : { product: productInput })).productCreate;
    if (created.userErrors && created.userErrors.length) throw new Error(shUserErrors(created.userErrors));
    const prod = created.product;
    const v = prod.variants.nodes[0];
    productId = prod.id; variantId = v.id; inventoryItemId = v.inventoryItem && v.inventoryItem.id;
    status = String(prod.status || '').toLowerCase();
    url = prod.onlineStoreUrl || shAdminUrl(productId);
    // Save the link NOW: if the variant update below fails, the next attempt finds this
    // product by its saved id instead of creating a duplicate.
    await shSaveLink(p.stockid, { productId, variantId, inventoryItemId, sku: p.sku }, by, 'created');
  }

  // 2) Price / barcode / SKU on the variant (price skipped if we have none on an update)
  const variantInput = { id: variantId, inventoryItem: { sku: p.sku } };
  if (p.price) variantInput.price = p.price;
  if (p.barcode) variantInput.barcode = p.barcode;
  if (SHOPIFY_SYNC_STOCK) variantInput.inventoryItem.tracked = true;
  const upd = (await shGraphQL(SH_VARIANTS_BULK_UPDATE, { productId, variants: [variantInput] })).productVariantsBulkUpdate;
  if (upd.userErrors && upd.userErrors.length) throw new Error(shUserErrors(upd.userErrors));

  // 3) Stock quantity (optional)
  let qtySent;   // stays undefined unless Shopify accepted the quantity, so LAST_QTY is only set for real
  if (SHOPIFY_SYNC_STOCK) {
    if (!SHOPIFY_LOCATION_GID) warning = 'Stock not sent: SHOPIFY_LOCATION_ID is not set';
    else if (!inventoryItemId) warning = 'Stock not sent: Shopify returned no inventory item';
    else {
      try {
        const inv = (await shGraphQL(SH_INVENTORY_SET, shInventorySetVars(
          shSetQuantitiesInput([{ iid: inventoryItemId, qty: p.qty }])
        ))).inventorySetQuantities;
        if (inv.userErrors && inv.userErrors.length) warning = 'Stock not sent: ' + shUserErrors(inv.userErrors);
        else qtySent = p.qty;
      } catch (e) { warning = 'Stock not sent: ' + e.message; }
    }
  }

  // 4) Existing Shopify products: only FILL IN what is empty (description / picture) —
  //    anything already written or uploaded on Shopify is never overwritten.
  if (found && content) {
    try {
      const applied = await shFillExistingProduct(productId, content, p);
      contentSent.description = applied.description;
      contentSent.image = applied.image;
    } catch (e) { warning = (warning ? warning + ' · ' : '') + 'Content not added: ' + e.message; }
  }

  await shSaveLink(p.stockid, { productId, variantId, inventoryItemId, sku: p.sku, qty: qtySent }, by, action);
  shCachePut([p.sku, ...p.candidates], { productId, variantId, status, url, adminUrl: shAdminUrl(productId) });
  return { action, status, url, price: p.price, warning, content: contentSent };
}

// ====================================================================
//  CONTINUOUS STOCK SYNC (EPOS quantity -> Shopify available quantity)
//  Runs in the background every SHOPIFY_STOCK_SYNC_MINUTES. Only products that
//  have already been sent to Shopify (rows in SHOPIFY_SYNC) are touched, and
//  only those whose quantity differs from LAST_QTY (the last quantity we sent)
//  — plus everything every SHOPIFY_STOCK_FULL_SYNC_HOURS to correct drift.
// ====================================================================
const shStockSync = {
  enabled: false, running: false,
  lastStartedAt: null, lastFinishedAt: null, lastDurationMs: null, lastMode: null,
  lastChecked: 0, lastChanged: 0, lastSent: 0, lastFailed: 0, lastError: null, lastFailures: [],
  lastFullAt: 0, totalSent: 0, failedUntil: new Map()   // stockid -> time before which we don't retry a failing product
};
const SH_STOCK_RETRY_FAILED_MS = 60 * 60 * 1000;

const SH_INVENTORY_ITEM_TRACK = `mutation($id:ID!,$input:InventoryItemInput!){
  inventoryItemUpdate(id:$id, input:$input){ inventoryItem{ id tracked } userErrors{ field message } }
}`;
const SH_INVENTORY_ACTIVATE = `mutation($itemId:ID!,$locationId:ID!){
  inventoryActivate(inventoryItemId:$itemId, locationId:$locationId){ inventoryLevel{ id } userErrors{ field message } }
}`;

function shSetQuantitiesInput(items) {
  const input = {
    name: 'available', reason: 'correction',
    quantities: items.map(i => {
      const row = { inventoryItemId: i.iid, locationId: SHOPIFY_LOCATION_GID, quantity: i.qty };
      if (shApiAtLeast('2026-04')) row.changeFromQuantity = null;
      return row;
    })
  };
  if (!shApiAtLeast('2026-04')) input.ignoreCompareQuantity = true;
  return input;
}
function shInventorySetVars(input) {
  return shApiAtLeast('2026-04') ? { input, idempotencyKey: crypto.randomUUID() } : { input };
}

// Sends one batch. Returns { ok: [items], failed: [{item, error}] }. If a batch is rejected as a whole
// (one bad product spoils it), each product is retried on its own so the good ones still go through.
async function shSendStockBatch(items) {
  try {
    const inv = (await shGraphQL(SH_INVENTORY_SET, shInventorySetVars(shSetQuantitiesInput(items)))).inventorySetQuantities;
    if (!(inv.userErrors && inv.userErrors.length)) return { ok: items, failed: [] };
    if (items.length === 1) return { ok: [], failed: [{ item: items[0], error: shUserErrors(inv.userErrors), fixable: true }] };
  } catch (e) {
    if (items.length === 1) return { ok: [], failed: [{ item: items[0], error: e.message, fixable: false }] };
  }
  const ok = [], failed = [];
  for (const it of items) {
    const r = await shSendStockBatch([it]);
    ok.push(...r.ok); failed.push(...r.failed);
  }
  return { ok, failed };
}

// A product that Shopify refuses to take stock for is usually "not tracked" or "not stocked at this
// location" (e.g. created before stock sync was switched on). Fix both once, then try again.
async function shMakeStockable(item) {
  const t = (await shGraphQL(SH_INVENTORY_ITEM_TRACK, { id: item.iid, input: { tracked: true } })).inventoryItemUpdate;
  if (t.userErrors && t.userErrors.length) throw new Error(shUserErrors(t.userErrors));
  const a = (await shGraphQL(SH_INVENTORY_ACTIVATE, { itemId: item.iid, locationId: SHOPIFY_LOCATION_GID })).inventoryActivate;
  if (a.userErrors && a.userErrors.length) throw new Error(shUserErrors(a.userErrors));
}

async function shSyncStockOnce(opts) {
  opts = opts || {};
  if (!SHOPIFY_SYNC_STOCK || !SHOPIFY_LOCATION_GID || !shConfigured()) return { skipped: 'not enabled' };
  if (shStockSync.running) return { skipped: 'already running' };
  shStockSync.running = true;
  const started = Date.now();
  shStockSync.lastStartedAt = new Date(started).toISOString();
  try {
    const full = !!opts.full || (SH_STOCK_FULL_SYNC_MS > 0 && started - shStockSync.lastFullAt >= SH_STOCK_FULL_SYNC_MS);
    const rows = lower((await withConnection(conn => conn.execute(
      `SELECT l.STOCKID, l.SHOPIFY_INVENTORY_ITEM_ID, l.LAST_QTY, s.QUANTITY
         FROM SHOPIFY_SYNC l JOIN VESTOCK s ON s.STOCKID = l.STOCKID
        WHERE l.SHOPIFY_INVENTORY_ITEM_ID IS NOT NULL`
    ))).rows);

    const todo = [];
    for (const r of rows) {
      const qty = Math.max(0, Math.floor(Number(r.quantity) || 0));
      const last = (r.last_qty === null || r.last_qty === undefined) ? null : Number(r.last_qty);
      if (!full && last !== null && last === qty) continue;
      const blockedUntil = shStockSync.failedUntil.get(Number(r.stockid));
      if (blockedUntil && blockedUntil > started && !full) continue;
      todo.push({ stockid: Number(r.stockid), iid: r.shopify_inventory_item_id, qty });
    }

    const okItems = [], failures = [];
    for (let i = 0; i < todo.length; i += SH_STOCK_BATCH) {
      const res = await shSendStockBatch(todo.slice(i, i + SH_STOCK_BATCH));
      okItems.push(...res.ok);
      for (const f of res.failed) {
        let err = f.error;
        if (f.fixable) {   // one repair attempt: track + activate at the location, then resend
          try {
            await shMakeStockable(f.item);
            const retry = await shSendStockBatch([f.item]);
            if (retry.ok.length) { okItems.push(f.item); continue; }
            err = retry.failed[0] ? retry.failed[0].error : err;
          } catch (e) { err = err + ' (repair failed: ' + e.message + ')'; }
        }
        failures.push({ stockid: f.item.stockid, error: err });
        shStockSync.failedUntil.set(f.item.stockid, Date.now() + SH_STOCK_RETRY_FAILED_MS);
      }
    }

    if (okItems.length) {
      await withConnection(conn => conn.executeMany(
        `UPDATE SHOPIFY_SYNC SET LAST_QTY = :q, LAST_QTY_AT = SYSTIMESTAMP WHERE STOCKID = :id`,
        okItems.map(i => ({ q: i.qty, id: i.stockid })),
        { autoCommit: true }
      ));
      okItems.forEach(i => shStockSync.failedUntil.delete(i.stockid));
    }

    if (full) shStockSync.lastFullAt = started;
    shStockSync.lastMode = full ? 'full' : 'changes';
    shStockSync.lastChecked = rows.length;
    shStockSync.lastChanged = todo.length;
    shStockSync.lastSent = okItems.length;
    shStockSync.lastFailed = failures.length;
    shStockSync.lastFailures = failures.slice(0, 20);
    shStockSync.lastError = null;
    shStockSync.totalSent += okItems.length;
    if (todo.length || failures.length) {
      console.log('[shopify] stock sync (' + shStockSync.lastMode + '): checked ' + rows.length + ', sent ' + okItems.length + ', failed ' + failures.length);
      failures.slice(0, 5).forEach(f => console.error('[shopify] stock sync failed for stock ' + f.stockid + ':', f.error));
    }
    return { mode: shStockSync.lastMode, checked: rows.length, sent: okItems.length, failed: failures.length };
  } catch (e) {
    shStockSync.lastError = e.message;
    console.error('[shopify] stock sync error:', e.message);
    return { error: e.message };
  } finally {
    shStockSync.running = false;
    shStockSync.lastFinishedAt = new Date().toISOString();
    shStockSync.lastDurationMs = Date.now() - started;
  }
}

// Called once from the boot sequence. Never throws; never blocks startup.
function startShopifyStockSync() {
  if (!shConfigured()) return console.log('[shopify] stock sync not started: Shopify is not configured');
  if (!SHOPIFY_SYNC_STOCK) return console.log('[shopify] stock sync not started: SHOPIFY_SYNC_STOCK is off');
  if (!SHOPIFY_LOCATION_GID) return console.log('[shopify] stock sync not started: SHOPIFY_LOCATION_ID is not set');
  if (!SH_STOCK_SYNC_MS) return console.log('[shopify] stock sync not started: SHOPIFY_STOCK_SYNC_MINUTES is 0');
  shStockSync.enabled = true;
  console.log('[shopify] stock sync every ' + (SH_STOCK_SYNC_MS / 60000) + ' min'
    + (SH_STOCK_FULL_SYNC_MS ? ', full re-send every ' + (SH_STOCK_FULL_SYNC_MS / 3600000) + ' h' : ''));
  setTimeout(() => shSyncStockOnce().catch(() => {}), 30 * 1000);   // first pass shortly after boot
  setInterval(() => shSyncStockOnce().catch(() => {}), SH_STOCK_SYNC_MS);
}

app.get('/api/stock/shopify/stock-sync/status', (req, res) => {
  res.json({
    enabled: shStockSync.enabled, running: shStockSync.running,
    every_minutes: SH_STOCK_SYNC_MS / 60000, full_resync_hours: SH_STOCK_FULL_SYNC_MS / 3600000,
    last_started_at: shStockSync.lastStartedAt, last_finished_at: shStockSync.lastFinishedAt,
    last_duration_ms: shStockSync.lastDurationMs, last_mode: shStockSync.lastMode,
    last_checked: shStockSync.lastChecked, last_changed: shStockSync.lastChanged,
    last_sent: shStockSync.lastSent, last_failed: shStockSync.lastFailed,
    last_failures: shStockSync.lastFailures, last_error: shStockSync.lastError,
    total_sent_since_boot: shStockSync.totalSent,
    blocked_products: shStockSync.failedUntil.size
  });
});

// Run a pass right now. Body: { full: true } re-sends every linked product, not just the changed ones.
app.post('/api/stock/shopify/stock-sync/run', requirePortalAdmin, async (req, res) => {
  if (!shConfigured()) return res.status(400).json({ error: 'Shopify is not set up yet' });
  if (!SHOPIFY_SYNC_STOCK || !SHOPIFY_LOCATION_GID) return res.status(400).json({ error: 'Set SHOPIFY_SYNC_STOCK=1 and SHOPIFY_LOCATION_ID first' });
  res.json(await shSyncStockOnce({ full: !!(req.body && req.body.full) }));
});

// ---- Connection check (handy when setting up): who are we connected to, and what are we allowed to do? ----
app.get('/api/stock/shopify/status', async (req, res) => {
  const base = { configured: shConfigured(), store: SHOPIFY_STORE, api_version: SHOPIFY_API_VERSION,
                 auth: SHOPIFY_STATIC_TOKEN ? 'access token' : 'client credentials',
                 new_product_status: SHOPIFY_NEW_STATUS, price_mode: SHOPIFY_PRICE_MODE, sync_stock: SHOPIFY_SYNC_STOCK };
  if (!base.configured) return res.json({ ...base, ok: false, error: null });
  try {
    const data = await shGraphQL(`{ shop{ name myshopifyDomain currencyCode } currentAppInstallation{ accessScopes{ handle } } }`);
    const scopes = ((data.currentAppInstallation && data.currentAppInstallation.accessScopes) || []).map(s => s.handle);
    res.json({ ...base, ok: true, shop_name: data.shop.name, shop_domain: data.shop.myshopifyDomain,
               currency: data.shop.currencyCode, scopes,
               can_write_products: scopes.includes('write_products'),
               can_write_inventory: scopes.includes('write_inventory'),
               error: null });
  } catch (e) {
    console.error('[shopify] status check failed:', e.message);
    res.json({ ...base, ok: false, error: e.message });
  }
});

// ---- The product list for one supplier, each row with its Shopify status.
//      Query params: suppid, preferred ('yes'|'no'), refresh ('1' = re-read Shopify) ----
app.get('/api/stock/shopify/items', async (req, res) => {
  const suppId = Number(req.query.suppid);
  const preferred = (req.query.preferred || '').trim().toLowerCase();
  if (!Number.isFinite(suppId)) return res.status(400).json({ error: 'suppid is required' });
  if (preferred !== 'yes' && preferred !== 'no') return res.status(400).json({ error: "preferred must be 'yes' or 'no'" });
  try {
    const preferredClause = preferred === 'yes' ? 'AND ss.PREFERRED = 1' : 'AND NVL(ss.PREFERRED, 0) != 1';
    // The five pieces do not depend on each other, so they run at the same time (the page waits for the slowest, not the sum).
    // The timings go to the log: if the page is slow, the "[items]" line shows which piece it was.
    const t0 = Date.now(), tm = {};
    const timed = (k, p) => p.then(v => { tm[k] = Date.now() - t0; return v; });
    const [result, cat, web, wooLinks, wooQueue] = await Promise.all([
      timed('stock', withConnection(conn => conn.execute(
        `${SH_STOCK_SELECT}
         WHERE s.STOCKID IN (SELECT ss.STOCKID FROM SUPPLIER_STOCK ss WHERE ss.SUPPID = :suppId ${preferredClause})
         ORDER BY s.NAME`,
        { suppId }
      ))),
      timed('shopify', shGetCatalogue(req.query.refresh === '1')),
      // WordPress / WooCommerce side (read from Oracle, so this never calls the website)
      timed('website', wcGetProducts(req.query.refresh === '1')),
      timed('links', wooLinkMap()),
      timed('queue', wooQueueMap())
    ]);
    console.log('[items] supplier ' + suppId + ': ' + result.rows.length + ' rows, ms until each piece was ready ' + JSON.stringify(tm) + ', total ' + (Date.now() - t0));
    const items = lower(result.rows).map(r => {
      const st = shStatusFor(cat, r);
      const p = shBuildPayload(r);
      const wb = wooResolve(r.stockid, String(r.barcodes || '').split(',').map(b => b.trim()).filter(Boolean), wooLinks, web.map);
      const wq = wooQueue.get(Number(r.stockid)) || null;
      return {
        stockid: r.stockid, name: r.name, barcodes: r.barcodes || '',
        sku: p.sku, price: p.price, qty: p.qty, department: r.department || '',
        online_complete: Number(r.online_complete) === 1,
        content_ready: Number(r.content_ready) === 1,
        content_review: Number(r.content_review) === 1,
        image_source: String(r.image_source || '').toLowerCase(),   // edited | original | ''
        photo_count: Number(r.photo_count) || 0,
        sh_completed: Number(r.sh_completed) === 1,
        sh_later: Number(r.sh_later) === 1,
        sh_finished: Number(r.sh_finished) === 1,
        sh_generate: Number(r.sh_generate) === 1,
        linked: !!r.shopify_variant_id,
        last_pushed_at: r.last_pushed_at,
        shopify_status: st.shopify_status, shopify_url: st.shopify_url,
        web_status: wb.web_status,        // publish | draft | pending | private | future | not_found | unknown
        web_id: wb.web_id,                // WooCommerce product id = WordPress post id (the post=... in the admin link)
        web_url: wb.web_url,              // public page on the website
        web_edit_url: wb.web_edit_url,    // wp-admin > Edit product
        web_queue: wq ? wq.status : '',   // PENDING | PROCESSING | ERROR while a send to the website is waiting / failed
        web_queue_msg: wq ? wq.message : ''
      };
    });
    res.json({
      items,
      shopify: {
        configured: cat.configured, ok: cat.configured && !cat.error && !!cat.map, error: cat.error,
        total: cat.total, fetched_at: cat.fetchedAt ? new Date(cat.fetchedAt).toISOString() : null,
        new_product_status: SHOPIFY_NEW_STATUS
      },
      website: {
        configured: web.configured, ok: !!web.map || wooLinks.size > 0, warning: web.error || null,
        total: web.total, fetched_at: web.fetchedAt ? new Date(web.fetchedAt).toISOString() : null
      }
    });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Tiny product pictures for the Shopify list (same as automation batches; cached server-side) ----
app.get('/api/stock/shopify/thumbs', async (req, res) => {
  const raw = String(req.query.ids || '').trim();
  const ids = [...new Set(raw.split(/[,\s]+/).map(Number).filter(Number.isFinite))];
  if (!ids.length) return res.status(400).json({ error: 'ids is required (comma-separated stock ids)' });
  if (ids.length > 120) return res.status(400).json({ error: 'At most 120 ids per request' });
  try {
    const got = await shListThumbs(ids);
    const out = {};
    ids.forEach(id => { if (got.out.has(id)) out[id] = got.out.get(id); });
    res.json({ thumbs: out, pending: got.pending });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Send products to Shopify. Body: { stockids: [1,2,3] }  (max 25 per request).
//      Always answers 200 with one result per product, so one bad product
//      never stops the rest. ----
app.post('/api/stock/shopify/push', async (req, res) => {
  if (!shConfigured()) return res.status(400).json({ error: 'Shopify is not set up yet — add the SHOPIFY_ variables on Render.' });
  const ids = [...new Set(((req.body && req.body.stockids) || []).map(Number).filter(Number.isFinite))];
  if (ids.length === 0) return res.status(400).json({ error: 'stockids is required' });
  if (ids.length > SH_MAX_PUSH_PER_REQUEST) return res.status(400).json({ error: 'Send at most ' + SH_MAX_PUSH_PER_REQUEST + ' products per request' });
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    const binds = {};
    const inList = ids.map((id, i) => { binds['i' + i] = id; return ':i' + i; }).join(',');
    const dbRows = lower((await withConnection(conn => conn.execute(
      `${SH_STOCK_SELECT} WHERE s.STOCKID IN (${inList})`, binds
    ))).rows);
    const byId = new Map(dbRows.map(r => [Number(r.stockid), r]));
    const results = [];
    for (const id of ids) {
      const r = byId.get(id);
      if (!r) { results.push({ stockid: id, ok: false, error: 'Product not found' }); continue; }
      try {
        const out = await shPushOne(r, by, { requireContent: !!(req.body && req.body.require_content) });
        results.push({ stockid: id, ok: true, action: out.action, shopify_status: out.status,
                       shopify_url: out.url, price: out.price, warning: out.warning || '', content: out.content || null });
      } catch (e) {
        console.error('[shopify] push failed for stock ' + id + ':', e.message);
        results.push({ stockid: id, ok: false, error: e.message });
      }
    }
    res.json({ results });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ====================================================================
//  SHOPIFY PRODUCT CONTENT  (Stock Info > Shopify > "Generate")
//  Uses the Gemini API (GEMINI_API_KEY, already set up for invoice reading) to write
//    - short description, full description (SEO-minded), ingredients, nutritional info
//    - a product picture
//  Everything generated is saved in SHOPIFY_CONTENT, so a product is only ever
//  generated ONCE (press Generate again on a ready product = no new cost). It can be
//  viewed / edited / regenerated from the page, and is sent to Shopify with the product.
//
//  Optional env vars (all have sensible defaults):
//    GEMINI_CONTENT_MODEL      default gemini-3.5-flash         (text — the "medium" Flash tier)
//    GEMINI_IMAGE_MODEL        default gemini-3.1-flash-image   (picture — "Nano Banana 2", medium tier)
//    GEMINI_CONTENT_GROUNDING  default 1  — lets Gemini look the product up with Google Search so
//                              ingredients / nutrition come from the real pack, not a guess.
//                              Set 0 to switch it off (cheaper, but less accurate).
// ====================================================================
const GEMINI_TEXT_MODEL = (process.env.GEMINI_CONTENT_MODEL || 'gemini-3.5-flash').trim();
// Picture model: Nano Banana Pro (gemini-3-pro-image) has the most accurate text rendering and follows long instructions best.
// If it is unavailable the picture falls back to Nano Banana 2.1 (gemini-nano-banana-2.1). gemini-3.1-flash-image is deprecated.
// Set GEMINI_IMAGE_MODEL / GEMINI_IMAGE_FALLBACK on Render to change them (an old GEMINI_IMAGE_MODEL value there overrides this default).
const GEMINI_IMAGE_MODEL = (process.env.GEMINI_IMAGE_MODEL || 'gemini-3-pro-image').trim();
const GEMINI_IMAGE_FALLBACK = (process.env.GEMINI_IMAGE_FALLBACK || '').trim();   // empty = only GEMINI_IMAGE_MODEL is ever used
const GEMINI_IMAGE_REQUEST_SIZE = (() => { const v = (process.env.SH_IMAGE_REQUEST_SIZE || '2K').trim().toUpperCase(); return (v === '1K' || v === '') ? '2K' : v; })();   // 1K costs the same as 2K but blurs small print, so 1K is raised to 2K   // size Gemini draws at (1K / 2K / 4K); it is scaled down to the final size afterwards
const GEMINI_CONTENT_GROUNDING = !['0', 'false', 'no', 'off'].includes(String(process.env.GEMINI_CONTENT_GROUNDING || '1').trim().toLowerCase());
const SH_GEN_MAX_PER_REQUEST = 2;
const shGenInFlight = new Set();

async function ensureShopifyContentTable() {
  const ddl = `CREATE TABLE SHOPIFY_CONTENT (
       STOCKID       NUMBER PRIMARY KEY,
       SHORT_DESC    VARCHAR2(2000),
       DESCRIPTION   CLOB,
       INGREDIENTS   CLOB,
       NUTRITION     CLOB,
       STORAGE       VARCHAR2(1000),
       SEO_TITLE     VARCHAR2(300),
       SEO_DESC      VARCHAR2(600),
       TAGS          VARCHAR2(1500),
       PACK_DESC     VARCHAR2(1000),
       NEEDS_REVIEW  NUMBER(1) DEFAULT 0 NOT NULL,
       REVIEW_NOTE   VARCHAR2(1000),
       IMAGE_MIME    VARCHAR2(60),
       IMAGE_DATA    BLOB,
       TEXT_MODEL    VARCHAR2(100),
       IMAGE_MODEL   VARCHAR2(100),
       GENERATED_AT  TIMESTAMP,
       GENERATED_BY  VARCHAR2(200),
       COMPLETED     NUMBER(1) DEFAULT 0 NOT NULL,
       COMPLETED_AT  TIMESTAMP,
       COMPLETED_BY  VARCHAR2(200),
       DO_LATER      NUMBER(1) DEFAULT 0 NOT NULL,
       FINISHED      NUMBER(1) DEFAULT 0 NOT NULL
     )`;
  try {
    await withConnection(conn => conn.execute(ddl, [], { autoCommit: true }));
    console.log('[shopify] created table SHOPIFY_CONTENT');
  } catch (e) {
    if (e.errorNum !== 955) console.error('[shopify] SHOPIFY_CONTENT schema error:', e.message);   // 955 = already exists
  }
  // Columns added later (safe to run every boot: 1430 = column already there)
  for (const sql of [
    `ALTER TABLE SHOPIFY_CONTENT ADD (IMAGE_SOURCE VARCHAR2(20))`,
    `ALTER TABLE SHOPIFY_CONTENT ADD (IMAGE_EDITED BLOB)`,
    `ALTER TABLE SHOPIFY_CONTENT ADD (IMAGE_EDITED_MIME VARCHAR2(60))`,
    `ALTER TABLE SHOPIFY_CONTENT ADD (ALLERGENS VARCHAR2(1000))`,
    `ALTER TABLE SHOPIFY_CONTENT ADD (DO_LATER NUMBER(1) DEFAULT 0 NOT NULL)`,
    `ALTER TABLE SHOPIFY_CONTENT ADD (FINISHED NUMBER(1) DEFAULT 0 NOT NULL)`,
    `ALTER TABLE SHOPIFY_CONTENT ADD (IMAGE_DRIVE_FILE_ID VARCHAR2(400))`,
    `ALTER TABLE SHOPIFY_CONTENT ADD (EDITED_DRIVE_FILE_ID VARCHAR2(400))`,
    `ALTER TABLE SHOPIFY_CONTENT ADD (IMAGE_DRIVE_NAME VARCHAR2(400))`,
    `ALTER TABLE SHOPIFY_CONTENT ADD (IN_GENERATE NUMBER(1) DEFAULT 0 NOT NULL)`
  ]) {
    try { await withConnection(conn => conn.execute(sql, [], { autoCommit: true })); }
    catch (e) { if (e.errorNum !== 1430) console.error('[shopify] SHOPIFY_CONTENT alter error:', e.message); }
  }
  try { await withConnection(conn => conn.execute(`ALTER TABLE SHOPIFY_CONTENT DROP COLUMN PORTAL_JPEG`, [], { autoCommit: true })); }
  catch (e) { if (e.errorNum !== 904) console.error('[shopify] SHOPIFY_CONTENT drop PORTAL_JPEG:', e.message); }
  // The photos taken with the camera button (front / back / nutrition panel ...)
  try {
    await withConnection(conn => conn.execute(
      `CREATE TABLE SHOPIFY_PHOTOS (
         ID          NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
         STOCKID     NUMBER NOT NULL,
         ROLE        VARCHAR2(20) DEFAULT 'other' NOT NULL,
         MIME        VARCHAR2(60),
         IMAGE_DATA  BLOB,
         THUMB_DATA  BLOB,
         CREATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP,
         CREATED_BY  VARCHAR2(200)
       )`, [], { autoCommit: true }));
    console.log('[shopify] created table SHOPIFY_PHOTOS');
  } catch (e) {
    if (e.errorNum !== 955) console.error('[shopify] SHOPIFY_PHOTOS schema error:', e.message);
  }
  try { await withConnection(conn => conn.execute(`CREATE INDEX SHOPIFY_PHOTOS_IX ON SHOPIFY_PHOTOS (STOCKID)`, [], { autoCommit: true })); }
  catch (e) { if (e.errorNum !== 955 && e.errorNum !== 1408) console.error('[shopify] SHOPIFY_PHOTOS index error:', e.message); }
  // Where a photo came from: 'camera' (or empty) = taken / uploaded in the portal, 'website' = copied from the WordPress product
  for (const sql of [
    `ALTER TABLE SHOPIFY_PHOTOS ADD (SOURCE VARCHAR2(20))`,
    `ALTER TABLE SHOPIFY_PHOTOS ADD (SRC_URL VARCHAR2(1000))`,
    `ALTER TABLE SHOPIFY_PHOTOS ADD (DRIVE_FILE_ID VARCHAR2(400))`,
    `ALTER TABLE SHOPIFY_PHOTOS ADD (THUMB_DRIVE_FILE_ID VARCHAR2(400))`,
    `ALTER TABLE SHOPIFY_PHOTOS ADD (DRIVE_NAME VARCHAR2(400))`
  ]) {
    try { await withConnection(conn => conn.execute(sql, [], { autoCommit: true })); }
    catch (e) { if (e.errorNum !== 1430) console.error('[shopify] SHOPIFY_PHOTOS alter error:', e.message); }
  }
}
async function ensurePhotoJobTables() {
  const ddls = [
    `CREATE TABLE PHOTO_MIRROR (REL_PATH VARCHAR2(400) PRIMARY KEY, REQUESTED_AT TIMESTAMP DEFAULT SYSTIMESTAMP)`,
    `CREATE TABLE PHOTO_FETCH (REL_PATH VARCHAR2(400) PRIMARY KEY, REQUESTED_AT TIMESTAMP DEFAULT SYSTIMESTAMP)`,
    `ALTER TABLE SHOPIFY_PHOTOS MODIFY (DRIVE_FILE_ID VARCHAR2(400))`,
    `ALTER TABLE SHOPIFY_PHOTOS MODIFY (THUMB_DRIVE_FILE_ID VARCHAR2(400))`,
    `ALTER TABLE SHOPIFY_PHOTOS MODIFY (DRIVE_NAME VARCHAR2(400))`,
    `ALTER TABLE SHOPIFY_CONTENT MODIFY (IMAGE_DRIVE_FILE_ID VARCHAR2(400))`,
    `ALTER TABLE SHOPIFY_CONTENT MODIFY (EDITED_DRIVE_FILE_ID VARCHAR2(400))`,
    `ALTER TABLE SHOPIFY_CONTENT MODIFY (IMAGE_DRIVE_NAME VARCHAR2(400))`
  ];
  for (const sql of ddls) {
    try { await withConnection(conn => conn.execute(sql, [], { autoCommit: true })); }
    catch (e) {
      if (e.errorNum !== 955 && e.errorNum !== 1430 && e.errorNum !== 904) console.error('[photos] schema:', e.message);
    }
  }
}

// ---------- small helpers ----------
function shStr(v, max) {
  let t = (v === null || v === undefined) ? '' : String(v).replace(/\r\n/g, '\n').trim();
  if (max && t.length > max) t = t.slice(0, max).trim();
  return t;
}
function shEsc(t) {
  return String(t === null || t === undefined ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
// Keep only simple formatting tags (no attributes, no scripts) in the description
function shCleanHtml(html) {
  let t = String(html || '');
  t = t.replace(/<(script|style|iframe|object|embed)[\s\S]*?<\/\1>/gi, '');
  t = t.replace(/<!--[\s\S]*?-->/g, '');
  t = t.replace(/<\/?([a-z0-9]+)([^>]*)>/gi, (m, tag) => {
    tag = tag.toLowerCase();
    if (!['p', 'ul', 'ol', 'li', 'strong', 'em', 'br', 'h3', 'h4'].includes(tag)) return '';
    return m.startsWith('</') ? '</' + tag + '>' : (tag === 'br' ? '<br>' : '<' + tag + '>');
  });
  return t.trim();
}

const SH_NUTRI_KEYS = ['energy_kj', 'energy_kcal', 'fat', 'saturates', 'carbohydrate', 'sugars', 'fibre', 'protein', 'salt'];
const SH_NUTRI_LABELS = {
  energy_kj: 'Energy (kJ)', energy_kcal: 'Energy (kcal)', fat: 'Fat', saturates: 'of which saturates',
  carbohydrate: 'Carbohydrate', sugars: 'of which sugars', fibre: 'Fibre', protein: 'Protein', salt: 'Salt'
};
function shNormNutrition(n) {
  if (!n || typeof n !== 'object') return null;
  const out = { per: shStr(n.per, 40) || 'per 100g' };
  let any = false;
  for (const k of SH_NUTRI_KEYS) {
    let v = n[k];
    if (v === null || v === undefined || v === '') { out[k] = ''; continue; }
    if (typeof v === 'number') v = (k === 'energy_kj' ? v + ' kJ' : k === 'energy_kcal' ? v + ' kcal' : v + ' g');
    v = shStr(v, 40);
    if (/^(n\/?a|unknown|not available|null|-+)$/i.test(v)) v = '';
    out[k] = v;
    if (v) any = true;
  }
  return any ? out : null;
}
function shNutritionRows(n) {
  if (!n) return [];
  const rows = [];
  const energy = [n.energy_kj, n.energy_kcal].filter(Boolean).join(' / ');
  if (energy) rows.push(['Energy', energy]);
  [['fat', 'Fat'], ['saturates', 'of which saturates'], ['carbohydrate', 'Carbohydrate'], ['sugars', 'of which sugars'],
   ['fibre', 'Fibre'], ['protein', 'Protein'], ['salt', 'Salt']].forEach(([k, label]) => { if (n[k]) rows.push([label, n[k]]); });
  return rows;
}
function shNutritionText(n) {
  const rows = shNutritionRows(n);
  if (!rows.length) return '';
  return (n.per ? 'Typical values ' + n.per + '\n' : '') + rows.map(r => r[0] + ': ' + r[1]).join('\n');
}
// The whole product page body: description + ingredients + nutrition (+ storage). Works on any Shopify theme.
function shBuildBodyHtml(c) {
  let html = c.description_html || '';
  if (c.ingredients) html += '<h3>Ingredients</h3><p>' + shEsc(c.ingredients).replace(/\n/g, '<br>') + '</p>';
  const rows = shNutritionRows(c.nutrition);
  if (rows.length) {
    html += '<h3>Nutritional Information</h3><table><thead><tr><th>Typical values</th><th>' + shEsc((c.nutrition && c.nutrition.per) || 'per 100g') + '</th></tr></thead><tbody>'
      + rows.map(r => '<tr><td>' + shEsc(r[0]) + '</td><td>' + shEsc(r[1]) + '</td></tr>').join('') + '</tbody></table>';
  }
  if (c.storage) html += '<h3>Storage</h3><p>' + shEsc(c.storage) + '</p>';
  return html;
}
// Fields for productCreate / productUpdate
function shContentProductFields(c, withMetafields) {
  const f = { descriptionHtml: shBuildBodyHtml(c) };
  if (c.seo_title || c.seo_description) f.seo = { title: c.seo_title || undefined, description: c.seo_description || undefined };
  if (withMetafields) {
    const mf = [];
    const add = (key, value) => { if (value) mf.push({ namespace: 'custom', key, type: 'multi_line_text_field', value }); };
    add('short_description', c.short_description);
    add('ingredients', c.ingredients);
    add('nutritional_information', shNutritionText(c.nutrition));
    if (mf.length) f.metafields = mf;
  }
  return f;
}

// ---------- reading / writing SHOPIFY_CONTENT ----------
function shPhotoExt(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return '.png';
  if (m.includes('webp')) return '.webp';
  return '.jpg';
}
async function shStockName(stockid) {
  const res = await withConnection(conn => conn.execute(`SELECT NAME FROM VESTOCK WHERE STOCKID = :id`, { id: stockid }));
  const row = lower(res.rows)[0];
  return row && row.name ? String(row.name) : '';
}
function shSyncKeyOk(req, res) {
  const expected = String(process.env.WOO_SYNC_KEY || '');
  const got = String(req.get('X-Hallan-Sync-Key') || '');
  if (expected.length < 16) {
    res.status(503).json({ error: 'Sync key is not configured' });
    return false;
  }
  const a = Buffer.from(got);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ error: 'Sync key rejected' });
    return false;
  }
  return true;
}
async function shThumbDataUrl(row) {
  try {
    const rel = row.thumb_drive_file_id || row.drive_file_id;
    if (!rel) return null;
    const dl = await drivePhotos.download(rel);
    if (dl && dl.buffer) {
      const jpeg = await shPortalJpeg(dl.buffer);
      const body = jpeg || dl.buffer;
      const mime = jpeg ? 'image/jpeg' : (dl.mime || 'image/jpeg');
      const url = 'data:' + mime + ';base64,' + Buffer.from(body).toString('base64');
      await shReleaseShownCopy(rel);
      return url;
    }
    await shQueuePhotoFetch(rel);
  } catch (e) { console.error('[photos] thumb ' + (row.id || '') + ': ' + e.message); }
  return null;
}
function shPhotoRel(value) {
  const clean = String(value || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!/^(camera|pulled|edited|till|offers)\/[^/]+$/.test(clean) || clean.includes('..')) return '';
  return clean.slice(0, 400);
}
function offerPcPath(value) {
  const clean = shPhotoRel(value);
  if (clean.startsWith('offers/')) return 'edited/' + clean.slice('offers/'.length);
  return clean;
}
const SH_PC_COPY_MISS = 'The shop PC has not collected this picture yet. Leave the Hallan Woo Push task running, then try again.';
async function shNotePcCopy(relPath) {
  const rel = shPhotoRel(relPath);
  if (!rel) return;
  await withConnection(conn => conn.execute(
    `MERGE INTO PHOTO_MIRROR t USING (SELECT :p AS REL_PATH FROM dual) s ON (t.REL_PATH = s.REL_PATH)
     WHEN MATCHED THEN UPDATE SET t.REQUESTED_AT = SYSTIMESTAMP
     WHEN NOT MATCHED THEN INSERT (REL_PATH, REQUESTED_AT) VALUES (s.REL_PATH, SYSTIMESTAMP)`,
    { p: rel }, { autoCommit: true }));
}
async function shWaitForPc(relPath) {
  const rel = shPhotoRel(relPath);
  if (!rel) return false;
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    const row = await withConnection(async conn => {
      const res = await conn.execute(`SELECT REL_PATH FROM PHOTO_MIRROR WHERE REL_PATH = :p`, { p: rel });
      return lower(res.rows)[0] || null;
    });
    if (!row) return true;
    await new Promise(r => setTimeout(r, 1000));
  }
  return false;
}
async function shDropUncopied(relPath) {
  const rel = shPhotoRel(relPath);
  if (!rel) return;
  await drivePhotos.trash(rel);
  await withConnection(conn => conn.execute(`DELETE FROM PHOTO_MIRROR WHERE REL_PATH = :p`, { p: rel }, { autoCommit: true })).catch(() => {});
}
async function shReadPhotoFile(relPath) {
  if (!relPath) return null;
  const ready = await drivePhotos.download(relPath);
  if (ready) return ready;
  const rel = shPhotoRel(relPath);
  if (!rel) return null;
  await withConnection(conn => conn.execute(
    `MERGE INTO PHOTO_FETCH t USING (SELECT :p AS REL_PATH FROM dual) s ON (t.REL_PATH = s.REL_PATH)
     WHEN MATCHED THEN UPDATE SET t.REQUESTED_AT = SYSTIMESTAMP
     WHEN NOT MATCHED THEN INSERT (REL_PATH, REQUESTED_AT) VALUES (s.REL_PATH, SYSTIMESTAMP)`,
    { p: rel }, { autoCommit: true }));
  const deadline = Date.now() + 40000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 1000));
    const got = await drivePhotos.download(rel);
    if (got) {
      await withConnection(conn => conn.execute(`DELETE FROM PHOTO_FETCH WHERE REL_PATH = :p`, { p: rel }, { autoCommit: true })).catch(() => {});
      await drivePhotos.trash(rel);
      return got;
    }
  }
  throw new Error('That picture is saved on the shop PC. The Hallan Woo Push task has not sent it yet.');
}
async function shLoadContent(stockid, withImage) {
  const r = await withConnection(async conn => {
    const res = await conn.execute(
      `SELECT STOCKID, SHORT_DESC, DESCRIPTION, INGREDIENTS, NUTRITION, STORAGE, ALLERGENS, SEO_TITLE, SEO_DESC, TAGS, PACK_DESC,
              NEEDS_REVIEW, REVIEW_NOTE, IMAGE_MIME, TEXT_MODEL, IMAGE_MODEL, GENERATED_AT, GENERATED_BY, COMPLETED,
              IMAGE_SOURCE, DBMS_LOB.GETLENGTH(IMAGE_EDITED) AS ED_LEN, IMAGE_EDITED_MIME,
              DBMS_LOB.GETLENGTH(IMAGE_DATA) AS IMG_LEN, IMAGE_DRIVE_FILE_ID, EDITED_DRIVE_FILE_ID, IMAGE_DRIVE_NAME
              ${withImage ? ', IMAGE_DATA, IMAGE_EDITED' : ''}
         FROM SHOPIFY_CONTENT WHERE STOCKID = :id`,
      { id: stockid },
      { fetchInfo: { DESCRIPTION: { type: oracledb.STRING }, INGREDIENTS: { type: oracledb.STRING }, NUTRITION: { type: oracledb.STRING } } }
    );
    return lower(res.rows)[0] || null;
  });
  if (!r) return null;
  let nutrition = null;
  if (r.nutrition) { try { nutrition = shNormNutrition(JSON.parse(r.nutrition)); } catch (_) { nutrition = null; } }
  const hasImage = (Number(r.img_len) > 0 || !!r.image_drive_file_id) && !!r.image_source;   // a picture with no photo behind it (old AI drawing) is ignored
  const out = {
    stockid: Number(r.stockid),
    short_description: r.short_desc || '',
    description_html: r.description || '',
    ingredients: r.ingredients || '',
    nutrition,
    storage: r.storage || '',
    allergens: r.allergens || '',
    seo_title: r.seo_title || '',
    seo_description: r.seo_desc || '',
    tags: String(r.tags || '').split(',').map(t => t.trim()).filter(Boolean),
    pack_description: r.pack_desc || '',
    needs_review: Number(r.needs_review) === 1,
    review_note: r.review_note || '',
    text_model: r.text_model || '', image_model: r.image_model || '',
    generated_at: r.generated_at, generated_by: r.generated_by || '',
    completed: Number(r.completed) === 1,
    has_image: hasImage,
    image_source: r.image_source || '',
    has_edited: Number(r.ed_len) > 0 || !!r.edited_drive_file_id,
    image_drive_file_id: r.image_drive_file_id || '',
    edited_drive_file_id: r.edited_drive_file_id || '',
    edited: null,
    image: null
  };
  if (!withImage) return out;
  if (r.image_drive_file_id) {
    const dl = await shReadPhotoFile(r.image_drive_file_id);
    if (dl) out.image = { buffer: dl.buffer, mime: r.image_mime || dl.mime || 'image/jpeg' };
  } else if (hasImage && r.image_data) {
    out.image = { buffer: r.image_data, mime: r.image_mime || 'image/png' };
  }
  if (r.edited_drive_file_id) {
    if (out.image && r.edited_drive_file_id === r.image_drive_file_id) out.edited = out.image;
    else {
      const dl = await shReadPhotoFile(r.edited_drive_file_id);
      if (dl) out.edited = { buffer: dl.buffer, mime: r.image_edited_mime || dl.mime || 'image/png' };
    }
  } else if (Number(r.ed_len) > 0 && r.image_edited) {
    out.edited = { buffer: r.image_edited, mime: r.image_edited_mime || 'image/png' };
  }
  return out;
}

async function shPortalJpeg(buffer) {
  if (!sharpLib || !buffer || !buffer.length) return null;
  try {
    return await sharpLib(Buffer.from(buffer))
      .resize(640, 640, { fit: 'contain', background: '#ffffff' })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: 72 })
      .toBuffer();
  } catch (e) {
    console.error('[shopify] portal jpeg:', e.message);
    return null;
  }
}
async function shQueuePhotoFetch(relPath) {
  const rel = shPhotoRel(relPath);
  if (!rel) return;
  await withConnection(conn => conn.execute(
    `MERGE INTO PHOTO_FETCH t USING (SELECT :p AS REL_PATH FROM dual) s ON (t.REL_PATH = s.REL_PATH)
     WHEN MATCHED THEN UPDATE SET t.REQUESTED_AT = SYSTIMESTAMP
     WHEN NOT MATCHED THEN INSERT (REL_PATH, REQUESTED_AT) VALUES (s.REL_PATH, SYSTIMESTAMP)`,
    { p: rel }, { autoCommit: true }));
}
// The OneDrive folder is the copy that stays. Drop the API handoff file only after this response
// has the bytes, and only once the shop PC has already copied it onto OneDrive.
async function shReleaseShownCopy(relPath) {
  const rel = shPhotoRel(relPath);
  if (!rel) return;
  const waiting = await withConnection(async conn => {
    const res = await conn.execute(`SELECT REL_PATH FROM PHOTO_MIRROR WHERE REL_PATH = :p`, { p: rel });
    return lower(res.rows)[0] || null;
  });
  if (waiting) return;
  await drivePhotos.trash(rel);
}
async function shListThumbs(ids) {
  const out = new Map();
  const pending = [];
  if (!ids.length) return { out, pending };
  const binds = {};
  const inList = ids.map((id, i) => { binds['p' + i] = id; return ':p' + i; }).join(',');
  const rows = lower((await withConnection(conn => conn.execute(
    `SELECT STOCKID, IMAGE_DRIVE_FILE_ID, IMAGE_SOURCE
       FROM SHOPIFY_CONTENT WHERE STOCKID IN (${inList}) AND IMAGE_SOURCE IS NOT NULL`,
    binds))).rows);
  const byId = new Map(rows.map(r => [Number(r.stockid), r]));
  for (const id of ids) {
    const row = byId.get(id);
    if (!row || !row.image_drive_file_id) continue;
    try {
      const local = await drivePhotos.download(row.image_drive_file_id);
      if (!local || !local.buffer) {
        await shQueuePhotoFetch(row.image_drive_file_id);
        pending.push(id);
        continue;
      }
      const jpeg = await shPortalJpeg(local.buffer);
      const body = jpeg || local.buffer;
      const mime = jpeg ? 'image/jpeg' : (local.mime || 'image/jpeg');
      out.set(id, 'data:' + mime + ';base64,' + Buffer.from(body).toString('base64'));
      await shReleaseShownCopy(row.image_drive_file_id);
    } catch (e) {
      console.error('[shopify] list picture ' + id + ':', e.message);
      pending.push(id);
    }
  }
  return { out, pending };
}
const SH_CONTENT_COLS = {
  short_desc: 'v', description: 'c', ingredients: 'c', nutrition: 'c', storage: 'v', seo_title: 'v', seo_desc: 'v',
  tags: 'v', pack_desc: 'v', needs_review: 'n', review_note: 'v', image_mime: 'v', image_data: 'b',
  image_source: 'v', image_edited: 'b', image_edited_mime: 'v', allergens: 'v',
  text_model: 'v', image_model: 'v', generated_by: 'v',
  image_drive_file_id: 'v', edited_drive_file_id: 'v', image_drive_name: 'v'
};
// Picture buffers go to Drive. Text, review notes, and allergens stay on the Oracle columns.
async function shRedirectPictureFields(stockid, fields) {
  const hasData = fields.image_data && fields.image_data.length;
  const hasEdited = fields.image_edited && fields.image_edited.length;
  if (!hasData && !hasEdited) return fields;
  if (!drivePhotos.configured()) throw new Error('PHOTO_DIR is not set, so the picture was not saved');
  const prevRes = await withConnection(conn => conn.execute(
    `SELECT IMAGE_DRIVE_FILE_ID, EDITED_DRIVE_FILE_ID FROM SHOPIFY_CONTENT WHERE STOCKID = :id`, { id: stockid }));
  const prev = lower(prevRes.rows)[0] || {};
  const next = Object.assign({}, fields);
  const source = String(fields.image_source || '');
  if (source === 'edited' && hasData && !hasEdited && prev.edited_drive_file_id) {
    next.image_drive_file_id = prev.edited_drive_file_id;
    next.image_data = null;
  } else {
    const buf = hasEdited ? fields.image_edited : fields.image_data;
    const mime = (hasEdited && fields.image_edited_mime) || fields.image_mime || 'image/jpeg';
    const label = (source === 'original' && !hasEdited) ? 'original' : 'edited';
    const up = await drivePhotos.uploadBuffer({
      folder: 'edited',
      filename: drivePhotos.fileName(stockid, await shStockName(stockid), label, shPhotoExt(mime)),
      mime,
      buffer: Buffer.from(buf)
    });
    next.image_drive_file_id = up.id;
    next.image_drive_name = up.name;
    next.image_data = null;
    next._pcCopy = up.id;
    if (hasEdited || source === 'edited') {
      next.edited_drive_file_id = up.id;
      next.image_edited = null;
    }
  }
  const keepEdited = next.edited_drive_file_id || prev.edited_drive_file_id;
  const keep = new Set([next.image_drive_file_id, keepEdited].filter(Boolean));
  const trash = [];
  for (const old of [prev.image_drive_file_id, prev.edited_drive_file_id]) {
    if (old && !keep.has(old) && !trash.includes(old)) trash.push(old);
  }
  next._driveTrash = trash;
  next._prev = prev;
  return next;
}
// Insert-or-update only the fields given. opts.stamp = also set GENERATED_AT.
async function shSaveContent(stockid, fields, opts) {
  opts = opts || {};
  const prepared = await shRedirectPictureFields(stockid, fields);
  const trash = prepared._driveTrash || [];
  const pcCopy = prepared._pcCopy || '';
  const keys = Object.keys(prepared).filter(k => SH_CONTENT_COLS[k]);
  const binds = {};
  keys.forEach(k => {
    const kind = SH_CONTENT_COLS[k], v = prepared[k];
    if (kind === 'c') binds[k] = { val: v === null || v === undefined ? null : String(v), type: oracledb.CLOB };
    else if (kind === 'b') binds[k] = (v === null || v === undefined) ? null : { val: v, type: oracledb.BLOB };
    else binds[k] = v === undefined ? null : v;
  });
  await withConnection(async conn => {
    if (keys.length || opts.stamp) {
      const sets = keys.map(k => `${k.toUpperCase()} = :${k}`);
      if (opts.stamp) sets.push('GENERATED_AT = SYSTIMESTAMP');
      const up = await conn.execute(`UPDATE SHOPIFY_CONTENT SET ${sets.join(', ')} WHERE STOCKID = :id`, { ...binds, id: stockid }, { autoCommit: true });
      if (up.rowsAffected) return;
      const cols = ['STOCKID', ...keys.map(k => k.toUpperCase())];
      const vals = [':id', ...keys.map(k => ':' + k)];
      if (opts.stamp) { cols.push('GENERATED_AT'); vals.push('SYSTIMESTAMP'); }
      await conn.execute(`INSERT INTO SHOPIFY_CONTENT (${cols.join(', ')}) VALUES (${vals.join(', ')})`, { ...binds, id: stockid }, { autoCommit: true });
    }
  });
  for (const oldId of trash) await drivePhotos.trash(oldId);
  if (pcCopy) {
    await shNotePcCopy(pcCopy);
    const copied = await shWaitForPc(pcCopy);
    if (!copied) {
      await shDropUncopied(pcCopy);
      const prev = prepared._prev || {};
      const keepPrevImage = prev.image_drive_file_id && prev.image_drive_file_id !== pcCopy;
      const keepPrevEdited = prev.edited_drive_file_id && prev.edited_drive_file_id !== pcCopy;
      const imgBack = !keepPrevImage && fields.image_data && fields.image_data.length ? { val: fields.image_data, type: oracledb.BLOB } : null;
      const edBack = !keepPrevEdited && fields.image_edited && fields.image_edited.length ? { val: fields.image_edited, type: oracledb.BLOB } : null;
      await withConnection(conn => conn.execute(
        `UPDATE SHOPIFY_CONTENT SET IMAGE_DATA = :img, IMAGE_EDITED = :ed,
                IMAGE_DRIVE_FILE_ID = :iid, EDITED_DRIVE_FILE_ID = :eid
          WHERE STOCKID = :id`,
        {
          img: imgBack, ed: edBack,
          iid: keepPrevImage ? prev.image_drive_file_id : null,
          eid: keepPrevEdited ? prev.edited_drive_file_id : null,
          id: stockid
        },
        { autoCommit: true }));
      throw new Error(SH_PC_COPY_MISS);
    }
  }
}

// ---------- Photos (camera) ----------
const SH_PHOTO_ROLES = ['front', 'back', 'nutrition', 'side', 'other'];
const SH_PHOTO_MAX_PER_PRODUCT = 12;
const SH_PHOTO_MAX_BYTES = 9 * 1024 * 1024;
const SH_PHOTOS_TO_GEMINI = 6;
// All photos of a product, front first (full size — for Gemini). withData=false = ids/roles only.
async function shLoadPhotos(stockid, withData) {
  const rows = await withConnection(async conn => {
    const res = await conn.execute(
      `SELECT ID, ROLE, MIME, CREATED_AT, CREATED_BY, SOURCE, DRIVE_FILE_ID${withData ? ', IMAGE_DATA' : ''}
         FROM SHOPIFY_PHOTOS WHERE STOCKID = :id
        ORDER BY CASE ROLE WHEN 'front' THEN 0 WHEN 'back' THEN 1 WHEN 'nutrition' THEN 2 WHEN 'side' THEN 3 ELSE 4 END, ID`,
      { id: stockid });
    return lower(res.rows);
  });
  const out = [];
  for (const r of rows) {
    let buffer = null;
    if (withData) {
      if (r.drive_file_id) {
        const dl = await shReadPhotoFile(r.drive_file_id);
        buffer = dl ? dl.buffer : null;
      } else buffer = r.image_data || null;
    }
    out.push({
      id: Number(r.id), role: r.role, mime: r.mime || 'image/jpeg', created_at: r.created_at, created_by: r.created_by, source: r.source || '',
      drive_file_id: r.drive_file_id || '', buffer
    });
  }
  return out;
}
async function shSyncPhotoDriveNames(stockid) {
  const rows = await withConnection(async conn => lower((await conn.execute(
    `SELECT ID, ROLE, MIME, DRIVE_FILE_ID, THUMB_DRIVE_FILE_ID, DRIVE_NAME FROM SHOPIFY_PHOTOS WHERE STOCKID = :id`,
    { id: stockid })).rows));
  const product = await shStockName(stockid);
  for (const r of rows) {
    if (!r.drive_file_id) continue;
    const full = drivePhotos.fileName(stockid, product, r.role, shPhotoExt(r.mime));
    if (r.drive_name === full) continue;
    const oldFull = r.drive_file_id;
    const nextFull = await drivePhotos.rename(oldFull, full);
    let nextThumb = r.thumb_drive_file_id;
    if (r.thumb_drive_file_id) nextThumb = await drivePhotos.rename(r.thumb_drive_file_id, drivePhotos.fileName(stockid, product, r.role + ' - thumb', '.jpg'));
    await withConnection(conn => conn.execute(
      `UPDATE SHOPIFY_PHOTOS SET DRIVE_FILE_ID = :f, THUMB_DRIVE_FILE_ID = :t, DRIVE_NAME = :n WHERE ID = :pid`,
      { f: nextFull, t: nextThumb || null, n: full, pid: r.id }, { autoCommit: true }));
    if (oldFull && nextFull && oldFull !== nextFull) {
      await withConnection(conn => conn.execute(`UPDATE PHOTO_MIRROR SET REL_PATH = :n WHERE REL_PATH = :o`, { n: nextFull, o: oldFull }, { autoCommit: true })).catch(() => {});
    }
  }
}
function shPhotoRolePhrase(role) {
  return ({ front: 'FRONT of the pack', back: 'BACK of the pack', nutrition: 'NUTRITION / INGREDIENTS panel', side: 'SIDE of the pack', other: 'extra photo' })[role] || 'extra photo';
}

// ---------- Gemini ----------
async function shGeminiCall(model, body, label, timeoutMs, maxAttempts) {
  const key = (process.env.GEMINI_API_KEY || '').trim();
  if (!key) throw new Error('GEMINI_API_KEY is not configured on the server');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  let lastErr = null;
  for (let attempt = 1; attempt <= (maxAttempts || 3); attempt++) {
    let r, text;
    try {
      r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs || 90000)
      });
      text = await r.text();
    } catch (e) {
      lastErr = new Error(label + ': could not reach Gemini (' + (e.name === 'TimeoutError' ? 'timed out' : e.message) + ')');
      console.error('[shopify] gemini', label, 'attempt', attempt, e.message);
      await shSleep(1500 * attempt);
      continue;
    }
    if (r.ok) {
      try { return JSON.parse(text); }
      catch (_) { throw new Error(label + ': Gemini sent back something unreadable'); }
    }
    console.error('[shopify] gemini', label, model, 'status', r.status, text.slice(0, 400));
    if (r.status === 429) throw new Error(label + ': Gemini quota / rate limit reached (429) — wait a minute and try again, or check billing on the Gemini API key');
    if (r.status === 400 || r.status === 401 || r.status === 403 || r.status === 404) {
      let msg = ''; try { msg = JSON.parse(text).error.message; } catch (_) { msg = text.slice(0, 200); }
      throw new Error(label + ' failed (' + r.status + '): ' + msg);
    }
    lastErr = new Error(label + ': Gemini is busy (' + r.status + ')');
    await shSleep(2000 * attempt);
  }
  throw lastErr || new Error(label + ' failed');
}
function shGeminiText(data) {
  const parts = (data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || [];
  return parts.filter(x => typeof x.text === 'string' && !x.thought).map(x => x.text).join('');
}
function shParseJsonLoose(text) {
  let t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('Gemini did not return the product details in the expected format');
  t = t.slice(a, b + 1);
  try { return JSON.parse(t); }
  catch (_) { throw new Error('Gemini returned product details that could not be read — please try Generate again'); }
}

function shContentPrompt(p, r, photos) {
  photos = photos || [];
  const photoBlock = photos.length ? `
PHOTOS OF THE REAL PACK (attached after this text, in this order)
${photos.map((ph, i) => '- Photo ' + (i + 1) + ': ' + shPhotoRolePhrase(ph.role)).join('\n')}
These photos are the SOURCE OF TRUTH. Read the brand, variant, pack size, claims (for example Vegan, Vegetarian, No Added MSG), ingredients, allergens, nutrition table, storage and origin EXACTLY as printed on them. Transcribe the ingredients word for word. If a value is not clearly legible in the photos, leave it empty - never guess it. Use web search only to fill gaps, and never to contradict what is printed on the pack. Describe the pack in pack_description exactly as it appears in the photos.
` : '';
  const barcodes = String(r.barcodes || '').split(',').map(x => x.trim()).filter(Boolean);
  return `You are a senior UK e-commerce copywriter and food-data specialist for Hallans Cash & Carry (hallans.co.uk), an online grocery and wholesale store in the UK. Write the product page content for ONE product.

BRITISH ENGLISH ONLY (very important): every word you write must be British (UK) English, never American. Spelling: colour, flavour, favourite, savoury, centre, litre, fibre, grey, yoghurt, chilli, aluminium, sulphur, and -ise endings (organise, pasteurised, caramelised). Vocabulary: biscuits (not cookies, unless the product is American-style cookies by name), sweets (not candy), crisps (not chips), aubergine, courgette, coriander (not cilantro), spring onion, icing sugar, plain flour, bicarbonate of soda, mince, takeaway. Units and money: g, kg, ml, l, £. Our shop name is spelled HALLANS (Hallans Cash & Carry): always write exactly Hallans (never Hallan, Halen, Hallan's or Hallans'; no apostrophe).

PRODUCT
- Name in our system: ${p.title}
- Barcode(s) / EAN: ${barcodes.length ? barcodes.join(', ') : 'none on file'}
- Department: ${p.productType || 'unknown'}
${photoBlock}
STEP 1 - IDENTIFY THE REAL PRODUCT
Work out the exact brand, variant and pack size. ${GEMINI_CONTENT_GROUNDING ? 'Use Google Search (search the barcode first, then the name) to find the real product and the manufacturer / retailer product page.' : 'Use the name and barcode.'}

STEP 2 - FACTS (strict accuracy rules)
- Ingredients, allergens and nutrition are legal food information. Only report them if you actually found them for THIS exact product (same brand, flavour and size). NEVER guess, average, or copy from a similar product. If you cannot verify a fact, leave it empty ("" or null) and say so in review_note.
- Ingredients: copy the wording as printed on the pack, UK style, with allergens in UPPERCASE (e.g. WHEAT, MILK, SOYA).
- Allergens: the allergen statement printed on the pack, in UK style, e.g. "Contains: MILK, SOYA. May contain: NUTS." Use the 14 UK allergen names (celery, cereals containing gluten, crustaceans, eggs, fish, lupin, milk, molluscs, mustard, peanuts, sesame, soybeans, sulphur dioxide / sulphites, tree nuts). Copy only what the pack states. If you cannot read or verify it leave "" - never write "none", "allergen free" or "no allergens" unless the pack prints exactly that.
- Nutrition: typical values per 100g (or per 100ml for drinks), as strings with units (e.g. "1.2 g", "1250 kJ", "295 kcal"). Use "" for any value you cannot verify.
- If the product is NOT food or drink (household, health & beauty, etc.), set is_food to false and leave ingredients and nutrition empty unless the pack genuinely lists ingredients (for example cosmetics INCI).

STEP 3 - WRITE (UK English, SEO-minded but natural, no keyword stuffing)
- short_description: plain text, 140-200 characters, 1-2 sentences, starts with the main search phrase (brand + product + size).
- description_html: 120-220 words using ONLY these HTML tags: <p>, <ul>, <li>, <strong>. Open with a sentence containing brand + product name + pack size. Then: what it is and how it is used, taste / texture / quality points that are true for this product, and a short bullet list (<ul>) of key features. Work in the phrases UK shoppers actually search for (for example "buy ... online UK", the product type, the main use) once or twice each, naturally. Never invent claims (no "organic", "halal", "vegan", "gluten free" or health claims unless verified on the pack). No prices, no offers, no competitor names, no superlatives like "best in the world".
- storage: storage and use-by advice from the pack, or "".
- seo_title: max 60 characters, brand + product + size + a short benefit, e.g. "Brand Product 500g | Buy Online UK | Hallans".
- seo_description: max 155 characters, a clear sentence with a reason to click.
- tags: 5-8 lowercase search tags (brand, product type, category, key use).
- pack_description: one sentence describing what the real pack looks like (container type - bag, tin, box, bottle, jar, tub, sachet - and its main colours / label style), used to draw a picture.
- brand: the brand name.

OUTPUT: reply with ONE JSON object and nothing else (no markdown fences), exactly these keys:
{"is_food": true|false, "verified": true|false, "confidence": "high"|"medium"|"low", "review_note": "", "brand": "", "short_description": "", "description_html": "", "ingredients": "", "allergens": "", "nutrition": {"per": "per 100g", "energy_kj": "", "energy_kcal": "", "fat": "", "saturates": "", "carbohydrate": "", "sugars": "", "fibre": "", "protein": "", "salt": ""}, "storage": "", "seo_title": "", "seo_description": "", "tags": [], "pack_description": ""}
"verified" = true only if the exact product was identified and the ingredients / nutrition (where food) were read from the photos of its real pack or from its manufacturer data.`;
}

// ---- British English + shop name safety net (the prompt asks for it; this fixes anything that still slips through) ----
const SH_UK_SPELL = {
  color:'colour', colors:'colours', colored:'coloured', coloring:'colouring', colorings:'colourings', colorful:'colourful', colorless:'colourless',
  flavor:'flavour', flavors:'flavours', flavored:'flavoured', flavoring:'flavouring', flavorings:'flavourings', flavorful:'flavourful', flavorless:'flavourless', flavorsome:'flavoursome',
  favorite:'favourite', favorites:'favourites', favor:'favour', favors:'favours', savory:'savoury', savor:'savour', savors:'savours',
  odor:'odour', odors:'odours', labor:'labour', fiber:'fibre', fibers:'fibres', center:'centre', centers:'centres', centered:'centred',
  liter:'litre', liters:'litres', milliliter:'millilitre', milliliters:'millilitres', centiliter:'centilitre', centiliters:'centilitres',
  gray:'grey', aluminum:'aluminium', sulfur:'sulphur', sulfite:'sulphite', sulfites:'sulphites', yogurt:'yoghurt', yogurts:'yoghurts',
  chili:'chilli', chilies:'chillies', donut:'doughnut', donuts:'doughnuts', catalog:'catalogue', fulfill:'fulfil', cozy:'cosy', mold:'mould', molded:'moulded',
  labeled:'labelled', labeling:'labelling', traveling:'travelling', defense:'defence', analyze:'analyse', analyzed:'analysed',
  organize:'organise', organized:'organised', recognize:'recognise', recognized:'recognised', specialize:'specialise', specialized:'specialised',
  customize:'customise', customized:'customised', minimize:'minimise', maximize:'maximise', optimize:'optimise', emphasize:'emphasise', realize:'realise',
  pasteurize:'pasteurise', pasteurized:'pasteurised', homogenized:'homogenised', sterilized:'sterilised', caramelized:'caramelised', crystallized:'crystallised',
  eggplant:'aubergine', eggplants:'aubergines', zucchini:'courgette', zucchinis:'courgettes', cilantro:'coriander', arugula:'rocket',
  scallion:'spring onion', scallions:'spring onions', takeout:'takeaway'
};
const SH_UK_SPELL_RE = new RegExp('\\b(' + Object.keys(SH_UK_SPELL).join('|') + ')\\b', 'gi');
function shMatchCase(from, to) {
  if (from === from.toUpperCase() && from.length > 1) return to.toUpperCase();
  if (from[0] === from[0].toUpperCase()) return to[0].toUpperCase() + to.slice(1);
  return to;
}
// Plain text: US -> UK spelling, and the shop name is always "Hallans"
function shFixCopy(text) {
  if (!text) return text;
  return String(text)
    .replace(SH_UK_SPELL_RE, m => shMatchCase(m, SH_UK_SPELL[m.toLowerCase()]))
    .replace(/\bHal{1,2}[ae]ns?['’]s?(?![A-Za-z])/gi, m => shMatchCase(m, 'hallans'))   // Hallan's / Hallans' -> Hallans (no apostrophe)
    .replace(/\bHal{1,2}[ae]ns?\b/gi, m => shMatchCase(m, 'hallans'));
}
// HTML: only the text between the tags is changed
function shFixHtml(html) {
  if (!html) return html;
  return String(html).replace(/(<[^>]*>)|([^<]+)/g, (m, tag, txt) => (tag ? tag : shFixCopy(txt)));
}

async function shGenText(p, r, photos) {
  photos = (photos || []).slice(0, SH_PHOTOS_TO_GEMINI);
  const parts = [{ text: shContentPrompt(p, r, photos) }];
  photos.forEach(ph => parts.push({ inlineData: { mimeType: ph.mime || 'image/jpeg', data: Buffer.from(ph.buffer).toString('base64') } }));
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: { temperature: 0.3, maxOutputTokens: 8192 }
  };
  if (GEMINI_CONTENT_GROUNDING) body.tools = [{ google_search: {} }];
  else body.generationConfig.responseMimeType = 'application/json';
  const data = await shGeminiCall(GEMINI_TEXT_MODEL, body, 'Writing the description', 120000);
  const text = shGeminiText(data);
  if (!text) {
    const why = data && data.candidates && data.candidates[0] && data.candidates[0].finishReason;
    throw new Error('Gemini returned no text' + (why ? ' (' + why + ')' : ''));
  }
  const j = shParseJsonLoose(text);
  const out = {
    short_description: shStr(shFixCopy(j.short_description), 400),
    description_html: shFixHtml(shCleanHtml(j.description_html)),
    ingredients: shStr(j.ingredients, 4000),
    allergens: shStr(j.allergens, 900),
    nutrition: shNormNutrition(j.nutrition),
    storage: shStr(shFixCopy(j.storage), 600),
    seo_title: shStr(shFixCopy(j.seo_title), 70),
    seo_description: shStr(shFixCopy(j.seo_description), 170),
    tags: (Array.isArray(j.tags) ? j.tags : String(j.tags || '').split(','))
      .map(t => shStr(shFixCopy(t), 40).toLowerCase()).filter(Boolean).filter((t, i, a) => a.indexOf(t) === i).slice(0, 8),
    pack_description: shStr(j.pack_description, 400),
    brand: shStr(j.brand, 80)
  };
  if (!out.short_description || !out.description_html) throw new Error('Gemini returned an incomplete description — please try Generate again');

  // Anything we could not confirm is flagged for a human check before it is trusted
  const isFood = j.is_food !== false;
  const notes = [];
  if (shStr(j.review_note, 400)) notes.push(shStr(j.review_note, 400));
  let review = false;
  if (j.verified !== true) { review = true; if (!notes.length) notes.push('Product could not be fully verified — check the details against the pack.'); }
  if (isFood && !out.ingredients) { review = true; notes.push('Ingredients not found — add them from the pack.'); }
  if (isFood && !out.nutrition) { review = true; notes.push('Nutrition values not found — add them from the pack.'); }
  if (String(j.confidence || '').toLowerCase() === 'low') review = true;
  out.needs_review = review;
  out.review_note = shStr(notes.join(' '), 900);
  return out;
}

// ---- Same picture size for EVERY product ------------------------------------------------------------
// Gemini cannot be trusted to size the pack identically each time, so after it returns the picture we
// measure the pack ourselves and re-place it: every product picture is exactly SH_IMG_CANVAS x SH_IMG_CANVAS
// on pure white, the pack centred, its longest side exactly SH_IMG_FILL of the canvas.
// Needs the 'sharp' package (npm install sharp). Without it pictures are kept as Gemini made them.
const SH_IMG_CANVAS = Math.max(600, Number(process.env.SH_IMAGE_SIZE) || 1200);
const SH_IMG_FILL = Math.min(0.95, Math.max(0.5, Number(process.env.SH_IMAGE_FILL) || 0.85));
let sharpLib = null;
try { sharpLib = require('sharp'); }
catch (e) { console.warn('[shopify] the "sharp" package is not installed, so product pictures are NOT size-normalised. Run: npm install sharp'); }

// Whitens a grey band that floats BELOW the pack with white space between (the "ground shadow" that AI models like to add).
// A shadow that touches the pack is left to the model and the automatic check.
async function shRemoveFloatingShadow(flat) {
  try {
    const meta = await sharpLib(flat).metadata();
    const W = 400, scale = W / meta.width;
    const { data, info } = await sharpLib(flat).resize({ width: W }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const rows = info.height, ch = info.channels;
    const mass = new Array(rows).fill(0), sat = new Array(rows).fill(0);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * ch, r = data[i], g = data[i + 1], b = data[i + 2];
        if ((r + g + b) / 3 < 238) { mass[y]++; const mx = Math.max(r, g, b); sat[y] += mx ? (mx - Math.min(r, g, b)) / mx : 0; }
      }
    }
    const gap = Math.max(4, Math.round(rows * 0.015)), segs = [];
    let cur = null, empty = 0;
    for (let y = 0; y < rows; y++) {
      if (mass[y] >= 2) {
        if (cur && empty >= gap) { segs.push(cur); cur = null; }
        if (!cur) cur = { start: y, end: y, px: 0, sat: 0 };
        cur.end = y; cur.px += mass[y]; cur.sat += sat[y]; empty = 0;
      } else if (cur) empty++;
    }
    if (cur) segs.push(cur);
    if (segs.length < 2) return flat;
    const main = segs.reduce((m, x) => (x.px > m.px ? x : m), segs[0]);
    const overlays = [];
    for (const sg of segs) {
      if (sg === main || sg.start <= main.end) continue;                       // only bands below the pack
      if (sg.px < main.px * 0.15 && sg.sat / sg.px < 0.15) {                   // small and grey = a shadow
        const top = Math.max(0, Math.floor(sg.start / scale) - 3), bottom = Math.min(meta.height, Math.ceil((sg.end + 1) / scale) + 3);
        overlays.push({ input: { create: { width: meta.width, height: bottom - top, channels: 3, background: '#ffffff' } }, top, left: 0 });
      }
    }
    if (!overlays.length) return flat;
    console.log('[shopify] removed a floating shadow below the pack (' + overlays.length + ' band)');
    return await sharpLib(flat).composite(overlays).toBuffer();
  } catch (e) {
    console.error('[shopify] shadow clean-up skipped:', e.message);
    return flat;
  }
}

async function shNormalizePack(buffer, canvasPx) {
  if (!sharpLib) return null;
  const CANVAS = canvasPx || SH_IMG_CANVAS;
  try {
    let flat = await sharpLib(buffer).flatten({ background: '#ffffff' }).toBuffer();
    flat = await shRemoveFloatingShadow(flat);
    const meta = await sharpLib(flat).metadata();
    const { data, info } = await sharpLib(flat).trim({ background: '#ffffff', threshold: 18 }).toBuffer({ resolveWithObject: true });
    const big = Math.max(meta.width, meta.height), found = Math.max(info.width, info.height);
    if (info.width < 50 || info.height < 50 || found < big * 0.5) {   // nothing sensible found (e.g. a white pack on white): leave it alone
      console.warn('[shopify] picture not size-normalised: could not find the pack edges');
      return null;
    }
    const target = Math.round(CANVAS * SH_IMG_FILL);
    const scaled = await sharpLib(data).resize({ width: target, height: target, fit: 'inside', kernel: 'lanczos3' }).toBuffer();
    const out = await sharpLib({ create: { width: CANVAS, height: CANVAS, channels: 3, background: '#ffffff' } })
      .composite([{ input: scaled, gravity: 'centre' }]).jpeg({ quality: 92, mozjpeg: true }).toBuffer();
    return { buffer: out, mime: 'image/jpeg' };
  } catch (e) {
    console.error('[shopify] picture size-normalising failed, keeping the original:', e.message);
    return null;
  }
}

// ---- Picture clean-up with an automatic check --------------------------------------------------------
// 1) Nano Banana Pro tidies the REAL front photo: no price, no MFD / expiry date, no website watermark, no shadow, every word perfect.
// 2) The tidied picture is re-placed at the standard size (shNormalizePack).
// 3) A second, cheap text-model call READS the result and lists anything still wrong.
// 4) If something is wrong the picture is edited ONE more time with exact instructions. Whatever is best after that is the FINAL
//    picture (SH_IMAGE_MAX_TRIES = 2 tries, never more than SH_IMAGE_MAX_REQUESTS = 2 picture requests per product in total,
//    refusals included).
// 5) The Hallan logo (turban + namaste, silver, 5% opacity) is laid over the middle of the final picture.
// Env vars (all optional): SH_IMAGE_MAX_TRIES (2)  SH_IMAGE_MAX_REQUESTS (2)  SH_IMAGE_BUDGET_SEC (240)  SH_IMAGE_CALL_SEC (110)
//   SH_IMAGE_HOLD_FAILED=1 (hold a picture that still has problems back from the website; default: it is used as the final picture)
//   SH_IMAGE_KEEP_SMALL_PRINT=0 (remove all small print instead of keeping it)   SH_IMAGE_SAFE_MODE=1 (second try removes all small print)
//   SH_WATERMARK=off   SH_WATERMARK_SIZE (0.14 = logo height as a fraction of the picture)   SH_WATERMARK_OPACITY (7 = x the built-in 5%)   SH_WATERMARK_GREY (70)   SH_WATERMARK_EMBOSS=off
const SH_IMG_MAX_TRIES = 2;   // at most: 1 edit + 1 correction (the correction only happens when the check finds a real fault). Never more.
const SH_IMG_MAX_REQUESTS = Math.min(6, Math.max(1, Number(process.env.SH_IMAGE_MAX_REQUESTS) || 3));   // 3 = camera photo: step 1 + step 2 + one correction; website photo: edit + one correction
const SH_IMG_BUDGET_MS = Math.max(60, Number(process.env.SH_IMAGE_BUDGET_SEC) || 600) * 1000;
const SH_PIC_NOTE_TAG = 'Picture check: ';
// Only the SHORT prompt exists now (the long prompt was removed).
const shEnvOn = (v, dflt) => { const x = String(v == null ? '' : v).trim().toLowerCase(); return x === '' ? dflt : ['1', 'true', 'yes', 'on'].includes(x); };
// Small print is KEPT when the model can draw it correctly; only a word / line it cannot draw correctly is removed.
const SH_KEEP_SMALL_PRINT = shEnvOn(process.env.SH_IMAGE_KEEP_SMALL_PRINT, true);
// The automatic picture check (a cheap Gemini TEXT call that reads the result). ON by default; SH_IMAGE_CHECK=off switches it off.
const SH_IMG_CHECK_ON = shEnvOn(process.env.SH_IMAGE_CHECK, true);
// A picture that still has a fault after the correction is HELD BACK (not sent to Shopify / the website) until a person looks at it.
const SH_IMG_HOLD_FAILED = shEnvOn(process.env.SH_IMAGE_HOLD_FAILED, true);
// One picture request is never retried on a timeout inside the call: after SH_IMAGE_CALL_SEC (default 110) it is given up.
const SH_IMG_CALL_MS = Math.max(40, Number(process.env.SH_IMAGE_CALL_SEC) || 110) * 1000;

// ---- The three picture instructions (the model is told what to KEEP first, then what to REMOVE, then the output) ----
// ---- The picture instructions. Every one starts with the same BRIEF (brand first, packaging quality, small print NOT required). ----
const SH_PIC_BRIEF = `CRITICAL: BRAND PRESERVATION AND PRODUCT APPEARANCE
Our aim is an attractive, professional e-commerce product photograph. It is NOT a pixel-perfect reproduction of every printed character.

HIGHEST PRIORITY - THE MANUFACTURER'S BRAND
The manufacturer's main brand logo and brand name MUST stay clearly recognisable, correctly positioned and visually accurate. This is the single most important packaging detail. Do not remove, distort, replace or unnecessarily redesign the manufacturer's main brand logo.

PACKAGING QUALITY
The product must look physically clean, complete and professionally presented, like a new, unopened retail product photographed in a studio. Pay particular attention to: all four corners of the packaging; straight, clean packaging edges; no crushed or folded corners; no unnatural bends or deformations; nothing stretched or distorted; no missing sections of the product; no damaged-looking edges; natural, realistic product proportions.

TEXT AND MINOR DETAILS
Exact reproduction of small printed text is NOT required. Small wording, ingredients, nutritional information, batch numbers and other minor printed details may be slightly modified or regenerated if necessary. Manufacturing dates and expiry dates are the exception: they MUST be removed completely (see the task). Do not keep them, do not redraw them, and do not invent a replacement date. However: keep the main manufacturer brand name accurate; keep the main manufacturer logo accurate; keep the overall packaging design recognisable; avoid unnecessary changes to prominent product titles; never replace the product with a completely different-looking package.

VISUAL QUALITY
The finished product must look clean, sharp, straight, undamaged, well lit, properly aligned and professionally photographed, suitable for a commercial food wholesale website.`;
const SH_PIC_OUTPUT_SPEC = `OUTPUT: one sharp, evenly lit SQUARE (1:1) image. The WHOLE pack upright and facing the camera, centred on a pure white background (#FFFFFF), its longest side about 85% of the frame, with NO shadow, reflection, border or frame. Do not add any logo, text, badge or decoration of your own.`;
// Photo copied from the website: already a studio shot, so the job is to remove the shop's watermark and keep the pack looking perfect.
function shEditPromptWebsite(p) {
  return `${SH_PIC_BRIEF}

YOUR TASK
Edit the attached product photo of "${p.title}" (a packaged food product).
REMOVE: the semi-transparent watermark / ghost logo / shop or website logo laid over the picture (usually in the MIDDLE over the flat colour areas, but it can sit in a corner or along an edge; it is NOT part of the pack and NOT the manufacturer's logo). Erase it completely and rebuild the artwork underneath so the area looks like clean, untouched printing.
Also remove, if present: any price label or sticker; any shadow or reflection; and every manufacturing date and expiry date (see DATE REMOVAL below). Erase the date wording and the date itself, then rebuild the printing underneath so that spot looks like clean, untouched packaging. Do not leave a blank patch and do not write a new date.
DATE REMOVAL — remove all of these wherever they appear (printed, stamped, inkjet or on a sticker), including the label words and the numbers next to them:
- Manufacturing date: MFD, MFG, Mfg, Mfg Date, PKD, Packed on, Pack date, Manufactured on, Date of manufacture, DOM.
- Expiry date: EXP, Expiry, Exp Date, Best Before, Best Before End, BBE, Use By, Use-by, BB.
Do not change anything else about the pack.

${SH_PIC_OUTPUT_SPEC}`;
}
// Photo taken in the warehouse, single prompt (used by the manual Generate button).
function shEditPromptCamera(p) {
  return `${SH_PIC_BRIEF}

YOUR TASK
Edit the attached product photo of "${p.title}" (a packaged food product) into a clean e-commerce image of the SAME pack, front view only.
REMOVE and rebuild the area underneath so it looks like clean, untouched printing:
1. Any price label, price sticker, "£" amount or shop offer / promotion label.
2. Any semi-transparent watermark, ghost logo or shop / website logo laid over the picture (often in the middle; it is NOT the manufacturer's logo).
3. Every manufacturing date and every expiry date, wherever it is (printed, stamped, inkjet or on a sticker). Remove the label words and the date numbers, then rebuild that spot as clean untouched packaging. Do not leave a blank patch and do not write a new date. This includes: MFD, MFG, Mfg, Mfg Date, PKD, Packed on, Pack date, Manufactured on, Date of manufacture, DOM; and EXP, Expiry, Exp Date, Best Before, Best Before End, BBE, Use By, Use-by, BB. Also remove any date or batch-code sticker stuck on the pack.
4. Hands, fingers, other objects, the background, every shadow and every reflection.

${SH_PIC_OUTPUT_SPEC}`;
}
// Camera photo, done as TWO shorter tasks one after the other (each step takes the picture the step before made).
function shEditPromptCamera1(p) {
  return `${SH_PIC_BRIEF}

YOUR TASK (STEP 1 OF 2 - do ONLY this)
Edit the attached product photo of "${p.title}" (a packaged food product).
REMOVE, and rebuild the printing underneath so it looks clean and untouched:
1. Any price label, price sticker, "£" amount or shop offer / promotion label.
2. Any semi-transparent watermark, ghost logo or shop / website logo laid over the picture (often in the middle; it is NOT the manufacturer's logo).
3. Every manufacturing date and every expiry date, wherever it is (printed, stamped, inkjet or on a sticker). Remove the label words and the date numbers, then rebuild that spot as clean untouched packaging. Do not leave a blank patch and do not write a new date. This includes: MFD, MFG, Mfg, Mfg Date, PKD, Packed on, Pack date, Manufactured on, Date of manufacture, DOM; and EXP, Expiry, Exp Date, Best Before, Best Before End, BBE, Use By, Use-by, BB. Also remove any date or batch-code sticker stuck on the pack.
Change nothing else: keep the same framing and the whole pack exactly as it is. Do not add anything.`;
}
function shEditPromptCamera2(p) {
  return `${SH_PIC_BRIEF}

YOUR TASK (STEP 2 OF 2 - the printing on the pack is already clean, do not change it)
Edit the attached product photo of "${p.title}" (a packaged food product).
Remove hands, fingers, other objects, the background, every shadow and every reflection. Show the WHOLE pack upright and facing the camera, with all four corners and all edges clean and straight.

${SH_PIC_OUTPUT_SPEC}`;
}
// The ONE correction: works on the picture that was just made (not on the original again) and fixes only what the check found.
function shEditPromptFix(p, fixes) {
  return `${SH_PIC_BRIEF}

YOUR TASK
IMAGE 1 is the ORIGINAL photo of "${p.title}" (reference only: the true brand logo, artwork, colours and shape). IMAGE 2 is a cleaned-up version of it that still has visual problems.
Return a corrected version of IMAGE 2. Fix ONLY these problems:
${(fixes || []).map((f, i) => (i + 1) + '. ' + f).join('\n')}
Change nothing else in IMAGE 2.

${SH_PIC_OUTPUT_SPEC}`;
}

// (kept for reference, no longer used) A short, plain version of the instructions (IMAGE_SAFETY false alarms happen).
function shEditPromptLite(p, fixes) {
  const extra = (fixes && fixes.length) ? '\nAlso fix these problems found in an earlier attempt:\n' + fixes.map((f, i) => (i + 1) + '. ' + f).join('\n') : '';
  return `Edit this product photo of "${p.title}" into a clean e-commerce image of the same pack, front view only.
- Keep the pack exactly as it is: same artwork, colours, shape, brand logo and ALL the text and lines printed on it. Do not remove or shorten any text, barcode or artwork that you can draw correctly; change only what is listed here.
- Remove: any price label or sticker; every manufacturing date (MFD, MFG, PKD, packed on, manufactured on) and every expiry date (EXP, best before, use by), including the words and the numbers, printed or on a sticker; any other date or batch-code sticker; any shadow or reflection; hands, objects and the background. Rebuild each removed spot as clean packaging. Do not write a new date.
- If a word would come out garbled or unreadable, delete that word, and the whole line it belongs to; never invent words.
- ALSO REMOVE EVERY WATERMARK: a faint, ghost-like, semi-transparent logo, icon or symbol drawn over the picture (for example a palm-tree, lamp or hands icon, or a shop / website mark). It is often in the MIDDLE of the pack over the flat colour areas, but may be in a corner or along an edge. It is not part of the pack: erase it completely and rebuild the colours and artwork underneath so the area looks clean and solid. Keep only the manufacturer's own brand logo that is part of the pack design.
- Show the whole pack upright and facing the camera, centred in a square frame on a pure white background (#FFFFFF), longest side about 85% of the frame, with no shadow at all.${extra}
Output one square 1:1 image.`;
}

async function shGeminiImageOnce(prompt, images, label, altPrompts, budget) {
  const imgParts = images.map(im => ({ inlineData: { mimeType: im.mime || 'image/jpeg', data: Buffer.from(im.buffer).toString('base64') } }));
  // Nano Banana Pro only. A further request is made ONLY when the one before returned no picture (a safety refusal or an
  // error), alternating the full and the short wording, and never more than budget.left requests for the whole product.
  const alts = (altPrompts || []).filter(Boolean);
  const cycle = [prompt].concat(alts);
  const t00 = Date.now();
  const tag = (budget && budget.tag) || label;
  let lastWhy = '', lastErr = null, asked = 0, withSize = !!GEMINI_IMAGE_REQUEST_SIZE, i = 0;
  while (budget.left > 0) {
    const model = (i >= cycle.length && GEMINI_IMAGE_FALLBACK && budget.left === 1) ? GEMINI_IMAGE_FALLBACK : GEMINI_IMAGE_MODEL;
    if (asked > 0 && Date.now() - t00 > SH_IMG_BUDGET_MS) { console.warn('[shopify] picture request stopped: time used up'); break; }
    const imageConfig = { aspectRatio: '1:1' };
    if (withSize) imageConfig.imageSize = GEMINI_IMAGE_REQUEST_SIZE;
    const body = { contents: [{ role: 'user', parts: [{ text: cycle[i % cycle.length] }].concat(imgParts) }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig } };
    const promptKind = (budget.kinds && budget.kinds[i % cycle.length]) || ((i % cycle.length) === 0 ? 'FULL (long) prompt' : 'SHORT (lite) prompt');
    const tReq = Date.now();
    console.log('[shopify][PICLOG] ' + tag + ' >> REQUEST to Gemini: model=' + model + ' | ' + promptKind + ' (' + String(cycle[i % cycle.length]).length + ' chars) | input images=' + images.length + ' | size=' + (withSize ? GEMINI_IMAGE_REQUEST_SIZE : 'default') + ' | requests left in budget=' + budget.left);
    let data;
    try {
      data = await shGeminiCall(model, body, label, SH_IMG_CALL_MS, 1);
      budget.left--; asked++; i++;
    } catch (e) {
      lastErr = e;
      console.error('[shopify][PICLOG] ' + tag + ' << ERROR from Gemini after ' + Math.round((Date.now() - tReq) / 1000) + 's: model=' + model + ' | ' + promptKind + ' | ' + String(e.message).slice(0, 300));
      if (withSize && /imageSize|image_size|image size/i.test(e.message)) { withSize = false; continue; }   // this model does not take a size: ask without it (not counted)
      budget.left--; asked++; i++;
      console.error('[shopify] picture model ' + model + ' failed:', e.message);
      if (/\((400|401|403|404)\)|429|quota/i.test(e.message)) break;                                         // asking again cannot help
      continue;
    }
    const cand = data && data.candidates && data.candidates[0];
    const rp = (cand && cand.content && cand.content.parts) || [];
    for (const part of rp) {
      const inl = part.inlineData || part.inline_data;
      if (inl && inl.data) {
        const buffer = Buffer.from(inl.data, 'base64');
        if (buffer.length > 2000) {
          console.log('[shopify][PICLOG] ' + tag + ' << PICTURE RECEIVED in ' + Math.round((Date.now() - tReq) / 1000) + 's: model=' + model + ' | ' + promptKind + ' | ' + Math.round(buffer.length / 1024) + ' KB | finishReason=' + ((cand && cand.finishReason) || '-'));
          return { buffer, mime: inl.mimeType || inl.mime_type || 'image/png', model, promptKind, requestsUsed: asked };
        }
      }
    }
    const sayText = rp.filter(x => x && x.text).map(x => x.text).join(' ').replace(/\s+/g, ' ').slice(0, 300);
    console.error('[shopify][PICLOG] ' + tag + ' << NO PICTURE after ' + Math.round((Date.now() - tReq) / 1000) + 's: model=' + model + ' | ' + promptKind + ' | finishReason=' + ((cand && cand.finishReason) || '-') + ' | blockReason=' + ((data && data.promptFeedback && data.promptFeedback.blockReason) || '-') + (sayText ? ' | model said: ' + sayText : ''));
    lastWhy = (cand && cand.finishReason) || (data && data.promptFeedback && data.promptFeedback.blockReason) || 'no image in the reply';
    console.error('[shopify] gemini photo edit', model, 'request ' + asked + ' gave no image:', lastWhy);
    // A safety refusal is the same every time: asking the same model again only wastes a request. Go on only if a DIFFERENT model is still to try.
    if (/SAFETY|PROHIBITED|BLOCK|RECITATION/i.test(lastWhy) && (!GEMINI_IMAGE_FALLBACK || model === GEMINI_IMAGE_FALLBACK)) {
      console.warn('[shopify][PICLOG] ' + tag + ' -- refused (' + lastWhy + ') and no other model left to try, so no second request is made');
      break;
    }
    await shSleep(1200);
  }
  const blocked = /SAFETY|PROHIBITED|BLOCK|RECITATION/i.test(lastWhy);
  throw new Error(blocked
    ? GEMINI_IMAGE_MODEL + ' refused to edit this photo (' + lastWhy + ') after ' + asked + ' request' + (asked === 1 ? '' : 's')
    : 'Gemini could not tidy the photo (' + (lastWhy || (lastErr && lastErr.message) || 'no request left') + ')');
}

// Zoomed crops of the pack (needs sharp) so the checker can read tiny print that the full picture hides.
async function shQaTiles(buffer) {
  if (!sharpLib) return [];
  try {
    const flat = await sharpLib(buffer).flatten({ background: '#ffffff' }).toBuffer();
    const t = await sharpLib(flat).trim({ background: '#ffffff', threshold: 18 }).toBuffer({ resolveWithObject: true });
    const w = t.info.width, h = t.info.height;
    if (w < 200 || h < 200) return [];
    const cols = 2, rows = h > w * 1.3 ? 3 : 2;
    const tw = Math.min(w, Math.round(w / cols * 1.2)), th = Math.min(h, Math.round(h / rows * 1.2));
    const names = rows === 3 ? ['top', 'middle', 'bottom'] : ['top', 'bottom'], sides = ['left', 'right'];
    const out = [];
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      const left = Math.round((w - tw) * c / (cols - 1)), top = Math.round((h - th) * r / (rows - 1));
      const buf = await sharpLib(t.data).extract({ left, top, width: tw, height: th })
        .resize({ width: 1024, height: 1024, fit: 'inside', kernel: 'lanczos3' }).jpeg({ quality: 92 }).toBuffer();
      out.push({ label: names[r] + '-' + sides[c], buffer: buf, mime: 'image/jpeg' });
    }
    return out;
  } catch (e) {
    console.error('[shopify] zoom crops for the check skipped:', e.message);
    return [];
  }
}

// Second Gemini call: LOOK at the tidied picture and report significant visual defects only (brand first). Small printed text is ignored.
async function shCheckPicture(original, edited, title) {
  const tiles = await shQaTiles(edited.buffer);
  const prompt = `You are a quality inspector for e-commerce product pictures for a commercial food wholesale website. Product: "${title}".
IMAGE 1 is the ORIGINAL photo (reference). IMAGE 2 is the EDITED picture that will be published.${tiles.length ? ' After them come ' + tiles.length + ' ZOOMED CROPS of IMAGE 2 (labelled) so you can see the corners, edges and any faint overlay.' : ''}

The goal is a beautiful, clean, professional product image with the CORRECT MANUFACTURER'S BRAND IDENTITY. It is NOT a pixel-perfect copy of every printed character.
Small printed text (small wording, ingredients, nutrition tables, batch codes, barcodes) may differ from the original: IGNORE it completely. Never report garbled, blurry, misspelt or changed small text. Never reject an otherwise excellent picture because small printed text differs.
Manufacturing dates and expiry dates are NOT ignored. If a manufacturing date (MFD, MFG, PKD, packed on, manufactured on, DOM) or an expiry date (EXP, best before, use by, BBE) is still readable on IMAGE 2 — printed, stamped, inkjet or on a sticker — report it.

Judge IMAGE 2 against these priorities. Answer true ONLY for a clear, significant, easily visible defect. If you are in doubt, answer false.
1. brand_logo_not_recognisable: the manufacturer's MAIN logo or brand name is missing, replaced, distorted, misspelt or no longer clearly recognisable compared with IMAGE 1.
2. product_incomplete: part of the product is missing, cut off or hidden.
3. corners_or_edges_damaged: any of the four corners or the edges look crushed, folded, torn, wavy, ragged or damaged.
4. proportions_unnatural: the product looks stretched, squashed or unrealistic compared with IMAGE 1.
5. distorted_or_deformed: obvious distortion, unnatural bends or warping of the pack, or the pack now looks like a completely different package.
6. background_not_pure_white: the background is not plain pure white, or has a frame, border or smudge.
7. watermark_or_shop_branding_visible: a semi-transparent logo, watermark or shop / website logo is still laid over the picture (these can be very faint: look at the MIDDLE of the pack and the big flat colour areas), or an added shop price label / offer sticker is still visible (price_or_offer_visible).
8. shadow_or_reflection_visible: a distracting shadow or reflection remains.
9. not_centred_or_not_front_facing: the pack is clearly off-centre, tilted or not facing the camera.
10. unprofessional_overall: hands, fingers, other objects or more than one pack are visible, or the picture otherwise looks unprofessional.
11. mfd_or_expiry_date_visible: a manufacturing date or an expiry date is still readable (the words, the date, or both), printed on the pack or on a sticker. Examples: MFD, MFG, PKD, packed on, manufactured on, DOM, EXP, best before, use by, BBE.

Reply with ONE JSON object only, no markdown fences, exactly these keys:
{"brand_logo_not_recognisable": false, "brand_details": "",
 "product_incomplete": false, "incomplete_details": "",
 "corners_or_edges_damaged": false, "corner_details": "",
 "proportions_unnatural": false,
 "distorted_or_deformed": false, "distortion_details": "",
 "background_not_pure_white": false,
 "watermark_or_shop_branding_visible": false, "watermark_details": "",
 "price_or_offer_visible": false, "price_details": "",
 "shadow_or_reflection_visible": false, "shadow_details": "",
 "not_centred_or_not_front_facing": false,
 "unprofessional_overall": false, "unprofessional_details": "",
 "mfd_or_expiry_date_visible": false, "date_details": "",
 "summary": "one short sentence"}`;
  const inline = im => ({ inlineData: { mimeType: im.mime || 'image/jpeg', data: Buffer.from(im.buffer).toString('base64') } });
  const parts = [{ text: prompt }, { text: 'IMAGE 1 (ORIGINAL):' }, inline(original), { text: 'IMAGE 2 (EDITED, to be checked):' }, inline(edited)];
  tiles.forEach(t => { parts.push({ text: 'ZOOMED CROP of IMAGE 2, ' + t.label + ' part of the pack:' }); parts.push(inline(t)); });
  const body = { contents: [{ role: 'user', parts }], generationConfig: { temperature: 0, maxOutputTokens: 4096, responseMimeType: 'application/json' } };
  const data = await shGeminiCall(GEMINI_TEXT_MODEL, body, 'Checking the picture', 90000, 2);
  const text = shGeminiText(data);
  if (!text) throw new Error('the checker returned nothing');
  const j = shParseJsonLoose(text);
  const yes = v => v === true || String(v).toLowerCase() === 'true';
  const d = (v, n) => (v ? ' (' + shStr(v, n || 120) + ')' : '');
  const issues = [], fixes = [];
  if (yes(j.brand_logo_not_recognisable)) { issues.push('the manufacturer\'s main logo / brand name is not clearly recognisable' + d(j.brand_details)); fixes.push('Restore the manufacturer\'s main brand logo and brand name exactly as in IMAGE 1: same position, shape, colours and spelling, clear and sharp.'); }
  if (yes(j.product_incomplete)) { issues.push('part of the product is missing or cut off' + d(j.incomplete_details)); fixes.push('Show the COMPLETE pack inside the frame with equal white margins; nothing may be missing or cut off.'); }
  if (yes(j.corners_or_edges_damaged)) { issues.push('packaging corners / edges look damaged' + d(j.corner_details)); fixes.push('Make all four corners and all edges of the pack clean, straight and undamaged, like a new unopened retail pack (no crushed, folded, torn or wavy edges).'); }
  if (yes(j.proportions_unnatural)) { issues.push('the product proportions look unnatural'); fixes.push('Restore natural, realistic proportions exactly like the pack in IMAGE 1 (not stretched or squashed).'); }
  if (yes(j.distorted_or_deformed)) { issues.push('the pack looks distorted or deformed' + d(j.distortion_details)); fixes.push('Remove the distortion: the pack must be straight and undeformed, and must still look like the pack in IMAGE 1.'); }
  if (yes(j.background_not_pure_white)) { issues.push('the background is not pure white'); fixes.push('Make the whole background pure white (#FFFFFF), seamless, with no frame, border or smudge.'); }
  if (yes(j.watermark_or_shop_branding_visible)) { issues.push('a watermark / shop logo is still visible' + d(j.watermark_details)); fixes.push('Remove the semi-transparent logo / watermark / shop branding laid over the picture' + d(j.watermark_details) + ' and rebuild the pack artwork underneath cleanly.'); }
  if (yes(j.price_or_offer_visible)) { issues.push('a price / offer label is still visible' + d(j.price_details)); fixes.push('Remove every price, price sticker and shop offer label' + d(j.price_details) + ' and rebuild the pack underneath cleanly.'); }
  if (yes(j.shadow_or_reflection_visible)) { issues.push('a shadow / reflection is visible' + d(j.shadow_details)); fixes.push('Remove every shadow and reflection: the pack is a flat-on cut-out on pure white.'); }
  if (yes(j.not_centred_or_not_front_facing)) { issues.push('the pack is not centred / front-facing'); fixes.push('Centre the pack and make it face the camera straight on, upright, with no tilt or perspective.'); }
  if (yes(j.unprofessional_overall)) { issues.push('the picture does not look professional' + d(j.unprofessional_details)); fixes.push('Remove hands, fingers and other objects, show exactly ONE pack, and make the picture look like a clean professional studio product photo' + d(j.unprofessional_details) + '.'); }
  if (yes(j.mfd_or_expiry_date_visible)) { issues.push('a manufacturing or expiry date is still visible' + d(j.date_details)); fixes.push('Remove every manufacturing date (MFD, MFG, PKD, packed on, manufactured on) and every expiry date (EXP, best before, use by)' + d(j.date_details) + ', including the words and the numbers, and rebuild that spot as clean untouched packaging. Do not write a new date.'); }
  return { ok: issues.length === 0, issues, fixes, textFault: false, summary: shStr(j.summary, 200) };
}

// Measures the final picture itself (needs sharp): exact size, white corners, pack size and centring.
async function shCheckLayout(buffer) {
  if (!sharpLib) return { ok: true, skipped: true, issues: [] };
  const issues = [];
  try {
    const meta = await sharpLib(buffer).metadata();
    if (meta.width !== SH_IMG_CANVAS || meta.height !== SH_IMG_CANVAS) issues.push('picture size is ' + meta.width + 'x' + meta.height + ', not ' + SH_IMG_CANVAS + 'x' + SH_IMG_CANVAS);
    const { data, info } = await sharpLib(buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const lum = (x, y) => { const i = (y * info.width + x) * info.channels; return (data[i] + data[i + 1] + data[i + 2]) / 3; };
    const m = 3, w = info.width - 1 - m, h = info.height - 1 - m;
    if ([lum(m, m), lum(w, m), lum(m, h), lum(w, h)].some(v => v < 245)) issues.push('the picture corners are not pure white');
    const t = await sharpLib(buffer).trim({ background: '#ffffff', threshold: 18 }).toBuffer({ resolveWithObject: true });
    const bw = t.info.width, bh = t.info.height;
    const fill = Math.max(bw, bh) / SH_IMG_CANVAS;
    if (Math.abs(fill - SH_IMG_FILL) > 0.03) issues.push('the pack fills ' + Math.round(fill * 100) + '% of the frame instead of ' + Math.round(SH_IMG_FILL * 100) + '%');
    if (typeof t.info.trimOffsetLeft === 'number' && typeof t.info.trimOffsetTop === 'number') {
      const cx = (-t.info.trimOffsetLeft + bw / 2) / SH_IMG_CANVAS, cy = (-t.info.trimOffsetTop + bh / 2) / SH_IMG_CANVAS;
      if (Math.abs(cx - 0.5) > 0.02 || Math.abs(cy - 0.5) > 0.02) issues.push('the pack is not centred in the frame');
    }
  } catch (e) {
    console.error('[shopify] layout check could not run:', e.message);
    return { ok: true, skipped: true, issues: [] };
  }
  return { ok: issues.length === 0, issues };
}

// ---- The Hallan logo (turban + namaste, silver, 5% opacity), laid over the middle of every tidied picture -----------------
// Embedded here (a lossless 27 KB PNG, only the cropped logo) so nothing extra has to be uploaded next to server.js.
const SH_WATERMARK_ON = shEnvOn(process.env.SH_WATERMARK, true);
const SH_WATERMARK_SIZE = Math.min(1, Math.max(0.04, Number(process.env.SH_WATERMARK_SIZE) || 0.22));   // logo height as a fraction of the picture (was 0.14)
const SH_WATERMARK_OPACITY = Math.min(19, Math.max(0.1, Number(process.env.SH_WATERMARK_OPACITY) || 7));   // x the built-in ~5% opacity (7 = about 35%)
const SH_WATERMARK_GREY = (() => { const v = (process.env.SH_WATERMARK_GREY || '').trim(); const n = Number(v); return v !== '' && Number.isFinite(n) ? Math.min(255, Math.max(0, n)) : 70; })();   // 0 black .. 255 white
const SH_WATERMARK_EMBOSS = shEnvOn(process.env.SH_WATERMARK_EMBOSS, true);   // a light copy 2-3 px behind the dark one, so the symbol shows on dark AND light packs
let shLogoRaw = null;
async function shLogoLayer(heightPx, mult, grey) {
  if (!shLogoRaw) {
    const { data, info } = await sharpLib(Buffer.from(SH_WATERMARK_B64, 'base64')).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    shLogoRaw = { data, width: info.width, height: info.height };
  }
  const out = Buffer.from(shLogoRaw.data);
  for (let i = 0; i < out.length; i += 4) { const al = Math.min(255, Math.round(out[i + 3] * mult)); out[i] = grey; out[i + 1] = grey; out[i + 2] = grey; out[i + 3] = al; }
  return sharpLib(out, { raw: { width: shLogoRaw.width, height: shLogoRaw.height, channels: 4 } })
    .resize({ height: heightPx, fit: 'inside', kernel: 'lanczos3' }).png().toBuffer();
}
const SH_WATERMARK_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAocAAASXCAMAAACkzCVxAAADAFBMVEXAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMBw5kZ8AAAADnRSTlMAAQIDBAUGBwgJCgsMDRK8QVgAAGV2SURBVHja7V2JgqS4jkxzH+L/f7eKM4EEWzY+ZCzvvpme6u6qBAIdoZD0+fB59xHbufwq3yA+7jH4OaEvm444AJJvEx93+Nv9R15UddO0Xdf1y+m6tqnrqsizg4XkG8fHsiteEFjWzT/4AIbfA//nH5HtPxyzzVXzveNjF4p59Y/ASwCOGDwCsu+auhAMRT7WDOH0r7xu/43g1+zB8qtBgsoRjCVjkY+NqPD/ZGXT7SEICxBhgFvruP4G9O1iF/lm8nloCGfrNuNuD0TlgcUuNgXDkM+WMuiwe9MfHEG498STFcRB8OjBoWsKfgZ8TE5WrZZw9cPrvwaNs9nONVjkk6QJXH+d5Xkxn/xrEy8N5PQlUf6DcB8I/uTEsnz5DMP59H3FDyVdtqWsmrbd+OaJcu7apioXju+cQcz+uAP4emBY/wewhYkn+P184QeH/z93aPh5pGUHFwj+I/BIOR9+PTLOZS4O8eNnMoWwT3l/DN8+SJyQ+f3TP39nB8NhaDJ+OMmRLVXbbVg5n6/VmhjnagbjBMPRFO7/jiTsO3HX14Ti9xt1nDSndv7B1O8xeKZczuTLxDhnqyk8koRw7W5/I0JphDhAycYwLVN4JFtg2LPOPxj8GrCRcW73pvDoxPWy5B/T2eQf5rJTAmI5gXCF4DmZuCOiv/nwxW/DMyBOxpAhmBQKq25n5S6hs2cCLyO54WQJr1KcmyLetYf+jwxzfjQpnQmFO1RcJcprgnEBqwWF39LJsM9nZPZQ/ls1R4YpnUOOsY8Ph+E2RYFLi7jh7lpYo+Og//9syY8mofSkaOHSEy+YHG4yZYVGAZBShnsL2XOCkhJR06gKvwBHWyl1rnDHzVz9Jbhgurfv37JPjtrAXZ27P/oRdb9luysQDByo0rbtQapU2UxYbNgSRg3CW2xeueSyu6GbdbgWQId+gGIMp59dMQwjReD2qywvyno8YxdcVWQ7CAqsSz6QgLAWgw/5NKAgppkqbzDkJxoxDLOiqttu6onbctdRJNPUVbkVgjcsVr0k3NPnngH0c+I7+SsnyhEnHFtP3FUZeKy9rT2Z08nqndL0Ioa75BKNCJjrvwXDvSFmAXaUxMtn6wWRShJmMC7SlTkyPOgEjRCmyrRNrCo75TjPKMM/Vi6u7Nzy35PIXtSwywl+hFg/XCAYGUEFDOHmiwzDKE/R9LAH4SyUGe7GJoz/bLtTWnBLT8P1L29CwQsBBMLInn50zY80QpdcNr2OA/wty8GFMNWMfbmqyEgiwZtvyA0AEZ5Vhz/Ikgq4qI2caxi3WAENdAJgHLO8Zapl3jBSFOrWec8pyV1/iCYsH9E122fpGYbR8TSNqooLA6LOuxlDsJB6POBx5i8wYxMbaz0Whn88rGYRTS0PvCG57cNwfhc4R4ksP8nbqyQXLDpKp176hgdirxzZGUtyYAtt8NSZGpHVV+8Ne+W4IsN2yZFROj+bGFTX5Z6U/Fqejx2dMdxmx4TCIYag1ow6WfgamTE8POagQJRGpDoaRuAkJaqT9ZYAGCS2lOGQk5SYEuXqdj5WgAPWADrJGzg6jOfUxzELA9GjP8Oh54nsUSUpKOWAX9tnBYc1t4hGFR92bsyX74DwJ1nmASKx5ss2gQChM5WOn2xsyUoFwdBy9T3BRpQALMKO75Q9hVwZbKK8FxwexkfeuPDNvrRe16fl5xolFhsrXhjs4BAe/CDgbDlqINbm3vA8rtUCXsEYyfM0GygYhzETiRbqwRAyLNwU4YzCeLMVsBHrgTGKbWFxhCGzNhGfojcCzyN3jlySB3o45GbRuCntXuNRm2e/h2kO3wZ9ANzQQ8z3Z8lXChbRjkTxPKDzVoNrEHEyDtN0zaAPRbjLt5+ykMD28G2uGSyYPVc5ipRCZBwmEyOqwGFSNbFUaWF7GD2d/e+awY7Jky7bAYe8zfg9OF9OikeU7Bcz2Rj/C1+jpT3Aqq93ANFCrmDcAQrHlNrQ0XPL6BtO7U70f1PFU49A1GwMqLi+/ILT2k6OpX9FMjgWTEcX8yiHV6QrnSXKBtS+V4pD1Xe6/XvcvPyKk/WDjQP2VlTovge8MeUVp/ChvAZbLp4F2ZyrDBj36r/5ih2zhfDsao2iZM+noxDRYg9egOY/nn1oA4VX6zzlS2dtn1xLAgZfGddTgIGd2XVcUrEMyAvweYFi7dubXm7mM8ZhzwAyQtz6yyzPi7KsxjWzTTuf/180//9dlWVR5Jm4+FsOPpLCM8MtJ02lnzRnKtvsyY/4q5u26yVVL+jbcensPxyDe2YAj6AyONw6agTBqun3SxWliz6Heevsd+2smzveOshJvJzJWHeMQ6zrWzBYNR3cAHBds7g721Zu6Lu6LLJlH7cLNtt3/56+YELyF7l3FI/ErKi+2z31z/gXu+M6bqsHOeUBbLpjS0CGMUDko8hKZkNY1t0Xg7cuedlnfP7lbrssdE1ViN239mgQwQMOwezb8MgvxBMeDeFJz3QJwhV8W7PvzksP+72z7WIWrQKxpRLumVhIZhDlEeEIwqMh3Jk3GC7BiHHRw3+4mH2sRou5bjjoA4/YH8qibBkMs2LyxofF7Qcm7ovN4WT3ZvP43W98CUWrVlGruge2khNLRCMnKvfP9d8SDkcQwk+dbIPhhsXNVA7b5u3hMoyEyUHn9h5A+Si28+So7w6XmC9ykykxWda9r8E9wDne/4XmSt5sweLylTVu3Pvu5Ut9M/nn595ZfARYNFMacw1tjFvi5oDrzKSBLwbhtph6w8DtpnDAZYa6JSwTKDtbRrEZ4j0NNwf8BPxlt/e52GXZV9NfduveD3sZYV0Xv1jGZqJynj6Iwm7M5lU00TEOT2W7eaXnYWsTamYWSDqITtU+OFnV/1+2Zf4YiaKnXMiTNusPPePwkJs0YLIQCWcm4VYWOEWKk3sWzxyzR7iBRRz+/y7jcONp/lH4je5M5mJp/u4uSpzdc537ccwmRKBrtDIO1+SkbM9hnI1nePENf+mfddbqv0189DK54qq1ghGzwziciZqi2zJksP84QTYHYUcxDvCoibIj4oMNvi3jcPLI7a59wyIxdsLhcRYRfMsyKw77Z928tUFoBo6X2iPbYD5pE4jTxefNXoXg5I2H36ewKRb3dcHevNQqziUV8LA2HBHH4H64SB6HWfWtvLlmLo5DsWCvBlhwCMZ7bQS6cc8rnwOYudrJ43ANDP3LUq6qgjAvcjAOlQTcqg2D0Te47T+p8zazS3ZXKhh0xsbMQHxS4up9ammswjlpHI4u2e/TAqmZmnD4pOTfXoeifjL/J8YzWRxuXI3f117+REa33D/pYGmG4ayQdHgF8MhhH06qdb0xP6k3pVZgNwbDt7DyrJe39nEZLrYLJDuMczSGp7sDfrzybX1vfiCPHkd5+CmE48PzR2sSTZdnssb3wwK4y5PnX/Vd9exx5CArID4ybyZNoiArVh/uQqINe3k7OKcLZd7o9zfGsQ/Pm5szcMk8gWYKJN8hsM/Y0lwaIIp+LQSAV+/zYxjWf3ez/vBxcSuD4B728rdUHyvJiV9TghI4lt95576rrXVLZWFgCE9vTop9o3l3EaTZZrIB5bEAuqUlwFK2KGh00195ZpCRVqkt2ZuX0sGgErra8diX8RTsRy+tYZE10iKrWnD2ctmNkfcfJ7mVAaL6URn49MtnO/hxMJ8zn0fxREHXpJqmZM1B7QK+b/iSGc+yaycTtIU/KOoUsuVl9j4x9jDv9sUTCGAI/kFYOh7JuTDaTR+NOUxtHmzeY9I7cBUkTYZQfD4eSlhiChU78PHGWZCtpzX+sICdFuU2PnQkDBgNobCdlci9swWjaDWGhn09BZJlD8sACeOaMXdzS6h/75PVfeD0GXawW7O0hFkbUe8SVq+FZeiqbE1L/NNUH1H1dGJCuLSHWXIw/Lk54MhArARN35RhQ/B/7IsyOJEj/fkJFVNEi9mYaXndEvR17ogj1ALi2EDVAg0cXmmcymSy5aw9yY7cd0P9g7Cwnpbsv9NhiZr8R4y/6QyJoP+KHjt005FiZ92hi/2uRcQesb1YQuHGvmVZXlZV3bRN09TjvqoM9YOKlkiZBQ5PIh1zmHVI9/t0tMGytbDd8hLLRvAfgnlZt+dlajBO2latCBp/p+jAzIA9MYVwIc7Zh+f9Jzlr6KGivCbH9o3gF4FX69OgKTHisbLT9aWWVUm/rG0qEoes8+dxZlm/1bxkROC4Ta2/L4uvcGxLtYMWzRB2seMZiG0i5nAPQzA0crjT15mtqvGafWTbDqHhfvDJfg1Bo1iFMereOhQQLXTj78pXu5FScHBMkMjK23Ns6Mwd13bG/h8c8bJT8jCkG867lL+dr+swT1XuXIPdF1Az2jzgMJFSih998pIdP/XHXxImK/5jwTMCVxQeOtmvbGSn8s9F78Yj4F9b2Lxy2vS1zTvb2txB84/B8rBaV2VbftvgRnhKV2GI/yjRZMAr2IDgAYaJ6F+F+40ic3r8yBBuf3lyxf1x3899J839Brs5UszvV2H8/8SyD6Z92F1QGrmyqL34Y0s5ST6LtA6rz76//sUISMeGjT6vkLGJPmmELVnZ5DbzNSWyZbR6OuxeIaMpLWUmY1q8bdaFHb9xWrgCd2nyxdenP93kssQ56PqpaXePSAuGThTWtaqAgbODU07SKas5Er7mjsWZ1wPJ4sQq3GCpx4PN4jmlK/cyZaR2AocVg/ezufe7xVFLXc6bTRvJ0y5sboaU0dbnGfWTwU6jGaBwhkIYH6356OCNnPmuNL0f3XugZuBMLl9h93cxeX2PxLzz4X/PSfKc6RdJENg5PHqNJblJaSUiLL5JidT16vu7EwrlSNTgV83m2O84692VTntiUoBh1jtJTqDNH6cm/4aw6uCKorbAn/wCcTY+9y9P85PTHrda9l1b19WkLsvEqDnL8mJWnXU9DKYo7tOwhqvExnZu8riAPLLUX0MI99tH4JaYuZcNnRff7/c9d/ltle8m8xkH4ZXFb2VG7PnOoqybDhA2EQ7X2qdRVRZ2F2/OT+bpiMwxNd4bQjDe2XKr1521OADHxthlLcvtx6/PhOSEwNtEW6xng5L4h2ODso6LcUgEhhtjYxGMc4YsTNC3euO6/w3cwWTOzn3r9b4bEY7rTPuhlgMRvqJasUOc5MLEoaY+SoNw/VhtIjt77DM23bMS8r83btUzxmzu89upcb52N1fFiDsM6rOhYvbUVduDvLKcSreydcZmSk4eeWMs+fdQA/NrKA/hYnPrakfw9PU6idFwrdr2N7PjGInjh0rFJ4+pstXn3T7gW6fceLA35A704sZz8izUUHqUhu0QnH3t4uEzNQ8TvXhyFLuKwyZ7AsItN/ZWs5Xh8N4xf4SDGXiiqPsTL9UlM1BJ1Bazk7lyYlQ4XvMSs5wYjGzlhRBir9qBoVCZQnuPYXPR7dc9QULLKUoStnC0hBdNdR5kffAjk919iiDCgn+zOLer1gnNOMztPfI2MwxkZksI4BSIgPvS4TO0AYAwG8asrEf6MhEg2hR3GkQysz/OVneMVsi4N5PK8NDpQ0nvWOkDgLn8acgTdiTAd6lTbNNe+O7xxbMUHPaa6sK1ZLKA8FooA/YcMuCbnOBrlPuMMRJLcAjGWd1/ZgLkLOHOGHYlW8OoCOzGpIacLZnJr/iTAA4HqRSWj/3g8PlT7wwe2LTW/pKtdjrWCd180z8mTARnITrM4ePHbpIkj/5YSs8E2ii5bZG04pDnekuWzWJYsYmIGHYXweHTeQM60q7lQVT9prCS0IRuoka4B+MqJ7Mya2JsKawm+fX39F3b1FWVZ/tyIKPSRllZNzAUmynEiQO9WMHjbzfZYyv4D8FVsHDSeq9tA01dZmwY1xexesrVaGq7RDZN5gjXASxbdj/zNKVZBUPszGDTywz696ujgDtjLP575YePtdLzKzNLM5Bd67kod83FC2Nnda808N9WrBmMVS626QJJotKcsgEDl7wnrGmQhCdTOPI0TyZNrEucYT+PRobD7+0YFd1CCJGgpxZPBiqBdpa8cYWHDJnKKH5Y5ytpA2HrM1nkMTiFxrH1dcZtV2UPBbWRnkedAFpFvDU38ahu1bOK/SPKepQK7a4PcYk3f2aEYnpe+QEgWp3HJopu151+3wQfyhKa9XNtlnMF4Q6HiGL3Rfl7OslVEp+obLSMYdkNw3EiYXB+5pAgPzKFIwgPIxdN1hodlLfz9IuUCik+KENR7ilrbxtL0T+ifzKCbGrwlwyDh+uQEH5Ig8PsULA8s5k4ZdMbPl/ArR4Tu8KJr2KJ3uCYYWsq1EtOxJodd0oxmeLS4WwRv3+gSwSJxrmyRvU/q79GEHwAET3HdgaJ+cSTfxAeWgpPgxgVff/wwxptTTG7xQDN++NEYZwro6ZAzjdwVRZedKmr6rw+vPYD1/edt3NiXkCZj/x46f0OzdPfT0GBa9iRgjeGeTfI5/YHQ+CUm5hv85u3g18l/8PTPtfzX+9ez2qbeWW8yrDoDo9KsuwLnBo9aVRoBMIW9h3O559leSVr9XZOW2fC83Zza2wxueguRrZ6pwrv1uqZTGM8RhonL4qewn2b1txlM93LcTh7ZT1kADaemja4g0Lb4p+vWWZ0mw7mmoLC87zY/ffW2gGJotfh3Qt7zNRe2Owtbw9dyH6RqGCQ1wRZh/4U+6Dw6GNPoSGACZV+HSauYK9fbRA1G/TGG4I0hlkD2LDII0KXwbSmxTtRtICV7Ghf1+Vf2nYRvXpz1NwZpXO7kBuMssb9YhFTV21avFskkxrkpcmF3Yxf/Mfhi+1hoRWswKx2VVMIogZ70ZzdXGXVDujPIKt6H5f0C8MlJ3/zpC9d6hDH1hig0JNHNtcxSPyxLg7vm2PhwsGv5rB/seBBVPh3d7x7qOKXvt3wlTIbmMJlBOEmKXT/aWFPsu/YyTfzNt9GUcwtxm1zK3t7wLH6gOvccGh12QEASNYn2B4Ov9E/+/mLL06XNVSHMOBmXU0lPHLueNCfTbMJWxuluh/A5eu2Dtd5fZKCrithgA0Hx0JA9j83cZlOYlw1hSY6Hqv5FbyYxc40+uZReo+KWrfJXOswlHQtVCGAtwDifkP0q0mbEn97FBUUsbrkweucJIxDXvbJa6tVsmW7vR8GFOQ4/I+J3gtDjYblAmNcgVRk+J3HYFQ/7sOGFaBlBhIpLCNIw4kxBGIOucnNcpNi03MNQCLG1UuVD6Zz9x9EsYwuLCNexrKX8hreQQhmplCsVOFh22Pw6zEb8fzzVZo4xHI2oBZH5S2lhvilCdlsXUbR9juFC4lrMqmjiKwoy6ppp9PU4wZyqp49t+KTx5eshoEWCmHNTTQd8ro4SEujBo4H1nbIFTSruRN53XZ9f94/1PdtU2VxmkPUftW8H2gNBzGcgTCq/E9yreBWHls8+F5D08E+qliM+ioZh2mcGCEQCiSFXaisiuWNkM+LEI3Zfc6b3mOZEW9pNfYsrwPGVN+1b/K4zCGCu65ozY0D/clES2pCJMU6wRDdfrFoxNXxw2wtZyhSMIwYc6h0CfY2oAXMTeauO3rzQEelV/bQmh9f00Po25PYGHnnTgFdTxZ0jOGy3kQ3N9lSk81WDEFnJP/G5sh5LbMphP3eK5liYhs3MS0kFqTNIag1XlSM4XRXuzIzMoXdQeU3UAGhjk+uupW4xShINz5q/GUfdoKTQGQXSpdASXHdGtE023rnYddMCMFepRMukcL38U1CzdFZsQrHuXZtHjJOLFTvpio0zDogUTgZpqkg2ssypqiwH/bj3SDkNfyiskH55LL/Ha6NAuPuNOFIRWWyrGILShiIoNAsNxkTZNjF7euvSAyOHz9BiUFhdixjgZJsguM1L26gL0maQ1CwhqNXp2ILdcnCefL5aAo9zb4zoERhCYqE4kJmybH21KrdWMWVyIEuo2gOQfGpij48yTHdQ6PWu5niOO90GqjMjAdUnryQFQYjMjb0HfdaBSBxpKUUULfJt0No7zW7lEpvsYT4UhxwHE2DKpx4umJANqNl3XYfjDnyffY89MrKmTfucAkNBYatCQlEo7BwhGHWHKr/9DZZoQe/lordQKhgYEmd12/0/+AFmehQFSBXPXqelUOH3JrUkEcZw5HJ3WkagAgMlVJDsRoSGJ4QTfuUbP235yhRFh0qfIIIrTNc9o1pJiefeb8TDPuFEoSs4PffrTpBmeNzmz7pK87xymoX98MuFIrLooegOFxU1vq2cBS3HggLCJoj314fikCpe7B9W2EZCgq1N2MoM4cy8nrK0ELWHOYqj15YONM060aJ5f/W3S2qmenejSJqK9dYQNAfrQiYWs7UneotSLzvSpFnKCNdFbgAq5+cYJQoVCh5lHq3dM2ZeZsaUd89jFL6KixBCQR7TCYCV1F1QIGsRrwJymnxwo3oGI5k2NSG4AOKdz3LIOePqoAtlAtnrSVlmGiauh8onnNsgzOGuwTFDSW7rlHzs6jlpmdZnqGshbwQOJy74TOT3ARnwSGIrQTNyHCp47kF4jJnMXOfpWTt+XWce32lPzrvdwviwM/T+eWshUFuovmBwevrtZV3R2OoHNuSO6+mbmKP3r1jLs6rLSdsyRnMctcg79UimnDW4qSxpn0AmyaP4zLA+fu/FlecJyvzUPYzhSkXGzaH/bTg7xF9USg0QDgrQ59QTODDGG7EXYkbKulaLg4HSLSO6Zv8yvFJK5pjigZuHpH6m60pstDITbpITOFSTcZEhkuW6Ov1H4HoWH9TXWBBOhzwHJWAHxgaEjWItjU6VCKgRrZ8lkFqXl+P//93upvgp7VpXpYl7nXn4HRgtcwja40GmZKTuf+ToIzG3BiO1+V36P3WMVY4lIGVOjD8zL1Q3rmaPV2IjwtnhzxE4ZTnl7tHGkPPH2wRJiJn8ltS2kh/2MLew76xF9zCb5XC5Tqc9ZYhD6p56iT88XKRNWp80mYMweNHm+Hoir0Rv1mKlL3Our15sW1l4P4u6Eyl+jrkbWpmBD55GDrUXI+s9f+SwNpZ6i5XOWcpUtpwzVDApQt4iMJdDZmerFB28RWqKzTIOiT4liwceeZzlVxKGy7LeDzvAYVa0xZ+w0L9zxqoZR7V3yWE7zT559Y4K/Cd3LIUhpXvIcNGDXgTTwMQiRVc6yc5KvEq+4Cfcfm3G89cHexALYy0siRQOLP9q5IhnjNafNyQUK9p8n2gWFifw/SVOMwGRArDNgQKc52L+SoZhqiMIeZdC2kMtwBpZhE76/U9sfWlgGpvqOi8xk8mHnkdnAlxGcMe55LzLvj7sqpNSxdu+cvAVGq+xkcovP5bwxYKEZOe5uiSK4RmQ8xbg4HAdAk3WsTZ2c6XV2pUlN2jsdbjB5awECAir4yUNKzSmgEoEKETVqzXmYvvHZHBsOg9O4AGXzv5JiemhZOAxLW6ijeNw5sGkQ0kpu3MpWbb7SrlWrORdkuX4FNgNAxtoTOgZje0MB6/jGbnxw6UbrXyQKON0L5BLNbZd8UNwMVMG/osZE6lfvzrtsyB3u17isglIy5zMoZAxtaD3qx4PZED3FJCXgev65Xw5gGuXVSJyfc6Z5esxmHRfav5hEIK28NGRAPQS/mR2p9T1i0kU+0BRXA1yO1WefttzaU060RvoRUKiHmeyYKT2tMN+NLWApmcxInCzeYL9SWKGvbJAanryD3Oo5treV6iEr0mvG00CMQIQ9QGMTG75E3hGXBm/OXXKhdwu01FWz+PeguYsLYwYhS2SGI0a3YZMgTsbDh2Iq17Vhxw2VIY+mLSSuRA4bl00kHgyZ/GZAB27WnZDzs9Zqj4EOAalWA/U5EqGzwZQ630ZLSFAPGlyVhFwy4/2ZujUIPv7n6jEf5g6Kl7vM5Q6YmIUl34E3oIpcHf6ifB02IJDv1MXvIkN5yrJ5rZCTh/291wUqi5UKO+qwv5SZHPDYb8RTDUCJimMnJ0ipqd0cfsrBOLS6YORHDdVO8ThhoSwzlHXjITiBCFWOGGqGMgAqbg1f1sTnE3IDYIk7brOlly5Ng0hvjQo/xShmfD77W6qvrJU7HbNZXtA4bfwFCgUQiRuuQOG3qMLvl7jWQuFuASh0PhvKRSEQoMx5BpdlbgasaY09NjOanJJUMsU8nctAecFDYeBryiS8n/KOyGaAlDHCclliyZnHDtYhvGV5Dreq9K4TYV0AgMlxY8u0/HZ6cX7jrF6pIJqWrka8TXuZwuT+6WRNXiaqZGULAcsfspEq26ctT8rtklD7QwKLlZHka3u4Xh6qqEwNlCu/mxP1n59rYhXLIoCQrYYLj2yLt8GVwy2ZnrklKHLp/MJIbNIMHXvmS8oles7PxAkaG/9UNzO4lDHIrOLQz7CtOSMcXt7XeCQCB24gEKp+oJqnzSwHdYQiR06JpQORzK6Vhig47bFyNBoI4HBnBGXyaxwFDrtvSupF/Oq3l9+UGMLvjS1rtoC6IBokZ6IsouUhROT9MZgShql0M2JyuBUD1NRuLkpWLpSh6W6onAMIbFWj6JySP7wGG1FXDB/jX0yE89JcnnfTsQFQo15LybvYchNiw6w2HhcnZFg5tqteyZIOhtMd+wRyfJc2A4xHvAGQ4XxgasP+Kp1K/JYQR70w1/uN785Gl6V9QwnOyhk549V01RU/sJsmu8geCPx8gZ6CXJX8E1OPxMrt5UcIrDMUdxccUas5+/ffFA4HZr20IUiSHEoQcqLk8MPvKU0tlnr1DNoGIvASUNu9Nf07CFs3ooWnd8Cl3s84diWhsATj45oow3cxjEeAlA/mG83FpsNh9iRuHOHtrnsUXnwhb+Y7sWaCMRfHAGGF0imqpZbD5ExYh+PyuAexy6qKMA0hh+Zr0JgFfQgbVLxPcbFt+FZHYIQz/3bKVyf2kQ6/Xlyg0MEVrktawQhLGGx1e4qGow1ZOZDAif21t0d7ZxWICLR4wroOwI3bja8MYrRPUkL5FHHz1heE7PbOtgM/taL+wk/HUdQ0zx+frVeREvStwVcXoieQ87QTw4BNTyzDVLhuha4zdbqCHotXmVJCYh2l20Jxwwhwt1rQwMxyw5Cr3J4fOBhs51WaqxfguI1vRdPmWbNLYYy8rWYVgLLIkBkQWGMwqbAv2WFw1ErDFccvvrL1vto//3yrZv0pigKD/hmD5CdF3JoDUlZE1P4GWx4XIrrM4VKe3eI2w5mcq6OP0AaUKhQO2Byqp+P9D1ZcfqnCW77XmA8skkqnimKMTT1vvqyfvONM5B0MyVp2VQik83sRixqk26CtV5Mm8YagevK1q9H5tVPdu5spI0vB53GgcMuwo9rFEU7fBiYzjdEYsstu1cuVZvKs9q8jf418rMtjBDO6L4k2T1TbI2p91um+jik1VPquhiuc9HqqZHolCsVM3Lj1X2sLD60RB5cowiUK3iiViv8fVItChysFhXRuTJYtlNE1+SDA2+eJJXb/fIy8ihVljLlm2qvZTiGjGlyRCfsgYavC3Mqu71KFwiFXtuObdoDFs1t04iMgTtP61RPAnVYuP/Jk6aL0vm0GaS0siN9NgGVZEoboHOSz8g+649E4YkkFhZo7BLsPZo1fXkvI3NX+kNCVlRCARfKMpZirCYpKjomiVBiarYvxVPkLezaAbPL1rQlgCLSx6tJSmdklcfqeuo9HcbbY1Gof893QG9C1is6U1TsG1ci/rN+E9QotLVzAOTBIqqma6vhhSS5H2WYk2JPU4RsXLnlCNOxgSFoL4LZL8BNXqtRuDWa/8+ZloUYEl5KEZzaOMiQJlOZg1FnSHIfgdqja1/0c4VfhIQVLaSlDU6hEcfZ+hyZW8GzXKy5Lpn2hrZDFodUZgEHgGREWhEhxYeZZupdBRVdCtqG3wEnlV9WnHh+m97wsPKxqeSk9diJg0Dp3a3lur6I7UFyhaOfyLbFU8A3gzHswTOXrto1llwIzWGNKSCQ9TRKOFla0vyjEEYXq9s+Hple00pFlTYUClojaz+WguS3MP5lW9LNFMzqa0XI5hWkmJV72U8gRj2ibL8mU2FPIrmcCHU4fSVuZCMcsmioLmu288LbG3ZrTAfq/QdjaxqoS564s/nmOT2miU8ArYQwry/NnfdPu4Q6RQ85sxdR8HXTChELkCdiKhm3XeyYpG98jMO+xFfI5Tc9TAM9B8TDHidqziV8BYkpoNDu+rX56SNShH+HxpGsqhrBFWb47vw0iok/6Dw3yvbnKz0cJZCo3huRb86rgi4iJGqEagRhsELyQTul2Twpn7Y+HD4a6PSg26z5IA8CrsCfQPzqk8ahVMMIw1gskzoZynGN7RScBr1QuzCQJnc1dD8ix0KaQ7J8/Z2SJ69yOu2a6pMyy2bbJQFNQzX0JD8GC/Q1Pxn5Xd4XISTvG3RPTKl6dJk0hWO3fKS+ipgWPT7KWtAHYWosHAq4W1vVvSO2Zw67m7T04mC+b9D/f8/C9fZMiBgCAcAAk0Uwqq2Rrnkqf9ps/CQnhVcbdDYKCrudFXd4gZ7NM99dss6n6ZSIjwKKd60nhZ3u7KlkGztmUaLY6mha4av5h5pEE1J7Lk7VNFpQP5pTUNCcKu6xSZnsGpcYjWnpbwDGbZJ58jpnOZSGzkMs/bxKm0/hCGatl56QZNF3uHG1fK5IDvRB3LQg/EQh0r67fOOuhj0SxgKTRQOKbOG8/XLUuWsO97lCsOFZZ1ZEKtoiJrzpbnaStYjo4eELHKGzSVD6jCUJR+n8hxKkWMu+SqVifL+uZE0jMgkeSZl17pk6qZwUCmwT2mBKqNZcVhqfoQFUaViUg7dh7Z+ph7VVTEXTzYUpl3IW4+0EaDSiyVl0kO4+iUckyX5R6EdGuKT5LULb5O5UpdqePEjQu5fT6QWqsv+KjxUkH6gSlEq0vt4vkkyyiVn5X6QJltDkK0FmOsoR68xixRVN7vQ1h6o6OtZ2ED6iU3pCaqGd0Qhn0EqwJ5WM/7cLcCMLDZhD2s1DCn75b7CE4bdriGZITjdCFnSIbqrzkfMNDB1cfnnATTRwnDeT4tOkvebdzhVXu5foRBUw2XLT61OU3TvrhyGzQpDep55ejXQ6cnShec5BSCfBZWyoTH1sjngguhR3fbLHbeyW35PSoqpH2ptXaP25DTk1l/Nvx4KE0BqqRjVBZdlT3U7ldCdRSwFdtZukzUoPhtAT0fLqba5koXhyETDnb7v/1ZKe5jWNFsDhjImKGu/TpkerTby1kiq5ksY8tnfxRLHvFwJkqQrwoWMtrlSN/UqGA4DRSiieWvxVVsz7HRiQ3HQ2Fz97VJV1cPecZgKhUKqp12DA2ooVMwHvaWt+WCdsmJ7vFTsIKQ4hKsXQgHDr66BVGDYYwZ3zTrXjqnCazDInbJQTvmV0d869lBRzfsSNvTuIXa1x46qYSSeH37xbBKDTIX4j0OdHqlaBUNywf30YVps70nesC28vZMPYSh1zP841Bj01Uhcm2hOk0NIPM2pEa9EVpLzmqkaE6eKXB4vy5hnHCLvvVT62BAUic5rT5A7gbONMGQsXtzK7KMoo2AeR3Xf7Yy3h9I5m/XRIwMVGLbIIp4oe/bIkmefPbaG0j3haL88ZUtCpTek1onSl9j0pGUrKHmd+0yhKEB+oz5/Fh+q5jaUGPiBd2NY45SugtMTBQyFRpO69FuV9zhslAiZmEDZtMVixipozmfy4pLVOMzrYeAinuROtpZgOMCtUguHQ5CrdvKlgKKRbYL7d7jEcTVjerJMwGAgXsPwYwmGEseMwCEsGbesdX8dZaJ8lL4eNWAUDWJOTxadEsPw4iGBXHo/pyg6N640jQ/XHtHbh7qUFU9iL3/04BXP0iKnrC81vG0FFOPv58iFcpowvJ10g6yn1MpZYV/tKxhfspU7B6gsebKVWbOLJtgcXulX++JjI1P+/oQu08Xh7gM1cv46DFdzlRYBljIUU2AIPJ9BSRsKKQz1Gz2LOxyWSjMl+zTVJjjUfJ7w8NW9CkYBn5+I4sxbMxp/7mUnFDDUvWu3gx3EoW305pve1VHEwthQ8ivj3l3Eyon8YoghA/EEw0ZCvwrkrhM4d5DeFofzk1H4MTO1PFWmFFT3uMGjWcPxoBo+8lEJyJU7cB50cyvbyRR9Uu19aTrrSNnCASdpmBlDxqGCqysUeuF2MMChJAGXDseWrAsSc44yaCbubgwifqqrWPdNsB9WZChy4rUze+KStj1J/7JUCy4qMo9yec8QxjDfZqyzQZTczUb1Nnc6jwZOhk2o5jnAj0GtleIGGo9zqjuq85Pqu2+CYfhrs1bWo1JxXnqD/feCQLjttLs1ayCd+pmH4w0vjSGeq2FLeH9vp/tTKmCY68Jwj8PbZ1VKSLp76esuvYGwt24yhgh91zdLpjlrgopp7FVFUd051t9XH2RdKnffFqR9UTUdzTVqO4eogGEncyvr7eyEgq8pte/jcVbVHc5vrKzcK5c0rMny+qoDw2NXMnvm22dXK26mqPWf+2k2bKnT8ief3ZCTifTHAop69HIzHCaQMQwNWEPDWt7vT6k05rTPpUB5cEjgaaIKKKKCbeQOW0IZDJVrTkT72JncBIjiem+F3CsTCQ6VBZR1UAjZwaC04kVloC0sTP65CRCFuAwQpV65oPE8e4zaNatXMRBwoiL3ycrbaboP9HwuVdWXFWu5V+5J3LoGUU1e2pK5fqI2hurVY4UdfzK10wtUgAi3wtllDjuBW1d+1F2hWbuWkjkwVObJmCjbzie49v+/ASJIu+bL4DCEQT31e6UM+aDuqNIni8be07vT1571WwCSQndO4eGq3t5pPWh/9/YzPM8hjjxBEetaFCsolKQezRGFkgEQFt8Ll2/vmJ8w3pBuGtR9ZVmPuZu4oR6Saa67Us1MblTyQkrYG4dJUIqeYYg8igRFLBkKAobocR53TSp5txnNKbvshGQIcujXt0LkJw29Gd1Uj1qqJOqZerUzJAHux4uIlZhe2N77KkV4r4whDUvWdmEPIt8TrU3ia0L0jdp7WsCywfCe3wndn4dguaaNVkzSIO8mZq1R3tuuhkqapVYqG0BKHQZvjEKsNS+2vauMRrUxRJDX3xUQ9l6A8r4ffsuVJUsBqsBvsNonZw3nJzqBtjI0/LYqeQlK1/xDqm/IwwoF1JWnOU3mDMVWoC3c7JKR0dNfU3dbSUG2rDpL7JR0zfb2suLVQpq8KPWd4FCSHi1F5l4mswl5CunAkPG38m74VXgxDi9diyoyFJ9lia0LJIJsS6MoOpBueRAhk5RezS/MdXjOlZW8CaaAsvd+Du6odE3jR0gfdkh9Q6NOUNpt7zMDUZqeoNLko9bQ/h0tkQuIb+e+ur9Nl59aSV33rPlHGkNMZLhKlZzd0fpjeupwdw8jSsKVnjTx/07OEOeTd0MewPZtA8Xwd0kW4Evu9ftjOqUBz5+t7U7FjgLGsyyKOdyEUjB+77ssNnNYC0yCwl4ZFWZjBvN50BAASrpHRv0KcwVIqLT/Aw+tQXEOOWYWVda5j1UAE/LfMcQ0Q8O1nMwwVN1K3CwqL70UgJyM5apVyzprOFdQuJBnySX7kpfezmvH5aOeYumt0XgsKAuVT95If8bafdLX4cIxb41lgGCEL1KoYvC8JWVCfSPUVpr9sSohQLtk5aR0q5+rE0bm0K29OVs0AEwEUSdI/xm8zkOD40iEL2YOpHPXLQ5efMzjASKhCqz+iQSHyOkrv02bHogbYWAOvUYz469ydZ7MB3HQ/IjwGndJV4fedfP5iQ3304JBZbUrdskolzxNh0Q98NznHTXAoWSQu4s7N2CCh6+FZhxKXuo20xC1lF5vqKwZ714B5DxHOa4PVTUAENpjRRiGXY5ZNXi2h56KAtM8OaFrDsHxZ1rntc7/reJrODREnL7QFfj168PwU1FpP3qO2S6rdNWCuAq2FiCqYFixpEGNQoPybeEzzgHVUl0vXSlwFyCCWl/TMMqUt7cy0jp7HF0k7ZK/TJZ9ThJB0IYZs4bKN7w2VNy74onh8mt9roXDvHd72+CczXuZ0Pzi05gqTN2p+y7Kr6BolfJsrOEEw4IHKD073QMU2mQi1LPBQItAdFw9O35c1RaZmmU1CsIw/zw8vqql/x+31MxS/DWm5PJIteXuZOkL3T1G4VUeaLH1DA4KgkrHHlae7uGg1F5PzVAMuHuPXHzsnNqTPaw0shSPlQtpSVl8lt3JfK5fYywKMRWWyqJxuTWPOops4XGkjcIaFus+HgbjlUe2ZQu3dNBxpgKaiuza171UCGwqnhZy/7R7uyi0RCSC6rebAGn8IxiKTw3cGmohLszrpu26phBegKiKDxutbDl8pjylcDw/6QaF+Bw5b7fdv416RIZzIOqMFvE0h1guN5yHrfDAhhMDMslc8SjMGthNh1S48nHaveXR7L/xYUeL1FTFhlnHu1Cu3JpWBe+4Cv3/9MpsNQN3T3wA0OnYc1zNRfGG85BXTpN/Tq1RwSv7Ewz/T6faoJ6BU3uu4ZdLk7dUyxIqJ+5Mmtc1NmQorjeh11F2Fd0yqflgENVptsvhDoD2y8IDa6Pcgr5MQGNreEqRNVCYtSdR0/dIlQbiI+wBEQ7N6bNhQfplH8UUVaZccJL863C0xAxTevKb46wdGB+Fc+6cXch/roR9mXzMmitU41bYEpomJ2OI11ywrjuDqBRFu5vNr5GnlARgOFjeqRV3XKgh+BejlP7yPT7mzaMaVdyHZjaAeLlCRAOH7ot6JWL4FBvE9RlqhIUjgup+vXnHW3jAoXIGk+gtG/Qvf4i8GvfsIQ6GjMPptLkWCqv+GwnCBQm+AVHFn4je0YuFxaGzMWQrsqRvYg0Dp8p7tlAsCMN45E/Zb8u0f+/g+tUtSBSOgQjDr2fG49DtWBuF/qy6GiuQICInDPWafaDTZrDN3g3w2442HEyigkm0TGgvsQIah6Wt0AwuGWxprb2GYbOHqecoS1gocA550jMMcAwEzynCWltbf0vWGPSo1nz/8PA4dDZeabp86Qwblhtu7+/ikDUJw31CABe56jAci/aKbCW3aYQ0cTjOxA5EYtYcFi4OudRpNT/R1t8oUIaGL6XtSAAIj3A4tcfB47f59hZnihRlkN6+JFAIda7T4Cs2bdeF4bt/JtsfkcBCOFCionHodGp3rrCGA6SNw39YlLod8VnT6+d2602GSQUq/BU10Dh8XNWT/P1CyRtCsgKbReCKzk2WP3aBwmMrBcjTiVlyIu6tbWUXA0jd14hDcOSXpfx1BcnLXkE3N/nGhUcfAoA1jIv7kY2csbxSDNef8o//8uGPgdsbcD+PSkwti0ExCKFNYVcKYeCR4a6RbOd5764PtkaDUlZrbuzawwZnD52pHGSMTdEnTtg0uRYI5+yk3/MLsrcYpHnR+L/SV6EXjUNL9CHgw1OR8Fi5WWWtbwqXuNDepyg9qcDQfaO1FW91Ks/JVgGISYiepDnc5SZCR82wsta26l4q/Y1FzQN6rkjt5q3PFa8bpAnCvtTNTcRcwbN4xxbfXHkoNQN646iTecRwu9ZbbOEHpIXBPU2jBcJP0fZHuh8eOq/171XuNfqAnjvnpqzXSO5sgpOvZxRp0zSj7y5aB4tOEIK80jcOWwc4lFHodPYAeLXI+nWTz4pCFyMuQAnE2tbPKYPhsJekyjUVvHlTWIxI0nbIs8q13cSDjj5b5TppRs9p38rLFi+1kPPXVOweePrR+rnJpD8pu++0H1f6OBmPmNmYVIzHoU17OH+n+v7mFkGyEwiEQyOaZknmRhQO7odxyXjE3Ow+n3CI3AudWffLrWD+egUhVCamcOzBcxQX/p7S6Rg49F4z67IvyVSvrE+Gr1lKyEZbTrK6H+5Ja/AFxH/0tBZwiNzzaD1PKeR1yyQE2GZk4ey887mAB4hHbClkKe5jVAstfA0uJrGNw0bB2LwKhyBxyLnR9jsndKEqm8/d1VXQ+5ct89gS5rAmJDgEK1YFLqd5jCFykenmJjN53C6tEuDBFG4wvA+lni6SWGhs1H2oH7anADI4LAn15oEZDgFz303IwvmhV20f6I2UDIyunn537JrH2tojlSZf3xl7FCyik8+w9MJnRijMqg7OY2r8Me0S7X777Duj143anNEuCQ674eVnzpAL/Qx5dFv/yUlYcbpEEPAsckHSh8/7AnDBIcnt8hbDLGOHvNbv3CUngHqHahc9zQNgF/QKa5tGJZpD4WPEYkBDaKgsnEEoRodMwJhXNm0IIAztb9+opftQuVazUYXhliHrozCrOxIhs2w3+wMWEa3Gnmptdu5CJ5NuvAKIFwLUCYX9TBYaCK2bb+UE3/zp6NruuQ49MwJI4/Q7z8HOyeIKDm1k2/vqnT5buFZOgMBMZvksogcPEL2N3lZjQCWfY/NShwxNYUTT/If/TU+J2Jdu3NH0zHt/gV96UFkxEN2tW4oiR9EOkg9koX6CMnPWh4mFMASb9LO+C7UVzww4CsU+TkDWn5f1MaDQiCw0k9OMtrC7/hBhR07d5yp6U2/2l1Br3BQb11C74eO9R3zSLx0y5GauIRvVTjp61z/3A94W+HS6BOAQraHjZhvi1N5LuYYQWWgop3HXMm7BGEpnuRtSbyX+TbWh/MpVgQW8CYUmZOFe1Uezxjkve22svjySEXc3ihvNFaKA8crC1VIOz2whHJxXrd9wQqFJB0sBlDb791T71B4nKoBLippYwXebmzxyyFuRE+7SlMCeAyR0tolnbnXuy+Oq263xLaMDH1z/3mIKTfWtOvYQAlvEu8YmoW9UQCddFmPL3qPT3sFQvKU9b67e1U9NISo+DDycdJbeCEtBVukqf7u6S9m763mwkoU2UKjiEAhIb+4VD5pDEEC6N8g6g1hL407yiTJgUGjDIWNCfoDwaJQUmjvNb9Tp8QqPGEQQUiFv3O15Nh3ynshuQrxS+BDxbhedrvCm0Xw/n9yW8s5MvGC+3GQKFzmNVSCKssXwYT7hd3j3ihu9ZKv3uSrN21KaX3HnrmxNwBRC84SyliKxaOhe+a1n1hQLlJqvL9IxwyVn88pc2ZFDPtyhnKogbvbM4nFVpc81cWjumJv35Mpwyk36Kv+4Pf9I7EnSN3eeWbOq0grdcMbUid4mKUXUtvAbFro+WdkRfCElnlkHKZUmwyCMRYJVZF4ZM5FhFnUJ67nJdYsKSSTe9u/piTRK/TtoJkW6JZrqaE3hpGQoxMfjyYqOokvInwn50C30FvzoXdkmjxaGa1joFYjj9FdaflmyEAzr6kC62E4iQtQ/bdQa7MuwsKuyz8cvDgXVOLF8ZBD12UOzTEXSk1LGCMKv1j/MySpaMfWtAgxtEAuTd1KZqfzOamvfQx36TE4+N7WKDyE+ce5WuRLeYDeFm4WHApNaAHLWYR2jLTRvRLZ48orKBkyQFClQdka7uGycW9zJDjO6yga4M4VQ58FBOLM4FZ1drLeZRoX6y5WZPkmvpvJvQ7JXVFK+KfKHBhIpeed7gwjKv4oewPmAuhkZ9+YNnM2zdnhX3rkm84pe9ghgltOBQVHvWzoEC+awIwMw1B9qiaFQzKtuqQDxan8xpvym1ZpiTrfcz+QporKFbSk+FI8oexo47K+tGiL2Ko1jk6zHG5rbOU5diLt14pUQJnLKkdsxRaYJxE/ekDGIBkJBkK0geNK/c36ebdQU9oTCjqgt3ISybfjM+VZ3o5gB8sQt49W2cGsORR/BBJEFhdmH+BEEKix3BlHZulc+cTTooUgxm0PKceFP5kzCIAp9PazWQJFfg9ghzWERa0UPSDI1EjKtDQ7E4jKpr1Uk9qNT4p5lJ7Gn/hc5/owUAwUK6WYnvxxO6Mz5Tv9VSNbyPiCx9WpyN2gXMIRbKIr4sVNcWIlPXOe62RmCGsR71weDqfRQM0KcSKXryiH9mZt9lX3iO0G1iXegalxly6j4c7J21bXR3b8i5LLmSVMTJQqnbT9B72eu45jlO4FsVpnvulIqpHsMlCRDk0cSF149li7cfbuxbu19CNY+v81Kg3hL2mQ9AJEVXVdGvC0+0Z7JJAbZMjXPKMquPlJ1/4EqC+97oXzKDxu5XCPwckV8V4pP5KcMpUy84bLvF+KBDRmdQof4n6XcRIdUCymwpCfRAzFvvXsSCXUjJsd8+ccbK7c6B8knvM9SSrIohDr7vOKIKow9vNHD3jhmMJbanE4tfVPgWVurf08dc3ri3STexDX1VXHvTo7QW3rtv98f8KVlqrrDrvy8BoYijEmEScUlrjJmN+QhysXmRml2IMawr95iCV0yOOqpP9eE4E1mWth574Vkw9TtXtE8OOi23Z2w7SGZAsPXATFrvAc3NzWVa8fc2poiLmRy25ssJbAsBHYM+jaWe2IMXwfD0Q75VnnC1VIIcfPUS4tXWt6+Gdf9CsR6lieXXL4RggGqK3DvmK/EX51VcuLOvjXX4XNNCYOTYXwLV3NfXfFrEC85wasac2X1Wm82FDwcvePNGHbF5+XHd94MVxnzRXbaWx5JcJ0LdcRJm2UPXiXeGRjuTWLR+zWIxdUtbX5JGyGs3vnrgYiVnhcPgcOZuE7gZK1XHNYCY5Uht20ArlKPm67qnJJL7suX28KvqahdY+8gK7gKyX6Mcm3/1pdXtZRLo0slS1nzkzRg6DxIBHWN+RwgggNX9OuZobjeiNqTgeH785NABA70V+W606IzW0obOV1+29tfUkEh1OKT2PEVJMKV+EscxbDP2/SQ5E1zZzeBRGSYmjGc737j3CnD8pZnFzgs4GQOnViC8lBjvOmezwCoGEORHgxdRecHfM3F+/Lipx8nLxTuX7bbVVeiGii0pLS5vT3dMeFQeKG0J1720tq1u4fQOrv/a4g4fY72cjaozvhOh8bwk+oRshZOq5qbCxGi2DPZ4DAuWpQ3Ew6ryy0GOYT1y7AYw5SBmPdebnN+gcP6wHS7c0jl1y1nd245CBBhC6BfKHbV9ludu7v8rVQV94Zq3pficlv1Wmjur3Vl48TDUAYRvpFh6kB0rYefHOIlLbbOgepLx5dYjqEo3Lm+fAg4RGTRNIjkYWi4IFEzQLzOQ4p29EkeFtCIsqqKO99fD+GAuHCGjEIfQBxuG/FEUZUeAnTpYw5Y05ukNYzB73HftxI6Hbx3fOGkNqNPLhl8HoEIA9GClXAuPZLqDP9DVo4MPQIRLGv+beIw0OyfKUHhyPA6Wnd30xuqpdPc46C5Y+W95wTl6lROH0BHFYfV2h7nFYejT84Yhr6BCNfNUjS4AggyebNmwAVxzVRxCN6jQ1h8Mp8QQMxp4rDwn6TA4FBexEBUHJpBuWgCoJDz5ID0DU3i5ltM8RMjTj6ZVQ3BgAgU4/JxykoAn5wxyhDHVa2ZYB1VHBr1/MSJo+yajWFAIHaCtvkHdxZw9805T8ZbCTd6xJ6iO/KptZn6Qtkn40/m5OEAxUeQeUQha7x0Tw6p4NAfezi2z7LGS/vxvFCBeM2X+qss9zkDS/e4mPdCMEL3Nk9kLqGwVzYwFNYPQa9kJ00BRILCJRQy7A1BHGbeQsPiw8JrAzvxf8u6BHCY+4Agh4a02BuC8WHpPjyEuZLHttDcWPTvxqHw0aY4MGtIi70Bcn7Zy5wvoCo0SjVpJonD3q3aaxqixAXl56d7t18W4ByHnKFYyVVsPiV6TyQbXA76AiavSYaI9HDotHV50TUwDK2cyt6TymjiEJxmKAxDaiEiQf1h6c4eLvIarqGQCxEJSkArp36ZE2WrWaWtEJEemztO+nKDQ3Czpi31ENHKqT/J2EOg2o0Tt0Xs9B5BPDIHd3sCmK9xQ7NpIPDuyRKcOOnGHgLPUHKXVz7XgxKcb1M6ig25ouzotPq0BfzSNuRwmLvpWuZ2KGchIugbhQgipsyFNWS+hrQHo+er/l8MF26Z+RqHT+xpuwoQrC4LfTOPoA15YINTHCLLKhBRF72LHpyeYeie43hU1SM57au2bA15fI3706GC9IiqKR+7sjaeNuyN5MBI7qIRH1pOmBmGvk5tEBzC8s+eZuekvUSF2/L8PbRe2xjCisOaZr3V2nwbruWRiabg3jTCQJVUq6wVVBiGRGiOKxxO9hCALp2RW8Ehl5RjCOsB6BoLW3OJS+5E8XkaQxzm77qiH2vIyoYI8kugTGhYmfjFygZy3M0lDgk/p6eOeYyAGYbeMxWJQYSt1H8sq5AlD9eM+alTZoENqccG0QxYOuZeoIe6n0pmyJdMTMf+t3xLhAgnc0j5ghotHxyBjiiNU2q6LaBOreVPnDKEDTmEsGwRhYjEHmoG9iOHTfqqnokQR1MvgmEwL5umbZumKjMrH0JkRVX/f8umroqMNhaFrlYK6FO8haktDBlxiKLZG4S+yh6DsOr2cUdbULeKrdbToi8Nxc0JgFM7IoS0hqKC+UOs5/+/mkcmLG+G/XeceI/qDfYD6HOH6Au60vcGtIYjChfwHbBoLjwTDexBuHb+Qilith+wiw5jEOWNFwRGsWGYxKobvlj5GrDxf4ZUZtEfAf2lB1rC3kzkavMxD56GSGiNXDmMYtg/oI2wCfKOFd+h3nuLOI8uMOImariC4fIkKbP0LYJkm6EYx0RUNYe4Pufw1rAYjlhZMLh+Sn0ginsYTkgnHFhlqHj+/5Jimb6mLqoccDiTUWGs4YVp3oSeRtKfZrmyb4ISj4qjQ+EwntIratjo7ikFtIbDpdnauWdN2NQrsFcYwmkwAGXXXGDYDYhGpCymRhVAAHF+VMEIm3nn4S8QDwmL1jtSnLNugNOLR1q216Oow4gkyuNqKRQMQ1aIljj2Ip/Y7Nl42/Uue//9zt8Utig/Zg4xKglAjvPMEJIDKHZZ07DbhfUlE6d/aoSIzRL57pKdPfu7op2uZ0bUIOKSh4oSFyGGI2zG4OHHWu24ieXj9dDr5Gew48T3KtLdGEsgPGa5VIqjomukbFBVooCMaHHLaMLuNdFpS2uGYQdB+JG3LT+BsoQUoq8rY2w8XOgNQ8mislYuO16qwqNJxBpY2BtWuOaBKT9N6agsICDMM7squLoSMjFvgRniAvjJyALdEwFUZQLSThVYWPj4GnozZadDwGHzor401j8MzjTlD/cxOzwO6W6sbGUcYqQNvflvMe9cbA32NLL+Bofnqs/4BcynFNguYJgvnSgOc5DMb4h1uEEh0zaELSyUN474F4eAzCtKtDkEyplK+z4Y/j+bs4TgWPEP2JrXnCtu19HDjMMW80kbbKvb9B2JPlOx2g6IaXyDbjZAZZSoGN3yyT6DhGvvMTjs8OaQtILvprgX+VjU4oYSzcO+9Tn8xgkS1CDYJXzH2/Qt6dZU6tiG2ZgFvltpK+iFlQOgtlIuASKi+RM9rAiIB4jZleV4wZDoU2Y6Pf3Q1kDUV2zmPWoQ9G2uYQ4H0h0e7cWQ6M8bTgVHrxxegpd1w6CDw0KNw+KyKDNcj5cmPZbjN5R6yVhUIeq9TSSQ/+dorm94hMMo50kJiKeXQTcvEHk99pVD15QZjVcekKOFNHCoMTALKC7Qvmag3rfiUJAZr1HibRcMz3B4h0XCpdqDQeQ1Nq7TFK3Rp49wePUta8KSgW+jW/++qaiEhl9lnQ5iHuAQpNOl6VoaUY13qJ+m8rA9dBat5rrzJqzbw4H2WN/xXS1yRqBjHBbILMUYh6CKFElXVPj4geGYpkBYewjA2zkYh3VoHALlbUx8fCGxRdWWjXGIqtNE1Y/Ox8XJ++B++f8D9DyTPvV0WXtAIxaHOpobTlRSP9ppio49BKx6ghdnpX7010Q7yFOAl/tymjJQwGEjuFaR8sn64PZwytf7jHGYdLoMwe3hLIbNGYcpH4NNQw7qyzj1BJ83p8sU7OHAlb3E05RGf72LST1FTuAQ75Xi4xqFWuLDJ/ZQRSRGOUyQjzUcGqQpZjhU+2auqKSMQ30Y/kdy9vOUYeDKHqcp4fPlgSt7SRvEegAqOGQJYsI4bA1wWLrBIfdkpnsMqnq6OER26A8DSxDTPTlQsYdhB4TzCXu0e/Uc2cM17mQgpnkqA3PoyB7GslCbj4M0pRmACG8zsASR05TgOJzmlXCikqg1NEtTnOGQK3uJwtAsrXUx7wveNeKSj4c0xQUO53+yBDFRi9jSsIdc2Us+TSGFQ5YgpnlMxIcuccgJc5rHLE1xhcOBE5Vk0xRSOOSKCqcpNHDYckWF0xQCOOShDkmmKQO1+JClXymekh4OeahDcsHh9W7hoDhkJjtFHJq00GNxWA7GiQqfxHBoyGI7xSEz2enh0DSGc4dDZrJTPGZiG6c4ZMlNggaxoYhDnvqV2jHrCXCNQ2ayUzv6e1Oe4hAx84uZ7OSOcSrhEoeAaUrl86ZTDwTzZWayk0tTWno4BNZkJwZCMa53pIdD4ObR1HBozGK7rC8DN4+mhsNqoBgf/h9etJdYeAgUcchSh7SOOYvtGocsdUjpPAgPHftl1sKmdEq6OGQmO6HwsPGGQ233z0x2QuFhR9cedix1SOYYa7E94JADxMTCQxp9AXARIPJJIjhcRA4OcfggHQdmspPB4SxyoIpDZrJTweEUHrrksR/hkKUOqZwnLLZzHPLm0WRORRiH3LSXjmNuBqCMQ2ay0zhPRA4+cMhSBw4PvePw4o0AbtpL4pSPzKFzHHLTHoeHGMjYxCEMv5t3eapDEih8JnKwj8OLr3HTXgo4LICSX75s2mMGMYnw0Lk9fPQjgBnEJAxi/cwcOsYhjDhkBjEB9rAjjcPJHnacqLz+5EDcL89SB0biy0/x0Bx6wCGwJvv9pyKIwxOHyJv2EkhTWg84LExwCEctLOPw3eHhLHIAwn55lDqwFvbd1nA0VUY4BF96m/lnMZP9ahiKUeRAPU8ZPyE3S73bHH7qOHDIUod34/Axi+3FL7MW9vVpCgzgvp7yHIfctPdue1g+y5X94JClDq8/9WNz6ByHs8Vu+Fm92SC21HEIC6fNY79eHR72w+PjFIewZvPAJeYXn+JxdOgch0vXCjdLvflUz2HoGIdr9xRrYV+cLT/YZuY1X+ZmqXfj0EZ46IW34bFfr8ahjfDQFw5Z6sDhYXgc8lzYN58mEhzyXNhXn6eTHPzikLWwr2UPIR4cDrzA4rWn9AUPGz+IpQ4vDg+jwiFLHTg8pIBDljq88+QQEw55Luw7j7CEDn845ADxnaeOC4csdXinObQUHnrjbVjqwOwhDRxyiZnZw+c4hOdAZC0sh4fh6ykcIL4yQGwHiA2HHY/9eh972MdmD5lB5DSFBA45QHzhqQaID4eshX0be2hHA+sbh6yFfRsOLQz68l7XYy3s+3CYQ4Q4BGay3wXDSeQQIw45QHzZqePEIWthX2YRbbHYnnHIc2HfdZZ1FXHhcJY6cMr8omMLGX5xOGlhGYfvCg9jxCFLHTg8pIFDbpbi8JACDoEZxPdYQ5sBm2cccrPUm07lF4fFwAEinwuD2Axe/bI1nQNLHTg8pKCDnaUOjMSXnOLhyuVwfnngpj0ODx/361mBPksdXnPqmHHIUoe3HHsaWP84ZCb7RWkKeLaH5TfhtYBEljq85NhksX3rHLhpj8NDEvkyM9nvOJa2mQW0h8xkvwOH1iY56OEQbOGQm/begUO74aF/e8iSGw4PCeCQm/ZeYhDbqHHIAeJb2MM+dnvIUgdmDynYQ2YQ33Cq2HE4BoiMw+jDwyZyHM4bzhiIkR9b6ypC4pAXWMRuDIW9ObABccgMYvRAtB4e+schz4V9w2kGiBKHALtfsRY2dnNoVwMbxi9zgBj/sTcH1rc95ADxTcc2ix0kPgSe6hD7qV+Aw1kLywxizAFiGy8OYc8g8oazuMPD/g32cGCpA4eHwXWw02GpQ8RO2QGLHaSews1SkbOHn8Y+DssAfpm1sHHj0LrIIRgOuVkqZhwW1lnsUDjksV8x49BBeOgYh3D93yx1iPo09s2hDg6f/3CAnRaWT6THvshh8D1nCXZaWE5VIj0FOPDLGvNtbP54HvsV73HAYofC4dQsxUCM89RvwiE3S0WbL7cOwkOtuXNgEYeshY2VtRnXVUBQHHKzFB/xKeFNOGQtbKw4rIZAftlJfsRSh1iB6ILFDmUPWeoQ7XEhcghnD1nqEOtxwmIH9MscIMZ5quFlOGQmO8rjJjwMiEMOECMND1+FQ54Ly+EhDXsI3CzF4SEBHLIWNj7u0EmLVLC+ANbCRotDR+xhUBz2LHWIDocOJjkExuHAUocIjysshIwPOUCM79TD+/JlljrE55jbgPawcIVDbpaK7Ywa2PfZQ26W4vCQAA55s1SE4eH7/PIUIDIOOTwMj8OOYRgbewhvxCGwFjYqHJaDixap8DhkLWxcOKyHN9pDZhBjO6MGloA9BNtumbWw0bGH77SHwFrYmNhDeGV8iJRZ8KFyKodACDbPgZulIgwP34bDvRaWcRjJcaaBNcehpSiBpQ4xsTauWqQoxIcsdYgHhy7Dw9A4ZC1sLDAUTsNDTRyC9QCRmexYzKHoBiBjD22OhB147FdMOJxEDvBOv8xjvyJisYdX+mVgqUNcx6HIISAOgQPEyBxzS8YeggvH3DKTHcVxqIHVxCG4CRCZyebwUBOH1sQWwEx2hOHhm3nsgZv24mAPW3o4tLrwkcd+xcIevs8ewilA5EMeh47Dw9D6wzHoZAYxAhzWw9vjQ2YQYwBi83YcTgwiH+LHqQaWCA6ZQaR/iv79OGQGkf6phvfHh8wg0j+N06JeMN4GmEGMK02ZNbDwNnsI3CwVFWtTwKbTe61fBl4cQByGrnbQU8MhB4jUcVgvodSb7SEHiOTdsmg3BMJ77SHPhaWOw68GFl5rDwF4Liz1U8IV0fE+HPLYL9qnXhH4YhxOQGSpA2nH7FgDO56SQD2FA0TaZw4PwWmISAGHw9hNz0ikHx46xGFBAoccIFJOlysPAAi59/aghWUcUoXhpxnSiA9ZC0sah841sGT8MjdLUcZhAangcOBmKdrhIUAiOOS5sHRxWM+1hjRwyFIHwiw2pOKXmcmmzmKnYg+5WYosi+3j8ZPBIW+WonrqlHA4amEZh0TDw6RwyAEizWzZ9aAvajjkxQEUYShOIof3x4e8OIAqe5gYDlkLS9IgtmnhkDdL0TxZN0BaOOQAkeIpIC0cDtxNT/JUQ2rx4aiFZSBSO00aOPwKOXizFNHwMA0cHgNExiG98DAxezhpYRmHiYaHlHDIzVLkSGz3c2DD4/B3khk3S1HDYda/H4cXDCI3SxHDoS/2kMJc4t3XuMRMDIf18GIc3jfdcImZGA4bH6161HDI3fTkgNj5giGl+JA3S1E7ubfwMCwO4WwmmUGkxh6mgUPYXej4H1xiJnV8FZdJ2cPxNGwPCWUpoksEhz+Hm6Uo4dBTixQ5HPJmKVo4LIdU7SGPW6IDQ28tUhRxyOOWCCGxTRWH3E1Pij3s54FzAOnhkJul6JzS9S4zwn6ZpQ50js/wkBwOWQtL5rTp4pClDnSOPw0sRRyy1IEKe1hAyvaQpQ5Jhofk4kMOEImYQ58iB3o45ACRCg6zLm0cMpOdYnhID4csdaCBw2pICYfAUgeipxlStofT4gA+BAxilyYOgQNEUsenBpamPeRxSxROOaSNQ2YQkwwPKeKwZRyGDw9bejj0a6Jh6BmGyYWH5HAIzCCGN4betkhRwiH8/BcziMFZ7HpI0R7C8dfMIAY/bao4XJpxYPwFM4ihj18NLMk8ZYQiLw4IzR5CmvYQWAtL6ngPDwnyNv+g5LFfqYWHFP0yb5YKni/3jEPgubDBWRv/4SFBezhrYRmHKbGHJHE48ArcwDhsGYeshQ0PQ98aWLo4ZKlDSBwWwDhkqUP4Uw0kcVj4xyFLHUKeZhgGYByOzA0HiAEdczcA43CE4SR14BAx0Mn74Y3xIRiEhyx1CHgCsNjucAjGOGQGkUB46J0hcY9Ds8ObpUKxNiFYbKr1FNbChsNh1r8Hh/AYh8CLAwLhMEh4SNYe8uKAUDisB8bhDog1YyLMaRmHhwCRERHkzOEhePN71HHYZ4yJEGcWOTAOt49YcpNKiBMmPKSLQ26WSik8JIxDDhDDhYeMw+/pucQcoJgShj30iUPQ4rmBS8wBcBiKPaRsD1mDGMIgtu/DIXCAGB0M855xyAxi+BPK99HlsQcetxTgNC/CIcBzTfbKIDIykmAPnfSnAFgyibx6NAB7CK/BoaWokcct+T8FvMgeWsMhb5byfUKxhyT7l7/unQNEz9WUlnHIAWJ4HIqecXgZILI59IrDcOGhbxzqXSiPW/KLw2pge3ijQeSTAovtDod2LDwHiF4NYvc6HFrisrnE7PPkwH75Bs7MIHo8AcNDtzgECwEi4zCF8JC4PRx30zMQEwgPaeOQGUSfJyB7SN4eMoPoyxgGZQ/J45AZRH8sdmPdm70Ih8wgejOInUscQuQ47BkhCbCHjnAI9l4pnseZAnvo3B7CY9PO3fTvZg8hjnx5HNjOQHw7exgBDrmb3lN42DMOpYkKj1vycrYBS8A45AAx3KkHtofSwxt9fJDYgcPDCHDIG3184DBweEgeh7wT3A8OKyCPwzLsJ+QSszf2EBiHt/aQu5gTYA8jsIeTBpFDRMdn0h4C20NFgMg4dHyqge0hIkBkHDo+7fi+Mw5VASLj0Hl4GDhfLsnbQ25Scc/aFMA4ZAYxNAxF6KJeHH6ZdzG7NoefjnHIDGJ4HIYu6uH8cqh5sF8ccoDo9oR3y4RxuIckM4hOT8c4vLeDS2zI2i/nJwfGoTI2nLVfHwbiq90ydb8MXNrzQWIzDnH2kEt7DrPlEhiHKmO42EPu2nN42mEIj8QignwZeKyDw5P1BMxhBP16a8bM571ZSjw4ZMf85iwlDr+M/aB8DLKUamAcSlPkE6fNIsQ3m0PSOgc4iL8Yhi4OEXMYi1+e5ovweaU5hJjiQ+C5Dk6SZTg5HraHbBD9JylZTwGDNHF4e2N6wRM5LeOwGagc4vv1vvU9nkBn/+TAOETicH+nmMu2bA9bW7EhPP7LWBya/6S7aRWgg0OYvk3J2LHN2QCJLAXisYfAfSq2vXIvMxNecwGIYP7hZg+BZYhvrKSQxyGcTSPwfnqb1KGV4C4Nv7xzytNh+Zc1yqakwmDPIWok9hAWz8yNKpYOHQY7FnsIu4SFq3uWrKHoB1qHPA5haWJe/8GzbmzAsKPC2ERjD+HERXKnigUYtsMQrz2EQDCE/a+ZRHwOw7WsDMA4NPfSPP3LGmPD8eGjaJHJm0dOedIcUooOA+MQDP7oxN5AyeNuzIHYUHPJMdrDLxD5PIAhPSjG05/yFT78A7Fgi2iEQoKZMmUcgtIo8uh2k5P3RGE45CgcQlgr+JutMBBNTgm0kpPdpyGNQ4k9HDhG1HbKVBQ2cPEfiOqERxzif864zYIjRA3u+pN19Lzx1z7TwqEWkzi0DET8KQg+w53lQQhL819JKpHKCsti0QaxJWlMvgex2zgjeAkze8NBIs4lixK+dCEQtIYjDj8IHA4k/fJ4GY1gJlGFxKIjWEA5PU3MddC9hP9P1hcMQ+nTyzviLnk8PcKaeMchoB3zpJFts9X/8PlFIenAEHY4VJ+e6DXMteZx4AiD8K6aDN+lXJQPSsvXhXxT5CnzlKz8J84lI/EChRVpFMLus6G6PRrSr9J8OT1nzmcUlv2w7+0h/QxRVdqaOgznMJEbVw6sb7dGLREc3NDpIgIcjv65YVp749oaoErVwBXpgbPwQByIq3cGDhO39GSIwxLOOMSkKUJ8+giuBRY2kVE4Vk/iQOFmsSscDhtqpvwmRJzDxLQrLGLUugJxHJ5qjJDhcFgS+ujXxhA27zwMTZYwDLN2jVGIY3CfyGPXvGdA/d3aiLJ5TKJItMAy9oTGkyVvT6/5ICfwd0M8J+GEpex3AUocKFyGYyNPFRUMx6fQpccmFt0ZhUDdOS9YxJOihOmnX2O4lz8kFBhuIFzhBxEIHMZPqTGfo48Eh9sfSMw5i1/eOh7+EOu6/oPImiDgZH9+SVoSQeI0suacnkSDw17H6kcUH27/GsPEl6tkxcZb/yARYsGi1hKIjrAnltE5Q/f2MLHol5cvJrpm/6CEDg7LIc4z8dov562XbVu/OASIgMHRHGcJsQLx/7yy415svPWwW4gZ3/PRtBL1EC8Q5/7S923NnXnraCE4zLUUzdePvqhXAsQ3CnHybu9244wNUQNF4jCIP3khXCbR0IjPm6rOWQvxGsHv6bSfiIj1jfsSBO9xzOvq5OiRaOCmGhpoMv2rL6qwjI14+/wkZnNo4AkiiQdlf+YNYeLYiPeWY/A4xKeN9GJh/6uo5Q9iktXIFQxAww+hvldrEq+LjOKAEe1vuSQssSbJX9464rOu7czN8sb6BZ4AAPpo55BsvLXbl9XTgzBeyBRHygxyimc8EYaJYuKtYy0iX9tE4xCpCvHWWMbn3Nw3hYlxmcX8OjCMFJj/H7syvxdd/K/hCsfIwsSRt37X6R7cjSIusP14gn09FiJq65tQ+CYgmlT09qeN3Bh+W3sX+UMMOJz11q/C4QDPtsZmEPM7CNsAkiXgjyJhmWQ1LwgJD5H603Xuddw4/I1SqPPaWzuonBGIojdv9xo9NgAxpyqHx7kOgqArfxCLrAbWNat+iAUfuGwf35wcqL1fRn9111tEl9de5oSgsAakzSHYog53JOKr8jaaYeKkHReVBm9NvGkejtFRaSM/7IY3AXEJE3NyOBwFDQPp0V3GN7y1cpNyeJs9HH8xztcm5J8XQQPtFMQwRgdLuWFNw4ZZTl2AkCRsrp5A9MKaiwcGw5OCXnjPDGcLZjeOnhzgmDqHbusbP0LdD5HNMdS53a291xVeYg3PlhEqAs555K3Js4LmT6+3eIMrcub+ub9YFgLln7BV5y9vDYFeSMe1BKsZYRe9+fuNnneDE4M5Z9HAAYbvM4iV1Zfcn2cGP9/+q06cnHOgwHBrxNt/LojcBjoKDpcg5oUx9Jd1DVNhqTYBxm09OXYc9tZvrO8Q0XHyCEfS2O/eSDEHhsNum+9Lc+Xc/p1r3naXJrZue/xd4RWHebsnpm6LKBDz7R3reQ5OP7z6QOevwjLuZXQINyCCw9rNzXuN64ALzz9aJR8VlhHpVf8qyF1gEFzkKBvVBc4NecCkfK2wOOdwyu6d4eCJnHWQowTJVSDEvQPnCUvewnuCwHtLYpvADqZ4AC9E4reNalUZQOuswiJ+A0P7byENUIOFTgDZeVvSfH5uywZTRwnL1Ij3Li9ye9z6FdG9GYewyPId9LAsc0JizDqM7mntOt17HRDPscD8j8q6by66vc2V4hCiv43Nx/UR/YthuMWKVissYuWt153RLydih6H1wMPm8PKbuPHahTWfvOqtX47A1Rp2XsoBxfD693mhcdrHCYsQq956SAGDMwx74acuVb4chF8gzp0Djxvx/PSdUGFs+sxXfbR68/38ygFXXvtRhSX3tvgEaMAQPLaf1UMyB0xbncXcAgU+EhNCDaf/MPQl5hSJAHFZ6mzY6vxvRZdGvMGLmpLIPfM8oKBJwxguvLZBhUVMjXhr5dBxqgxUblefee45E/XbbeHWvzT9Qz9hWfTWvlBCgBPyGxsm5ZqHLbwbp4RpJCwLbw3eAEKBm+yDTMiovKAgBIV9wuHyr67EB4YNfCc0pEIc+nfKgVqn/KEQrt30VGFB3OpJ0PDi4sn1lfXBZqiVr3/H4RgtooQ4I2+d3AlnDaeMMK03fgkT5UrXNkEUDoPDLoDwLSsUqImtyLfYxylMvE1Y5lJyesbQi8JGmhf2L8EhKJG4ofE2YRFViigcb1AjQg/wy7r33E1FzrKlv9AWP/mKmBrxUkThOGmTwGRd0Xn1meDj+8LNT/suSfttdS7aJNOTeQw7hRHPonnfK/7TPbWFh+tmidMw2aLpE9G5/twpoLJ94SU1vt20Ixmgtj+zS1iyBoYUYThASNrwrYz2DocX7mfXu7J+qZvDROEvW6MHQ1qL4gogcEtsBo+AG8A1N92/XvVxf8+pbYkLnjbbni6tcLLrb/dN/irWQPMOlR9qZ8xWINj9sIdiLW0CbK26VQK27+e2k1wjLAKNLrY+O/AWh3D1paVtQHTpGcOW4g5h8XlHtA46u+C3ZUni9QYRfiaHEl3bOtX436K2Q+Nwq6uKNi1rCMWH7hFVxEA0+eBQEqIMfN2TbesMYSQWXeT3GTT+Koz1/feWlSQeuqKMwZnAqRNRwsMyumALS/I3r5g5/Bex7dW08mbvVuG40VWId/TSInjYWnyiOFmbBhCPc63EJ+tf7wnGenLxieUkUeaaqgnifeNWQP571BOUg4f6FL0lN+DJxeL5wp00sTnOVxNvr+6NV1+KT1QHma4AkLcB+w96XswgUukb2yUokQFxMolA3hbukl89OgeuRpG/mMye9pRlnwhP5lH5AP6Beym8K+C9KIwoQTlZh6L3hTDvy6d+k5SnGRplBI+fLU5j+I0SY7B0oP8Xmush0G9UZk91vOIT9Sla6hg0DCfvnkv9Jju47Hsb+lLEl6Ccyys97o2LIUwEWZKyuID+fcZwdslx4/DfVTXUXnH8E7j+Esi6g6q3obCL3CVvtJooO2oYM/ub23ZSWV/Gm5TZ4wVX4vMOHI4C2Zo+nwHoMOEg9/o95ZuMYZN/XnWK+BheuLcRhdT8t6+QO7wkPzHKV8gh73Iw7FALoTCI8AYUQsyUoby+En1RBRCTT19Q3Zsow/xttnBT4XROwQJ+gKhuHo++ure55PfhcHq1YshXlI9IPfo08laV97rkqPOV30qKEogxV/dWl/zmI6Kf3TsmKYioqYoWhKCaRf+akzcxwxC3MylWZfZUxXtlfnJJ4XQxIO76qxUuJ4uyaXGq4pWfdE6c+crI2XQCF39ESGZPlGGVJQTDkcJpIrOEWM4m2ureWsUTIh0cijjqK5ecDfIxxcXdQHIuee+cY+Rs0CY/Ju5mq+KJJJEY3VAmrYkatb/PZeEbvJ0ylJOJMa2jg3FFgwYQfSmzn5YzE3bJXyRGRSZWepdXRWEQN5csPkmfsovFHOquColBd/OGXryk8hX9JQ3iU8SAwr5MNT35JRNjMBx3HctyMpt8zYhd8v6RVUAehpDrm42C+pAGdsnRiR8qk/erJu+S+ZzzlZ607eiMfBdZMjv2iTUu85WGshczNB0VWWM4LUvlwPCq5lx2RDvddArLp5ero2kMoWYIyvIVon7MfHtS6Q5KD1xykzPYYstXwICz+XI3vgyiztSeKT9hexhbfWUqLH+IGcRDdRnQgGSXjGa1CYq1qydXREyZ3eacn2Dp35aWOeyyJ16sAI/WUGUMO6YMtfjf3qqmxG9h2SOZPU3CA+zQvLkjlG2hhnPOyZCJmAEO8otxTGbPMARVVLi2x7NP1gLiZb4CIWBoUlimRmYn1B5vv75CIl8BC+s1g8/MnijDjF1yvPkKdoBDUO4GWcXjE299BR5xNmuUEVKIyPmJnXwlvM5GPL+OIlTCDykMkXt9feX/KZZWEkzRuMYh3MKwzdkW2iETIVTmrNgMoHFyCGPO/10yczW2nPNFv72nxwq5tZcpjEVv2CW7ra/EwtmsL5N37mZ8UzlLtp6vtBAAhs8Ky4+4GwtDGlhY4yRf8WxQ4HFh+URmdx5T5nViDQPRvkn03L8CTwvLYcnsWevKOLQOROF5Ptg/6O1GV97I7DFLZpfsncIhn6Ssx5UQEX4Cw4aHNDg+uT+j0tumPNyT2TxE7i31FbBZWPZOZnOW7DFfEX7yldb+43RNZqc91/Wl+UpunfQQnwwcG8O+YoS8KV+xV1g+nsqpMYSG5V2enbPDfAWWZgAnn7xz6ZK5iveGfAX2SYqrYL905pLHLJm5mlfkK7DnbISTT+2KzJ4V1wzDIKfo3AARBncMXOHCFgLLu8IeJ3owcMHZ7Mhs+1kyE9ehnXNmWQ82DUgYXAb8uXUUMnH9vnwFxkfbuHywNslslneRIhN7y0h0WJIQFsnsL3HNOCRxrJKJU2HZ6YO1R2aPtWTGIKEw0V6/vQOdzflkvYUVoWOW3PEoQ2I4tEcmuuRstpCWs2QmEwPobH5eHAsflSlDmjZRWCITwYdu6jmZzR2hhL2zYb4CbtWvV5+1ee6SOS4kjMSHzaXOCss/GT48yU9Y3kX+PGsudc/ZbJynOXHdseI6inylpczZ7Lgbw89YMVcTSb7ygEz0R4WURsYQWnbJETnn1sDdOdbZPDaIq0tmFL48X4GxN8rfKfWzZG6Cig6JiPoK/Dzpxme1VofMntZGtWwJo8xXukELieCHwt59QC0UskuO1jnrNJcCeKKwd5+w1aAMa36i8R6d+sq0GcDzx8O7ZK4lx20S8RQODIXvTyfqARXEjrVkdslxA1GSr4C33qhb7gawxDU/y/idMzIvDVEtq9RpVMMYfMtBOecgTW93ZPZmJ3l615vOXXPp7quedDZ47mb8bCzveluYeN1cCiEKyyjuZpN38XkVDv/zlf66aR7CcDZb9AqsuE4sX2klsViwlqMr7mZ6Ndglv9Mm3pGJ0yCRNlwb8LVBbLgv+c1gbK7qeRCGs1lChpMyG1hxncL5ET9MOAyXEIiJzD6aRO5LTuHUP3Iv6MNWb8sDDnlUSCK587G+Al4GOEjPgcxmRUMyQPxUcNbZhDVA5So8Y5ecFhL3zaXedTYXH6hbmqBGl8w+OSWTuKuvEKhazNW9OUtmHKaFxS1fIcCRjNU9YJecIgy3DRIkhkvnLO9K1jXPzaVAIj8VTFwn7pwrQejF4JOqVcwtPP8/T1LKRG0kZkgAAAAASUVORK5CYII=';
async function shApplyWatermark(buffer, mime) {
  if (!SH_WATERMARK_ON || !sharpLib) return { buffer, mime, applied: false };
  try {
    const meta = await sharpLib(buffer).metadata();
    const hPx = Math.max(24, Math.round(meta.height * SH_WATERMARK_SIZE));
    const dark = await shLogoLayer(hPx, SH_WATERMARK_OPACITY, SH_WATERMARK_GREY);
    const lm = await sharpLib(dark).metadata();
    const left = Math.round((meta.width - lm.width) / 2), top = Math.round((meta.height - lm.height) / 2);
    const layers = [];
    if (SH_WATERMARK_EMBOSS) { const off = Math.max(1, Math.round(hPx * 0.018)); layers.push({ input: await shLogoLayer(hPx, SH_WATERMARK_OPACITY, 255), left: left + off, top: top + off, blend: 'over' }); }
    layers.push({ input: dark, left, top, blend: 'over' });
    const out = await sharpLib(buffer).flatten({ background: '#ffffff' })
      .composite(layers)
      .jpeg({ quality: 94, mozjpeg: true }).toBuffer();
    return { buffer: out, mime: 'image/jpeg', applied: true };
  } catch (e) {
    console.error('[shopify] logo could not be added:', e.message);
    return { buffer, mime, applied: false };
  }
}

// Cleans up the REAL front photo and CHECKS the result. Returns { buffer, mime, model, qa:{ ok, attempts, issues[], warnings[] } }.
// The pack artwork is kept as photographed - nothing is drawn from scratch. At most SH_IMG_MAX_TRIES tries (2) and
// SH_IMG_MAX_REQUESTS picture requests (2) per product; the best picture after that is the final one, with the logo added.
async function shEditFrontPhoto(p, front, opts) {
  opts = opts || {};
  const started = Date.now();
  const budget = { left: SH_IMG_MAX_REQUESTS };
  budget.tag = 'stock ' + p.stockid + ' "' + String(p.title || '').slice(0, 40) + '"';
  const frontHash = (() => { try { return crypto.createHash('md5').update(Buffer.from(front.buffer)).digest('hex').slice(0, 10); } catch (_) { return '?'; } })();
  console.log('[shopify][PICLOG] ' + budget.tag + ' == PICTURE RUN START | front photo id=' + front.id + ' role=' + front.role + ' ' + Math.round(Buffer.from(front.buffer).length / 1024) + ' KB md5=' + frontHash + ' | image model=' + GEMINI_IMAGE_MODEL + ' | max tries=' + SH_IMG_MAX_TRIES + ' max requests=' + SH_IMG_MAX_REQUESTS + ' | image fallback model=' + (GEMINI_IMAGE_FALLBACK || 'none'));
  let best = null, prev = null, fixes = [], lastMs = 0, lastErr = null, tries = 0, textFault = false;
  for (let attempt = 1; attempt <= SH_IMG_MAX_TRIES; attempt++) {
    if (budget.left <= 0) break;
    if (attempt > 1 && (Date.now() - started) + lastMs > SH_IMG_BUDGET_MS) { console.warn('[shopify] second picture try skipped: time budget used for stock ' + p.stockid); break; }
    const t0 = Date.now();
    tries = attempt;
    let final = null, checkImg = null, warnings = [], layout = { ok: true, issues: [] }, qa, model = GEMINI_IMAGE_MODEL, cur_prompt_kind = '?';
    try {
      const retry = !!(prev && fixes.length);
      console.log('[shopify][PICLOG] ' + budget.tag + ' -- TRY ' + attempt + ' of ' + SH_IMG_MAX_TRIES + ': ' + (retry ? 'RETRY (sends the ORIGINAL photo + the previous rejected picture + ' + fixes.length + ' fixes)' : 'FIRST try (sends the original photo only)') + ' | requests left=' + budget.left);
      const isWeb = String(front.source || '') === 'website';
      let raw;
      if (retry) {
        budget.kinds = ['CORRECTION prompt (original + the picture to fix)'];
        if (opts.onStep) await opts.onStep('Picture: correcting the faults the check found…');
        raw = await shGeminiImageOnce(shEditPromptFix(p, fixes), [front, prev], 'Correcting the picture', [], budget);
      } else {
        const stages = (opts.chain && !isWeb)
          ? [ { k: 'CAMERA step 1 of 2 (remove prices, dates, watermarks)', t: shEditPromptCamera1(p) }, { k: 'CAMERA step 2 of 2 (remove hands, background, shadow)', t: shEditPromptCamera2(p) } ]
          : [ { k: isWeb ? 'WEBSITE prompt (watermark only)' : 'CAMERA prompt (full clean-up)', t: isWeb ? shEditPromptWebsite(p) : shEditPromptCamera(p) } ];
        let cur = front;
        for (let si = 0; si < stages.length; si++) {
          budget.kinds = [stages[si].k];
          if (opts.onStep) await opts.onStep('Picture: step ' + (si + 1) + ' of ' + stages.length + ' with Gemini (about a minute)…');
          try {
            raw = await shGeminiImageOnce(stages[si].t, [cur], si === 0 ? 'Tidying the front photo' : 'Tidying the front photo (step ' + (si + 1) + ')', [], budget);
          } catch (e) {
            if (si === 0) throw e;                       // nothing made yet: the whole attempt failed
            console.error('[shopify][PICLOG] ' + budget.tag + ' -- step ' + (si + 1) + ' failed, the picture from step ' + si + ' is used: ' + e.message);
            break;                                       // later step failed: keep what the step before made (the check will judge it)
          }
          cur = { buffer: raw.buffer, mime: raw.mime };
        }
      }
      model = raw.model || model;
      cur_prompt_kind = raw.promptKind || '?';
      console.log('[shopify] picture stock ' + p.stockid + ' try ' + attempt + ': ' + model + ' answered in ' + Math.round((Date.now() - t0) / 1000) + 's');
      console.log('[shopify][PICLOG] ' + budget.tag + ' -- TRY ' + attempt + ' picture came from: ' + model + ' using the ' + cur_prompt_kind + ' (picture requests used so far in this run: ' + (SH_IMG_MAX_REQUESTS - budget.left) + ')');
      const norm = await shNormalizePack(raw.buffer);
      final = norm || raw;
      // The check reads a SHARPER copy (2000 px) so tiny print is judged fairly; the published picture stays at the standard size.
      checkImg = SH_IMG_CHECK_ON ? ((await shNormalizePack(raw.buffer, 2000)) || final) : final;
      if (!norm && sharpLib) warnings.push('the picture could not be set to the standard size (pack edges not found)');
    } catch (e) {
      lastErr = e;
      console.error('[shopify] picture try ' + attempt + ' for stock ' + p.stockid + ' failed:', e.message);
      lastMs = Date.now() - t0;
      break;      // no automatic repeat of a failed request (money)
    }
    let unverified = false;
    try { qa = SH_IMG_CHECK_ON ? await shCheckPicture(front, checkImg || final, p.title) : { ok: true, issues: [], fixes: [], textFault: false, summary: 'check switched off' }; }
    catch (e) {
      console.error('[shopify] picture check failed for stock ' + p.stockid + ':', e.message);
      unverified = true;
      qa = { ok: false, issues: ['the automatic picture check could not run (' + e.message + ')'], fixes: [], textFault: false };
    }
    const issues = qa.issues.concat(layout.issues);
    const ok = qa.ok && layout.ok;
    console.log('[shopify] picture stock ' + p.stockid + ' try ' + attempt + ' checked in ' + Math.round((Date.now() - t0) / 1000) + 's total: ' + (ok ? 'PASS' : 'FAIL - ' + issues.join('; ').slice(0, 300)));
    const HEAVY = /background|artwork|colours? differ|shadow|price|date|batch|watermark|logo|cropped|tilt|not centred|standard size/i;
    const score = unverified ? 50 : issues.reduce((n, t) => n + (HEAVY.test(String(t)) ? 10 : 1), 0);   // a wrong background must never beat a few doubtful words
    const cand = { img: final, model, score, result: { ok, attempts: attempt, issues, warnings }, promptKind: cur_prompt_kind };
    console.log('[shopify][PICLOG] ' + budget.tag + ' -- TRY ' + attempt + ' RESULT: ' + (ok ? 'PASS' : 'FAIL') + ' | score=' + score + ' (fewer problems = better)' + (issues.length ? ' | problems: ' + issues.join(' ;; ').slice(0, 900) : ''));
    if (!best || score < best.score) { best = cand; console.log('[shopify][PICLOG] ' + budget.tag + ' -- TRY ' + attempt + ' is now the BEST picture so far'); }
    else console.log('[shopify][PICLOG] ' + budget.tag + ' -- TRY ' + attempt + ' is WORSE than the best so far (score ' + best.score + ' from try ' + best.result.attempts + '), so it is thrown away');
    if (ok) { best = cand; break; }
    if (unverified) break;     // another edit cannot fix a checker that did not run
    fixes = qa.fixes.slice(0, 12);
    textFault = !!qa.textFault;
    prev = checkImg || final;
    lastMs = Date.now() - t0;
  }
  if (!best) { console.error('[shopify][PICLOG] ' + budget.tag + ' == PICTURE RUN FAILED after ' + Math.round((Date.now() - started) / 1000) + 's: ' + (lastErr && lastErr.message)); throw (lastErr || new Error('Gemini could not tidy the photo')); }
  console.log('[shopify][PICLOG] ' + budget.tag + ' == PICTURE RUN END after ' + Math.round((Date.now() - started) / 1000) + 's | FINAL picture = try ' + best.result.attempts + ' | model=' + best.model + ' | ' + (best.promptKind || '?') + ' | ' + (best.result.ok ? 'PASSED the check' : 'did NOT pass: ' + best.result.issues.join(' ;; ').slice(0, 600)));
  best.result.attempts = tries;
  const wm = await shApplyWatermark(best.img.buffer, best.img.mime);
  if (!wm.applied && SH_WATERMARK_ON) best.result.warnings.push('the Hallan logo could not be added');
  console.log('[shopify][PICLOG] ' + budget.tag + ' -- LOGO: ' + (wm.applied ? 'added (small centre symbol: size ' + SH_WATERMARK_SIZE + ', opacity x' + SH_WATERMARK_OPACITY + ', grey ' + SH_WATERMARK_GREY + ', emboss ' + (SH_WATERMARK_EMBOSS ? 'on' : 'off') + ')' : (SH_WATERMARK_ON ? 'NOT added (sharp ' + (sharpLib ? 'is loaded, see the error above' : 'is NOT installed') + ')' : 'switched off by SH_WATERMARK')));
  return { buffer: wm.buffer, mime: wm.mime, model: best.model, qa: best.result };
}

// Generate whatever is missing for one product (or redo a part when forced).
// part: 'all' | 'text' | 'image'.   Needs at least a FRONT photo taken with the camera button.
async function shGenerateOne(r, by, force, part, opts) {
  const p = shBuildPayload(r);
  if (shGenInFlight.has(p.stockid)) throw new Error('This product is already being generated');
  shGenInFlight.add(p.stockid);
  try {
    const existing = await shLoadContent(p.stockid, false);
    const legacy = !!(existing && existing.description_html && !existing.has_image && !existing.image_source);   // made before photos were used: redo it from the photos
    const haveText = !!(existing && existing.description_html) && !legacy;
    const haveImage = !!(existing && existing.has_image);
    // part says which piece this call is for: 'all' (default), 'text' or 'image'. The portal asks for the text and the
    // picture in two separate calls so that neither request runs for too long.
    const wantText = part === 'all' || part === 'text', wantImage = part === 'all' || part === 'image';
    const doText = wantText && (force || !haveText);
    const doImage = wantImage && (force || !haveImage);
    console.log('[shopify][PICLOG] stock ' + p.stockid + ' shGenerateOne: part=' + part + ' force=' + !!force + ' | already has text=' + haveText + ' picture=' + haveImage + ' | will do text=' + doText + ' picture=' + doImage);
    if (!doText && !doImage) return { status: 'cached', needs_review: !!(existing && existing.needs_review) };

    const photos = await shLoadPhotos(p.stockid, true);
    const front = photos.find(x => x.role === 'front') || photos[0];
    if (!front) throw new Error('No photos yet — open the camera button on this product: press "Pull from website" to copy its pictures from the website, or take the FRONT (and the back / ingredients) of the pack first');

    let needsReview = !!(existing && existing.needs_review);
    if (doText) {
      const t = await shGenText(p, r, photos);
      await shSaveContent(p.stockid, {
        short_desc: t.short_description, description: t.description_html, ingredients: t.ingredients, allergens: t.allergens,
        nutrition: t.nutrition ? JSON.stringify(t.nutrition) : null, storage: t.storage,
        seo_title: t.seo_title, seo_desc: t.seo_description, tags: t.tags.join(', '), pack_desc: t.pack_description,
        needs_review: t.needs_review ? 1 : 0, review_note: t.review_note, text_model: GEMINI_TEXT_MODEL, generated_by: by || null
      }, { stamp: true });
      needsReview = t.needs_review;
    }
    if (!doImage) return { status: 'generated', needs_review: needsReview };

    // Records the result of the picture check in the review note (and the review flag) so the preview window shows it.
    const noteAfterPicture = async (issuesText) => {
      const cur = await shLoadContent(p.stockid, false);
      const base = String((cur && cur.review_note) || '').replace(/\s*Picture check:[\s\S]*$/, '').trim();
      const hadTag = /Picture check:/.test(String((cur && cur.review_note) || ''));
      if (issuesText) {
        await shSaveContent(p.stockid, { needs_review: 1, review_note: shStr((base ? base + ' ' : '') + SH_PIC_NOTE_TAG + issuesText, 900) });
        return true;
      }
      if (hadTag) {
        await shSaveContent(p.stockid, { needs_review: base ? 1 : 0, review_note: base || null });
        return !!base;
      }
      return !!(cur && cur.needs_review);
    };
    let img;
    try { img = await shEditFrontPhoto(p, front, opts); }
    catch (e) {
      // Could not tidy it: the real photo is kept so the product still has a true picture, but it may show a price / date / watermark, so it is held back
      console.error('[shopify] photo tidy failed for stock ' + p.stockid + ':', e.message);
      // A picture is already chosen for this product (for example the one made earlier): leave it exactly as it is, only say that this try failed.
      if (existing && existing.has_image) {
        console.log('[shopify][PICLOG] stock ' + p.stockid + ' tidy failed, the picture that was already chosen (' + existing.image_source + ') is KEPT unchanged');
        const keptWhy = 'a new picture could not be made this time (' + e.message + '). The picture you had before was kept unchanged.';
        const nrKept = await noteAfterPicture(keptWhy);
        return { status: 'generated', needs_review: nrKept, hold_website: existing.image_source !== 'edited', note: 'Picture not changed — ' + e.message + '. The previous picture was kept.' };
      }
      let std = null;
      try { std = await shNormalizePack(front.buffer); } catch (_) { std = null; }   // no AI: only centre it at the standard size on white and drop a floating shadow
      await shSaveContent(p.stockid, { image_mime: std ? std.mime : front.mime, image_data: std ? std.buffer : front.buffer, image_source: 'original', image_model: null }, { stamp: true });
      const why = 'the picture could not be tidied (' + e.message + '). ' + (std ? 'Your photo was only resized, centred on white and cleared of any floating shadow' : 'Your original photo is in use') + ' - it may still show a price, date, watermark or small print.';
      const nr = await noteAfterPicture(why);
      return { status: 'generated', needs_review: nr, hold_website: true, note: 'Picture not tidied — ' + e.message + '. Held back from the website until you check it.' };
    }
    await shSaveContent(p.stockid, {
      image_mime: img.mime, image_data: img.buffer, image_source: 'edited',
      image_edited: img.buffer, image_edited_mime: img.mime, image_model: img.model || GEMINI_IMAGE_MODEL
    }, { stamp: true });
    if (img.qa.ok) {
      needsReview = await noteAfterPicture('');
      return { status: 'generated', needs_review: needsReview, picture_checked: true, note: img.qa.attempts > 1 ? 'Picture checked and corrected (attempt ' + img.qa.attempts + ')' : '' };
    }
    const why = img.qa.issues.join('; ') + ' (still there after ' + img.qa.attempts + ' try' + (img.qa.attempts === 1 ? '' : 's') + ' - this is the best picture that could be made). Compare it with your photo; use your own photo or tidy it again if needed.';
    needsReview = await noteAfterPicture(why);
    return { status: 'generated', needs_review: needsReview, hold_website: SH_IMG_HOLD_FAILED, note: 'Picture may need a check: ' + img.qa.issues.slice(0, 3).join('; ') + (SH_IMG_HOLD_FAILED ? '. Held back from the website until you check it.' : '. It is used as the final picture.') };
  } finally {
    shGenInFlight.delete(p.stockid);
  }
}

// ---------- Shopify: picture upload + filling existing products ----------
async function shUploadImage(buffer, mime, filename) {
  const data = await shGraphQL(
    `mutation($input:[StagedUploadInput!]!){ stagedUploadsCreate(input:$input){ stagedTargets{ url resourceUrl parameters{ name value } } userErrors{ field message } } }`,
    { input: [{ resource: 'IMAGE', filename, mimeType: mime, httpMethod: 'POST' }] }
  );
  const res = data.stagedUploadsCreate;
  if (res.userErrors && res.userErrors.length) throw new Error('Picture upload: ' + shUserErrors(res.userErrors));
  const target = res.stagedTargets && res.stagedTargets[0];
  if (!target) throw new Error('Picture upload: Shopify gave no upload address');
  const form = new FormData();
  (target.parameters || []).forEach(pm => form.append(pm.name, pm.value));
  form.append('file', new Blob([buffer], { type: mime }), filename);
  const up = await fetch(target.url, { method: 'POST', body: form });
  if (!up.ok) throw new Error('Picture upload failed (' + up.status + '): ' + (await up.text()).replace(/<[^>]+>/g, ' ').slice(0, 160));
  return target.resourceUrl;
}
async function shMediaInput(content, p) {
  const mime = content.image.mime || 'image/png';
  const ext = /jpe?g/i.test(mime) ? 'jpg' : /webp/i.test(mime) ? 'webp' : 'png';
  const safe = String(p.sku || p.stockid).replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 60) || 'product';
  const resourceUrl = await shUploadImage(content.image.buffer, mime, safe + '.' + ext);
  return { originalSource: resourceUrl, mediaContentType: 'IMAGE', alt: p.title };
}
async function shFillExistingProduct(productId, content, p) {
  const cur = (await shGraphQL(
    `query($id:ID!){ product(id:$id){ descriptionHtml media(first:1){ nodes{ id } } } }`, { id: productId }
  )).product;
  const applied = { description: false, image: false };
  if (!cur) return applied;
  const input = { id: productId };
  let media;
  const hasDesc = String(cur.descriptionHtml || '').replace(/<[^>]*>/g, '').trim().length > 0;
  if (!hasDesc && content.description_html) {
    Object.assign(input, shContentProductFields(content, true));
    applied.description = true;
  }
  const hasMedia = !!(cur.media && cur.media.nodes && cur.media.nodes.length);
  if (!hasMedia && content.image) {
    media = [await shMediaInput(content, p)];
    applied.image = true;
  }
  if (applied.description || applied.image) {
    const upd = (await shGraphQL(
      `mutation($product:ProductUpdateInput!,$media:[CreateMediaInput!]){ productUpdate(product:$product, media:$media){ product{ id } userErrors{ field message } } }`,
      media ? { product: input, media } : { product: input }
    )).productUpdate;
    if (upd.userErrors && upd.userErrors.length) throw new Error(shUserErrors(upd.userErrors));
  }
  return applied;
}

// ---------- Routes ----------
// Generate content. Body: { stockids:[..] (max 2), force?:bool, part?:'all'|'text'|'image' }
// Products that already have everything are skipped for free ("cached"), unless force is set.
app.post('/api/stock/shopify/generate', async (req, res) => {
  if (!process.env.GEMINI_API_KEY) return res.status(400).json({ error: 'GEMINI_API_KEY is not set on the server (Render environment variables).' });
  const ids = [...new Set(((req.body && req.body.stockids) || []).map(Number).filter(Number.isFinite))];
  if (!ids.length) return res.status(400).json({ error: 'stockids is required' });
  if (ids.length > SH_GEN_MAX_PER_REQUEST) return res.status(400).json({ error: 'Generate at most ' + SH_GEN_MAX_PER_REQUEST + ' products per request' });
  const force = !!(req.body && req.body.force);
  const part = ['text', 'image'].includes(req.body && req.body.part) ? req.body.part : 'all';
  // defer_website: do not queue for the website after this call (the picture call that follows does it).
  // queue_website: queue for the website after this call even when nothing new was generated (used by the picture call).
  const deferWebsite = !!(req.body && req.body.defer_website), queueWebsite = !!(req.body && req.body.queue_website);
  const by = (req.portalUser && req.portalUser.name) || null;
  const genT0 = Date.now();
  const genWho = (part === 'image' && force) ? 'TIDY button (force, picture only)' : (part === 'image' && queueWebsite) ? 'GENERATE button, picture step' : (part === 'text' && deferWebsite) ? 'GENERATE button, text step' : (force ? 'forced regenerate' : 'generate');
  console.log('[shopify][PICLOG] REQUEST /generate from ' + genWho + ' | stock ids=' + ids.join(',') + ' | part=' + part + ' force=' + force + ' defer_website=' + deferWebsite + ' queue_website=' + queueWebsite + ' | by=' + (by || '-'));
  res.on('close', () => { if (!res.writableEnded) console.error('[shopify][PICLOG] /generate (' + genWho + ', stock ' + ids.join(',') + '): the BROWSER/PROXY CONNECTION WAS CLOSED after ' + Math.round((Date.now() - genT0) / 1000) + 's before the server finished - the page will show "failed" but the server may still finish and save the picture'); });
  try {
    const binds = {};
    const inList = ids.map((id, i) => { binds['i' + i] = id; return ':i' + i; }).join(',');
    const dbRows = lower((await withConnection(conn => conn.execute(`${SH_STOCK_SELECT} WHERE s.STOCKID IN (${inList})`, binds))).rows);
    const byId = new Map(dbRows.map(r => [Number(r.stockid), r]));
    const results = [];
    for (const id of ids) {
      const r = byId.get(id);
      if (!r) { results.push({ stockid: id, ok: false, error: 'Product not found' }); continue; }
      try {
        const out = await shGenerateOne(r, by, force, part);
        // Newly generated text/picture -> queue it for the website (PowerShell picks it up within ~2 min).
        // WOO_GENERATE_MODE: FULL (default) replaces the website's text/picture, FILL only fills blanks.
        // A picture that failed its check is held back: it is not sent to the website until someone looks at it.
        const wantQueue = !out.hold_website && !deferWebsite && (out.status === 'generated' || queueWebsite);
        const queued = wantQueue ? await wooAutoQueue(id, by, WOO_GENERATE_MODE, 'generated') : false;
        results.push({ stockid: id, ok: true, status: out.status, needs_review: !!out.needs_review, note: out.note || '', website_queued: queued, held: !!out.hold_website, picture_checked: !!out.picture_checked });
      } catch (e) {
        console.error('[shopify] generate failed for stock ' + id + ':', e.message);
        results.push({ stockid: id, ok: false, error: e.message });
      }
    }
    console.log('[shopify][PICLOG] /generate (' + genWho + ') FINISHED after ' + Math.round((Date.now() - genT0) / 1000) + 's | browser still connected: ' + (res.writableEnded || res.socket && !res.socket.destroyed ? 'YES' : 'NO') + ' | results: ' + JSON.stringify(results.map(x => ({ id: x.stockid, ok: x.ok, status: x.status, err: x.error || undefined, note: (x.note || '').slice(0, 120) }))));
    res.json({ results, models: { text: GEMINI_TEXT_MODEL, image: GEMINI_IMAGE_MODEL } });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Everything generated for one product (the picture comes back as a data: URL for the preview window)
app.get('/api/stock/shopify/content/:stockid', async (req, res) => {
  const id = Number(req.params.stockid);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad stock id' });
  try {
    const c = await shLoadContent(id, true);
    if (!c) return res.json({ exists: false });
    const url = im => im ? 'data:' + im.mime + ';base64,' + Buffer.from(im.buffer).toString('base64') : null;
    const out = { ...c, exists: true, image_data_url: url(c.image), edited_data_url: url(c.edited) };
    // the real front photo (small version) so the page can show "your photo" next to the tidied picture
    const front = await withConnection(async conn => {
      const rr = await conn.execute(
        `SELECT ID, THUMB_DRIVE_FILE_ID, MIME FROM SHOPIFY_PHOTOS WHERE STOCKID = :id
          ORDER BY CASE ROLE WHEN 'front' THEN 0 ELSE 1 END, ID FETCH FIRST 1 ROWS ONLY`, { id });
      return lower(rr.rows)[0] || null;
    });
    out.front_photo_data_url = front ? await shThumbDataUrl(front) : null;
    delete out.image; delete out.edited;
    delete out.image_drive_file_id; delete out.edited_drive_file_id;
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Save edits made in the preview window. Saving counts as "reviewed" (clears the review flag).
app.put('/api/stock/shopify/content/:stockid', async (req, res) => {
  const id = Number(req.params.stockid);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad stock id' });
  const b = req.body || {};
  const f = {};
  if (b.short_description !== undefined) f.short_desc = shStr(b.short_description, 2000);
  if (b.description_html !== undefined) f.description = shCleanHtml(b.description_html);
  if (b.ingredients !== undefined) f.ingredients = shStr(b.ingredients, 4000);
  if (b.nutrition !== undefined) { const n = shNormNutrition(b.nutrition); f.nutrition = n ? JSON.stringify(n) : null; }
  if (b.storage !== undefined) f.storage = shStr(b.storage, 1000);
  if (b.allergens !== undefined) f.allergens = shStr(b.allergens, 1000);
  if (b.seo_title !== undefined) f.seo_title = shStr(b.seo_title, 300);
  if (b.seo_description !== undefined) f.seo_desc = shStr(b.seo_description, 600);
  if (b.tags !== undefined) {
    const arr = Array.isArray(b.tags) ? b.tags : String(b.tags || '').split(',');
    f.tags = arr.map(t => shStr(t, 40).toLowerCase()).filter(Boolean).filter((t, i, a) => a.indexOf(t) === i).slice(0, 12).join(', ');
  }
  if (b.reviewed) { f.needs_review = 0; f.review_note = null; }
  try {
    await shSaveContent(id, f);
    // Saved edits are the checked version: send them to the website, replacing the website's own text (FULL).
    const queued = await wooAutoQueue(id, (req.portalUser && req.portalUser.name) || null, 'FULL', 'content-saved');
    res.json({ ok: true, website_queued: queued });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Photos taken with the camera button ----
// List (small versions only)
app.get('/api/stock/shopify/photos/:stockid', async (req, res) => {
  const id = Number(req.params.stockid);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad stock id' });
  try {
    const rows = await withConnection(async conn => lower((await conn.execute(
      `SELECT ID, ROLE, MIME, THUMB_DRIVE_FILE_ID, CREATED_AT, CREATED_BY, SOURCE FROM SHOPIFY_PHOTOS WHERE STOCKID = :id
        ORDER BY CASE ROLE WHEN 'front' THEN 0 WHEN 'back' THEN 1 WHEN 'nutrition' THEN 2 WHEN 'side' THEN 3 ELSE 4 END, ID`, { id })).rows));
    // what the website import did for this product (the PowerShell sync writes it)
    let imp = null;
    try {
      imp = await withConnection(async conn => lower((await conn.execute(
        `SELECT STATUS, MESSAGE, IMPORTED, FINISHED_AT FROM WOO_PHOTO_IMPORT WHERE STOCKID = :id`, { id })).rows)[0] || null);
    } catch (_) { imp = null; }
    const photos = [];
    for (const r of rows) {
      photos.push({
        id: Number(r.id), role: r.role, created_at: r.created_at, created_by: r.created_by || '',
        source: r.source === 'website' ? 'website' : 'camera',
        thumb: await shThumbDataUrl(r)
      });
    }
    res.json({
      photos,
      import: imp ? { status: imp.status, message: imp.message || '', imported: Number(imp.imported) || 0, finished_at: imp.finished_at } : null
    });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// Add one photo. Body: { role?, mime, data (base64 of the picture), thumb (base64 of a small version) }
app.post('/api/stock/shopify/photos/:stockid', async (req, res) => {
  const id = Number(req.params.stockid);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad stock id' });
  const b = req.body || {};
  const strip = v => String(v || '').replace(/^data:[^;]+;base64,/, '');
  const mime = ['image/jpeg', 'image/png', 'image/webp'].includes(b.mime) ? b.mime : 'image/jpeg';
  const buf = Buffer.from(strip(b.data), 'base64');
  if (buf.length < 1000) return res.status(400).json({ error: 'That photo is empty or unreadable' });
  if (buf.length > SH_PHOTO_MAX_BYTES) return res.status(400).json({ error: 'That photo is too large (max 9 MB)' });
  let thumb = b.thumb ? Buffer.from(strip(b.thumb), 'base64') : null;
  if (!thumb || thumb.length < 500) thumb = buf;
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    if (!drivePhotos.configured()) return res.status(503).json({ error: 'PHOTO_DIR is not set, so the picture was not saved' });
    const cnt = await withConnection(async conn => lower((await conn.execute(`SELECT COUNT(*) AS N, SUM(CASE WHEN ROLE = 'front' THEN 1 ELSE 0 END) AS F FROM SHOPIFY_PHOTOS WHERE STOCKID = :id`, { id })).rows)[0]);
    if (Number(cnt.n) >= SH_PHOTO_MAX_PER_PRODUCT) return res.status(400).json({ error: 'Up to ' + SH_PHOTO_MAX_PER_PRODUCT + ' photos per product — delete one first' });
    const role = SH_PHOTO_ROLES.includes(b.role) ? b.role : (Number(cnt.f) > 0 ? 'back' : 'front');
    const product = await shStockName(id);
    const fullName = drivePhotos.fileName(id, product, role, shPhotoExt(mime));
    const thumbName = drivePhotos.fileName(id, product, role + ' - thumb', '.jpg');
    const full = await drivePhotos.uploadBuffer({ folder: 'camera', filename: fullName, mime, buffer: buf });
    const thumbFile = await drivePhotos.uploadBuffer({ folder: 'camera', filename: thumbName, mime: 'image/jpeg', buffer: thumb });
    let photoId = null;
    try {
      const ins = await withConnection(async conn => conn.execute(
        `INSERT INTO SHOPIFY_PHOTOS (STOCKID, ROLE, MIME, CREATED_BY, DRIVE_FILE_ID, THUMB_DRIVE_FILE_ID, DRIVE_NAME)
         VALUES (:id, :role, :mime, :byu, :fid, :tid, :dname) RETURNING ID INTO :oid`,
        { id, role, mime, byu: by, fid: full.id, tid: thumbFile.id, dname: fullName,
          oid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
        { autoCommit: true }));
      photoId = Number(ins.outBinds.oid[0]);
      await shNotePcCopy(full.id);
      await shNotePcCopy(thumbFile.id);
      if (!(await shWaitForPc(full.id)) || !(await shWaitForPc(thumbFile.id))) {
        await withConnection(conn => conn.execute(`DELETE FROM SHOPIFY_PHOTOS WHERE ID = :pid`, { pid: photoId }, { autoCommit: true }));
        await shDropUncopied(full.id);
        await shDropUncopied(thumbFile.id);
        return res.status(503).json({ error: SH_PC_COPY_MISS });
      }
      res.json({ ok: true, id: photoId, role });
    } catch (e) {
      if (photoId) await withConnection(conn => conn.execute(`DELETE FROM SHOPIFY_PHOTOS WHERE ID = :pid`, { pid: photoId }, { autoCommit: true })).catch(() => {});
      await shDropUncopied(full.id);
      await shDropUncopied(thumbFile.id);
      throw e;
    }
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// "Pull from website" button: adds this product to the pull list so its website (WordPress) pictures are copied in as FRONT (1st picture)
// and BACK (2nd picture). Nothing is ever pulled automatically. Hallan-WooSync.ps1 does the copying within about a minute; pictures already here (or whose role is already filled) are left alone.
app.post('/api/stock/shopify/photos/:stockid/import-website', async (req, res) => {
  const id = Number(req.params.stockid);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad stock id' });
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    await withConnection(conn => conn.execute(
      `MERGE INTO WOO_PHOTO_IMPORT t USING (SELECT :id AS STOCKID FROM dual) s ON (t.STOCKID = s.STOCKID)
       WHEN MATCHED THEN UPDATE SET t.STATUS = 'PENDING', t.REQUESTED_AT = SYSTIMESTAMP, t.REQUESTED_BY = :byu, t.FINISHED_AT = NULL, t.MESSAGE = NULL
       WHEN NOT MATCHED THEN INSERT (STOCKID, STATUS, REQUESTED_BY) VALUES (s.STOCKID, 'PENDING', :byu2)`,
      { id, byu: by, byu2: by }, { autoCommit: true }));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// Change what a photo shows (front / back / nutrition / side / other)
app.put('/api/stock/shopify/photos/:stockid/:photoId', async (req, res) => {
  const id = Number(req.params.stockid), pid = Number(req.params.photoId);
  const role = req.body && req.body.role;
  if (!Number.isFinite(id) || !Number.isFinite(pid) || !SH_PHOTO_ROLES.includes(role)) return res.status(400).json({ error: 'Bad request' });
  try {
    await withConnection(async conn => {
      // only one FRONT per product: the photo that was the front becomes the back (same commit)
      if (role === 'front') await conn.execute(`UPDATE SHOPIFY_PHOTOS SET ROLE = 'back' WHERE STOCKID = :id AND ROLE = 'front' AND ID <> :pid`, { id, pid });
      await conn.execute(`UPDATE SHOPIFY_PHOTOS SET ROLE = :role WHERE ID = :pid AND STOCKID = :id`, { role, pid, id }, { autoCommit: true });
    });
    try { await shSyncPhotoDriveNames(id); } catch (e) { console.error('[drive] rename after role change:', e.message); }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.delete('/api/stock/shopify/photos/:stockid/:photoId', async (req, res) => {
  const id = Number(req.params.stockid), pid = Number(req.params.photoId);
  if (!Number.isFinite(id) || !Number.isFinite(pid)) return res.status(400).json({ error: 'Bad request' });
  try {
    const gone = await withConnection(async conn => {
      const row = lower((await conn.execute(
        `SELECT DRIVE_FILE_ID, THUMB_DRIVE_FILE_ID FROM SHOPIFY_PHOTOS WHERE ID = :pid AND STOCKID = :id`, { pid, id })).rows)[0] || null;
      await conn.execute(`DELETE FROM SHOPIFY_PHOTOS WHERE ID = :pid AND STOCKID = :id`, { pid, id }, { autoCommit: true });
      return row;
    });
    if (gone) { await drivePhotos.trash(gone.drive_file_id); await drivePhotos.trash(gone.thumb_drive_file_id); }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// Choose which picture goes on Shopify: your own front photo, or the tidied-up one. Body: { stockid, source:'original'|'edited' }
app.post('/api/stock/shopify/picture', async (req, res) => {
  const id = Number(req.body && req.body.stockid);
  const source = req.body && req.body.source;
  if (!Number.isFinite(id) || !['original', 'edited'].includes(source)) return res.status(400).json({ error: 'Bad request' });
  try {
    if (source === 'original') {
      const photos = await shLoadPhotos(id, true);
      const front = photos.find(x => x.role === 'front') || photos[0];
      if (!front) return res.status(400).json({ error: 'There is no photo for this product' });
      await shSaveContent(id, { image_mime: front.mime, image_data: front.buffer, image_source: 'original' });
    } else {
      const c = await shLoadContent(id, true);
      if (!c || !c.edited) return res.status(400).json({ error: 'There is no tidied-up picture yet — press Regenerate picture' });
      await shSaveContent(id, { image_mime: c.edited.mime, image_data: c.edited.buffer, image_source: 'edited' });
    }
    await wooAutoQueue(id, (req.portalUser && req.portalUser.name) || null, 'FULL', 'picture-chosen');
    res.json({ ok: true, source });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

function shSameBytes(a, b) {
  if (!a || !b || !a.length || !b.length || a.length !== b.length) return false;
  return Buffer.from(a).equals(Buffer.from(b));
}
async function shMigrateOnePhoto(photoId) {
  const row = await withConnection(async conn => lower((await conn.execute(
    `SELECT p.ID, p.STOCKID, p.ROLE, p.MIME, p.SOURCE, p.IMAGE_DATA, p.THUMB_DATA, p.DRIVE_FILE_ID, s.NAME
       FROM SHOPIFY_PHOTOS p LEFT JOIN VESTOCK s ON s.STOCKID = p.STOCKID
      WHERE p.ID = :id`, { id: photoId })).rows)[0] || null);
  if (!row || row.drive_file_id || !row.image_data || !row.image_data.length) return false;
  const folder = row.source === 'website' ? 'pulled' : 'camera';
  const fullName = drivePhotos.fileName(row.stockid, row.name || '', row.role || 'photo', shPhotoExt(row.mime));
  const full = await drivePhotos.uploadBuffer({ folder, filename: fullName, mime: row.mime || 'image/jpeg', buffer: Buffer.from(row.image_data) });
  const thumbPath = folder + '/' + drivePhotos.fileName(row.stockid, row.name || '', (row.role || 'photo') + ' - thumb', '.jpg');
  await shNotePcCopy(full.id);
  if (!(await shWaitForPc(full.id))) {
    await shDropUncopied(full.id);
    return false;
  }
  const updated = await withConnection(conn => conn.execute(
    `UPDATE SHOPIFY_PHOTOS SET DRIVE_FILE_ID = :fid, THUMB_DRIVE_FILE_ID = :tid, DRIVE_NAME = :dname, IMAGE_DATA = NULL, THUMB_DATA = NULL
      WHERE ID = :id AND DRIVE_FILE_ID IS NULL`,
    { fid: full.id, tid: thumbPath, dname: fullName, id: photoId },
    { autoCommit: true }));
  if (!updated.rowsAffected) return false;
  return true;
}
async function shMigrateOneContent(stockid) {
  const row = await withConnection(async conn => lower((await conn.execute(
    `SELECT c.STOCKID, c.IMAGE_MIME, c.IMAGE_SOURCE, c.IMAGE_DATA, c.IMAGE_EDITED, c.IMAGE_EDITED_MIME,
            c.IMAGE_DRIVE_FILE_ID, c.EDITED_DRIVE_FILE_ID, s.NAME
       FROM SHOPIFY_CONTENT c LEFT JOIN VESTOCK s ON s.STOCKID = c.STOCKID
      WHERE c.STOCKID = :id`, { id: stockid })).rows)[0] || null);
  if (!row) return false;
  const imageBuf = row.image_data && row.image_data.length ? Buffer.from(row.image_data) : null;
  const editedBuf = row.image_edited && row.image_edited.length ? Buffer.from(row.image_edited) : null;
  const needImage = !row.image_drive_file_id && !!imageBuf;
  const needEdited = !row.edited_drive_file_id && !!editedBuf;
  if (!needImage && !needEdited) return false;
  let imageId = row.image_drive_file_id || null;
  let editedId = row.edited_drive_file_id || null;
  let imageName = null;
  const uploaded = [];
  try {
    if (needEdited) {
      const up = await drivePhotos.uploadBuffer({
        folder: 'edited',
        filename: drivePhotos.fileName(row.stockid, row.name || '', 'edited', shPhotoExt(row.image_edited_mime || row.image_mime)),
        mime: row.image_edited_mime || row.image_mime || 'image/jpeg',
        buffer: editedBuf
      });
      editedId = up.id;
      uploaded.push(up.id);
      imageName = up.name;
    }
    if (needImage) {
      if (editedId && editedBuf && shSameBytes(imageBuf, editedBuf)) imageId = editedId;
      else if (String(row.image_source || '') === 'edited' && editedId) imageId = editedId;
      else {
        const label = String(row.image_source || '') === 'original' ? 'original' : 'edited';
        const up = await drivePhotos.uploadBuffer({
          folder: 'edited',
          filename: drivePhotos.fileName(row.stockid, row.name || '', label, shPhotoExt(row.image_mime)),
          mime: row.image_mime || 'image/jpeg',
          buffer: imageBuf
        });
        imageId = up.id;
        uploaded.push(up.id);
        imageName = up.name;
        if (!editedId && label === 'edited') editedId = up.id;
      }
    }
    if (!imageId && editedId && String(row.image_source || '') === 'edited') imageId = editedId;
    for (const fid of uploaded) {
      await shNotePcCopy(fid);
      if (!(await shWaitForPc(fid))) {
        for (const drop of uploaded) await shDropUncopied(drop);
        return false;
      }
    }
  } catch (e) {
    for (const fid of uploaded) await shDropUncopied(fid);
    throw e;
  }
  await withConnection(conn => conn.execute(
    `UPDATE SHOPIFY_CONTENT
        SET IMAGE_DRIVE_FILE_ID = :iid, EDITED_DRIVE_FILE_ID = :eid, IMAGE_DRIVE_NAME = NVL(:dname, IMAGE_DRIVE_NAME),
            IMAGE_DATA = CASE WHEN :clrImg = 1 THEN NULL ELSE IMAGE_DATA END,
            IMAGE_EDITED = CASE WHEN :clrEd = 1 THEN NULL ELSE IMAGE_EDITED END
      WHERE STOCKID = :id`,
    { iid: imageId, eid: editedId, dname: imageName, clrImg: imageBuf ? 1 : 0, clrEd: editedBuf ? 1 : 0, id: stockid },
    { autoCommit: true }));
  return true;
}
// The Windows sync task calls these. They are exempt from portal login and check WOO_SYNC_KEY instead.
app.post('/api/internal/woo/website-photo', async (req, res) => {
  if (!shSyncKeyOk(req, res)) return;
  const b = req.body || {};
  const id = Number(b.stockid);
  const role = SH_PHOTO_ROLES.includes(b.role) ? b.role : '';
  const mime = ['image/jpeg', 'image/png', 'image/webp'].includes(b.mime) ? b.mime : 'image/jpeg';
  if (!Number.isFinite(id) || !role) return res.status(400).json({ error: 'stockid and role are required' });
  const relGiven = shPhotoRel(b.relPath);
  const thumbGiven = shPhotoRel(b.thumbPath);
  const buf = b.imageBase64 ? Buffer.from(String(b.imageBase64), 'base64') : null;
  let thumb = b.thumbBase64 ? Buffer.from(String(b.thumbBase64), 'base64') : null;
  let full = null, thumbId = '', noteCopy = false, photoId = null;
  try {
    if (relGiven && thumbGiven) {
      full = { id: relGiven, name: relGiven.split('/')[1] };
      thumbId = thumbGiven;
    } else {
      if (!buf || buf.length < 1000) return res.status(400).json({ error: 'That photo is empty or unreadable' });
      if (!thumb || thumb.length < 500) thumb = buf;
      const product = await shStockName(id);
      const fullName = drivePhotos.fileName(id, product, role, shPhotoExt(mime));
      const thumbName = drivePhotos.fileName(id, product, role + ' - thumb', '.jpg');
      full = await drivePhotos.uploadBuffer({ folder: 'pulled', filename: fullName, mime, buffer: buf });
      noteCopy = true;
      const thumbFile = await drivePhotos.uploadBuffer({ folder: 'pulled', filename: thumbName, mime: 'image/jpeg', buffer: thumb });
      thumbId = thumbFile.id;
    }
    const ins = await withConnection(conn => conn.execute(
      `INSERT INTO SHOPIFY_PHOTOS (STOCKID, ROLE, MIME, CREATED_BY, SOURCE, SRC_URL, DRIVE_FILE_ID, THUMB_DRIVE_FILE_ID, DRIVE_NAME)
       VALUES (:id, :role, :mime, 'Website (WordPress)', 'website', :src, :fid, :tid, :dname) RETURNING ID INTO :oid`,
      { id, role, mime, src: shStr(b.srcUrl || '', 1000) || null, fid: full.id, tid: thumbId, dname: full.name,
        oid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
      { autoCommit: true }));
    photoId = Number(ins.outBinds.oid[0]);
    if (noteCopy) {
      await shNotePcCopy(full.id);
      await shNotePcCopy(thumbId);
      if (!(await shWaitForPc(full.id)) || !(await shWaitForPc(thumbId))) {
        await withConnection(conn => conn.execute(`DELETE FROM SHOPIFY_PHOTOS WHERE ID = :pid`, { pid: photoId }, { autoCommit: true }));
        await shDropUncopied(full.id);
        await shDropUncopied(thumbId);
        return res.status(503).json({ error: SH_PC_COPY_MISS });
      }
    }
    res.json({ ok: true, id: photoId, driveFileId: full.id });
  } catch (e) {
    if (photoId) await withConnection(conn => conn.execute(`DELETE FROM SHOPIFY_PHOTOS WHERE ID = :pid`, { pid: photoId }, { autoCommit: true })).catch(() => {});
    if (noteCopy && full) await shDropUncopied(full.id);
    if (noteCopy && thumbId) await shDropUncopied(thumbId);
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
app.get('/api/internal/woo/content-image/:stockid', async (req, res) => {
  if (!shSyncKeyOk(req, res)) return;
  const id = Number(req.params.stockid);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'Bad stock id' });
  try {
    const c = await shLoadContent(id, true);
    if (!c || !c.image || !c.image.buffer) return res.status(404).json({ error: 'No picture' });
    res.json({ mime: c.image.mime || 'image/jpeg', source: c.image_source || '', data: Buffer.from(c.image.buffer).toString('base64') });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.post('/api/internal/drive/migrate', async (req, res) => {
  if (!shSyncKeyOk(req, res)) return;
  if (!drivePhotos.configured()) return res.status(503).json({ error: 'PHOTO_DIR is not set' });
  const limit = Math.max(1, Math.min(20, Math.floor(Number((req.body && req.body.limit) || 5)) || 5));
  try {
    const photoIds = await withConnection(async conn => lower((await conn.execute(
      `SELECT ID FROM SHOPIFY_PHOTOS WHERE DRIVE_FILE_ID IS NULL AND DBMS_LOB.GETLENGTH(IMAGE_DATA) > 0 ORDER BY ID FETCH FIRST ${limit} ROWS ONLY`
    )).rows).map(r => Number(r.id)));
    let movedPhotos = 0;
    for (const pid of photoIds) { if (await shMigrateOnePhoto(pid)) movedPhotos++; }
    const left = Math.max(0, limit - movedPhotos);
    let movedContent = 0;
    if (left > 0) {
      const stockIds = await withConnection(async conn => lower((await conn.execute(
        `SELECT STOCKID FROM SHOPIFY_CONTENT
          WHERE (IMAGE_DRIVE_FILE_ID IS NULL AND DBMS_LOB.GETLENGTH(IMAGE_DATA) > 0)
             OR (EDITED_DRIVE_FILE_ID IS NULL AND DBMS_LOB.GETLENGTH(IMAGE_EDITED) > 0)
          ORDER BY STOCKID FETCH FIRST ${left} ROWS ONLY`
      )).rows).map(r => Number(r.stockid)));
      for (const sid of stockIds) { if (await shMigrateOneContent(sid)) movedContent++; }
    }
    const counts = await withConnection(async conn => {
      const photos = lower((await conn.execute(
        `SELECT COUNT(*) AS N FROM SHOPIFY_PHOTOS WHERE DRIVE_FILE_ID IS NULL AND DBMS_LOB.GETLENGTH(IMAGE_DATA) > 0`)).rows)[0];
      const content = lower((await conn.execute(
        `SELECT COUNT(*) AS N FROM SHOPIFY_CONTENT
          WHERE (IMAGE_DRIVE_FILE_ID IS NULL AND DBMS_LOB.GETLENGTH(IMAGE_DATA) > 0)
             OR (EDITED_DRIVE_FILE_ID IS NULL AND DBMS_LOB.GETLENGTH(IMAGE_EDITED) > 0)`)).rows)[0];
      return { remainingPhotos: Number(photos.n), remainingContent: Number(content.n) };
    });
    res.json({
      movedPhotos, movedContent, ...counts,
      shrinkSql: [
        'ALTER TABLE shopify_photos MODIFY LOB (image_data) (SHRINK SPACE);',
        'ALTER TABLE shopify_content MODIFY LOB (image_data) (SHRINK SPACE);',
        'ALTER TABLE shopify_content MODIFY LOB (image_edited) (SHRINK SPACE);'
      ]
    });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.get('/api/internal/photos/mirror', async (req, res) => {
  if (!shSyncKeyOk(req, res)) return;
  try {
    const rows = await withConnection(async conn => lower((await conn.execute(
      `SELECT REL_PATH FROM PHOTO_MIRROR ORDER BY REQUESTED_AT FETCH FIRST 20 ROWS ONLY`)).rows));
    res.json({ paths: rows.map(r => r.rel_path) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.get('/api/internal/photos/file', async (req, res) => {
  if (!shSyncKeyOk(req, res)) return;
  const rel = shPhotoRel(req.query.path);
  if (!rel) return res.status(400).json({ error: 'Bad picture path' });
  try {
    const got = await drivePhotos.download(rel);
    if (!got) return res.status(404).json({ error: 'File is not on the server' });
    res.json({ path: rel, mime: got.mime, data: got.buffer.toString('base64') });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.post('/api/internal/photos/mirrored', async (req, res) => {
  if (!shSyncKeyOk(req, res)) return;
  const rel = shPhotoRel(req.body && req.body.path);
  if (!rel) return res.status(400).json({ error: 'Bad picture path' });
  try {
    await drivePhotos.trash(rel);
    await withConnection(conn => conn.execute(`DELETE FROM PHOTO_MIRROR WHERE REL_PATH = :p`, { p: rel }, { autoCommit: true }));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.get('/api/internal/photos/needed', async (req, res) => {
  if (!shSyncKeyOk(req, res)) return;
  try {
    const rows = await withConnection(async conn => lower((await conn.execute(
      `SELECT REL_PATH FROM PHOTO_FETCH ORDER BY REQUESTED_AT FETCH FIRST 10 ROWS ONLY`)).rows));
    res.json({ paths: rows.map(r => r.rel_path) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.post('/api/internal/photos/provide', async (req, res) => {
  if (!shSyncKeyOk(req, res)) return;
  const rel = shPhotoRel(req.body && req.body.path);
  if (!rel) return res.status(400).json({ error: 'Bad picture path' });
  const buf = Buffer.from(String((req.body && req.body.data) || ''), 'base64');
  if (buf.length < 100) return res.status(400).json({ error: 'That picture is empty' });
  try {
    await drivePhotos.uploadBuffer({ folder: rel.split('/')[0], filename: rel.split('/')[1], buffer: buf });
    await withConnection(conn => conn.execute(`DELETE FROM PHOTO_FETCH WHERE REL_PATH = :p`, { p: rel }, { autoCommit: true }));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Tick / untick "Completed" for a product (completed products move to the Completed list)
app.post('/api/stock/shopify/completed', async (req, res) => {
  const id = Number(req.body && req.body.stockid);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'stockid is required' });
  const done = (req.body && req.body.completed) ? 1 : 0;
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    await withConnection(async conn => {
      const up = await conn.execute(
        `UPDATE SHOPIFY_CONTENT SET COMPLETED = :c, COMPLETED_AT = CASE WHEN :c2 = 1 THEN SYSTIMESTAMP ELSE NULL END,
                COMPLETED_BY = CASE WHEN :c3 = 1 THEN :byu ELSE NULL END,
                DO_LATER = CASE WHEN :c4 = 1 THEN 0 ELSE DO_LATER END,
                FINISHED = CASE WHEN :c5 = 0 THEN 0 ELSE FINISHED END,
                IN_GENERATE = CASE WHEN :c6 = 1 THEN 0 ELSE IN_GENERATE END WHERE STOCKID = :id`,
        { c: done, c2: done, c3: done, c4: done, c5: done, c6: done, byu: by, id }, { autoCommit: true });
      if (!up.rowsAffected) {
        await conn.execute(
          `INSERT INTO SHOPIFY_CONTENT (STOCKID, COMPLETED, COMPLETED_AT, COMPLETED_BY)
           VALUES (:id, :c, CASE WHEN :c2 = 1 THEN SYSTIMESTAMP ELSE NULL END, CASE WHEN :c3 = 1 THEN :byu ELSE NULL END)`,
          { id, c: done, c2: done, c3: done, byu: by }, { autoCommit: true });
      }
    });
    res.json({ ok: true, completed: done === 1 });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Tick / untick "Do later" (those products leave To do, same idea as Completed)
app.post('/api/stock/shopify/later', async (req, res) => {
  const id = Number(req.body && req.body.stockid);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'stockid is required' });
  const later = (req.body && req.body.later) ? 1 : 0;
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    await withConnection(async conn => {
      const up = await conn.execute(
        `UPDATE SHOPIFY_CONTENT SET DO_LATER = :l,
                COMPLETED = CASE WHEN :l2 = 1 THEN 0 ELSE COMPLETED END,
                COMPLETED_AT = CASE WHEN :l3 = 1 THEN NULL ELSE COMPLETED_AT END,
                COMPLETED_BY = CASE WHEN :l4 = 1 THEN NULL ELSE COMPLETED_BY END,
                FINISHED = CASE WHEN :l5 = 1 THEN 0 ELSE FINISHED END,
                IN_GENERATE = CASE WHEN :l6 = 1 THEN 0 ELSE IN_GENERATE END
          WHERE STOCKID = :id`,
        { l: later, l2: later, l3: later, l4: later, l5: later, l6: later, id }, { autoCommit: true });
      if (!up.rowsAffected) {
        await conn.execute(
          `INSERT INTO SHOPIFY_CONTENT (STOCKID, DO_LATER, COMPLETED, COMPLETED_BY)
           VALUES (:id, :l, 0, :byu)`,
          { id, l: later, byu: by }, { autoCommit: true });
      }
    });
    res.json({ ok: true, later: later === 1 });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Tick / untick "Finished" (only used from the Completed list; Completed stays ticked)
app.post('/api/stock/shopify/finished', async (req, res) => {
  const id = Number(req.body && req.body.stockid);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'stockid is required' });
  const finished = (req.body && req.body.finished) ? 1 : 0;
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    await withConnection(async conn => {
      const up = await conn.execute(
        `UPDATE SHOPIFY_CONTENT SET FINISHED = :f,
                COMPLETED = CASE WHEN :f2 = 1 THEN 1 ELSE COMPLETED END,
                DO_LATER = CASE WHEN :f3 = 1 THEN 0 ELSE DO_LATER END,
                IN_GENERATE = CASE WHEN :f4 = 1 THEN 0 ELSE IN_GENERATE END
          WHERE STOCKID = :id`,
        { f: finished, f2: finished, f3: finished, f4: finished, id }, { autoCommit: true });
      if (!up.rowsAffected) {
        await conn.execute(
          `INSERT INTO SHOPIFY_CONTENT (STOCKID, FINISHED, COMPLETED, COMPLETED_AT, COMPLETED_BY)
           VALUES (:id, :f, :c, CASE WHEN :c2 = 1 THEN SYSTIMESTAMP ELSE NULL END, CASE WHEN :c3 = 1 THEN :byu ELSE NULL END)`,
          { id, f: finished, c: finished, c2: finished, c3: finished, byu: by }, { autoCommit: true });
      }
    });
    res.json({ ok: true, finished: finished === 1 });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ====================================================================
//  SHOPIFY LIST AUTOMATE  (the Generate tab on the product list)
//  Asks for a count and an email, pulls website pictures, generates that
//  many Published To do products, and emails the counts. Does not send
//  them to Shopify and does not use the supplier Automate queue.
// ====================================================================
const shListAuto = { busy: false };
async function ensureShopifyListAutoTables() {
  const ddls = [
    `CREATE TABLE SHOPIFY_LIST_JOB (
       ID          NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       SUPPID      NUMBER NOT NULL,
       PREFERRED   VARCHAR2(3) NOT NULL,
       EMAIL       VARCHAR2(200) NOT NULL,
       WANTED      NUMBER NOT NULL,
       STATUS      VARCHAR2(12) DEFAULT 'running' NOT NULL,
       CREATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP,
       CREATED_BY  VARCHAR2(200),
       FINISHED_AT TIMESTAMP,
       MAIL_NOTE   VARCHAR2(500)
     )`,
    `CREATE TABLE SHOPIFY_LIST_JOB_ITEM (
       ID         NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       JOB_ID     NUMBER NOT NULL,
       STOCKID    NUMBER NOT NULL,
       STATE      VARCHAR2(12) DEFAULT 'waiting' NOT NULL,
       MESSAGE    VARCHAR2(500),
       UPDATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `CREATE INDEX SHOPIFY_LIST_JOB_ITEM_IX ON SHOPIFY_LIST_JOB_ITEM (JOB_ID, STATE)`
  ];
  for (const sql of ddls) {
    try { await withConnection(conn => conn.execute(sql, [], { autoCommit: true })); }
    catch (e) { if (e.errorNum !== 955 && e.errorNum !== 1408) console.error('[shopify][list-auto] schema:', e.message); }
  }
  // Checkbox jobs store no address. Oracle treats '' as NULL, so the column has to allow NULL.
  // ORA-01451 means it is already nullable.
  try {
    await withConnection(conn => conn.execute(`ALTER TABLE SHOPIFY_LIST_JOB MODIFY (EMAIL NULL)`, [], { autoCommit: true }));
  } catch (e) {
    if (e.errorNum !== 1451) console.error('[shopify][list-auto] schema:', e.message);
  }
}
async function shListAutoWaitPhotos(id, by) {
  const read = async () => lower((await withConnection(conn => conn.execute(
    `SELECT (SELECT COUNT(*) FROM SHOPIFY_PHOTOS WHERE STOCKID = :a) AS N,
            (SELECT MAX(STATUS) FROM WOO_PHOTO_IMPORT WHERE STOCKID = :b) AS ST,
            (SELECT MAX(MESSAGE) FROM WOO_PHOTO_IMPORT WHERE STOCKID = :c) AS MSG
       FROM dual`, { a: id, b: id, c: id }))).rows)[0];
  let row = await read();
  if (Number(row.n) > 0) return { ok: true };
  await withConnection(conn => conn.execute(
    `MERGE INTO WOO_PHOTO_IMPORT t USING (SELECT :id AS STOCKID FROM dual) s ON (t.STOCKID = s.STOCKID)
     WHEN MATCHED THEN UPDATE SET t.STATUS = 'PENDING', t.REQUESTED_AT = SYSTIMESTAMP, t.REQUESTED_BY = :byu, t.FINISHED_AT = NULL, t.MESSAGE = NULL
     WHEN NOT MATCHED THEN INSERT (STOCKID, STATUS, REQUESTED_BY) VALUES (s.STOCKID, 'PENDING', :byu2)`,
    { id, byu: by || null, byu2: by || null }, { autoCommit: true }));
  const deadline = Date.now() + 6 * 60 * 1000;
  for (;;) {
    await new Promise(r => setTimeout(r, 10000));
    row = await read();
    if (Number(row.n) > 0) return { ok: true };
    const st = String(row.st || '').toUpperCase();
    if (st && st !== 'PENDING' && st !== 'PROCESSING') {
      return { ok: false, message: st === 'ERROR'
        ? ('Pull from website failed: ' + (row.msg || 'unknown error'))
        : 'No pictures found on the website for this product' };
    }
    if (Date.now() > deadline) return { ok: false, message: 'The website did not send the pictures within 6 minutes' };
  }
}
async function shListAutoClaim() {
  return withConnection(async conn => {
    const it = lower((await conn.execute(
      `SELECT j.ID AS JOB_ID, j.CREATED_BY, i.ID AS ITEM_ID, i.STOCKID
         FROM SHOPIFY_LIST_JOB j
         JOIN SHOPIFY_LIST_JOB_ITEM i ON i.JOB_ID = j.ID
        WHERE j.STATUS = 'running' AND i.STATE = 'waiting'
        ORDER BY i.ID
        FETCH FIRST 1 ROWS ONLY`)).rows)[0];
    if (!it) return null;
    const up = await conn.execute(
      `UPDATE SHOPIFY_LIST_JOB_ITEM SET STATE = 'working', UPDATED_AT = SYSTIMESTAMP WHERE ID = :id AND STATE = 'waiting'`,
      { id: it.item_id }, { autoCommit: true });
    if (!up.rowsAffected) return null;
    return it;
  });
}
async function shListAutoProcess(it) {
  const id = Number(it.stockid);
  const by = (it.created_by ? it.created_by + ' ' : '') + '(list)';
  const mark = (state, msg) => withConnection(conn => conn.execute(
    `UPDATE SHOPIFY_LIST_JOB_ITEM SET STATE = :s, MESSAGE = :m, UPDATED_AT = SYSTIMESTAMP WHERE ID = :id`,
    { s: state, m: msg ? shStr(msg, 500) : null, id: it.item_id }, { autoCommit: true }));
  try {
    const photos = await shListAutoWaitPhotos(id, by);
    if (!photos.ok) { await mark('failed', photos.message); return; }
    const row = await shAutoLoadRow(id);
    if (!row) { await mark('failed', 'Product not found'); return; }
    const out = await shGenerateOne(row, by, false, 'all');
    await mark('done', out && out.note ? out.note : null);
  } catch (e) {
    console.error('[shopify][list-auto] stock ' + id + ':', e.message);
    await mark('failed', e.message);
  }
}
async function shListAutoEmail(job) {
  if (!String(job.email || '').trim()) {
    await withConnection(conn => conn.execute(
      `UPDATE SHOPIFY_LIST_JOB SET STATUS = 'finished', FINISHED_AT = SYSTIMESTAMP WHERE ID = :id`,
      { id: job.id }, { autoCommit: true }));
    return;
  }
  const rows = lower((await withConnection(conn => conn.execute(
    `SELECT i.STATE, i.MESSAGE, s.NAME
       FROM SHOPIFY_LIST_JOB_ITEM i
       LEFT JOIN VESTOCK s ON s.STOCKID = i.STOCKID
      WHERE i.JOB_ID = :id
      ORDER BY i.ID`, { id: job.id }))).rows);
  const ok = rows.filter(r => r.state === 'done').length;
  const failed = rows.filter(r => r.state !== 'done');
  const sup = lower((await withConnection(conn => conn.execute(
    `SELECT NAME FROM SUPPLIERS WHERE SUPPID = :s`, { s: job.suppid }))).rows)[0];
  const who = (sup && sup.name) ? sup.name : 'Shopify';
  const lines = [who + ' — generate finished.', 'Generated: ' + ok, 'Failed: ' + failed.length];
  if (failed.length) {
    lines.push('', 'Failed:');
    failed.forEach(r => lines.push('- ' + (r.name || 'Product') + ': ' + (r.message || 'failed')));
  }
  let note = '';
  try {
    const mail = await sendMail({
      to: job.email,
      subject: 'Shopify generate finished — ' + ok + ' generated, ' + failed.length + ' failed',
      text: lines.join('\n')
    });
    if (!mail.sent) note = mail.reason || 'Email was not sent';
  } catch (e) {
    note = e.message;
    console.error('[shopify][list-auto] email:', e.message);
  }
  await withConnection(conn => conn.execute(
    `UPDATE SHOPIFY_LIST_JOB SET STATUS = 'finished', FINISHED_AT = SYSTIMESTAMP, MAIL_NOTE = :n WHERE ID = :id`,
    { n: note ? shStr(note, 500) : null, id: job.id }, { autoCommit: true }));
}
async function shListAutoFinishJobs() {
  const jobs = lower((await withConnection(conn => conn.execute(
    `SELECT j.ID, j.EMAIL, j.SUPPID FROM SHOPIFY_LIST_JOB j
      WHERE j.STATUS = 'running'
        AND NOT EXISTS (SELECT 1 FROM SHOPIFY_LIST_JOB_ITEM i WHERE i.JOB_ID = j.ID AND i.STATE IN ('waiting', 'working'))`
  ))).rows);
  for (const job of jobs) {
    const locked = await withConnection(conn => conn.execute(
      `UPDATE SHOPIFY_LIST_JOB SET STATUS = 'mailing' WHERE ID = :id AND STATUS = 'running'`,
      { id: job.id }, { autoCommit: true }));
    if (!locked.rowsAffected) continue;
    await shListAutoEmail(job);
  }
}
async function shListAutoTick() {
  if (shListAuto.busy) return;
  shListAuto.busy = true;
  try {
    for (;;) {
      const next = await shListAutoClaim();
      if (!next) break;
      await shListAutoProcess(next);
    }
    await shListAutoFinishJobs();
  } catch (e) { console.error('[shopify][list-auto]', e.message); }
  finally { shListAuto.busy = false; }
}
function startShopifyListAuto() {
  withConnection(conn => conn.execute(
    `UPDATE SHOPIFY_LIST_JOB_ITEM SET STATE = 'waiting', UPDATED_AT = SYSTIMESTAMP WHERE STATE = 'working'`,
    [], { autoCommit: true }))
    .catch(e => console.error('[shopify][list-auto] restart:', e.message))
    .finally(() => {
      withConnection(conn => conn.execute(
        `UPDATE SHOPIFY_LIST_JOB SET STATUS = 'running' WHERE STATUS = 'mailing'`,
        [], { autoCommit: true })).catch(() => {});
      setInterval(() => { shListAutoTick().catch(() => {}); }, 15000);
      shListAutoTick().catch(() => {});
      console.log('[shopify][list-auto] worker started');
    });
}
const shListAutoKick = () => { setTimeout(() => { shListAutoTick().catch(() => {}); }, 300); };

app.post('/api/stock/shopify/list-auto', async (req, res) => {
  const b = req.body || {};
  const suppId = Number(b.suppid);
  const preferred = String(b.preferred || '').toLowerCase();
  const count = Math.floor(Number(b.count));
  const email = String(b.email || '').trim();
  if (!Number.isFinite(suppId)) return res.status(400).json({ error: 'suppid is required' });
  if (preferred !== 'yes' && preferred !== 'no') return res.status(400).json({ error: "preferred must be 'yes' or 'no'" });
  if (!Number.isFinite(count) || count < 1 || count > 25) return res.status(400).json({ error: 'Choose between 1 and 25 products' });
  if (!isValidEmail(email)) return res.status(400).json({ error: 'Type a valid email address' });
  if (!process.env.BREVO_API_KEY || !process.env.MAIL_FROM) return res.status(400).json({ error: 'Email is not set up on the server yet' });
  if (!process.env.GEMINI_API_KEY) return res.status(400).json({ error: 'GEMINI_API_KEY is not set on the server' });
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    const act = lower((await withConnection(conn => conn.execute(
      `SELECT COUNT(*) AS N FROM SHOPIFY_LIST_JOB WHERE SUPPID = :s AND STATUS IN ('running', 'mailing')`,
      { s: suppId }))).rows)[0];
    if (Number(act.n) > 0) return res.status(400).json({ error: 'This supplier already has a generate running. Wait for the email, then start another.' });
    const clause = preferred === 'yes' ? 'AND ss.PREFERRED = 1' : 'AND NVL(ss.PREFERRED, 0) != 1';
    const rows = lower((await withConnection(conn => conn.execute(
      `SELECT s.STOCKID, s.NAME,
              (SELECT LISTAGG(b.BARCODE, ',') WITHIN GROUP (ORDER BY b.BARCODE) FROM VEBARCODES b WHERE b.STOCKID = s.STOCKID) AS BARCODES
         FROM VESTOCK s
         LEFT JOIN SHOPIFY_CONTENT ct ON ct.STOCKID = s.STOCKID
        WHERE s.STOCKID IN (SELECT ss.STOCKID FROM SUPPLIER_STOCK ss WHERE ss.SUPPID = :suppId ${clause})
          AND NVL(ct.COMPLETED, 0) <> 1
          AND NVL(ct.DO_LATER, 0) <> 1
          AND NVL(ct.FINISHED, 0) <> 1
          AND NVL(ct.IN_GENERATE, 0) <> 1
          AND NOT (NVL(DBMS_LOB.GETLENGTH(ct.DESCRIPTION), 0) > 0
                   AND (NVL(DBMS_LOB.GETLENGTH(ct.IMAGE_DATA), 0) > 0 OR ct.IMAGE_DRIVE_FILE_ID IS NOT NULL)
                   AND ct.IMAGE_SOURCE IS NOT NULL)
        ORDER BY s.NAME`,
      { suppId }))).rows);
    const web = await wcGetProducts(false);
    if (!web.map && !(await wooLinkMap()).size) return res.status(400).json({ error: 'Could not read which products are published on the website' });
    const links = await wooLinkMap();
    const picked = [];
    for (const r of rows) {
      const wb = wooResolve(r.stockid, String(r.barcodes || '').split(',').map(x => x.trim()).filter(Boolean), links, web.map);
      if (wb.web_status !== 'publish') continue;
      picked.push(r);
      if (picked.length >= count) break;
    }
    if (!picked.length) return res.status(400).json({ error: 'No To do products are Published on the website and still need generating.' });
    const jobId = await withConnection(async conn => {
      const ins = await conn.execute(
        `INSERT INTO SHOPIFY_LIST_JOB (SUPPID, PREFERRED, EMAIL, WANTED, CREATED_BY)
         VALUES (:s, :p, :e, :n, :byu) RETURNING ID INTO :oid`,
        { s: suppId, p: preferred, e: email, n: picked.length, byu: by, oid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
        { autoCommit: true });
      const id = Number(ins.outBinds.oid[0]);
      await conn.executeMany(
        `INSERT INTO SHOPIFY_LIST_JOB_ITEM (JOB_ID, STOCKID) VALUES (:job, :sid)`,
        picked.map(r => ({ job: id, sid: Number(r.stockid) })),
        { autoCommit: true });
      for (const r of picked) {
        await conn.execute(
          `MERGE INTO SHOPIFY_CONTENT t USING (SELECT :id AS STOCKID FROM dual) s ON (t.STOCKID = s.STOCKID)
           WHEN MATCHED THEN UPDATE SET IN_GENERATE = 1, DO_LATER = 0, COMPLETED = 0, FINISHED = 0
           WHEN NOT MATCHED THEN INSERT (STOCKID, IN_GENERATE, COMPLETED, DO_LATER, FINISHED) VALUES (s.STOCKID, 1, 0, 0, 0)`,
          { id: Number(r.stockid) }, { autoCommit: true });
      }
      return id;
    });
    shListAutoKick();
    res.json({ ok: true, job_id: jobId, count: picked.length, email });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.get('/api/stock/shopify/list-auto/latest', async (req, res) => {
  const suppId = Number(req.query.suppid);
  if (!Number.isFinite(suppId)) return res.status(400).json({ error: 'suppid is required' });
  try {
    const running = lower((await withConnection(conn => conn.execute(
      `SELECT ID, EMAIL, WANTED, STATUS, MAIL_NOTE FROM SHOPIFY_LIST_JOB
        WHERE SUPPID = :s AND STATUS IN ('running', 'mailing')
        ORDER BY ID`,
      { s: suppId }))).rows);
    if (running.length > 1) {
      const counts = lower((await withConnection(conn => conn.execute(
        `SELECT i.STATE, COUNT(*) AS N
           FROM SHOPIFY_LIST_JOB_ITEM i
           JOIN SHOPIFY_LIST_JOB j ON j.ID = i.JOB_ID
          WHERE j.SUPPID = :s AND j.STATUS IN ('running', 'mailing')
          GROUP BY i.STATE`,
        { s: suppId }))).rows);
      const n = st => { const row = counts.find(c => c.state === st); return row ? Number(row.n) : 0; };
      const emailed = running.find(j => String(j.email || '').trim());
      const shown = emailed || running[running.length - 1];
      return res.json({
        job: {
          id: Number(shown.id),
          status: 'running',
          email: emailed ? emailed.email : '',
          wanted: running.reduce((sum, j) => sum + (Number(j.wanted) || 0), 0),
          generated: n('done'),
          failed: n('failed'),
          mail_note: (emailed && emailed.mail_note) || ''
        }
      });
    }
    const job = lower((await withConnection(conn => conn.execute(
      `SELECT ID, EMAIL, WANTED, STATUS, MAIL_NOTE FROM SHOPIFY_LIST_JOB
        WHERE SUPPID = :s ORDER BY ID DESC FETCH FIRST 1 ROWS ONLY`, { s: suppId }))).rows)[0];
    if (!job) return res.json({ job: null });
    const counts = lower((await withConnection(conn => conn.execute(
      `SELECT STATE, COUNT(*) AS N FROM SHOPIFY_LIST_JOB_ITEM WHERE JOB_ID = :id GROUP BY STATE`,
      { id: job.id }))).rows);
    const n = st => { const row = counts.find(c => c.state === st); return row ? Number(row.n) : 0; };
    res.json({
      job: {
        id: Number(job.id),
        status: job.status === 'mailing' ? 'running' : job.status,
        email: job.email,
        wanted: Number(job.wanted) || 0,
        generated: n('done'),
        failed: n('failed'),
        mail_note: job.mail_note || ''
      }
    });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Checkbox on the product list. Moves the chosen products into Generate and
// appends the ones that still need content onto a job with no email address.
// The list worker already runs one product at a time. An emailed Automate job is left alone.
function shListAutoHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}
async function shListAutoEnqueue(suppId, preferred, stockids, by) {
  const readySql = `SELECT s.STOCKID AS STOCKID,
      CASE WHEN NVL(DBMS_LOB.GETLENGTH(ct.DESCRIPTION), 0) > 0
            AND (NVL(DBMS_LOB.GETLENGTH(ct.IMAGE_DATA), 0) > 0 OR ct.IMAGE_DRIVE_FILE_ID IS NOT NULL)
            AND ct.IMAGE_SOURCE IS NOT NULL THEN 1 ELSE 0 END AS READY
     FROM VESTOCK s
     LEFT JOIN SHOPIFY_CONTENT ct ON ct.STOCKID = s.STOCKID
    WHERE s.STOCKID = :id
      AND s.STOCKID IN (SELECT ss.STOCKID FROM SUPPLIER_STOCK ss WHERE ss.SUPPID = :supp)`;
  const pending = [];
  for (const id of stockids) {
    const row = lower((await withConnection(conn => conn.execute(readySql, { id, supp: suppId }))).rows)[0];
    if (!row) throw shListAutoHttpError(400, 'That product is not on this supplier list');
    if (Number(row.ready) === 1) continue;
    pending.push(id);
  }
  if (pending.length && !process.env.GEMINI_API_KEY) {
    throw shListAutoHttpError(400, 'GEMINI_API_KEY is not set on the server');
  }
  const jobId = await withConnection(async conn => {
    for (const id of stockids) {
      await conn.execute(
        `MERGE INTO SHOPIFY_CONTENT t USING (SELECT :id AS STOCKID FROM dual) s ON (t.STOCKID = s.STOCKID)
         WHEN MATCHED THEN UPDATE SET IN_GENERATE = 1, DO_LATER = 0, COMPLETED = 0, FINISHED = 0
         WHEN NOT MATCHED THEN INSERT (STOCKID, IN_GENERATE, COMPLETED, DO_LATER, FINISHED) VALUES (s.STOCKID, 1, 0, 0, 0)`,
        { id }, { autoCommit: true });
    }
    const toQueue = [];
    for (const id of pending) {
      const busy = lower((await conn.execute(
        `SELECT i.ID FROM SHOPIFY_LIST_JOB_ITEM i
           JOIN SHOPIFY_LIST_JOB j ON j.ID = i.JOB_ID
          WHERE i.STOCKID = :id AND i.STATE IN ('waiting', 'working')
            AND j.STATUS IN ('running', 'mailing') AND j.SUPPID = :s`,
        { id, s: suppId })).rows)[0];
      if (!busy) toQueue.push(id);
    }
    if (!toQueue.length) return { jobId: null, queued: 0 };
    const open = lower((await conn.execute(
      `SELECT ID FROM SHOPIFY_LIST_JOB
        WHERE SUPPID = :s AND STATUS = 'running' AND EMAIL IS NULL
        ORDER BY ID DESC FETCH FIRST 1 ROWS ONLY`,
      { s: suppId })).rows)[0];
    let id;
    if (open) {
      id = Number(open.id);
      await conn.execute(
        `UPDATE SHOPIFY_LIST_JOB SET WANTED = NVL(WANTED, 0) + :n WHERE ID = :id`,
        { n: toQueue.length, id }, { autoCommit: true });
    } else {
      const ins = await conn.execute(
        `INSERT INTO SHOPIFY_LIST_JOB (SUPPID, PREFERRED, EMAIL, WANTED, CREATED_BY)
         VALUES (:s, :p, NULL, :n, :byu) RETURNING ID INTO :oid`,
        { s: suppId, p: preferred, n: toQueue.length, byu: by, oid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
        { autoCommit: true });
      id = Number(ins.outBinds.oid[0]);
    }
    await conn.executeMany(
      `INSERT INTO SHOPIFY_LIST_JOB_ITEM (JOB_ID, STOCKID) VALUES (:job, :sid)`,
      toQueue.map(sid => ({ job: id, sid })),
      { autoCommit: true });
    return { jobId: id, queued: toQueue.length };
  });
  return { ok: true, job_id: jobId.jobId, queued: jobId.queued, moved: stockids.length };
}
async function shListAutoUnqueue(suppId, stockids) {
  let generating = false;
  let automating = false;
  await withConnection(async conn => {
    for (const id of stockids) {
      const rows = lower((await conn.execute(
        `SELECT i.STATE, j.EMAIL
           FROM SHOPIFY_LIST_JOB_ITEM i
           JOIN SHOPIFY_LIST_JOB j ON j.ID = i.JOB_ID
          WHERE i.STOCKID = :id AND j.SUPPID = :s
            AND j.STATUS IN ('running', 'mailing')
            AND i.STATE IN ('waiting', 'working')`,
        { id, s: suppId })).rows);
      if (rows.some(r => r.state === 'working')) { generating = true; continue; }
      if (rows.some(r => r.state === 'waiting' && String(r.email || '').trim())) { automating = true; continue; }
      await conn.execute(
        `UPDATE SHOPIFY_LIST_JOB_ITEM SET STATE = 'cancelled', MESSAGE = 'Removed from Generate', UPDATED_AT = SYSTIMESTAMP
          WHERE STOCKID = :id AND STATE = 'waiting'
            AND JOB_ID IN (SELECT ID FROM SHOPIFY_LIST_JOB WHERE SUPPID = :s AND EMAIL IS NULL AND STATUS IN ('running', 'mailing'))`,
        { id, s: suppId }, { autoCommit: true });
      await conn.execute(
        `UPDATE SHOPIFY_LIST_JOB j SET WANTED = (
            SELECT COUNT(*) FROM SHOPIFY_LIST_JOB_ITEM i WHERE i.JOB_ID = j.ID AND i.STATE <> 'cancelled'
          )
          WHERE j.SUPPID = :s AND j.EMAIL IS NULL AND j.STATUS IN ('running', 'mailing')`,
        { s: suppId }, { autoCommit: true });
      await conn.execute(
        `UPDATE SHOPIFY_CONTENT SET IN_GENERATE = 0 WHERE STOCKID = :id`,
        { id }, { autoCommit: true });
    }
  });
  return { ok: true, generating, automating };
}
app.post('/api/stock/shopify/generate-queue', async (req, res) => {
  const b = req.body || {};
  const suppId = Number(b.suppid);
  const preferred = String(b.preferred || '').toLowerCase();
  const generate = b.generate !== false && b.generate !== 0 && b.generate !== '0' && b.generate !== 'false';
  const stockids = [...new Set((Array.isArray(b.stockids) ? b.stockids : []).map(Number).filter(n => Number.isFinite(n) && n > 0))];
  if (!Number.isFinite(suppId)) return res.status(400).json({ error: 'suppid is required' });
  if (preferred !== 'yes' && preferred !== 'no') return res.status(400).json({ error: "preferred must be 'yes' or 'no'" });
  if (!stockids.length || stockids.length > 25) return res.status(400).json({ error: 'Choose between 1 and 25 products' });
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    const result = generate
      ? await shListAutoEnqueue(suppId, preferred, stockids, by)
      : await shListAutoUnqueue(suppId, stockids);
    if (generate && result.job_id) shListAutoKick();
    res.json(result);
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ====================================================================
//  SHOPIFY AUTOMATION  (Stock Info > Shopify > Supplier > Automate)
//  Runs the same steps you press by hand, one product at a time, in the background on the server:
//    1) Pull from website (copies the website pictures in)   2) Generate: text, then the tidied picture (Gemini)
//    3) Send to Shopify (optional, new products are created as draft)   4) delete the website pictures once the tidied picture is saved
//  Products are put in batches of the size you choose (Batch 1, Batch 2 ...). When a batch is finished the next one
//  starts straight away, until the whole supplier is done. The "Completed" tick stays yours (the Complete button in each batch).
//  Safety: Pause / Stop any time; the run pauses itself after several failures in a row (so it never burns Gemini credit
//  in a loop); nothing already Completed is touched; a picture that failed its check is NOT sent and its pictures are kept.
//  Tables (created automatically on boot): SHOPIFY_AUTO_RUN, SHOPIFY_AUTO_ITEM.
//  Optional env vars:  SH_AUTO_PHOTO_WAIT_MIN (default 6)  SH_AUTO_MAX_FAILS_IN_ROW (default 5)
//                      SH_AUTO_KEEP_WEBSITE_PHOTOS=1  (never delete the website pictures)
// ====================================================================
const SH_AUTO_PHOTO_WAIT_MS = Math.max(1, Number(process.env.SH_AUTO_PHOTO_WAIT_MIN) || 6) * 60000;
const SH_AUTO_MAX_FAILS = Math.max(2, Number(process.env.SH_AUTO_MAX_FAILS_IN_ROW) || 5);
const SH_AUTO_KEEP_PHOTOS = ['1', 'true', 'yes'].includes(String(process.env.SH_AUTO_KEEP_WEBSITE_PHOTOS || '').trim().toLowerCase());
const SH_AUTO_POLL_MS = 15000;
const SH_AUTO_PREFETCH = 8;      // how many products ahead get their website pictures requested (the pull takes about a minute)
const SH_AUTO_MAX_BATCH = 500;
const SH_AUTO_SYNC_MS = Math.max(2, Number(process.env.SH_AUTO_SYNC_MIN) || 10) * 60000;   // how often the batches are compared with the website
const SH_AUTO_ADD_NEW = shEnvOn(process.env.SH_AUTO_ADD_NEW, true);                          // products newly enabled on the website are added as a NEW batch at the end
const shAuto = { busy: false, syncing: false, fails: 0, prefetched: new Set(), thumbs: new Map() };

async function ensureShopifyAutoTables() {
  const ddls = [
    `CREATE TABLE SHOPIFY_AUTO_RUN (
       ID           NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       SUPPID       NUMBER NOT NULL,
       SUPP_NAME    VARCHAR2(300),
       LIST_KIND    VARCHAR2(10) NOT NULL,
       BATCH_SIZE   NUMBER NOT NULL,
       SEND_SHOPIFY NUMBER(1) DEFAULT 1 NOT NULL,
       STATUS       VARCHAR2(12) DEFAULT 'running' NOT NULL,
       NOTE         VARCHAR2(500),
       CREATED_AT   TIMESTAMP DEFAULT SYSTIMESTAMP,
       CREATED_BY   VARCHAR2(200),
       FINISHED_AT  TIMESTAMP
     )`,
    `CREATE TABLE SHOPIFY_AUTO_ITEM (
       ID         NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       RUN_ID     NUMBER NOT NULL,
       BATCH_NO   NUMBER NOT NULL,
       POS        NUMBER NOT NULL,
       STOCKID    NUMBER NOT NULL,
       STATE      VARCHAR2(12) DEFAULT 'waiting' NOT NULL,
       STEP       VARCHAR2(200),
       MESSAGE    VARCHAR2(1000),
       MSG_TYPE   VARCHAR2(8),
       UPDATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `ALTER TABLE SHOPIFY_AUTO_ITEM ADD (REDO NUMBER(1) DEFAULT 0 NOT NULL)`,
    `ALTER TABLE SHOPIFY_AUTO_ITEM ADD (GRP NUMBER(3) DEFAULT 0 NOT NULL)`,
    `CREATE INDEX SHOPIFY_AUTO_ITEM_IX ON SHOPIFY_AUTO_ITEM (RUN_ID, BATCH_NO)`,
    `CREATE INDEX SHOPIFY_AUTO_ITEM_SX ON SHOPIFY_AUTO_ITEM (STOCKID)`
  ];
  for (const sql of ddls) {
    try { await withConnection(conn => conn.execute(sql, [], { autoCommit: true })); console.log('[shopify][auto] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' ')); }
    catch (e) { if (e.errorNum !== 955 && e.errorNum !== 1408 && e.errorNum !== 1430) console.error('[shopify][auto] schema error:', e.message); }
  }
}

// ---------- small helpers ----------
async function shAutoSetItem(itemId, state, step, msg, type) {
  await withConnection(conn => conn.execute(
    `UPDATE SHOPIFY_AUTO_ITEM SET STATE = :s, STEP = :st, MESSAGE = :m, MSG_TYPE = :t, UPDATED_AT = SYSTIMESTAMP WHERE ID = :id`,
    { s: state, st: step ? shStr(step, 200) : null, m: msg ? shStr(msg, 1000) : null, t: type || null, id: itemId }, { autoCommit: true }));
}
async function shAutoIsRunning(runId) {
  const r = lower((await withConnection(conn => conn.execute(`SELECT STATUS FROM SHOPIFY_AUTO_RUN WHERE ID = :id`, { id: runId }))).rows)[0];
  return !!r && r.status === 'running';
}
async function shAutoPauseRun(runId, note) {
  await withConnection(conn => conn.execute(
    `UPDATE SHOPIFY_AUTO_RUN SET STATUS = 'paused', NOTE = :n WHERE ID = :id AND STATUS = 'running'`,
    { n: shStr(note, 500), id: runId }, { autoCommit: true }));
}
// Gives a claimed product back (the run was paused / stopped while it was waiting for something)
async function shAutoRelease(itemId, runId) {
  await withConnection(async conn => {
    await conn.execute(`UPDATE SHOPIFY_AUTO_ITEM SET STATE = 'waiting', STEP = NULL, UPDATED_AT = SYSTIMESTAMP WHERE ID = :id AND STATE = 'working'`, { id: itemId }, { autoCommit: true });
    const r = lower((await conn.execute(`SELECT STATUS FROM SHOPIFY_AUTO_RUN WHERE ID = :id`, { id: runId })).rows)[0];
    if (r && r.status === 'stopped') await conn.execute(`DELETE FROM SHOPIFY_AUTO_ITEM WHERE ID = :id AND STATE = 'waiting'`, { id: itemId }, { autoCommit: true });
  });
}
async function shAutoLoadRow(stockid) {
  return lower((await withConnection(conn => conn.execute(`${SH_STOCK_SELECT} WHERE s.STOCKID = :id`, { id: stockid }))).rows)[0] || null;
}
// "Pull from website" for products (same thing the camera window's button does)
async function shAutoRequestPull(ids, by) {
  await withConnection(async conn => {
    for (const id of ids) {
      await conn.execute(
        `MERGE INTO WOO_PHOTO_IMPORT t USING (SELECT :id AS STOCKID FROM dual) s ON (t.STOCKID = s.STOCKID)
         WHEN MATCHED THEN UPDATE SET t.STATUS = 'PENDING', t.REQUESTED_AT = SYSTIMESTAMP, t.REQUESTED_BY = :byu, t.FINISHED_AT = NULL, t.MESSAGE = NULL
         WHEN NOT MATCHED THEN INSERT (STOCKID, STATUS, REQUESTED_BY) VALUES (s.STOCKID, 'PENDING', :byu2)`,
        { id, byu: by || null, byu2: by || null }, { autoCommit: true });
      shAuto.prefetched.add(id);
    }
  });
}
// Asks the website for the pictures of the next few products now, so they are ready when their turn comes
async function shAutoPrefetch(runId, by) {
  try {
    const rows = lower((await withConnection(conn => conn.execute(
      `SELECT i.STOCKID FROM SHOPIFY_AUTO_ITEM i
        WHERE i.RUN_ID = :r AND i.STATE = 'waiting'
          AND NOT EXISTS (SELECT 1 FROM SHOPIFY_PHOTOS p WHERE p.STOCKID = i.STOCKID)
          AND NOT EXISTS (SELECT 1 FROM SHOPIFY_CONTENT c WHERE c.STOCKID = i.STOCKID AND DBMS_LOB.GETLENGTH(c.DESCRIPTION) > 0
                           AND (DBMS_LOB.GETLENGTH(c.IMAGE_DATA) > 0 OR c.IMAGE_DRIVE_FILE_ID IS NOT NULL) AND c.IMAGE_SOURCE IS NOT NULL)
        ORDER BY i.BATCH_NO, i.POS FETCH FIRST ${SH_AUTO_PREFETCH} ROWS ONLY`, { r: runId }))).rows);
    const todo = rows.map(r => Number(r.stockid)).filter(id => !shAuto.prefetched.has(id));
    if (todo.length) await shAutoRequestPull(todo, by);
  } catch (e) { console.error('[shopify][auto] prefetch:', e.message); }
}
async function shAutoWaitForPhotos(runId, id, by) {
  if (!shAuto.prefetched.has(id)) await shAutoRequestPull([id], by);
  const deadline = Date.now() + SH_AUTO_PHOTO_WAIT_MS;
  for (;;) {
    const row = lower((await withConnection(conn => conn.execute(
      `SELECT (SELECT COUNT(*) FROM SHOPIFY_PHOTOS WHERE STOCKID = :a) AS N,
              (SELECT MAX(STATUS)  FROM WOO_PHOTO_IMPORT WHERE STOCKID = :b) AS ST,
              (SELECT MAX(MESSAGE) FROM WOO_PHOTO_IMPORT WHERE STOCKID = :c) AS MSG
         FROM dual`, { a: id, b: id, c: id }))).rows)[0];
    if (Number(row.n) > 0) return { ok: true };
    const st = String(row.st || '').toUpperCase();
    if (st && st !== 'PENDING') {
      return { ok: false, kind: 'none', message: st === 'ERROR'
        ? 'Pull from website failed: ' + (row.msg || 'unknown error')
        : 'No pictures found on the website for this product — add photos with the camera button, then press Retry' };
    }
    if (Date.now() > deadline) return { ok: false, kind: 'timeout', message: 'The website did not send the pictures within ' + Math.round(SH_AUTO_PHOTO_WAIT_MS / 60000) + ' minutes (is the website sync, Hallan-WooSync.ps1, running?). Press Retry later.' };
    await shSleep(10000);
    if (!(await shAutoIsRunning(runId))) return { ok: false, kind: 'aborted' };
  }
}

// ---------- the worker: one product at a time ----------
async function shAutoClaimNext() {
  return withConnection(async conn => {
    const runs = lower((await conn.execute(`SELECT ID, SUPPID, SEND_SHOPIFY, CREATED_BY FROM SHOPIFY_AUTO_RUN WHERE STATUS = 'running' ORDER BY ID`)).rows);
    for (const run of runs) {
      const it = lower((await conn.execute(
        `SELECT ID, STOCKID, BATCH_NO, REDO FROM SHOPIFY_AUTO_ITEM WHERE RUN_ID = :r AND STATE = 'waiting' ORDER BY BATCH_NO, POS FETCH FIRST 1 ROWS ONLY`, { r: run.id })).rows)[0];
      if (!it) {
        const w = lower((await conn.execute(`SELECT COUNT(*) AS N FROM SHOPIFY_AUTO_ITEM WHERE RUN_ID = :r AND STATE = 'working'`, { r: run.id })).rows)[0];
        if (!Number(w.n)) await conn.execute(`UPDATE SHOPIFY_AUTO_RUN SET STATUS = 'finished', FINISHED_AT = SYSTIMESTAMP WHERE ID = :r AND STATUS = 'running'`, { r: run.id }, { autoCommit: true });
        continue;
      }
      const up = await conn.execute(
        `UPDATE SHOPIFY_AUTO_ITEM SET STATE = 'working', STEP = 'Starting…', MESSAGE = NULL, MSG_TYPE = NULL, REDO = 0, UPDATED_AT = SYSTIMESTAMP WHERE ID = :id AND STATE = 'waiting'`,
        { id: it.id }, { autoCommit: true });
      if (up.rowsAffected === 1) return { run, item: it };
    }
    return null;
  });
}

async function shAutoProcess(run, item) {
  const id = Number(item.stockid), itemId = Number(item.id), runId = Number(run.id);
  const by = (run.created_by ? run.created_by + ' ' : '') + '(automation)';
  const finish = (state, msg, type) => shAutoSetItem(itemId, state, null, msg, type);
  const step = s => shAutoSetItem(itemId, 'working', s, null, null);
  try {
    shAutoPrefetch(runId, by).catch(() => {});
    let r = await shAutoLoadRow(id);
    if (!r) { await finish('failed', 'Product not found', 'err'); return; }
    if (Number(r.sh_completed) === 1) { await finish('done', 'Already marked Completed — nothing to do', 'ok'); shAuto.fails = 0; return; }

    const redo = Number(item.redo) === 1;     // you pressed "Retry selected": make the picture again (the text stays)
    let held = false, needsReview = Number(r.content_review) === 1, picOk = false;
    const notes = [];

    // 1) pictures + 2) generate (skipped when the content is already there — no Gemini cost, unless you asked for a redo)
    if (redo || Number(r.content_ready) !== 1) {
      if (!Number(r.photo_count)) {
        await step('Pulling the pictures from the website…');
        const ph = await shAutoWaitForPhotos(runId, id, by);
        if (!ph.ok) {
          if (ph.kind === 'aborted') { await shAutoRelease(itemId, runId); return; }
          await finish('failed', ph.message, ph.kind === 'none' ? 'warn' : 'err');
          if (ph.kind === 'timeout') await shAutoFailCount(runId, 'The website is not sending pictures');
          return;
        }
      }
      if (!redo) {
        await step('Writing the text with Gemini…');
        const t = await shGenerateOne(r, by, false, 'text');
        needsReview = !!t.needs_review;
      }
      await step('Picture: starting…');
      const g = await shGenerateOne(r, by, redo, 'image', { chain: true, onStep: step });
      held = !!g.hold_website;
      picOk = !!g.picture_checked;
      needsReview = !!g.needs_review;
      if (g.note) notes.push(g.note);
      if (!held) await wooAutoQueue(id, by, WOO_GENERATE_MODE, 'generated');   // website (same as the Generate button)
      // The tidied picture is saved and passed its check: the pictures copied from the website are no longer needed.
      // Only when a REAL picture check ran (SH_IMG_CHECK_ON): with the checker off, "picOk" proves nothing, so the website pictures are kept.
      if (picOk && !held && !needsReview && !SH_AUTO_KEEP_PHOTOS && SH_IMG_CHECK_ON) {
        const c = await shLoadContent(id, false);
        if (c && c.has_edited && c.image_source === 'edited') {
          const del = await withConnection(async conn => {
            const files = lower((await conn.execute(
              `SELECT DRIVE_FILE_ID, THUMB_DRIVE_FILE_ID FROM SHOPIFY_PHOTOS WHERE STOCKID = :id AND SOURCE = 'website'`, { id })).rows);
            const result = await conn.execute(`DELETE FROM SHOPIFY_PHOTOS WHERE STOCKID = :id AND SOURCE = 'website'`, { id }, { autoCommit: true });
            return { files, rowsAffected: result.rowsAffected };
          });
          for (const f of del.files) { await drivePhotos.trash(f.drive_file_id); await drivePhotos.trash(f.thumb_drive_file_id); }
          if (del.rowsAffected) notes.push('website pictures deleted (' + del.rowsAffected + ')');
        }
      } else if (picOk && !SH_IMG_CHECK_ON && !SH_AUTO_KEEP_PHOTOS) {
        notes.push('website pictures kept — the automatic picture check is switched off');
      } else if (picOk && needsReview) {
        notes.push('content needs checking — website pictures kept for comparing');
      }
    }

    // 3) Shopify
    if (Number(run.send_shopify) === 1) {
      if (held) {
        await finish('held', (notes.join(' · ') || 'The picture needs checking') + ' — NOT sent to Shopify. Open Content, check or change the picture, then press "Send now".', 'warn');
        shAuto.fails = 0;
        return;
      }
      if (!shConfigured()) throw new Error('Shopify is not set up yet — add the SHOPIFY_ variables on Render');
      await step('Sending to Shopify…');
      r = await shAutoLoadRow(id);
      const out = await shPushOne(r, by, { requireContent: true });
      let what = (out.action === 'created' ? 'Created on Shopify' : 'Updated on Shopify') + (out.price ? ' at £' + out.price : '');
      if (out.warning) notes.push(out.warning);
      if (needsReview) notes.push('content still needs checking (press Check)');
      await finish('done', [what].concat(notes).join(' · '), (out.warning || needsReview) ? 'warn' : 'ok');
    } else {
      if (needsReview) notes.push('please check the ingredients / nutrition (press Check)');
      await finish('done', ['Content generated (not sent to Shopify)'].concat(notes).join(' · '), needsReview ? 'warn' : 'ok');
    }
    shAuto.fails = 0;
  } catch (e) {
    console.error('[shopify][auto] stock ' + id + ' failed:', e.message);
    try { await finish('failed', e.message, 'err'); } catch (_) {}
    await shAutoFailCount(runId, 'Several products failed in a row (last error: ' + shStr(e.message, 200) + ')');
  }
}
async function shAutoFailCount(runId, why) {
  shAuto.fails++;
  if (shAuto.fails >= SH_AUTO_MAX_FAILS) {
    shAuto.fails = 0;
    await shAutoPauseRun(runId, 'Paused automatically after ' + SH_AUTO_MAX_FAILS + ' problems in a row so no more Gemini credit is used. ' + why + '. Fix it, then press Resume.');
    console.error('[shopify][auto] run ' + runId + ' paused automatically: ' + why);
  }
}
async function shAutoTick() {
  if (shAuto.busy) return;
  shAuto.busy = true;
  try {
    for (;;) {
      const next = await shAutoClaimNext();
      if (!next) break;
      await shAutoProcess(next.run, next.item);
    }
  } catch (e) { console.error('[shopify][auto] worker error:', e.message); }
  finally { shAuto.busy = false; }
}
function startShopifyAutomation() {
  // a restart / redeploy in the middle of a product: that product simply goes back in the queue
  withConnection(conn => conn.execute(`UPDATE SHOPIFY_AUTO_ITEM SET STATE = 'waiting', STEP = NULL WHERE STATE = 'working'`, [], { autoCommit: true }))
    .catch(e => console.error('[shopify][auto] restart recovery:', e.message))
    .finally(() => {
      setInterval(() => { shAutoTick().catch(() => {}); }, SH_AUTO_POLL_MS);
      shAutoTick().catch(() => {});
      setTimeout(() => { shAutoMaintainAll().catch(() => {}); }, 45000);          // right after a restart: clean up the batches
      setInterval(() => { shAutoMaintainAll().catch(() => {}); }, SH_AUTO_SYNC_MS);
      console.log('[shopify][auto] automation worker started');
    });
}
const shAutoKick = () => { setTimeout(() => { shAutoTick().catch(() => {}); }, 300); };

// ---------- small tidy pictures for the batch list (cached, so polling is cheap) ----------
async function shAutoThumbs(ids) {
  const out = new Map();
  if (!sharpLib || !ids.length) return out;
  const binds = {};
  const inList = ids.map((id, i) => { binds['t' + i] = id; return ':t' + i; }).join(',');
  const metas = lower((await withConnection(conn => conn.execute(
    `SELECT STOCKID, DBMS_LOB.GETLENGTH(IMAGE_DATA) AS L, IMAGE_DRIVE_FILE_ID, IMAGE_SOURCE, TO_CHAR(GENERATED_AT, 'YYYYMMDDHH24MISSFF3') AS G
       FROM SHOPIFY_CONTENT WHERE STOCKID IN (${inList}) AND IMAGE_SOURCE IS NOT NULL`, binds))).rows);
  for (const m of metas) {
    const sid = Number(m.stockid);
    if (!(Number(m.l) > 0) && !m.image_drive_file_id) continue;
    const key = sid + ':' + m.g + ':' + (m.image_drive_file_id || m.l) + ':' + m.image_source;
    let hit = shAuto.thumbs.get(sid);
    if (!hit || hit.key !== key) {
      try {
        const c = await shLoadContent(sid, true);
        const buf = c && c.image && c.image.buffer;
        if (!buf) continue;
        const jpg = await sharpLib(Buffer.from(buf)).resize(150, 150, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).jpeg({ quality: 70 }).toBuffer();
        hit = { key, url: 'data:image/jpeg;base64,' + jpg.toString('base64') };
        shAuto.thumbs.set(sid, hit);
        if (shAuto.thumbs.size > 1500) shAuto.thumbs.delete(shAuto.thumbs.keys().next().value);
      } catch (e) { console.error('[shopify][auto] thumbnail for ' + sid + ':', e.message); continue; }
    }
    out.set(sid, hit.url);
  }
  return out;
}

// ---------- ONLY products that are on the website ----------
// "On the website" = the same rule the Shopify list badge uses (wooResolve): linked in WOO_SYNC, or website SKU = stock id, or website barcode (GTIN).
// Any website status counts (published, draft, private ...) except trash. If the website list cannot be read, NOTHING is changed.
async function shAutoOnWebsite(ids) {
  const web = await wcGetProducts(false);
  if (!web.configured) return { ok: false, error: 'The website (WooCommerce) is not connected, so the products on the website cannot be listed.' };
  if (!web.map || !web.map.size) return { ok: false, error: 'Could not read the product list from the website' + (web.error ? ' (' + web.error + ')' : '') + '. Try again in a minute.' };
  const links = await wooLinkMap();
  const set = new Set();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500), binds = {};
    const inList = chunk.map((id, k) => { binds['w' + k] = id; return ':w' + k; }).join(',');
    const rows = lower((await withConnection(conn => conn.execute(`${SH_STOCK_SELECT} WHERE s.STOCKID IN (${inList})`, binds))).rows);
    rows.forEach(r => {
      const sid = Number(r.stockid);
      const lk = links.get(sid);
      if (lk) { if (String(lk.status).toLowerCase() !== 'trash') set.add(sid); return; }
      const wb = wooResolve(sid, String(r.barcodes || '').split(',').map(b => b.trim()).filter(Boolean), links, web.map);
      if (wb.web_status !== 'not_found' && wb.web_status !== 'unknown' && wb.web_status !== 'trash') set.add(sid);
    });
  }
  return { ok: true, set };
}
// Products of a supplier list that could go into a batch (not Completed, not already in this / another running automation, not already done)
async function shAutoCandidateIds(suppId, list, runId) {
  const clause = list === 'yes' ? 'AND ss.PREFERRED = 1' : list === 'no' ? 'AND NVL(ss.PREFERRED, 0) != 1' : '';
  const rows = lower((await withConnection(conn => conn.execute(
    `SELECT s.STOCKID FROM VESTOCK s
       LEFT JOIN SHOPIFY_CONTENT ct ON ct.STOCKID = s.STOCKID
      WHERE s.STOCKID IN (SELECT ss.STOCKID FROM SUPPLIER_STOCK ss WHERE ss.SUPPID = :suppId ${clause})
        AND NVL(ct.COMPLETED, 0) <> 1
        AND NVL(ct.DO_LATER, 0) <> 1
        AND NVL(ct.IN_GENERATE, 0) <> 1
        AND NOT EXISTS (SELECT 1 FROM SHOPIFY_AUTO_ITEM i JOIN SHOPIFY_AUTO_RUN r ON r.ID = i.RUN_ID
                         WHERE i.STOCKID = s.STOCKID AND (i.RUN_ID = :runId OR i.STATE IN ('done', 'held') OR r.STATUS IN ('running', 'paused')))
      ORDER BY (SELECT MAX(NVL(s2.PREFERRED, 0)) FROM SUPPLIER_STOCK s2 WHERE s2.STOCKID = s.STOCKID AND s2.SUPPID = :suppId2) DESC, s.NAME`,
    { suppId, suppId2: suppId, runId }))).rows);
  return rows.map(r => Number(r.stockid));
}
// Pure functions (no database): which products leave, which come in, and the new batch numbers.
//   - waiting / failed products that are NOT on the website leave (done, held and in-progress ones are never removed)
//   - original products (GRP 0) are packed again into full batches of `size`, in their old order
//   - products added later (GRP 1) follow as their own NEW batches at the end, in the order they arrived
function shAutoPlanChanges(items, onSite, candIds, addNew) {
  const removeIds = items.filter(x => (x.state === 'waiting' || x.state === 'failed') && !onSite.has(Number(x.stockid))).map(x => Number(x.id));
  const rm = new Set(removeIds);
  const have = new Set(items.filter(x => !rm.has(Number(x.id))).map(x => Number(x.stockid)));
  const addIds = addNew ? candIds.filter(id => onSite.has(id) && !have.has(id)) : [];
  return { removeIds, addIds };
}
function shAutoRenumber(items, size) {
  const byOld = (a, b) => (Number(a.batch_no) - Number(b.batch_no)) || (Number(a.pos) - Number(b.pos));
  const base = items.filter(x => !(Number(x.grp) > 0)).sort(byOld);
  const fresh = items.filter(x => Number(x.grp) > 0).sort((a, b) => Number(a.pos) - Number(b.pos));
  const out = [];
  base.forEach((x, i) => out.push({ id: Number(x.id), batch: Math.floor(i / size) + 1, pos: i + 1 }));
  const k = Math.ceil(base.length / size);
  fresh.forEach((x, j) => out.push({ id: Number(x.id), batch: k + Math.floor(j / size) + 1, pos: base.length + j + 1 }));
  return out;
}
// Compare ONE automation with the website: remove what is not on it, add what newly is, re-pack the batches.
async function shAutoMaintainOne(runId) {
  if (shAuto.syncing) return { busy: true, removed: 0, added: 0, moved: 0 };
  shAuto.syncing = true;
  try {
    const run = lower((await withConnection(conn => conn.execute(`SELECT ID, SUPPID, LIST_KIND, BATCH_SIZE, STATUS FROM SHOPIFY_AUTO_RUN WHERE ID = :id`, { id: runId }))).rows)[0];
    if (!run || run.status === 'stopped') return { removed: 0, added: 0, moved: 0 };
    const size = Math.max(1, Number(run.batch_size));
    const loadItems = async () => lower((await withConnection(conn => conn.execute(
      `SELECT ID, STOCKID, BATCH_NO, POS, STATE, GRP FROM SHOPIFY_AUTO_ITEM WHERE RUN_ID = :r`, { r: runId }, { maxRows: 0 }))).rows);
    let items = await loadItems();
    const candIds = SH_AUTO_ADD_NEW ? await shAutoCandidateIds(Number(run.suppid), run.list_kind, runId) : [];
    const checkIds = [...new Set(items.filter(x => x.state === 'waiting' || x.state === 'failed').map(x => Number(x.stockid)).concat(candIds))];
    const web = await shAutoOnWebsite(checkIds);
    if (!web.ok) return { error: web.error };
    const plan = shAutoPlanChanges(items, web.set, candIds, SH_AUTO_ADD_NEW);
    let removed = 0;
    if (plan.removeIds.length) {
      const r = await withConnection(conn => conn.executeMany(`DELETE FROM SHOPIFY_AUTO_ITEM WHERE ID = :id AND STATE IN ('waiting', 'failed')`, plan.removeIds.map(id => ({ id })), { autoCommit: true }));
      removed = r.rowsAffected || 0;
    }
    if (plan.addIds.length) {
      const maxPos = items.reduce((m, x) => Math.max(m, Number(x.pos)), 0);
      await withConnection(conn => conn.executeMany(
        `INSERT INTO SHOPIFY_AUTO_ITEM (RUN_ID, BATCH_NO, POS, STOCKID, GRP) VALUES (:run, 0, :pos, :sid, 1)`,
        plan.addIds.map((sid, i) => ({ run: runId, pos: maxPos + i + 1, sid })), { autoCommit: true }));
    }
    items = await loadItems();
    const cur = new Map(items.map(x => [Number(x.id), x]));
    const changes = shAutoRenumber(items, size).filter(c => { const o = cur.get(c.id); return Number(o.batch_no) !== c.batch || Number(o.pos) !== c.pos; });
    if (changes.length) {
      await withConnection(conn => conn.executeMany(`UPDATE SHOPIFY_AUTO_ITEM SET BATCH_NO = :b, POS = :p WHERE ID = :id`,
        changes.map(c => ({ b: c.batch, p: c.pos, id: c.id })), { autoCommit: true }));
    }
    const waiting = items.filter(x => x.state === 'waiting').length;
    if (run.status === 'finished' && waiting > 0) {
      await withConnection(conn => conn.execute(`UPDATE SHOPIFY_AUTO_RUN SET STATUS = 'running', NOTE = NULL, FINISHED_AT = NULL WHERE ID = :id AND STATUS = 'finished'`, { id: runId }, { autoCommit: true }));
    }
    return { removed, added: plan.addIds.length, moved: changes.length };
  } finally { shAuto.syncing = false; }
}
async function shAutoMaintainAll() {
  try {
    const runs = lower((await withConnection(conn => conn.execute(
      `SELECT r.ID FROM SHOPIFY_AUTO_RUN r WHERE r.STATUS IN ('running', 'paused', 'finished')
          AND r.ID = (SELECT MAX(r2.ID) FROM SHOPIFY_AUTO_RUN r2 WHERE r2.SUPPID = r.SUPPID)`))).rows);
    for (const r of runs) {
      const out = await shAutoMaintainOne(Number(r.id));
      if (out.error) { console.error('[shopify][auto] website check skipped:', out.error); break; }
      if (out.removed || out.added) { console.log('[shopify][auto] run ' + r.id + ': removed ' + out.removed + ' not on the website, added ' + out.added + ' new, re-packed ' + out.moved); shAutoKick(); }
    }
  } catch (e) { console.error('[shopify][auto] website check failed:', e.message); }
}

// ---------- routes ----------
// Suppliers that have already been worked on (so they do not have to be searched for again)
app.get('/api/stock/shopify/auto/suppliers', async (req, res) => {
  try {
    const rows = lower((await withConnection(conn => conn.execute(
      `WITH started AS (
         SELECT STOCKID FROM SHOPIFY_CONTENT
         UNION
         SELECT STOCKID FROM SHOPIFY_PHOTOS
       ), cand AS (
         SELECT ss.SUPPID FROM SUPPLIER_STOCK ss JOIN started st ON st.STOCKID = ss.STOCKID WHERE ss.PREFERRED = 1
         UNION
         SELECT SUPPID FROM SHOPIFY_AUTO_RUN
       )
       SELECT su.SUPPID, su.NAME,
              COUNT(DISTINCT ss.STOCKID) AS TOTAL,
              COUNT(DISTINCT st.STOCKID) AS STARTED,
              COUNT(DISTINCT CASE WHEN ct.COMPLETED = 1 THEN ss.STOCKID END) AS COMPLETED,
              (SELECT MAX(r.STATUS) FROM SHOPIFY_AUTO_RUN r WHERE r.SUPPID = su.SUPPID AND r.STATUS IN ('running', 'paused')) AS AUTO_STATUS
         FROM cand c
         JOIN SUPPLIERS su ON su.SUPPID = c.SUPPID
         JOIN SUPPLIER_STOCK ss ON ss.SUPPID = su.SUPPID
         LEFT JOIN started st ON st.STOCKID = ss.STOCKID
         LEFT JOIN SHOPIFY_CONTENT ct ON ct.STOCKID = ss.STOCKID
        GROUP BY su.SUPPID, su.NAME
        ORDER BY STARTED DESC, su.NAME`))).rows);
    res.json({ items: rows.map(r => ({ suppid: Number(r.suppid), name: r.name, total: Number(r.total) || 0, started: Number(r.started) || 0,
                                       completed: Number(r.completed) || 0, auto_status: r.auto_status || '' })) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// The newest automation of a supplier (a running / paused one first) with its batches (counts only)
app.get('/api/stock/shopify/auto/latest', async (req, res) => {
  const suppId = Number(req.query.suppid);
  if (!Number.isFinite(suppId)) return res.status(400).json({ error: 'suppid is required' });
  try {
    const out = await withConnection(async conn => {
      const run = lower((await conn.execute(
        `SELECT ID, SUPPID, SUPP_NAME, LIST_KIND, BATCH_SIZE, SEND_SHOPIFY, STATUS, NOTE, CREATED_AT, CREATED_BY, FINISHED_AT
           FROM SHOPIFY_AUTO_RUN WHERE SUPPID = :s
          ORDER BY CASE WHEN STATUS IN ('running', 'paused') THEN 0 ELSE 1 END, ID DESC FETCH FIRST 1 ROWS ONLY`, { s: suppId })).rows)[0];
      if (!run) return { run: null, batches: [] };
      const b = lower((await conn.execute(
        `SELECT i.BATCH_NO,
                COUNT(*) AS TOTAL,
                SUM(CASE WHEN i.STATE = 'done' THEN 1 ELSE 0 END) AS DONE,
                SUM(CASE WHEN i.STATE = 'held' THEN 1 ELSE 0 END) AS HELD,
                SUM(CASE WHEN i.STATE = 'failed' THEN 1 ELSE 0 END) AS FAILED,
                SUM(CASE WHEN i.STATE = 'working' THEN 1 ELSE 0 END) AS WORKING,
                SUM(CASE WHEN i.STATE = 'waiting' THEN 1 ELSE 0 END) AS WAITING,
                SUM(CASE WHEN NVL(ct.COMPLETED, 0) = 1 THEN 1 ELSE 0 END) AS COMPLETED,
                SUM(CASE WHEN i.GRP > 0 THEN 1 ELSE 0 END) AS NEWN
           FROM SHOPIFY_AUTO_ITEM i LEFT JOIN SHOPIFY_CONTENT ct ON ct.STOCKID = i.STOCKID
          WHERE i.RUN_ID = :r GROUP BY i.BATCH_NO ORDER BY i.BATCH_NO`, { r: run.id })).rows);
      const batches = b.map(x => ({ batch_no: Number(x.batch_no), total: Number(x.total) || 0, done: Number(x.done) || 0, held: Number(x.held) || 0,
                                   failed: Number(x.failed) || 0, working: Number(x.working) || 0, waiting: Number(x.waiting) || 0, completed: Number(x.completed) || 0, is_new: (Number(x.newn) || 0) > 0 }));
      const sum = k => batches.reduce((a, x) => a + x[k], 0);
      return {
        run: { id: Number(run.id), supp_name: run.supp_name, list: run.list_kind, batch_size: Number(run.batch_size), send_shopify: Number(run.send_shopify) === 1,
               status: run.status, note: run.note || '', created_at: run.created_at, created_by: run.created_by || '', finished_at: run.finished_at },
        batches,
        totals: { total: sum('total'), completed: sum('completed'), processed: sum('done') + sum('held') + sum('failed') }
      };
    });
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// One batch with everything per product (name, Shopify + website links, picture, status ...)
app.get('/api/stock/shopify/auto/batch', async (req, res) => {
  const runId = Number(req.query.run), batch = Number(req.query.batch);
  if (!Number.isFinite(runId) || !Number.isFinite(batch)) return res.status(400).json({ error: 'run and batch are required' });
  try {
    const items = lower((await withConnection(conn => conn.execute(
      `SELECT ID, STOCKID, POS, STATE, STEP, MESSAGE, MSG_TYPE FROM SHOPIFY_AUTO_ITEM WHERE RUN_ID = :r AND BATCH_NO = :b ORDER BY POS`, { r: runId, b: batch }))).rows);
    if (!items.length) return res.json({ items: [] });
    const ids = items.map(i => Number(i.stockid));
    const binds = {};
    const inList = ids.map((id, i) => { binds['i' + i] = id; return ':i' + i; }).join(',');
    const [dbRows, cat, web, wooLinks, wooQueue, thumbs] = await Promise.all([
      withConnection(conn => conn.execute(`${SH_STOCK_SELECT} WHERE s.STOCKID IN (${inList})`, binds)),
      shGetCatalogue(false), wcGetProducts(false), wooLinkMap(), wooQueueMap(), shAutoThumbs(ids)
    ]);
    const byId = new Map(lower(dbRows.rows).map(r => [Number(r.stockid), r]));
    res.json({
      shopify_ok: !!(cat.configured && !cat.error && cat.map),
      website_ok: !!web.map || wooLinks.size > 0,
      items: items.map(it => {
        const sid = Number(it.stockid), r = byId.get(sid) || {};
        const st = shStatusFor(cat, r), p = shBuildPayload(r);
        const wb = wooResolve(sid, String(r.barcodes || '').split(',').map(b => b.trim()).filter(Boolean), wooLinks, web.map);
        const wq = wooQueue.get(sid) || null;
        return {
          stockid: sid, pos: Number(it.pos), state: it.state, step: it.step || '', message: it.message || '', msg_type: it.msg_type || '',
          name: r.name || ('Product ' + sid), sku: p.sku, price: p.price, qty: p.qty,
          content_ready: Number(r.content_ready) === 1, content_review: Number(r.content_review) === 1,
          photo_count: Number(r.photo_count) || 0, sh_completed: Number(r.sh_completed) === 1,
          shopify_status: st.shopify_status, shopify_url: st.shopify_url,
          web_status: wb.web_status, web_id: wb.web_id, web_url: wb.web_url, web_edit_url: wb.web_edit_url,
          web_queue: wq ? wq.status : '', web_queue_msg: wq ? wq.message : '',
          thumb: thumbs.get(sid) || null
        };
      })
    });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Start an automation. Body: { suppid, list:'yes'|'no'|'both', batch_size, send }
// Only products that are ON THE WEBSITE go into the batches (the others are left out).
app.post('/api/stock/shopify/auto/start', async (req, res) => {
  const b = req.body || {};
  const suppId = Number(b.suppid);
  const list = ['yes', 'no', 'both'].includes(b.list) ? b.list : null;
  const size = Math.floor(Number(b.batch_size));
  if (!Number.isFinite(suppId) || !list) return res.status(400).json({ error: 'suppid and list are required' });
  if (!Number.isFinite(size) || size < 1 || size > SH_AUTO_MAX_BATCH) return res.status(400).json({ error: 'Products per batch must be between 1 and ' + SH_AUTO_MAX_BATCH });
  if (!process.env.GEMINI_API_KEY) return res.status(400).json({ error: 'GEMINI_API_KEY is not set on the server (Render environment variables).' });
  const send = b.send === false ? 0 : 1;
  if (send && !shConfigured()) return res.status(400).json({ error: 'Shopify is not set up yet — add the SHOPIFY_ variables on Render (or untick "Send to Shopify").' });
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    const act = lower((await withConnection(conn => conn.execute(`SELECT COUNT(*) AS N FROM SHOPIFY_AUTO_RUN WHERE SUPPID = :s AND STATUS IN ('running', 'paused')`, { s: suppId }))).rows)[0];
    if (Number(act.n) > 0) return res.status(400).json({ error: 'This supplier already has an automation running or paused. Stop it first, or let it finish.' });
    const all = await shAutoCandidateIds(suppId, list, 0);
    if (!all.length) return res.status(400).json({ error: 'Nothing to do — every product on this list is already Completed or already done by an earlier automation.' });
    const web = await shAutoOnWebsite(all);
    if (!web.ok) return res.status(400).json({ error: web.error });
    const ids = all.filter(id => web.set.has(id));
    const skipped = all.length - ids.length;
    if (!ids.length) return res.status(400).json({ error: 'None of the ' + all.length + ' products on this list are on the website yet, so there is nothing to do.' });
    const out = await withConnection(async conn => {
      const sup = lower((await conn.execute(`SELECT NAME FROM SUPPLIERS WHERE SUPPID = :s`, { s: suppId })).rows)[0];
      const ins = await conn.execute(
        `INSERT INTO SHOPIFY_AUTO_RUN (SUPPID, SUPP_NAME, LIST_KIND, BATCH_SIZE, SEND_SHOPIFY, CREATED_BY)
         VALUES (:s, :n, :l, :b, :snd, :byu) RETURNING ID INTO :oid`,
        { s: suppId, n: sup ? sup.name : null, l: list, b: size, snd: send, byu: by, oid: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } }, { autoCommit: true });
      const runId = Number(ins.outBinds.oid[0]);
      const binds = ids.map((sid, i) => ({ run: runId, b: Math.floor(i / size) + 1, pos: i + 1, sid }));
      await conn.executeMany(`INSERT INTO SHOPIFY_AUTO_ITEM (RUN_ID, BATCH_NO, POS, STOCKID) VALUES (:run, :b, :pos, :sid)`, binds, { autoCommit: true });
      return { ok: true, run_id: runId, total: ids.length, batches: Math.ceil(ids.length / size), skipped_not_on_website: skipped };
    });
    shAuto.fails = 0;
    shAutoKick();
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Pause / resume / stop.  POST /api/stock/shopify/auto/run/:id/pause | resume | stop
app.post('/api/stock/shopify/auto/run/:id/:action', async (req, res) => {
  const id = Number(req.params.id), action = req.params.action;
  if (!Number.isFinite(id) || !['pause', 'resume', 'stop', 'sync'].includes(action)) return res.status(400).json({ error: 'Bad request' });
  if (action === 'sync') {      // compare with the website now: remove what is not on it, add new products as a NEW batch, re-pack
    try {
      const out = await shAutoMaintainOne(id);
      if (out.error) return res.status(400).json({ error: out.error });
      if (out.busy) return res.status(400).json({ error: 'A website check is already running — try again in a moment.' });
      if (out.added) shAutoKick();
      return res.json(Object.assign({ ok: true }, out));
    } catch (e) { console.error(e); return res.status(500).json({ error: e.message }); }
  }
  try {
    await withConnection(async conn => {
      if (action === 'pause') await conn.execute(`UPDATE SHOPIFY_AUTO_RUN SET STATUS = 'paused', NOTE = 'Paused by you. The product being worked on finishes first.' WHERE ID = :id AND STATUS = 'running'`, { id }, { autoCommit: true });
      if (action === 'resume') await conn.execute(`UPDATE SHOPIFY_AUTO_RUN SET STATUS = 'running', NOTE = NULL WHERE ID = :id AND STATUS = 'paused'`, { id }, { autoCommit: true });
      if (action === 'stop') {
        await conn.execute(`UPDATE SHOPIFY_AUTO_RUN SET STATUS = 'stopped', NOTE = 'Stopped by you.', FINISHED_AT = SYSTIMESTAMP WHERE ID = :id AND STATUS IN ('running', 'paused')`, { id }, { autoCommit: true });
        await conn.execute(`DELETE FROM SHOPIFY_AUTO_ITEM WHERE RUN_ID = :id AND STATE = 'waiting'`, { id }, { autoCommit: true });   // finished products stay as they are
      }
    });
    if (action === 'resume') { shAuto.fails = 0; shAutoKick(); }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Retry. Body: { run, stockids:[...] or stockid, redo:true|false }
//   failed          -> tried again from where it stopped
//   held / done     -> redo:false = just send it now (after you checked it);  redo:true = make the PICTURE again (uses Gemini, the text stays)
// Products already marked Completed are never touched.
app.post('/api/stock/shopify/auto/retry', async (req, res) => {
  const b = req.body || {};
  const runId = Number(b.run);
  const ids = (Array.isArray(b.stockids) ? b.stockids : (b.stockid != null ? [b.stockid] : [])).map(Number).filter(Number.isFinite).slice(0, 1000);
  const redo = b.redo === true ? 1 : 0;
  if (!Number.isFinite(runId) || !ids.length) return res.status(400).json({ error: 'run and stockids are required' });
  try {
    const out = await withConnection(async conn => {
      const run = lower((await conn.execute(`SELECT STATUS FROM SHOPIFY_AUTO_RUN WHERE ID = :id`, { id: runId })).rows)[0];
      if (!run) return { error: 'Automation not found' };
      if (run.status === 'stopped') return { error: 'This automation was stopped — start a new one' };
      let changed = 0;
      for (const sid of ids) {
        const up = await conn.execute(
          `UPDATE SHOPIFY_AUTO_ITEM SET REDO = CASE WHEN STATE = 'failed' THEN 0 ELSE :redo END, STATE = 'waiting', STEP = NULL, MESSAGE = NULL, MSG_TYPE = NULL, UPDATED_AT = SYSTIMESTAMP
            WHERE RUN_ID = :r AND STOCKID = :s AND STATE IN ('failed', 'held', 'done')
              AND NOT EXISTS (SELECT 1 FROM SHOPIFY_CONTENT c WHERE c.STOCKID = :s2 AND c.COMPLETED = 1)`,
          { redo, r: runId, s: sid, s2: sid }, { autoCommit: true });
        changed += up.rowsAffected || 0;
      }
      if (!changed) return { error: 'Nothing to retry — those products are already Completed or still being worked on' };
      await conn.execute(`UPDATE SHOPIFY_AUTO_RUN SET STATUS = 'running', NOTE = NULL, FINISHED_AT = NULL WHERE ID = :r AND STATUS = 'finished'`, { r: runId }, { autoCommit: true });
      return { ok: true, changed, paused: run.status === 'paused' };
    });
    if (out.error) return res.status(400).json({ error: out.error });
    shAuto.fails = 0;
    shAutoKick();
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Supplier search ----
app.get('/api/suppliers/search', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ items: [] });
  try {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const binds = {};
    const matchExprs = words.map((w, i) => {
      binds['w' + i] = w;
      return `CASE WHEN UPPER(NAME) LIKE '%' || UPPER(:w${i}) || '%' THEN 1 ELSE 0 END`;
    });
    const orClauses = words.map((w, i) => `UPPER(NAME) LIKE '%' || UPPER(:w${i}) || '%'`).join(' OR ');
    const result = await withConnection(conn => conn.execute(
      `SELECT SUPPID, NAME FROM (
         SELECT SUPPID, NAME, (${matchExprs.join(' + ')}) AS MATCH_COUNT
         FROM SUPPLIERS WHERE ${orClauses}
       )
       ORDER BY MATCH_COUNT DESC, NAME
       FETCH FIRST 25 ROWS ONLY`,
      binds
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

async function ensureGoodsInFinishedByColumn() {
  const statements = [
    `ALTER TABLE GOODS_IN_SESSIONS ADD (FINISHED_BY VARCHAR2(200))`,
    `ALTER TABLE GOODS_IN_SESSIONS ADD (PLACED_ORDER_ID NUMBER)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
      } catch (e) {
        if (e.errorNum !== 1430) console.error('[goods-in] finished-by column:', e.message);
      }
    }
  });
}

/* ---------------------------------------------------------
   GOODS IN — orders placed
   A placed supplier order is one row: supplier, when it was ordered,
   who placed it, and an optional expected date that can be filled later.
   This step only lists rows and saves Expected on. It does not create
   a row from the existing Place Order screen.
   --------------------------------------------------------- */
function placedOrderListFilters(query) {
  const scanning = String((query && query.scanning) || '');
  if (scanning && scanning !== 'yes' && scanning !== 'no') return { error: 'Scanning filter is yes or no.' };
  const expected = String((query && query.expected) || '');
  if (expected && expected !== 'allocated' && expected !== 'unallocated') {
    return { error: 'Expected filter is allocated or unallocated.' };
  }
  const hasRange = query && query.range != null && String(query.range) !== '';
  let days = null;
  if (hasRange || !scanning) {
    const range = String((query && query.range) || '1w');
    days = { '1d': 1, '1w': 7, '1m': 30 }[range];
    if (!days) return { error: 'Choose 1 day, 1 week, or 1 month.' };
  }
  return { days, expected, scanning };
}

function placedOrderExpectedDate(value) {
  if (value == null || value === '') return { date: null };
  const s = String(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return { error: 'Use a real date.' };
  const parts = s.split('-').map(Number);
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  if (dt.getUTCFullYear() !== parts[0] || dt.getUTCMonth() !== parts[1] - 1 || dt.getUTCDate() !== parts[2]) {
    return { error: 'Use a real date.' };
  }
  return { date: s };
}

async function ensureSupplierOrdersPlacedTable() {
  const statements = [
    `CREATE TABLE SUPPLIER_ORDERS_PLACED (
       ORDER_ID       NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       SUPPLIER_NAME  VARCHAR2(200) NOT NULL,
       ORDERED_AT     TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
       ORDERED_BY     VARCHAR2(200) NOT NULL,
       EXPECTED_ON     DATE,
       START_SCANNING  CHAR(1) DEFAULT 'N' NOT NULL,
       SCANNING_YES_AT TIMESTAMP
     )`,
    `CREATE INDEX SUPPLIER_ORDERS_PLACED_AT_IX ON SUPPLIER_ORDERS_PLACED (ORDERED_AT)`,
    `ALTER TABLE SUPPLIER_ORDERS_PLACED ADD (START_SCANNING CHAR(1) DEFAULT 'N' NOT NULL)`,
    `ALTER TABLE SUPPLIER_ORDERS_PLACED ADD (SCANNING_YES_AT TIMESTAMP)`,
    `ALTER TABLE SUPPLIER_ORDERS_PLACED ADD (SCAN_CLOSED CHAR(1) DEFAULT 'N')`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[goodsin] applied:', sql.trim().split(/\s+/).slice(0, 4).join(' '));
      } catch (e) {
        // 955 = table or index already exists. 1430 = column already exists.
        if (e.errorNum !== 955 && e.errorNum !== 1430) console.error('[goodsin] schema error:', e.message);
      }
    }
  });
}

app.get('/api/goodsin/suppliers', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT SUPPID, NAME FROM SUPPLIERS WHERE NAME IS NOT NULL ORDER BY NAME`
    ));
    res.json({
      suppliers: lower(result.rows).map(row => ({
        suppid: row.suppid,
        name: row.name
      })).filter(row => String(row.name || '').trim())
    });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.get('/api/goodsin/placed-orders', async (req, res) => {
  const filters = placedOrderListFilters(req.query);
  if (filters.error) return res.status(400).json({ error: filters.error });
  const where = [];
  const binds = {};
  if (filters.days) {
    where.push(`ORDERED_AT >= SYSTIMESTAMP - NUMTODSINTERVAL(:days, 'DAY')`);
    binds.days = filters.days;
  }
  if (filters.expected === 'allocated') where.push('EXPECTED_ON IS NOT NULL');
  if (filters.expected === 'unallocated') where.push('EXPECTED_ON IS NULL');
  if (filters.scanning === 'yes') where.push(`TRIM(NVL(START_SCANNING, 'N')) = 'Y'`);
  if (filters.scanning === 'no') where.push(`TRIM(NVL(START_SCANNING, 'N')) = 'N'`);
  if (String(req.query.scanlist || '') === 'open') {
    where.push(`NVL(SCAN_CLOSED, 'N') <> 'Y'`);
    where.push(`NOT (
      EXISTS (
        SELECT 1 FROM GOODS_IN_SESSIONS s
        WHERE s.STATUS = 'COMPLETED'
          AND UPPER(TRIM(s.SUPPLIER_NAME)) = UPPER(TRIM(SUPPLIER_ORDERS_PLACED.SUPPLIER_NAME))
          AND s.COMPLETED_AT >= NVL(SUPPLIER_ORDERS_PLACED.SCANNING_YES_AT, SUPPLIER_ORDERS_PLACED.ORDERED_AT)
      )
      AND NOT EXISTS (
        SELECT 1 FROM GOODS_IN_SESSIONS o
        WHERE o.STATUS = 'OPEN'
          AND UPPER(TRIM(o.SUPPLIER_NAME)) = UPPER(TRIM(SUPPLIER_ORDERS_PLACED.SUPPLIER_NAME))
          AND o.STARTED_AT >= NVL(SUPPLIER_ORDERS_PLACED.SCANNING_YES_AT, SUPPLIER_ORDERS_PLACED.ORDERED_AT)
      )
    )`);
  }
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT ORDER_ID, SUPPLIER_NAME, ORDERED_BY,
              TO_CHAR(ORDERED_AT, 'YYYY-MM-DD HH24:MI') AS ORDERED_AT,
              TO_CHAR(EXPECTED_ON, 'YYYY-MM-DD') AS EXPECTED_ON,
              NVL(START_SCANNING, 'N') AS START_SCANNING,
              TO_CHAR(SCANNING_YES_AT, 'YYYY-MM-DD') AS SCANNING_YES_AT
         FROM SUPPLIER_ORDERS_PLACED
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY ORDERED_AT DESC, ORDER_ID DESC`,
      binds
    ));
    res.json({ orders: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/goodsin/placed-orders', async (req, res) => {
  const supplier = String((req.body && req.body.supplier_name) || '').trim().slice(0, 200);
  const person = String((req.body && req.body.ordered_by) || '').trim().slice(0, 200);
  if (!supplier) return res.status(400).json({ error: 'Enter a supplier name.' });
  if (!person) return res.status(400).json({ error: 'Enter the person.' });
  const parsed = placedOrderExpectedDate(req.body && req.body.ordered_on);
  if (!parsed.date) return res.status(400).json({ error: parsed.error || 'Choose the order date.' });
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO SUPPLIER_ORDERS_PLACED (SUPPLIER_NAME, ORDERED_AT, ORDERED_BY, START_SCANNING)
       VALUES (:supplier, TO_TIMESTAMP(:ordered, 'YYYY-MM-DD'), :person, 'N')
       RETURNING ORDER_ID INTO :id`,
      {
        supplier,
        ordered: parsed.date,
        person,
        id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
      },
      { autoCommit: true }
    ));
    const orderId = result.outBinds && result.outBinds.id && result.outBinds.id[0];
    res.json({ ok: true, order_id: orderId, ordered_on: parsed.date });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.put('/api/goodsin/placed-orders/:id/scanning', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Order not found.' });
  const on = !!(req.body && (req.body.start_scanning === true || req.body.start_scanning === 'Y'));
  try {
    const result = await withConnection(conn => conn.execute(
      `UPDATE SUPPLIER_ORDERS_PLACED
          SET START_SCANNING = :flag,
              SCANNING_YES_AT = CASE WHEN :flag = 'Y' THEN SYSTIMESTAMP ELSE NULL END
        WHERE ORDER_ID = :id`,
      { id, flag: on ? 'Y' : 'N' },
      { autoCommit: true }
    ));
    if (!result.rowsAffected) return res.status(404).json({ error: 'Order not found.' });
    res.json({ ok: true, order_id: id, start_scanning: on ? 'Y' : 'N' });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.put('/api/goodsin/placed-orders/:id/expected', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Order not found.' });
  const parsed = placedOrderExpectedDate(req.body && req.body.expected_on);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  try {
    const result = await withConnection(conn => conn.execute(
      parsed.date
        ? `UPDATE SUPPLIER_ORDERS_PLACED
              SET EXPECTED_ON = TO_DATE(:expected, 'YYYY-MM-DD')
            WHERE ORDER_ID = :id`
        : `UPDATE SUPPLIER_ORDERS_PLACED
              SET EXPECTED_ON = NULL
            WHERE ORDER_ID = :id`,
      parsed.date ? { id, expected: parsed.date } : { id },
      { autoCommit: true }
    ));
    if (!result.rowsAffected) return res.status(404).json({ error: 'Order not found.' });
    res.json({ ok: true, order_id: id, expected_on: parsed.date });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.delete('/api/goodsin/placed-orders/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Order not found.' });
  try {
    const result = await withConnection(conn => conn.execute(
      `DELETE FROM SUPPLIER_ORDERS_PLACED WHERE ORDER_ID = :id`,
      { id },
      { autoCommit: true }
    ));
    if (!result.rowsAffected) return res.status(404).json({ error: 'Order not found.' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

function goodsInFormatItemName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').split(' ').filter(Boolean).map(word => {
    const sized = word.match(/^(\d+(?:\.\d+)?)(g|kg|ml|l)$/i);
    if (sized) return sized[1] + sized[2].toLowerCase();
    if (/^(g|kg|ml|l)$/i.test(word)) return word.toLowerCase();
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  }).join(' ');
}

function goodsInInvoiceNumber(value) {
  if (value === null || value === undefined || value === '') return { value: null };
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return { error: 'Use a number that is zero or more.' };
  return { value: n };
}

async function ensureGoodsInInvoiceTables() {
  const statements = [
    `CREATE TABLE GOODS_IN_INVOICE_STAGE (
       SESSION_ID     NUMBER PRIMARY KEY,
       INVOICING_DONE CHAR(1) DEFAULT 'N' NOT NULL,
       PRICE_DONE     CHAR(1) DEFAULT 'N' NOT NULL,
       QTY_DONE       CHAR(1) DEFAULT 'N' NOT NULL,
       FRONT_DONE     CHAR(1) DEFAULT 'N' NOT NULL,
       DISCREPANCY_DONE CHAR(1) DEFAULT 'N' NOT NULL,
       FRONT_SHEET_ID NUMBER
     )`,
    `ALTER TABLE GOODS_IN_INVOICE_STAGE ADD (QTY_DONE CHAR(1) DEFAULT 'N')`,
    `ALTER TABLE GOODS_IN_INVOICE_STAGE ADD (FRONT_DONE CHAR(1) DEFAULT 'N')`,
    `ALTER TABLE GOODS_IN_INVOICE_STAGE ADD (DISCREPANCY_DONE CHAR(1) DEFAULT 'N')`,
    `ALTER TABLE GOODS_IN_INVOICE_STAGE ADD (FRONT_SHEET_ID NUMBER)`,
    `ALTER TABLE GOODS_IN_INVOICE_STAGE ADD (INVOICE_TOTAL NUMBER)`,
    `ALTER TABLE GOODS_IN_INVOICE_STAGE ADD (NEW_ITEMS_DONE CHAR(1) DEFAULT 'N')`,
    `CREATE TABLE GOODS_IN_NEW_ITEMS (
       ITEM_ID       NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       SESSION_ID    NUMBER NOT NULL,
       DESCRIPTION   VARCHAR2(200),
       BARCODE       VARCHAR2(30),
       ITEM_SIZE     VARCHAR2(50),
       DEPARTMENT    VARCHAR2(200),
       VAT_RATE      VARCHAR2(20),
       SUPPLIER      VARCHAR2(200),
       CATALOGUE_NO  VARCHAR2(60),
       PACK_SIZE     NUMBER,
       COST_NET      NUMBER,
       UNIT_COST     NUMBER,
       COST_INC      NUMBER,
       RETAIL_PRICE  NUMBER,
       MANUFACTURER  VARCHAR2(200),
       CREATED_AT    TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `CREATE TABLE GOODS_IN_DISCREPANCY_LINES (
       LINE_ID    NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       SESSION_ID NUMBER NOT NULL,
       KIND       VARCHAR2(20) NOT NULL,
       NOTE       VARCHAR2(500) NOT NULL,
       SOLUTION   VARCHAR2(40),
       PRICE      NUMBER,
       QTY        NUMBER
     )`,
    `ALTER TABLE GOODS_IN_DISCREPANCY_LINES ADD (PRICE NUMBER)`,
    `ALTER TABLE GOODS_IN_DISCREPANCY_LINES ADD (QTY NUMBER)`,
    `CREATE TABLE GOODS_IN_SUPPLIER_CONTACT (
       SUPPID NUMBER PRIMARY KEY,
       EMAIL  VARCHAR2(200),
       PHONE  VARCHAR2(30)
     )`,
    `CREATE TABLE GOODS_IN_INVOICE_LINES (
       SESSION_ID    NUMBER NOT NULL,
       ITEM_ID       NUMBER NOT NULL,
       QTY_BOX       NUMBER,
       QTY_PER_BOX   NUMBER,
       BOX_PRICE     NUMBER,
       RETAIL_PRICE  NUMBER,
       COST_EDITED   CHAR(1) DEFAULT 'N' NOT NULL,
       RETAIL_EDITED CHAR(1) DEFAULT 'N' NOT NULL,
       PRIMARY KEY (SESSION_ID, ITEM_ID)
     )`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[goodsin] applied:', sql.trim().split(/\s+/).slice(0, 4).join(' '));
      } catch (e) {
        if (e.errorNum !== 955 && e.errorNum !== 1430) console.error('[goodsin] schema error:', e.message);
      }
    }
  });
}

function goodsInInvoiceQtyBox(quantity, packSize) {
  const qty = Number(quantity);
  const pack = Number(packSize);
  if (!Number.isFinite(qty)) return null;
  if (Number.isFinite(pack) && pack > 0) return Math.round((qty / pack) * 1000) / 1000;
  return qty;
}

app.get('/api/goodsin/finished-sessions', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT s.SESSION_ID, s.SUPPLIER_NAME,
              TO_CHAR(s.COMPLETED_AT, 'YYYY-MM-DD') AS COMPLETED_ON,
              (SELECT COUNT(*) FROM GOODS_IN_SCANNED_ITEMS i WHERE i.SESSION_ID = s.SESSION_ID) AS ITEM_COUNT,
              TRIM(NVL(st.INVOICING_DONE, 'N')) AS INVOICING_DONE,
              TRIM(NVL(st.PRICE_DONE, 'N')) AS PRICE_DONE,
              TRIM(NVL(st.QTY_DONE, 'N')) AS QTY_DONE,
              TRIM(NVL(st.FRONT_DONE, 'N')) AS FRONT_DONE,
              TRIM(NVL(st.DISCREPANCY_DONE, 'N')) AS DISCREPANCY_DONE
         FROM GOODS_IN_SESSIONS s
         LEFT JOIN GOODS_IN_INVOICE_STAGE st ON st.SESSION_ID = s.SESSION_ID
        WHERE s.STATUS = 'COMPLETED'
        ORDER BY s.COMPLETED_AT DESC, s.SESSION_ID DESC`
    ));
    res.json({ sessions: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.get('/api/goodsin/sessions/:id/invoice', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  try {
    const data = await withConnection(async conn => {
      const sessionResult = await conn.execute(
        `SELECT s.SESSION_ID, s.SUPPID, s.SUPPLIER_NAME, s.STATUS,
                TO_CHAR(s.COMPLETED_AT, 'YYYY-MM-DD') AS COMPLETED_ON,
                TRIM(NVL(st.INVOICING_DONE, 'N')) AS INVOICING_DONE,
                TRIM(NVL(st.PRICE_DONE, 'N')) AS PRICE_DONE,
                TRIM(NVL(st.QTY_DONE, 'N')) AS QTY_DONE,
                TRIM(NVL(st.FRONT_DONE, 'N')) AS FRONT_DONE,
                TRIM(NVL(st.DISCREPANCY_DONE, 'N')) AS DISCREPANCY_DONE,
                st.FRONT_SHEET_ID,
                st.INVOICE_TOTAL,
                TRIM(NVL(st.NEW_ITEMS_DONE, 'N')) AS NEW_ITEMS_DONE
           FROM GOODS_IN_SESSIONS s
           LEFT JOIN GOODS_IN_INVOICE_STAGE st ON st.SESSION_ID = s.SESSION_ID
          WHERE s.SESSION_ID = :id`,
        { id }
      );
      const session = lower(sessionResult.rows)[0];
      if (!session) return null;
      let suppid = session.suppid;
      if (!suppid && session.supplier_name) {
        const supplierResult = await conn.execute(
          `SELECT sup.SUPPID
             FROM SUPPLIERS sup
            WHERE UPPER(TRIM(sup.NAME)) = UPPER(TRIM(:name))
               OR (
                    LENGTH(TRIM(sup.NAME)) >= 3
                    AND (
                      UPPER(TRIM(sup.NAME)) LIKE UPPER(TRIM(:name)) || '%'
                      OR UPPER(TRIM(:name)) LIKE UPPER(TRIM(sup.NAME)) || '%'
                    )
                  )
            ORDER BY
              CASE WHEN EXISTS (
                SELECT 1 FROM SUPPLIER_STOCK ss
                  JOIN GOODS_IN_SCANNED_ITEMS i ON i.STOCKID = ss.STOCKID
                 WHERE i.SESSION_ID = :id AND ss.SUPPID = sup.SUPPID
              ) THEN 0 ELSE 1 END,
              CASE WHEN UPPER(TRIM(sup.NAME)) = UPPER(TRIM(:name)) THEN 0 ELSE 1 END,
              LENGTH(sup.NAME) DESC
            FETCH FIRST 1 ROW ONLY`,
          { name: session.supplier_name, id }
        );
        const supplier = lower(supplierResult.rows)[0];
        if (supplier) suppid = supplier.suppid;
      }
      const itemsResult = await conn.execute(
        `SELECT i.ITEM_ID, i.STOCKID, i.ITEM_NAME, i.BARCODE, i.PACK_SIZE, i.QUANTITY,
                NVL(ss.COST_NET, (
                  SELECT MAX(CASE WHEN gr.QTY IS NULL OR gr.QTY = 0 THEN NULL ELSE gr.NET_VALUE / gr.QTY END)
                         KEEP (DENSE_RANK FIRST ORDER BY gr.POSTDATE DESC, gr.RECNOTEID DESC)
                    FROM GOODS_RECEIVED_NOTES gr
                   WHERE gr.STOCKID = i.STOCKID AND gr.SUPPID = :suppid AND gr.POSTDATE IS NOT NULL
                )) AS PREVIOUS_COST,
                NVL(ss.PACKSIZE, (
                  SELECT MAX(gr.PACK_SIZE) KEEP (DENSE_RANK FIRST ORDER BY gr.POSTDATE DESC, gr.RECNOTEID DESC)
                    FROM GOODS_RECEIVED_NOTES gr
                   WHERE gr.STOCKID = i.STOCKID AND gr.SUPPID = :suppid AND gr.POSTDATE IS NOT NULL
                )) AS PACK_SIZE_PREVIOUS,
                sp.PRICE_NET AS STOCK_RETAIL,
                d.NAME AS DEPARTMENT_NAME, NVL(d.MIN_MARGIN_PCT, 38) AS MIN_MARGIN_PCT,
                ln.QTY_BOX AS SAVED_QTY_BOX, ln.QTY_PER_BOX AS SAVED_QTY_PER_BOX,
                ln.BOX_PRICE AS SAVED_BOX_PRICE, ln.RETAIL_PRICE AS SAVED_RETAIL,
                TRIM(NVL(ln.COST_EDITED, 'N')) AS COST_EDITED,
                TRIM(NVL(ln.RETAIL_EDITED, 'N')) AS RETAIL_EDITED
           FROM GOODS_IN_SCANNED_ITEMS i
           LEFT JOIN VESTOCK s ON s.STOCKID = i.STOCKID
           LEFT JOIN VEDEPTS d ON d.DEPTID = s.DEPTID
           LEFT JOIN SUPPLIER_STOCK ss ON ss.STOCKID = i.STOCKID AND ss.SUPPID = :suppid
           LEFT JOIN STOCK_PRICES sp ON sp.STOCKID = i.STOCKID AND sp.PRICEID = 1
           LEFT JOIN GOODS_IN_INVOICE_LINES ln ON ln.SESSION_ID = i.SESSION_ID AND ln.ITEM_ID = i.ITEM_ID
          WHERE i.SESSION_ID = :id
          ORDER BY i.ITEM_ID`,
        { id, suppid: suppid || null }
      );
      const lines = lower(itemsResult.rows).map(row => {
        const costEdited = row.cost_edited === 'Y';
        const scannedPack = row.pack_size == null || row.pack_size === '' ? null : Number(row.pack_size);
        const previousPack = row.pack_size_previous == null ? null : Number(row.pack_size_previous);
        const packForQty = (Number.isFinite(scannedPack) && scannedPack > 0) ? scannedPack : previousPack;
        const qtyPer = (costEdited && row.saved_qty_per_box != null)
          ? Number(row.saved_qty_per_box)
          : (packForQty || 1);
        const qtyBox = (costEdited && row.saved_qty_box != null)
          ? Number(row.saved_qty_box)
          : goodsInInvoiceQtyBox(row.quantity, packForQty);
        const previous = row.previous_cost == null ? null : Number(row.previous_cost);
        const boxPrice = costEdited
          ? (row.saved_box_price == null ? null : Number(row.saved_box_price))
          : (previous == null ? null : Math.round(previous * qtyPer * 100) / 100);
        const retail = row.saved_retail == null
          ? (row.stock_retail == null ? null : Number(row.stock_retail))
          : Number(row.saved_retail);
        return {
          item_id: row.item_id,
          stockid: row.stockid,
          item_name: row.item_name,
          barcode: row.barcode,
          qty_box: qtyBox,
          qty_per_box: qtyPer,
          box_price: boxPrice,
          retail_price: retail,
          previous_cost: previous,
          pack_size_previous: row.pack_size_previous == null ? null : Number(row.pack_size_previous),
          department_name: row.department_name || '',
          min_margin_pct: row.min_margin_pct == null ? 38 : Number(row.min_margin_pct),
          cost_edited: row.cost_edited === 'Y' ? 'Y' : 'N',
          retail_edited: row.retail_edited === 'Y' ? 'Y' : 'N'
        };
      });
      return {
        session: {
          session_id: session.session_id,
          supplier_name: session.supplier_name,
          completed_on: session.completed_on || '',
          invoicing_done: session.invoicing_done === 'Y' ? 'Y' : 'N',
          price_done: session.price_done === 'Y' ? 'Y' : 'N',
          qty_done: session.qty_done === 'Y' ? 'Y' : 'N',
          front_done: session.front_done === 'Y' ? 'Y' : 'N',
          discrepancy_done: session.discrepancy_done === 'Y' ? 'Y' : 'N',
          invoice_total: session.invoice_total == null || session.invoice_total === '' ? null : Number(session.invoice_total),
          new_items_done: session.new_items_done === 'Y' ? 'Y' : 'N'
        },
        lines
      };
    });
    if (!data) return res.status(404).json({ error: 'Scan not found.' });
    res.json(data);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.put('/api/goodsin/sessions/:id/invoice-lines/:itemId', async (req, res) => {
  const id = Number(req.params.id);
  const itemId = Number(req.params.itemId);
  if (!Number.isInteger(id) || id < 1 || !Number.isInteger(itemId) || itemId < 1) {
    return res.status(400).json({ error: 'Line not found.' });
  }
  const body = req.body || {};
  const qtyBox = goodsInInvoiceNumber(body.qty_box);
  const qtyPer = goodsInInvoiceNumber(body.qty_per_box);
  const boxPrice = goodsInInvoiceNumber(body.box_price);
  const retail = goodsInInvoiceNumber(body.retail_price);
  const bad = [qtyBox, qtyPer, boxPrice, retail].find(part => part.error);
  if (bad) return res.status(400).json({ error: bad.error });
  const costEdited = body.cost_edited === 'Y' || body.cost_edited === true ? 'Y' : 'N';
  const retailEdited = body.retail_edited === 'Y' || body.retail_edited === true ? 'Y' : 'N';
  try {
    const saved = await withConnection(async conn => {
      const owned = await conn.execute(
        `SELECT ITEM_ID FROM GOODS_IN_SCANNED_ITEMS WHERE SESSION_ID = :id AND ITEM_ID = :itemId`,
        { id, itemId }
      );
      if (!owned.rows.length) return false;
      await conn.execute(
        `MERGE INTO GOODS_IN_INVOICE_LINES t
         USING (SELECT :id AS SESSION_ID, :itemId AS ITEM_ID FROM DUAL) s
            ON (t.SESSION_ID = s.SESSION_ID AND t.ITEM_ID = s.ITEM_ID)
          WHEN MATCHED THEN UPDATE SET
            QTY_BOX = :qtyBox, QTY_PER_BOX = :qtyPer, BOX_PRICE = :boxPrice, RETAIL_PRICE = :retail,
            COST_EDITED = :costEdited, RETAIL_EDITED = :retailEdited
          WHEN NOT MATCHED THEN INSERT
            (SESSION_ID, ITEM_ID, QTY_BOX, QTY_PER_BOX, BOX_PRICE, RETAIL_PRICE, COST_EDITED, RETAIL_EDITED)
            VALUES (:id, :itemId, :qtyBox, :qtyPer, :boxPrice, :retail, :costEdited, :retailEdited)`,
        {
          id, itemId,
          qtyBox: qtyBox.value, qtyPer: qtyPer.value, boxPrice: boxPrice.value, retail: retail.value,
          costEdited, retailEdited
        },
        { autoCommit: true }
      );
      return true;
    });
    if (!saved) return res.status(404).json({ error: 'Line not found.' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.put('/api/goodsin/sessions/:id/invoice-stage', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  const stage = String((req.body && req.body.stage) || '');
  const stages = ['invoicing', 'price', 'qty', 'front', 'discrepancy', 'newitems'];
  if (!stages.includes(stage)) {
    return res.status(400).json({ error: 'Choose a stage.' });
  }
  try {
    const saved = await withConnection(async conn => {
      const owned = await conn.execute(
        `SELECT SESSION_ID FROM GOODS_IN_SESSIONS WHERE SESSION_ID = :id`,
        { id }
      );
      if (!owned.rows.length) return false;
      if (stage === 'discrepancy') {
        const open = await conn.execute(
          `SELECT COUNT(*) AS N FROM GOODS_IN_DISCREPANCY_LINES
            WHERE SESSION_ID = :id AND SOLUTION IS NULL`,
          { id }
        );
        if (Number(lower(open.rows)[0].n) > 0) {
          const err = new Error('Choose a solution for each discrepancy.');
          err.status = 400;
          throw err;
        }
      }
      if (stage === 'invoicing') {
        await conn.execute(
          `MERGE INTO GOODS_IN_INVOICE_STAGE t
           USING (SELECT :id AS SESSION_ID FROM DUAL) s
              ON (t.SESSION_ID = s.SESSION_ID)
            WHEN MATCHED THEN UPDATE SET INVOICING_DONE = 'Y'
            WHEN NOT MATCHED THEN INSERT (SESSION_ID, INVOICING_DONE, PRICE_DONE)
              VALUES (:id, 'Y', 'N')`,
          { id },
          { autoCommit: true }
        );
      } else if (stage === 'price') {
        await conn.execute(
          `MERGE INTO GOODS_IN_INVOICE_STAGE t
           USING (SELECT :id AS SESSION_ID FROM DUAL) s
              ON (t.SESSION_ID = s.SESSION_ID)
            WHEN MATCHED THEN UPDATE SET PRICE_DONE = 'Y'
            WHEN NOT MATCHED THEN INSERT (SESSION_ID, INVOICING_DONE, PRICE_DONE)
              VALUES (:id, 'N', 'Y')`,
          { id },
          { autoCommit: true }
        );
      } else if (stage === 'qty') {
        await conn.execute(
          `MERGE INTO GOODS_IN_INVOICE_STAGE t
           USING (SELECT :id AS SESSION_ID FROM DUAL) s
              ON (t.SESSION_ID = s.SESSION_ID)
            WHEN MATCHED THEN UPDATE SET QTY_DONE = 'Y'
            WHEN NOT MATCHED THEN INSERT (SESSION_ID, INVOICING_DONE, PRICE_DONE, QTY_DONE)
              VALUES (:id, 'N', 'N', 'Y')`,
          { id },
          { autoCommit: true }
        );
      } else if (stage === 'front') {
        await conn.execute(
          `MERGE INTO GOODS_IN_INVOICE_STAGE t
           USING (SELECT :id AS SESSION_ID FROM DUAL) s
              ON (t.SESSION_ID = s.SESSION_ID)
            WHEN MATCHED THEN UPDATE SET FRONT_DONE = 'Y'
            WHEN NOT MATCHED THEN INSERT (SESSION_ID, INVOICING_DONE, PRICE_DONE, FRONT_DONE)
              VALUES (:id, 'N', 'N', 'Y')`,
          { id },
          { autoCommit: true }
        );
      } else if (stage === 'newitems') {
        await conn.execute(
          `MERGE INTO GOODS_IN_INVOICE_STAGE t
           USING (SELECT :id AS SESSION_ID FROM DUAL) s
              ON (t.SESSION_ID = s.SESSION_ID)
            WHEN MATCHED THEN UPDATE SET NEW_ITEMS_DONE = 'Y'
            WHEN NOT MATCHED THEN INSERT (SESSION_ID, INVOICING_DONE, PRICE_DONE, NEW_ITEMS_DONE)
              VALUES (:id, 'N', 'N', 'Y')`,
          { id },
          { autoCommit: true }
        );
      } else {
        await conn.execute(
          `MERGE INTO GOODS_IN_INVOICE_STAGE t
           USING (SELECT :id AS SESSION_ID FROM DUAL) s
              ON (t.SESSION_ID = s.SESSION_ID)
            WHEN MATCHED THEN UPDATE SET DISCREPANCY_DONE = 'Y'
            WHEN NOT MATCHED THEN INSERT (SESSION_ID, INVOICING_DONE, PRICE_DONE, DISCREPANCY_DONE)
              VALUES (:id, 'N', 'N', 'Y')`,
          { id },
          { autoCommit: true }
        );
      }
      return true;
    });
    if (!saved) return res.status(404).json({ error: 'Scan not found.' });
    res.json({ ok: true, stage });
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/goodsin/sessions/:id/invoice-total', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  const total = goodsInInvoiceNumber(req.body && req.body.total);
  if (total.error) return res.status(400).json({ error: total.error });
  try {
    const saved = await withConnection(async conn => {
      const owned = await conn.execute(
        `SELECT SESSION_ID FROM GOODS_IN_SESSIONS WHERE SESSION_ID = :id`,
        { id }
      );
      if (!owned.rows.length) return false;
      const totalBind = total.value === null ? { val: null, type: oracledb.NUMBER } : total.value;
      await conn.execute(
        `MERGE INTO GOODS_IN_INVOICE_STAGE t
         USING (SELECT :id AS SESSION_ID FROM DUAL) s
            ON (t.SESSION_ID = s.SESSION_ID)
          WHEN MATCHED THEN UPDATE SET INVOICE_TOTAL = :total
          WHEN NOT MATCHED THEN INSERT (SESSION_ID, INVOICING_DONE, PRICE_DONE, INVOICE_TOTAL)
            VALUES (:id, 'N', 'N', :total)`,
        { id, total: totalBind },
        { autoCommit: true }
      );
      return true;
    });
    if (!saved) return res.status(404).json({ error: 'Scan not found.' });
    res.json({ ok: true, invoice_total: total.value });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

function goodsInNewItemPayload(body) {
  const raw = body || {};
  const description = goodsInFormatItemName(raw.description);
  const barcode = String(raw.barcode || '').replace(/\s+/g, '');
  const size = String(raw.size || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 50);
  const department = String(raw.department || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const vat = String(raw.vat || '').trim();
  const supplier = String(raw.supplier || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const catalogue = String(raw.catalogue_no || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const manufacturer = String(raw.manufacturer || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const pack = goodsInInvoiceNumber(raw.pack_size);
  const cost = goodsInInvoiceNumber(raw.cost_net);
  const unit = goodsInInvoiceNumber(raw.unit_cost);
  const inc = goodsInInvoiceNumber(raw.cost_inc);
  const retail = goodsInInvoiceNumber(raw.retail_price);
  const problems = [];
  if (!description) problems.push('Description is required');
  if (!barcode) problems.push('Barcode is required');
  else if (!/^\d{4,14}$/.test(barcode)) problems.push('Barcode must be digits only (4-14 digits)');
  if (!department) problems.push('Department is required');
  if (vat !== 'Zero Rate' && vat !== 'Standard Rate') problems.push('VAT rate must be Zero Rate or Standard Rate');
  if (!supplier) problems.push('Supplier is required');
  if (pack.error || !(pack.value > 0)) problems.push('Pack size must be more than 0');
  if (cost.error || cost.value === null) problems.push('Item cost is required');
  if (retail.error || !(retail.value > 0)) problems.push('Retail price is required');
  if (unit.error) problems.push('Cost for one must be a number');
  if (inc.error) problems.push('Item cost including VAT must be a number');
  return {
    problems,
    item: {
      description,
      barcode,
      size,
      department,
      vat,
      supplier,
      catalogue_no: catalogue,
      pack_size: pack.value,
      cost_net: cost.value,
      unit_cost: unit.value,
      cost_inc: inc.value,
      retail_price: retail.value,
      manufacturer
    }
  };
}

function goodsInNewItemRow(row) {
  return {
    item_id: row.item_id,
    description: row.description || '',
    barcode: row.barcode || '',
    size: row.item_size || '',
    department: row.department || '',
    vat: row.vat_rate || '',
    supplier: row.supplier || '',
    catalogue_no: row.catalogue_no || '',
    pack_size: row.pack_size == null ? null : Number(row.pack_size),
    cost_net: row.cost_net == null ? null : Number(row.cost_net),
    unit_cost: row.unit_cost == null ? null : Number(row.unit_cost),
    cost_inc: row.cost_inc == null ? null : Number(row.cost_inc),
    retail_price: row.retail_price == null ? null : Number(row.retail_price),
    manufacturer: row.manufacturer || ''
  };
}

app.get('/api/goodsin/sessions/:id/new-items', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  try {
    const data = await withConnection(async conn => {
      const owned = await conn.execute(
        `SELECT SESSION_ID FROM GOODS_IN_SESSIONS WHERE SESSION_ID = :id`,
        { id }
      );
      if (!owned.rows.length) return null;
      const items = await conn.execute(
        `SELECT ITEM_ID, DESCRIPTION, BARCODE, ITEM_SIZE, DEPARTMENT, VAT_RATE, SUPPLIER,
                CATALOGUE_NO, PACK_SIZE, COST_NET, UNIT_COST, COST_INC, RETAIL_PRICE, MANUFACTURER
           FROM GOODS_IN_NEW_ITEMS
          WHERE SESSION_ID = :id
          ORDER BY ITEM_ID`,
        { id }
      );
      return lower(items.rows).map(goodsInNewItemRow);
    });
    if (!data) return res.status(404).json({ error: 'Scan not found.' });
    res.json({ items: data });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/goodsin/sessions/:id/new-items', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  const parsed = goodsInNewItemPayload(req.body);
  if (parsed.problems.length) return res.status(400).json({ error: parsed.problems.join('. ') });
  const item = parsed.item;
  try {
    const saved = await withConnection(async conn => {
      const owned = await conn.execute(
        `SELECT SESSION_ID, SUPPLIER_NAME FROM GOODS_IN_SESSIONS WHERE SESSION_ID = :id`,
        { id }
      );
      if (!owned.rows.length) return null;
      const dept = await conn.execute(
        `SELECT NAME FROM VEDEPTS WHERE UPPER(TRIM(NAME)) = UPPER(TRIM(:name)) FETCH FIRST 1 ROW ONLY`,
        { name: item.department }
      );
      const deptRow = lower(dept.rows)[0];
      if (!deptRow) {
        const err = new Error('Department "' + item.department + '" does not exist in Vector.');
        err.status = 400;
        throw err;
      }
      const supp = await conn.execute(
        `SELECT NAME FROM SUPPLIERS WHERE UPPER(TRIM(NAME)) = UPPER(TRIM(:name)) FETCH FIRST 1 ROW ONLY`,
        { name: item.supplier }
      );
      const suppRow = lower(supp.rows)[0];
      if (!suppRow) {
        const err = new Error('Supplier "' + item.supplier + '" does not exist in Vector.');
        err.status = 400;
        throw err;
      }
      const inserted = await conn.execute(
        `INSERT INTO GOODS_IN_NEW_ITEMS
           (SESSION_ID, DESCRIPTION, BARCODE, ITEM_SIZE, DEPARTMENT, VAT_RATE, SUPPLIER,
            CATALOGUE_NO, PACK_SIZE, COST_NET, UNIT_COST, COST_INC, RETAIL_PRICE, MANUFACTURER)
         VALUES
           (:id, :description, :barcode, :itemSize, :department, :vat, :supplier,
            :catalogue, :pack, :cost, :unit, :inc, :retail, :manufacturer)
         RETURNING ITEM_ID INTO :itemId`,
        {
          id,
          description: item.description,
          barcode: item.barcode,
          itemSize: item.size || null,
          department: String(deptRow.name).trim(),
          vat: item.vat,
          supplier: String(suppRow.name).trim(),
          catalogue: item.catalogue_no || null,
          pack: item.pack_size,
          cost: item.cost_net,
          unit: item.unit_cost === null ? { val: null, type: oracledb.NUMBER } : item.unit_cost,
          inc: item.cost_inc === null ? { val: null, type: oracledb.NUMBER } : item.cost_inc,
          retail: item.retail_price,
          manufacturer: item.manufacturer || null,
          itemId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        },
        { autoCommit: true }
      );
      return {
        item_id: inserted.outBinds.itemId[0],
        description: item.description,
        barcode: item.barcode,
        size: item.size,
        department: String(deptRow.name).trim(),
        vat: item.vat,
        supplier: String(suppRow.name).trim(),
        catalogue_no: item.catalogue_no,
        pack_size: item.pack_size,
        cost_net: item.cost_net,
        unit_cost: item.unit_cost,
        cost_inc: item.cost_inc,
        retail_price: item.retail_price,
        manufacturer: item.manufacturer
      };
    });
    if (!saved) return res.status(404).json({ error: 'Scan not found.' });
    res.json({ ok: true, item: saved });
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/goodsin/sessions/:id/new-items/upload', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  const group = String((req.body && req.body.group) || '');
  if (group !== 'vat' && group !== 'zero') return res.status(400).json({ error: 'Choose VAT or non-VAT items.' });
  try {
    const queued = await withConnection(async conn => {
      const owned = await conn.execute(
        `SELECT SESSION_ID FROM GOODS_IN_SESSIONS WHERE SESSION_ID = :id`,
        { id }
      );
      if (!owned.rows.length) return null;
      const itemsResult = await conn.execute(
        `SELECT DESCRIPTION, BARCODE, ITEM_SIZE, DEPARTMENT, VAT_RATE, SUPPLIER,
                PACK_SIZE, COST_NET, RETAIL_PRICE, MANUFACTURER
           FROM GOODS_IN_NEW_ITEMS
          WHERE SESSION_ID = :id
          ORDER BY ITEM_ID`,
        { id }
      );
      const rows = lower(itemsResult.rows).filter(row => (
        group === 'vat' ? row.vat_rate === 'Standard Rate' : row.vat_rate !== 'Standard Rate'
      ));
      if (!rows.length) {
        const err = new Error(group === 'vat' ? 'There are no VAT items to upload.' : 'There are no non-VAT items to upload.');
        err.status = 400;
        throw err;
      }
      const headers = ['Stock Description', 'Pack Size', 'Cost Price', 'Retail Price', 'EAN Barcode', 'Department Name', 'Supplier Name', 'Manufacturer Name', 'Size', ''];
      const csvRows = rows.map(row => [
        row.description || '',
        row.pack_size == null ? '' : String(Number(row.pack_size)),
        row.cost_net == null ? '' : newItemMoney(Number(row.cost_net)),
        row.retail_price == null ? '' : newItemMoney(Number(row.retail_price)),
        row.barcode || '',
        row.department || '',
        row.supplier || '',
        row.manufacturer || '',
        row.item_size || '',
        ''
      ]);
      const csvText = [headers.join(',')].concat(csvRows.map(line => line.map(csvEscapeField).join(','))).join('\n');
      const fileName = group === 'vat' ? 'ginew-vat.csv' : 'ginew-zero.csv';
      const type = group === 'vat' ? 'GINEW_VAT' : 'GINEW_ZERO';
      const queueId = await queueVectorImport(conn, { file_name: fileName, csv_content: csvText, type });
      return { queue_id: queueId, count: csvRows.length, type };
    });
    if (!queued) return res.status(404).json({ error: 'Scan not found.' });
    res.json({ ok: true, queue_id: queued.queue_id, count: queued.count, type: queued.type });
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/goodsin/sessions/:id/quantity-check', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  try {
    const data = await withConnection(async conn => {
      const sessionResult = await conn.execute(
        `SELECT SESSION_ID, SUPPID, SUPPLIER_NAME FROM GOODS_IN_SESSIONS WHERE SESSION_ID = :id`,
        { id }
      );
      const session = lower(sessionResult.rows)[0];
      if (!session) return null;
      let suppid = session.suppid;
      if (!suppid && session.supplier_name) {
        const supplierResult = await conn.execute(
          `SELECT sup.SUPPID
             FROM SUPPLIERS sup
            WHERE UPPER(TRIM(sup.NAME)) = UPPER(TRIM(:name))
               OR (
                    LENGTH(TRIM(sup.NAME)) >= 3
                    AND (
                      UPPER(TRIM(sup.NAME)) LIKE UPPER(TRIM(:name)) || '%'
                      OR UPPER(TRIM(:name)) LIKE UPPER(TRIM(sup.NAME)) || '%'
                    )
                  )
            ORDER BY
              CASE WHEN EXISTS (
                SELECT 1 FROM SUPPLIER_STOCK ss
                  JOIN GOODS_IN_SCANNED_ITEMS i ON i.STOCKID = ss.STOCKID
                 WHERE i.SESSION_ID = :id AND ss.SUPPID = sup.SUPPID
              ) THEN 0 ELSE 1 END,
              CASE WHEN UPPER(TRIM(sup.NAME)) = UPPER(TRIM(:name)) THEN 0 ELSE 1 END,
              LENGTH(sup.NAME) DESC
            FETCH FIRST 1 ROW ONLY`,
          { name: session.supplier_name, id }
        );
        const supplier = lower(supplierResult.rows)[0];
        if (supplier) suppid = supplier.suppid;
      }
      if (!suppid) {
        return { supplier_found: false, pending_notes: 0, stockids: [], barcodes: [] };
      }
      const notesResult = await conn.execute(
        `SELECT COUNT(DISTINCT RECNOTEID) AS NOTE_COUNT
           FROM GOODS_RECEIVED_NOTES
          WHERE SUPPID = :suppid AND POSTDATE IS NULL`,
        { suppid }
      );
      const pendingNotes = Number(lower(notesResult.rows)[0].note_count) || 0;
      const linesResult = await conn.execute(
        `SELECT DISTINCT g.STOCKID,
                (SELECT MIN(b.BARCODE) FROM VEBARCODES b WHERE b.STOCKID = g.STOCKID) AS BARCODE
           FROM GOODS_RECEIVED_NOTES g
          WHERE g.SUPPID = :suppid AND g.POSTDATE IS NULL`,
        { suppid }
      );
      const rows = lower(linesResult.rows);
      return {
        supplier_found: true,
        pending_notes: pendingNotes,
        stockids: rows.map(row => row.stockid).filter(value => value != null),
        barcodes: rows.map(row => row.barcode).filter(Boolean)
      };
    });
    if (!data) return res.status(404).json({ error: 'Scan not found.' });
    res.json(data);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

const GOODS_IN_SOLUTIONS = ['refunded', 'returned', 'reduced', 'refunded and binned', 'partial credit'];

function goodsInDiscrepancyKind(value) {
  const kind = String(value || '').trim().toLowerCase();
  return ['damage', 'extra', 'missing'].includes(kind) ? kind : null;
}
function goodsInDiscrepancySolution(value) {
  const solution = String(value == null ? '' : value).trim().toLowerCase();
  if (!solution) return null;
  return GOODS_IN_SOLUTIONS.includes(solution) ? solution : null;
}
function goodsInDiscrepancyNote(value) {
  const note = String(value == null ? '' : value).replace(/\u0000/g, '').trim();
  return note ? note.slice(0, 500) : null;
}
function goodsInDiscrepancyPrice(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}
function goodsInDiscrepancyQty(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 1000) / 1000;
}
function goodsInFrontLineText(line) {
  const note = line.note || '';
  const price = goodsInDiscrepancyPrice(line.price);
  if (price == null) return note;
  const qty = goodsInDiscrepancyQty(line.quantity != null ? line.quantity : line.qty);
  const count = qty == null ? 1 : qty;
  const total = Math.round(count * price * 100) / 100;
  return note + ' — ' + count + ' × ' + price.toFixed(2) + ' = ' + total.toFixed(2);
}
function goodsInPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = '44' + digits.slice(1);
  return digits.length >= 8 ? digits.slice(0, 30) : null;
}
async function goodsInResolveSupplier(conn, session, id) {
  let suppid = session.suppid;
  if (!suppid && session.supplier_name) {
    const supplierResult = await conn.execute(
      `SELECT sup.SUPPID
         FROM SUPPLIERS sup
        WHERE UPPER(TRIM(sup.NAME)) = UPPER(TRIM(:name))
           OR (
                LENGTH(TRIM(sup.NAME)) >= 3
                AND (
                  UPPER(TRIM(sup.NAME)) LIKE UPPER(TRIM(:name)) || '%'
                  OR UPPER(TRIM(:name)) LIKE UPPER(TRIM(sup.NAME)) || '%'
                )
              )
        ORDER BY
          CASE WHEN EXISTS (
            SELECT 1 FROM SUPPLIER_STOCK ss
              JOIN GOODS_IN_SCANNED_ITEMS i ON i.STOCKID = ss.STOCKID
             WHERE i.SESSION_ID = :id AND ss.SUPPID = sup.SUPPID
          ) THEN 0 ELSE 1 END,
          CASE WHEN UPPER(TRIM(sup.NAME)) = UPPER(TRIM(:name)) THEN 0 ELSE 1 END,
          LENGTH(sup.NAME) DESC
        FETCH FIRST 1 ROW ONLY`,
      { name: session.supplier_name, id }
    );
    const supplier = lower(supplierResult.rows)[0];
    if (supplier) suppid = supplier.suppid;
  }
  return suppid || null;
}
async function goodsInLoadStageSession(conn, id) {
  const result = await conn.execute(
    `SELECT s.SESSION_ID, s.SUPPID, s.SUPPLIER_NAME,
            TO_CHAR(s.COMPLETED_AT, 'YYYY-MM-DD') AS COMPLETED_ON,
            st.FRONT_SHEET_ID
       FROM GOODS_IN_SESSIONS s
       LEFT JOIN GOODS_IN_INVOICE_STAGE st ON st.SESSION_ID = s.SESSION_ID
      WHERE s.SESSION_ID = :id`,
    { id }
  );
  return lower(result.rows)[0] || null;
}
async function goodsInReplaceDiscrepancies(conn, id, lines) {
  const existing = lower((await conn.execute(
    `SELECT KIND, NOTE, SOLUTION, PRICE, QTY FROM GOODS_IN_DISCREPANCY_LINES WHERE SESSION_ID = :id`,
    { id }
  )).rows);
  const kept = new Map(existing.map(row => [row.kind + '\n' + row.note, row]));
  await conn.execute(`DELETE FROM GOODS_IN_DISCREPANCY_LINES WHERE SESSION_ID = :id`, { id });
  for (const line of lines) {
    const kind = goodsInDiscrepancyKind(line.kind);
    const note = goodsInDiscrepancyNote(line.note);
    if (!kind || !note) continue;
    const prior = kept.get(kind + '\n' + note) || {};
    const solution = Object.prototype.hasOwnProperty.call(line, 'solution')
      ? goodsInDiscrepancySolution(line.solution)
      : (prior.solution || null);
    const price = Object.prototype.hasOwnProperty.call(line, 'price')
      ? goodsInDiscrepancyPrice(line.price)
      : goodsInDiscrepancyPrice(prior.price);
    const qty = Object.prototype.hasOwnProperty.call(line, 'quantity')
      ? goodsInDiscrepancyQty(line.quantity)
      : goodsInDiscrepancyQty(prior.qty);
    await conn.execute(
      `INSERT INTO GOODS_IN_DISCREPANCY_LINES (SESSION_ID, KIND, NOTE, SOLUTION, PRICE, QTY)
       VALUES (:id, :kind, :note, :solution, :price, :qty)`,
      {
        id,
        kind,
        note,
        solution: solution || null,
        price: { val: price, type: oracledb.NUMBER },
        qty: { val: qty, type: oracledb.NUMBER }
      }
    );
  }
}
function goodsInDiscrepancyMessage(supplierName, sheetDate, lines) {
  const labels = { damage: 'Damages', extra: 'Extras', missing: 'Missing items' };
  const parts = ['Supplier: ' + (supplierName || ''), 'Date: ' + (sheetDate || '')];
  for (const kind of ['damage', 'extra', 'missing']) {
    const rows = lines.filter(line => line.kind === kind);
    if (!rows.length) continue;
    parts.push('', labels[kind] + ':');
    rows.forEach(line => {
      parts.push('- ' + goodsInFrontLineText(line) + (line.solution ? ' (' + line.solution + ')' : ''));
    });
  }
  return parts.join('\n').slice(0, 3500);
}

app.get('/api/goodsin/barcode/:code', async (req, res) => {
  const code = String(req.params.code || '').trim();
  if (!code) return res.json({ item: null });
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT s.STOCKID, s.NAME,
              (SELECT MAX(p.PRICE_NET) FROM STOCK_PRICES p WHERE p.STOCKID = s.STOCKID AND p.PRICEID = 1) AS RETAIL_PRICE
         FROM VEBARCODES b
         JOIN VESTOCK s ON s.STOCKID = b.STOCKID
        WHERE b.BARCODE = :code`,
      { code }
    ));
    const rows = lower(result.rows).map(row => ({ name: row.name, barcode: code, retail_price: row.retail_price, stockid: row.stockid }));
    if (rows.length > 1) return res.json({ item: null, items: rows });
    res.json({ item: rows[0] || null });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.get('/api/goodsin/sessions/:id/discrepancies', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  try {
    const data = await withConnection(async conn => {
      const session = await goodsInLoadStageSession(conn, id);
      if (!session) return null;
      const suppid = await goodsInResolveSupplier(conn, session, id);
      const lines = lower((await conn.execute(
        `SELECT LINE_ID, KIND, NOTE, SOLUTION, PRICE, QTY
           FROM GOODS_IN_DISCREPANCY_LINES
          WHERE SESSION_ID = :id
          ORDER BY LINE_ID`,
        { id }
      )).rows);
      let contact = null;
      if (suppid) {
        contact = lower((await conn.execute(
          `SELECT EMAIL, PHONE FROM GOODS_IN_SUPPLIER_CONTACT WHERE SUPPID = :suppid`,
          { suppid }
        )).rows)[0] || null;
      }
      let sheetDate = session.completed_on || '';
      if (session.front_sheet_id) {
        const sheet = lower((await conn.execute(
          `SELECT TO_CHAR(SHEET_DATE, 'YYYY-MM-DD') AS SHEET_DATE FROM FRONT_SHEETS WHERE SHEET_ID = :sheetId`,
          { sheetId: session.front_sheet_id }
        )).rows)[0];
        if (sheet && sheet.sheet_date) sheetDate = sheet.sheet_date;
      }
      return {
        supplier_name: session.supplier_name || '',
        sheet_date: sheetDate,
        sheet_id: session.front_sheet_id || null,
        email: contact && contact.email || '',
        phone: contact && contact.phone || '',
        lines: lines.map(line => ({
          line_id: line.line_id,
          kind: line.kind,
          note: line.note,
          solution: line.solution || '',
          price: goodsInDiscrepancyPrice(line.price),
          quantity: goodsInDiscrepancyQty(line.qty)
        }))
      };
    });
    if (!data) return res.status(404).json({ error: 'Scan not found.' });
    res.json(data);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.put('/api/goodsin/sessions/:id/discrepancies', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  const lines = Array.isArray(req.body && req.body.lines) ? req.body.lines : [];
  try {
    const saved = await withConnection(async conn => {
      const session = await goodsInLoadStageSession(conn, id);
      if (!session) return false;
      await goodsInReplaceDiscrepancies(conn, id, lines);
      await conn.commit();
      return true;
    });
    if (!saved) return res.status(404).json({ error: 'Scan not found.' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/goodsin/sessions/:id/front-sheet/print', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  const body = req.body || {};
  const sheetDate = frontSheetIsoDate(body.sheet_date);
  if (!sheetDate) return res.status(400).json({ error: 'Choose a date' });
  const lines = Array.isArray(body.lines) ? body.lines : [];
  try {
    const sheet = await withConnection(async conn => {
      const session = await goodsInLoadStageSession(conn, id);
      if (!session) return null;
      const named = String(body.supplier_name || session.supplier_name || '').trim();
      const suppid = await goodsInResolveSupplier(conn, { suppid: null, supplier_name: named }, id)
        || await goodsInResolveSupplier(conn, session, id);
      if (!suppid) {
        const err = new Error('Choose a supplier');
        err.status = 400;
        throw err;
      }
      const found = lower((await conn.execute(
        `SELECT NAME FROM SUPPLIERS WHERE SUPPID = :suppid`,
        { suppid }
      )).rows)[0];
      await goodsInReplaceDiscrepancies(conn, id, lines);
      const savedLines = lower((await conn.execute(
        `SELECT KIND, NOTE, PRICE, QTY FROM GOODS_IN_DISCREPANCY_LINES WHERE SESSION_ID = :id ORDER BY LINE_ID`,
        { id }
      )).rows);
      const textFor = kind => frontSheetNote(savedLines.filter(line => line.kind === kind).map(goodsInFrontLineText).join('\n'));
      const inserted = await conn.execute(
        `INSERT INTO FRONT_SHEETS (SUPPID, SUPPLIER_NAME, SHEET_DATE, DAMAGES, EXTRAS, MISSING_ITEMS, STATUS, CREATED_BY)
         VALUES (:suppid, :supplier_name, TO_DATE(:sheet_date, 'YYYY-MM-DD'), :damages, :extras, :missing_items, 'PENDING', :created_by)
         RETURNING SHEET_ID INTO :new_id`,
        {
          suppid,
          supplier_name: String((found && found.name) || named).slice(0, 200),
          sheet_date: sheetDate,
          damages: { val: textFor('damage'), type: oracledb.STRING },
          extras: { val: textFor('extra'), type: oracledb.STRING },
          missing_items: { val: textFor('missing'), type: oracledb.STRING },
          created_by: { val: frontSheetUserName(req), type: oracledb.STRING },
          new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        },
        { autoCommit: false }
      );
      const sheetId = inserted.outBinds.new_id[0];
      const barcode = frontSheetPdf.barcodeText(sheetId);
      await conn.execute(
        `UPDATE FRONT_SHEETS SET BARCODE = :barcode WHERE SHEET_ID = :sheetId`,
        { barcode, sheetId },
        { autoCommit: false }
      );
      await conn.execute(
        `MERGE INTO GOODS_IN_INVOICE_STAGE t
         USING (SELECT :id AS SESSION_ID FROM DUAL) s
            ON (t.SESSION_ID = s.SESSION_ID)
          WHEN MATCHED THEN UPDATE SET FRONT_SHEET_ID = :sheetId
          WHEN NOT MATCHED THEN INSERT (SESSION_ID, INVOICING_DONE, PRICE_DONE, FRONT_SHEET_ID)
            VALUES (:id, 'N', 'N', :sheetId)`,
        { id, sheetId },
        { autoCommit: true }
      );
      return lower((await conn.execute(
        `SELECT ${FRONT_SHEET_COLUMNS} FROM FRONT_SHEETS WHERE SHEET_ID = :sheetId`,
        { sheetId }
      )).rows)[0];
    });
    if (!sheet) return res.status(404).json({ error: 'Scan not found.' });
    res.json({ sheet: frontSheetPublic(sheet) });
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/goodsin/sessions/:id/front-sheet/print', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  try {
    const stage = await withConnection(conn => conn.execute(
      `SELECT FRONT_SHEET_ID FROM GOODS_IN_INVOICE_STAGE WHERE SESSION_ID = :id`,
      { id }
    ));
    const row = lower(stage.rows)[0];
    const sheet = row && row.front_sheet_id ? await loadFrontSheet(row.front_sheet_id) : null;
    if (!sheet) return res.status(404).json({ error: 'Print the front sheet first.' });
    const pdf = await frontSheetPdf.buildFrontSheetPdf(sheet);
    sendFrontSheetPdf(res, pdf, (sheet.barcode || 'front-sheet') + '.pdf');
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/goodsin/sessions/:id/discrepancies/mail', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  const email = String((req.body && req.body.email) || '').trim();
  if (!isValidEmail(email)) return res.status(400).json({ error: 'Enter the supplier email.' });
  try {
    const data = await withConnection(async conn => {
      const session = await goodsInLoadStageSession(conn, id);
      if (!session) return null;
      const suppid = await goodsInResolveSupplier(conn, session, id);
      if (suppid) {
        await conn.execute(
          `MERGE INTO GOODS_IN_SUPPLIER_CONTACT t
           USING (SELECT :suppid AS SUPPID FROM DUAL) s
              ON (t.SUPPID = s.SUPPID)
            WHEN MATCHED THEN UPDATE SET EMAIL = :email
            WHEN NOT MATCHED THEN INSERT (SUPPID, EMAIL) VALUES (:suppid, :email)`,
          { suppid, email },
          { autoCommit: true }
        );
      }
      const lines = lower((await conn.execute(
        `SELECT KIND, NOTE, SOLUTION, PRICE, QTY FROM GOODS_IN_DISCREPANCY_LINES WHERE SESSION_ID = :id ORDER BY LINE_ID`,
        { id }
      )).rows);
      return { session, lines };
    });
    if (!data) return res.status(404).json({ error: 'Scan not found.' });
    const text = goodsInDiscrepancyMessage(data.session.supplier_name, data.session.completed_on, data.lines);
    const mail = await sendMail({
      to: email,
      subject: 'Discrepancies for ' + (data.session.supplier_name || 'your delivery'),
      text,
      from: 'info@hallans.co.uk',
      fromName: 'Hallan Cash & Carry'
    });
    if (!mail.sent) return res.status(500).json({ error: 'Mail could not be sent from info@hallans.co.uk.' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/goodsin/sessions/:id/discrepancies/whatsapp', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  const phone = goodsInPhone(req.body && req.body.phone);
  if (!phone) return res.status(400).json({ error: 'Enter the supplier WhatsApp number.' });
  if (!whatsappConfigured('api')) {
    return res.status(500).json({ error: 'WhatsApp is not configured on the server yet.' });
  }
  const templateName = process.env.WHATSAPP_TEMPLATE_TEXT;
  if (!templateName) return res.status(500).json({ error: 'No text template is configured for WhatsApp.' });
  const languageCode = process.env.WHATSAPP_TEMPLATE_LANGUAGE_TEXT || process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en_GB';
  try {
    const data = await withConnection(async conn => {
      const session = await goodsInLoadStageSession(conn, id);
      if (!session) return null;
      const suppid = await goodsInResolveSupplier(conn, session, id);
      if (suppid) {
        await conn.execute(
          `MERGE INTO GOODS_IN_SUPPLIER_CONTACT t
           USING (SELECT :suppid AS SUPPID FROM DUAL) s
              ON (t.SUPPID = s.SUPPID)
            WHEN MATCHED THEN UPDATE SET PHONE = :phone
            WHEN NOT MATCHED THEN INSERT (SUPPID, PHONE) VALUES (:suppid, :phone)`,
          { suppid, phone },
          { autoCommit: true }
        );
      }
      const lines = lower((await conn.execute(
        `SELECT KIND, NOTE, SOLUTION, PRICE, QTY FROM GOODS_IN_DISCREPANCY_LINES WHERE SESSION_ID = :id ORDER BY LINE_ID`,
        { id }
      )).rows);
      return { session, lines };
    });
    if (!data) return res.status(404).json({ error: 'Scan not found.' });
    const text = goodsInDiscrepancyMessage(data.session.supplier_name, data.session.completed_on, data.lines).slice(0, 900);
    await whatsappApi('/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: phone,
        type: 'template',
        template: {
          name: templateName,
          language: { code: languageCode },
          components: [{ type: 'body', parameters: [{ type: 'text', text }] }]
        }
      })
    }, 'api');
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.get('/api/goodsin/register/suppliers', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 200);
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT name FROM (
         SELECT DISTINCT TRIM(SUPPLIER_NAME) AS name
           FROM GOODS_IN_SESSIONS
          WHERE STATUS = 'COMPLETED' AND SUPPLIER_NAME IS NOT NULL
         UNION
         SELECT DISTINCT TRIM(SUPPLIER_NAME)
           FROM FRONT_SHEETS
          WHERE STATUS = 'SAVED' AND SUPPLIER_NAME IS NOT NULL
       )
       WHERE name IS NOT NULL
         AND (:q IS NULL OR UPPER(name) LIKE '%' || UPPER(:q) || '%')
       ORDER BY name
       FETCH FIRST 50 ROWS ONLY`,
      { q: q || null }
    ));
    res.json({ suppliers: lower(result.rows).map(row => row.name).filter(Boolean) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.get('/api/goodsin/register/dates', async (req, res) => {
  const name = String(req.query.supplier || '').trim().slice(0, 200);
  if (!name) return res.status(400).json({ error: 'Choose a supplier' });
  try {
    const data = await withConnection(async conn => {
      const sessions = lower((await conn.execute(
        `SELECT SESSION_ID, TO_CHAR(COMPLETED_AT, 'YYYY-MM-DD') AS DAY,
                TO_CHAR(COMPLETED_AT, 'HH24:MI') AS AT_TIME, SCANNED_BY
           FROM GOODS_IN_SESSIONS
          WHERE STATUS = 'COMPLETED' AND UPPER(TRIM(SUPPLIER_NAME)) = UPPER(TRIM(:name))
          ORDER BY COMPLETED_AT DESC`,
        { name }
      )).rows);
      const sheets = lower((await conn.execute(
        `SELECT SHEET_ID, TO_CHAR(SHEET_DATE, 'YYYY-MM-DD') AS DAY, BARCODE
           FROM FRONT_SHEETS
          WHERE STATUS = 'SAVED' AND UPPER(TRIM(SUPPLIER_NAME)) = UPPER(TRIM(:name))
          ORDER BY SHEET_DATE DESC, SHEET_ID DESC`,
        { name }
      )).rows);
      const usedSheets = new Set();
      const deliveries = sessions.map(session => {
        const sheet = sheets.find(row => row.day === session.day && !usedSheets.has(row.sheet_id));
        if (sheet) usedSheets.add(sheet.sheet_id);
        return {
          day: session.day,
          at_time: session.at_time || '',
          session_id: session.session_id,
          sheet_id: sheet ? sheet.sheet_id : null,
          barcode: sheet ? sheet.barcode : ''
        };
      });
      sheets.forEach(sheet => {
        if (usedSheets.has(sheet.sheet_id)) return;
        deliveries.push({
          day: sheet.day,
          at_time: '',
          session_id: null,
          sheet_id: sheet.sheet_id,
          barcode: sheet.barcode || ''
        });
      });
      deliveries.sort((a, b) => String(b.day).localeCompare(String(a.day)) || String(b.at_time).localeCompare(String(a.at_time)));
      return deliveries;
    });
    res.json({ deliveries: data });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.get('/api/goodsin/register/delivery', async (req, res) => {
  const name = String(req.query.supplier || '').trim().slice(0, 200);
  const day = frontSheetIsoDate(req.query.date);
  const sessionId = Number(req.query.session_id);
  const sheetId = Number(req.query.sheet_id);
  if (!name || !day) return res.status(400).json({ error: 'Choose a supplier and a date' });
  try {
    const data = await withConnection(async conn => {
      const order = lower((await conn.execute(
        `SELECT SUPPLIER_NAME, ORDERED_BY,
                TO_CHAR(ORDERED_AT, 'YYYY-MM-DD') AS ORDERED_ON,
                TO_CHAR(EXPECTED_ON, 'YYYY-MM-DD') AS EXPECTED_ON
           FROM SUPPLIER_ORDERS_PLACED
          WHERE UPPER(TRIM(SUPPLIER_NAME)) = UPPER(TRIM(:name))
            AND ORDERED_AT < TO_DATE(:day, 'YYYY-MM-DD') + 1
          ORDER BY ORDERED_AT DESC
          FETCH FIRST 1 ROW ONLY`,
        { name, day }
      )).rows)[0] || null;
      let session = null;
      let items = [];
      if (Number.isInteger(sessionId) && sessionId > 0) {
        session = lower((await conn.execute(
          `SELECT SESSION_ID, SUPPLIER_NAME, SCANNED_BY,
                  TO_CHAR(COMPLETED_AT, 'YYYY-MM-DD') AS COMPLETED_ON
             FROM GOODS_IN_SESSIONS
            WHERE SESSION_ID = :sessionId AND STATUS = 'COMPLETED'`,
          { sessionId }
        )).rows)[0] || null;
        if (session) {
          items = lower((await conn.execute(
            `SELECT ITEM_NAME, BARCODE, QUANTITY
               FROM GOODS_IN_SCANNED_ITEMS
              WHERE SESSION_ID = :sessionId
              ORDER BY ITEM_ID`,
            { sessionId }
          )).rows).map(item => ({
            item_name: item.item_name,
            barcode: item.barcode || '',
            quantity: item.quantity,
            scanned_by: session.scanned_by || ''
          }));
        }
      }
      let sheet = null;
      if (Number.isInteger(sheetId) && sheetId > 0) {
        sheet = lower((await conn.execute(
          `SELECT SHEET_ID, BARCODE, TO_CHAR(SHEET_DATE, 'YYYY-MM-DD') AS SHEET_DATE
             FROM FRONT_SHEETS
            WHERE SHEET_ID = :sheetId AND STATUS = 'SAVED'`,
          { sheetId }
        )).rows)[0] || null;
      }
      return {
        supplier_name: name,
        received_on: day,
        order: order ? {
          supplier_name: order.supplier_name,
          ordered_on: order.ordered_on,
          ordered_by: order.ordered_by,
          expected_on: order.expected_on || '',
          received_on: day
        } : { supplier_name: name, ordered_on: '', ordered_by: '', expected_on: '', received_on: day },
        session_id: session ? session.session_id : null,
        scanned_by: session ? (session.scanned_by || '') : '',
        items,
        sheet_id: sheet ? sheet.sheet_id : null,
        barcode: sheet ? (sheet.barcode || '') : ''
      };
    });
    res.json(data);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.get('/api/goodsin/front-sheets/:id/file', async (req, res) => {
  const id = frontSheetId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad sheet id' });
  try {
    const sheet = await loadFrontSheet(id);
    if (!sheet || !sheet.file_rel) return res.status(404).json({ error: 'That invoice has not been saved' });
    let pdf = null;
    if (invoiceFiles.configured()) pdf = await invoiceFiles.readPdf(sheet.file_rel);
    if (!pdf) pdf = await readFrontSheetBody(id);
    if (!pdf) return res.status(404).json({ error: 'The saved invoice file is not in the OneDrive folder' });
    sendFrontSheetPdf(res, pdf, (sheet.barcode || 'invoice') + '.pdf');
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   SCAN GOODS (Goods In scanning)
   Requires GOODS_IN_SESSIONS + GOODS_IN_SCANNED_ITEMS — see
   goods_in_schema.sql. GOODS_IN_SCANNED_ITEMS is a permanent
   record (expiry dates included) — never truncated/deleted in
   bulk anywhere in this app; only single-row edits via the
   PUT endpoint below.
   --------------------------------------------------------- */

// ---- List sessions (open ones for "Continue Existing Scan", or all) ----
app.get('/api/goods-in/sessions', async (req, res) => {
  const status = (req.query.status || '').trim().toUpperCase();
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT s.SESSION_ID, s.SUPPID, s.SUPPLIER_NAME, s.SCANNED_BY, s.STARTED_AT, s.STATUS, s.COMPLETED_AT, s.FINISHED_BY,
              (SELECT COUNT(*) FROM GOODS_IN_SCANNED_ITEMS i WHERE i.SESSION_ID = s.SESSION_ID) AS ITEM_COUNT
       FROM GOODS_IN_SESSIONS s
       ${status ? 'WHERE s.STATUS = :status' : ''}
       ORDER BY s.STARTED_AT DESC`,
      status ? { status } : {}
    ));
    res.json({ sessions: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Start a new Goods In session ----
app.post('/api/goods-in/sessions', async (req, res) => {
  const { suppid, supplier_name, scanned_by } = req.body || {};
  if (!supplier_name || !scanned_by) {
    return res.status(400).json({ error: 'supplier_name and scanned_by are required' });
  }
  const placed = Number(req.body && req.body.placed_order_id);
  const placedOrderId = Number.isInteger(placed) && placed > 0 ? placed : null;
  try {
    const sessionId = await withConnection(async conn => {
      const result = await conn.execute(
        `INSERT INTO GOODS_IN_SESSIONS (SUPPID, SUPPLIER_NAME, SCANNED_BY, PLACED_ORDER_ID)
         VALUES (:suppid, :supplier_name, :scanned_by, :placed_order_id)
         RETURNING SESSION_ID INTO :out_id`,
        {
          suppid: suppid || null,
          supplier_name,
          scanned_by,
          placed_order_id: { val: placedOrderId, type: oracledb.NUMBER },
          out_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
        },
        { autoCommit: true }
      );
      return result.outBinds.out_id[0];
    });
    res.json({ session_id: sessionId });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Get one session + all its scanned items (used both to open a fresh
//      session and to resume an existing one — same shape either way) ----
app.get('/api/goods-in/sessions/:id', async (req, res) => {
  try {
    const data = await withConnection(async conn => {
      const sessionResult = await conn.execute(
        `SELECT SESSION_ID, SUPPID, SUPPLIER_NAME, SCANNED_BY, STARTED_AT, STATUS, COMPLETED_AT, FINISHED_BY
         FROM GOODS_IN_SESSIONS WHERE SESSION_ID = :id`,
        { id: req.params.id }
      );
      const sessions = lower(sessionResult.rows);
      if (sessions.length === 0) return null;
      const itemsResult = await conn.execute(
        `SELECT ITEM_ID, STOCKID, ITEM_NAME, BARCODE, PACK_SIZE, EXPIRY_DATE, QUANTITY, SCANNED_AT
         FROM GOODS_IN_SCANNED_ITEMS WHERE SESSION_ID = :id ORDER BY ITEM_ID`,
        { id: req.params.id }
      );
      return { session: sessions[0], items: lower(itemsResult.rows) };
    });
    if (!data) return res.status(404).json({ error: 'Session not found' });
    res.json(data);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Barcode lookup for Goods In scanning: same VEBARCODES/VESTOCK join
//      as /api/stock/barcode, plus pack size for the chosen supplier from
//      SUPPLIER_STOCK (pack size is supplier-specific, so it needs suppid). ----
app.get('/api/goods-in/scan-lookup/:code', async (req, res) => {
  const code = (req.params.code || '').trim();
  const suppid = req.query.suppid || null;
  if (!code) return res.json({ item: null });
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT s.STOCKID, s.NAME, b.BARCODE, s.QUANTITY AS CURRENT_STOCK, ss.PACKSIZE AS PACK_SIZE
       FROM VEBARCODES b
       JOIN VESTOCK s ON s.STOCKID = b.STOCKID
       LEFT JOIN SUPPLIER_STOCK ss ON ss.STOCKID = s.STOCKID AND ss.SUPPID = :suppid
       WHERE b.BARCODE = :code`,
      { code, suppid }
    ));
    const rows = lower(result.rows);
    if (rows.length > 1) return res.json({ item: null, items: rows });
    res.json({ item: rows[0] || null });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Add one scanned item to a session. This is the permanent write —
//      it happens the instant the person taps "Add" on a scanned item, not
//      batched at the end, so nothing is lost if the session is interrupted. ----
app.post('/api/goods-in/sessions/:id/items', async (req, res) => {
  const { stockid, item_name, barcode, pack_size, expiry_date, quantity } = req.body || {};
  if (!item_name || !quantity) {
    return res.status(400).json({ error: 'item_name and quantity are required' });
  }
  try {
    const itemId = await withConnection(async conn => {
      const result = await conn.execute(
        `INSERT INTO GOODS_IN_SCANNED_ITEMS (SESSION_ID, STOCKID, ITEM_NAME, BARCODE, PACK_SIZE, EXPIRY_DATE, QUANTITY)
         VALUES (:session_id, :stockid, :item_name, :barcode, :pack_size, TO_DATE(:expiry_date, 'YYYY-MM-DD'), :quantity)
         RETURNING ITEM_ID INTO :out_id`,
        {
          session_id: req.params.id, stockid: stockid || null, item_name,
          barcode: barcode || null, pack_size: pack_size || null,
          expiry_date: expiry_date || null, quantity,
          out_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
        },
        { autoCommit: true }
      );
      return result.outBinds.out_id[0];
    });
    res.json({ item_id: itemId });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Edit a scanned item (correct expiry date, quantity, or pack size
//      after it's already been added) ----
app.put('/api/goods-in/items/:id', async (req, res) => {
  const { pack_size, expiry_date, quantity } = req.body || {};
  if (!quantity) return res.status(400).json({ error: 'quantity is required' });
  try {
    await withConnection(async conn => {
      await conn.execute(
        `UPDATE GOODS_IN_SCANNED_ITEMS
         SET PACK_SIZE = :pack_size, EXPIRY_DATE = TO_DATE(:expiry_date, 'YYYY-MM-DD'), QUANTITY = :quantity
         WHERE ITEM_ID = :id`,
        { pack_size: pack_size || null, expiry_date: expiry_date || null, quantity, id: req.params.id },
        { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Remove a mistakenly-added item (e.g. wrong barcode scanned twice).
//      Only ever a single-row delete triggered by the person, never a bulk
//      or automatic cleanup — the table itself is otherwise append-only. ----
app.delete('/api/goods-in/items/:id', async (req, res) => {
  try {
    await withConnection(async conn => {
      await conn.execute(`DELETE FROM GOODS_IN_SCANNED_ITEMS WHERE ITEM_ID = :id`, { id: req.params.id }, { autoCommit: true });
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Mark a session finished once all items are scanned and the CSV has
//      been downloaded. The rows in GOODS_IN_SCANNED_ITEMS stay exactly as
//      they are — completing a session never deletes anything. ----
app.post('/api/goods-in/sessions/:id/complete', async (req, res) => {
  const fromBody = Number(req.body && req.body.placed_order_id);
  const requestedOrderId = Number.isInteger(fromBody) && fromBody > 0 ? fromBody : null;
  try {
    await withConnection(async conn => {
      const session = lower((await conn.execute(
        `SELECT PLACED_ORDER_ID FROM GOODS_IN_SESSIONS WHERE SESSION_ID = :id`,
        { id: req.params.id }
      )).rows)[0];
      const orderId = requestedOrderId || (session && session.placed_order_id) || null;
      await conn.execute(
        `UPDATE GOODS_IN_SESSIONS
            SET STATUS = 'COMPLETED', COMPLETED_AT = SYSTIMESTAMP, FINISHED_BY = :finished_by
          WHERE SESSION_ID = :id`,
        {
          id: req.params.id,
          finished_by: { val: (req.portalUser && req.portalUser.name) ? String(req.portalUser.name).slice(0, 200) : null, type: oracledb.STRING }
        }
      );
      if (orderId) {
        await conn.execute(
          `UPDATE GOODS_IN_SESSIONS SET PLACED_ORDER_ID = :order_id WHERE SESSION_ID = :id`,
          { id: req.params.id, order_id: orderId }
        );
        await conn.execute(
          `UPDATE SUPPLIER_ORDERS_PLACED SET SCAN_CLOSED = 'Y' WHERE ORDER_ID = :order_id`,
          { order_id: orderId }
        );
      }
      await conn.commit();
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.put('/api/goodsin/sessions/:id/placed-order', async (req, res) => {
  const id = Number(req.params.id);
  const orderId = Number(req.body && req.body.order_id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  if (!Number.isInteger(orderId) || orderId < 1) return res.status(400).json({ error: 'Choose an order.' });
  try {
    const saved = await withConnection(async conn => {
      const result = await conn.execute(
        `UPDATE GOODS_IN_SESSIONS SET PLACED_ORDER_ID = :orderId WHERE SESSION_ID = :id`,
        { orderId, id },
        { autoCommit: true }
      );
      return result.rowsAffected;
    });
    if (!saved) return res.status(404).json({ error: 'Scan not found.' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/goodsin/sessions/:id/return-to-scan', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Scan not found.' });
  try {
    const saved = await withConnection(async conn => {
      const session = lower((await conn.execute(
        `SELECT SESSION_ID, SUPPLIER_NAME, PLACED_ORDER_ID FROM GOODS_IN_SESSIONS WHERE SESSION_ID = :id`,
        { id }
      )).rows)[0];
      if (!session) return false;
      await conn.execute(
        `UPDATE GOODS_IN_SESSIONS
            SET STATUS = 'OPEN', COMPLETED_AT = NULL, FINISHED_BY = NULL
          WHERE SESSION_ID = :id`,
        { id }
      );
      let orderId = session.placed_order_id;
      if (!orderId && session.supplier_name) {
        const order = lower((await conn.execute(
          `SELECT ORDER_ID FROM SUPPLIER_ORDERS_PLACED
            WHERE TRIM(NVL(START_SCANNING, 'N')) = 'Y'
              AND UPPER(TRIM(SUPPLIER_NAME)) = UPPER(TRIM(:name))
            ORDER BY NVL(SCANNING_YES_AT, ORDERED_AT) DESC, ORDER_ID DESC
            FETCH FIRST 1 ROW ONLY`,
          { name: session.supplier_name }
        )).rows)[0];
        orderId = order && order.order_id;
      }
      if (orderId) {
        await conn.execute(
          `UPDATE SUPPLIER_ORDERS_PLACED SET SCAN_CLOSED = 'N' WHERE ORDER_ID = :orderId`,
          { orderId }
        );
        await conn.execute(
          `UPDATE GOODS_IN_SESSIONS SET PLACED_ORDER_ID = :orderId WHERE SESSION_ID = :id`,
          { orderId, id }
        );
      }
      await conn.commit();
      return true;
    });
    if (!saved) return res.status(404).json({ error: 'Scan not found.' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Restore a finished session back to OPEN — undoes /complete. Items are
//      never touched by complete/restore either way, so nothing is lost. ----
app.post('/api/goods-in/sessions/:id/restore', async (req, res) => {
  try {
    await withConnection(async conn => {
      await conn.execute(
        `UPDATE GOODS_IN_SESSIONS
            SET STATUS = 'OPEN', COMPLETED_AT = NULL, FINISHED_BY = NULL
          WHERE SESSION_ID = :id`,
        { id: req.params.id },
        { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Delete an entire scan session (e.g. started by mistake, wrong
//      supplier, duplicate). Removes its scanned items first since there's
//      no ON DELETE CASCADE on GOODS_IN_SCANNED_ITEMS.SESSION_ID. ----
app.delete('/api/goods-in/sessions/:id', async (req, res) => {
  try {
    await withConnection(async conn => {
      await conn.execute(`DELETE FROM GOODS_IN_SCANNED_ITEMS WHERE SESSION_ID = :id`, { id: req.params.id });
      await conn.execute(`DELETE FROM GOODS_IN_SESSIONS WHERE SESSION_ID = :id`, { id: req.params.id }, { autoCommit: true });
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Vector import queue ---------------------------------------------
// Bridges the gap between "someone clicked Retail CSV on any computer" and
// "the Vector terminal's local FileSystemWatcher only sees files that land
// in its own Downloads folder". The browser still downloads the CSV locally
// as before; it also POSTs the same content here. A small poller script
// running on the Vector machine calls GET /next every 30-60s, and when it
// gets a file back, writes it straight into the watched Downloads folder —
// the existing watcher + vector_price_import.ps1 then run completely
// unchanged. Requires one table:
//   CREATE TABLE VECTOR_IMPORT_QUEUE (
//     QUEUE_ID       NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
//     FILE_NAME      VARCHAR2(255) NOT NULL,
//     CSV_CONTENT    CLOB NOT NULL,
//     IMPORT_TYPE    VARCHAR2(20) DEFAULT 'RETAIL' NOT NULL, -- RETAIL (price update) or RECEIPT (goods-in receipt note)
//     SUPPLIER_NAME  VARCHAR2(255),                          -- only used by RECEIPT imports, to search the Supplier List picker
//     CREATED_AT     TIMESTAMP DEFAULT SYSTIMESTAMP,
//     CONSUMED_AT    TIMESTAMP,
//     STATUS         VARCHAR2(20) DEFAULT 'QUEUED' NOT NULL,
//     STATUS_MESSAGE VARCHAR2(255),
//     ERROR_MESSAGE  VARCHAR2(4000),
//     UPDATED_AT     TIMESTAMP DEFAULT SYSTIMESTAMP
//   );
// If this table already exists from before RECEIPT imports existed, run:
//   ALTER TABLE VECTOR_IMPORT_QUEUE ADD (IMPORT_TYPE VARCHAR2(20) DEFAULT 'RETAIL' NOT NULL);
//   ALTER TABLE VECTOR_IMPORT_QUEUE ADD (SUPPLIER_NAME VARCHAR2(255));
// STATUS moves QUEUED -> PULLED -> IMPORTING -> COMPLETED / FAILED, so the
// person who clicked "Retail CSV" / "Quantity CSV" can see it happen instead
// of just staring at a downloaded file with no idea whether the till has
// even noticed it yet.
// Extracted so the Wholesale Pricing schedule runner (see further down)
// can queue a CSV the exact same way a manual "Download CSV" click does,
// without duplicating the insert. Behaviour is unchanged for the existing
// caller below.
async function queueVectorImport(conn, { file_name, csv_content, type, supplier_name }) {
  const importType = (type || 'RETAIL').toUpperCase();
  const result = await conn.execute(
    `INSERT INTO VECTOR_IMPORT_QUEUE (FILE_NAME, CSV_CONTENT, IMPORT_TYPE, SUPPLIER_NAME)
     VALUES (:fileName, :csvContent, :importType, :supplierName)
     RETURNING QUEUE_ID INTO :queueId`,
    {
      fileName: file_name,
      csvContent: { val: csv_content, type: oracledb.CLOB },
      importType,
      supplierName: supplier_name || null,
      queueId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
    },
    { autoCommit: true }
  );
  return result.outBinds.queueId[0];
}
app.post('/api/vector-import/queue', async (req, res) => {
  try {
    const { file_name, csv_content, type, supplier_name } = req.body;
    if (!file_name || !csv_content) return res.status(400).json({ error: 'file_name and csv_content are required' });
    const importType = (type || 'RETAIL').toUpperCase();
    if (importType === 'RECEIPT' && !supplier_name) {
      return res.status(400).json({ error: 'supplier_name is required for RECEIPT imports' });
    }
    const queueId = await withConnection(conn => queueVectorImport(conn, { file_name, csv_content, type, supplier_name }));
    res.json({ ok: true, queue_id: queueId });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Called by the Vector machine's poller. Returns the oldest not-yet-
//      picked-up file as a plain CSV download, and marks it PULLED in the
//      same request (also carried in the X-Queue-Id header so the poller
//      knows which row to report status against). 204 (no body) when the
//      queue is empty. ----
app.get('/api/vector-import/next', requireLocalSyncSecret, async (req, res) => {
  try {
    await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT QUEUE_ID, FILE_NAME, CSV_CONTENT, IMPORT_TYPE, SUPPLIER_NAME FROM VECTOR_IMPORT_QUEUE
         WHERE CONSUMED_AT IS NULL ORDER BY CREATED_AT FETCH FIRST 1 ROW ONLY`
      );
      if (result.rows.length === 0) { res.status(204).end(); return; }
      const row = lower(result.rows)[0];
      const csvText = typeof row.csv_content === 'string' ? row.csv_content : await row.csv_content.getData();
      await conn.execute(
        `UPDATE VECTOR_IMPORT_QUEUE
         SET CONSUMED_AT = SYSTIMESTAMP, STATUS = 'PULLED', STATUS_MESSAGE = 'Picked up by the till', UPDATED_AT = SYSTIMESTAMP
         WHERE QUEUE_ID = :id`,
        { id: row.queue_id },
        { autoCommit: true }
      );
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="${row.file_name}"`);
      res.setHeader('X-Queue-Id', String(row.queue_id));
      res.setHeader('X-Import-Type', row.import_type || 'RETAIL');
      if (row.supplier_name) res.setHeader('X-Supplier-Name', encodeURIComponent(row.supplier_name));
      res.send(csvText);
    });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Reported by the till scripts (poller + vector_price_import.ps1) as
//      the import actually progresses. Kept deliberately permissive on
//      `status` (just an upper-cased string) rather than an enum check, so
//      a till-side script tweak never needs a server redeploy to match. ----
app.post('/api/vector-import/:id/status', requireLocalSyncSecret, async (req, res) => {
  const queueId = Number(req.params.id);
  if (!queueId) return res.status(400).json({ error: 'valid queue id is required' });
  const { status, message, error } = req.body;
  if (!status) return res.status(400).json({ error: 'status is required' });
  try {
    await withConnection(async conn => {
      await conn.execute(
        `UPDATE VECTOR_IMPORT_QUEUE
         SET STATUS = :status, STATUS_MESSAGE = :message, ERROR_MESSAGE = :error, UPDATED_AT = SYSTIMESTAMP
         WHERE QUEUE_ID = :id`,
        { status: status.toUpperCase(), message: message || null, error: error || null, id: queueId },
        { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Polled by the browser after queueing a Retail CSV, so the person who
//      clicked the button sees the till actually working through it instead
//      of a silent gap between "downloaded" and "done". ----
app.get('/api/vector-import/:id/status', async (req, res) => {
  const queueId = Number(req.params.id);
  if (!queueId) return res.status(400).json({ error: 'valid queue id is required' });
  try {
    const row = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT QUEUE_ID, FILE_NAME, IMPORT_TYPE, SUPPLIER_NAME, STATUS, STATUS_MESSAGE, ERROR_MESSAGE, CREATED_AT, UPDATED_AT
         FROM VECTOR_IMPORT_QUEUE WHERE QUEUE_ID = :id`,
        { id: queueId }
      );
      return result.rows.length ? lower(result.rows)[0] : null;
    });
    if (!row) return res.status(404).json({ error: 'Queued import not found' });
    res.json(row);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Expiry list for Stock Info > Date: every scanned item with an expiry
//      date, across every supplier, soonest first. Pass ?within_days=N to
//      only return items expiring within that many days from today (used by
//      the "Soon Expiry" 1 week / 1 month / 6 month filters) — items already
//      past their expiry date are still included either way, since knowing
//      what's already expired matters at least as much as what's coming up. ----
app.get('/api/goods-in/expiry-list', async (req, res) => {
  const withinDays = req.query.within_days ? Number(req.query.within_days) : null;
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT i.ITEM_ID, i.STOCKID, i.ITEM_NAME, i.BARCODE, i.EXPIRY_DATE, i.QUANTITY,
              s.SUPPID, s.SUPPLIER_NAME
       FROM GOODS_IN_SCANNED_ITEMS i
       JOIN GOODS_IN_SESSIONS s ON s.SESSION_ID = i.SESSION_ID
       WHERE i.EXPIRY_DATE IS NOT NULL
         ${withinDays !== null ? 'AND i.EXPIRY_DATE <= SYSDATE + :withinDays' : ''}
       ORDER BY i.EXPIRY_DATE ASC`,
      withinDays !== null ? { withinDays } : {}
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Best-guess supplier for a stock item, used by the Add Product &
//      Expiry quick-add flow so the person scanning doesn't need to know or
//      pick the correct supplier themselves. Two signals, in priority order:
//      1) the supplier from the most recent prior Goods In scan of this
//         exact stock item (the strongest signal — it's what actually
//         happened last time), 2) any supplier this stock item is linked to
//         in SUPPLIER_STOCK. If neither exists, comes back unassigned and
//         the item is still saved, just flagged for manual follow-up. ----
async function detectSupplierForStock(conn, stockid) {
  const recent = await conn.execute(
    `SELECT s.SUPPID, s.SUPPLIER_NAME
     FROM GOODS_IN_SCANNED_ITEMS i
     JOIN GOODS_IN_SESSIONS s ON s.SESSION_ID = i.SESSION_ID
     WHERE i.STOCKID = :stockid AND s.SUPPID IS NOT NULL
     ORDER BY i.SCANNED_AT DESC
     FETCH FIRST 1 ROW ONLY`,
    { stockid }
  );
  const recentRows = lower(recent.rows);
  if (recentRows.length) return { suppid: recentRows[0].suppid, supplier_name: recentRows[0].supplier_name, source: 'recent_scan' };

  const linked = await conn.execute(
    `SELECT ss.SUPPID, sup.NAME AS SUPPLIER_NAME
     FROM SUPPLIER_STOCK ss
     JOIN SUPPLIERS sup ON sup.SUPPID = ss.SUPPID
     WHERE ss.STOCKID = :stockid
     FETCH FIRST 1 ROW ONLY`,
    { stockid }
  );
  const linkedRows = lower(linked.rows);
  if (linkedRows.length) return { suppid: linkedRows[0].suppid, supplier_name: linkedRows[0].supplier_name, source: 'supplier_stock' };

  return { suppid: null, supplier_name: 'Unknown Supplier', source: 'none' };
}

// ---- Quick add: scan a barcode + expiry date without picking a session or
//      supplier first. Finds (or creates) a standing "Quick Add" session per
//      detected supplier and appends the item to it, so this still goes
//      through the exact same permanent GOODS_IN_SCANNED_ITEMS table as a
//      normal Goods In scan — nothing special about how it's stored, only
//      how it's entered. ----
app.post('/api/goods-in/quick-add', async (req, res) => {
  const { barcode, expiry_date, quantity } = req.body || {};
  if (!barcode || !quantity) return res.status(400).json({ error: 'barcode and quantity are required' });
  try {
    const outcome = await withConnection(async conn => {
      const stockResult = await conn.execute(
        `SELECT s.STOCKID, s.NAME FROM VEBARCODES b JOIN VESTOCK s ON s.STOCKID = b.STOCKID WHERE b.BARCODE = :barcode`,
        { barcode }
      );
      const stockRows = lower(stockResult.rows);
      if (!stockRows.length) return { notFound: true };
      const requestedId = req.body.stockid != null && req.body.stockid !== '' ? Number(req.body.stockid) : null;
      if (stockRows.length > 1 && !requestedId) {
        return { choose: true, items: stockRows.map(row => ({ stockid: row.stockid, name: row.name })) };
      }
      const stock = requestedId ? (stockRows.find(row => Number(row.stockid) === requestedId) || null) : stockRows[0];
      if (!stock) return { notFound: true };

      const supplier = await detectSupplierForStock(conn, stock.stockid);

      const sessionResult = await conn.execute(
        `SELECT SESSION_ID FROM GOODS_IN_SESSIONS
         WHERE SCANNED_BY = 'Quick Add' AND STATUS = 'OPEN'
           AND ${supplier.suppid !== null ? 'SUPPID = :suppid' : 'SUPPID IS NULL'}
         FETCH FIRST 1 ROW ONLY`,
        supplier.suppid !== null ? { suppid: supplier.suppid } : {}
      );
      let sessionRows = lower(sessionResult.rows);
      let sessionId;
      if (sessionRows.length) {
        sessionId = sessionRows[0].session_id;
      } else {
        const created = await conn.execute(
          `INSERT INTO GOODS_IN_SESSIONS (SUPPID, SUPPLIER_NAME, SCANNED_BY)
           VALUES (:suppid, :supplier_name, 'Quick Add')
           RETURNING SESSION_ID INTO :out_id`,
          {
            suppid: supplier.suppid, supplier_name: supplier.supplier_name,
            out_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
          }
        );
        sessionId = created.outBinds.out_id[0];
      }

      const itemResult = await conn.execute(
        `INSERT INTO GOODS_IN_SCANNED_ITEMS (SESSION_ID, STOCKID, ITEM_NAME, BARCODE, EXPIRY_DATE, QUANTITY)
         VALUES (:session_id, :stockid, :item_name, :barcode, TO_DATE(:expiry_date, 'YYYY-MM-DD'), :quantity)
         RETURNING ITEM_ID INTO :out_id`,
        {
          session_id: sessionId, stockid: stock.stockid, item_name: stock.name,
          barcode, expiry_date: expiry_date || null, quantity,
          out_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
        }
      );
      await conn.commit();
      return { notFound: false, item_id: itemResult.outBinds.out_id[0], item_name: stock.name, supplier_name: supplier.supplier_name, supplier_source: supplier.source };
    });
    if (outcome.notFound) return res.json({ item: null });
    if (outcome.choose) return res.json({ item: null, items: outcome.items });
    res.json({ item: outcome });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Last delivery: get / set manually ----
app.get('/api/suppliers/:suppId/last-delivery', async (req, res) => {
  const { suppId } = req.params;
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT LAST_DELIVERY_AT FROM SUPPLIER_LAST_DELIVERY WHERE SUPPID = :suppId`,
      { suppId }
    ));
    const rows = lower(result.rows);
    res.json({ last_delivery_at: rows.length ? rows[0].last_delivery_at : null });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.post('/api/suppliers/:suppId/last-delivery', async (req, res) => {
  const { suppId } = req.params;
  const { last_delivery_at } = req.body || {};
  const parsed = last_delivery_at ? new Date(last_delivery_at) : new Date();
  if (isNaN(parsed.getTime())) return res.status(400).json({ error: 'Invalid date/time' });
  try {
    await withConnection(conn => conn.execute(
      `MERGE INTO SUPPLIER_LAST_DELIVERY s
       USING (SELECT :suppId AS k FROM dual) d
       ON (s.SUPPID = d.k)
       WHEN MATCHED THEN UPDATE SET s.LAST_DELIVERY_AT = :dt
       WHEN NOT MATCHED THEN INSERT (SUPPID, LAST_DELIVERY_AT) VALUES (d.k, :dt)`,
      { suppId, dt: parsed },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Basic List: items this supplier supplies, ranked by sales over N weeks ----
app.get('/api/suppliers/:suppId/basic-list', async (req, res) => {
  const { suppId } = req.params;
  const weeks = Number(req.query.weeks) || 4;
  try {
    const since = new Date(Date.now() - weeks * 7 * 86400000);
    const result = await withConnection(conn => conn.execute(
      `SELECT s.STOCKID, s.NAME, NVL(SUM(v.SELL_QTY), 0) AS QTY_SOLD
       FROM SUPPLIER_STOCK ss
       JOIN VESTOCK s ON s.STOCKID = ss.STOCKID
       LEFT JOIN VESALES v ON v.STOCKID = ss.STOCKID AND v.TRANS_DATE >= :since
       WHERE ss.SUPPID = :suppId
       GROUP BY s.STOCKID, s.NAME
       ORDER BY QTY_SOLD DESC, s.NAME`,
      { suppId, since }
    ));
    res.json({ items: lower(result.rows), weeks });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Place Order: name, sold, in stock, pack size, product code, catalogue
//      number, preferred flag, reorder/max stock levels, and a set of
//      order-quantity suggestions (one per forecasting method) per item —
//      feeds the tick/cross "add to order" screen.
//      Query params:
//        weeks         - sales history window used to work out demand (default 4)
//        predict_weeks - how many weeks ahead we're ordering cover for
//                        (default = weeks, so behaviour is unchanged unless
//                        the "Predicted for" dropdown is set differently)
//        preferred     - 'yes' | 'no' | omitted (both)
//      All four methods are computed server-side and returned together
//      (in `suggestions`) so the client can switch the method dropdown
//      instantly without an extra round trip; weeks / predict_weeks
//      changes still require a refetch since they change the underlying
//      sales data window. ----
app.get('/api/suppliers/:suppId/place-order-list', async (req, res) => {
  const { suppId } = req.params;
  const weeks = Number(req.query.weeks) || 4;
  const predictWeeks = Number(req.query.predict_weeks) || weeks;
  const preferred = (req.query.preferred || '').trim().toLowerCase(); // 'yes' | 'no' | ''
  try {
    const now = Date.now();
    const since = new Date(now - weeks * 7 * 86400000);
    // Split the lookback window in half so the "Trend Weighted" method can
    // tell whether sales are speeding up or slowing down within it — same
    // 60/40 recent/older weighting used by the Advanced List.
    const midSince = new Date(now - (weeks / 2) * 7 * 86400000);
    let preferredClause = '';
    if (preferred === 'yes') preferredClause = 'AND ss.PREFERRED = 1';
    else if (preferred === 'no') preferredClause = 'AND NVL(ss.PREFERRED, 0) != 1';
    const result = await withConnection(conn => conn.execute(
      `SELECT s.STOCKID, s.NAME, s.QUANTITY AS IN_STOCK,
              ss.PACKSIZE, ss.CATNO, ss.STOCKNO,
              NVL(ss.PREFERRED, 0) AS PREFERRED,
              s.REORDERLEVEL AS VESTOCK_REORDER_LEVEL,
              s.MAXSTOCKLEVEL AS VESTOCK_MAX_STOCK_LEVEL,
              ov.REORDER_LEVEL AS OVERRIDE_REORDER_LEVEL,
              ov.MAX_STOCK_LEVEL AS OVERRIDE_MAX_STOCK_LEVEL,
              NVL(SUM(CASE WHEN v.TRANS_DATE >= :midSince THEN v.SELL_QTY ELSE 0 END), 0) AS RECENT_QTY,
              NVL(SUM(CASE WHEN v.TRANS_DATE >= :since AND v.TRANS_DATE < :midSince THEN v.SELL_QTY ELSE 0 END), 0) AS OLDER_QTY,
              NVL(SUM(v.SELL_QTY), 0) AS SOLD
       FROM SUPPLIER_STOCK ss
       JOIN VESTOCK s ON s.STOCKID = ss.STOCKID
       LEFT JOIN VESALES v ON v.STOCKID = ss.STOCKID AND v.TRANS_DATE >= :since
       LEFT JOIN STOCK_LEVEL_OVERRIDES ov ON ov.STOCKID = s.STOCKID
       WHERE ss.SUPPID = :suppId ${preferredClause}
       GROUP BY s.STOCKID, s.NAME, s.QUANTITY, ss.PACKSIZE, ss.CATNO, ss.STOCKNO, ss.PREFERRED,
                s.REORDERLEVEL, s.MAXSTOCKLEVEL, ov.REORDER_LEVEL, ov.MAX_STOCK_LEVEL
       ORDER BY s.NAME`,
      { suppId, since, midSince }
    ));

    const halfWeeks = weeks / 2;
    const packsFor = (packSize, units) => {
      if (!packSize || packSize <= 0) return 0;
      return Math.max(0, Math.ceil(units / packSize));
    };

    const items = lower(result.rows).map(r => {
      const packSize = r.packsize;
      const inStock = Number(r.in_stock) || 0;
      const sold = Number(r.sold) || 0;

      const hasReorderOverride = r.override_reorder_level !== null && r.override_reorder_level !== undefined;
      const hasMaxOverride = r.override_max_stock_level !== null && r.override_max_stock_level !== undefined;
      const reorderLevel = hasReorderOverride ? r.override_reorder_level : r.vestock_reorder_level;
      const maxStockLevel = hasMaxOverride ? r.override_max_stock_level : r.vestock_max_stock_level;

      const flatRatePerWeek = weeks > 0 ? sold / weeks : 0;
      const recentRatePerWeek = halfWeeks > 0 ? (Number(r.recent_qty) || 0) / halfWeeks : 0;
      const olderRatePerWeek = halfWeeks > 0 ? (Number(r.older_qty) || 0) / halfWeeks : 0;
      const trendRatePerWeek = 0.6 * recentRatePerWeek + 0.4 * olderRatePerWeek;

      // Method 1 — Simple: flat sales rate over the lookback window,
      // scaled up (or down) to the number of weeks being predicted for.
      // This replaces the old "just divide sold by pack size" behaviour,
      // which silently assumed predict_weeks === weeks.
      const simplePacks = packsFor(packSize, flatRatePerWeek * predictWeeks);

      // Method 2 — Min / Max: the classic reorder-point method. Only
      // triggers an order once stock is at/below REORDERLEVEL, and then
      // tops back up to MAXSTOCKLEVEL. Needs both levels to be set
      // (via VESTOCK or the edited override) — otherwise there's nothing
      // sensible to suggest, so it's left null rather than guessing.
      let minmaxPacks = 0, minmaxUnits = 0, minmaxTriggered = null;
      const hasReorderLevel = reorderLevel !== null && reorderLevel !== undefined;
      const levelsAvailable = hasReorderLevel
        && maxStockLevel !== null && maxStockLevel !== undefined;
      if (levelsAvailable) {
        minmaxTriggered = inStock <= reorderLevel;
        minmaxUnits = minmaxTriggered ? Math.max(0, maxStockLevel - inStock) : 0;
        minmaxPacks = packsFor(packSize, minmaxUnits);
      }

      // Method 3 — Trend Weighted: 60% weight on the more recent half of
      // the lookback window, 40% on the older half (same weighting as the
      // Advanced List), projected across the predicted window.
      const trendPacks = packsFor(packSize, trendRatePerWeek * predictWeeks);

      // Method 4 — Stock-Aware Velocity: like Simple, but nets off what's
      // already sitting in stock so it doesn't over-order.
      //
      // BUGFIX #1: this used to net predicted demand straight against In
      // Stock with nothing else in the equation — (flatRatePerWeek *
      // predictWeeks) - inStock. For a slow mover that's nearly always <= 0,
      // so it never fired until stock was basically already gone.
      //
      // BUGFIX #2 (this round): the first fix added a "safety stock"
      // cushion, but for any item with a Reorder Level set, it used the
      // *entire* Reorder Level as that cushion. Reorder Level is an
      // absolute stock number (e.g. "19"), not a small buffer — adding the
      // whole thing on top of demand and then subtracting In Stock meant
      // the Reorder Level was being counted twice (once implicitly, once
      // explicitly), which produced numbers that swamped the sales-driven
      // part of the formula and made "Predicted for" look like it did
      // nothing. That's the "sold 8 in 4 weeks, ordering 13 for 1 week"
      // case — the 13 was almost entirely the Reorder Level gap, not sales.
      //
      // Fix: always use a small, pack-based cushion (half a pack) — same
      // one used when there's no Reorder Level at all — regardless of
      // whether a Reorder Level happens to be configured. Reorder Level is
      // used elsewhere (Min/Max, and the Smart Reorder trigger below) to
      // decide *whether* to reorder; it no longer gets folded into *how
      // much* here as well.
      const velocitySafetyStock = packSize > 0 ? packSize / 2 : 0;
      const velocityUnits = Math.max(0, (flatRatePerWeek * predictWeeks) + velocitySafetyStock - inStock);
      const velocityPacks = packsFor(packSize, velocityUnits);

      // Method 5 — Smart Reorder (Velocity + Reorder Point): the method
      // worth defaulting to going forward.
      //
      // BUGFIX #3 (this round): the gate that decided whether to bother
      // calculating anything at all was purely `in_stock <= Reorder Level`
      // — nothing else. That's fine when Reorder Level is set sensibly, but
      // if it's set too LOW for how fast an item is actually selling (e.g.
      // Reorder Level 18 on something selling 30 units/week), the gate
      // never fires, and a genuinely urgent shortage gets silently reported
      // as "0, above reorder point" — even with under a week of stock left.
      // Reorder Level being too HIGH caused the opposite bug (fixed above);
      // this is the same root problem from the other direction.
      //
      // Fix: the gate now fires if EITHER signal says so — stock is below
      // the configured Reorder Level (or half a pack, if none is set), OR
      // the sales-driven maths (same calculation as Stock-Aware Velocity)
      // says demand isn't covered. Reorder Level still matters — it's still
      // checked, and still shown via the "above reorder point" note — it
      // just can no longer be the ONLY thing standing between a real
      // shortage and a silent 0.
      const smartTriggerLevel = hasReorderLevel
        ? reorderLevel
        : (packSize > 0 ? Math.ceil(packSize / 2) : 0);
      const smartBelowReorderLevel = inStock <= smartTriggerLevel;
      // Reuse the exact same demand-vs-stock maths as Stock-Aware Velocity
      // for the quantity — Reorder Level's role here is only to decide
      // whether the item counts as "below its policy level" (for the note),
      // never to inflate or replace the sales-driven number.
      //
      // Dormant items: nothing in stock AND nothing sold across the whole
      // sales-history window means the item has effectively been unavailable
      // for that long (e.g. 0 stock, 0 sold for 4 weeks). The safety-stock
      // cushion above would otherwise make these look like they need a pack,
      // so skip them entirely — no trigger, no suggested quantity.
      const smartDormant = inStock <= 0 && sold <= 0;
      const smartUnits = smartDormant ? 0 : velocityUnits;
      const smartTriggered = !smartDormant && (smartBelowReorderLevel || smartUnits > 0);
      const smartPacks = smartDormant ? 0 : packsFor(packSize, smartUnits);

      return {
        stockid: r.stockid,
        name: r.name,
        in_stock: r.in_stock,
        pack_size: packSize,
        product_code: r.stockno,
        catalogue_number: r.catno,
        preferred: r.preferred === 1,
        sold,
        reorder_level: reorderLevel === null || reorderLevel === undefined ? null : reorderLevel,
        max_stock_level: maxStockLevel === null || maxStockLevel === undefined ? null : maxStockLevel,
        reorder_level_override: hasReorderOverride,
        max_stock_level_override: hasMaxOverride,
        reorder_level_vestock: r.vestock_reorder_level === null || r.vestock_reorder_level === undefined ? null : r.vestock_reorder_level,
        max_stock_level_vestock: r.vestock_max_stock_level === null || r.vestock_max_stock_level === undefined ? null : r.vestock_max_stock_level,
        minmax_triggered: minmaxTriggered,
        smart_triggered: smartTriggered,
        smart_dormant: smartDormant,
        suggestions: {
          simple: simplePacks,
          minmax: minmaxPacks,
          trend: trendPacks,
          velocity: velocityPacks,
          smart: smartPacks
        }
      };
    });
    res.json({ items, weeks, predict_weeks: predictWeeks });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Reorder level / max stock level overrides (Place Order screen) ----
// GET is not strictly needed since place-order-list already returns the
// effective values, but is provided for completeness / other callers.
app.get('/api/stock/:stockid/level-override', async (req, res) => {
  const { stockid } = req.params;
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT STOCKID, REORDER_LEVEL, MAX_STOCK_LEVEL, UPDATED_AT, UPDATED_BY
       FROM STOCK_LEVEL_OVERRIDES WHERE STOCKID = :stockid`,
      { stockid }
    ));
    const rows = lower(result.rows);
    res.json({ override: rows.length ? rows[0] : null });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.put('/api/stock/:stockid/level-override', async (req, res) => {
  const { stockid } = req.params;
  let { reorder_level, max_stock_level, updated_by } = req.body || {};
  reorder_level = reorder_level === '' || reorder_level === undefined ? null : Number(reorder_level);
  max_stock_level = max_stock_level === '' || max_stock_level === undefined ? null : Number(max_stock_level);
  if ((reorder_level !== null && Number.isNaN(reorder_level)) || (max_stock_level !== null && Number.isNaN(max_stock_level))) {
    return res.status(400).json({ error: 'reorder_level and max_stock_level must be numbers' });
  }
  try {
    await withConnection(conn => conn.execute(
      `MERGE INTO STOCK_LEVEL_OVERRIDES t
       USING (SELECT :stockid AS k FROM dual) d
       ON (t.STOCKID = d.k)
       WHEN MATCHED THEN UPDATE SET t.REORDER_LEVEL = :reorder_level, t.MAX_STOCK_LEVEL = :max_stock_level,
              t.UPDATED_AT = SYSTIMESTAMP, t.UPDATED_BY = :updated_by
       WHEN NOT MATCHED THEN INSERT (STOCKID, REORDER_LEVEL, MAX_STOCK_LEVEL, UPDATED_AT, UPDATED_BY)
              VALUES (d.k, :reorder_level, :max_stock_level, SYSTIMESTAMP, :updated_by)`,
      { stockid, reorder_level, max_stock_level, updated_by: updated_by || null },
      { autoCommit: true }
    ));
    res.json({ ok: true, stockid: Number(stockid), reorder_level, max_stock_level });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Bulk version of the above, for the "Edit Reorder & Max Levels" list on
// the Place Order screen, where staff can edit many items in one sitting —
// sent as a single request/transaction rather than one PUT per row.
app.put('/api/stock/level-overrides/bulk', async (req, res) => {
  const { updates, updated_by } = req.body || {};
  if (!Array.isArray(updates) || updates.length === 0) {
    return res.status(400).json({ error: 'updates must be a non-empty array' });
  }
  try {
    await withConnection(async conn => {
      for (const u of updates) {
        const stockid = Number(u.stockid);
        if (!stockid) continue;
        let reorder_level = u.reorder_level === '' || u.reorder_level === undefined || u.reorder_level === null ? null : Number(u.reorder_level);
        let max_stock_level = u.max_stock_level === '' || u.max_stock_level === undefined || u.max_stock_level === null ? null : Number(u.max_stock_level);
        if ((reorder_level !== null && Number.isNaN(reorder_level)) || (max_stock_level !== null && Number.isNaN(max_stock_level))) continue;
        await conn.execute(
          `MERGE INTO STOCK_LEVEL_OVERRIDES t
           USING (SELECT :stockid AS k FROM dual) d
           ON (t.STOCKID = d.k)
           WHEN MATCHED THEN UPDATE SET t.REORDER_LEVEL = :reorder_level, t.MAX_STOCK_LEVEL = :max_stock_level,
                  t.UPDATED_AT = SYSTIMESTAMP, t.UPDATED_BY = :updated_by
           WHEN NOT MATCHED THEN INSERT (STOCKID, REORDER_LEVEL, MAX_STOCK_LEVEL, UPDATED_AT, UPDATED_BY)
                  VALUES (d.k, :reorder_level, :max_stock_level, SYSTIMESTAMP, :updated_by)`,
          { stockid, reorder_level, max_stock_level, updated_by: updated_by || null }
        );
      }
      await conn.commit();
    });
    res.json({ ok: true, count: updates.length });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Revert an item back to whatever VESTOCK (Vector) currently has, by
// dropping its override row.
app.delete('/api/stock/:stockid/level-override', async (req, res) => {
  const { stockid } = req.params;
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM STOCK_LEVEL_OVERRIDES WHERE STOCKID = :stockid`,
      { stockid },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Advanced List: reorder suggestion per item ----
app.get('/api/suppliers/:suppId/advanced-list', async (req, res) => {
  const { suppId } = req.params;
  const months = Number(req.query.months) || 6;
  try {
    const data = await withConnection(async conn => {
      const deliveryResult = await conn.execute(
        `SELECT LAST_DELIVERY_AT FROM SUPPLIER_LAST_DELIVERY WHERE SUPPID = :suppId`,
        { suppId }
      );
      const deliveryRows = lower(deliveryResult.rows);
      const lastDeliveryAt = deliveryRows.length ? deliveryRows[0].last_delivery_at : null;

      const now = new Date();
      const lookbackDays = months * 30;
      const startDate = new Date(now - lookbackDays * 86400000);
      const midDate = new Date(now - (lookbackDays / 2) * 86400000);
      const sinceDeliveryDate = lastDeliveryAt || new Date(now - 36500 * 86400000); // effectively "never" if unset

      const result = await conn.execute(
        `SELECT s.STOCKID, s.NAME, s.QUANTITY AS CURRENT_STOCK,
                NVL(SUM(CASE WHEN v.TRANS_DATE >= :midDate THEN v.SELL_QTY ELSE 0 END), 0) AS RECENT_QTY,
                NVL(SUM(CASE WHEN v.TRANS_DATE >= :startDate AND v.TRANS_DATE < :midDate THEN v.SELL_QTY ELSE 0 END), 0) AS OLDER_QTY,
                NVL(SUM(CASE WHEN v.TRANS_DATE >= :sinceDeliveryDate THEN v.SELL_QTY ELSE 0 END), 0) AS SINCE_DELIVERY_QTY
         FROM SUPPLIER_STOCK ss
         JOIN VESTOCK s ON s.STOCKID = ss.STOCKID
         LEFT JOIN VESALES v ON v.STOCKID = ss.STOCKID AND v.TRANS_DATE >= :startDate
         WHERE ss.SUPPID = :suppId
         GROUP BY s.STOCKID, s.NAME, s.QUANTITY
         ORDER BY s.NAME`,
        { suppId, startDate, midDate, sinceDeliveryDate }
      );

      const halfWeeks = lookbackDays / 2 / 7;
      const orderCycleWeeks = lastDeliveryAt
        ? Math.max(1, (now - new Date(lastDeliveryAt)) / (7 * 86400000))
        : 4;

      const items = lower(result.rows).map(r => {
        const recentRate = r.recent_qty / halfWeeks;
        const olderRate = r.older_qty / halfWeeks;
        const trendWeightedRate = 0.6 * recentRate + 0.4 * olderRate;
        const flatRate = (r.recent_qty + r.older_qty) / (halfWeeks * 2);
        return {
          item_name: r.name,
          current_stock: r.current_stock,
          basic_avg_estimate: Math.round(flatRate * orderCycleWeeks),
          predicted_reorder_qty: Math.round(trendWeightedRate * orderCycleWeeks),
          actual_since_last_delivery: lastDeliveryAt ? r.since_delivery_qty : null
        };
      });

      return { items, lastDeliveryAt, orderCycleWeeks };
    });
    res.json({
      items: data.items,
      months,
      last_delivery_at: data.lastDeliveryAt,
      order_cycle_weeks: Math.round(data.orderCycleWeeks * 10) / 10
    });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Compare: predicted vs previous-period actual vs current-period actual ----
app.get('/api/suppliers/:suppId/compare', async (req, res) => {
  const { suppId } = req.params;
  const weeks = Number(req.query.weeks) || 4;
  try {
    const now = new Date();
    const currentStart = new Date(now - weeks * 7 * 86400000);
    const previousStart = new Date(now - weeks * 2 * 7 * 86400000);
    // Trend rate is always based on a fixed 6-month base, regardless of the
    // comparison window length, so short windows don't produce a noisy trend
    const trendBaseDays = 180;
    const trendStart = new Date(now - trendBaseDays * 86400000);
    const trendMid = new Date(now - (trendBaseDays / 2) * 86400000);

    const result = await withConnection(conn => conn.execute(
      `SELECT s.STOCKID, s.NAME,
              NVL(SUM(CASE WHEN v.TRANS_DATE >= :currentStart THEN v.SELL_QTY ELSE 0 END), 0) AS CURRENT_QTY,
              NVL(SUM(CASE WHEN v.TRANS_DATE >= :previousStart AND v.TRANS_DATE < :currentStart THEN v.SELL_QTY ELSE 0 END), 0) AS PREVIOUS_QTY,
              NVL(SUM(CASE WHEN v.TRANS_DATE >= :trendMid THEN v.SELL_QTY ELSE 0 END), 0) AS TREND_RECENT_QTY,
              NVL(SUM(CASE WHEN v.TRANS_DATE >= :trendStart AND v.TRANS_DATE < :trendMid THEN v.SELL_QTY ELSE 0 END), 0) AS TREND_OLDER_QTY
       FROM SUPPLIER_STOCK ss
       JOIN VESTOCK s ON s.STOCKID = ss.STOCKID
       LEFT JOIN VESALES v ON v.STOCKID = ss.STOCKID AND v.TRANS_DATE >= :trendStart
       WHERE ss.SUPPID = :suppId
       GROUP BY s.STOCKID, s.NAME
       ORDER BY s.NAME`,
      { suppId, currentStart, previousStart, trendStart, trendMid }
    ));

    const trendHalfWeeks = trendBaseDays / 2 / 7;
    const items = lower(result.rows).map(r => {
      const recentRate = r.trend_recent_qty / trendHalfWeeks;
      const olderRate = r.trend_older_qty / trendHalfWeeks;
      const trendWeightedRate = 0.6 * recentRate + 0.4 * olderRate;
      return {
        item_name: r.name,
        predicted_qty: Math.round(trendWeightedRate * weeks),
        previous_period_qty: r.previous_qty,
        current_period_qty: r.current_qty
      };
    });
    res.json({ items, weeks });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   INVOICES (Goods Received Notes)
   Pending vs Received is purely POSTDATE: NULL = pending, not-null = received.
   Uses the existing GOODS_RECEIVED_NOTES table (already created and synced).

   NOTE: Cost Price is computed here as NET_VALUE / QTY. Retail Price
   (PRICEID 1) and Online Price (PRICEID 3) come from VESTOCKPRICES via
   the sync in test_oracle.py. Pack Size and VAT code (VATID) come from
   VESUPPSTOCK, matched on both STOCKID and SUPPID since they can differ
   by supplier for the same stock item.

   MARGIN CHECK: each line's Department + minimum margin come from a new
   MIN_MARGIN_PCT column on VEDEPTS (department is looked up from
   GOODS_RECEIVED_NOTES.STOCKID -> VESTOCK.DEPTID -> VEDEPTS). Run this
   once against Oracle before using the margin features below:

     ALTER TABLE VEDEPTS ADD (MIN_MARGIN_PCT NUMBER DEFAULT 38);
     UPDATE VEDEPTS SET MIN_MARGIN_PCT = 38 WHERE MIN_MARGIN_PCT IS NULL;
     COMMIT;

   That seeds every department at a 38% minimum margin; the "Edit Minimum
   Margins" button in the Invoices screen (GET/PUT /api/departments/margins
   below) lets staff change any department's threshold afterwards. The
   frontend computes each line's actual margin as
   (Retail Price − Cost Price) / Retail Price × 100 and flags it red when
   it's below its department's MIN_MARGIN_PCT.
   --------------------------------------------------------- */

// ---- Notes list: one row per note (grouped by supplier + reference), pending or received ----
app.get('/api/invoices/notes', async (req, res) => {
  const status = req.query.status === 'received' ? 'received' : 'pending';
  const postDateClause = status === 'pending' ? 'POSTDATE IS NULL' : 'POSTDATE IS NOT NULL';
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT SUPPID, RECNOTEID, RECNOTEREF, SUPPLIER_NAME, RECDATE, POSTDATE,
              COUNT(*) AS ITEM_COUNT, SUM(NET_VALUE) AS TOTAL_NET, SUM(VAT_VALUE) AS TOTAL_VAT
       FROM GOODS_RECEIVED_NOTES
       WHERE ${postDateClause}
       GROUP BY SUPPID, RECNOTEID, RECNOTEREF, SUPPLIER_NAME, RECDATE, POSTDATE
       ORDER BY RECDATE DESC`
    ));
    res.json({ notes: lower(result.rows), status });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Note detail: line items for one note ----
// Joins GOODS_RECEIVED_NOTES -> VESTOCK -> VEDEPTS to also bring back which
// department each line belongs to and that department's minimum margin, so
// the frontend can flag under-margin lines without a separate round trip.
app.get('/api/invoices/notes/:suppid/:recnoteid/items', async (req, res) => {
  const { suppid, recnoteid } = req.params;
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT g.STOCKID, g.STOCK_NAME, g.QTY, g.NET_VALUE, g.VAT_VALUE, g.RETAIL_PRICE, g.ONLINE_PRICE,
              g.PACK_SIZE, g.VATID, d.NAME AS DEPARTMENT_NAME, d.MIN_MARGIN_PCT AS DEPT_MIN_MARGIN_PCT,
              (SELECT MAX(ss.CATNO) FROM SUPPLIER_STOCK ss
                WHERE ss.STOCKID = g.STOCKID AND ss.SUPPID = g.SUPPID) AS CATNO,
              (SELECT LISTAGG(b.BARCODE, ', ') WITHIN GROUP (ORDER BY b.BARCODE)
                 FROM VEBARCODES b WHERE b.STOCKID = g.STOCKID) AS BARCODE
       FROM GOODS_RECEIVED_NOTES g
       LEFT JOIN VESTOCK s ON s.STOCKID = g.STOCKID
       LEFT JOIN VEDEPTS d ON d.DEPTID = s.DEPTID
       WHERE g.SUPPID = :suppid AND g.RECNOTEID = :recnoteid
       ORDER BY g.STOCK_NAME`,
      { suppid, recnoteid }
    ));
    const items = lower(result.rows).map(r => ({
      stockid: r.stockid,
      stock_name: r.stock_name,
      qty: r.qty,
      net_value: r.net_value,
      vat_value: r.vat_value,
      cost_price: (r.qty && r.qty !== 0) ? r.net_value / r.qty : null,
      retail_price: r.retail_price,
      online_price: r.online_price,
      pack_size: r.pack_size,
      vatid: r.vatid,
      catno: r.catno || '',
      barcode: r.barcode || '',
      department_name: r.department_name || 'Other',
      min_margin_pct: r.dept_min_margin_pct !== null && r.dept_min_margin_pct !== undefined
        ? Number(r.dept_min_margin_pct) : 38
    }));
    res.json({ items });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   DEPARTMENT MINIMUM MARGINS
   Backs the "Edit Minimum Margins" panel inside Invoices. Reads/writes
   VEDEPTS.MIN_MARGIN_PCT directly (see the ALTER TABLE note above) —
   every department shares the same table Invoices uses to flag lines.
   --------------------------------------------------------- */
app.get('/api/departments/margins', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT DEPTID, NAME, NVL(MIN_MARGIN_PCT, 38) AS MIN_MARGIN_PCT FROM VEDEPTS ORDER BY NAME`
    ));
    res.json({ departments: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.put('/api/departments/margins', async (req, res) => {
  const { departments } = req.body || {};
  if (!Array.isArray(departments) || departments.length === 0) {
    return res.status(400).json({ error: 'departments array is required' });
  }
  try {
    await withConnection(async conn => {
      for (const d of departments) {
        const margin = Number(d.min_margin_pct);
        if (d.deptid === undefined || d.deptid === null || isNaN(margin)) continue;
        await conn.execute(
          `UPDATE VEDEPTS SET MIN_MARGIN_PCT = :margin WHERE DEPTID = :deptid`,
          { margin, deptid: d.deptid },
          { autoCommit: true }
        );
      }
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   AUTOMATED INVOICE CHECK — extracts product lines from photos of a
   physical invoice using Google's Gemini API (vision), instead of the
   old in-browser Tesseract OCR + regex guessing (which struggled on
   real-world creased/annotated photos).
   Requires a GEMINI_API_KEY env var — get a free key at
   https://aistudio.google.com/apikey (free tier: no card required,
   rate-limited per minute/day; see Google's docs for current limits).
   Accepts one or more images (multiple images = multiple pages of the
   SAME invoice) as { images: [{ mimeType, data (base64) }, ...] } and
   returns { items: [{ product_name, qty, unit_price, net_value }, ...] }.
   --------------------------------------------------------- */
app.post('/api/invoices/ocr-extract', async (req, res) => {
  const { images } = req.body || {};
  if (!Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: 'Send at least one image' });
  }
  if (!process.env.GEMINI_API_KEY) {
    return res.status(500).json({ error: 'GEMINI_API_KEY is not configured on the server' });
  }
  try {
    const parts = [
      {
        text: 'You are reading one or more photos of the SAME physical supplier document ' +
          '(multiple photos = multiple pages of one document). It may be a formal printed invoice ' +
          'with a QTY column and a pack notation like "Cs1x6" in the product description, OR a ' +
          'handwritten/printed pick list where the case size is embedded directly in the product ' +
          'name (e.g. "Haribo x30 Happy Cherries" means 30 units per case, or "Coriander 20\'s" means ' +
          '20 units per case) and the quantity ordered is a handwritten number/tally mark to the left ' +
          'of each line. Handle both formats. ' +
          'Extract every product line item across all the images and return ONLY a JSON array (no ' +
          'markdown, no code fences, no commentary) where each item is: {"product_name": string, ' +
          '"case_qty": number, "units_per_case": number, "qty": number, "case_price": number|null, ' +
          '"unit_price": number|null}. ' +
          '"case_qty" is the number of cases/cartons ordered — the printed QTY column value on a ' +
          'formal invoice, or the handwritten count to the left of the line on a pick list. ' +
          '"units_per_case" is the case/pack multiplier for that product — from notation like ' +
          '"Cs1x6", "1x6", "Case of 6", "Cs 12" in the description, an "x<number>" prefix directly in ' +
          'the product name on a pick list (e.g. "x30" means 30), or a "<number>\'s" suffix in the ' +
          'name (e.g. "20\'s" means 20); if truly no multiplier is shown anywhere, use 1. Read this ' +
          "multiplier carefully and independently for each line — do not reuse the previous line's value. " +
          '"qty" MUST equal case_qty × units_per_case — the total individual units received, which is ' +
          'what stock records track, NOT just the case count. ' +
          '"case_price" is the price printed per case/carton (the "Price" or "Net Price" column, or ' +
          'the price figure on a pick list row), if shown. ' +
          '"unit_price" MUST equal case_price ÷ units_per_case — the price per individual unit, so it ' +
          'is comparable to a per-unit stock cost, not a per-case price. ' +
          'Never pull qty or price from a product code or barcode digit. If a value isn\'t printed, ' +
          "isn't handwritten anywhere on the line, or is genuinely illegible, use null for it rather " +
          'than guessing — do not invent a plausible-looking number. Skip header/footer/bank-detail/' +
          'totals lines — only individual product rows.'
      },
      ...images.map(img => ({
        inline_data: {
          mime_type: (img && img.mimeType) || 'image/jpeg',
          data: (img && img.data) || ''
        }
      }))
    ];

    // Model list is env-configurable so a retired/over-quota model can be
    // swapped without a code change. Comma-separated, tried in order.
    // e.g. GEMINI_MODELS=gemini-3.5-flash,gemini-3.5-flash-lite
    // Free-tier quota is tracked PER MODEL, so falling through to a second
    // model gives extra daily requests. Check
    // https://ai.google.dev/gemini-api/docs/models for current model names.
    const GEMINI_MODELS = (process.env.GEMINI_MODELS || 'gemini-3.5-flash')
      .split(',').map(m => m.trim()).filter(Boolean);
    const geminiBody = JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json' }
    });

    // 503 (model overloaded): retry the same model with short backoff.
    // 429 (quota): a per-DAY quota will not clear by waiting 40s, so move on
    // to the next model in the list instead of retrying. Anything else
    // (400/404 etc.) will not be fixed by retrying, so fail straight away.
    let geminiRes, quotaHit = false, lastStatus = 0;
    modelLoop:
    for (const model of GEMINI_MODELS) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`;
      for (let attempt = 1; attempt <= 3; attempt++) {
        geminiRes = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: geminiBody
        });
        if (geminiRes.ok) break modelLoop;
        const errText = await geminiRes.text();
        lastStatus = geminiRes.status;
        console.error(`Gemini API error (${model}, attempt ${attempt}/3):`, geminiRes.status, errText);
        if (geminiRes.status === 429) { quotaHit = true; continue modelLoop; }
        if (geminiRes.status !== 503 || attempt === 3) {
          if (geminiRes.status === 503) continue modelLoop;
          return res.status(502).json({ error: 'Gemini API request failed (' + geminiRes.status + ')' });
        }
        await new Promise(r => setTimeout(r, attempt * 3000)); // 3s, then 6s
      }
    }
    if (!geminiRes || !geminiRes.ok) {
      if (quotaHit) {
        return res.status(429).json({ error: 'Invoice reading is temporarily unavailable: the Gemini API daily quota has been used up. Try again tomorrow or ask an admin to enable billing on the Gemini API key.' });
      }
      return res.status(502).json({ error: 'Gemini API request failed (' + lastStatus + ')' });
    }
    const geminiData = await geminiRes.json();
    const rawText = (geminiData?.candidates?.[0]?.content?.parts || [])
      .map(p => p.text || '')
      .join('');
    let items;
    try {
      items = JSON.parse(rawText);
    } catch (e) {
      // Fallback in case the model wrapped the JSON in code fences anyway
      const cleaned = rawText.replace(/```json|```/g, '').trim();
      items = JSON.parse(cleaned);
    }
    if (!Array.isArray(items)) items = [];
    res.json({ items });
  } catch (e) {
    console.error('invoice ocr-extract error', e);
    res.status(500).json({ error: e.message });
  }
});

/* ---------------------------------------------------------
   CREATE INVOICE — a third Invoices category alongside Pending/Received.
   Staff upload a PDF of a real invoice, it's OCR'd (reuses ocr-extract
   above — Gemini accepts a PDF directly via inline_data, same as an
   image, so no separate extraction path is needed), each line is
   auto-matched to a real product where possible, quantities are entered
   by hand (deliberately left blank — OCR quantities are not trustworthy
   enough to pre-fill, especially for by-weight items), and finally each
   line is priced: previous cost/selling price come from THIS SAME
   SUPPLIER's most recent past goods-received line for that product
   (different suppliers charge different prices for the same item, so a
   global "last price" would be misleading) — see PREVIOUS_COST_PRICE /
   PREVIOUS_SELLING_PRICE below. Margin compares the NEW cost being
   entered against the EXISTING selling price, i.e. "if we don't change
   what we charge, does this new cost still clear our margin target?" —
   flagged red client-side using the same VEDEPTS.MIN_MARGIN_PCT
   threshold as the Pending/Received margin check.

   Requires CREATED_INVOICES and CREATED_INVOICE_ITEMS — see
   created_invoices_schema.sql.
   --------------------------------------------------------- */

// ---- List / create draft invoices ----
app.get('/api/invoices/created', async (req, res) => {
  try {
    // FIX: was a per-row correlated subquery with no cap, so the list got
    // slower as invoices piled up over time. Rewritten as a single join+group
    // by, plus a 200-row cap — plenty for browsing recent invoices, and this
    // is a list screen, not the system of record (old invoices aren't lost,
    // just not shown here past 200). Bump the number, or ask for pagination
    // instead, if 200 turns out to be too few in practice.
    const result = await withConnection(conn => conn.execute(
      `SELECT h.INVOICE_ID, h.SUPPID, h.SUPPLIER_NAME, h.REFERENCE, h.STATUS, h.CREATED_BY, h.CREATED_AT,
              NVL(c.ITEM_COUNT, 0) AS ITEM_COUNT
       FROM CREATED_INVOICES h
       LEFT JOIN (
         SELECT INVOICE_ID, COUNT(*) AS ITEM_COUNT
         FROM CREATED_INVOICE_ITEMS
         GROUP BY INVOICE_ID
       ) c ON c.INVOICE_ID = h.INVOICE_ID
       ORDER BY h.CREATED_AT DESC
       FETCH FIRST 200 ROWS ONLY`
    ));
    res.json({ invoices: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/invoices/created', async (req, res) => {
  const { suppid, supplier_name, reference, created_by } = req.body || {};
  if (!suppid || !supplier_name) {
    return res.status(400).json({ error: 'suppid and supplier_name are required — pick a supplier first' });
  }
  try {
    const invoiceId = await withConnection(async conn => {
      const result = await conn.execute(
        `INSERT INTO CREATED_INVOICES (SUPPID, SUPPLIER_NAME, REFERENCE, CREATED_BY)
         VALUES (:suppid, :supplierName, :reference, :createdBy)
         RETURNING INVOICE_ID INTO :new_id`,
        {
          suppid, supplierName: supplier_name, reference: reference || null, createdBy: created_by || null,
          new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        },
        { autoCommit: true }
      );
      return result.outBinds.new_id[0];
    });
    res.json({ ok: true, invoice_id: invoiceId });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.put('/api/invoices/created/:id', async (req, res) => {
  const { status, supplier_name, reference } = req.body || {};
  try {
    await withConnection(conn => conn.execute(
      `UPDATE CREATED_INVOICES SET
         STATUS = NVL(:status, STATUS),
         SUPPLIER_NAME = NVL(:supplierName, SUPPLIER_NAME),
         REFERENCE = NVL(:reference, REFERENCE),
         UPDATED_AT = SYSTIMESTAMP
       WHERE INVOICE_ID = :id`,
      { status: status || null, supplierName: supplier_name || null, reference: reference || null, id: req.params.id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.delete('/api/invoices/created/:id', async (req, res) => {
  try {
    await withConnection(async conn => {
      await conn.execute(`DELETE FROM CREATED_INVOICE_ITEMS WHERE INVOICE_ID = :id`, { id: req.params.id });
      await conn.execute(`DELETE FROM CREATED_INVOICES WHERE INVOICE_ID = :id`, { id: req.params.id });
      await conn.commit();
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Detail: header + items, enriched with this-supplier's previous cost/selling
//      price, live margin inputs, department + min margin, and barcode ----
app.get('/api/invoices/created/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const data = await withConnection(async conn => {
      const headerResult = await conn.execute(
        `SELECT INVOICE_ID, SUPPID, SUPPLIER_NAME, REFERENCE, STATUS, CREATED_BY, CREATED_AT
         FROM CREATED_INVOICES WHERE INVOICE_ID = :id`,
        { id }
      );
      const header = lower(headerResult.rows)[0];
      if (!header) return null;
      // PREVIOUS_COST_PRICE and PACK_SIZE_PREVIOUS come from SUPPLIER_STOCK for
      // THIS SAME SUPPLIER (ss.SUPPID = header.suppid) — that table holds one
      // row per stockid+supplier, so this is "what we have on file for this
      // exact supplier's cost and pack size", not a guess from whoever last
      // happened to deliver it.
      // RETAIL_PRICE defaults from STOCK_PRICES (PRICEID = 1 = Retail) via
      // sp.PRICE_NET the first time this item is loaded — staff can still
      // override it, and once i.RETAIL_PRICE has been saved (non-null) that
      // saved value always wins over the live Vector price.
      const itemsResult = await conn.execute(
        `SELECT i.ITEM_ID, i.OCR_PRODUCT_NAME, i.STOCKID, i.MATCHED_NAME, i.LINE_ORDER,
                i.QTY_BOX, i.QTY_PER_BOX, i.BOX_PRICE, NVL(i.RETAIL_PRICE, sp.PRICE_NET) AS RETAIL_PRICE,
                ss.COST_NET AS PREVIOUS_COST_PRICE, ss.PACKSIZE AS PACK_SIZE_PREVIOUS,
                (SELECT LISTAGG(b.BARCODE, ', ') WITHIN GROUP (ORDER BY b.BARCODE)
                 FROM VEBARCODES b WHERE b.STOCKID = i.STOCKID) AS BARCODE,
                d.NAME AS DEPARTMENT_NAME, NVL(d.MIN_MARGIN_PCT, 38) AS MIN_MARGIN_PCT
         FROM CREATED_INVOICE_ITEMS i
         LEFT JOIN VESTOCK s ON s.STOCKID = i.STOCKID
         LEFT JOIN VEDEPTS d ON d.DEPTID = s.DEPTID
         LEFT JOIN SUPPLIER_STOCK ss ON ss.STOCKID = i.STOCKID AND ss.SUPPID = :suppid
         LEFT JOIN STOCK_PRICES sp ON sp.STOCKID = i.STOCKID AND sp.PRICEID = 1
         WHERE i.INVOICE_ID = :id
         ORDER BY i.LINE_ORDER`,
        { id, suppid: header.suppid }
      );
      const items = lower(itemsResult.rows).map(r => ({
        item_id: r.item_id,
        ocr_product_name: r.ocr_product_name,
        stockid: r.stockid,
        matched_name: r.matched_name,
        qty_box: r.qty_box,
        qty_per_box: r.qty_per_box,
        box_price: r.box_price,
        retail_price: r.retail_price,
        previous_cost_price: r.previous_cost_price,
        pack_size_previous: r.pack_size_previous,
        barcode: r.barcode || '',
        department_name: r.department_name || 'Other',
        min_margin_pct: r.min_margin_pct !== null && r.min_margin_pct !== undefined ? Number(r.min_margin_pct) : 38
      }));
      return { header, items };
    });
    if (!data) return res.status(404).json({ error: 'Invoice not found' });
    res.json(data);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Replace the full item list — used after OCR+matching, again after
//      quantities are entered, and again after prices are edited. Simplest
//      safe approach for a list that can grow/shrink as unmatched lines get
//      resolved via search: delete and reinsert rather than diff/upsert. ----
app.put('/api/invoices/created/:id/items', async (req, res) => {
  const { id } = req.params;
  const { items } = req.body || {};
  if (!Array.isArray(items)) return res.status(400).json({ error: 'items array is required' });
  try {
    await withConnection(async conn => {
      await conn.execute(`DELETE FROM CREATED_INVOICE_ITEMS WHERE INVOICE_ID = :id`, { id });
      if (items.length > 0) {
        const num = v => (v === undefined || v === null || v === '') ? null : v;
        const binds = items.map((it, i) => ({
          id,
          ocrName: it.ocr_product_name || null,
          stockid: it.stockid || null,
          matchedName: it.matched_name || null,
          qtyBox: num(it.qty_box),
          qtyPerBox: num(it.qty_per_box),
          boxPrice: num(it.box_price),
          retailPrice: num(it.retail_price),
          lineOrder: i + 1
        }));
        // FIX: this used to loop conn.execute() once per line — a 30-line
        // invoice meant 30 separate round-trips to Oracle on every autosave.
        // executeMany() sends the whole batch as ONE round-trip, same fix
        // already used above for the Wholesale "Block" button.
        await conn.executeMany(
          `INSERT INTO CREATED_INVOICE_ITEMS
             (INVOICE_ID, OCR_PRODUCT_NAME, STOCKID, MATCHED_NAME, QTY_BOX, QTY_PER_BOX, BOX_PRICE, RETAIL_PRICE, LINE_ORDER)
           VALUES (:id, :ocrName, :stockid, :matchedName, :qtyBox, :qtyPerBox, :boxPrice, :retailPrice, :lineOrder)`,
          binds
        );
      }
      await conn.execute(`UPDATE CREATED_INVOICES SET UPDATED_AT = SYSTIMESTAMP WHERE INVOICE_ID = :id`, { id });
      await conn.commit();
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Batch-match OCR product names to real products via VESTOCK.NOTES —
//      no more fuzzy guessing. Staff maintain NOTES as a comma-separated
//      list of that product's known invoice names across suppliers (e.g.
//      "Coke Can 330ml, CocaCola 330ml, Coca-Cola Can"), so a match here
//      means the invoice name matches one of those exactly — not a
//      best-effort word overlap. Whitespace around commas and case are
//      both ignored, but each comma-separated piece must match in full;
//      a name that's merely a substring of one alias no longer counts
//      (that was the old fuzzy behaviour, which is exactly what "no more
//      guessing" was about). Anything with no NOTES match comes back
//      unmatched for manual search — same red-flag-and-search flow as
//      before, just without ever silently guessing wrong. ----
app.post('/api/invoices/match-items', async (req, res) => {
  const { names } = req.body || {};
  if (!Array.isArray(names) || names.length === 0) return res.json({ matches: [] });
  try {
    const matches = await withConnection(async conn => {
      const out = [];
      for (const rawName of names) {
        const q = (rawName || '').trim();
        if (!q) { out.push({ query: rawName, stockid: null, item_name: null, matched_via: null }); continue; }

        // Normalise NOTES to ",alias1,alias2,alias3," (no stray whitespace around
        // commas) and check whether ",THIS NAME," appears as a whole segment —
        // that's what makes this an exact-segment match rather than a substring
        // match that could accidentally hit part of a different alias.
        // FETCH FIRST 2: if more than one product shares the same alias, treat
        // it as ambiguous/unmatched rather than silently picking one at random.
        const notesResult = await conn.execute(
          `SELECT STOCKID, NAME FROM VESTOCK
           WHERE NOTES IS NOT NULL
             AND UPPER(',' || REGEXP_REPLACE(TRIM(NOTES), '\\s*,\\s*', ',') || ',')
                 LIKE '%,' || UPPER(TRIM(:q)) || ',%'
           FETCH FIRST 2 ROWS ONLY`,
          { q }
        );
        const notesMatches = lower(notesResult.rows);
        out.push(notesMatches.length === 1
          ? { query: rawName, stockid: notesMatches[0].stockid, item_name: notesMatches[0].name, matched_via: 'notes_exact' }
          : { query: rawName, stockid: null, item_name: null, matched_via: null });
      }
      return out;
    });
    res.json({ matches });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
 
/* ---------------------------------------------------------
   SUPPLIER FILE CHECK — SAVED STATE
   Backs the Save / reopen / Refresh buttons on the Received-note
   "Supplier Check" screen (Automated Check -> CSV / Excel). One saved
   check per note (SUPPID + RECNOTEID); the whole screen state (parsed
   invoice lines, tick/cross decisions, edited prices, manual entries) is
   stored as JSON. Table is created automatically on boot by
   ensureInvoiceSupplierChecksTable:
     CREATE TABLE INVOICE_SUPPLIER_CHECKS (
       SUPPID NUMBER NOT NULL, RECNOTEID VARCHAR2(200) NOT NULL,
       STATE_JSON CLOB NOT NULL, UPDATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP,
       UPDATED_BY VARCHAR2(200), PRIMARY KEY (SUPPID, RECNOTEID))
   --------------------------------------------------------- */
async function ensureInvoiceSupplierChecksTable() {
  await withConnection(async conn => {
    try {
      await conn.execute(
        `CREATE TABLE INVOICE_SUPPLIER_CHECKS (
           SUPPID      NUMBER NOT NULL,
           RECNOTEID   VARCHAR2(200) NOT NULL,
           STATE_JSON  CLOB NOT NULL,
           UPDATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP,
           UPDATED_BY  VARCHAR2(200),
           CONSTRAINT INVOICE_SUPPLIER_CHECKS_PK PRIMARY KEY (SUPPID, RECNOTEID)
         )`, {}, { autoCommit: true });
      console.log('[supplier-check] table created');
    } catch (e) {
      if (e.errorNum !== 955) console.error('[supplier-check] schema error:', e.message);
    }
  });
}

app.get('/api/invoices/supplier-check/:suppid/:recnoteid', async (req, res) => {
  try {
    const row = await withConnection(async conn => {
      const r = await conn.execute(
        `SELECT STATE_JSON, UPDATED_AT, UPDATED_BY FROM INVOICE_SUPPLIER_CHECKS
         WHERE SUPPID = :suppid AND RECNOTEID = :recnoteid`,
        { suppid: req.params.suppid, recnoteid: String(req.params.recnoteid) }
      );
      return lower(r.rows)[0] || null;
    });
    if (!row) return res.json({ saved: false });
    const json = await clobToString(row.state_json);
    res.json({ saved: true, state: JSON.parse(json), updated_at: row.updated_at, updated_by: row.updated_by });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.put('/api/invoices/supplier-check/:suppid/:recnoteid', async (req, res) => {
  const { state, updated_by } = req.body || {};
  if (!state || typeof state !== 'object') return res.status(400).json({ error: 'state is required' });
  try {
    await withConnection(conn => conn.execute(
      `MERGE INTO INVOICE_SUPPLIER_CHECKS t
       USING (SELECT :suppid AS SUPPID, :recnoteid AS RECNOTEID FROM DUAL) s
       ON (t.SUPPID = s.SUPPID AND t.RECNOTEID = s.RECNOTEID)
       WHEN MATCHED THEN UPDATE SET t.STATE_JSON = :json, t.UPDATED_AT = SYSTIMESTAMP, t.UPDATED_BY = :by
       WHEN NOT MATCHED THEN INSERT (SUPPID, RECNOTEID, STATE_JSON, UPDATED_BY)
         VALUES (:suppid, :recnoteid, :json, :by)`,
      {
        suppid: req.params.suppid, recnoteid: String(req.params.recnoteid),
        json: { val: JSON.stringify(state), type: oracledb.CLOB },
        by: updated_by || null
      },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.delete('/api/invoices/supplier-check/:suppid/:recnoteid', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM INVOICE_SUPPLIER_CHECKS WHERE SUPPID = :suppid AND RECNOTEID = :recnoteid`,
      { suppid: req.params.suppid, recnoteid: String(req.params.recnoteid) }, { autoCommit: true }));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   NEW ITEMS (Invoices > New Items) — saved lists + send to Vector.
   Each list is a named bundle of brand-new products (not yet in Vector).
   "Update" validates every item against the live Vector-synced data,
   builds ONE CSV in a fixed column order and queues it as IMPORT_TYPE
   'NEWITEM' through the same VECTOR_IMPORT_QUEUE the other imports use,
   so the till's poller + watcher pick it up exactly like Create Invoice.

   NEWITEM CSV COLUMN ORDER (this is what File Import Settings must be
   set to on the till, for this import only — columns 1-7 are identical
   to the existing RETAIL/WHOLESALE layout, so nothing existing moves):
     1 Stock Description   2 Pack Size      3 Cost Price (NET)
     4 Retail Price (inc VAT)  5 EAN Barcode   6 Department Name
     7 Supplier Name       8 Catalogue No.  9 Size    10 VAT Rate
     End Field or Column = 11
   Requires NEW_ITEM_LISTS (created automatically on boot).
   --------------------------------------------------------- */
const NEW_ITEM_IMPORT_FILE_NAME = 'hallan_new_items_import.csv'; // fixed name — the till's watcher looks for this exact filename
const NEW_ITEM_STANDARD_VAT = 0.20;
const NEW_ITEM_VAT_NAMES = ['Zero Rate', 'Standard Rate'];

async function ensureNewItemListsTable() {
  await withConnection(async conn => {
    try {
      await conn.execute(
        `CREATE TABLE NEW_ITEM_LISTS (
           LIST_ID     NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
           LIST_NAME   VARCHAR2(200) NOT NULL,
           ITEMS_JSON  CLOB,
           ITEM_COUNT  NUMBER DEFAULT 0 NOT NULL,
           STATUS      VARCHAR2(20) DEFAULT 'OPEN' NOT NULL,
           QUEUE_ID    NUMBER,
           SENT_AT     TIMESTAMP,
           CREATED_BY  VARCHAR2(200),
           UPDATED_BY  VARCHAR2(200),
           CREATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP,
           UPDATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP
         )`, {}, { autoCommit: true });
      console.log('[new-items] table created');
    } catch (e) {
      if (e.errorNum !== 955) console.error('[new-items] schema error:', e.message);
    }
  });
}

function newItemText(v, max) {
  return String(v === undefined || v === null ? '' : v).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
function newItemNum(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function newItemCleanItems(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 500).map((r, i) => {
    r = r || {};
    return {
      uid: newItemText(r.uid, 40) || ('n' + i),
      description: newItemText(r.description, 200),
      barcode: newItemText(r.barcode, 30).replace(/\s+/g, ''),
      size: newItemText(r.size, 50),
      department: newItemText(r.department, 200),
      vat: newItemText(r.vat, 20),
      supplier: newItemText(r.supplier, 200),
      catalogue_no: newItemText(r.catalogue_no, 60),
      pack_size: newItemNum(r.pack_size),
      cost_net: newItemNum(r.cost_net),
      retail_inc: newItemNum(r.retail_inc),
      margin: newItemNum(r.margin),
      markup: newItemNum(r.markup),
      quantity: newItemNum(r.quantity),
      driver: ['retail', 'margin', 'markup'].includes(r.driver) ? r.driver : 'retail'
    };
  });
}
function newItemMoney(n) {
  const r2 = Math.round(n * 100) / 100;
  return Math.abs(r2 - n) < 1e-9 ? r2.toFixed(2) : String(Number(n.toFixed(4)));
}
function newItemInClause(prefix, values, binds) {
  return values.map((v, i) => { binds[prefix + i] = v; return ':' + prefix + i; }).join(',');
}

app.get('/api/invoices/new-item-lists', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT LIST_ID, LIST_NAME, ITEM_COUNT, STATUS, SENT_AT, UPDATED_AT, UPDATED_BY
       FROM NEW_ITEM_LISTS ORDER BY UPDATED_AT DESC FETCH FIRST 200 ROWS ONLY`));
    res.json({ lists: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.get('/api/invoices/new-item-lists/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'valid list id is required' });
  try {
    const row = await withConnection(async conn => {
      const r = await conn.execute(
        `SELECT LIST_ID, LIST_NAME, ITEMS_JSON, STATUS, SENT_AT, UPDATED_AT FROM NEW_ITEM_LISTS WHERE LIST_ID = :id`, { id });
      return lower(r.rows)[0] || null;
    });
    if (!row) return res.status(404).json({ error: 'List not found' });
    const json = row.items_json ? await clobToString(row.items_json) : '[]';
    let items = [];
    try { items = JSON.parse(json || '[]'); } catch (e) { items = []; }
    res.json({ list_id: row.list_id, list_name: row.list_name, status: row.status, sent_at: row.sent_at, updated_at: row.updated_at, items });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/invoices/new-item-lists', async (req, res) => {
  const name = newItemText((req.body || {}).name, 200);
  if (!name) return res.status(400).json({ error: 'A list name is required' });
  const items = newItemCleanItems((req.body || {}).items);
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    const id = await withConnection(async conn => {
      const r = await conn.execute(
        `INSERT INTO NEW_ITEM_LISTS (LIST_NAME, ITEMS_JSON, ITEM_COUNT, CREATED_BY, UPDATED_BY)
         VALUES (:name, :json, :cnt, :by, :by)
         RETURNING LIST_ID INTO :id`,
        { name, json: { val: JSON.stringify(items), type: oracledb.CLOB }, cnt: items.length, by,
          id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
        { autoCommit: true });
      return r.outBinds.id[0];
    });
    res.json({ ok: true, list_id: id, item_count: items.length });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.put('/api/invoices/new-item-lists/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'valid list id is required' });
  const name = newItemText((req.body || {}).name, 200);
  if (!name) return res.status(400).json({ error: 'A list name is required' });
  const items = newItemCleanItems((req.body || {}).items);
  const by = (req.portalUser && req.portalUser.name) || null;
  try {
    const result = await withConnection(conn => conn.execute(
      `UPDATE NEW_ITEM_LISTS SET LIST_NAME = :name, ITEMS_JSON = :json, ITEM_COUNT = :cnt,
              UPDATED_BY = :by, UPDATED_AT = SYSTIMESTAMP WHERE LIST_ID = :id`,
      { name, json: { val: JSON.stringify(items), type: oracledb.CLOB }, cnt: items.length, by, id },
      { autoCommit: true }));
    if (!result.rowsAffected) return res.status(404).json({ error: 'List not found' });
    res.json({ ok: true, item_count: items.length });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Validates the SAVED list, builds the NEWITEM CSV and queues it. Always
// re-reads the list from the database (never trusts the browser's copy), and
// checks department / supplier names against the real Vector-synced tables so
// a typo can't silently create a stray department or supplier on import.
app.post('/api/invoices/new-item-lists/:id/send', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'valid list id is required' });
  const force = !!(req.body && req.body.force);
  try {
    const row = await withConnection(async conn => {
      const r = await conn.execute(
        `SELECT LIST_NAME, ITEMS_JSON, STATUS, SENT_AT FROM NEW_ITEM_LISTS WHERE LIST_ID = :id`, { id });
      return lower(r.rows)[0] || null;
    });
    if (!row) return res.status(404).json({ error: 'List not found' });
    if (row.status === 'SENT' && !force) {
      return res.status(409).json({ error: 'This list has already been sent to Vector', already_sent: true, sent_at: row.sent_at });
    }
    let items = [];
    try { items = newItemCleanItems(JSON.parse(await clobToString(row.items_json) || '[]')); } catch (e) { items = []; }
    if (items.length === 0) return res.status(400).json({ error: 'The list has no items' });

    const [deptRows, suppRows] = await withConnection(async conn => {
      const d = await conn.execute(`SELECT NAME FROM VEDEPTS`);
      const s = await conn.execute(`SELECT NAME FROM SUPPLIERS`);
      return [d, s];
    });
    const deptMap = new Map(lower(deptRows.rows).map(d => [String(d.name).trim().toUpperCase(), String(d.name).trim()]));
    const suppMap = new Map(lower(suppRows.rows).map(s => [String(s.name).trim().toUpperCase(), String(s.name).trim()]));

    // Barcodes / names that already exist in Vector (as last synced to Oracle)
    const barcodes = [...new Set(items.map(i => i.barcode).filter(Boolean))];
    const names = [...new Set(items.map(i => i.description.toUpperCase()).filter(Boolean))];
    const existingBarcodes = new Set();
    const existingNames = new Set();
    await withConnection(async conn => {
      for (let i = 0; i < barcodes.length; i += 500) {
        const binds = {};
        const r = await conn.execute(`SELECT BARCODE FROM VEBARCODES WHERE BARCODE IN (${newItemInClause('b', barcodes.slice(i, i + 500), binds)})`, binds);
        lower(r.rows).forEach(x => existingBarcodes.add(String(x.barcode)));
      }
      for (let i = 0; i < names.length; i += 500) {
        const binds = {};
        const r = await conn.execute(`SELECT UPPER(TRIM(NAME)) AS NKEY FROM VESTOCK WHERE UPPER(TRIM(NAME)) IN (${newItemInClause('n', names.slice(i, i + 500), binds)})`, binds);
        lower(r.rows).forEach(x => existingNames.add(String(x.nkey)));
      }
    });

    const seenBarcodes = new Map();
    const seenNames = new Map();
    const problems = [];
    const csvRows = [];
    items.forEach((it, idx) => {
      const msgs = [];
      if (!it.description) msgs.push('Description is required');
      if (!it.barcode) msgs.push('Barcode is required');
      else if (!/^\d{4,14}$/.test(it.barcode)) msgs.push('Barcode must be digits only (4-14 digits)');
      const dept = deptMap.get(it.department.toUpperCase());
      if (!it.department) msgs.push('Department is required');
      else if (!dept) msgs.push('Department "' + it.department + '" does not exist in Vector — pick one from the list');
      const supp = suppMap.get(it.supplier.toUpperCase());
      if (!it.supplier) msgs.push('Supplier is required');
      else if (!supp) msgs.push('Supplier "' + it.supplier + '" does not exist in Vector — pick one from the list');
      if (!NEW_ITEM_VAT_NAMES.includes(it.vat)) msgs.push('VAT Rate must be Zero Rate or Standard Rate');
      if (!(it.pack_size > 0)) msgs.push('Pack Size must be more than 0');
      if (it.cost_net === null || it.cost_net < 0) msgs.push('Item Cost NET is required');
      if (it.retail_inc === null || !(it.retail_inc > 0)) msgs.push('Retail Price inc VAT is required');
      if (it.barcode) {
        if (existingBarcodes.has(it.barcode)) msgs.push('Barcode ' + it.barcode + ' already exists in Vector');
        if (seenBarcodes.has(it.barcode)) msgs.push('Barcode ' + it.barcode + ' is used again on row ' + seenBarcodes.get(it.barcode));
        else seenBarcodes.set(it.barcode, idx + 1);
      }
      if (it.description) {
        const nk = it.description.toUpperCase();
        if (existingNames.has(nk)) msgs.push('An item called "' + it.description + '" already exists in Vector');
        if (seenNames.has(nk)) msgs.push('Same description as row ' + seenNames.get(nk));
        else seenNames.set(nk, idx + 1);
      }
      if (msgs.length) { problems.push({ row: idx + 1, uid: it.uid, name: it.description, messages: msgs }); return; }
      csvRows.push([
        it.description, String(Number(it.pack_size)), newItemMoney(it.cost_net), newItemMoney(it.retail_inc),
        it.barcode, dept, supp, it.catalogue_no, it.size, it.vat
      ]);
    });
    if (problems.length) {
      return res.status(422).json({ error: problems.length + ' item(s) need fixing before they can go to Vector', problems });
    }

    const headers = ['Stock Description', 'Pack Size', 'Cost Price', 'Retail Price', 'EAN Barcode', 'Department Name', 'Supplier Name', 'Catalogue No', 'Size', 'VAT Rate'];
    const csvText = [headers.join(',')].concat(csvRows.map(r => r.map(csvEscapeField).join(','))).join('\n');
    const by = (req.portalUser && req.portalUser.name) || null;
    const queueId = await withConnection(async conn => {
      const qid = await queueVectorImport(conn, { file_name: NEW_ITEM_IMPORT_FILE_NAME, csv_content: csvText, type: 'NEWITEM' });
      await conn.execute(
        `UPDATE NEW_ITEM_LISTS SET STATUS = 'SENT', QUEUE_ID = :qid, SENT_AT = SYSTIMESTAMP, UPDATED_BY = :by, UPDATED_AT = SYSTIMESTAMP WHERE LIST_ID = :id`,
        { qid, by, id }, { autoCommit: true });
      return qid;
    });
    res.json({ ok: true, queue_id: queueId, count: csvRows.length });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   RETAIL LISTS (Making List + Picking List workflow)
   Requires RETAIL_LISTS and RETAIL_LIST_ITEMS tables — see retail_schema.sql
   RETAIL_LIST_ITEMS now also needs a QTY_PICKED column — see the
   ALTER TABLE statement noted above this file.
   --------------------------------------------------------- */

// ---- Lists: list all (with item + fully-picked counts) ----
app.get('/api/retail/lists', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT l.LIST_ID, l.LIST_NAME, l.STATUS, l.CREATED_BY, l.PICKED_BY,
              l.STARTED_AT, l.FINALIZED_AT, l.PICK_STARTED_AT, l.CLOSED_AT,
              NVL(l.MAKING_SECONDS, 0) AS MAKING_SECONDS,
              NVL(l.PICKING_SECONDS, 0) AS PICKING_SECONDS,
              (SELECT COUNT(*) FROM RETAIL_LIST_ITEMS i WHERE i.LIST_ID = l.LIST_ID) AS ITEM_COUNT,
              (SELECT COUNT(*) FROM RETAIL_LIST_ITEMS i
                 WHERE i.LIST_ID = l.LIST_ID
                   AND NVL(i.QTY_PICKED, 0) >= i.QTY_ADDED) AS PICKED_COUNT,
              (SELECT COUNT(*) FROM RETAIL_LIST_ITEMS i
                 WHERE i.LIST_ID = l.LIST_ID
                   AND NVL(i.QTY_PICKED, 0) > 0
                   AND NVL(i.QTY_PICKED, 0) < i.QTY_ADDED) AS PARTIAL_COUNT
       FROM RETAIL_LISTS l
       ORDER BY l.STARTED_AT DESC`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Lists: create ----
app.post('/api/retail/lists', async (req, res) => {
  const { list_name, created_by } = req.body;
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO RETAIL_LISTS (LIST_NAME, CREATED_BY) VALUES (:list_name, :created_by)
       RETURNING LIST_ID INTO :new_id`,
      {
        list_name: (list_name && list_name.trim()) || 'Untitled List',
        created_by: (created_by && created_by.trim()) || null,
        new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
      },
      { autoCommit: true }
    ));
    res.json({ new_id: result.outBinds.new_id[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Lists: get one, with its items (now including QTY_PICKED) ----
app.get('/api/retail/lists/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const listRes = await withConnection(conn => conn.execute(
      `SELECT LIST_ID, LIST_NAME, STATUS, CREATED_BY, PICKED_BY,
              STARTED_AT, FINALIZED_AT, PICK_STARTED_AT, CLOSED_AT,
              NVL(MAKING_SECONDS, 0) AS MAKING_SECONDS,
              NVL(PICKING_SECONDS, 0) AS PICKING_SECONDS
       FROM RETAIL_LISTS WHERE LIST_ID = :id`, { id }
    ));
    const itemsRes = await withConnection(conn => conn.execute(
      `SELECT i.ITEM_ROW_ID, i.LIST_ID, i.ITEM_NAME, i.STOCKID, i.BARCODE, i.QTY_ADDED,
              NVL(i.QTY_PICKED, 0) AS QTY_PICKED, i.PICKED, i.ADDED_AT,
              s.QUANTITY AS STOCK_AVAILABLE,
              COALESCE(
                (SELECT LISTAGG(z.ZONE_NAME || ' / ' || sh.SHELF_NAME || ' / Row ' || a.ROW_NAME, '; ')
                        WITHIN GROUP (ORDER BY z.ZONE_NAME, sh.SHELF_NAME, a.ROW_NAME)
                 FROM LOCATION_ROW_ITEMS li
                 JOIN LOCATION_ROWS a ON a.ROW_ID = li.ROW_ID
                 JOIN LOCATION_SHELVES sh ON sh.SHELF_ID = a.SHELF_ID
                 JOIN LOCATION_ZONES z ON z.ZONE_ID = sh.ZONE_ID
                 WHERE li.STOCKID = i.STOCKID),
                (SELECT LISTAGG(z.ZONE_NAME || ' / ' || sh.SHELF_NAME || ' / Row ' || a.ROW_NAME, '; ')
                        WITHIN GROUP (ORDER BY z.ZONE_NAME, sh.SHELF_NAME, a.ROW_NAME)
                 FROM LOCATION_ROW_ITEMS li
                 JOIN LOCATION_ROWS a ON a.ROW_ID = li.ROW_ID
                 JOIN LOCATION_SHELVES sh ON sh.SHELF_ID = a.SHELF_ID
                 JOIN LOCATION_ZONES z ON z.ZONE_ID = sh.ZONE_ID
                 WHERE li.STOCKID IS NULL AND li.ITEM_NAME = i.ITEM_NAME)
              ) AS LOCATION
       FROM RETAIL_LIST_ITEMS i
       LEFT JOIN VESTOCK s ON s.STOCKID = i.STOCKID
       WHERE i.LIST_ID = :id ORDER BY i.ADDED_AT`, { id }
    ));
    res.json({ list: lower(listRes.rows)[0] || null, items: lower(itemsRes.rows) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- List items: add from a barcode scan — merges into an existing row if already on the list ----
app.post('/api/retail/lists/:id/items', async (req, res) => {
  const { id } = req.params;
  const { item_name, stockid, barcode, qty_added } = req.body;
  const qty = qty_added || 1;
  try {
    await withConnection(async conn => {
      const existing = await conn.execute(
        `SELECT ITEM_ROW_ID, QTY_ADDED FROM RETAIL_LIST_ITEMS
         WHERE LIST_ID = :id AND (BARCODE = :barcode OR ITEM_NAME = :item_name)`,
        { id, barcode: barcode || null, item_name }
      );
      const rows = lower(existing.rows);
      if (rows.length > 0) {
        await conn.execute(
          `UPDATE RETAIL_LIST_ITEMS SET QTY_ADDED = :qty WHERE ITEM_ROW_ID = :rid`,
          { qty: rows[0].qty_added + qty, rid: rows[0].item_row_id },
          { autoCommit: true }
        );
      } else {
        await conn.execute(
          `INSERT INTO RETAIL_LIST_ITEMS (LIST_ID, ITEM_NAME, STOCKID, BARCODE, QTY_ADDED, QTY_PICKED)
           VALUES (:id, :item_name, :stockid, :barcode, :qty, 0)`,
          { id, item_name, stockid: stockid || null, barcode: barcode || null, qty },
          { autoCommit: true }
        );
      }
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- List items: update qty added, qty picked (partial pick), and/or picked flag ----
app.put('/api/retail/lists/:id/items/:itemId', async (req, res) => {
  const { itemId } = req.params;
  const { qty_added, qty_picked, picked } = req.body;
  const sets = [];
  const binds = { itemId };
  if (qty_added !== undefined) { sets.push('QTY_ADDED = :qty_added'); binds.qty_added = qty_added; }
  if (qty_picked !== undefined) { sets.push('QTY_PICKED = :qty_picked'); binds.qty_picked = qty_picked; }
  if (picked !== undefined) { sets.push('PICKED = :picked'); binds.picked = picked ? 1 : 0; }
  if (sets.length === 0) return res.json({ ok: true });
  try {
    await withConnection(conn => conn.execute(
      `UPDATE RETAIL_LIST_ITEMS SET ${sets.join(', ')} WHERE ITEM_ROW_ID = :itemId`,
      binds, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- List items: delete ----
app.delete('/api/retail/lists/:id/items/:itemId', async (req, res) => {
  const { itemId } = req.params;
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM RETAIL_LIST_ITEMS WHERE ITEM_ROW_ID = :itemId`,
      { itemId }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Lists: finalize (Making List done -> ready for Picking List) ----
app.post('/api/retail/lists/:id/finalize', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(conn => conn.execute(
      `UPDATE RETAIL_LISTS SET STATUS = 'FINALIZED', FINALIZED_AT = SYSTIMESTAMP WHERE LIST_ID = :id`,
      { id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Lists: reopen a finalized list back into Making List (undo an accidental finalize) ----
app.post('/api/retail/lists/:id/reopen', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(conn => conn.execute(
      `UPDATE RETAIL_LISTS SET STATUS = 'OPEN', FINALIZED_AT = NULL
       WHERE LIST_ID = :id AND STATUS = 'FINALIZED'`,
      { id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Lists: mark picking as started (sets the picking timer's zero point, once) and note who's picking ----
app.post('/api/retail/lists/:id/start-picking', async (req, res) => {
  const { id } = req.params;
  const { picked_by } = req.body || {};
  try {
    await withConnection(conn => conn.execute(
      `UPDATE RETAIL_LISTS
       SET PICK_STARTED_AT = COALESCE(PICK_STARTED_AT, SYSTIMESTAMP),
           PICKED_BY = COALESCE(:picked_by, PICKED_BY)
       WHERE LIST_ID = :id`,
      { id, picked_by: (picked_by && picked_by.trim()) || null },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Lists: add elapsed *active* seconds to making or picking time ----
// The frontend calls this every ~20s while a list is actually open on screen (and flushes on
// close/hide/tab-away), so MAKING_SECONDS / PICKING_SECONDS reflect real working time, not
// wall-clock time since the list was first created.
app.post('/api/retail/lists/:id/track-time', async (req, res) => {
  const { id } = req.params;
  const { phase, seconds } = req.body || {};
  const secs = Math.max(0, Math.min(3600, Math.floor(Number(seconds) || 0))); // sanity cap per call
  if (secs <= 0 || (phase !== 'making' && phase !== 'picking')) {
    return res.json({ ok: true, skipped: true });
  }
  const col = phase === 'making' ? 'MAKING_SECONDS' : 'PICKING_SECONDS';
  try {
    const result = await withConnection(conn => conn.execute(
      `UPDATE RETAIL_LISTS SET ${col} = NVL(${col}, 0) + :secs WHERE LIST_ID = :id
       RETURNING ${col} INTO :new_total`,
      { id, secs, new_total: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
      { autoCommit: true }
    ));
    const total = result.outBinds.new_total ? result.outBinds.new_total[0] : null;
    res.json({ ok: true, total_seconds: total });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
// ---- Lists: close (end of the making session, or end of picking) ----
app.post('/api/retail/lists/:id/close', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(conn => conn.execute(
      `UPDATE RETAIL_LISTS SET STATUS = 'CLOSED', CLOSED_AT = SYSTIMESTAMP WHERE LIST_ID = :id`,
      { id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
 
/* ===========================================================
   STAFF PORTAL API (Phase 1: auth, leave, lateness, illness)
   =========================================================== */

function legacyHash(password, salt) {
  return crypto.createHash('sha256').update(String(password) + String(salt)).digest('hex');
}

// Role is never taken from the client anymore — it's derived from whatever
// department is actually on file for the employee in staff_employees. This
// removes any need for the login/signup forms to ask "what role/access are
// you signing in as" and removes the old cross-check that used to exist to
// stop someone picking a role their department didn't allow — now there's
// nothing for them to pick. 'staff' covers everyone not in a Manager/HR
// department; the old separate 'rota_editor' role never granted anything
// beyond 'staff' at the token level (real per-department edit rights come
// from the Access tab in schedule.html, keyed by rota_login_id), so it's
// folded into 'staff' here.
function deriveRoleFromDepartment(department) {
  const dept = (department || '').toLowerCase().replace(/\s+/g, '');
  if (dept.includes('manage')) return 'manager';
  if (dept.includes('hr')) return 'hr';
  return 'staff';
}

// Case/whitespace-insensitive exact match, used to compare what the person
// typed (name, department) against what HR has on file.
const normalizeText = s => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');

async function staffAuthMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ ok: false, error: 'Not signed in' });
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
    if (payload.type !== 'staff') throw new Error('wrong token type');
  } catch (e) {
    return res.status(401).json({ ok: false, error: 'Session expired, please sign in again' });
  }
  if (!tokenIsFresh(payload)) {
    return res.status(401).json({ ok: false, error: 'Session expired, please sign in again' });
  }
  try {
    const row = await withConnection(async (conn) => {
      const rs = await conn.execute(
        `SELECT e.employee_id, e.full_name, e.department, e.active,
                NVL(a.token_version, 0) AS token_version
           FROM staff_employees e
           JOIN staff_auth a ON a.employee_id = e.employee_id
          WHERE e.employee_id = :id`,
        { id: payload.employeeId }
      );
      return lower(rs.rows)[0] || null;
    });
    if (!row || Number(row.active) !== 1) {
      return res.status(401).json({ ok: false, error: 'Session expired, please sign in again' });
    }
    if (Number(row.token_version) !== Number(payload.tv || 0)) {
      return res.status(401).json({ ok: false, error: 'Session expired, please sign in again' });
    }
    req.staffUser = {
      type: 'staff',
      employeeId: row.employee_id,
      role: deriveRoleFromDepartment(row.department),
      name: row.full_name,
      tv: Number(row.token_version)
    };
    next();
  } catch (e) {
    console.error('staffAuthMiddleware error', e);
    return res.status(500).json({ ok: false, error: 'Could not check this session' });
  }
}

function requireStaffRole(...roles) {
  return (req, res, next) => {
    if (!req.staffUser || !roles.includes(req.staffUser.role)) {
      return res.status(403).json({ ok: false, error: 'Not permitted for this role' });
    }
    next();
  };
}

// ---- Departments list (public — used to populate the sign-up dropdown
// so people pick a real department instead of retyping HR's exact
// spelling) ----
app.get('/api/staff/departments', async (req, res) => {
  try {
    const departments = await withConnection(async (conn) => {
      const rs = await conn.execute(
        `SELECT DISTINCT department FROM staff_employees WHERE active = 1 AND department IS NOT NULL ORDER BY department`
      );
      return lower(rs.rows).map(r => r.department);
    });
    res.json({ ok: true, departments });
  } catch (err) {
    console.error('departments list error', err);
    res.status(500).json({ ok: false, error: 'Could not load departments' });
  }
});

app.get('/api/staff/health', (req, res) => res.json({ status: 'ok', area: 'staff-portal' }));

/* ---------------------------------------------------------
   STAFF LOGIN 2FA (email code) — same two-step pattern as the Portal
   login above (PORTAL_USERS / PORTAL_LOGIN_OTP): step 1 checks the
   password and, if correct, emails a 6-digit code instead of handing
   back a token straight away. A browser that already chose "remember
   this device" on the rota may also send that device secret; when the
   password matches and the secret matches, this step returns the staff
   JWT and does not send a new email. The secret alone is not a session.
   step 2 (/api/staff/login/verify) checks the emailed code and issues
   the JWT for every browser that is not remembered. Signup and
   forgot-password still always end in beginStaffOtp() and never accept
   a device secret. A request with no device secret follows the email
   path, which is what the staff portal sends.

   staff_employees already has an EMAIL column (used elsewhere in the
   Staff Portal), so no schema change is needed there — this reuses
   whatever email HR already has on file for that Employee ID. If it's
   ever blank, login is refused with a clear message rather than
   silently skipping 2FA.

   Requires one new Oracle table — run this once (e.g. via DBeaver):

     CREATE TABLE STAFF_LOGIN_OTP (
       OTP_ID      NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       EMPLOYEE_ID VARCHAR2(50) NOT NULL,
       CODE_HASH   VARCHAR2(200) NOT NULL,
       EXPIRES_AT  TIMESTAMP NOT NULL,
       ATTEMPTS    NUMBER(2) DEFAULT 0 NOT NULL,
       CREATED_AT  TIMESTAMP DEFAULT CURRENT_TIMESTAMP
     );
   --------------------------------------------------------- */
const STAFF_OTP_TTL_MINUTES = 10;
const STAFF_OTP_MAX_ATTEMPTS = 5;
const STAFF_OTP_RESEND_COOLDOWN_MS = 30 * 1000;
const STAFF_OTP_MAX_PER_DAY = 8;

// Sends the 6-digit code for `emp` (a lower-cased staff_employees row) and
// returns the { ok:true, requiresOtp:true, employeeId } shape every one of
// login/signup/forgot-password now responds with. Throws (caller should
// wrap in try/catch) if the email fails to send, since a code that never
// arrives would otherwise strand the person mid-login.
async function beginStaffOtp(conn, emp, pendingPasswordHash) {
  if (!emp.email) {
    return { ok: false, error: 'No email on file for this account — ask HR to add one to your Employee record before you can sign in.' };
  }
  // Rate-limit how often a fresh code can be requested for this account —
  // covers both a normal resend and a repeated forgot-password/signup
  // call, all of which land here. Without this, resend-code had no limit
  // at all: no password needed, unlimited fresh codes, which floods the
  // account owner's inbox and gives an attacker unlimited guesses overall
  // (5 per code) even though each individual code only allows 5.
  const recent = await conn.execute(
    `SELECT CREATED_AT FROM STAFF_LOGIN_OTP WHERE EMPLOYEE_ID = :id ORDER BY OTP_ID DESC FETCH FIRST 1 ROW ONLY`,
    { id: emp.employee_id }
  );
  if (recent.rows.length) {
    const lastCreated = new Date(lower(recent.rows)[0].created_at).getTime();
    if (Date.now() - lastCreated < STAFF_OTP_RESEND_COOLDOWN_MS) {
      return { ok: false, error: `Please wait a few seconds before requesting another code.` };
    }
  }
  const todayCount = await conn.execute(
    `SELECT COUNT(*) AS CNT FROM STAFF_LOGIN_OTP WHERE EMPLOYEE_ID = :id AND CREATED_AT > SYSTIMESTAMP - 1`,
    { id: emp.employee_id }
  );
  if (lower(todayCount.rows)[0].cnt >= STAFF_OTP_MAX_PER_DAY) {
    return { ok: false, error: 'Too many code requests for this account today — please try again tomorrow, or contact HR.' };
  }
  const code = generateOtpCode();
  const codeHash = await bcrypt.hash(code, 10);
  await conn.execute(
    `DELETE FROM STAFF_LOGIN_OTP WHERE EMPLOYEE_ID = :id`, { id: emp.employee_id },
    { autoCommit: true }
  );
  await conn.execute(
    `INSERT INTO STAFF_LOGIN_OTP (EMPLOYEE_ID, CODE_HASH, EXPIRES_AT, PENDING_PASSWORD_HASH)
     VALUES (:id, :codeHash, CURRENT_TIMESTAMP + INTERVAL '${STAFF_OTP_TTL_MINUTES}' MINUTE, :pendingHash)`,
    { id: emp.employee_id, codeHash, pendingHash: pendingPasswordHash || null },
    { autoCommit: true }
  );
  try {
    await sendMail({
      to: emp.email,
      subject: pendingPasswordHash ? 'Hallan Rota — confirm your password reset' : 'Hallan Rota — your sign-in code',
      text: pendingPasswordHash
        ? `Someone requested a password reset for this account. Your confirmation code is ${code}. It expires in ${STAFF_OTP_TTL_MINUTES} minutes. If this wasn't you, ignore this email and your password will stay unchanged.`
        : `Your sign-in code is ${code}. It expires in ${STAFF_OTP_TTL_MINUTES} minutes. If this wasn't you, ignore this email.`
    });
  } catch (mailErr) {
    console.error('staff OTP email failed', mailErr);
    return { ok: false, error: "Couldn't send the code email — check BREVO_API_KEY/MAIL_FROM, or try again" };
  }
  return { ok: true, requiresOtp: true, employeeId: emp.employee_id };
}

// Shared by login/signup/forgot-password/verify — the token + emp payload
// shape the front end has always expected.
function issueStaffToken(emp, tokenVersion) {
  const role = deriveRoleFromDepartment(emp.department);
  const token = jwt.sign(
    { type: 'staff', employeeId: emp.employee_id, role, name: emp.full_name, tv: Number(tokenVersion) || 0 },
    JWT_SECRET,
    { expiresIn: TOKEN_TTL }
  );
  return {
    ok: true,
    token,
    emp: {
      id: emp.employee_id,
      name: emp.full_name,
      email: emp.email,
      department: emp.department,
      position: emp.position,
      phone: emp.phone,
      holidayAllocation: emp.holiday_allocation,
      holidayTaken: emp.holiday_taken,
      holidayBalance: emp.holiday_balance
    },
    role,
    isAdmin: role === 'hr',
    isManager: role === 'manager'
  };
}

// True only when this secret was issued for this employee and the
// password has not changed since (TOKEN_VERSION). A miss, or a request
// that presents no device, falls through to the email code.
async function consumeTrustedStaffDevice(conn, employeeId, tokenVersion, device) {
  try {
    const result = await conn.execute(
      `SELECT DEVICE_ID, SECRET_HASH, NVL(TOKEN_VERSION, 0) AS TOKEN_VERSION
         FROM STAFF_TRUSTED_DEVICES
        WHERE DEVICE_ID = :deviceId AND EMPLOYEE_ID = :employeeId`,
      { deviceId: device.deviceId, employeeId }
    );
    const row = lower(result.rows)[0];
    if (!row) return false;
    if (Number(row.token_version) !== Number(tokenVersion || 0)) return false;
    if (!deviceSecretMatches(row.secret_hash, device.deviceSecret)) return false;
    await conn.execute(
      `UPDATE STAFF_TRUSTED_DEVICES SET LAST_USED_AT = CURRENT_TIMESTAMP WHERE DEVICE_ID = :deviceId`,
      { deviceId: row.device_id },
      { autoCommit: true }
    );
    return true;
  } catch (e) {
    console.error('staff trusted device check failed', e);
    try { await conn.rollback(); } catch (rollbackErr) { /* the email path still has to run */ }
    return false;
  }
}

// ---- Login, step 1: { employeeId, password, deviceId?, deviceSecret? }
// -> emails a 6-digit code, unless this browser presents a device secret
// issued after an earlier code for this same employee. Role comes
// entirely from the employee's real department on file — nothing about
// role or department is ever asked at login. ----
app.post('/api/staff/login', async (req, res) => {
  const { employeeId, password } = req.body || {};
  if (!employeeId || !password) {
    return res.status(400).json({ ok: false, error: 'Employee ID and password are required' });
  }
  try {
    const result = await withConnection(async (conn) => {
      const empRs = await conn.execute(
        `SELECT employee_id, full_name, email, department, position, phone,
                holiday_allocation, holiday_taken, holiday_balance
           FROM staff_employees WHERE employee_id = :id AND active = 1`,
        { id: employeeId }
      );
      if (empRs.rows.length === 0) return { ok: false, error: 'Employee not found' };
      const emp = lower(empRs.rows)[0];

      const authRs = await conn.execute(
        `SELECT password_hash, legacy_salt, legacy_hash FROM staff_auth WHERE employee_id = :id`,
        { id: employeeId }
      );
      if (authRs.rows.length === 0) return { ok: false, error: 'No password set for this account yet' };
      const auth = lower(authRs.rows)[0];

      let passwordOk = false;
      if (auth.password_hash) {
        passwordOk = await bcrypt.compare(password, auth.password_hash);
      }
      if (!passwordOk && auth.legacy_hash && auth.legacy_salt) {
        if (legacyHash(password, auth.legacy_salt) === auth.legacy_hash) {
          passwordOk = true;
          const newHash = await bcrypt.hash(password, 10);
          await conn.execute(
            `UPDATE staff_auth SET password_hash = :h, legacy_salt = NULL, legacy_hash = NULL, updated_at = SYSTIMESTAMP
             WHERE employee_id = :id`,
            { h: newHash, id: employeeId }
          );
          await conn.commit();
        }
      }
      if (!passwordOk) return { ok: false, error: 'Incorrect password' };

      // No device fields: this is the staff-portal login, and every rota
      // login on a browser that has not been remembered. Leave that path
      // on the emailed code.
      const device = presentedPortalDevice(req.body);
      if (device) {
        const tvRs = await conn.execute(
          `SELECT NVL(token_version, 0) AS token_version FROM staff_auth WHERE employee_id = :id`,
          { id: employeeId }
        );
        const tv = tvRs.rows.length ? Number(lower(tvRs.rows)[0].token_version) : 0;
        if (await consumeTrustedStaffDevice(conn, employeeId, tv, device)) {
          return issueStaffToken(emp, tv);
        }
      }

      return beginStaffOtp(conn, emp);
    });

    if (!result.ok) return res.status(401).json(result);
    res.json(result);
  } catch (err) {
    console.error('staff login error', err);
    res.status(500).json({ ok: false, error: 'Login failed, please try again' });
  }
});

// ---- Login, step 2: { employeeId, code } -> JWT. Completes login, signup
// AND forgot-password alike, since all three now funnel through
// beginStaffOtp() above and land here to actually get a session. ----
app.post('/api/staff/login/verify', async (req, res) => {
  const { employeeId, code } = req.body || {};
  const enteredCode = String(code || '').trim();
  if (!employeeId || !enteredCode) return res.status(400).json({ ok: false, error: 'Enter the code from your email' });
  try {
    const result = await withConnection(async (conn) => {
      const otpResult = await conn.execute(
        `SELECT OTP_ID, CODE_HASH, EXPIRES_AT, ATTEMPTS, PENDING_PASSWORD_HASH FROM STAFF_LOGIN_OTP WHERE EMPLOYEE_ID = :id ORDER BY OTP_ID DESC`,
        { id: employeeId }
      );
      const otpRows = lower(otpResult.rows);
      const otp = otpRows[0];
      if (!otp) return { ok: false, error: 'No code pending — please sign in again' };
      if (otpRows.length > 1) {
        await conn.execute(
          `DELETE FROM STAFF_LOGIN_OTP WHERE EMPLOYEE_ID = :id AND OTP_ID != :keepId`,
          { id: employeeId, keepId: otp.otp_id },
          { autoCommit: true }
        );
      }
      if (new Date(otp.expires_at).getTime() < Date.now()) {
        await conn.execute(`DELETE FROM STAFF_LOGIN_OTP WHERE OTP_ID = :id`, { id: otp.otp_id }, { autoCommit: true });
        return { ok: false, error: 'Code expired — please sign in again' };
      }
      if (otp.attempts >= STAFF_OTP_MAX_ATTEMPTS) {
        await conn.execute(`DELETE FROM STAFF_LOGIN_OTP WHERE OTP_ID = :id`, { id: otp.otp_id }, { autoCommit: true });
        return { ok: false, error: 'Too many attempts — please sign in again' };
      }
      const codeOk = await bcrypt.compare(enteredCode, otp.code_hash);
      if (!codeOk) {
        await conn.execute(
          `UPDATE STAFF_LOGIN_OTP SET ATTEMPTS = ATTEMPTS + 1 WHERE OTP_ID = :id`, { id: otp.otp_id }, { autoCommit: true }
        );
        return { ok: false, error: 'Incorrect code' };
      }

      const empRs = await conn.execute(
        `SELECT employee_id, full_name, email, department, position, phone,
                holiday_allocation, holiday_taken, holiday_balance
           FROM staff_employees WHERE employee_id = :id AND active = 1`,
        { id: employeeId }
      );
      if (empRs.rows.length === 0) return { ok: false, error: 'Employee not found' };
      const emp = lower(empRs.rows)[0];

      // Only now — after the emailed code has actually been confirmed —
      // does a pending forgot-password reset (if any) get applied.
      // Previously this write happened the moment forgot-password was
      // called, before any code was checked at all.
      if (otp.pending_password_hash) {
        const existingAuth = await conn.execute(
          `SELECT employee_id FROM staff_auth WHERE employee_id = :id`,
          { id: employeeId }
        );
        if (existingAuth.rows.length === 0) {
          await conn.execute(
            `INSERT INTO staff_auth (employee_id, password_hash) VALUES (:id, :hash)`,
            { id: employeeId, hash: otp.pending_password_hash },
            { autoCommit: true }
          );
        } else {
          await conn.execute(
            `UPDATE staff_auth SET password_hash = :hash, legacy_salt = NULL, legacy_hash = NULL,
                    token_version = NVL(token_version, 0) + 1, updated_at = SYSTIMESTAMP
             WHERE employee_id = :id`,
            { hash: otp.pending_password_hash, id: employeeId },
            { autoCommit: true }
          );
        }
      }

      await conn.execute(`DELETE FROM STAFF_LOGIN_OTP WHERE OTP_ID = :id`, { id: otp.otp_id }, { autoCommit: true });

      const tvRs = await conn.execute(
        `SELECT NVL(token_version, 0) AS token_version FROM staff_auth WHERE employee_id = :id`,
        { id: employeeId }
      );
      const tv = tvRs.rows.length ? Number(lower(tvRs.rows)[0].token_version) : 0;
      return issueStaffToken(emp, tv);
    });

    if (!result.ok) return res.status(401).json(result);
    res.json(result);
  } catch (err) {
    console.error('staff login verify error', err);
    res.status(500).json({ ok: false, error: 'Verification failed, please try again' });
  }
});

// Issued only after a staff session exists, which itself exists only after
// an emailed code (or a device secret that was issued after one). The raw
// secret is returned once. The table keeps the SHA-256 hash.
app.post('/api/staff/devices/remember', staffAuthMiddleware, async (req, res) => {
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO STAFF_TRUSTED_DEVICES (EMPLOYEE_ID, SECRET_HASH, TOKEN_VERSION)
       VALUES (:employeeId, :secretHash, :tv)
       RETURNING DEVICE_ID INTO :deviceId`,
      {
        employeeId: req.staffUser.employeeId,
        secretHash: hashDeviceSecret(secret),
        tv: Number(req.staffUser.tv || 0),
        deviceId: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
      },
      { autoCommit: true }
    ));
    res.json({ ok: true, deviceId: result.outBinds.deviceId[0], deviceSecret: secret });
  } catch (e) {
    console.error('staff remember device error', e);
    res.status(500).json({ ok: false, error: 'Could not remember this device' });
  }
});

// ---- Resend code: { employeeId } -> re-sends a fresh code for a login
// already in progress (e.g. the first email got lost/delayed). Deliberately
// does NOT re-check the password — step 1 already proved that — only that
// this employee is still a real, active account. ----
app.post('/api/staff/login/resend-code', async (req, res) => {
  const { employeeId } = req.body || {};
  if (!employeeId) return res.status(400).json({ ok: false, error: 'Missing employee ID' });
  try {
    const result = await withConnection(async (conn) => {
      const empRs = await conn.execute(
        `SELECT employee_id, full_name, email, department, position, phone,
                holiday_allocation, holiday_taken, holiday_balance
           FROM staff_employees WHERE employee_id = :id AND active = 1`,
        { id: employeeId }
      );
      if (empRs.rows.length === 0) return { ok: false, error: 'Employee not found' };
      const emp = lower(empRs.rows)[0];
      // A resend replaces the OTP row. Copy any unconfirmed password
      // (signup or forgot-password) onto the new row so the reset is not
      // dropped before the code is accepted.
      const pendingRs = await conn.execute(
        `SELECT PENDING_PASSWORD_HASH FROM STAFF_LOGIN_OTP WHERE EMPLOYEE_ID = :id ORDER BY OTP_ID DESC FETCH FIRST 1 ROW ONLY`,
        { id: employeeId }
      );
      const pendingHash = pendingRs.rows.length ? lower(pendingRs.rows)[0].pending_password_hash : null;
      return beginStaffOtp(conn, emp, pendingHash);
    });
    if (!result.ok) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    console.error('staff resend-code error', err);
    res.status(500).json({ ok: false, error: 'Could not resend the code, please try again' });
  }
});

// ---- Sign up: { employeeId, department, password } ----
// This only ever sets a password for an employee HR has ALREADY added to
// staff_employees. The password is held as PENDING_PASSWORD_HASH until the
// emailed code is accepted; staff_auth is inserted in the verify route.
// There's no password yet at this point to prove who someone is, so we
// require the typed department to match what HR has on file for that
// Employee ID. Role is derived from the real department on file, never
// from anything the client sends.
// If staff_auth already has a row for that ID — including one created by
// /api/staff/seed-default-passwords, whose default password is just the
// employee's own ID — signup is refused rather than silently overwritten.
// That existing password still logs them in; /api/staff/change-password
// below is the correct way to change it from there.
app.post('/api/staff/signup', async (req, res) => {
  const { employeeId, department, password } = req.body || {};
  if (!employeeId || !department || !password) {
    return res.status(400).json({ ok: false, error: 'Employee ID, department and password are required' });
  }
  if (String(password).length < 6) {
    return res.status(400).json({ ok: false, error: 'Password must be at least 6 characters' });
  }
  try {
    const result = await withConnection(async (conn) => {
      const empRs = await conn.execute(
        `SELECT employee_id, full_name, email, department, position, phone,
                holiday_allocation, holiday_taken, holiday_balance
           FROM staff_employees WHERE employee_id = :id AND active = 1`,
        { id: employeeId }
      );
      if (empRs.rows.length === 0) {
        return { ok: false, error: 'Employee ID not found — check it with HR and try again.' };
      }
      const emp = lower(empRs.rows)[0];

      if (normalizeText(department) !== normalizeText(emp.department)) {
        return { ok: false, error: "That department doesn't match our records for this Employee ID — check with HR." };
      }

      const existingAuth = await conn.execute(
        `SELECT employee_id FROM staff_auth WHERE employee_id = :id`,
        { id: employeeId }
      );
      if (existingAuth.rows.length > 0) {
        return { ok: false, error: 'An account already exists for this Employee ID. Log in instead, or ask HR to reset your password.' };
      }

      // The password is NOT written yet. It travels as PENDING_PASSWORD_HASH
      // and staff_auth is inserted only after the emailed code is accepted
      // at /api/staff/login/verify. Knowing the employee ID and department
      // is not enough to create a password.
      const hash = await bcrypt.hash(password, 10);
      return beginStaffOtp(conn, emp, hash);
    });

    if (!result.ok) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    console.error('staff signup error', err);
    res.status(500).json({ ok: false, error: 'Sign up failed, please try again' });
  }
});

// ---- Forgot password: { employeeId, department, password } ----
// For someone who already has an account but has forgotten the password
// (this is the "no old password" counterpart to /change-password above,
// which needs the old password and so can't help here). Uses the exact
// same trust model as signup: proves who they are by typing the
// department HR has on file for that Employee ID, not by knowing the
// old password. If that matches, the existing password is overwritten
// with the new one. Role/department are never taken from the client —
// always re-derived from staff_employees.
app.post('/api/staff/forgot-password', async (req, res) => {
  const { employeeId, department, password } = req.body || {};
  if (!employeeId || !department || !password) {
    return res.status(400).json({ ok: false, error: 'Employee ID, department and new password are required' });
  }
  if (String(password).length < 6) {
    return res.status(400).json({ ok: false, error: 'Password must be at least 6 characters' });
  }
  try {
    const result = await withConnection(async (conn) => {
      const empRs = await conn.execute(
        `SELECT employee_id, full_name, email, department, position, phone,
                holiday_allocation, holiday_taken, holiday_balance
           FROM staff_employees WHERE employee_id = :id AND active = 1`,
        { id: employeeId }
      );
      if (empRs.rows.length === 0) {
        return { ok: false, error: 'Employee ID not found — check it with HR and try again.' };
      }
      const emp = lower(empRs.rows)[0];

      if (normalizeText(department) !== normalizeText(emp.department)) {
        return { ok: false, error: "That department doesn't match our records for this Employee ID — check with HR." };
      }

      const hash = await bcrypt.hash(password, 10);

      // The password is NOT written yet. It travels as PENDING_PASSWORD_HASH
      // on the OTP row and is only applied once the emailed code is
      // confirmed at /api/staff/login/verify — see beginStaffOtp and the
      // verify route. Previously this route wrote straight to staff_auth
      // here, before any code was checked, so Employee ID + department
      // (department list is public) was enough on its own to overwrite —
      // and so lock out — any employee's password.
      return beginStaffOtp(conn, emp, hash);
    });

    if (!result.ok) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    console.error('staff forgot-password error', err);
    res.status(500).json({ ok: false, error: 'Could not reset password, please try again' });
  }
});

// ---- Change password (must already be signed in): { old_password, new_password } ----
app.post('/api/staff/change-password', staffAuthMiddleware, async (req, res) => {
  const { old_password, new_password } = req.body || {};
  if (!old_password || !new_password) {
    return res.status(400).json({ ok: false, error: 'Current and new password are required' });
  }
  if (String(new_password).length < 6) {
    return res.status(400).json({ ok: false, error: 'New password must be at least 6 characters' });
  }
  try {
    const result = await withConnection(async (conn) => {
      const authRs = await conn.execute(
        `SELECT password_hash, legacy_salt, legacy_hash FROM staff_auth WHERE employee_id = :id`,
        { id: req.staffUser.employeeId }
      );
      if (authRs.rows.length === 0) return { ok: false, error: 'No password set for this account yet' };
      const auth = lower(authRs.rows)[0];

      let passwordOk = false;
      if (auth.password_hash) {
        passwordOk = await bcrypt.compare(old_password, auth.password_hash);
      }
      if (!passwordOk && auth.legacy_hash && auth.legacy_salt) {
        passwordOk = legacyHash(old_password, auth.legacy_salt) === auth.legacy_hash;
      }
      if (!passwordOk) return { ok: false, error: 'Current password is incorrect' };

      const newHash = await bcrypt.hash(new_password, 10);
      await conn.execute(
        `UPDATE staff_auth SET password_hash = :h, legacy_salt = NULL, legacy_hash = NULL,
                token_version = NVL(token_version, 0) + 1, updated_at = SYSTIMESTAMP
         WHERE employee_id = :id`,
        { h: newHash, id: req.staffUser.employeeId },
        { autoCommit: true }
      );
      return { ok: true };
    });
    if (!result.ok) return res.status(400).json(result);
    res.json(result);
  } catch (err) {
    console.error('staff change-password error', err);
    res.status(500).json({ ok: false, error: 'Could not change password, please try again' });
  }
});

// ---- Rota app state (shared across every device/browser) ----
// Everything the Schedule/Rota page needs — employees, shift types,
// shifts, time off, and Access-tab grants — used to live only in
// whichever browser's localStorage happened to set it, which is why data
// looked "gone" on another device and Access-tab grants only applied on
// the device that created them. It now lives as one JSON blob in a
// single row (ID = 1) of ROTA_STATE, so every device reads and writes
// the same thing. Run this once against the Oracle DB before deploying
// this version of server.js:
//
//   CREATE TABLE ROTA_STATE (
//     ID          NUMBER PRIMARY KEY,
//     DATA        CLOB NOT NULL,
//     UPDATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP,
//     UPDATED_BY  VARCHAR2(50)
//   );
//
// Saves use optimistic locking: the client sends back the updatedAt it
// last loaded, and the save is rejected with 409 if someone else has
// saved since then — so two people editing the rota on different
// devices at the same time can't silently overwrite each other's
// changes. The whole state is one blob rather than separate tables per
// entity, which is the fastest way to close the "nothing syncs" gap
// right now; splitting it into proper relational tables (EMPLOYEES,
// SHIFTS, TIME_OFF, ACCESS_GRANTS) would be the sturdier long-term
// shape if this keeps growing.
async function readRotaRow(conn) {
  const rs = await conn.execute(`SELECT DATA, UPDATED_AT FROM ROTA_STATE WHERE ID = 1`);
  if (rs.rows.length === 0) return { data: null, updatedAt: null, exists: false };
  const row = lower(rs.rows)[0];
  const dataText = typeof row.data === 'string' ? row.data : await row.data.getData();
  return { data: JSON.parse(dataText), updatedAt: row.updated_at, exists: true };
}

async function writeRotaRow(conn, data, updatedBy, exists) {
  const dataText = JSON.stringify(data);
  const binds = { data: { val: dataText, type: oracledb.CLOB }, updatedBy };
  if (!exists) {
    await conn.execute(
      `INSERT INTO ROTA_STATE (ID, DATA, UPDATED_AT, UPDATED_BY) VALUES (1, :data, SYSTIMESTAMP, :updatedBy)`,
      binds,
      { autoCommit: true }
    );
  } else {
    await conn.execute(
      `UPDATE ROTA_STATE SET DATA = :data, UPDATED_AT = SYSTIMESTAMP, UPDATED_BY = :updatedBy WHERE ID = 1`,
      binds,
      { autoCommit: true }
    );
  }
  const after = await conn.execute(`SELECT UPDATED_AT FROM ROTA_STATE WHERE ID = 1`);
  return lower(after.rows)[0].updated_at;
}

app.get('/api/staff/rota-state', staffAuthMiddleware, async (req, res) => {
  try {
    const result = await withConnection(readRotaRow);
    const data = result.data
      ? rotaSecurity.scopeRotaForRead(result.data, req.staffUser.role, req.staffUser.employeeId)
      : null;
    res.json({ ok: true, data, updatedAt: result.updatedAt });
  } catch (err) {
    console.error('rota-state get error', err);
    res.status(500).json({ ok: false, error: 'Could not load the rota' });
  }
});

app.put('/api/staff/rota-state', staffAuthMiddleware, async (req, res) => {
  const { data, expectedUpdatedAt } = req.body || {};
  if (!data || typeof data !== 'object') return res.status(400).json({ ok: false, error: 'data is required' });
  try {
    const result = await withConnection(async (conn) => {
      const current = await readRotaRow(conn);
      const currentTime = current.updatedAt ? new Date(current.updatedAt).getTime() : null;
      const expectedTime = expectedUpdatedAt ? new Date(expectedUpdatedAt).getTime() : null;

      if (currentTime !== expectedTime) {
        // Someone else saved since this client last loaded — refuse the
        // overwrite instead of silently losing their change.
        return { conflict: true };
      }

      const merged = rotaSecurity.mergeRotaWrite(current.data || {}, data, req.staffUser.role, req.staffUser.employeeId);
      if (!merged.ok) return { forbidden: merged.error };

      const updatedAt = await writeRotaRow(conn, merged.data, req.staffUser.employeeId, current.exists);
      return { conflict: false, updatedAt };
    });

    if (result.conflict) {
      return res.status(409).json({ ok: false, error: 'Someone else saved changes to the rota since you last loaded it. Reload to get the latest version, then re-apply your change.' });
    }
    if (result.forbidden) return res.status(403).json({ ok: false, error: result.forbidden });
    res.json({ ok: true, updatedAt: result.updatedAt });
  } catch (err) {
    console.error('rota-state put error', err);
    res.status(500).json({ ok: false, error: 'Could not save the rota' });
  }
});

// ---- Timesheet clock-in/out data (shared across every device/browser) ----
// This used to live only in a 'hallan_timesheet_v1' localStorage key, on
// the assumption that the Time Clock kiosk (clockin.html) and this
// Schedule/Timesheet page would always be used on the same device. In
// practice staff clock in from their own phones while managers view the
// Timesheet tab elsewhere, so punches never left the phone they were
// made on. This moves each day's punch to its own row in Oracle instead,
// so every device sees the same data. One row per employee per day
// (rather than one big JSON blob like ROTA_STATE) so one person clocking
// in never has to fight another person's edit for the same lock. Run
// this once against the Oracle DB before deploying this version of
// server.js:
//
//   CREATE TABLE TIMESHEET_ENTRIES (
//     EMPLOYEE_ID  VARCHAR2(50)  NOT NULL,
//     ENTRY_DATE   VARCHAR2(10)  NOT NULL,   -- 'YYYY-MM-DD'
//     CLOCK_IN     VARCHAR2(5),              -- 'HH:MM' 24hr, or NULL
//     BREAK_START  VARCHAR2(5),
//     BREAK_END    VARCHAR2(5),
//     CLOCK_OUT    VARCHAR2(5),
//     REMARKS      VARCHAR2(500),
//     UPDATED_AT   TIMESTAMP DEFAULT SYSTIMESTAMP,
//     UPDATED_BY   VARCHAR2(50),
//     CONSTRAINT TIMESHEET_ENTRIES_PK PRIMARY KEY (EMPLOYEE_ID, ENTRY_DATE)
//   );
//
// Returns the same { days: { employeeId: { dateStr: {...} } } } shape the
// front end already used. The clock does not call this route; it uses the
// kiosk verify/punch routes, which cannot read the rest of the timesheet.
app.get('/api/staff/timesheet-state', staffAuthMiddleware, async (req, res) => {
  try {
    const rota = await withConnection(readRotaRow);
    const allowed = rotaSecurity.employeeIdsInScope(rota.data || {}, req.staffUser.role, req.staffUser.employeeId);
    const days = await withConnection(async (conn) => {
      const rs = await conn.execute(
        `SELECT EMPLOYEE_ID, ENTRY_DATE, CLOCK_IN, BREAK_START, BREAK_END, CLOCK_OUT, REMARKS
           FROM TIMESHEET_ENTRIES`
      );
      const out = {};
      lower(rs.rows).forEach(r => {
        if (!out[r.employee_id]) out[r.employee_id] = {};
        out[r.employee_id][r.entry_date] = {
          in: r.clock_in || null,
          breakStart: r.break_start || null,
          breakEnd: r.break_end || null,
          out: r.clock_out || null,
          comment: r.remarks || ''
        };
      });
      return out;
    });
    res.json({ ok: true, days: rotaSecurity.filterTimesheetDays(days, allowed) });
  } catch (err) {
    console.error('timesheet-state get error', err);
    res.status(500).json({ ok: false, error: 'Could not load the timesheet' });
  }
});

// ---- Upsert one employee's one day: { employeeId, date, in, breakStart, breakEnd, out, comment } ----
// Used by the Timesheet tab. The clock uses PUT /api/staff/kiosk/punch
// instead, so a personal staff token is never left on the shared till.
// employeeId is a rota employee id. It is accepted only when that person
// is in a department this caller is granted.
app.put('/api/staff/timesheet-entry', staffAuthMiddleware, async (req, res) => {
  const { employeeId, date, in: clockIn, breakStart, breakEnd, out: clockOut, comment } = req.body || {};
  if (!employeeId || !date) {
    return res.status(400).json({ ok: false, error: 'employeeId and date are required' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ ok: false, error: 'date must be YYYY-MM-DD' });
  }
  try {
    const rota = await withConnection(readRotaRow);
    const allowed = rotaSecurity.employeeIdsInScope(rota.data || {}, req.staffUser.role, req.staffUser.employeeId);
    if (allowed !== null && !allowed.has(String(employeeId))) {
      return res.status(403).json({ ok: false, error: 'Not permitted for this employee' });
    }
    await withConnection(async (conn) => {
      await conn.execute(
        `MERGE INTO TIMESHEET_ENTRIES t
         USING (SELECT :employeeId AS employee_id, :entryDate AS entry_date FROM dual) src
         ON (t.EMPLOYEE_ID = src.employee_id AND t.ENTRY_DATE = src.entry_date)
         WHEN MATCHED THEN UPDATE SET
           CLOCK_IN = :clockIn, BREAK_START = :breakStart, BREAK_END = :breakEnd,
           CLOCK_OUT = :clockOut, REMARKS = :remarks,
           UPDATED_AT = SYSTIMESTAMP, UPDATED_BY = :updatedBy
         WHEN NOT MATCHED THEN INSERT (EMPLOYEE_ID, ENTRY_DATE, CLOCK_IN, BREAK_START, BREAK_END, CLOCK_OUT, REMARKS, UPDATED_AT, UPDATED_BY)
           VALUES (:employeeId, :entryDate, :clockIn, :breakStart, :breakEnd, :clockOut, :remarks, SYSTIMESTAMP, :updatedBy)`,
        {
          employeeId, entryDate: date,
          clockIn: clockIn || null, breakStart: breakStart || null, breakEnd: breakEnd || null,
          clockOut: clockOut || null, remarks: comment || null,
          updatedBy: req.staffUser.employeeId
        },
        { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('timesheet-entry put error', err);
    res.status(500).json({ ok: false, error: 'Could not save the timesheet entry' });
  }
});

// ---- Shop-floor clock. A kiosk token is not a staff token: staffAuthMiddleware
// rejects it, and these routes reject a staff token. Pairing is HR-only.
// Revoke bumps KIOSK_TOKEN_VERSION so every till token fails closed. ----
async function currentKioskVersion(conn) {
  return Number(await getStoredSetting(conn, 'KIOSK_TOKEN_VERSION')) || 0;
}

async function kioskAuthMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ ok: false, error: 'This till is not paired' });
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
    if (payload.type !== 'kiosk') throw new Error('wrong token type');
  } catch (e) {
    return res.status(401).json({ ok: false, error: 'This till is not paired' });
  }
  try {
    const version = await withConnection(currentKioskVersion);
    if (Number(payload.kioskVersion || 0) !== version) {
      return res.status(401).json({ ok: false, error: 'This till has been unpaired. Ask HR to pair it again.' });
    }
    req.kiosk = payload;
    next();
  } catch (e) {
    console.error('kiosk auth error', e);
    return res.status(500).json({ ok: false, error: 'Could not check the till' });
  }
}

app.post('/api/staff/kiosk/pair', staffAuthMiddleware, requireStaffRole('hr'), async (req, res) => {
  try {
    const version = await withConnection(currentKioskVersion);
    const token = jwt.sign(
      { type: 'kiosk', kioskVersion: version },
      JWT_SECRET,
      { expiresIn: KIOSK_TOKEN_TTL }
    );
    res.json({ ok: true, token });
  } catch (err) {
    console.error('kiosk pair error', err);
    res.status(500).json({ ok: false, error: 'Could not pair this till' });
  }
});

app.post('/api/staff/kiosk/revoke', staffAuthMiddleware, requireStaffRole('hr'), async (req, res) => {
  try {
    const version = await withConnection(async (conn) => {
      const next = (await currentKioskVersion(conn)) + 1;
      await conn.execute(
        `MERGE INTO APP_SETTINGS s
         USING (SELECT 'KIOSK_TOKEN_VERSION' AS k, :v AS v FROM dual) d
         ON (s.SETTING_KEY = d.k)
         WHEN MATCHED THEN UPDATE SET s.SETTING_VALUE = d.v
         WHEN NOT MATCHED THEN INSERT (SETTING_KEY, SETTING_VALUE) VALUES (d.k, d.v)`,
        { v: String(next) },
        { autoCommit: true }
      );
      return next;
    });
    res.json({ ok: true, kioskVersion: version });
  } catch (err) {
    console.error('kiosk revoke error', err);
    res.status(500).json({ ok: false, error: 'Could not unpair the tills' });
  }
});

app.post('/api/staff/kiosk/verify', kioskAuthMiddleware, async (req, res) => {
  const { loginId, pin } = req.body || {};
  if (!loginId || !pin) return res.status(400).json({ ok: false, error: 'Enter both your Login ID and PIN.' });
  try {
    const row = await withConnection(readRotaRow);
    const employee = rotaSecurity.findEmployeeByLogin(row.data, loginId);
    const matched = employee ? rotaSecurity.pinMatches(employee.pin, pin) : { ok: false };
    if (!employee || !matched.ok) {
      return res.status(401).json({ ok: false, error: 'Login ID or PIN not recognised.' });
    }
    if (matched.upgrade && row.data) {
      try {
        await withConnection(async (conn) => {
          const fresh = await readRotaRow(conn);
          if (!fresh.data) return;
          const emp = (fresh.data.employees || []).find(e => e.id === employee.id);
          if (!emp || String(emp.pin || '').startsWith('$2')) return;
          if (!rotaSecurity.pinMatches(emp.pin, pin).ok) return;
          emp.pin = bcrypt.hashSync(String(pin).trim(), 10);
          await writeRotaRow(conn, fresh.data, 'kiosk', true);
        });
      } catch (upgradeErr) {
        console.error('kiosk pin upgrade failed', upgradeErr);
      }
    }
    const today = rotaSecurity.londonDate();
    const punches = await withConnection(async (conn) => {
      const rs = await conn.execute(
        `SELECT CLOCK_IN, BREAK_START, BREAK_END, CLOCK_OUT, REMARKS
           FROM TIMESHEET_ENTRIES WHERE EMPLOYEE_ID = :id AND ENTRY_DATE = :d`,
        { id: employee.id, d: today }
      );
      if (!rs.rows.length) return { in: null, breakStart: null, breakEnd: null, out: null, comment: '' };
      const r = lower(rs.rows)[0];
      return {
        in: r.clock_in || null,
        breakStart: r.break_start || null,
        breakEnd: r.break_end || null,
        out: r.clock_out || null,
        comment: r.remarks || ''
      };
    });
    const punchToken = jwt.sign(
      { type: 'punch', employeeId: employee.id, date: today, kioskVersion: Number(req.kiosk.kioskVersion || 0) },
      JWT_SECRET,
      { expiresIn: '5m' }
    );
    res.json({
      ok: true,
      employee: { id: employee.id, name: employee.name, department: employee.department || '' },
      today: punches,
      punchToken
    });
  } catch (err) {
    console.error('kiosk verify error', err);
    res.status(500).json({ ok: false, error: 'Could not check that PIN' });
  }
});

app.put('/api/staff/kiosk/punch', kioskAuthMiddleware, async (req, res) => {
  const body = req.body || {};
  let claim;
  try {
    claim = jwt.verify(String(body.punchToken || ''), JWT_SECRET);
  } catch (e) {
    return res.status(401).json({ ok: false, error: 'Verify the PIN again' });
  }
  if (Number(claim.kioskVersion || 0) !== Number(req.kiosk.kioskVersion || 0)) {
    return res.status(401).json({ ok: false, error: 'Verify the PIN again' });
  }
  const check = rotaSecurity.assertPunchClaim(claim, body, rotaSecurity.londonDate());
  if (!check.ok) return res.status(403).json({ ok: false, error: check.error });
  try {
    await withConnection(async (conn) => {
      await conn.execute(
        `MERGE INTO TIMESHEET_ENTRIES t
         USING (SELECT :employeeId AS employee_id, :entryDate AS entry_date FROM dual) src
         ON (t.EMPLOYEE_ID = src.employee_id AND t.ENTRY_DATE = src.entry_date)
         WHEN MATCHED THEN UPDATE SET
           CLOCK_IN = :clockIn, BREAK_START = :breakStart, BREAK_END = :breakEnd,
           CLOCK_OUT = :clockOut, REMARKS = :remarks,
           UPDATED_AT = SYSTIMESTAMP, UPDATED_BY = 'kiosk'
         WHEN NOT MATCHED THEN INSERT (EMPLOYEE_ID, ENTRY_DATE, CLOCK_IN, BREAK_START, BREAK_END, CLOCK_OUT, REMARKS, UPDATED_AT, UPDATED_BY)
           VALUES (:employeeId, :entryDate, :clockIn, :breakStart, :breakEnd, :clockOut, :remarks, SYSTIMESTAMP, 'kiosk')`,
        {
          employeeId: check.employeeId,
          entryDate: check.date,
          clockIn: body.in || null,
          breakStart: body.breakStart || null,
          breakEnd: body.breakEnd || null,
          clockOut: body.out || null,
          remarks: body.comment || null
        },
        { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('kiosk punch error', err);
    res.status(500).json({ ok: false, error: 'Could not save the punch' });
  }
});

app.get('/api/staff/me', staffAuthMiddleware, async (req, res) => {
  try {
    const emp = await withConnection(async (conn) => {
      const rs = await conn.execute(
        `SELECT employee_id, full_name, email, department, position, phone,
                holiday_allocation, holiday_taken, holiday_balance
           FROM staff_employees WHERE employee_id = :id`,
        { id: req.staffUser.employeeId }
      );
      return lower(rs.rows)[0];
    });
    res.json({ ok: true, emp, role: req.staffUser.role });
  } catch (err) {
    console.error('staff me error', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Dashboard summary ----
app.get('/api/staff/dashboard-summary', staffAuthMiddleware, async (req, res) => {
  try {
    const summary = await withConnection(async (conn) => {
      const rs = await conn.execute(`
        SELECT status, COUNT(*) AS cnt
          FROM staff_leave_requests
         GROUP BY status`);
      const rows = lower(rs.rows);
      const out = { pending: 0, approved: 0, declined: 0, partial: 0, totalRequests: 0 };
      for (const r of rows) {
        out[r.status] = Number(r.cnt);
        out.totalRequests += Number(r.cnt);
      }
      return out;
    });
    res.json({ ok: true, ...summary });
  } catch (err) {
    console.error('staff dashboard-summary error', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Leave / holiday requests ----
   The HR Holiday Requests admin view adds a "Partial" decision on top of
   Approve/Decline, which needs two new columns on the existing
   staff_leave_requests table — run this once (e.g. via DBeaver) if they
   don't already exist:

     ALTER TABLE staff_leave_requests ADD (
       PARTIAL_DAYS   NUMBER(4,1),
       DECISION_NOTE  VARCHAR2(500)
     );
*/
/* ---------------------------------------------------------
   STAFF HOLIDAY DETAIL / HISTORY / EXCEL UPLOAD
   Tables/columns are created automatically on boot by
   ensureStaffHolidayTables() (ORA-00955 / ORA-01430 / ORA-01408 =
   "already there" and are swallowed) — nothing to run by hand.
   --------------------------------------------------------- */
async function ensureStaffHolidayTables() {
  const statements = [
    `ALTER TABLE staff_employees ADD (WEEKLY_WORKING_DAYS NUMBER(3,1))`,
    `ALTER TABLE staff_leave_requests ADD (PARTIAL_DAYS NUMBER(4,1))`,
    `ALTER TABLE staff_leave_requests ADD (DECISION_NOTE VARCHAR2(500))`,
    `CREATE TABLE STAFF_HOLIDAY_HISTORY (
       HISTORY_ID    NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       EMPLOYEE_ID   VARCHAR2(50) NOT NULL,
       EMPLOYEE_NAME VARCHAR2(200),
       START_DATE    DATE NOT NULL,
       END_DATE      DATE NOT NULL,
       DAYS          NUMBER(6,1),
       HOLIDAY_TYPE  VARCHAR2(50) DEFAULT 'Holiday',
       NOTE          VARCHAR2(500),
       APPROVED_BY   VARCHAR2(100),
       SOURCE        VARCHAR2(20) DEFAULT 'upload',
       REQUEST_ID    NUMBER,
       CREATED_AT    TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `CREATE INDEX STAFF_HOL_HIST_EMP_IX ON STAFF_HOLIDAY_HISTORY (EMPLOYEE_ID, START_DATE)`,
    `CREATE INDEX STAFF_HOL_HIST_REQ_IX ON STAFF_HOLIDAY_HISTORY (REQUEST_ID)`
  ];
  for (const sql of statements) {
    try {
      await withConnection(conn => conn.execute(sql, {}, { autoCommit: true }));
    } catch (e) {
      if (![955, 1430, 1408].includes(e.errorNum)) {
        console.error('[staff-holiday] setup error:', e.message, '\n  while running:', sql.split('\n')[0]);
      }
    }
  }
}

function staffToNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

// Accepts only a real calendar date in YYYY-MM-DD form (the browser
// normalises whatever is in the Excel file into this before sending).
function staffIsoDate(v) {
  const s = String(v || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
  return s;
}

// Working days between two dates (inclusive). 7 = every day, 6 = Mon–Sat,
// anything else = Mon–Fri. Only used as a fallback when "days" isn't given.
function staffCountWorkingDays(start, end, weeklyDays) {
  const s = new Date(start), e = new Date(end);
  if (isNaN(s) || isNaN(e) || e < s) return null;
  const wd = Number(weeklyDays) || 5;
  let n = 0;
  const d = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate()));
  const last = Date.UTC(e.getUTCFullYear(), e.getUTCMonth(), e.getUTCDate());
  while (d.getTime() <= last) {
    const dow = d.getUTCDay();
    if (wd >= 7) n++;
    else if (wd >= 6) { if (dow !== 0) n++; }
    else if (dow !== 0 && dow !== 6) n++;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return n;
}

app.get('/api/staff/leave-requests', staffAuthMiddleware, async (req, res) => {
  try {
    const isHRorManager = ['hr', 'manager'].includes(req.staffUser.role);
    const rows = await withConnection(async (conn) => {
      const rs = isHRorManager
        ? await conn.execute(`
            SELECT r.request_id, r.employee_id, e.full_name, r.start_date, r.end_date,
                   r.days_requested, r.status, r.reason, r.created_at,
                   r.partial_days, r.decision_note,
                   e.holiday_allocation, e.holiday_taken, e.holiday_balance,
                   e.weekly_working_days, e.department
              FROM staff_leave_requests r
              LEFT JOIN staff_employees e ON e.employee_id = r.employee_id
             ORDER BY r.created_at DESC`)
        : await conn.execute(`
            SELECT request_id, employee_id, start_date, end_date, days_requested, status, reason,
                   created_at, partial_days, decision_note
              FROM staff_leave_requests
             WHERE employee_id = :id
             ORDER BY created_at DESC`,
            { id: req.staffUser.employeeId });
      return lower(rs.rows);
    });
    res.json({ ok: true, requests: rows });
  } catch (err) {
    console.error('staff leave-requests list error', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- My own holiday numbers (allocation / taken / days left / weekly days) ----
app.get('/api/staff/holiday-summary', staffAuthMiddleware, async (req, res) => {
  try {
    const emp = await withConnection(async (conn) => {
      const rs = await conn.execute(
        `SELECT employee_id, full_name, department, position,
                holiday_allocation, holiday_taken, holiday_balance, weekly_working_days
           FROM staff_employees WHERE employee_id = :id`,
        { id: req.staffUser.employeeId });
      return lower(rs.rows)[0] || null;
    });
    res.json({ ok: true, emp });
  } catch (err) {
    console.error('staff holiday-summary error', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- HR / manager: every employee with their holiday numbers ----
app.get('/api/staff/holiday-employees', staffAuthMiddleware, requireStaffRole('hr', 'manager'), async (req, res) => {
  try {
    const rows = await withConnection(async (conn) => {
      const rs = await conn.execute(`
        SELECT e.employee_id, e.full_name, e.department, e.position, e.email,
               e.holiday_allocation, e.holiday_taken, e.holiday_balance, e.weekly_working_days,
               (SELECT COUNT(*) FROM staff_leave_requests r
                 WHERE r.employee_id = e.employee_id AND r.status = 'pending') AS pending_requests
          FROM staff_employees e
         WHERE e.active = 1
         ORDER BY e.full_name`);
      return lower(rs.rows);
    });
    res.json({ ok: true, employees: rows });
  } catch (err) {
    console.error('staff holiday-employees error', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Holiday history. Staff: always their own. HR/manager: ?employeeId=… ----
app.get('/api/staff/holiday-history', staffAuthMiddleware, async (req, res) => {
  try {
    const canSeeOthers = ['hr', 'manager'].includes(req.staffUser.role);
    const target = canSeeOthers && req.query.employeeId
      ? String(req.query.employeeId).trim()
      : String(req.staffUser.employeeId);
    const out = await withConnection(async (conn) => {
      const empRs = await conn.execute(
        `SELECT employee_id, full_name, department, holiday_allocation, holiday_taken,
                holiday_balance, weekly_working_days
           FROM staff_employees WHERE TO_CHAR(employee_id) = :id`, { id: target });
      const histRs = await conn.execute(
        `SELECT history_id, start_date, end_date, days, holiday_type, note, source, approved_by
           FROM staff_holiday_history WHERE employee_id = :id`, { id: target });
      // Approved requests that pre-date the history table (or were approved
      // before this feature) so nothing is missing from the timeline.
      const reqRs = await conn.execute(
        `SELECT r.request_id, r.start_date, r.end_date, r.days_requested, r.partial_days,
                r.status, r.decision_note
           FROM staff_leave_requests r
          WHERE TO_CHAR(r.employee_id) = :id AND r.status IN ('approved','partial')
            AND NOT EXISTS (SELECT 1 FROM staff_holiday_history x WHERE x.request_id = r.request_id)`,
        { id: target });
      const items = lower(histRs.rows).map(h => ({
        start_date: h.start_date, end_date: h.end_date, days: h.days,
        type: h.holiday_type || 'Holiday', note: h.note, source: h.source
      }));
      lower(reqRs.rows).forEach(r => items.push({
        start_date: r.start_date, end_date: r.end_date,
        days: r.status === 'partial' ? r.partial_days : r.days_requested,
        type: 'Holiday', note: r.decision_note, source: 'request'
      }));
      items.sort((a, b) => new Date(b.start_date) - new Date(a.start_date));
      return { emp: lower(empRs.rows)[0] || null, history: items };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    console.error('staff holiday-history error', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- HR only: Excel upload. The browser reads the .xlsx/.csv itself (SheetJS)
// and posts clean JSON rows, so no extra server package is needed.
//   mode 'employees' -> allocation / taken / days left / weekly working days
//   mode 'history'   -> one row per past holiday
app.post('/api/staff/holiday-upload', staffAuthMiddleware, requireStaffRole('hr'), async (req, res) => {
  const { mode, rows, createMissing, replaceHistory } = req.body || {};
  if (!['employees', 'history'].includes(mode)) {
    return res.status(400).json({ ok: false, error: 'Invalid upload type' });
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    return res.status(400).json({ ok: false, error: 'No rows to upload' });
  }
  if (rows.length > 5000) {
    return res.status(400).json({ ok: false, error: 'Too many rows (max 5000 per upload)' });
  }
  const result = { ok: true, mode, total: rows.length, updated: 0, created: 0, inserted: 0, duplicates: 0, skipped: 0, errors: [], warnings: [] };
  try {
    await withConnection(async (conn) => {
      if (mode === 'employees') {
        for (const r of rows) {
          const rowNo = r.row || '?';
          const id = String(r.employeeId ?? '').trim();
          if (!id) { result.skipped++; result.errors.push({ row: rowNo, error: 'Missing Staff ID' }); continue; }
          const alloc = staffToNum(r.allocation);
          const taken = staffToNum(r.taken);
          const weekly = staffToNum(r.weeklyDays);
          let bal = staffToNum(r.balance);
          if (bal === null && alloc !== null) bal = alloc - (taken || 0);
          const binds = {
            id, name: r.name || null, dept: r.department || null, pos: r.position || null,
            email: r.email || null, alloc, taken, bal, wd: weekly
          };
          try {
            const up = await conn.execute(
              `UPDATE staff_employees
                  SET full_name = NVL(:name, full_name),
                      department = NVL(:dept, department),
                      position = NVL(:pos, position),
                      email = NVL(:email, email),
                      holiday_allocation = NVL(:alloc, holiday_allocation),
                      holiday_taken = NVL(:taken, holiday_taken),
                      holiday_balance = NVL(:bal, holiday_balance),
                      weekly_working_days = NVL(:wd, weekly_working_days)
                WHERE TO_CHAR(employee_id) = :id`, binds);
            if (up.rowsAffected > 0) { result.updated++; continue; }
            if (!createMissing) {
              result.skipped++;
              result.errors.push({ row: rowNo, error: `Staff ID ${id} not found (tick "Create employees that don't exist yet" to add them)` });
              continue;
            }
            await conn.execute(
              `INSERT INTO staff_employees
                 (employee_id, full_name, email, department, position,
                  holiday_allocation, holiday_taken, holiday_balance, weekly_working_days, active)
               VALUES (:id, :name, :email, :dept, :pos, :alloc, :taken, :bal, :wd, 1)`, binds);
            result.created++;
          } catch (e) {
            result.skipped++;
            result.errors.push({ row: rowNo, error: e.message });
          }
        }
      } else {
        const ids = [...new Set(rows.map(r => String(r.employeeId ?? '').trim()).filter(Boolean))];
        const weeklyCache = {};
        for (const id of ids) {
          const rs = await conn.execute(
            `SELECT weekly_working_days FROM staff_employees WHERE TO_CHAR(employee_id) = :id`, { id });
          const found = lower(rs.rows)[0];
          weeklyCache[id] = found ? found.weekly_working_days : undefined;
          if (!found) result.warnings.push(`Staff ID ${id} isn't in the employee list yet — their history was still saved.`);
        }
        if (replaceHistory) {
          for (const id of ids) {
            await conn.execute(
              `DELETE FROM staff_holiday_history WHERE employee_id = :id AND source = 'upload'`, { id });
          }
        }
        for (const r of rows) {
          const rowNo = r.row || '?';
          const id = String(r.employeeId ?? '').trim();
          const sd = staffIsoDate(r.startDate);
          const ed = staffIsoDate(r.endDate || r.startDate);
          if (!id) { result.skipped++; result.errors.push({ row: rowNo, error: 'Missing Staff ID' }); continue; }
          if (!sd || !ed) { result.skipped++; result.errors.push({ row: rowNo, error: 'Start/End date missing or not a valid date' }); continue; }
          if (ed < sd) { result.skipped++; result.errors.push({ row: rowNo, error: 'End date is before start date' }); continue; }
          const days = staffToNum(r.days) ?? staffCountWorkingDays(sd, ed, weeklyCache[id]);
          try {
            const dup = await conn.execute(
              `SELECT COUNT(*) AS cnt FROM staff_holiday_history
                WHERE employee_id = :id AND start_date = TO_DATE(:sd,'YYYY-MM-DD')
                  AND end_date = TO_DATE(:ed,'YYYY-MM-DD')`, { id, sd, ed });
            if (lower(dup.rows)[0].cnt > 0) { result.duplicates++; continue; }
            await conn.execute(
              `INSERT INTO staff_holiday_history
                 (employee_id, employee_name, start_date, end_date, days, holiday_type, note, approved_by, source)
               VALUES (:id, :name, TO_DATE(:sd,'YYYY-MM-DD'), TO_DATE(:ed,'YYYY-MM-DD'), :days, :type, :note, :by, 'upload')`,
              {
                id, name: r.name ? String(r.name).slice(0, 200) : null, sd, ed, days,
                type: String(r.type || 'Holiday').slice(0, 50),
                note: r.note ? String(r.note).slice(0, 500) : null,
                by: String(req.staffUser.employeeId).slice(0, 100)
              });
            result.inserted++;
          } catch (e) {
            result.skipped++;
            result.errors.push({ row: rowNo, error: e.message });
          }
        }
      }
      await conn.commit();
    });
    if (result.errors.length > 200) result.errors = result.errors.slice(0, 200);
    res.json(result);
  } catch (err) {
    console.error('staff holiday-upload error', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/staff/leave-requests', staffAuthMiddleware, async (req, res) => {
  const { startDate, endDate, daysRequested, reason } = req.body || {};
  if (!startDate || !endDate) {
    return res.status(400).json({ ok: false, error: 'Start and end date are required' });
  }
  try {
    const newId = await withConnection(async (conn) => {
      const result = await conn.execute(
        `INSERT INTO staff_leave_requests
           (employee_id, start_date, end_date, days_requested, reason)
         VALUES (:emp, TO_DATE(:sd,'YYYY-MM-DD'), TO_DATE(:ed,'YYYY-MM-DD'), :days, :reason)
         RETURNING request_id INTO :new_id`,
        {
          emp: req.staffUser.employeeId,
          sd: startDate,
          ed: endDate,
          days: daysRequested || null,
          reason: reason || null,
          new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        }
      );
      await conn.commit();
      return result.outBinds.new_id[0];
    });
    res.json({ ok: true, requestId: newId });
  } catch (err) {
    console.error('staff leave-requests create error', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.patch('/api/staff/leave-requests/:id/status', staffAuthMiddleware, requireStaffRole('hr', 'manager'), async (req, res) => {
  const { status, partialDays, note } = req.body || {};
  // 'partial' covers requests only part-approved (e.g. 3 of 5 days).
  if (!['approved', 'declined', 'pending', 'partial'].includes(status)) {
    return res.status(400).json({ ok: false, error: 'Invalid status' });
  }
  if (status === 'partial' && partialDays !== undefined && partialDays !== null && partialDays !== '' && isNaN(Number(partialDays))) {
    return res.status(400).json({ ok: false, error: 'Partial days must be a number' });
  }
  try {
    const out = await withConnection(async (conn) => {
      const curRs = await conn.execute(
        `SELECT employee_id, start_date, end_date, days_requested, status, partial_days
           FROM staff_leave_requests WHERE request_id = :id`, { id: req.params.id });
      const cur = lower(curRs.rows)[0];
      if (!cur) return { notFound: true };

      const empRs = await conn.execute(
        `SELECT weekly_working_days FROM staff_employees WHERE employee_id = :emp`, { emp: cur.employee_id });
      const weekly = (lower(empRs.rows)[0] || {}).weekly_working_days;
      // If the employee didn't type "days requested", work it out from the dates.
      const fullDays = staffToNum(cur.days_requested) ?? staffCountWorkingDays(cur.start_date, cur.end_date, weekly);
      const newPartial = (status === 'partial' && partialDays !== undefined && partialDays !== null && partialDays !== '')
        ? Number(partialDays) : null;
      const daysFor = (st, partial) => st === 'approved' ? (fullDays || 0) : st === 'partial' ? (partial || 0) : 0;
      const oldDays = daysFor(cur.status, staffToNum(cur.partial_days));
      const newDays = daysFor(status, newPartial);

      await conn.execute(
        `UPDATE staff_leave_requests
            SET status = :status, decided_by = :decidedBy, decided_at = SYSTIMESTAMP,
                partial_days = :partialDays, decision_note = :note,
                days_requested = NVL(days_requested, :fullDays)
          WHERE request_id = :id`,
        {
          status,
          decidedBy: req.staffUser.employeeId,
          partialDays: newPartial,
          note: note || null,
          fullDays,
          id: req.params.id
        });

      // Keep the history table in step with the decision.
      await conn.execute(`DELETE FROM staff_holiday_history WHERE request_id = :id`, { id: req.params.id });
      if (status === 'approved' || status === 'partial') {
        const nm = await conn.execute(`SELECT full_name FROM staff_employees WHERE employee_id = :emp`, { emp: cur.employee_id });
        await conn.execute(
          `INSERT INTO staff_holiday_history
             (employee_id, employee_name, start_date, end_date, days, holiday_type, note, approved_by, source, request_id)
           VALUES (:emp, :name, :sd, :ed, :days, 'Holiday', :note, :by, 'request', :rid)`,
          {
            emp: String(cur.employee_id),
            name: (lower(nm.rows)[0] || {}).full_name || null,
            sd: cur.start_date, ed: cur.end_date, days: newDays || null,
            note: note ? String(note).slice(0, 500) : null,
            by: String(req.staffUser.employeeId).slice(0, 100),
            rid: Number(req.params.id)
          });
      }

      // Move the employee's Taken / Days Left by the difference only, so
      // flipping a decision (or clicking twice) never double-counts.
      const delta = newDays - oldDays;
      if (delta !== 0) {
        await conn.execute(
          `UPDATE staff_employees
              SET holiday_taken = NVL(holiday_taken, 0) + :d,
                  holiday_balance = CASE WHEN holiday_allocation IS NULL THEN holiday_balance
                                         ELSE holiday_allocation - (NVL(holiday_taken, 0) + :d) END
            WHERE employee_id = :emp`,
          { d: delta, emp: cur.employee_id });
      }
      await conn.commit();
      return { ok: true };
    });
    if (out.notFound) return res.status(404).json({ ok: false, error: 'Request not found' });
    res.json({ ok: true });
  } catch (err) {
    console.error('staff leave-requests status error', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- Lateness / illness reporting ----
app.post('/api/staff/lateness', staffAuthMiddleware, async (req, res) => {
  const { expectedTime, reason } = req.body || {};
  try {
    await withConnection(async (conn) => {
      await conn.execute(
        `INSERT INTO staff_lateness_reports (employee_id, expected_time, reason)
         VALUES (:emp, :et, :reason)`,
        { emp: req.staffUser.employeeId, et: expectedTime || null, reason: reason || null }
      );
      await conn.commit();
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('staff lateness error', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/staff/illness', staffAuthMiddleware, async (req, res) => {
  const { expectedReturn, reason } = req.body || {};
  try {
    await withConnection(async (conn) => {
      await conn.execute(
        `INSERT INTO staff_illness_reports (employee_id, expected_return, reason)
         VALUES (:emp, TO_DATE(:er,'YYYY-MM-DD'), :reason)`,
        { emp: req.staffUser.employeeId, er: expectedReturn || null, reason: reason || null }
      );
      await conn.commit();
    });
    res.json({ ok: true });
  } catch (err) {
    console.error('staff illness error', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ---- ONE-TIME SETUP: seed a default password (= the employee's own Staff ID)
//      for every staff_employees row that doesn't have a staff_auth row yet.
//      Protected by STAFF_SEED_SECRET (set this env var on Render first).
//      Call once after importing employee data, then consider removing this
//      route or rotating STAFF_SEED_SECRET so it can't be called again. ----
app.post('/api/staff/seed-default-passwords', async (req, res) => {
  const { admin_secret } = req.body || {};
  if (!process.env.STAFF_SEED_SECRET || admin_secret !== process.env.STAFF_SEED_SECRET) {
    return res.status(403).json({ ok: false, error: 'Not permitted' });
  }
  try {
    const seededIds = await withConnection(async (conn) => {
      const empRs = await conn.execute(`SELECT employee_id FROM staff_employees`);
      const empIds = lower(empRs.rows).map(r => r.employee_id);
      const authRs = await conn.execute(`SELECT employee_id FROM staff_auth`);
      const haveAuth = new Set(lower(authRs.rows).map(r => r.employee_id));
      const toSeed = empIds.filter(id => !haveAuth.has(id));
      for (const id of toSeed) {
        const hash = await bcrypt.hash(String(id), 10); // default password = the employee's own Staff ID
        await conn.execute(
          `INSERT INTO staff_auth (employee_id, password_hash) VALUES (:id, :hash)`,
          { id, hash }
        );
      }
      await conn.commit();
      return toSeed;
    });
    res.json({ ok: true, seeded_count: seededIds.length, seeded_ids: seededIds });
  } catch (err) {
    console.error('staff seed-default-passwords error', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ===========================================================
   RESTAURANT ORDERS
   A separate, lightweight ordering flow for wholesale restaurant
   customers: they sign in with a short passcode (not a staff login),
   then build an order across three steps — what they bought in the
   last week, what they bought in the last 3 months, and what similar
   customers are buying — before reviewing and submitting.

   Requires these tables (see restaurant_orders_schema.sql):
     RESTAURANT_CUSTOMERS  — admin-managed: customer_id, name, passcode
     RESTAURANT_ORDERS     — submitted order headers
     RESTAURANT_ORDER_ITEMS — submitted order lines
     VACUSTOMERS            — synced from Firebird like VESALES/VESTOCK
                               (TRANSID, CUSTID, CUST_NAME) — this is what
                               links a sale (VESALES.TRANSID) to the
                               customer who bought it. Until your
                               Firebird sync (test_oracle.py) populates
                               this, every customer's order history will
                               come back empty — that's a data problem,
                               not a bug in these endpoints.
   =========================================================== */

// ---- Restaurant customer auth: passcode -> short-lived JWT (separate
//      token "type" from staff tokens, so one can't be used as the other) ----
async function restaurantAuthMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not signed in' });
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
    if (payload.type !== 'restaurant') throw new Error('wrong token type');
  } catch (e) {
    return res.status(401).json({ error: 'Session expired — please enter your passcode again' });
  }
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT CUSTOMER_ID, CUSTOMER_NAME, ACTIVE, NVL(TOKEN_VERSION, 0) AS TOKEN_VERSION
         FROM RESTAURANT_CUSTOMERS WHERE CUSTOMER_ID = :id`,
      { id: payload.customerId }
    ));
    const customer = lower(result.rows)[0];
    if (!customer || Number(customer.active) !== 1) {
      return res.status(401).json({ error: 'Session expired — please enter your passcode again' });
    }
    if (Number(customer.token_version) !== Number(payload.tv || 0)) {
      return res.status(401).json({ error: 'Session expired — please enter your passcode again' });
    }
    req.restaurantUser = {
      type: 'restaurant',
      customerId: customer.customer_id,
      customerName: customer.customer_name,
      tv: Number(customer.token_version)
    };
    next();
  } catch (e) {
    console.error('restaurantAuthMiddleware error', e);
    return res.status(500).json({ error: 'Could not check this session' });
  }
}

async function customerPasscodeMatches(stored, typed) {
  const value = String(typed || '').trim();
  const hash = String(stored || '');
  if (!value || !hash) return false;
  if (hash.startsWith('$2')) {
    try { return await bcrypt.compare(value, hash); } catch (e) { return false; }
  }
  const ab = Buffer.from(hash);
  const bb = Buffer.from(value);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

app.post('/api/restaurant/login', async (req, res) => {
  const { passcode } = req.body || {};
  if (!passcode || !passcode.trim()) return res.status(400).json({ error: 'Enter your passcode' });
  try {
    const customer = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT CUSTOMER_ID, CUSTOMER_NAME, PASSCODE, NVL(TOKEN_VERSION, 0) AS TOKEN_VERSION
           FROM RESTAURANT_CUSTOMERS WHERE ACTIVE = 1`
      );
      for (const row of lower(result.rows)) {
        if (await customerPasscodeMatches(row.passcode, passcode)) return row;
      }
      return null;
    });
    if (!customer) return res.status(401).json({ error: 'Passcode not recognised — check with Hallan if you think this is wrong' });
    let tv = Number(customer.token_version) || 0;
    if (!String(customer.passcode).startsWith('$2')) {
      tv += 1;
      const hash = await bcrypt.hash(String(passcode).trim(), 10);
      await withConnection(conn => conn.execute(
        `UPDATE RESTAURANT_CUSTOMERS
            SET PASSCODE = :hash, TOKEN_VERSION = :tv, UPDATED_AT = SYSTIMESTAMP
          WHERE CUSTOMER_ID = :id`,
        { hash, tv, id: customer.customer_id },
        { autoCommit: true }
      ));
    }
    const token = jwt.sign(
      { type: 'restaurant', customerId: customer.customer_id, customerName: customer.customer_name, tv },
      JWT_SECRET,
      { expiresIn: '8h' }
    );
    res.json({ ok: true, token, customer_id: customer.customer_id, customer_name: customer.customer_name });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Admin: manage restaurant customers & their passcodes (password-gated, see above) ----
app.get('/api/restaurant/admin/customers', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT CUSTOMER_ID, CUSTOMER_NAME, ACTIVE FROM RESTAURANT_CUSTOMERS ORDER BY CUSTOMER_NAME`
    ));
    res.json({ items: lower(result.rows).map(c => ({ ...c, has_passcode: true })) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.post('/api/restaurant/admin/customers', async (req, res) => {
  // Upsert by customer_id. A new customer needs a passcode. An edit may
  // leave it blank, which keeps the stored hash and does not echo it back.
  // Setting a passcode replaces the hash and ends that customer's sessions.
  const { customer_id, customer_name, passcode, active } = req.body || {};
  const name = String(customer_name || '').trim();
  const nextPasscode = String(passcode || '').trim();
  if (!customer_id || !name) {
    return res.status(400).json({ error: 'customer_id and customer_name are required' });
  }
  try {
    const existing = await withConnection(conn => conn.execute(
      `SELECT CUSTOMER_ID FROM RESTAURANT_CUSTOMERS WHERE CUSTOMER_ID = :id`,
      { id: customer_id }
    ));
    const isNew = existing.rows.length === 0;
    if (isNew && !nextPasscode) {
      return res.status(400).json({ error: 'A passcode is required for a new customer' });
    }
    const activeFlag = active === false ? 0 : 1;
    if (!nextPasscode) {
      await withConnection(conn => conn.execute(
        `UPDATE RESTAURANT_CUSTOMERS
            SET CUSTOMER_NAME = :name, ACTIVE = :active, UPDATED_AT = SYSTIMESTAMP
          WHERE CUSTOMER_ID = :id`,
        { id: customer_id, name, active: activeFlag },
        { autoCommit: true }
      ));
    } else {
      const hash = await bcrypt.hash(nextPasscode, 10);
      await withConnection(conn => conn.execute(
        `MERGE INTO RESTAURANT_CUSTOMERS r
         USING (SELECT :id AS k FROM dual) d
         ON (r.CUSTOMER_ID = d.k)
         WHEN MATCHED THEN UPDATE SET r.CUSTOMER_NAME = :name, r.PASSCODE = :passcode,
                                       r.ACTIVE = :active, r.TOKEN_VERSION = NVL(r.TOKEN_VERSION, 0) + 1,
                                       r.UPDATED_AT = SYSTIMESTAMP
         WHEN NOT MATCHED THEN INSERT (CUSTOMER_ID, CUSTOMER_NAME, PASSCODE, ACTIVE, TOKEN_VERSION)
                                VALUES (:id, :name, :passcode, :active, 0)`,
        { id: customer_id, name, passcode: hash, active: activeFlag },
        { autoCommit: true }
      ));
    }
    if (active === false && !nextPasscode) {
      await withConnection(conn => conn.execute(
        `UPDATE RESTAURANT_CUSTOMERS SET TOKEN_VERSION = NVL(TOKEN_VERSION, 0) + 1 WHERE CUSTOMER_ID = :id`,
        { id: customer_id },
        { autoCommit: true }
      ));
    }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.delete('/api/restaurant/admin/customers/:id', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM RESTAURANT_CUSTOMERS WHERE CUSTOMER_ID = :id`,
      { id: req.params.id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Shared helpers for building an order-step item list ----
async function customerHistoryItems(conn, customerId, sinceDays) {
  const result = await conn.execute(
    `SELECT s.STOCKID, st.NAME AS ITEM_NAME, SUM(s.SELL_QTY) AS QTY
     FROM VACUSTOMERS c
     JOIN VESALES s ON s.TRANSID = c.TRANSID
     JOIN VESTOCK st ON st.STOCKID = s.STOCKID
     WHERE c.CUSTID = :customerId
       AND s.TRANS_DATE >= (SYSDATE - :sinceDays)
     GROUP BY s.STOCKID, st.NAME
     ORDER BY st.NAME`,
    { customerId, sinceDays }
  );
  return lower(result.rows);
}
async function otherCustomersPopularItems(conn, customerId, sinceDays, limit) {
  // Excludes anything this same customer has already bought in the same window,
  // so this step surfaces genuinely new suggestions rather than repeating steps 1/2.
  const result = await conn.execute(
    `SELECT s.STOCKID, st.NAME AS ITEM_NAME, SUM(s.SELL_QTY) AS QTY, COUNT(DISTINCT c.CUSTID) AS CUSTOMER_COUNT
     FROM VACUSTOMERS c
     JOIN VESALES s ON s.TRANSID = c.TRANSID
     JOIN VESTOCK st ON st.STOCKID = s.STOCKID
     WHERE c.CUSTID != :customerId
       AND s.TRANS_DATE >= (SYSDATE - :sinceDays)
       AND s.STOCKID NOT IN (
         SELECT s2.STOCKID FROM VACUSTOMERS c2 JOIN VESALES s2 ON s2.TRANSID = c2.TRANSID
         WHERE c2.CUSTID = :customerId AND s2.TRANS_DATE >= (SYSDATE - :sinceDays)
       )
     GROUP BY s.STOCKID, st.NAME
     ORDER BY CUSTOMER_COUNT DESC, QTY DESC
     FETCH FIRST :lim ROWS ONLY`,
    { customerId, sinceDays, lim: limit }
  );
  return lower(result.rows);
}
// Adds department + Trade 3 price and whether it's in stock right now (used to
// flag a substitute prompt — the actual quantity is never shown to the
// customer, only whether it's zero or not). PRICE_NET is only corrected
// (÷1.2) for the rows where PRICE_VAT = 0 despite VATID = 1 — see the fuller
// explanation on the /api/wholesale/pricing query above, same underlying
// data issue.
// Department comes from two places: WHOLESALE_PRICING (matched by name) for
// items in the Wholesale catalog — those also carry a Trade 3 price — and,
// for everything else, VESTOCK.DEPTID -> VEDEPTS.NAME (every product has a
// real department there, whether or not it's on the Wholesale price list).
// is_wholesale lets the frontend list Wholesale departments before everything
// else, since those are the departments this customer base actually shops.
async function enrichWithWholesaleMeta(conn, items) {
  if (items.length === 0) return items;
  const idBinds = {};
  const idPlaceholders = items.map((it, i) => { idBinds['id' + i] = it.stockid; return ':id' + i; }).join(',');
  const result = await conn.execute(
    `SELECT s.STOCKID, s.QUANTITY, d.NAME AS DEPT_NAME, wp.DEPARTMENT_NAME AS WHOLESALE_DEPT_NAME,
            CASE WHEN wp.VATID = 1 AND wp.PRICE_VAT = 0 THEN wp.PRICE_NET / 1.2 ELSE wp.PRICE_NET END AS PRICE_NET,
            wp.VATID,
            CASE WHEN si.STOCKID IS NOT NULL THEN 1 ELSE 0 END AS HAS_IMAGE
     FROM VESTOCK s
     LEFT JOIN VEDEPTS d ON d.DEPTID = s.DEPTID
     LEFT JOIN WHOLESALE_PRICING wp ON UPPER(TRIM(wp.STOCK_NAME)) = UPPER(TRIM(s.NAME))
     LEFT JOIN STOCK_IMAGES si ON si.STOCKID = s.STOCKID
     WHERE s.STOCKID IN (${idPlaceholders})`,
    idBinds
  );
  const meta = new Map(lower(result.rows).map(r => [r.stockid, r]));
  return items.map(it => {
    const m = meta.get(it.stockid) || {};
    return {
      stockid: it.stockid,
      item_name: it.item_name,
      qty_last_bought: it.qty,
      customer_count: it.customer_count || null,
      department_name: m.wholesale_dept_name || m.dept_name || 'Other',
      is_wholesale: !!m.wholesale_dept_name,
      trade_price: (m.price_net === undefined || m.price_net === null) ? null : Number(m.price_net),
      is_vat: m.vatid === 1,
      in_stock: Number(m.quantity || 0) > 0,
      image_url: m.has_image ? ('/api/stock-images/' + it.stockid) : null
    };
  });
}

// ---- Product photo for one item, synced from Vector (Firebird VESTOCKIMAGES
//      + VEIMAGES) into Oracle STOCK_IMAGES by test_oracle.py. Served plain
//      (no restaurantAuthMiddleware) so it can be used directly as an <img
//      src>, which can't send an Authorization header — the photo itself
//      isn't sensitive, only the ordering flow around it is passcode-gated.
//      Cached hard since MD5HASH-driven sync means the same bytes only ever
//      change when the actual photo does. ----
app.get('/api/stock-images/:stockid', async (req, res) => {
  const id = Number(req.params.stockid);
  if (!Number.isFinite(id)) return res.status(404).end();
  try {
    const got = await shReadPhotoFile('till/' + id + '.jpg');
    if (!got) return res.status(404).end();
    res.set('Content-Type', got.mime || 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=300');
    res.send(got.buffer);
  } catch (e) { console.error(e); res.status(404).end(); }
});

app.get('/api/restaurant/order/week', restaurantAuthMiddleware, async (req, res) => {
  try {
    const items = await withConnection(async conn => {
      const raw = await customerHistoryItems(conn, req.restaurantUser.customerId, 7);
      return enrichWithWholesaleMeta(conn, raw);
    });
    res.json({ items });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.get('/api/restaurant/order/three-month', restaurantAuthMiddleware, async (req, res) => {
  try {
    const items = await withConnection(async conn => {
      const raw = await customerHistoryItems(conn, req.restaurantUser.customerId, 90);
      return enrichWithWholesaleMeta(conn, raw);
    });
    res.json({ items });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.get('/api/restaurant/order/suggested', restaurantAuthMiddleware, async (req, res) => {
  try {
    const items = await withConnection(async conn => {
      const raw = await otherCustomersPopularItems(conn, req.restaurantUser.customerId, 90, 40);
      return enrichWithWholesaleMeta(conn, raw);
    });
    res.json({ items });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Substitute suggestions for an out-of-stock item: reuses the same lenient,
//      word-based fuzzy matcher as the main Stock Info search, restricted to
//      items that are actually in stock right now. ----
app.get('/api/restaurant/order/substitutes', restaurantAuthMiddleware, async (req, res) => {
  const q = (req.query.item || '').trim();
  if (!q) return res.json({ items: [] });
  try {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const binds = {};
    const matchExprs = words.map((w, i) => {
      binds['w' + i] = w;
      return `CASE WHEN UPPER(NAME) LIKE '%' || UPPER(:w${i}) || '%' THEN 1 ELSE 0 END`;
    });
    const orClauses = words.map((w, i) => `UPPER(NAME) LIKE '%' || UPPER(:w${i}) || '%'`).join(' OR ');
    const matchCountExpr = matchExprs.join(' + ');
    const result = await withConnection(conn => conn.execute(
      `SELECT STOCKID, NAME FROM (
         SELECT STOCKID, NAME, (${matchCountExpr}) AS MATCH_COUNT
         FROM VESTOCK
         WHERE QUANTITY > 0 AND UPPER(NAME) != UPPER(:fullQ) AND (${orClauses})
       )
       ORDER BY MATCH_COUNT DESC
       FETCH FIRST 200 ROWS ONLY`,
      { ...binds, fullQ: q }
    ));
    const candidates = lower(result.rows);
    const scored = candidates
      .map(row => ({ row, score: scoreMatch(q, row.name) }))
      .filter(x => x.score !== null)
      .sort((a, b) => b.score.matchedCount - a.score.matchedCount || a.score.distance - b.score.distance)
      .slice(0, 4)
      .map(x => ({ stockid: x.row.stockid, item_name: x.row.name }));
    const items = await withConnection(conn => enrichWithWholesaleMeta(conn, scored.map(s => ({ stockid: s.stockid, item_name: s.item_name, qty: null }))));
    res.json({ items });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Step 4, "Search & Add Items": free search across the whole catalog (not
//      scoped to this customer's history), for anything the first three steps
//      didn't happen to surface. Same lenient word-matching as substitutes
//      above, but without the QUANTITY > 0 filter — an out-of-stock result
//      here still shows up with the same "may be out of stock" flag the other
//      steps use, rather than being hidden entirely. ----
app.get('/api/restaurant/order/search', restaurantAuthMiddleware, async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q || q.length < 2) return res.json({ items: [] });
  try {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const binds = {};
    const matchExprs = words.map((w, i) => {
      binds['w' + i] = w;
      return `CASE WHEN UPPER(NAME) LIKE '%' || UPPER(:w${i}) || '%' THEN 1 ELSE 0 END`;
    });
    const orClauses = words.map((w, i) => `UPPER(NAME) LIKE '%' || UPPER(:w${i}) || '%'`).join(' OR ');
    const matchCountExpr = matchExprs.join(' + ');
    const result = await withConnection(conn => conn.execute(
      `SELECT STOCKID, NAME FROM (
         SELECT STOCKID, NAME, (${matchCountExpr}) AS MATCH_COUNT
         FROM VESTOCK
         WHERE (${orClauses})
       )
       ORDER BY MATCH_COUNT DESC
       FETCH FIRST 300 ROWS ONLY`,
      binds
    ));
    const candidates = lower(result.rows);
    const scored = candidates
      .map(row => ({ row, score: scoreMatch(q, row.name) }))
      .filter(x => x.score !== null)
      .sort((a, b) => b.score.matchedCount - a.score.matchedCount || a.score.distance - b.score.distance)
      .slice(0, 30)
      .map(x => ({ stockid: x.row.stockid, item_name: x.row.name, qty: null }));
    const items = await withConnection(conn => enrichWithWholesaleMeta(conn, scored));
    res.json({ items });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// The price of record is the wholesale catalogue, never a number the
// browser sent. A line we cannot price is refused, not stored as null
// for the XML export to treat as the price.
app.post('/api/restaurant/order/submit', restaurantAuthMiddleware, async (req, res) => {
  const { items } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Add at least one item before submitting' });
  }
  if (items.some(it => !it || !it.stockid)) {
    return res.status(400).json({ error: 'Every line needs a catalogue item. Remove anything added by name only.' });
  }
  try {
    const saved = await withConnection(async conn => {
      const enriched = await enrichWithWholesaleMeta(conn, items.map(it => ({
        stockid: it.stockid,
        item_name: it.item_name,
        qty: it.qty
      })));
      const priced = [];
      for (let i = 0; i < items.length; i++) {
        const src = items[i];
        const meta = enriched[i] || {};
        const price = meta.trade_price;
        if (price === null || price === undefined || Number.isNaN(Number(price))) {
          const err = new Error(`No catalogue price for ${src.item_name || src.stockid}`);
          err.statusCode = 400;
          throw err;
        }
        priced.push({
          stockid: src.stockid,
          item_name: meta.item_name || src.item_name,
          qty: src.qty,
          trade_price: Number(price),
          is_vat: !!meta.is_vat,
          department_name: meta.department_name || '',
          source: src.source || 'OTHER',
          note: src.note || null,
          unit: src.unit || null
        });
      }
      const headerResult = await conn.execute(
        `INSERT INTO RESTAURANT_ORDERS (CUSTOMER_ID, CUSTOMER_NAME)
         VALUES (:customerId, :customerName)
         RETURNING ORDER_ID INTO :new_id`,
        {
          customerId: req.restaurantUser.customerId,
          customerName: req.restaurantUser.customerName,
          new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        }
      );
      const newOrderId = headerResult.outBinds.new_id[0];
      for (const it of priced) {
        await conn.execute(
          `INSERT INTO RESTAURANT_ORDER_ITEMS (ORDER_ID, STOCKID, ITEM_NAME, QTY, TRADE_PRICE, SOURCE, NOTES)
           VALUES (:orderId, :stockid, :itemName, :qty, :tradePrice, :source, :notes)`,
          {
            orderId: newOrderId,
            stockid: it.stockid,
            itemName: it.item_name,
            qty: it.qty,
            tradePrice: it.trade_price,
            source: it.source,
            notes: it.note
          }
        );
      }
      await conn.commit();
      return { orderId: newOrderId, items: priced };
    });
    res.json({ ok: true, order_id: saved.orderId, items: saved.items });
  } catch (e) {
    if (e.statusCode === 400) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Pull-based XML export, called by order-xml-puller.js running on the
//      shop PC (NOT by the browser/customer). Returns every order not yet
//      exported, each with its items and pre-built XML. Locked down with a
//      shared secret header rather than the customer JWT middleware, since
//      the caller here is a local script, not a signed-in customer. ----
app.get('/api/restaurant/orders/pending-xml', requireLocalSyncSecret, async (req, res) => {
  try {
    const orders = await withConnection(async conn => {
      const headerResult = await conn.execute(
        `SELECT ORDER_ID, CUSTOMER_ID, CUSTOMER_NAME
         FROM RESTAURANT_ORDERS
         WHERE NVL(XML_EXPORTED, 0) = 0
         ORDER BY ORDER_ID`
      );
      const headers = lower(headerResult.rows);
      const out = [];
      for (const h of headers) {
        const itemsResult = await conn.execute(
          `SELECT i.STOCKID, i.ITEM_NAME, i.QTY, i.TRADE_PRICE, i.SOURCE, i.NOTES,
                  (SELECT MAX(ss.STOCKNO) FROM SUPPLIER_STOCK ss
                    WHERE ss.STOCKID = i.STOCKID
                      AND ss.STOCKNO IS NOT NULL
                      AND NVL(ss.PREFERRED, 0) = (
                        SELECT MAX(NVL(p.PREFERRED, 0))
                          FROM SUPPLIER_STOCK p
                         WHERE p.STOCKID = i.STOCKID
                           AND p.STOCKNO IS NOT NULL
                      )) AS STOCKNO
             FROM RESTAURANT_ORDER_ITEMS i
            WHERE i.ORDER_ID = :orderId`,
          { orderId: h.order_id }
        );
        const items = lower(itemsResult.rows);
        const xml = buildOrderXml(h.order_id, h.customer_id, h.customer_name, items);
        out.push({
          order_id: h.order_id,
          file_name: `${h.customer_id}-order-${h.order_id}.xml`,
          xml
        });
      }
      return out;
    });
    res.json({ orders });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Marks one order as exported once order-xml-puller.js has
//      successfully written its XML file to the shop PC's local disk, so
//      it isn't handed back again on the next poll. ----
app.post('/api/restaurant/orders/:id/mark-exported', requireLocalSyncSecret, async (req, res) => {
  try {
    await withConnection(async conn => {
      await conn.execute(
        `UPDATE RESTAURANT_ORDERS SET XML_EXPORTED = 1 WHERE ORDER_ID = :orderId`,
        { orderId: req.params.id }
      );
      await conn.commit();
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ===========================================================
   MANAGEMENT — shelf-check checklist
   A separate, simple named-login area (not the staff picking login, not
   the Wholesale/Restaurant single shared passwords) for managers to walk
   the whole store, tick off each location as checked, and see who
   checked it and when. Deliberately NOT linked to LOCATION_ZONES /
   LOCATION_SHELVES / LOCATION_ROWS (the Store Locations feature used for
   shelf replenishment) — those cover specific shelving for stock
   picking; this covers the whole store for a walk-through checklist, a
   different purpose with its own simpler two-level Zone -> Location
   shape (no shelves/rows).

   Requires MANAGEMENT_USERS, CHECKLIST_ZONES, CHECKLIST_LOCATIONS,
   CHECKLIST_CHECKS — see management_schema.sql, which also seeds the
   first login (name "Hallan", password "hallan2026").
   =========================================================== */
async function managementAuthMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not signed in' });
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
    if (payload.type !== 'management') throw new Error('wrong token type');
  } catch (e) {
    return res.status(401).json({ error: 'Session expired — please sign in again' });
  }
  if (!tokenIsFresh(payload)) {
    return res.status(401).json({ error: 'Session expired — please sign in again' });
  }
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT USER_ID, NAME, NVL(TOKEN_VERSION, 0) AS TOKEN_VERSION FROM MANAGEMENT_USERS WHERE USER_ID = :id`,
      { id: payload.userId }
    ));
    const user = lower(result.rows)[0];
    if (!user || Number(user.token_version) !== Number(payload.tv || 0)) {
      return res.status(401).json({ error: 'Session expired — please sign in again' });
    }
    req.managementUser = { type: 'management', userId: user.user_id, name: user.name, tv: Number(user.token_version) };
    next();
  } catch (e) {
    console.error('managementAuthMiddleware error', e);
    return res.status(500).json({ error: 'Could not check this session' });
  }
}

app.post('/api/management/login', async (req, res) => {
  const { name, password } = req.body || {};
  if (!name || !password) return res.status(400).json({ error: 'Name and password are required' });
  try {
    const user = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT USER_ID, NAME, PASSWORD_HASH, NVL(TOKEN_VERSION, 0) AS TOKEN_VERSION
           FROM MANAGEMENT_USERS WHERE UPPER(NAME) = UPPER(:name)`,
        { name: name.trim() }
      );
      const rows = lower(result.rows);
      return rows.length ? rows[0] : null;
    });
    if (!user || !verifyPasswordAgainstStored(password, user.password_hash)) {
      return res.status(401).json({ error: 'Name or password is incorrect' });
    }
    // Seeded/legacy rows may still be plaintext (no ':') — upgrade to a proper
    // hash the moment they successfully log in with it, same as elsewhere in this file.
    if (!user.password_hash.includes(':')) {
      await withConnection(conn => conn.execute(
        `UPDATE MANAGEMENT_USERS SET PASSWORD_HASH = :hash WHERE USER_ID = :id`,
        { hash: hashPassword(password), id: user.user_id },
        { autoCommit: true }
      ));
    }
    const token = jwt.sign(
      { type: 'management', userId: user.user_id, name: user.name, tv: Number(user.token_version) || 0 },
      JWT_SECRET,
      { expiresIn: '12h' }
    );
    res.json({ ok: true, token, name: user.name });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Add another manager login, once already signed in ----
app.post('/api/management/users', managementAuthMiddleware, async (req, res) => {
  const { name, password } = req.body || {};
  if (!name || !name.trim() || !password || !password.trim()) {
    return res.status(400).json({ error: 'Name and password are required' });
  }
  try {
    const existing = await withConnection(conn => conn.execute(
      `SELECT USER_ID FROM MANAGEMENT_USERS WHERE UPPER(NAME) = UPPER(:name)`,
      { name: name.trim() }
    ));
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'A user with that name already exists' });
    }
    await withConnection(conn => conn.execute(
      `INSERT INTO MANAGEMENT_USERS (NAME, PASSWORD_HASH) VALUES (:name, :hash)`,
      { name: name.trim(), hash: hashPassword(password.trim()) },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.get('/api/management/users', managementAuthMiddleware, async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT USER_ID, NAME, CREATED_AT FROM MANAGEMENT_USERS ORDER BY NAME`
    ));
    res.json({ users: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Zones ----
app.get('/api/management/zones', managementAuthMiddleware, async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT z.ZONE_ID, z.ZONE_NAME,
              (SELECT COUNT(*) FROM CHECKLIST_LOCATIONS l WHERE l.ZONE_ID = z.ZONE_ID) AS LOCATION_COUNT
       FROM CHECKLIST_ZONES z ORDER BY z.ZONE_NAME`
    ));
    res.json({ zones: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.post('/api/management/zones', managementAuthMiddleware, async (req, res) => {
  const { zone_name } = req.body || {};
  if (!zone_name || !zone_name.trim()) return res.status(400).json({ error: 'zone_name is required' });
  try {
    await withConnection(conn => conn.execute(
      `INSERT INTO CHECKLIST_ZONES (ZONE_NAME) VALUES (:name)`,
      { name: zone_name.trim() },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.delete('/api/management/zones/:id', managementAuthMiddleware, async (req, res) => {
  try {
    await withConnection(async conn => {
      await conn.execute(
        `DELETE FROM CHECKLIST_CHECKS WHERE LOCATION_ID IN (SELECT LOCATION_ID FROM CHECKLIST_LOCATIONS WHERE ZONE_ID = :id)`,
        { id: req.params.id }
      );
      await conn.execute(`DELETE FROM CHECKLIST_LOCATIONS WHERE ZONE_ID = :id`, { id: req.params.id });
      await conn.execute(`DELETE FROM CHECKLIST_ZONES WHERE ZONE_ID = :id`, { id: req.params.id });
      await conn.commit();
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Locations within a zone, each with its most recent check (if any) ----
app.get('/api/management/zones/:zoneId/locations', managementAuthMiddleware, async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT l.LOCATION_ID, l.LOCATION_NAME,
              (SELECT c.CHECKED_BY FROM CHECKLIST_CHECKS c WHERE c.LOCATION_ID = l.LOCATION_ID
                 ORDER BY c.CHECKED_AT DESC FETCH FIRST 1 ROW ONLY) AS LAST_CHECKED_BY,
              (SELECT c.CHECKED_AT FROM CHECKLIST_CHECKS c WHERE c.LOCATION_ID = l.LOCATION_ID
                 ORDER BY c.CHECKED_AT DESC FETCH FIRST 1 ROW ONLY) AS LAST_CHECKED_AT
       FROM CHECKLIST_LOCATIONS l
       WHERE l.ZONE_ID = :zoneId
       ORDER BY l.LOCATION_NAME`,
      { zoneId: req.params.zoneId }
    ));
    res.json({ locations: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.post('/api/management/zones/:zoneId/locations', managementAuthMiddleware, async (req, res) => {
  const { location_name } = req.body || {};
  if (!location_name || !location_name.trim()) return res.status(400).json({ error: 'location_name is required' });
  try {
    await withConnection(conn => conn.execute(
      `INSERT INTO CHECKLIST_LOCATIONS (ZONE_ID, LOCATION_NAME) VALUES (:zoneId, :name)`,
      { zoneId: req.params.zoneId, name: location_name.trim() },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.delete('/api/management/locations/:id', managementAuthMiddleware, async (req, res) => {
  try {
    await withConnection(async conn => {
      await conn.execute(`DELETE FROM CHECKLIST_CHECKS WHERE LOCATION_ID = :id`, { id: req.params.id });
      await conn.execute(`DELETE FROM CHECKLIST_LOCATIONS WHERE LOCATION_ID = :id`, { id: req.params.id });
      await conn.commit();
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Tick a location as checked: logs a new event (who + UK time via
//      SYSTIMESTAMP, which is already UK time — see process.env.TZ at the
//      top of this file) rather than overwriting a single "checked" flag,
//      so the check history is never lost, only ever added to. ----
app.post('/api/management/locations/:id/check', managementAuthMiddleware, async (req, res) => {
  try {
    const checkedAt = await withConnection(async conn => {
      await conn.execute(
        `INSERT INTO CHECKLIST_CHECKS (LOCATION_ID, CHECKED_BY) VALUES (:id, :checkedBy)`,
        { id: req.params.id, checkedBy: req.managementUser.name },
        { autoCommit: true }
      );
      const result = await conn.execute(
        `SELECT CHECKED_AT FROM CHECKLIST_CHECKS WHERE LOCATION_ID = :id ORDER BY CHECKED_AT DESC FETCH FIRST 1 ROW ONLY`,
        { id: req.params.id }
      );
      return lower(result.rows)[0].checked_at;
    });
    res.json({ ok: true, checked_by: req.managementUser.name, checked_at: checkedAt });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   WHATSAPP BROADCAST — saved contact lists + bulk send via Meta's own
   WhatsApp Business Cloud API. Sending directly through Meta (rather
   than a paid reseller like Twilio/360dialog) means there's no extra
   per-message markup on top of Meta's own rate — the cheapest way to
   send WhatsApp messages programmatically.
   Requires these tables (contacts now belong to a list, so a saved
   number can be organised into e.g. "General" / "VIP customers" /
   "Newsletter" instead of one flat address book):
     CREATE TABLE WHATSAPP_LISTS (
       LIST_ID    NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       NAME       VARCHAR2(200) NOT NULL,
       CREATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP
     );
     CREATE TABLE WHATSAPP_CONTACTS (
       CONTACT_ID NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       LIST_ID    NUMBER NOT NULL REFERENCES WHATSAPP_LISTS(LIST_ID) ON DELETE CASCADE,
       NAME       VARCHAR2(200) NOT NULL,
       PHONE      VARCHAR2(30) NOT NULL,   -- full international number, digits only (e.g. 447911123456)
       CREATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP
     );
   MIGRATING AN EXISTING WHATSAPP_CONTACTS TABLE (one that predates lists):
     CREATE TABLE WHATSAPP_LISTS (
       LIST_ID    NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       NAME       VARCHAR2(200) NOT NULL,
       CREATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP
     );
     ALTER TABLE WHATSAPP_CONTACTS ADD LIST_ID NUMBER;
     INSERT INTO WHATSAPP_LISTS (NAME) VALUES ('General');
     UPDATE WHATSAPP_CONTACTS SET LIST_ID = (SELECT LIST_ID FROM WHATSAPP_LISTS WHERE NAME = 'General') WHERE LIST_ID IS NULL;
     ALTER TABLE WHATSAPP_CONTACTS MODIFY LIST_ID NOT NULL;
     ALTER TABLE WHATSAPP_CONTACTS ADD CONSTRAINT FK_WA_CONTACTS_LIST FOREIGN KEY (LIST_ID) REFERENCES WHATSAPP_LISTS(LIST_ID) ON DELETE CASCADE;
     COMMIT;
   Also requires this table, one row per flyer, holding the saved default
   image (as a full data URL, e.g. "data:image/jpeg;base64,...") the Image
   message type falls back to when nothing is attached for that send:
     CREATE TABLE WHATSAPP_FLYER_IMAGES (
       FLYER_KEY   VARCHAR2(50) PRIMARY KEY,   -- 'colour' or 'veg'
       IMAGE_DATA  CLOB NOT NULL,
       FILENAME    VARCHAR2(300),
       UPDATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP
     );
   Also requires this table, one row per genuine incoming customer message —
   the webhook below writes to it so replies can be browsed in the portal's
   "Replies" tab instead of only ever appearing in the Render console log:
     CREATE TABLE WHATSAPP_INBOUND (
       INBOUND_ID  NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
       PHONE       VARCHAR2(30) NOT NULL,
       MSG_TYPE    VARCHAR2(30) NOT NULL,    -- WhatsApp's own type: 'text', 'image', 'document', 'button', etc.
       BODY        VARCHAR2(4000),           -- the text itself, or a bracketed placeholder like '[image]' for non-text messages
       RECEIVED_AT TIMESTAMP DEFAULT SYSTIMESTAMP,
       IS_READ     NUMBER(1) DEFAULT 0 NOT NULL
     );
   Requires these env vars — see developers.facebook.com/docs/whatsapp/cloud-api
   for how to get them (Meta Business Manager > WhatsApp > API Setup):
     WHATSAPP_ACCESS_TOKEN       — a permanent access token for a Meta System
                                    User with the whatsapp_business_messaging
                                    permission (the default token shown in API
                                    Setup expires in 24h — swap it for a
                                    permanent one before going live)
     WHATSAPP_PHONE_NUMBER_ID    — the "Phone number ID" of your sending number
     WHATSAPP_TEMPLATE_TEXT      — approved template name for a text-only send
                                    (body has one {{1}} variable for the message)
     WHATSAPP_TEMPLATE_DOCUMENT  — approved template name with a DOCUMENT header
                                    plus the same {{1}} body variable
     WHATSAPP_TEMPLATE_IMAGE_COLOUR — approved template name for the Wholesale
                                    Colour Flyer image send. Falls back to the
                                    older WHATSAPP_TEMPLATE_IMAGE if this isn't
                                    set, so an existing setup keeps working.
     WHATSAPP_TEMPLATE_IMAGE_VEG — approved template name for the Wholesale
                                    Veg Flyer image send (e.g. "veg_flyer").
     WHATSAPP_TEMPLATE_IMAGE     — legacy/back-compat name for the colour
                                    flyer template — only read when
                                    WHATSAPP_TEMPLATE_IMAGE_COLOUR isn't set.
     WHATSAPP_TEMPLATE_LANGUAGE  — language code the templates were submitted
                                    in, e.g. "en_GB" (defaults to en_GB below).
                                    Used for every template type unless
                                    overridden per-type below.
     WHATSAPP_TEMPLATE_LANGUAGE_TEXT / _DOCUMENT / _IMAGE_COLOUR / _IMAGE_VEG
                                  — optional per-type overrides for the line
                                    above (WHATSAPP_TEMPLATE_LANGUAGE_IMAGE is
                                    still read as a fallback for the colour
                                    flyer). Set one of these only if that
                                    particular template was approved under a
                                    different language than the others (Meta
                                    requires an exact language match per
                                    template — a mismatch fails with error
                                    #132001 "Template name does not exist in
                                    the translation", even though the
                                    template itself exists).
   WHY TEMPLATES, NOT FREE-TEXT: WhatsApp only allows free-form (non-template)
   messages to a contact who has messaged your business number within the last
   24 hours — that rule applies no matter how much you're willing to pay, it's
   an anti-spam rule Meta enforces on every account. An approved message
   template is Meta's own workaround: once a template is approved, you can
   send it to anyone, anytime, with no window requirement, and Meta simply
   bills you per delivered message. So every send below goes out as a
   template, with the typed message filling the template's {{1}} variable and
   (if there's an attachment) the file filling the template's media header.
   --------------------------------------------------------- */
// ---- Multi-number config ----
// Two WhatsApp numbers can be connected to this app at once:
//   'api'  — the original Cloud-API-only number, used for broadcasts to
//            non-regular customers. WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID.
//   'coex' — the coexistence number, linked via the Embedded Signup button
//            (/whatsapp-connect), also used day-to-day in the WhatsApp
//            Business app on a phone. WHATSAPP_COEX_ACCESS_TOKEN /
//            WHATSAPP_COEX_PHONE_NUMBER_ID.
// Every existing call site defaults to 'api' when no channel is passed, so
// broadcast sends and the wholesale schedule runner behave exactly as
// before with no changes needed at their call sites.
const WHATSAPP_CHANNELS = {
  api: {
    accessToken: () => process.env.WHATSAPP_ACCESS_TOKEN,
    phoneNumberId: () => process.env.WHATSAPP_PHONE_NUMBER_ID
  },
  coex: {
    accessToken: () => process.env.WHATSAPP_COEX_ACCESS_TOKEN,
    phoneNumberId: () => process.env.WHATSAPP_COEX_PHONE_NUMBER_ID
  }
};

function whatsappConfigured(channel = 'api') {
  const ch = WHATSAPP_CHANNELS[channel];
  return !!(ch && ch.accessToken() && ch.phoneNumberId());
}

// Given an inbound webhook's phone_number_id, works out which configured
// channel ('api' or 'coex') it belongs to, so a reply goes out from the
// same number the message came in on. Returns null if it matches neither
// (e.g. a channel that isn't configured yet).
function whatsappChannelForPhoneNumberId(phoneNumberId) {
  for (const [name, ch] of Object.entries(WHATSAPP_CHANNELS)) {
    if (phoneNumberId && ch.phoneNumberId() === phoneNumberId) return name;
  }
  return null;
}

async function whatsappApi(pathSuffix, options, channel = 'api') {
  const ch = WHATSAPP_CHANNELS[channel];
  if (!ch || !ch.accessToken() || !ch.phoneNumberId()) {
    throw new Error(`WhatsApp channel "${channel}" is not configured (missing access token or phone number ID env vars)`);
  }
  const url = `https://graph.facebook.com/v20.0/${ch.phoneNumberId()}${pathSuffix}`;
  const r = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${ch.accessToken()}`, ...(options.headers || {}) }
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (data && data.error && data.error.message) || `WhatsApp API error (${r.status})`;
    throw new Error(msg);
  }
  return data;
}
// ---- Lists: list all, with a live contact count per list ----
app.get('/api/whatsapp/lists', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT L.LIST_ID, L.NAME, COUNT(C.CONTACT_ID) AS CONTACT_COUNT
         FROM WHATSAPP_LISTS L
         LEFT JOIN WHATSAPP_CONTACTS C ON C.LIST_ID = L.LIST_ID
        GROUP BY L.LIST_ID, L.NAME
        ORDER BY L.NAME`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Lists: create ----
app.post('/api/whatsapp/lists', async (req, res) => {
  const { name } = req.body || {};
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'A list name is required' });
  }
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO WHATSAPP_LISTS (NAME) VALUES (:name) RETURNING LIST_ID INTO :new_id`,
      { name: name.trim(), new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
      { autoCommit: true }
    ));
    res.json({ new_id: result.outBinds.new_id[0] });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Lists: delete (contacts in it go too — see ON DELETE CASCADE on the FK) ----
app.delete('/api/whatsapp/lists/:id', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM WHATSAPP_LISTS WHERE LIST_ID = :id`,
      { id: req.params.id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Contacts: list, optionally scoped to one list ----
app.get('/api/whatsapp/contacts', async (req, res) => {
  const listId = req.query.list_id;
  try {
    const result = await withConnection(conn => conn.execute(
      listId
        ? `SELECT CONTACT_ID, LIST_ID, NAME, PHONE FROM WHATSAPP_CONTACTS WHERE LIST_ID = :listId ORDER BY NAME`
        : `SELECT CONTACT_ID, LIST_ID, NAME, PHONE FROM WHATSAPP_CONTACTS ORDER BY NAME`,
      listId ? { listId } : {}
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Contacts: add (saved permanently until explicitly removed) ----
app.post('/api/whatsapp/contacts', async (req, res) => {
  const { name, phone, list_id } = req.body || {};
  const cleanPhone = (phone || '').replace(/[^\d]/g, '');
  if (!name || !name.trim() || !cleanPhone || cleanPhone.length < 8 || !list_id) {
    return res.status(400).json({ error: 'name, a valid international phone number, and list_id are required' });
  }
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO WHATSAPP_CONTACTS (LIST_ID, NAME, PHONE) VALUES (:listId, :name, :phone) RETURNING CONTACT_ID INTO :new_id`,
      { listId: list_id, name: name.trim(), phone: cleanPhone, new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
      { autoCommit: true }
    ));
    res.json({ new_id: result.outBinds.new_id[0] });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Contacts: bulk import (CSV upload on the frontend, parsed there into
// [{name, phone}, ...]) — inserted one row at a time so a handful of bad
// or duplicate rows don't sink the whole file; the response reports back
// exactly what happened to each row. ----
app.post('/api/whatsapp/contacts/bulk', async (req, res) => {
  const { list_id, contacts } = req.body || {};
  if (!list_id || !Array.isArray(contacts) || contacts.length === 0) {
    return res.status(400).json({ error: 'list_id and a non-empty contacts array are required' });
  }
  try {
    const existingResult = await withConnection(conn => conn.execute(
      `SELECT PHONE FROM WHATSAPP_CONTACTS WHERE LIST_ID = :list_id`,
      { list_id }
    ));
    const existingPhones = new Set(lower(existingResult.rows).map(r => r.phone));
    let inserted = 0;
    const skipped = [];
    await withConnection(async conn => {
      for (const raw of contacts) {
        const name = ((raw && raw.name) || '').toString().trim();
        const phone = ((raw && raw.phone) || '').toString().replace(/[^\d]/g, '');
        if (!name || !phone || phone.length < 8) {
          skipped.push({ name: (raw && raw.name) || '', phone: (raw && raw.phone) || '', reason: 'invalid name or phone' });
          continue;
        }
        if (existingPhones.has(phone)) {
          skipped.push({ name, phone, reason: 'already in this list' });
          continue;
        }
        await conn.execute(
          `INSERT INTO WHATSAPP_CONTACTS (LIST_ID, NAME, PHONE) VALUES (:list_id, :name, :phone)`,
          { list_id, name, phone },
          { autoCommit: true }
        );
        existingPhones.add(phone);
        inserted++;
      }
    });
    res.json({ inserted, skipped });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Contacts: remove ----
app.delete('/api/whatsapp/contacts/:id', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM WHATSAPP_CONTACTS WHERE CONTACT_ID = :id`,
      { id: req.params.id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Webhook verification (Meta calls this once, when you click "Verify and save") ----
app.get('/api/whatsapp/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// ---- Webhook events (delivery statuses, incoming replies, template approval updates) ----
// Nobody actively monitors this inbox, so every genuine incoming message gets
// an instant auto-reply pointing the customer to a number that IS watched.
// This is a plain free-text send, not a template — WhatsApp allows any
// business-initiated free text within 24h of the customer's own message, no
// Meta approval needed, so it goes out immediately with zero review delay.
//
// The text itself lives in APP_SETTINGS (key WHATSAPP_AUTOREPLY_TEXT) instead
// of being hardcoded here, so it can be edited from the portal's Replies tab
// without a redeploy. If the row is missing (fresh install, or nobody has
// edited it yet), this default is used and is also what the portal shows as
// the starting point.
const DEFAULT_WHATSAPP_AUTOREPLY_TEXT = 'Thanks for your message! This number isn\'t regularly monitored — for queries please contact us on WhatsApp: https://wa.me/447718041859';

async function getWhatsappAutoreplyText(conn) {
  const stored = await getStoredSetting(conn, 'WHATSAPP_AUTOREPLY_TEXT');
  return stored || DEFAULT_WHATSAPP_AUTOREPLY_TEXT;
}

// GET returns the current text (or the default, if never customized) so the
// portal can show it in an editable box.
app.get('/api/whatsapp/autoreply-text', async (req, res) => {
  try {
    const text = await withConnection(conn => getWhatsappAutoreplyText(conn));
    res.json({ text });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// POST saves a new auto-reply text. Reuses the same APP_SETTINGS MERGE
// pattern as the wholesale/restaurant passwords above.
app.post('/api/whatsapp/autoreply-text', async (req, res) => {
  const text = (req.body && req.body.text || '').trim();
  if (!text) return res.status(400).json({ error: 'text is required' });
  if (text.length > 900) return res.status(400).json({ error: 'Message is too long (max 900 characters)' });
  try {
    await withConnection(conn => conn.execute(
      `MERGE INTO APP_SETTINGS s
       USING (SELECT 'WHATSAPP_AUTOREPLY_TEXT' AS k, :text AS v FROM dual) d
       ON (s.SETTING_KEY = d.k)
       WHEN MATCHED THEN UPDATE SET s.SETTING_VALUE = d.v
       WHEN NOT MATCHED THEN INSERT (SETTING_KEY, SETTING_VALUE) VALUES (d.k, d.v)`,
      { text },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Forward-to number: nobody carries a phone with the API number's
// WhatsApp app installed, so genuine incoming messages are also pushed out
// as a notification to a real, actively-carried WhatsApp number, so a
// person actually sees them arrive in their own WhatsApp app instead of
// relying on someone remembering to open the portal's Replies tab. The
// number itself is stored in APP_SETTINGS (key WHATSAPP_FORWARD_PHONE) so
// it can be changed from the portal without a redeploy, same pattern as
// the auto-reply text above. Falls back to the WHATSAPP_FORWARD_PHONE env
// var, then to the number Vahi asked for, if nobody has set it via the UI.
const DEFAULT_WHATSAPP_FORWARD_PHONE = '447398511060';

async function getWhatsappForwardPhone(conn) {
  const stored = await getStoredSetting(conn, 'WHATSAPP_FORWARD_PHONE');
  const raw = stored || process.env.WHATSAPP_FORWARD_PHONE || DEFAULT_WHATSAPP_FORWARD_PHONE || '';
  return raw.replace(/[^\d]/g, '');
}

app.get('/api/whatsapp/forward-phone', async (req, res) => {
  try {
    const phone = await withConnection(conn => getWhatsappForwardPhone(conn));
    res.json({ phone });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/whatsapp/forward-phone', async (req, res) => {
  const phone = ((req.body && req.body.phone) || '').replace(/[^\d]/g, '');
  if (!phone) return res.status(400).json({ error: 'phone is required' });
  if (phone.length < 8 || phone.length > 15) {
    return res.status(400).json({ error: 'That doesn\'t look like a valid number — digits only, with country code, e.g. 447398511060' });
  }
  try {
    await withConnection(conn => conn.execute(
      `MERGE INTO APP_SETTINGS s
       USING (SELECT 'WHATSAPP_FORWARD_PHONE' AS k, :phone AS v FROM dual) d
       ON (s.SETTING_KEY = d.k)
       WHEN MATCHED THEN UPDATE SET s.SETTING_VALUE = d.v
       WHEN NOT MATCHED THEN INSERT (SETTING_KEY, SETTING_VALUE) VALUES (d.k, d.v)`,
      { phone },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Pulls a human-readable line out of whatever shape a given WhatsApp message
// type happens to use — most customer replies are plain 'text', but button
// taps and list-menu replies (from any template that has them) use their own
// nested shapes instead of a top-level .text.body.
function extractInboundBody(msg) {
  const type = msg.type || 'unknown';
  if (type === 'text' && msg.text && msg.text.body) return msg.text.body;
  if (type === 'button' && msg.button && msg.button.text) return msg.button.text;
  if (type === 'interactive' && msg.interactive) {
    const br = msg.interactive.button_reply;
    const lr = msg.interactive.list_reply;
    if (br && br.title) return br.title;
    if (lr && lr.title) return lr.title;
  }
  return `[${type}]`;
}

// Saves one genuine incoming customer message so it shows up in the portal's
// Replies tab. Best-effort: a DB hiccup here must never stop the auto-reply
// below from going out, so failures are only logged, not thrown.
async function saveInboundMessage(phone, msg, channel) {
  try {
    const msgType = (msg.type || 'unknown').slice(0, 30);
    const body = extractInboundBody(msg).slice(0, 4000);
    await withConnection(conn => conn.execute(
      `INSERT INTO WHATSAPP_INBOUND (PHONE, MSG_TYPE, BODY, CHANNEL) VALUES (:phone, :msgType, :body, :channel)`,
      { phone, msgType, body, channel: channel || 'api' },
      { autoCommit: true }
    ));
  } catch (e) {
    console.error('Failed to save inbound WhatsApp message from', phone, ':', e.message);
  }
}

// Looks up a saved display name for a phone number from WHATSAPP_CONTACTS,
// if it happens to be in there (same lookup the Replies tab itself uses).
async function lookupContactName(phone) {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT MIN(NAME) AS NAME FROM WHATSAPP_CONTACTS WHERE PHONE = :phone`,
      { phone }
    ));
    const rows = lower(result.rows);
    return (rows.length && rows[0].name) || null;
  } catch (e) {
    console.error('lookupContactName failed for', phone, ':', e.message);
    return null;
  }
}

// Forwards one genuine incoming message on the (unmonitored) API number to
// a real WhatsApp number that IS carried/monitored, so it shows up in that
// person's own WhatsApp app in real time rather than only in the portal's
// Replies tab. Best-effort, same as saveInboundMessage above — a forwarding
// hiccup must never throw back into the webhook handler.
//
// This is a business-initiated message to a number that may not have
// messaged this WhatsApp Business Account recently, so the normal 24-hour
// free-form messaging window is often closed for it. This tries a plain
// free-text send first (works for free whenever that window happens to be
// open) and falls back to an approved message TEMPLATE if one is
// configured — WhatsApp requires a template for any business-initiated
// message sent outside that window, no way around it. To make delivery
// reliable rather than "only when the window happens to be open":
//   1. In Meta Business Manager > WhatsApp Manager > Message Templates,
//      create a UTILITY-category template (Utility, not Marketing — those
//      get much faster review and no extra throttling), e.g. named
//      "inbox_forward" with a body such as:
//        New message from {{1}} ({{2}}) at {{3}}:
//        {{4}}
//      and wait for Meta's approval (usually minutes to a few hours).
//   2. Set these as env vars on the server:
//        WHATSAPP_FORWARD_TEMPLATE          — the approved template's name
//        WHATSAPP_FORWARD_TEMPLATE_LANGUAGE — the language it was submitted
//                                              under (defaults to
//                                              WHATSAPP_TEMPLATE_LANGUAGE,
//                                              then 'en_GB')
// Until that template exists, forwarding will only get through on messages
// where the destination number has messaged this WhatsApp Business Account
// itself within the last 24 hours — otherwise it's logged (Render logs)
// and silently skipped, exactly like any other best-effort side effect
// here.
async function forwardInboundMessage(from, msg, waProfileName) {
  try {
    const forwardTo = await withConnection(conn => getWhatsappForwardPhone(conn));
    if (!forwardTo || forwardTo === from) return;

    const savedName = await lookupContactName(from);
    const name = savedName || waProfileName || 'Unknown';
    const body = extractInboundBody(msg);
    const time = new Date().toLocaleString('en-GB', { timeZone: 'Europe/London', dateStyle: 'short', timeStyle: 'short' });
    const text = `New message from ${name} (${from}) at ${time}:\n${body}`;

    try {
      await whatsappApi('/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to: forwardTo, type: 'text', text: { body: text } })
      }, 'api');
      return;
    } catch (freeTextError) {
      const templateName = process.env.WHATSAPP_FORWARD_TEMPLATE;
      if (!templateName) {
        console.error('Forward to', forwardTo, 'failed (no open 24h window) and WHATSAPP_FORWARD_TEMPLATE isn\'t set, so there\'s no fallback:', freeTextError.message);
        return;
      }
      const languageCode = process.env.WHATSAPP_FORWARD_TEMPLATE_LANGUAGE || process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en_GB';
      await whatsappApi('/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: forwardTo,
          type: 'template',
          template: {
            name: templateName,
            language: { code: languageCode },
            components: [{
              type: 'body',
              parameters: [
                { type: 'text', text: name },
                { type: 'text', text: from },
                { type: 'text', text: time },
                { type: 'text', text: body }
              ]
            }]
          }
        })
      }, 'api');
    }
  } catch (e) {
    console.error('forwardInboundMessage failed for', from, ':', e.message);
  }
}

// Verifies Meta's HMAC-SHA256 signature over the raw request body. Without
// this, anyone who finds the webhook URL can post fake events — which
// would write junk into WHATSAPP_INBOUND and trigger a real auto-reply
// from the business number to any phone number of their choosing.
function requireWhatsappSignature(req, res, next) {
  const secret = process.env.WHATSAPP_APP_SECRET;
  if (!secret) {
    console.error('[whatsapp] WHATSAPP_APP_SECRET is not set — webhook rejected');
    return res.status(500).end();
  }
  const header = req.headers['x-hub-signature-256'] || '';
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody || Buffer.alloc(0)).digest('hex');
  const headerBuf = Buffer.from(header);
  const expectedBuf = Buffer.from(expected);
  const signatureOk = headerBuf.length === expectedBuf.length && crypto.timingSafeEqual(headerBuf, expectedBuf);
  if (!signatureOk) {
    console.warn('[whatsapp] webhook rejected: missing/invalid X-Hub-Signature-256 (is WHATSAPP_APP_SECRET set and correct in both Render and the Meta App Dashboard?)');
    return res.status(403).end();
  }
  next();
}

app.post('/api/whatsapp/webhook', requireWhatsappSignature, (req, res) => {
  console.log('WhatsApp webhook event:', JSON.stringify(req.body));
  // Respond 200 immediately — Meta retries (and eventually disables the
  // subscription) if this doesn't return fast. The save + auto-reply send
  // below happen after, fire-and-forget, so neither delays this response.
  res.sendStatus(200);

  try {
    const entry = (req.body.entry || [])[0];
    const change = (entry && entry.changes || [])[0];
    const value = change && change.value;
    const messages = (value && value.messages) || [];
    // Which of our two numbers this message actually arrived on — Meta
    // includes this on every message so one shared webhook URL can serve
    // both the API-only number and the coexistence number at once.
    const incomingPhoneNumberId = value && value.metadata && value.metadata.phone_number_id;
    const channel = whatsappChannelForPhoneNumberId(incomingPhoneNumberId) || 'api';
    // Meta includes the sender's own WhatsApp display name alongside the
    // messages array (matched by wa_id), which is nicer to forward on than
    // a bare phone number when there's no saved contact for it.
    const contacts = (value && value.contacts) || [];
    // `messages` is only present on genuine incoming customer messages —
    // delivery/read status updates and template approval events use a
    // different payload shape (`statuses`, not `messages`), so this
    // condition alone keeps the save + auto-reply from firing on those.
    for (const msg of messages) {
      const from = msg.from;
      if (!from) continue;
      saveInboundMessage(from, msg, channel).catch(e => console.error('saveInboundMessage error:', e.message));

      // Auto-reply, and forwarding to a real monitored number, only on the
      // API-only number. The coexistence number is actively used by a
      // person in the WhatsApp Business app, so it's genuinely monitored —
      // sending the "not monitored" bounce-back (or a forward notification)
      // there would be pointless. Messages to the coexistence number are
      // still saved above so they show up in the portal's Replies tab.
      if (channel === 'api') {
        const contactEntry = contacts.find(c => c.wa_id === from);
        const waProfileName = contactEntry && contactEntry.profile && contactEntry.profile.name;
        forwardInboundMessage(from, msg, waProfileName).catch(e => console.error('forwardInboundMessage error:', e.message));

        withConnection(conn => getWhatsappAutoreplyText(conn))
          .catch(e => { console.error('Failed to load autoreply text, using default:', e.message); return DEFAULT_WHATSAPP_AUTOREPLY_TEXT; })
          .then(autoreplyText => whatsappApi('/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              to: from,
              type: 'text',
              text: { body: autoreplyText }
            })
          }, channel))
          .catch(e => console.error('Auto-reply send failed for', from, e.message));
      }
    }
  } catch (e) {
    // Never let a malformed/unexpected webhook payload crash the process —
    // this whole block is best-effort on top of the 200 already sent above.
    console.error('Auto-reply handling error:', e.message);
  }
});

// ---- Inbound: list recent customer replies, newest first, with the saved
// contact name attached wherever the phone matches a saved contact. Capped
// at the most recent 200 — plenty for a "did anyone reply" check; older
// messages are still in the table and in Render's logs if ever needed. ----
app.get('/api/whatsapp/inbound', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT i.INBOUND_ID, i.PHONE, i.MSG_TYPE, i.BODY, i.RECEIVED_AT, i.IS_READ, i.CHANNEL,
              (SELECT MIN(c.NAME) FROM WHATSAPP_CONTACTS c WHERE c.PHONE = i.PHONE) AS CONTACT_NAME
         FROM WHATSAPP_INBOUND i
        ORDER BY i.RECEIVED_AT DESC
        FETCH FIRST 200 ROWS ONLY`
    ));
    const items = lower(result.rows);
    res.json({ items, unread_count: items.filter(m => !m.is_read).length });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Inbound: mark a single reply as read ----
app.post('/api/whatsapp/inbound/:id/read', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `UPDATE WHATSAPP_INBOUND SET IS_READ = 1 WHERE INBOUND_ID = :id`,
      { id: req.params.id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
// ---- Inbound: mark every unread reply as read in one go, for one number ----
app.post('/api/whatsapp/inbound/read-all', async (req, res) => {
  const channel = ['api', 'coex'].includes(req.body && req.body.channel) ? req.body.channel : 'api';
  try {
    await withConnection(conn => conn.execute(
      `UPDATE WHATSAPP_INBOUND SET IS_READ = 1 WHERE IS_READ = 0 AND CHANNEL = :channel`,
      { channel },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Embedded Signup code exchange — used once per number, from the
// /whatsapp-connect page, to link coexistence for a new number. Exchanges
// the short-lived code (30 second TTL) for a permanent business token via
// Meta's own oauth endpoint. Doesn't touch Oracle or the existing broadcast
// feature at all — it only logs the result so you can copy the token and
// phone_number_id into WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID
// yourself. Requires WHATSAPP_APP_SECRET as an env var (App Dashboard >
// App settings > Basic > App secret — different from WHATSAPP_ACCESS_TOKEN).
app.post('/api/whatsapp/embedded-signup/exchange', async (req, res) => {
  const { code, phone_number_id, waba_id } = req.body || {};
  if (!code) return res.status(400).json({ error: 'Missing code' });
  if (!process.env.WHATSAPP_APP_SECRET) {
    return res.status(500).json({ error: 'WHATSAPP_APP_SECRET is not set as an environment variable yet.' });
  }

  try {
    const params = new URLSearchParams({
      client_id: '1834320277742646',
      client_secret: process.env.WHATSAPP_APP_SECRET,
      redirect_uri: 'https://portal.hallans.co.uk/picking-sheets/',
      code
    });
    const r = await fetch(`https://graph.facebook.com/v26.0/oauth/access_token?${params.toString()}`);
    const data = await r.json().catch(() => ({}));

    if (!r.ok) {
      const msg = (data && data.error && data.error.message) || `Token exchange failed (${r.status})`;
      console.error('WhatsApp embedded signup exchange error:', data);
      return res.status(400).json({ error: msg });
    }

    console.log('=== WhatsApp Embedded Signup — coexistence number connected ===');
    console.log('Copy these into Render as env vars on this service:');
    console.log('WHATSAPP_COEX_PHONE_NUMBER_ID =', phone_number_id || '(not sent)');
    console.log('WHATSAPP_COEX_WABA_ID         =', waba_id || '(not sent)');
    console.log('WHATSAPP_COEX_ACCESS_TOKEN    =', data.access_token);
    console.log('================================================================');

    res.json({ ok: true });
  } catch (e) {
    console.error('WhatsApp embedded signup exchange error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ---- Flyer images: the saved default image per flyer ('colour' / 'veg')
// that the Image message type sends when nothing new is attached that
// time. Stored as a data URL (mirrors the WHOLESALE_FLYER_IMAGES pattern
// above) so the frontend can drop it straight into an <img src="..."> or
// reuse it as the outgoing attachment without a round trip. ----
app.get('/api/whatsapp/flyer-images', async (req, res) => {
  try {
    const images = await withConnection(async conn => {
      const result = await conn.execute(`SELECT FLYER_KEY, IMAGE_DATA, FILENAME FROM WHATSAPP_FLYER_IMAGES`);
      const rows = lower(result.rows);
      const out = {};
      for (const r of rows) {
        out[r.flyer_key] = {
          data: typeof r.image_data === 'string' ? r.image_data : await r.image_data.getData(),
          filename: r.filename || null
        };
      }
      return out;
    });
    res.json({ images });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.post('/api/whatsapp/flyer-images', async (req, res) => {
  const { flyer_key, image_data, filename } = req.body || {};
  if (!flyer_key || !image_data) {
    return res.status(400).json({ error: 'flyer_key and image_data are required' });
  }
  try {
    await withConnection(async conn => {
      const existing = await conn.execute(
        `SELECT FLYER_KEY FROM WHATSAPP_FLYER_IMAGES WHERE FLYER_KEY = :flyer_key`,
        { flyer_key }
      );
      if (existing.rows.length === 0) {
        await conn.execute(
          `INSERT INTO WHATSAPP_FLYER_IMAGES (FLYER_KEY, IMAGE_DATA, FILENAME, UPDATED_AT) VALUES (:flyer_key, :image_data, :filename, SYSTIMESTAMP)`,
          { flyer_key, image_data: { val: image_data, type: oracledb.CLOB }, filename: filename || null },
          { autoCommit: true }
        );
      } else {
        await conn.execute(
          `UPDATE WHATSAPP_FLYER_IMAGES SET IMAGE_DATA = :image_data, FILENAME = :filename, UPDATED_AT = SYSTIMESTAMP WHERE FLYER_KEY = :flyer_key`,
          { image_data: { val: image_data, type: oracledb.CLOB }, filename: filename || null, flyer_key },
          { autoCommit: true }
        );
      }
    });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Send: uploads the attachment (if any) to Meta once, then fires one
// approved-template message per contact across every selected list, and
// reports back a per-contact result so the sender can see exactly who it
// reached and who it didn't. ----
app.post('/api/whatsapp/send', async (req, res) => {
  const channel = ['api', 'coex'].includes(req.body && req.body.channel) ? req.body.channel : 'api';
  if (!whatsappConfigured(channel)) {
    return res.status(500).json({
      error: channel === 'coex'
        ? 'The coexistence number is not configured on the server yet — add WHATSAPP_COEX_ACCESS_TOKEN and WHATSAPP_COEX_PHONE_NUMBER_ID as environment variables.'
        : 'WhatsApp is not configured on the server yet — add WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID as environment variables.'
    });
  }
  const { message, attachment, list_ids, messageType, flyer } = req.body || {};
  const text = (message || '').trim();
  if (!text) {
    // The approved templates below all have a {{1}} body variable that the
    // typed message fills — Meta rejects a template send with that
    // parameter left blank, so a message is required even when there's
    // an attachment (a short caption line works fine).
    return res.status(400).json({ error: 'Write a message — it fills the template, so it\'s required even when attaching a file' });
  }
  const listIds = Array.isArray(list_ids) ? list_ids.filter(Boolean) : [];
  if (listIds.length === 0) {
    return res.status(400).json({ error: 'Select at least one contact list to send to' });
  }
  // messageType picks which approved template (and header type) is used.
  // 'text' ignores any attachment; 'image'/'document' require one and it
  // must match the chosen type, so a stray file can't slip through as the
  // wrong header kind.
  const kind = ['text', 'image', 'document'].includes(messageType) ? messageType : 'text';
  if (kind !== 'text' && !(attachment && attachment.data)) {
    return res.status(400).json({ error: `Attach a ${kind} to send a ${kind} message, or switch the message type to Text` });
  }
  if (kind === 'image' && attachment && !((attachment.mimeType || '').startsWith('image/'))) {
    return res.status(400).json({ error: 'The attached file is not an image — attach an image or switch message type' });
  }
  // An image send is always one of two approved flyers — 'colour'
  // (wholesale_colour_flyer) or 'veg' (veg_flyer) — each its own Meta
  // template, so the image and the template it's declared under can
  // never end up mismatched.
  const flyerKind = kind === 'image' ? (['colour', 'veg'].includes(flyer) ? flyer : null) : null;
  if (kind === 'image' && !flyerKind) {
    return res.status(400).json({ error: 'Choose which flyer to send — Wholesale Colour Flyer or Wholesale Veg Flyer' });
  }
  const mediaKind = kind === 'text' ? null : kind;
  const templateEnvKey =
    flyerKind === 'colour' ? 'WHATSAPP_TEMPLATE_IMAGE_COLOUR' :
    flyerKind === 'veg' ? 'WHATSAPP_TEMPLATE_IMAGE_VEG' :
    mediaKind === 'document' ? 'WHATSAPP_TEMPLATE_DOCUMENT' :
    'WHATSAPP_TEMPLATE_TEXT';
  // The colour flyer's template env var predates the colour/veg split — an
  // existing setup that only ever set WHATSAPP_TEMPLATE_IMAGE keeps working
  // without needing a new env var added for that flyer.
  const templateName = process.env[templateEnvKey]
    || (flyerKind === 'colour' ? process.env.WHATSAPP_TEMPLATE_IMAGE : undefined);
  if (!templateName) {
    return res.status(500).json({ error: `No approved template configured for this send — set the ${templateEnvKey} environment variable to your approved template name.` });
  }
  // Each template can be approved under its own language in WhatsApp Manager
  // (e.g. one submitted as "English (UK)", another as plain "English") — a
  // single shared language code would silently mismatch whichever template
  // wasn't submitted in that exact language and fail with Meta error
  // #132001 "Template name does not exist in the translation". So each
  // template type gets its own optional override, falling back to the
  // shared WHATSAPP_TEMPLATE_LANGUAGE (itself defaulting to en_GB) when a
  // per-type one isn't set.
  const languageEnvKey =
    flyerKind === 'colour' ? 'WHATSAPP_TEMPLATE_LANGUAGE_IMAGE_COLOUR' :
    flyerKind === 'veg' ? 'WHATSAPP_TEMPLATE_LANGUAGE_IMAGE_VEG' :
    mediaKind === 'document' ? 'WHATSAPP_TEMPLATE_LANGUAGE_DOCUMENT' :
    'WHATSAPP_TEMPLATE_LANGUAGE_TEXT';
  const languageCode = process.env[languageEnvKey]
    || (flyerKind === 'colour' ? process.env.WHATSAPP_TEMPLATE_LANGUAGE_IMAGE : undefined)
    || process.env.WHATSAPP_TEMPLATE_LANGUAGE
    || 'en_GB';
  try {
    const placeholders = listIds.map((_, i) => `:id${i}`).join(',');
    const binds = {};
    listIds.forEach((id, i) => { binds[`id${i}`] = id; });
    const contactsResult = await withConnection(conn => conn.execute(
      `SELECT CONTACT_ID, NAME, PHONE
         FROM WHATSAPP_CONTACTS
        WHERE LIST_ID IN (${placeholders})
        ORDER BY NAME`,
      binds
    ));
    // De-duplicate by phone in JS (not in SQL) so the same number saved in
    // two selected lists is only messaged, and billed, once.
    const seenPhones = new Set();
    const contacts = lower(contactsResult.rows).filter(c => {
      if (seenPhones.has(c.phone)) return false;
      seenPhones.add(c.phone);
      return true;
    });
    if (contacts.length === 0) {
      return res.status(400).json({ error: 'No saved contacts in the selected list(s) to send to' });
    }

    // Upload once and reuse the same media_id for every recipient, instead
    // of re-uploading the same file per contact.
    let mediaId = null;
    if (mediaKind) {
      const buffer = Buffer.from(attachment.data, 'base64');
      const form = new FormData();
      form.append('messaging_product', 'whatsapp');
      form.append(
        'file',
        new Blob([buffer], { type: attachment.mimeType || 'application/octet-stream' }),
        attachment.filename || 'attachment'
      );
      const uploadData = await whatsappApi('/media', { method: 'POST', body: form }, channel);
      mediaId = uploadData.id;
    }

    const components = [];
    if (mediaId && mediaKind === 'image') {
      components.push({ type: 'header', parameters: [{ type: 'image', image: { id: mediaId } }] });
    } else if (mediaId && mediaKind === 'document') {
      components.push({
        type: 'header',
        parameters: [{ type: 'document', document: { id: mediaId, filename: attachment.filename || 'document' } }]
      });
    }
    components.push({ type: 'body', parameters: [{ type: 'text', text }] });

    const results = [];
    for (const c of contacts) {
      try {
        const payload = {
          messaging_product: 'whatsapp',
          to: c.phone,
          type: 'template',
          template: { name: templateName, language: { code: languageCode }, components }
        };
        await whatsappApi('/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        }, channel);
        results.push({ contact_id: c.contact_id, name: c.name, phone: c.phone, ok: true });
      } catch (e) {
        results.push({ contact_id: c.contact_id, name: c.name, phone: c.phone, ok: false, error: e.message });
      }
    }
    res.json({ results });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/* ---------------------------------------------------------
   RETURNS (supplier returns — scan a product in, pick which
   supplier it's going back to, track it through Pending for
   Return -> Closed List -> Awaiting Credit Note -> Returned Goods).

   STATUS FLOW:  PENDING (open list — every scan for that supplier is added
   straight into it) -> CLOSED_LIST ("Close List": no more scanning into it,
   the next scan starts a fresh PENDING list) -> AWAITING_CREDIT ("Items
   Returned", which also records Returned by / Accepted by / date / signature)
   -> RETURNED ("Credit Notes Received") -> CLOSED (archived).

   One RETURNS_LISTS row is the "batch" that's returned to a
   supplier together. Only ever one PENDING batch per supplier
   at a time — scanning always adds into that same batch until
   "Items Returned" is tapped, which locks it and moves it to
   AWAITING_CREDIT. The next scan for that supplier then opens
   a brand new PENDING batch. "Credit Notes Received" moves an
   AWAITING_CREDIT batch on to RETURNED. Nothing is ever deleted
   automatically — items only leave via the explicit delete
   endpoint below (correcting a mis-scan).

   Requires these tables:
     CREATE TABLE RETURNS_LISTS (
       RETURN_ID      NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       SUPPID         NUMBER,
       SUPPLIER_NAME  VARCHAR2(200) NOT NULL,
       STATUS         VARCHAR2(30) DEFAULT 'PENDING' NOT NULL, -- PENDING | AWAITING_CREDIT | RETURNED
       CREATED_BY     VARCHAR2(200),
       CREATED_AT     TIMESTAMP DEFAULT SYSTIMESTAMP,
       RETURNED_AT    TIMESTAMP,     -- set when it moves to AWAITING_CREDIT
       CREDIT_NOTE_AT TIMESTAMP      -- set when it moves to RETURNED
     );
     CREATE TABLE RETURNS_ITEMS (
       ITEM_ID     NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       RETURN_ID   NUMBER NOT NULL REFERENCES RETURNS_LISTS(RETURN_ID),
       STOCKID     NUMBER,
       ITEM_NAME   VARCHAR2(300) NOT NULL,
       BARCODE     VARCHAR2(100),
       COST_PRICE  NUMBER,          -- always stored NET of VAT
       IS_VAT      NUMBER(1) DEFAULT 0,  -- 1 = standard-rated, VAT added on top for display/totals
       QUANTITY    NUMBER DEFAULT 1,
       LOCATION    VARCHAR2(300),
       ADDED_AT    TIMESTAMP DEFAULT SYSTIMESTAMP
     );

   VAT: COST_PRICE is always the ex-VAT (net) cost. IS_VAT flags whether
   standard-rate VAT (RETURNS_VAT_RATE below) applies on top of it — set
   by hand when the item is added (there's no VATID reliably available to
   this endpoint's data sources, same limitation noted elsewhere for
   SUPPLIER_STOCK), and editable afterwards. Every total below is reported
   as three figures — net (ex VAT), VAT, and gross (inc VAT) — never a
   single blended number, so Bin/Charity/Returns analytics reports actual
   wastage cost accurately either way.
   --------------------------------------------------------- */
const RETURNS_VAT_RATE = 0.20; // UK standard rate, matches wholesaleIncVatPriceServer() above
function returnsLineVat(costPrice, quantity, isVat) {
  if (!isVat || costPrice === null || costPrice === undefined) return 0;
  return Number(costPrice) * Number(quantity || 0) * RETURNS_VAT_RATE;
}

// ---- Best-effort VAT default for the Returns "VAT-rated" checkbox.
//      Every item added to a return used to start with the checkbox
//      unticked no matter what, which is why VAT-rated items were showing
//      up with £0.00 VAT — staff had to remember to tick it by hand every
//      single time. VESTOCK.VATID is the real, reliable source for this
//      (1 = VAT-rated, 2 = not VAT-rated, covers every stock item since
//      it's the master table — unlike WHOLESALE_PRICING, which only has
//      rows for items priced through the wholesale flyer). This pre-ticks
//      the checkbox from that; it's still just a default and stays fully
//      editable either way. Returns null (not false) when VATID is
//      anything other than 1 or 2 (e.g. not set), so the caller can tell
//      "known not VAT" from "unknown" if it ever needs to. */
function returnsDefaultVatFromVatid(vatid) {
  if (vatid === 1) return true;
  if (vatid === 2) return false;
  return null;
}

// ---- Scan a barcode: returns the product plus every supplier it's linked
//      to (from SUPPLIER_STOCK), preferred supplier first, so the scanner
//      screen can offer "this supplier, or one of these others". ----
app.get('/api/returns/scan-lookup/:code', async (req, res) => {
  const code = (req.params.code || '').trim();
  if (!code) return res.json({ item: null });
  try {
    const item = await withConnection(async conn => {
      const stockResult = await conn.execute(
        `SELECT s.STOCKID, s.NAME, s.VATID, s.QUANTITY, b.BARCODE
         FROM VEBARCODES b JOIN VESTOCK s ON s.STOCKID = b.STOCKID
         WHERE b.BARCODE = :code`,
        { code }
      );
      const stockRows = lower(stockResult.rows);
      if (!stockRows.length) return null;
      const withSuppliers = [];
      for (const stock of stockRows) {
        const suppResult = await conn.execute(
          `SELECT sup.SUPPID, sup.NAME AS SUPPLIER_NAME, ss.COST_NET, NVL(ss.PREFERRED,0) AS PREFERRED
           FROM SUPPLIER_STOCK ss JOIN SUPPLIERS sup ON sup.SUPPID = ss.SUPPID
           WHERE ss.STOCKID = :stockid
           ORDER BY NVL(ss.PREFERRED,0) DESC, sup.NAME`,
          { stockid: stock.stockid }
        );
        stock.suppliers = lower(suppResult.rows);
        stock.default_vat = returnsDefaultVatFromVatid(stock.vatid);
        withSuppliers.push(stock);
      }
      if (withSuppliers.length > 1) return { items: withSuppliers };
      return withSuppliers[0];
    });
    if (item && item.items) return res.json({ item: null, items: item.items });
    res.json({ item });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Suppliers linked to a stock item, by stockid — used by "Search by
//      name" in Returns Scan, so a product picked by name search shows the
//      same preferred-supplier-first list a barcode scan would have shown. ----
app.get('/api/returns/stock-suppliers/:stockid', async (req, res) => {
  const stockid = Number(req.params.stockid);
  if (!stockid) return res.json({ suppliers: [] });
  try {
    const out = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT sup.SUPPID, sup.NAME AS SUPPLIER_NAME, ss.COST_NET, NVL(ss.PREFERRED,0) AS PREFERRED
         FROM SUPPLIER_STOCK ss JOIN SUPPLIERS sup ON sup.SUPPID = ss.SUPPID
         WHERE ss.STOCKID = :stockid
         ORDER BY NVL(ss.PREFERRED,0) DESC, sup.NAME`,
        { stockid }
      );
      // Name search and Stock Adjusted (Vector) both land here with only a
      // stockid in hand — look up VATID directly off VESTOCK the same way
      // the barcode-scan path does.
      const vatResult = await conn.execute(`SELECT VATID, QUANTITY FROM VESTOCK WHERE STOCKID = :stockid`, { stockid });
      const vatRows = lower(vatResult.rows);
      const defaultVat = returnsDefaultVatFromVatid(vatRows.length ? vatRows[0].vatid : null);
      return { suppliers: lower(result.rows), default_vat: defaultVat, quantity: vatRows.length ? vatRows[0].quantity : null };
    });
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Recently received: every goods-received line for one stock item in
//      the last 12 months (which supplier it came from, how many, and the
//      POSTDATE it was posted), newest first. Shown under the supplier list
//      in the Returns supplier picker so staff can see who it really came
//      from before choosing where it goes back to. Notes that haven't been
//      posted yet (POSTDATE IS NULL) are not counted as received. ----
app.get('/api/returns/recent-receipts/:stockid', async (req, res) => {
  const stockid = Number(req.params.stockid);
  if (!stockid) return res.json({ receipts: [] });
  try {
    const receipts = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT g.SUPPID, g.SUPPLIER_NAME, g.RECNOTEREF, g.POSTDATE, g.QTY
         FROM GOODS_RECEIVED_NOTES g
         WHERE g.STOCKID = :stockid
           AND g.POSTDATE IS NOT NULL
           AND g.POSTDATE >= ADD_MONTHS(TRUNC(SYSDATE), -12)
         ORDER BY g.POSTDATE DESC, g.RECNOTEID DESC
         FETCH FIRST 100 ROWS ONLY`,
        { stockid }
      );
      return lower(result.rows);
    });
    res.json({ receipts });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Add a scanned item straight onto a supplier's return list. Finds the
//      supplier's current PENDING batch (creating one if this is the first
//      item scanned for them since the last "Items Returned") and inserts
//      the item into it in the same call — the scanner screen never has to
//      juggle a separate "create list" step. ----
app.post('/api/returns/scan-add', async (req, res) => {
  const { suppid, supplier_name, stockid, item_name, barcode, cost_price, is_vat, quantity, return_reason, created_by, stockadjustid, damage_id, destination, location } = req.body || {};
  // Set when the item is being added from Returns > Stock Adjusted (Vector):
  // that write-off is then marked dismissed in the same transaction as the
  // return item insert, so it can't be left behind on the list or added twice.
  const adjId = Number(stockadjustid) > 0 ? Number(stockadjustid) : null;
  // Set when the item is being added from Returns > Warehouse Damages: that
  // WAREHOUSE_DAMAGE_LOGS row (and its photos, via ON DELETE CASCADE) is
  // deleted in the same transaction as the return item insert, so it can't
  // be left behind on the Damaged List or added twice.
  const damageId = Number(damage_id) > 0 ? Number(damage_id) : null;
  // Optional: send it straight to Charity/Bin instead of the supplier's
  // pending list, chosen up front in the same modal as qty/reason (rather
  // than the older two-step add-then-move). Still lands in RETURNS_ITEMS
  // under the usual supplier list — DESTINATION is just set immediately —
  // so it behaves exactly like moveReturnsItem() below, just in one step.
  const dest = (destination === 'CHARITY' || destination === 'BIN') ? destination : null;
  if (!supplier_name || !item_name) {
    return res.status(400).json({ error: 'supplier_name and item_name are required' });
  }
  const supplierName = String(supplier_name).slice(0, 200);
  try {
    const out = await withConnection(async conn => {
      const existing = suppid
        ? await conn.execute(
            `SELECT RETURN_ID FROM RETURNS_LISTS WHERE STATUS = 'PENDING' AND SUPPID = :suppid FETCH FIRST 1 ROWS ONLY`,
            { suppid: Number(suppid) }
          )
        : await conn.execute(
            `SELECT RETURN_ID FROM RETURNS_LISTS WHERE STATUS = 'PENDING' AND SUPPID IS NULL AND SUPPLIER_NAME = :supplier_name FETCH FIRST 1 ROWS ONLY`,
            { supplier_name: supplierName }
          );
      const existingRows = lower(existing.rows);
      let returnId;
      if (existingRows.length) {
        returnId = existingRows[0].return_id;
      } else {
        const created = await conn.execute(
          `INSERT INTO RETURNS_LISTS (SUPPID, SUPPLIER_NAME, STATUS, CREATED_BY)
           VALUES (:suppid, :supplier_name, 'PENDING', :created_by)
           RETURNING RETURN_ID INTO :out_id`,
          {
            suppid: { val: suppid ? Number(suppid) : null, type: oracledb.NUMBER },
            supplier_name: supplierName,
            created_by: { val: created_by || null, type: oracledb.STRING },
            out_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
          },
          { autoCommit: true }
        );
        returnId = created.outBinds.out_id[0];
      }
      const itemResult = await conn.execute(
        `INSERT INTO RETURNS_ITEMS (RETURN_ID, STOCKID, ITEM_NAME, BARCODE, COST_PRICE, IS_VAT, QUANTITY, RETURN_REASON, DESTINATION, MOVED_AT, LOCATION)
         VALUES (:return_id, :stockid, :item_name, :barcode, :cost_price, :is_vat, :quantity, :return_reason, :destination, :moved_at, :location)
         RETURNING ITEM_ID INTO :out_id`,
        {
          return_id: returnId,
          stockid: { val: stockid === undefined || stockid === null ? null : Number(stockid), type: oracledb.NUMBER },
          item_name: String(item_name).slice(0, 300),
          barcode: { val: barcode ? String(barcode).slice(0, 100) : null, type: oracledb.STRING },
          cost_price: { val: (cost_price === undefined || cost_price === null || cost_price === '') ? null : Number(cost_price), type: oracledb.NUMBER },
          is_vat: { val: is_vat ? 1 : 0, type: oracledb.NUMBER },
          quantity: { val: Number(quantity) > 0 ? Number(quantity) : 1, type: oracledb.NUMBER },
          return_reason: { val: return_reason ? String(return_reason).slice(0, 200) : null, type: oracledb.STRING },
          destination: { val: dest, type: oracledb.STRING },
          moved_at: { val: dest ? new Date() : null, type: oracledb.DATE },
          location: { val: location ? String(location).slice(0, 300) : null, type: oracledb.STRING },
          out_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
        },
        { autoCommit: !(adjId || damageId) }   // with a write-off/damage entry attached, commit only after it is cleared below
      );
      const newItemId = itemResult.outBinds.out_id[0];
      let remainingQty = null;   // set when only part of a write-off / damage entry was sent on
      const sentQty = Number(quantity) > 0 ? Number(quantity) : 1;
      if (adjId) {
        try {
          // Partial send: if fewer units were sent on than the write-off holds,
          // the write-off stays on the Stock Adjusted list with what's left
          // (ADJUST_QTY keeps its sign, only the size shrinks). Only when
          // everything has gone is it dismissed, same as before.
          const cur = await conn.execute(
            `SELECT ADJUST_QTY FROM STOCK_ADJUSTMENTS WHERE STOCKADJUSTID = :adj_id AND DISMISSED = 'N'`,
            { adj_id: adjId }
          );
          const curRow = lower(cur.rows)[0];
          const curAbs = curRow ? Math.abs(Number(curRow.adjust_qty)) : 0;
          const left = Math.round((curAbs - sentQty) * 10000) / 10000;
          if (curRow && left > 0.0001) {
            const sign = Number(curRow.adjust_qty) < 0 ? -1 : 1;
            await conn.execute(
              `UPDATE STOCK_ADJUSTMENTS SET ADJUST_QTY = :new_qty WHERE STOCKADJUSTID = :adj_id AND DISMISSED = 'N'`,
              { new_qty: sign * left, adj_id: adjId },
              { autoCommit: true }   // commits the item insert above and this update together
            );
            remainingQty = left;
          } else {
            await conn.execute(
              `UPDATE STOCK_ADJUSTMENTS
               SET DISMISSED = 'Y', DISMISSED_AT = SYSTIMESTAMP, DISMISSED_ACTION = 'ADDED_TO_RETURN', RETURN_ITEM_ID = :item_id
               WHERE STOCKADJUSTID = :adj_id AND DISMISSED = 'N'`,
              { item_id: newItemId, adj_id: adjId },
              { autoCommit: true }   // commits the item insert above and this update together
            );
            remainingQty = 0;
          }
        } catch (e) {
          await conn.rollback();
          throw e;
        }
      }
      if (damageId) {
        try {
          // Partial send: if fewer units were sent on than were logged, the
          // damage entry (and its photos) stays on the Warehouse Damages list
          // with the remainder. Only when everything has gone is the row
          // deleted outright (ON DELETE CASCADE takes its photos with it —
          // the client has already copied them onto the new return item).
          const cur = await conn.execute(
            `SELECT QUANTITY FROM WAREHOUSE_DAMAGE_LOGS WHERE DAMAGE_ID = :damage_id`,
            { damage_id: damageId }
          );
          const curRow = lower(cur.rows)[0];
          const curQty = curRow ? Number(curRow.quantity) : 0;
          const left = Math.round((curQty - sentQty) * 10000) / 10000;
          if (curRow && left > 0.0001) {
            await conn.execute(
              `UPDATE WAREHOUSE_DAMAGE_LOGS SET QUANTITY = :new_qty WHERE DAMAGE_ID = :damage_id`,
              { new_qty: left, damage_id: damageId },
              { autoCommit: true }
            );
            remainingQty = left;
          } else {
            await conn.execute(
              `DELETE FROM WAREHOUSE_DAMAGE_LOGS WHERE DAMAGE_ID = :damage_id`,
              { damage_id: damageId },
              { autoCommit: true }   // commits the item insert above and this delete together
            );
            remainingQty = 0;
          }
        } catch (e) {
          await conn.rollback();
          throw e;
        }
      }
      return { return_id: returnId, item_id: newItemId, remaining_qty: remainingQty };
    });
    res.json(out);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Suppliers that have any return activity at all, with a count of
//      batches in each stage — used to populate the Lists screen before
//      the person has typed a search. ----
// ---- Suppliers that have any return activity at all, with a count of
//      batches in each stage — used to populate the Lists screen before
//      the person has typed a search. PENDING is counted in *items*, not
//      batches — a batch can exist with 0 items in it once its last item
//      is moved to Bin/Charity, and that shouldn't still read as "pending"
//      here when the supplier's own detail screen already says nothing is. ----
app.get('/api/returns/suppliers', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT l.SUPPID, l.SUPPLIER_NAME,
              SUM(CASE WHEN l.STATUS = 'PENDING' THEN
                (SELECT COUNT(*) FROM RETURNS_ITEMS i WHERE i.RETURN_ID = l.RETURN_ID AND i.DESTINATION IS NULL)
                ELSE 0 END) AS PENDING_ITEMS,
              SUM(CASE WHEN l.STATUS = 'CLOSED_LIST' THEN 1 ELSE 0 END) AS CLOSED_LISTS,
              SUM(CASE WHEN l.STATUS = 'AWAITING_CREDIT' THEN 1 ELSE 0 END) AS AWAITING_LISTS,
              SUM(CASE WHEN l.STATUS = 'RETURNED' THEN 1 ELSE 0 END) AS RETURNED_LISTS
       FROM RETURNS_LISTS l
       GROUP BY l.SUPPID, l.SUPPLIER_NAME
       ORDER BY l.SUPPLIER_NAME`
    ));
    res.json({ suppliers: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Every return batch for one supplier (any status) — the client groups
//      these into the three Pending / Awaiting / Returned blocks. ----
app.get('/api/returns/lists', async (req, res) => {
  const suppid = req.query.suppid || null;
  const supplierName = (req.query.supplier_name || '').trim() || null;
  if (!suppid && !supplierName) return res.json({ lists: [] });
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT l.RETURN_ID, l.SUPPID, l.SUPPLIER_NAME, l.STATUS, l.CREATED_BY,
              l.CREATED_AT, l.CLOSED_AT, l.RETURNED_AT, l.CREDIT_NOTE_AT,
              (SELECT COUNT(*) FROM RETURNS_ITEMS i WHERE i.RETURN_ID = l.RETURN_ID AND i.DESTINATION IS NULL) AS ITEM_COUNT
       FROM RETURNS_LISTS l
       WHERE ${suppid ? 'l.SUPPID = :key' : 'l.SUPPLIER_NAME = :key'}
       ORDER BY l.CREATED_AT DESC`,
      { key: suppid ? Number(suppid) : supplierName }
    ));
    res.json({ lists: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- One batch, with its items. Items already moved to Bin or Charity
//      (DESTINATION set) are left out — once moved they belong to the
//      Bin/Charity lists instead, not to the batch they started in. ----
app.get('/api/returns/lists/:id', async (req, res) => {
  try {
    const data = await withConnection(async conn => {
      const listResult = await conn.execute(
        `SELECT RETURN_ID, SUPPID, SUPPLIER_NAME, STATUS, CREATED_BY, CREATED_AT, CLOSED_AT, RETURNED_AT, CREDIT_NOTE_AT,
                RETURNED_BY, ACCEPTED_BY, TO_CHAR(SIGNOFF_DATE, 'YYYY-MM-DD') AS SIGNOFF_DATE, SIGNATURE
         FROM RETURNS_LISTS WHERE RETURN_ID = :id`,
        { id: req.params.id }
      );
      const list = lower(listResult.rows)[0] || null;
      // SIGNATURE is a CLOB (PNG data URL) — same handling as the item photos.
      if (list) list.signature = list.signature ? await clobToString(list.signature) : null;
      const itemsResult = await conn.execute(
        `SELECT i.ITEM_ID, i.RETURN_ID, i.STOCKID, i.ITEM_NAME, i.BARCODE, i.COST_PRICE, i.IS_VAT, i.QUANTITY, i.LOCATION, i.RETURN_REASON, i.ADDED_AT,
                (SELECT COUNT(*) FROM RETURNS_ITEM_IMAGES ri WHERE ri.ITEM_ID = i.ITEM_ID) AS IMAGE_COUNT
         FROM RETURNS_ITEMS i WHERE i.RETURN_ID = :id AND i.DESTINATION IS NULL ORDER BY i.ADDED_AT`,
        { id: req.params.id }
      );
      return { list, items: lower(itemsResult.rows) };
    });
    res.json(data);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Edit one item: quantity, cost price, or its location (scanned or
//      typed in by hand — both just land in the same LOCATION column). ----
app.put('/api/returns/items/:id', async (req, res) => {
  const { quantity, cost_price, is_vat, location, return_reason } = req.body || {};
  try {
    await withConnection(conn => conn.execute(
      `UPDATE RETURNS_ITEMS SET
         QUANTITY = COALESCE(:quantity, QUANTITY),
         COST_PRICE = :cost_price,
         IS_VAT = COALESCE(:is_vat, IS_VAT),
         LOCATION = :location,
         RETURN_REASON = COALESCE(:return_reason, RETURN_REASON)
       WHERE ITEM_ID = :id`,
      {
        quantity: { val: Number(quantity) > 0 ? Number(quantity) : null, type: oracledb.NUMBER },
        cost_price: { val: (cost_price === undefined || cost_price === null || cost_price === '') ? null : Number(cost_price), type: oracledb.NUMBER },
        // is_vat is a tri-state on the wire: true/false explicitly sets it,
        // undefined/null leaves the stored flag untouched (COALESCE above).
        is_vat: { val: (is_vat === undefined || is_vat === null) ? null : (is_vat ? 1 : 0), type: oracledb.NUMBER },
        location: { val: location || null, type: oracledb.STRING },
        return_reason: { val: return_reason ? String(return_reason).slice(0, 200) : null, type: oracledb.STRING },
        id: req.params.id
      },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Remove a mis-scanned item from a batch ----
app.delete('/api/returns/items/:id', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM RETURNS_ITEMS WHERE ITEM_ID = :id`, { id: req.params.id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Move an item off a supplier return onto the Bin List or Charity
//      List. The item stays in RETURNS_ITEMS (so it's still linked back to
//      the supplier batch it came from for reference) but DESTINATION being
//      set is what excludes it from that batch's item list and item count
//      from here on — it now belongs to /api/returns/bin-charity instead. ----
app.post('/api/returns/items/:id/move', async (req, res) => {
  const destination = (req.body && req.body.destination || '').toUpperCase();
  if (destination !== 'BIN' && destination !== 'CHARITY') {
    return res.status(400).json({ error: 'destination must be BIN or CHARITY' });
  }
  try {
    await withConnection(conn => conn.execute(
      `UPDATE RETURNS_ITEMS SET DESTINATION = :destination, MOVED_AT = SYSTIMESTAMP WHERE ITEM_ID = :id`,
      { destination, id: req.params.id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Everything currently sitting in the Bin List or Charity List, newest
//      first, with the supplier it originally came from for context. ----
app.get('/api/returns/bin-charity/:destination', async (req, res) => {
  const destination = (req.params.destination || '').toUpperCase();
  if (destination !== 'BIN' && destination !== 'CHARITY') {
    return res.status(400).json({ error: 'destination must be BIN or CHARITY' });
  }
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT i.ITEM_ID, i.RETURN_ID, i.STOCKID, i.ITEM_NAME, i.BARCODE, i.COST_PRICE, i.IS_VAT, i.QUANTITY,
              i.LOCATION, i.RETURN_REASON, i.MOVED_AT, l.SUPPLIER_NAME,
              (SELECT COUNT(*) FROM RETURNS_ITEM_IMAGES ri WHERE ri.ITEM_ID = i.ITEM_ID) AS IMAGE_COUNT
       FROM RETURNS_ITEMS i JOIN RETURNS_LISTS l ON l.RETURN_ID = i.RETURN_ID
       WHERE i.DESTINATION = :destination AND i.DISPOSAL_CLOSE_ID IS NULL
       ORDER BY i.MOVED_AT DESC`,
      { destination }
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Close the current Bin List / Charity List: everything on it right now is
//      stamped into a closed batch (DISPOSAL_CLOSURES) and the open list
//      starts again empty. Items keep DESTINATION, so Analytics still counts
//      them — they just stop showing on the open list and can be looked up
//      again under "View closed lists". ----
app.post('/api/returns/bin-charity/:destination/close', async (req, res) => {
  const destination = (req.params.destination || '').toUpperCase();
  if (destination !== 'BIN' && destination !== 'CHARITY') {
    return res.status(400).json({ error: 'destination must be BIN or CHARITY' });
  }
  const closedBy = String((req.body && req.body.closed_by) || '').slice(0, 200) || null;
  try {
    const out = await withConnection(async conn => {
      const cnt = await conn.execute(
        `SELECT COUNT(*) AS N FROM RETURNS_ITEMS WHERE DESTINATION = :destination AND DISPOSAL_CLOSE_ID IS NULL`,
        { destination }
      );
      if (!Number(lower(cnt.rows)[0].n)) {
        throw Object.assign(new Error('This list has no items to close'), { status: 400 });
      }
      try {
        const created = await conn.execute(
          `INSERT INTO DISPOSAL_CLOSURES (DESTINATION, CLOSED_BY) VALUES (:destination, :closed_by)
           RETURNING CLOSE_ID INTO :out_id`,
          {
            destination,
            closed_by: { val: closedBy, type: oracledb.STRING },
            out_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
          }
        );
        const closeId = created.outBinds.out_id[0];
        await conn.execute(
          `UPDATE RETURNS_ITEMS SET DISPOSAL_CLOSE_ID = :close_id
           WHERE DESTINATION = :destination AND DISPOSAL_CLOSE_ID IS NULL`,
          { close_id: closeId, destination },
          { autoCommit: true }   // commits the closure row and the item stamp together
        );
        return { ok: true, close_id: closeId };
      } catch (e) {
        await conn.rollback();
        throw e;
      }
    });
    res.json(out);
  } catch (e) { console.error(e); res.status(e.status || 500).json({ error: e.message }); }
});

// ---- Every closed Bin / Charity list, newest first, with item count and value. ----
app.get('/api/returns/bin-charity/:destination/closed', async (req, res) => {
  const destination = (req.params.destination || '').toUpperCase();
  if (destination !== 'BIN' && destination !== 'CHARITY') {
    return res.status(400).json({ error: 'destination must be BIN or CHARITY' });
  }
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT c.CLOSE_ID, c.DESTINATION, c.CLOSED_AT, c.CLOSED_BY,
              COUNT(i.ITEM_ID) AS ITEM_COUNT,
              NVL(SUM(i.QUANTITY), 0) AS TOTAL_QTY,
              NVL(SUM(NVL(i.COST_PRICE,0) * i.QUANTITY), 0) AS NET_VALUE,
              NVL(SUM(CASE WHEN i.IS_VAT = 1 THEN NVL(i.COST_PRICE,0) * i.QUANTITY * :vatRate ELSE 0 END), 0) AS VAT_VALUE
       FROM DISPOSAL_CLOSURES c LEFT JOIN RETURNS_ITEMS i ON i.DISPOSAL_CLOSE_ID = c.CLOSE_ID
       WHERE c.DESTINATION = :destination
       GROUP BY c.CLOSE_ID, c.DESTINATION, c.CLOSED_AT, c.CLOSED_BY
       ORDER BY c.CLOSED_AT DESC`,
      { destination, vatRate: RETURNS_VAT_RATE }
    ));
    res.json({ lists: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- One closed Bin / Charity list with its items. ----
app.get('/api/returns/bin-charity-closed/:id', async (req, res) => {
  try {
    const data = await withConnection(async conn => {
      const c = await conn.execute(
        `SELECT CLOSE_ID, DESTINATION, CLOSED_AT, CLOSED_BY FROM DISPOSAL_CLOSURES WHERE CLOSE_ID = :id`,
        { id: req.params.id }
      );
      const closure = lower(c.rows)[0] || null;
      if (!closure) throw Object.assign(new Error('Closed list not found'), { status: 404 });
      const items = await conn.execute(
        `SELECT i.ITEM_ID, i.RETURN_ID, i.STOCKID, i.ITEM_NAME, i.BARCODE, i.COST_PRICE, i.IS_VAT, i.QUANTITY,
                i.LOCATION, i.RETURN_REASON, i.MOVED_AT, l.SUPPLIER_NAME,
                (SELECT COUNT(*) FROM RETURNS_ITEM_IMAGES ri WHERE ri.ITEM_ID = i.ITEM_ID) AS IMAGE_COUNT
         FROM RETURNS_ITEMS i JOIN RETURNS_LISTS l ON l.RETURN_ID = i.RETURN_ID
         WHERE i.DISPOSAL_CLOSE_ID = :id
         ORDER BY i.MOVED_AT DESC`,
        { id: req.params.id }
      );
      return { closure, items: lower(items.rows) };
    });
    res.json(data);
  } catch (e) { console.error(e); res.status(e.status || 500).json({ error: e.message }); }
});

// ---- Move an item back out of Bin/Charity (undo a mis-tap) ----
app.post('/api/returns/items/:id/unmove', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `UPDATE RETURNS_ITEMS SET DESTINATION = NULL, MOVED_AT = NULL WHERE ITEM_ID = :id AND DISPOSAL_CLOSE_ID IS NULL`,
      { id: req.params.id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Send an item back to ⏳ Pending for Return: takes one item off a
//      Closed List / Awaiting Credit Note / Returned Goods batch and puts it
//      onto that supplier's open PENDING list (a new one is created if the
//      supplier has none open). Everything on the item (qty, cost, VAT,
//      reason, location, photos) is kept — only RETURN_ID changes. If that
//      leaves the old batch with nothing on it, the batch is archived
//      (STATUS 'CLOSED', same as the Returned Goods "✕") so an empty list
//      doesn't sit in Closed / Awaiting / Returned. All in one transaction. ----
app.post('/api/returns/items/:id/send-to-pending', async (req, res) => {
  const createdBy = String((req.body && req.body.created_by) || '').slice(0, 200) || null;
  try {
    const out = await withConnection(async conn => {
      const cur = await conn.execute(
        `SELECT i.RETURN_ID, i.DESTINATION, l.SUPPID, l.SUPPLIER_NAME, l.STATUS
           FROM RETURNS_ITEMS i JOIN RETURNS_LISTS l ON l.RETURN_ID = i.RETURN_ID
          WHERE i.ITEM_ID = :id`,
        { id: req.params.id }
      );
      const row = lower(cur.rows)[0];
      if (!row) throw Object.assign(new Error('Item not found'), { status: 404 });
      if (row.destination) throw Object.assign(new Error('This item is on the Bin / Charity list — undo that first'), { status: 409 });
      if (row.status === 'PENDING') throw Object.assign(new Error('This item is already in Pending for Return'), { status: 409 });
      if (row.status !== 'CLOSED_LIST' && row.status !== 'AWAITING_CREDIT' && row.status !== 'RETURNED') {
        throw Object.assign(new Error('This item belongs to an archived list and cannot be moved'), { status: 409 });
      }
      try {
        const hasSuppId = row.suppid !== null && row.suppid !== undefined;
        const existing = hasSuppId
          ? await conn.execute(
              `SELECT RETURN_ID FROM RETURNS_LISTS WHERE STATUS = 'PENDING' AND SUPPID = :k FETCH FIRST 1 ROWS ONLY`,
              { k: row.suppid }
            )
          : await conn.execute(
              `SELECT RETURN_ID FROM RETURNS_LISTS WHERE STATUS = 'PENDING' AND SUPPID IS NULL AND SUPPLIER_NAME = :k FETCH FIRST 1 ROWS ONLY`,
              { k: row.supplier_name }
            );
        const existingRows = lower(existing.rows);
        let pendingId;
        if (existingRows.length) {
          pendingId = existingRows[0].return_id;
        } else {
          const created = await conn.execute(
            `INSERT INTO RETURNS_LISTS (SUPPID, SUPPLIER_NAME, STATUS, CREATED_BY)
             VALUES (:suppid, :supplier_name, 'PENDING', :created_by)
             RETURNING RETURN_ID INTO :out_id`,
            {
              suppid: { val: hasSuppId ? Number(row.suppid) : null, type: oracledb.NUMBER },
              supplier_name: row.supplier_name,
              created_by: { val: createdBy, type: oracledb.STRING },
              out_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
            }
          );
          pendingId = created.outBinds.out_id[0];
        }
        await conn.execute(
          `UPDATE RETURNS_ITEMS SET RETURN_ID = :new_id WHERE ITEM_ID = :id`,
          { new_id: pendingId, id: req.params.id }
        );
        const left = await conn.execute(
          `SELECT COUNT(*) AS N FROM RETURNS_ITEMS WHERE RETURN_ID = :old_id AND DESTINATION IS NULL`,
          { old_id: row.return_id }
        );
        let archived = false;
        if (!Number(lower(left.rows)[0].n)) {
          await conn.execute(
            `UPDATE RETURNS_LISTS SET STATUS = 'CLOSED' WHERE RETURN_ID = :old_id AND STATUS IN ('CLOSED_LIST','AWAITING_CREDIT','RETURNED')`,
            { old_id: row.return_id }
          );
          archived = true;
        }
        await conn.commit();
        return { ok: true, pending_return_id: pendingId, list_archived: archived };
      } catch (e) {
        await conn.rollback();
        throw e;
      }
    });
    res.json(out);
  } catch (e) { console.error(e); res.status(e.status || 500).json({ error: e.message }); }
});

// ---- Returns item photos: evidence photos (damaged goods, out-of-date
//      labels, etc.) attached to a RETURNS_ITEMS row. Added right when the
//      item is created (Scan Returns and Stock Adjusted share the same
//      quantity+reason modal — a photo taken there is uploaded here the
//      moment the item itself is saved and gets its ITEM_ID) or any time
//      afterwards from a return list / Charity List / Bin List, for
//      anything missed at the time. The client always sends JPEG data URLs
//      (it downscales/compresses in-browser before sending, same as the
//      wholesale flyer image upload elsewhere in this file), but PNG/WebP
//      are accepted too in case that ever changes. ----
const RETURNS_IMAGE_MAX_BYTES = 8 * 1024 * 1024; // generous — client already downscales/compresses
const RETURNS_IMAGE_MAX_PER_UPLOAD = 8;
const RETURNS_IMAGE_DATA_URL_RE = /^data:image\/(jpeg|jpg|png|webp);base64,/i;

app.get('/api/returns/items/:id/images', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT IMAGE_ID, FILENAME, IMAGE_DATA, CREATED_AT FROM RETURNS_ITEM_IMAGES WHERE ITEM_ID = :id ORDER BY CREATED_AT`,
      { id: req.params.id }
    ));
    const rows = lower(result.rows);
    const images = await Promise.all(rows.map(async r => ({
      image_id: r.image_id,
      filename: r.filename,
      created_at: r.created_at,
      data: await clobToString(r.image_data)
    })));
    res.json({ images });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/returns/items/:id/images', async (req, res) => {
  const itemId = Number(req.params.id);
  const images = Array.isArray(req.body && req.body.images) ? req.body.images : [];
  if (!itemId) return res.status(400).json({ error: 'invalid item id' });
  if (!images.length) return res.status(400).json({ error: 'No photos supplied' });
  if (images.length > RETURNS_IMAGE_MAX_PER_UPLOAD) {
    return res.status(400).json({ error: 'Up to ' + RETURNS_IMAGE_MAX_PER_UPLOAD + ' photos at a time' });
  }
  try {
    const created = await withConnection(async conn => {
      // Confirm the item exists first so a typo'd/deleted item id fails
      // clearly instead of silently inserting orphaned rows (the FK would
      // also catch this, but this gives a clearer error message).
      const itemCheck = await conn.execute(`SELECT 1 FROM RETURNS_ITEMS WHERE ITEM_ID = :id`, { id: itemId });
      if (!itemCheck.rows.length) throw Object.assign(new Error('Return item not found'), { status: 404 });
      const out = [];
      for (const img of images) {
        const dataUrl = img && img.data;
        if (typeof dataUrl !== 'string' || !RETURNS_IMAGE_DATA_URL_RE.test(dataUrl)) {
          throw Object.assign(new Error('One of the photos was not a valid image'), { status: 400 });
        }
        const approxBytes = Math.ceil((dataUrl.length - dataUrl.indexOf(',') - 1) * 3 / 4);
        if (approxBytes > RETURNS_IMAGE_MAX_BYTES) {
          throw Object.assign(new Error('One of the photos is too large'), { status: 400 });
        }
        const filename = img.filename ? String(img.filename).slice(0, 300) : null;
        const result = await conn.execute(
          `INSERT INTO RETURNS_ITEM_IMAGES (ITEM_ID, IMAGE_DATA, FILENAME)
           VALUES (:item_id, :image_data, :filename)
           RETURNING IMAGE_ID INTO :out_id`,
          {
            item_id: itemId,
            image_data: { val: dataUrl, type: oracledb.CLOB },
            filename,
            out_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
          },
          { autoCommit: true }
        );
        out.push({ image_id: result.outBinds.out_id[0], filename });
      }
      return out;
    });
    res.json({ images: created });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.delete('/api/returns/item-images/:imageId', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM RETURNS_ITEM_IMAGES WHERE IMAGE_ID = :id`, { id: req.params.imageId }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- "Close List": ends the open (PENDING) list for a supplier. From here
//      on scanning for that supplier starts a brand new PENDING list, and this
//      one sits in "Closed Lists" (between Pending for Return and Awaiting
//      Credit Note) until "Items Returned" is tapped. An empty list can't be
//      closed — there'd be nothing to send back. ----
app.post('/api/returns/lists/:id/close-list', async (req, res) => {
  try {
    const out = await withConnection(async conn => {
      const cnt = await conn.execute(
        `SELECT COUNT(*) AS N FROM RETURNS_ITEMS WHERE RETURN_ID = :id AND DESTINATION IS NULL`,
        { id: req.params.id }
      );
      if (!Number(lower(cnt.rows)[0].n)) {
        throw Object.assign(new Error('This list has no items — add at least one before closing it'), { status: 400 });
      }
      const r = await conn.execute(
        `UPDATE RETURNS_LISTS SET STATUS = 'CLOSED_LIST', CLOSED_AT = SYSTIMESTAMP WHERE RETURN_ID = :id AND STATUS = 'PENDING'`,
        { id: req.params.id },
        { autoCommit: true }
      );
      if (!r.rowsAffected) throw Object.assign(new Error('Only an open list can be closed'), { status: 409 });
      return { ok: true };
    });
    res.json(out);
  } catch (e) { console.error(e); res.status(e.status || 500).json({ error: e.message }); }
});

// ---- "Reopen list": undo a mis-tapped Close List. Only allowed while the
//      supplier has no other open list (there is only ever one PENDING list
//      per supplier at a time). ----
app.post('/api/returns/lists/:id/reopen', async (req, res) => {
  try {
    const out = await withConnection(async conn => {
      const cur = await conn.execute(
        `SELECT SUPPID, SUPPLIER_NAME FROM RETURNS_LISTS WHERE RETURN_ID = :id AND STATUS = 'CLOSED_LIST'`,
        { id: req.params.id }
      );
      const row = lower(cur.rows)[0];
      if (!row) throw Object.assign(new Error('Only a closed list can be reopened'), { status: 409 });
      const clash = row.suppid !== null && row.suppid !== undefined
        ? await conn.execute(`SELECT 1 FROM RETURNS_LISTS WHERE STATUS = 'PENDING' AND SUPPID = :k`, { k: row.suppid })
        : await conn.execute(`SELECT 1 FROM RETURNS_LISTS WHERE STATUS = 'PENDING' AND SUPPID IS NULL AND SUPPLIER_NAME = :k`, { k: row.supplier_name });
      if (clash.rows.length) {
        throw Object.assign(new Error('This supplier already has an open list — close or finish that one first'), { status: 409 });
      }
      await conn.execute(
        `UPDATE RETURNS_LISTS SET STATUS = 'PENDING', CLOSED_AT = NULL WHERE RETURN_ID = :id AND STATUS = 'CLOSED_LIST'`,
        { id: req.params.id },
        { autoCommit: true }
      );
      return { ok: true };
    });
    res.json(out);
  } catch (e) { console.error(e); res.status(e.status || 500).json({ error: e.message }); }
});

// ---- "Items Returned": only for a CLOSED_LIST. Records who returned the
//      goods, who accepted them, the date, and the acceptor's signature (PNG
//      data URL drawn on screen), then moves the list to Awaiting Credit Note. ----
const RETURNS_SIGNATURE_MAX_BYTES = 2 * 1024 * 1024;
app.post('/api/returns/lists/:id/items-returned', async (req, res) => {
  const b = req.body || {};
  const returnedBy = String(b.returned_by || '').trim().slice(0, 200);
  const acceptedBy = String(b.accepted_by || '').trim().slice(0, 200);
  const signoffDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.signoff_date || '')) ? String(b.signoff_date) : null;
  const signature = typeof b.signature === 'string' ? b.signature : '';
  // Sign-off details are optional — "Items Returned" goes through with or
  // without names / date / signature. If a signature IS sent it must be a
  // PNG data URL of a sensible size.
  if (signature && !/^data:image\/png;base64,/i.test(signature)) return res.status(400).json({ error: 'Signature must be a PNG image' });
  if (signature && signature.length * 3 / 4 > RETURNS_SIGNATURE_MAX_BYTES) return res.status(400).json({ error: 'Signature image is too large' });
  try {
    const r = await withConnection(conn => conn.execute(
      `UPDATE RETURNS_LISTS
          SET STATUS = 'AWAITING_CREDIT', RETURNED_AT = SYSTIMESTAMP,
              RETURNED_BY = :returned_by, ACCEPTED_BY = :accepted_by,
              SIGNOFF_DATE = CASE WHEN :signoff_date IS NULL THEN NULL ELSE TO_DATE(:signoff_date, 'YYYY-MM-DD') END, SIGNATURE = :signature
        WHERE RETURN_ID = :id AND STATUS = 'CLOSED_LIST'`,
      {
        returned_by: { val: returnedBy || null, type: oracledb.STRING },
        accepted_by: { val: acceptedBy || null, type: oracledb.STRING },
        signoff_date: { val: signoffDate, type: oracledb.STRING },
        signature: { val: signature || null, type: oracledb.CLOB },
        id: req.params.id
      },
      { autoCommit: true }
    ));
    if (!r.rowsAffected) return res.status(409).json({ error: 'Close the list first — only a closed list can be marked as returned' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- "Credit Notes Received": moves the batch on to Returned Goods ----
app.post('/api/returns/lists/:id/credit-note-received', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `UPDATE RETURNS_LISTS SET STATUS = 'RETURNED', CREDIT_NOTE_AT = SYSTIMESTAMP WHERE RETURN_ID = :id AND STATUS = 'AWAITING_CREDIT'`,
      { id: req.params.id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- \"Partial Credit Received\": the supplier has only credited SOME of the items.
//      The ticked items (credit received) move to a new Returned Goods batch that keeps the same
//      dates / sign-off / signature; the unticked items (no credit yet) stay in this Awaiting Credit
//      Note list. If every item is ticked it is the same as \"Credit Notes Received\". ----
app.post('/api/returns/lists/:id/partial-credit-received', async (req, res) => {
  const ids = Array.from(new Set(((req.body && req.body.received_item_ids) || []).map(Number).filter(n => Number.isFinite(n))));
  if (!ids.length) return res.status(400).json({ error: 'Tick at least one item that the credit was received for' });
  try {
    const out = await withConnection(async conn => {
      try {
        const lr = await conn.execute(
          `SELECT RETURN_ID, SUPPID, SUPPLIER_NAME, STATUS, CREATED_BY, CREATED_AT, CLOSED_AT, RETURNED_AT,
                  RETURNED_BY, ACCEPTED_BY, SIGNOFF_DATE, SIGNATURE
             FROM RETURNS_LISTS WHERE RETURN_ID = :id`,
          { id: req.params.id }
        );
        const list = lower(lr.rows)[0];
        if (!list) throw Object.assign(new Error('List not found'), { status: 404 });
        if (list.status !== 'AWAITING_CREDIT') throw Object.assign(new Error('Only a list that is awaiting a credit note can be partly credited'), { status: 409 });
        const sig = list.signature ? await clobToString(list.signature) : null;

        const all = await conn.execute(
          `SELECT ITEM_ID FROM RETURNS_ITEMS WHERE RETURN_ID = :id AND DESTINATION IS NULL`,
          { id: req.params.id }
        );
        const allIds = lower(all.rows).map(r => Number(r.item_id));
        const received = ids.filter(i => allIds.includes(i));
        if (!received.length) throw Object.assign(new Error('None of the ticked items are on this list'), { status: 400 });

        // everything ticked -> the whole list is credited
        if (received.length === allIds.length) {
          await conn.execute(
            `UPDATE RETURNS_LISTS SET STATUS = 'RETURNED', CREDIT_NOTE_AT = SYSTIMESTAMP WHERE RETURN_ID = :id AND STATUS = 'AWAITING_CREDIT'`,
            { id: req.params.id }
          );
          await conn.commit();
          return { ok: true, whole_list: true, received: received.length, remaining: 0 };
        }

        const created = await conn.execute(
          `INSERT INTO RETURNS_LISTS (SUPPID, SUPPLIER_NAME, STATUS, CREATED_BY, CREATED_AT, CLOSED_AT, RETURNED_AT, CREDIT_NOTE_AT,
                                      RETURNED_BY, ACCEPTED_BY, SIGNOFF_DATE, SIGNATURE)
           VALUES (:suppid, :supplier_name, 'RETURNED', :created_by, :created_at, :closed_at, :returned_at, SYSTIMESTAMP,
                   :returned_by, :accepted_by, :signoff_date, :signature)
           RETURNING RETURN_ID INTO :out_id`,
          {
            suppid: { val: list.suppid === null || list.suppid === undefined ? null : Number(list.suppid), type: oracledb.NUMBER },
            supplier_name: list.supplier_name,
            created_by: { val: list.created_by || null, type: oracledb.STRING },
            created_at: { val: list.created_at || null, type: oracledb.DATE },
            closed_at: { val: list.closed_at || null, type: oracledb.DATE },
            returned_at: { val: list.returned_at || null, type: oracledb.DATE },
            returned_by: { val: list.returned_by || null, type: oracledb.STRING },
            accepted_by: { val: list.accepted_by || null, type: oracledb.STRING },
            signoff_date: { val: list.signoff_date || null, type: oracledb.DATE },
            signature: { val: sig, type: oracledb.CLOB },
            out_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
          }
        );
        const newId = created.outBinds.out_id[0];
        const binds = { new_id: newId, old_id: req.params.id };
        const ph = received.map((id, i) => { binds['i' + i] = id; return ':i' + i; }).join(',');
        await conn.execute(
          `UPDATE RETURNS_ITEMS SET RETURN_ID = :new_id WHERE RETURN_ID = :old_id AND DESTINATION IS NULL AND ITEM_ID IN (${ph})`,
          binds
        );
        await conn.commit();
        return { ok: true, whole_list: false, credited_return_id: newId, received: received.length, remaining: allIds.length - received.length };
      } catch (e) {
        try { await conn.rollback(); } catch (_) {}
        throw e;
      }
    });
    res.json(out);
  } catch (e) { console.error(e); res.status(e.status || 500).json({ error: e.message }); }
});

// ---- "Close": archives a finished RETURNED batch so it drops off the
//      Returned Goods screen. Deliberately a status change rather than a
//      DELETE — the return record and its items stay in the database for
//      auditing, they just stop cluttering the list. ----
app.post('/api/returns/lists/:id/close', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `UPDATE RETURNS_LISTS SET STATUS = 'CLOSED' WHERE RETURN_ID = :id AND STATUS = 'RETURNED'`,
      { id: req.params.id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   RETURNS > ANALYTICS (wastage reporting)

   One screen answering "what is wastage actually costing us": how much
   stock value is going to the Bin vs Charity vs actually getting credited
   back from a supplier, which items and suppliers show up most in Bin/
   Charity, and how that's trending month to month. Every value is split
   net / VAT / gross using RETURNS_VAT_RATE and each item's IS_VAT flag —
   see the RETURNS_ITEMS comment above for what that means.
   --------------------------------------------------------- */
app.get('/api/returns/analytics', async (req, res) => {
  try {
    const data = await withConnection(async conn => {
      const bucketSql = `
        SELECT
          CASE WHEN i.DESTINATION IS NOT NULL THEN i.DESTINATION ELSE l.STATUS END AS BUCKET,
          COUNT(*) AS ITEM_COUNT,
          SUM(i.QUANTITY) AS TOTAL_QTY,
          SUM(NVL(i.COST_PRICE,0) * i.QUANTITY) AS NET_VALUE,
          SUM(CASE WHEN i.IS_VAT = 1 THEN NVL(i.COST_PRICE,0) * i.QUANTITY * :vatRate ELSE 0 END) AS VAT_VALUE
        FROM RETURNS_ITEMS i
        JOIN RETURNS_LISTS l ON l.RETURN_ID = i.RETURN_ID
        GROUP BY CASE WHEN i.DESTINATION IS NOT NULL THEN i.DESTINATION ELSE l.STATUS END
      `;
      const topItemsSql = `
        SELECT i.ITEM_NAME,
          COUNT(*) AS TIMES,
          SUM(i.QUANTITY) AS TOTAL_QTY,
          SUM(NVL(i.COST_PRICE,0) * i.QUANTITY) AS NET_VALUE,
          SUM(CASE WHEN i.IS_VAT = 1 THEN NVL(i.COST_PRICE,0) * i.QUANTITY * :vatRate ELSE 0 END) AS VAT_VALUE
        FROM RETURNS_ITEMS i
        WHERE i.DESTINATION IN ('BIN','CHARITY')
        GROUP BY i.ITEM_NAME
        ORDER BY SUM(NVL(i.COST_PRICE,0) * i.QUANTITY) DESC
        FETCH FIRST 10 ROWS ONLY
      `;
      const topSuppliersSql = `
        SELECT l.SUPPLIER_NAME,
          COUNT(*) AS ITEM_COUNT,
          SUM(NVL(i.COST_PRICE,0) * i.QUANTITY) AS NET_VALUE,
          SUM(CASE WHEN i.IS_VAT = 1 THEN NVL(i.COST_PRICE,0) * i.QUANTITY * :vatRate ELSE 0 END) AS VAT_VALUE
        FROM RETURNS_ITEMS i JOIN RETURNS_LISTS l ON l.RETURN_ID = i.RETURN_ID
        WHERE i.DESTINATION IN ('BIN','CHARITY')
        GROUP BY l.SUPPLIER_NAME
        ORDER BY SUM(NVL(i.COST_PRICE,0) * i.QUANTITY) DESC
        FETCH FIRST 10 ROWS ONLY
      `;
      const trendSql = `
        SELECT TO_CHAR(i.MOVED_AT, 'YYYY-MM') AS MONTH, i.DESTINATION,
          SUM(NVL(i.COST_PRICE,0) * i.QUANTITY) AS NET_VALUE
        FROM RETURNS_ITEMS i
        WHERE i.DESTINATION IN ('BIN','CHARITY')
          AND i.MOVED_AT >= ADD_MONTHS(TRUNC(SYSDATE,'MM'), -5)
        GROUP BY TO_CHAR(i.MOVED_AT, 'YYYY-MM'), i.DESTINATION
        ORDER BY 1
      `;
      const binds = { vatRate: RETURNS_VAT_RATE };
      const [buckets, topItems, topSuppliers, trend] = await Promise.all([
        conn.execute(bucketSql, binds),
        conn.execute(topItemsSql, binds),
        conn.execute(topSuppliersSql, binds),
        // trendSql has no :vatRate placeholder (it doesn't do a VAT calc),
        // so it must be run with no binds — passing the shared `binds`
        // object here caused NJS-098 ("0 bind placeholders were used in
        // the SQL statement but 1 bind values were provided"), which is
        // what made the whole analytics endpoint 500 ("Could not load
        // analytics").
        conn.execute(trendSql)
      ]);
      return {
        buckets: lower(buckets.rows),
        topItems: lower(topItems.rows),
        topSuppliers: lower(topSuppliers.rows),
        trend: lower(trend.rows)
      };
    });

    // Normalise into named buckets so the frontend never has to guess which
    // statuses/destinations exist — every key is always present, zeroed if
    // there's no data for it yet.
    const empty = () => ({ item_count: 0, total_qty: 0, net_value: 0, vat_value: 0, gross_value: 0 });
    const named = { bin: empty(), charity: empty(), pending: empty(), closed_list: empty(), awaiting_credit: empty(), returned: empty(), closed: empty() };
    const keyFor = b => ({ BIN: 'bin', CHARITY: 'charity', PENDING: 'pending', CLOSED_LIST: 'closed_list', AWAITING_CREDIT: 'awaiting_credit', RETURNED: 'returned', CLOSED: 'closed' }[b]);
    for (const row of data.buckets) {
      const key = keyFor(row.bucket);
      if (!key) continue;
      const net = Number(row.net_value) || 0;
      const vat = Number(row.vat_value) || 0;
      named[key] = {
        item_count: Number(row.item_count) || 0,
        total_qty: Number(row.total_qty) || 0,
        net_value: net,
        vat_value: vat,
        gross_value: net + vat
      };
    }
    const wastage = { // Bin + Charity together = stock that never earned anything back
      net_value: named.bin.net_value + named.charity.net_value,
      vat_value: named.bin.vat_value + named.charity.vat_value,
      gross_value: named.bin.gross_value + named.charity.gross_value,
      item_count: named.bin.item_count + named.charity.item_count
    };
    const backToSupplier = {
      net_value: named.pending.net_value + named.closed_list.net_value + named.awaiting_credit.net_value + named.returned.net_value + named.closed.net_value,
      vat_value: named.pending.vat_value + named.closed_list.vat_value + named.awaiting_credit.vat_value + named.returned.vat_value + named.closed.vat_value,
      gross_value: named.pending.gross_value + named.closed_list.gross_value + named.awaiting_credit.gross_value + named.returned.gross_value + named.closed.gross_value,
      item_count: named.pending.item_count + named.closed_list.item_count + named.awaiting_credit.item_count + named.returned.item_count + named.closed.item_count
    };
    const topItems = data.topItems.map(r => {
      const net = Number(r.net_value) || 0, vat = Number(r.vat_value) || 0;
      return { item_name: r.item_name, times: Number(r.times) || 0, total_qty: Number(r.total_qty) || 0, net_value: net, vat_value: vat, gross_value: net + vat };
    });
    const topSuppliers = data.topSuppliers.map(r => {
      const net = Number(r.net_value) || 0, vat = Number(r.vat_value) || 0;
      return { supplier_name: r.supplier_name, item_count: Number(r.item_count) || 0, net_value: net, vat_value: vat, gross_value: net + vat };
    });
    // Pivot the trend rows into { month, bin_net, charity_net } per month.
    const trendMap = new Map();
    for (const row of data.trend) {
      if (!trendMap.has(row.month)) trendMap.set(row.month, { month: row.month, bin_net: 0, charity_net: 0 });
      const entry = trendMap.get(row.month);
      if (row.destination === 'BIN') entry.bin_net = Number(row.net_value) || 0;
      else if (row.destination === 'CHARITY') entry.charity_net = Number(row.net_value) || 0;
    }
    const trend = Array.from(trendMap.values()).sort((a, b) => a.month.localeCompare(b.month));

    res.json({ buckets: named, wastage, back_to_supplier: backToSupplier, top_items: topItems, top_suppliers: topSuppliers, trend, vat_rate: RETURNS_VAT_RATE });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   RETURNS > STOCK ADJUSTED (VECTOR)

   Write-offs (negative stock adjustments) synced from Vector into
   STOCK_ADJUSTMENTS by test_oracle.py, starting from 23 Sept 2026. The
   sync only ever INSERTS new rows; DISMISSED is owned by this app, so a row
   that has been cleared (or turned into a supplier return) stays gone.
   DISMISSED_ACTION records how: 'DELETED' (cross + confirm) or
   'ADDED_TO_RETURN' (set inside /api/returns/scan-add above).
   Paths deliberately start with /api/returns/ so the existing 'returns'
   module permission covers them.
   --------------------------------------------------------- */

// ---- Every write-off still waiting to be dealt with, newest first. The
//      time is formatted by Oracle (TO_CHAR) rather than sent as a Date so
//      it shows exactly as Vector recorded it, with no timezone shift. ----
app.get('/api/returns/stock-adjustments', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT STOCKADJUSTID, STOCKID, STOCK_NAME, ADJUST_QTY,
              TO_CHAR(ADJUST_DATETIME, 'DD Mon YYYY HH24:MI') AS ADJUST_DATETIME_TXT,
              REASON,
              (SELECT LISTAGG(b.BARCODE, ' ') WITHIN GROUP (ORDER BY b.BARCODE)
                 FROM VEBARCODES b WHERE b.STOCKID = STOCK_ADJUSTMENTS.STOCKID) AS BARCODE
       FROM STOCK_ADJUSTMENTS
       WHERE DISMISSED = 'N'
       ORDER BY ADJUST_DATETIME DESC
       FETCH FIRST 500 ROWS ONLY`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Cross + confirm on the screen: clears one write-off from the list.
//      Soft delete on purpose — the row stays (DISMISSED = 'Y') so the sync
//      knows it has already been seen and never re-adds it. ----
app.post('/api/returns/stock-adjustments/:id/dismiss', async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'invalid id' });
  try {
    await withConnection(conn => conn.execute(
      `UPDATE STOCK_ADJUSTMENTS
       SET DISMISSED = 'Y', DISMISSED_AT = SYSTIMESTAMP, DISMISSED_ACTION = 'DELETED'
       WHERE STOCKADJUSTID = :id AND DISMISSED = 'N'`,
      { id },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   WAREHOUSE LIST > DAMAGE LOGS

   Staff-logged damage found in the warehouse — separate from
   STOCK_ADJUSTMENTS above (that's write-offs synced from Vector). A
   barcode/name-search lookup creates an entry with quantity, reason and
   photos; entries sit on the Damaged List until edited/deleted there, or
   picked up from Returns > Warehouse Damages, which turns one into a
   supplier return (or Charity/Bin) and deletes the entry (and its photos,
   via ON DELETE CASCADE) in the same transaction — see damageId handling
   inside /api/returns/scan-add above.
   --------------------------------------------------------- */

// ---- Scan a barcode for a Damage Log entry — just the product, no supplier
//      list needed (unlike /api/returns/scan-lookup) since this doesn't pick
//      a supplier until it's later turned into a return from Warehouse
//      Damages). ----
app.get('/api/warehouse/damage-scan-lookup/:code', async (req, res) => {
  const code = (req.params.code || '').trim();
  if (!code) return res.json({ item: null });
  try {
    const item = await withConnection(async conn => {
      const result = await conn.execute(
        `SELECT s.STOCKID, s.NAME, b.BARCODE
         FROM VEBARCODES b JOIN VESTOCK s ON s.STOCKID = b.STOCKID
         WHERE b.BARCODE = :code`,
        { code }
      );
      const rows = lower(result.rows);
      if (rows.length > 1) return { items: rows };
      return rows.length ? rows[0] : null;
    });
    if (item && item.items) return res.json({ item: null, items: item.items });
    res.json({ item });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Every damage log entry, newest first, with a photo count for the
//      Damaged List's "Photos" column. Used both by the Warehouse List side
//      (Damaged List / hub count) and by Returns > Warehouse Damages, which
//      reads the exact same rows. ----
app.get('/api/warehouse/damage-logs', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT d.DAMAGE_ID, d.STOCKID, d.ITEM_NAME, d.BARCODE, d.QUANTITY, d.REASON, d.CREATED_BY,
              d.REDUCED_PRICE, d.CURRENT_PRICE, d.LOCATION,
              TO_CHAR(d.CREATED_AT, 'DD Mon YYYY HH24:MI') AS CREATED_AT_TXT,
              (SELECT COUNT(*) FROM WAREHOUSE_DAMAGE_IMAGES wi WHERE wi.DAMAGE_ID = d.DAMAGE_ID) AS IMAGE_COUNT
       FROM WAREHOUSE_DAMAGE_LOGS d
       WHERE d.WRITEOFF_AT IS NULL
       ORDER BY d.CREATED_AT DESC
       FETCH FIRST 1000 ROWS ONLY`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Returns > Warehouse Damages reads through this alias so its client
//      code lives alongside the rest of Returns (same reasoning as the
//      /api/returns/ prefix on /api/returns/stock-adjustments above) — same
//      underlying table and shape as /api/warehouse/damage-logs.
//      REDUCED_PRICE/CURRENT_PRICE: set via PUT .../reduced-price below when
//      staff choose "Reduced Price" instead of "Return to Supplier" — the
//      entry stays in this same list, just with the price it was marked
//      down to (and what it was reduced from) shown alongside it. ----
app.get('/api/returns/warehouse-damages', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT d.DAMAGE_ID, d.STOCKID, d.ITEM_NAME, d.BARCODE, d.QUANTITY, d.REASON,
              d.REDUCED_PRICE, d.CURRENT_PRICE, d.LOCATION,
              TO_CHAR(d.CREATED_AT, 'DD Mon YYYY HH24:MI') AS CREATED_AT_TXT,
              (SELECT COUNT(*) FROM WAREHOUSE_DAMAGE_IMAGES wi WHERE wi.DAMAGE_ID = d.DAMAGE_ID) AS IMAGE_COUNT
       FROM WAREHOUSE_DAMAGE_LOGS d
       WHERE d.WRITEOFF_AT IS NULL
       ORDER BY d.CREATED_AT DESC
       FETCH FIRST 500 ROWS ONLY`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Returns > Write-off List. A damage entry is moved here from Warehouse
//      Damages ("Move to Write-off List" in the choice popup). It is the
//      same WAREHOUSE_DAMAGE_LOGS row (same photos, quantity, reason and
//      location) with WRITEOFF_AT set — which hides it from Warehouse
//      Damages and the warehouse Damaged List and shows it here instead.
//      From this list it can be added to a supplier's return list through
//      the exact same POST /api/returns/scan-add { damage_id } path as
//      Warehouse Damages (that deletes the row, or keeps the remainder on
//      this list after a partial send), or cleared with the existing
//      DELETE /api/warehouse/damage-logs/:id. ----
app.put('/api/returns/warehouse-damages/:id/writeoff', async (req, res) => {
  const by = (req.portalUser && req.portalUser.name) ? String(req.portalUser.name).slice(0, 200) : null;
  try {
    const r = await withConnection(conn => conn.execute(
      `UPDATE WAREHOUSE_DAMAGE_LOGS
          SET WRITEOFF_AT = SYSTIMESTAMP, WRITEOFF_BY = :written_by
        WHERE DAMAGE_ID = :id AND WRITEOFF_AT IS NULL`,
      { written_by: { val: by, type: oracledb.STRING }, id: req.params.id },
      { autoCommit: true }
    ));
    if (!r.rowsAffected) return res.status(409).json({ error: 'This entry is not on the Warehouse Damages list (it may already have been moved)' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});
app.get('/api/returns/writeoff-list', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT d.DAMAGE_ID, d.STOCKID, d.ITEM_NAME, d.BARCODE, d.QUANTITY, d.REASON, d.LOCATION,
              d.REDUCED_PRICE, d.CURRENT_PRICE, d.WRITEOFF_BY,
              TO_CHAR(d.CREATED_AT, 'DD Mon YYYY HH24:MI') AS CREATED_AT_TXT,
              TO_CHAR(d.WRITEOFF_AT, 'DD Mon YYYY HH24:MI') AS WRITEOFF_AT_TXT,
              (SELECT COUNT(*) FROM WAREHOUSE_DAMAGE_IMAGES wi WHERE wi.DAMAGE_ID = d.DAMAGE_ID) AS IMAGE_COUNT
       FROM WAREHOUSE_DAMAGE_LOGS d
       WHERE d.WRITEOFF_AT IS NOT NULL
       ORDER BY d.WRITEOFF_AT DESC
       FETCH FIRST 500 ROWS ONLY`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Set (or clear) the reduced price on a Warehouse Damages entry — the
//      "Reduced Price" alternative to "Return to Supplier": rather than
//      moving to a supplier's return list, the entry just stays here with
//      REDUCED_PRICE/CURRENT_PRICE recorded so the list can show what it was
//      marked down to. CURRENT_PRICE is a snapshot of the retail price at
//      the moment it was reduced (client fetches it from
//      /api/stock/:stockid/retail-price), not a live lookup, so the "was
//      £X" note stays accurate even if the retail price changes later. ----
app.put('/api/warehouse/damage-logs/:id/reduced-price', async (req, res) => {
  const { reduced_price, current_price } = req.body || {};
  if (reduced_price === undefined || reduced_price === null || reduced_price === '' || isNaN(Number(reduced_price))) {
    return res.status(400).json({ error: 'reduced_price is required' });
  }
  try {
    await withConnection(conn => conn.execute(
      `UPDATE WAREHOUSE_DAMAGE_LOGS SET REDUCED_PRICE = :reduced_price, CURRENT_PRICE = :current_price WHERE DAMAGE_ID = :id`,
      {
        reduced_price: Number(reduced_price),
        current_price: { val: (current_price === undefined || current_price === null || current_price === '') ? null : Number(current_price), type: oracledb.NUMBER },
        id: req.params.id
      },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Create a damage log entry — scanned or name-searched product plus
//      quantity and reason. Photos (if any) are uploaded separately right
//      after, via the images endpoint below, once this returns damage_id. ----
app.post('/api/warehouse/damage-logs', async (req, res) => {
  const { stockid, item_name, barcode, quantity, reason, created_by, location } = req.body || {};
  if (!item_name) return res.status(400).json({ error: 'item_name is required' });
  try {
    const damageId = await withConnection(async conn => {
      const result = await conn.execute(
        `INSERT INTO WAREHOUSE_DAMAGE_LOGS (STOCKID, ITEM_NAME, BARCODE, QUANTITY, REASON, CREATED_BY, LOCATION)
         VALUES (:stockid, :item_name, :barcode, :quantity, :reason, :created_by, :location)
         RETURNING DAMAGE_ID INTO :out_id`,
        {
          stockid: { val: stockid === undefined || stockid === null ? null : Number(stockid), type: oracledb.NUMBER },
          item_name: String(item_name).slice(0, 300),
          barcode: { val: barcode ? String(barcode).slice(0, 100) : null, type: oracledb.STRING },
          quantity: { val: Number(quantity) > 0 ? Number(quantity) : 1, type: oracledb.NUMBER },
          reason: { val: reason ? String(reason).slice(0, 200) : null, type: oracledb.STRING },
          created_by: { val: created_by || null, type: oracledb.STRING },
          location: { val: location ? String(location).slice(0, 300) : null, type: oracledb.STRING },
          out_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
        },
        { autoCommit: true }
      );
      return result.outBinds.out_id[0];
    });
    res.json({ damage_id: damageId });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Edit quantity/reason from the Damaged List ----
app.put('/api/warehouse/damage-logs/:id', async (req, res) => {
  const { quantity, reason, location } = req.body || {};
  const hasLocation = Object.prototype.hasOwnProperty.call(req.body || {}, 'location');
  try {
    await withConnection(conn => conn.execute(
      `UPDATE WAREHOUSE_DAMAGE_LOGS
       SET QUANTITY = :quantity, REASON = :reason,
           LOCATION = CASE WHEN :has_location = 1 THEN :location ELSE LOCATION END
       WHERE DAMAGE_ID = :id`,
      {
        quantity: { val: Number(quantity) > 0 ? Number(quantity) : 1, type: oracledb.NUMBER },
        reason: { val: reason ? String(reason).slice(0, 200) : null, type: oracledb.STRING },
        has_location: { val: hasLocation ? 1 : 0, type: oracledb.NUMBER },
        location: { val: location ? String(location).slice(0, 300) : null, type: oracledb.STRING },
        id: req.params.id
      },
      { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Delete a damage log entry outright — from the ✕ on the Damaged List,
//      the ✕ on Returns > Warehouse Damages, or (with ON DELETE CASCADE
//      taking its images) as part of turning it into a return — see
//      damageId handling inside /api/returns/scan-add above. ----
app.delete('/api/warehouse/damage-logs/:id', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM WAREHOUSE_DAMAGE_LOGS WHERE DAMAGE_ID = :id`, { id: req.params.id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ---- Photos on a damage log entry — same data-URL-in-a-CLOB pattern, and
//      the same client-side downscale/compress before upload, as
//      RETURNS_ITEM_IMAGES above. ----
app.get('/api/warehouse/damage-logs/:id/images', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT IMAGE_ID, FILENAME, IMAGE_DATA, CREATED_AT FROM WAREHOUSE_DAMAGE_IMAGES WHERE DAMAGE_ID = :id ORDER BY CREATED_AT`,
      { id: req.params.id }
    ));
    const rows = lower(result.rows);
    const images = await Promise.all(rows.map(async r => ({
      image_id: r.image_id,
      filename: r.filename,
      created_at: r.created_at,
      data: await clobToString(r.image_data)
    })));
    res.json({ images });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/warehouse/damage-logs/:id/images', async (req, res) => {
  const damageId = Number(req.params.id);
  const images = Array.isArray(req.body && req.body.images) ? req.body.images : [];
  if (!damageId) return res.status(400).json({ error: 'invalid damage log id' });
  if (!images.length) return res.status(400).json({ error: 'No photos supplied' });
  if (images.length > RETURNS_IMAGE_MAX_PER_UPLOAD) {
    return res.status(400).json({ error: 'Up to ' + RETURNS_IMAGE_MAX_PER_UPLOAD + ' photos at a time' });
  }
  try {
    const created = await withConnection(async conn => {
      const check = await conn.execute(`SELECT 1 FROM WAREHOUSE_DAMAGE_LOGS WHERE DAMAGE_ID = :id`, { id: damageId });
      if (!check.rows.length) throw Object.assign(new Error('Damage log entry not found'), { status: 404 });
      const out = [];
      for (const img of images) {
        const dataUrl = img && img.data;
        if (typeof dataUrl !== 'string' || !RETURNS_IMAGE_DATA_URL_RE.test(dataUrl)) {
          throw Object.assign(new Error('One of the photos was not a valid image'), { status: 400 });
        }
        const approxBytes = Math.ceil((dataUrl.length - dataUrl.indexOf(',') - 1) * 3 / 4);
        if (approxBytes > RETURNS_IMAGE_MAX_BYTES) {
          throw Object.assign(new Error('One of the photos is too large'), { status: 400 });
        }
        const filename = img.filename ? String(img.filename).slice(0, 300) : null;
        const result = await conn.execute(
          `INSERT INTO WAREHOUSE_DAMAGE_IMAGES (DAMAGE_ID, IMAGE_DATA, FILENAME)
           VALUES (:damage_id, :image_data, :filename)
           RETURNING IMAGE_ID INTO :out_id`,
          {
            damage_id: damageId,
            image_data: { val: dataUrl, type: oracledb.CLOB },
            filename,
            out_id: { dir: oracledb.BIND_OUT, type: oracledb.NUMBER }
          },
          { autoCommit: true }
        );
        out.push({ image_id: result.outBinds.out_id[0], filename });
      }
      return out;
    });
    res.json({ images: created });
  } catch (e) {
    console.error(e);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.delete('/api/warehouse/damage-images/:imageId', async (req, res) => {
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM WAREHOUSE_DAMAGE_IMAGES WHERE IMAGE_ID = :id`, { id: req.params.imageId }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   STARTUP
   --------------------------------------------------------- */

// Creates the two RETURNS tables if they're not there yet. Runs on every
// boot: ORA-00955 ("name is already used") just means a previous boot
// already made it, so that one error is swallowed and anything else is
// logged loudly. This is why you don't have to run any SQL by hand —
// deploy the server once and the tables appear.
async function ensureReturnsTables() {
  const statements = [
    `CREATE TABLE RETURNS_LISTS (
       RETURN_ID      NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       SUPPID         NUMBER,
       SUPPLIER_NAME  VARCHAR2(200) NOT NULL,
       STATUS         VARCHAR2(30) DEFAULT 'PENDING' NOT NULL,
       CREATED_BY     VARCHAR2(200),
       CREATED_AT     TIMESTAMP DEFAULT SYSTIMESTAMP,
       RETURNED_AT    TIMESTAMP,
       CREDIT_NOTE_AT TIMESTAMP
     )`,
    `CREATE TABLE RETURNS_ITEMS (
       ITEM_ID     NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       RETURN_ID   NUMBER NOT NULL REFERENCES RETURNS_LISTS(RETURN_ID),
       STOCKID     NUMBER,
       ITEM_NAME   VARCHAR2(300) NOT NULL,
       BARCODE     VARCHAR2(100),
       COST_PRICE  NUMBER,
       QUANTITY    NUMBER DEFAULT 1,
       LOCATION    VARCHAR2(300),
       RETURN_REASON VARCHAR2(200),
       ADDED_AT    TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `CREATE INDEX RETURNS_LISTS_SUPP_IX ON RETURNS_LISTS (SUPPID, STATUS)`,
    `CREATE INDEX RETURNS_ITEMS_LIST_IX ON RETURNS_ITEMS (RETURN_ID)`,
    // Added after the first release — existing installs already have the
    // table, so this runs as an ALTER. ORA-01430 ("column already exists")
    // is swallowed below in the same way ORA-00955 is.
    `ALTER TABLE RETURNS_ITEMS ADD (RETURN_REASON VARCHAR2(200))`,
    // VAT support — see the RETURNS_ITEMS comment near the top of this
    // section for what IS_VAT means and how it's used.
    `ALTER TABLE RETURNS_ITEMS ADD (IS_VAT NUMBER(1) DEFAULT 0)`,
    // Bin/Charity support — DESTINATION/MOVED_AT are read and written all
    // over the RETURNS > STOCK ADJUSTED / ANALYTICS code below (moveReturnsItem
    // on the client, the analytics bucket/top-items/trend queries, the Charity
    // List / Bin List screens) but the columns were never added here, so every
    // query touching them failed with ORA-00904 ("invalid identifier") —
    // that's what "Could not load analytics" was. Adding them now.
    `ALTER TABLE RETURNS_ITEMS ADD (DESTINATION VARCHAR2(20))`,
    `ALTER TABLE RETURNS_ITEMS ADD (MOVED_AT TIMESTAMP)`,
    // Evidence photos for a return item (damaged goods, out-of-date labels,
    // etc.) — staff can attach these when the item is first added (Scan
    // Returns / Stock Adjusted share the same modal) or any time afterwards
    // from a return list / Charity List / Bin List, for anything missed at
    // the time. Stored as a data URL in a CLOB, same pattern as the other
    // in-browser image uploads in this file (WHATSAPP_FLYER_IMAGES etc.) —
    // this is staff phone photos, not the Vector-synced product shots in
    // STOCK_IMAGES, which is a different table for a different purpose.
    `CREATE TABLE RETURNS_ITEM_IMAGES (
       IMAGE_ID    NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       ITEM_ID     NUMBER NOT NULL REFERENCES RETURNS_ITEMS(ITEM_ID) ON DELETE CASCADE,
       IMAGE_DATA  CLOB NOT NULL,
       FILENAME    VARCHAR2(300),
       CREATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `CREATE INDEX RETURNS_ITEM_IMAGES_ITEM_IX ON RETURNS_ITEM_IMAGES (ITEM_ID)`,
    // "Close List" + sign-off support. CLOSED_AT is set when a list moves
    // PENDING -> CLOSED_LIST. RETURNED_BY / ACCEPTED_BY / SIGNOFF_DATE /
    // SIGNATURE are filled in when "Items Returned" is tapped (signature is
    // a PNG data URL held in a CLOB, same pattern as the item photos).
    `ALTER TABLE RETURNS_LISTS ADD (CLOSED_AT TIMESTAMP)`,
    `ALTER TABLE RETURNS_LISTS ADD (RETURNED_BY VARCHAR2(200))`,
    `ALTER TABLE RETURNS_LISTS ADD (ACCEPTED_BY VARCHAR2(200))`,
    `ALTER TABLE RETURNS_LISTS ADD (SIGNOFF_DATE DATE)`,
    `ALTER TABLE RETURNS_LISTS ADD (SIGNATURE CLOB)`,
    // Bin List / Charity List "Close list": each close creates a
    // DISPOSAL_CLOSURES row and stamps the open items with its CLOSE_ID.
    // DISPOSAL_CLOSE_ID IS NULL = still on the open list.
    `CREATE TABLE DISPOSAL_CLOSURES (
       CLOSE_ID    NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       DESTINATION VARCHAR2(20) NOT NULL,
       CLOSED_AT   TIMESTAMP DEFAULT SYSTIMESTAMP,
       CLOSED_BY   VARCHAR2(200)
     )`,
    `ALTER TABLE RETURNS_ITEMS ADD (DISPOSAL_CLOSE_ID NUMBER)`,
    `CREATE INDEX RETURNS_ITEMS_DCLOSE_IX ON RETURNS_ITEMS (DESTINATION, DISPOSAL_CLOSE_ID)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[returns] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        // 955  = object already exists   (table/index made on an earlier boot)
        // 1430 = column already exists   (ALTER already applied)
        if (e.errorNum !== 955 && e.errorNum !== 1430) console.error('[returns] schema error:', e.message);
      }
    }
  });
}

// Creates STOCK_ADJUSTMENTS (Vector write-offs, filled by test_oracle.py) if
// it isn't there yet. Same pattern as ensureReturnsTables: ORA-00955 just
// means an earlier boot (or the manual SQL script) already made it.
// test_oracle.py reads MAX(ADJUST_DATETIME) from this table on every run, so
// the table must exist before that script's next run — booting this server
// once, or running create_stock_adjustments.sql, both do that.
async function ensureStockAdjustmentsTable() {
  const statements = [
    `CREATE TABLE STOCK_ADJUSTMENTS (
       STOCKADJUSTID    NUMBER PRIMARY KEY,
       STOCKID          NUMBER,
       STOCK_NAME       VARCHAR2(300),
       ADJUST_QTY       NUMBER,
       ADJUST_DATETIME  TIMESTAMP,
       REASON           VARCHAR2(200),
       DISMISSED        CHAR(1) DEFAULT 'N' NOT NULL,
       DISMISSED_AT     TIMESTAMP,
       DISMISSED_ACTION VARCHAR2(20),
       RETURN_ITEM_ID   NUMBER,
       SYNCED_AT        TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `CREATE INDEX STOCK_ADJ_DISMISSED_IX ON STOCK_ADJUSTMENTS (DISMISSED, ADJUST_DATETIME)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[stock-adjustments] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        // 955 = object already exists (table/index made on an earlier boot)
        if (e.errorNum !== 955) console.error('[stock-adjustments] schema error:', e.message);
      }
    }
  });
}

// Creates the Warehouse List > Damage Logs tables if they're not there yet.
// Same pattern as ensureReturnsTables: ORA-00955 ("name is already used")
// just means an earlier boot already made it.
async function ensureWarehouseDamageTables() {
  const statements = [
    `CREATE TABLE WAREHOUSE_DAMAGE_LOGS (
       DAMAGE_ID   NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       STOCKID     NUMBER,
       ITEM_NAME   VARCHAR2(300) NOT NULL,
       BARCODE     VARCHAR2(100),
       QUANTITY    NUMBER DEFAULT 1,
       REASON      VARCHAR2(200),
       CREATED_BY  VARCHAR2(200),
       CREATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `CREATE INDEX WAREHOUSE_DAMAGE_LOGS_AT_IX ON WAREHOUSE_DAMAGE_LOGS (CREATED_AT)`,
    // Evidence photos for a damage log entry — same data-URL-in-a-CLOB
    // pattern as RETURNS_ITEM_IMAGES. ON DELETE CASCADE means turning an
    // entry into a return (or just deleting it from the Damaged List) never
    // leaves orphaned photo rows behind.
    `CREATE TABLE WAREHOUSE_DAMAGE_IMAGES (
       IMAGE_ID    NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       DAMAGE_ID   NUMBER NOT NULL REFERENCES WAREHOUSE_DAMAGE_LOGS(DAMAGE_ID) ON DELETE CASCADE,
       IMAGE_DATA  CLOB NOT NULL,
       FILENAME    VARCHAR2(300),
       CREATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP
     )`,
    `CREATE INDEX WAREHOUSE_DAMAGE_IMAGES_DMG_IX ON WAREHOUSE_DAMAGE_IMAGES (DAMAGE_ID)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[warehouse-damage] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        // 955 = object already exists (table/index made on an earlier boot)
        if (e.errorNum !== 955) console.error('[warehouse-damage] schema error:', e.message);
      }
    }
  });
}

// Adds REDUCED_PRICE / CURRENT_PRICE to WAREHOUSE_DAMAGE_LOGS — used by
// Returns > Warehouse Damages' "Reduced Price" option (as an alternative to
// "Return to Supplier"): the entry stays on the Warehouse Damages list
// rather than being turned into a return, just carrying the price it was
// marked down to (and the price it was reduced from, for display). Same
// ORA-01430 ("column already exists") pattern as ensureWhatsappInboundChannelColumn.
async function ensureWarehouseDamagePriceColumns() {
  try {
    await withConnection(conn => conn.execute(
      `ALTER TABLE WAREHOUSE_DAMAGE_LOGS ADD (REDUCED_PRICE NUMBER, CURRENT_PRICE NUMBER)`,
      {},
      { autoCommit: true }
    ));
    console.log('[warehouse-damage] added REDUCED_PRICE/CURRENT_PRICE columns to WAREHOUSE_DAMAGE_LOGS');
  } catch (e) {
    // 1430 = column already exists (migration already applied on an earlier boot)
    if (e.errorNum !== 1430) console.error('[warehouse-damage] price column migration error:', e.message);
  }
}

// Adds LOCATION to WAREHOUSE_DAMAGE_LOGS — where the damaged stock is sitting,
// entered (typed or scanned) right after the product is scanned. It carries
// across onto the return item when a damage entry is added to a supplier
// return. Same ORA-01430 ("column already exists") pattern as above.
async function ensureWarehouseDamageLocationColumn() {
  try {
    await withConnection(conn => conn.execute(
      `ALTER TABLE WAREHOUSE_DAMAGE_LOGS ADD (LOCATION VARCHAR2(300))`,
      {},
      { autoCommit: true }
    ));
    console.log('[warehouse-damage] added LOCATION column to WAREHOUSE_DAMAGE_LOGS');
  } catch (e) {
    // 1430 = column already exists (migration already applied on an earlier boot)
    if (e.errorNum !== 1430) console.error('[warehouse-damage] location column migration error:', e.message);
  }
}

// Adds WRITEOFF_AT / WRITEOFF_BY to WAREHOUSE_DAMAGE_LOGS — set when a damage
// entry is moved to Returns > Write-off List (NULL = still on Warehouse
// Damages). Same ORA-01430 ("column already exists") pattern as above.
async function ensureWarehouseDamageWriteoffColumns() {
  try {
    await withConnection(conn => conn.execute(
      `ALTER TABLE WAREHOUSE_DAMAGE_LOGS ADD (WRITEOFF_AT TIMESTAMP, WRITEOFF_BY VARCHAR2(200))`,
      {},
      { autoCommit: true }
    ));
    console.log('[warehouse-damage] added WRITEOFF_AT/WRITEOFF_BY columns to WAREHOUSE_DAMAGE_LOGS');
  } catch (e) {
    // 1430 = column already exists (migration already applied on an earlier boot)
    if (e.errorNum !== 1430) console.error('[warehouse-damage] write-off column migration error:', e.message);
  }
}

// Adds the CHANNEL column to WHATSAPP_INBOUND (which number — 'api' or
// 'coex' — a reply came in on) if it isn't there yet. Runs on every boot,
// same pattern as ensureReturnsTables above: ORA-01430 ("column already
// exists") just means a previous boot already applied it, so that one error
// is swallowed and anything else is logged loudly. Nothing to run by hand.
async function ensureWhatsappInboundChannelColumn() {
  try {
    await withConnection(conn => conn.execute(
      `ALTER TABLE WHATSAPP_INBOUND ADD (CHANNEL VARCHAR2(20) DEFAULT 'api' NOT NULL)`,
      {},
      { autoCommit: true }
    ));
    console.log('[whatsapp] added CHANNEL column to WHATSAPP_INBOUND');
  } catch (e) {
    // 1430 = column already exists (migration already applied on an earlier boot)
    // 942  = table doesn't exist yet (WHATSAPP_INBOUND is created manually —
    //        see the comment above its CREATE TABLE further up this file;
    //        nothing to do here until that table exists)
    if (e.errorNum !== 1430 && e.errorNum !== 942) console.error('[whatsapp] CHANNEL column migration error:', e.message);
  }
}

/* ---------------------------------------------------------
   LABEL PRINTER (home tile "Label Printer")
   Custom labels: a size in mm plus any number of text and barcode
   elements, each with its own position and size. Every saved label is
   stored as one row; the element list is kept as JSON in CONFIG so the
   label can be re-opened and edited exactly as it was saved.

   Table (created automatically on boot by ensureLabelTemplatesTable):
     LABEL_TEMPLATES (LABEL_ID, NAME, NAME_KEY, WIDTH_MM, HEIGHT_MM,
                      CONFIG CLOB, CREATED_BY/AT, UPDATED_BY/AT)
   NAME_KEY is the lower-cased name with a unique index, so two labels
   cannot share a name (ignoring upper/lower case).

   Endpoints (all gated by the 'labels' portal module):
     GET    /api/labels        -> { labels: [...] } newest-edited first
     POST   /api/labels        -> create   { name, width_mm, height_mm, config }
     PUT    /api/labels/:id    -> overwrite an existing label (rename too)
     DELETE /api/labels/:id    -> delete
   --------------------------------------------------------- */
async function ensureLabelTemplatesTable() {
  const statements = [
    `CREATE TABLE LABEL_TEMPLATES (
       LABEL_ID   NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       NAME       VARCHAR2(200) NOT NULL,
       NAME_KEY   VARCHAR2(200) NOT NULL,
       WIDTH_MM   NUMBER(7,2) NOT NULL,
       HEIGHT_MM  NUMBER(7,2) NOT NULL,
       CONFIG     CLOB NOT NULL,
       CREATED_BY VARCHAR2(200),
       CREATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP,
       UPDATED_BY VARCHAR2(200),
       UPDATED_AT TIMESTAMP
     )`,
    `CREATE UNIQUE INDEX LABEL_TEMPLATES_NAME_UX ON LABEL_TEMPLATES (NAME_KEY)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[labels] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        // 955 = object already exists (made on an earlier boot)
        if (e.errorNum !== 955) console.error('[labels] schema error:', e.message);
      }
    }
  });
}

// Pictures on labels are stored inside the label design as data: URLs (the browser shrinks them first).
const LABEL_MAX_JSON_CHARS = 8000000;
function labelElementsOk(elements) {
  for (const el of elements) {
    if (el && el.type === 'image') {
      if (typeof el.src !== 'string' || !/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(el.src)) return false;
    }
  }
  return true;
}

// Validates a create/edit body. Returns { error } or the cleaned values.
function parseLabelBody(body) {
  body = body || {};
  const name = String(body.name || '').trim().slice(0, 200);
  if (!name) return { error: 'Enter a name for the label' };
  const w = Number(body.width_mm);
  const h = Number(body.height_mm);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 5 || h < 5 || w > 500 || h > 500) {
    return { error: 'Label width and height must be between 5 and 500 mm' };
  }
  const cfg = body.config;
  if (!cfg || !Array.isArray(cfg.elements)) return { error: 'The label design is missing' };
  if (cfg.elements.length > 60) return { error: 'A label can have at most 60 items' };
  if (!labelElementsOk(cfg.elements)) return { error: 'One of the pictures on the label is not a valid image' };
  const json = JSON.stringify({ elements: cfg.elements });
  if (json.length > LABEL_MAX_JSON_CHARS) return { error: 'The label design is too large (try smaller pictures)' };
  return {
    name,
    nameKey: name.toLowerCase(),
    width: Math.round(w * 100) / 100,
    height: Math.round(h * 100) / 100,
    json
  };
}

app.get('/api/labels', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT LABEL_ID, NAME, WIDTH_MM, HEIGHT_MM, CONFIG, CREATED_BY, CREATED_AT, UPDATED_BY, UPDATED_AT
       FROM LABEL_TEMPLATES
       ORDER BY NVL(UPDATED_AT, CREATED_AT) DESC, LABEL_ID DESC`,
      {},
      { fetchInfo: { CONFIG: { type: oracledb.STRING } } }
    ));
    const labels = lower(result.rows).map(r => {
      let elements = [];
      try { elements = (JSON.parse(r.config || '{}').elements) || []; } catch (_) { elements = []; }
      return {
        label_id: r.label_id,
        name: r.name,
        width_mm: Number(r.width_mm),
        height_mm: Number(r.height_mm),
        elements,
        created_by: r.created_by,
        updated_by: r.updated_by || r.created_by,
        updated_at: r.updated_at || r.created_at
      };
    });
    res.json({ labels });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/labels', async (req, res) => {
  const p = parseLabelBody(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  try {
    const newId = await withConnection(async conn => {
      const r = await conn.execute(
        `INSERT INTO LABEL_TEMPLATES (NAME, NAME_KEY, WIDTH_MM, HEIGHT_MM, CONFIG, CREATED_BY)
         VALUES (:lbl_name, :lbl_key, :lbl_w, :lbl_h, :lbl_config, :lbl_user)
         RETURNING LABEL_ID INTO :lbl_new_id`,
        {
          lbl_name: { val: p.name, type: oracledb.STRING },
          lbl_key: { val: p.nameKey, type: oracledb.STRING },
          lbl_w: p.width,
          lbl_h: p.height,
          lbl_config: { val: p.json, type: oracledb.CLOB },
          lbl_user: { val: cnUserName(req), type: oracledb.STRING },
          lbl_new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        },
        { autoCommit: true }
      );
      return r.outBinds.lbl_new_id[0];
    });
    res.json({ ok: true, label_id: newId });
  } catch (e) {
    if (e.errorNum === 1) return res.status(409).json({ error: 'A label with that name already exists — choose a different name.' });
    console.error(e); res.status(500).json({ error: e.message });
  }
});

app.put('/api/labels/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad label id' });
  const p = parseLabelBody(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  try {
    const rows = await withConnection(async conn => {
      const r = await conn.execute(
        `UPDATE LABEL_TEMPLATES
            SET NAME = :lbl_name, NAME_KEY = :lbl_key, WIDTH_MM = :lbl_w, HEIGHT_MM = :lbl_h,
                CONFIG = :lbl_config, UPDATED_BY = :lbl_user, UPDATED_AT = SYSTIMESTAMP
          WHERE LABEL_ID = :lbl_id`,
        {
          lbl_name: { val: p.name, type: oracledb.STRING },
          lbl_key: { val: p.nameKey, type: oracledb.STRING },
          lbl_w: p.width,
          lbl_h: p.height,
          lbl_config: { val: p.json, type: oracledb.CLOB },
          lbl_user: { val: cnUserName(req), type: oracledb.STRING },
          lbl_id: id
        },
        { autoCommit: true }
      );
      return r.rowsAffected;
    });
    if (!rows) return res.status(404).json({ error: 'That label no longer exists.' });
    res.json({ ok: true, label_id: id });
  } catch (e) {
    if (e.errorNum === 1) return res.status(409).json({ error: 'A label with that name already exists — choose a different name.' });
    console.error(e); res.status(500).json({ error: e.message });
  }
});

app.delete('/api/labels/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad label id' });
  try {
    const rows = await withConnection(async conn => {
      const r = await conn.execute(`DELETE FROM LABEL_TEMPLATES WHERE LABEL_ID = :lbl_id`, { lbl_id: id }, { autoCommit: true });
      return r.rowsAffected;
    });
    if (!rows) return res.status(404).json({ error: 'That label no longer exists.' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   STANDARD LABELS (Label Printer -> "Standard labels")
   A standard label is a reusable template: a fixed label size plus the
   size/position of every text box and barcode (text boxes can be set to
   "auto-fit" so the biggest font that fits is used). Choosing one under
   New label or in the Print queue starts from this layout.
   Same shape as LABEL_TEMPLATES, in its own table so the two lists never
   mix. Table is created automatically on boot (ensureLabelStandardsTable).

   Endpoints (gated by the 'labels' module, the /api/labels prefix covers them):
     GET    /api/labels-standards        -> { standards: [...] }
     POST   /api/labels-standards        -> create { name, width_mm, height_mm, config }
     PUT    /api/labels-standards/:id    -> edit / rename
     DELETE /api/labels-standards/:id    -> delete
   --------------------------------------------------------- */
async function ensureLabelStandardsTable() {
  const statements = [
    `CREATE TABLE LABEL_STANDARDS (
       STANDARD_ID NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       NAME        VARCHAR2(200) NOT NULL,
       NAME_KEY    VARCHAR2(200) NOT NULL,
       WIDTH_MM    NUMBER(7,2) NOT NULL,
       HEIGHT_MM   NUMBER(7,2) NOT NULL,
       CONFIG      CLOB NOT NULL,
       CREATED_BY  VARCHAR2(200),
       CREATED_AT  TIMESTAMP DEFAULT SYSTIMESTAMP,
       UPDATED_BY  VARCHAR2(200),
       UPDATED_AT  TIMESTAMP
     )`,
    `CREATE UNIQUE INDEX LABEL_STANDARDS_NAME_UX ON LABEL_STANDARDS (NAME_KEY)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[label-standards] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        if (e.errorNum !== 955) console.error('[label-standards] schema error:', e.message);
      }
    }
  });
}

app.get('/api/labels-standards', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT STANDARD_ID, NAME, WIDTH_MM, HEIGHT_MM, CONFIG, CREATED_BY, CREATED_AT, UPDATED_BY, UPDATED_AT
       FROM LABEL_STANDARDS
       ORDER BY LOWER(NAME), STANDARD_ID`,
      {},
      { fetchInfo: { CONFIG: { type: oracledb.STRING } } }
    ));
    const standards = lower(result.rows).map(r => {
      let elements = [];
      try { elements = (JSON.parse(r.config || '{}').elements) || []; } catch (_) { elements = []; }
      return {
        standard_id: r.standard_id,
        name: r.name,
        width_mm: Number(r.width_mm),
        height_mm: Number(r.height_mm),
        elements,
        created_by: r.created_by,
        updated_by: r.updated_by || r.created_by,
        updated_at: r.updated_at || r.created_at
      };
    });
    res.json({ standards });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/labels-standards', async (req, res) => {
  const p = parseLabelBody(req.body);
  if (p.error) return res.status(400).json({ error: p.error.replace('the label', 'the standard label') });
  try {
    const newId = await withConnection(async conn => {
      const r = await conn.execute(
        `INSERT INTO LABEL_STANDARDS (NAME, NAME_KEY, WIDTH_MM, HEIGHT_MM, CONFIG, CREATED_BY)
         VALUES (:std_name, :std_key, :std_w, :std_h, :std_config, :std_user)
         RETURNING STANDARD_ID INTO :std_new_id`,
        {
          std_name: { val: p.name, type: oracledb.STRING },
          std_key: { val: p.nameKey, type: oracledb.STRING },
          std_w: p.width,
          std_h: p.height,
          std_config: { val: p.json, type: oracledb.CLOB },
          std_user: { val: cnUserName(req), type: oracledb.STRING },
          std_new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        },
        { autoCommit: true }
      );
      return r.outBinds.std_new_id[0];
    });
    res.json({ ok: true, standard_id: newId });
  } catch (e) {
    if (e.errorNum === 1) return res.status(409).json({ error: 'A standard label with that name already exists — choose a different name.' });
    console.error(e); res.status(500).json({ error: e.message });
  }
});

app.put('/api/labels-standards/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad standard label id' });
  const p = parseLabelBody(req.body);
  if (p.error) return res.status(400).json({ error: p.error.replace('the label', 'the standard label') });
  try {
    const rows = await withConnection(async conn => {
      const r = await conn.execute(
        `UPDATE LABEL_STANDARDS
            SET NAME = :std_name, NAME_KEY = :std_key, WIDTH_MM = :std_w, HEIGHT_MM = :std_h,
                CONFIG = :std_config, UPDATED_BY = :std_user, UPDATED_AT = SYSTIMESTAMP
          WHERE STANDARD_ID = :std_id`,
        {
          std_name: { val: p.name, type: oracledb.STRING },
          std_key: { val: p.nameKey, type: oracledb.STRING },
          std_w: p.width,
          std_h: p.height,
          std_config: { val: p.json, type: oracledb.CLOB },
          std_user: { val: cnUserName(req), type: oracledb.STRING },
          std_id: id
        },
        { autoCommit: true }
      );
      return r.rowsAffected;
    });
    if (!rows) return res.status(404).json({ error: 'That standard label no longer exists.' });
    res.json({ ok: true, standard_id: id });
  } catch (e) {
    if (e.errorNum === 1) return res.status(409).json({ error: 'A standard label with that name already exists — choose a different name.' });
    console.error(e); res.status(500).json({ error: e.message });
  }
});

app.delete('/api/labels-standards/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad standard label id' });
  try {
    const rows = await withConnection(async conn => {
      const r = await conn.execute(`DELETE FROM LABEL_STANDARDS WHERE STANDARD_ID = :std_id`, { std_id: id }, { autoCommit: true });
      return r.rowsAffected;
    });
    if (!rows) return res.status(404).json({ error: 'That standard label no longer exists.' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   LABEL PRINT QUEUE (shared by every device)
   Labels waiting to be printed. Stored on the server so a label added
   on a phone / scanner shows up on every other device that opens the
   queue. One row per queued label (with its own copies count).

   Table (created on boot by ensureLabelQueueTable):
     LABEL_QUEUE (QUEUE_ID, NAME, WIDTH_MM, HEIGHT_MM, CONFIG CLOB,
                  COPIES, PRINTED 0/1, CREATED_BY/AT, PRINTED_AT)

   Endpoints (gated by the 'labels' module via the /api/labels prefix):
     GET    /api/labels-queue               -> { items: [...] } oldest first
     POST   /api/labels-queue               -> add { name, width_mm, height_mm, config, copies }
     PUT    /api/labels-queue/:id           -> change { copies } (also resets to "waiting")
     POST   /api/labels-queue/mark-printed  -> { ids: [...] }
     POST   /api/labels-queue/clear         -> { only_printed: true|false }
     DELETE /api/labels-queue/:id           -> remove one
   --------------------------------------------------------- */
async function ensureLabelQueueTable() {
  const statements = [
    `CREATE TABLE LABEL_QUEUE (
       QUEUE_ID   NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       NAME       VARCHAR2(200),
       WIDTH_MM   NUMBER(7,2) NOT NULL,
       HEIGHT_MM  NUMBER(7,2) NOT NULL,
       CONFIG     CLOB NOT NULL,
       COPIES     NUMBER(5) DEFAULT 1 NOT NULL,
       PRINTED    NUMBER(1) DEFAULT 0 NOT NULL,
       CREATED_BY VARCHAR2(200),
       CREATED_AT TIMESTAMP DEFAULT SYSTIMESTAMP,
       PRINTED_AT TIMESTAMP
     )`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[label-queue] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        if (e.errorNum !== 955) console.error('[label-queue] schema error:', e.message);
      }
    }
  });
}

function labelQueueCopies(v) {
  let n = parseInt(v, 10);
  if (!(n >= 1)) n = 1;
  return Math.min(500, n);
}

app.get('/api/labels-queue', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT QUEUE_ID, NAME, WIDTH_MM, HEIGHT_MM, CONFIG, COPIES, PRINTED, CREATED_BY, CREATED_AT
         FROM LABEL_QUEUE
        ORDER BY QUEUE_ID`,
      {},
      { fetchInfo: { CONFIG: { type: oracledb.STRING } } }
    ));
    const items = lower(result.rows).map(r => {
      let elements = [];
      try { elements = (JSON.parse(r.config || '{}').elements) || []; } catch (_) { elements = []; }
      return {
        queue_id: r.queue_id,
        name: r.name || '',
        width_mm: Number(r.width_mm),
        height_mm: Number(r.height_mm),
        elements,
        copies: Number(r.copies) || 1,
        printed: Number(r.printed) === 1,
        created_by: r.created_by,
        created_at: r.created_at
      };
    });
    res.json({ items });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/labels-queue', async (req, res) => {
  const body = req.body || {};
  const w = Number(body.width_mm), h = Number(body.height_mm);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 5 || h < 5 || w > 500 || h > 500) {
    return res.status(400).json({ error: 'Label width and height must be between 5 and 500 mm' });
  }
  const cfg = body.config;
  if (!cfg || !Array.isArray(cfg.elements) || cfg.elements.length > 60) {
    return res.status(400).json({ error: 'The label design is missing or too large' });
  }
  if (!labelElementsOk(cfg.elements)) return res.status(400).json({ error: 'One of the pictures on the label is not a valid image' });
  const json = JSON.stringify({ elements: cfg.elements });
  if (json.length > LABEL_MAX_JSON_CHARS) return res.status(400).json({ error: 'The label design is too large (try smaller pictures)' });
  try {
    const newId = await withConnection(async conn => {
      const r = await conn.execute(
        `INSERT INTO LABEL_QUEUE (NAME, WIDTH_MM, HEIGHT_MM, CONFIG, COPIES, PRINTED, CREATED_BY)
         VALUES (:q_name, :q_w, :q_h, :q_config, :q_copies, :q_printed, :q_user)
         RETURNING QUEUE_ID INTO :q_new_id`,
        {
          q_name: { val: String(body.name || '').trim().slice(0, 200), type: oracledb.STRING },
          q_w: Math.round(w * 100) / 100,
          q_h: Math.round(h * 100) / 100,
          q_config: { val: json, type: oracledb.CLOB },
          q_copies: labelQueueCopies(body.copies),
          q_printed: body.printed ? 1 : 0,
          q_user: { val: cnUserName(req), type: oracledb.STRING },
          q_new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        },
        { autoCommit: true }
      );
      return r.outBinds.q_new_id[0];
    });
    res.json({ ok: true, queue_id: newId });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/labels-queue/mark-printed', async (req, res) => {
  const ids = (Array.isArray((req.body || {}).ids) ? req.body.ids : []).map(Number).filter(Number.isInteger).slice(0, 500);
  if (!ids.length) return res.json({ ok: true, updated: 0 });
  try {
    const n = await withConnection(async conn => {
      const binds = {}; const ph = ids.map((id, i) => { binds['q' + i] = id; return ':q' + i; });
      const r = await conn.execute(
        `UPDATE LABEL_QUEUE SET PRINTED = 1, PRINTED_AT = SYSTIMESTAMP WHERE QUEUE_ID IN (${ph.join(',')})`,
        binds, { autoCommit: true });
      return r.rowsAffected;
    });
    res.json({ ok: true, updated: n });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/labels-queue/clear', async (req, res) => {
  const onlyPrinted = !!(req.body || {}).only_printed;
  try {
    const n = await withConnection(async conn => {
      const r = await conn.execute(
        onlyPrinted ? `DELETE FROM LABEL_QUEUE WHERE PRINTED = 1` : `DELETE FROM LABEL_QUEUE`,
        {}, { autoCommit: true });
      return r.rowsAffected;
    });
    res.json({ ok: true, removed: n });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.put('/api/labels-queue/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad queue id' });
  try {
    const rows = await withConnection(async conn => {
      const r = await conn.execute(
        `UPDATE LABEL_QUEUE SET COPIES = :q_copies, PRINTED = 0, PRINTED_AT = NULL WHERE QUEUE_ID = :q_id`,
        { q_copies: labelQueueCopies((req.body || {}).copies), q_id: id }, { autoCommit: true });
      return r.rowsAffected;
    });
    if (!rows) return res.status(404).json({ error: 'That queued label no longer exists (it may have been removed on another device).' });
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.delete('/api/labels-queue/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad queue id' });
  try {
    await withConnection(conn => conn.execute(`DELETE FROM LABEL_QUEUE WHERE QUEUE_ID = :q_id`, { q_id: id }, { autoCommit: true }));
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

/* ---------------------------------------------------------
   FRONT SHEETS
   A printed goods-in checklist (barcode FS + sheet id) and the
   scanned invoices filed under INVOICE_DIR. Routes stay under
   /api/invoices/ so the existing invoices module check applies.
   --------------------------------------------------------- */
async function ensureFrontSheetTables() {
  const statements = [
    `CREATE TABLE FRONT_SHEETS (
       SHEET_ID       NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       SUPPID         NUMBER,
       SUPPLIER_NAME  VARCHAR2(200) NOT NULL,
       SHEET_DATE     DATE NOT NULL,
       DAMAGES        VARCHAR2(2000),
       EXTRAS         VARCHAR2(2000),
       MISSING_ITEMS  VARCHAR2(2000),
       BARCODE        VARCHAR2(40),
       STATUS         VARCHAR2(20) DEFAULT 'PENDING' NOT NULL,
       FILE_REL       VARCHAR2(400),
       FILE_BODY      BLOB,
       CREATED_BY     VARCHAR2(200),
       CREATED_AT     TIMESTAMP DEFAULT SYSTIMESTAMP,
       SAVED_AT       TIMESTAMP
     )`,
    `CREATE UNIQUE INDEX FRONT_SHEETS_BARCODE_UX ON FRONT_SHEETS (BARCODE)`,
    `CREATE INDEX FRONT_SHEETS_STATUS_IX ON FRONT_SHEETS (STATUS, SHEET_DATE)`,
    `ALTER TABLE FRONT_SHEETS ADD (FILE_BODY BLOB)`
  ];
  await withConnection(async conn => {
    for (const sql of statements) {
      try {
        await conn.execute(sql, {}, { autoCommit: true });
        console.log('[front-sheets] applied:', sql.trim().split(/\s+/).slice(0, 3).join(' '));
      } catch (e) {
        if (e.errorNum !== 955 && e.errorNum !== 1430) console.error('[front-sheets] schema error:', e.message);
      }
    }
  });
}

function frontSheetUserName(req) {
  return (req.portalUser && req.portalUser.name) ? String(req.portalUser.name).slice(0, 200) : null;
}
function frontSheetId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}
function frontSheetIsoDate(value) {
  const s = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return s;
}
function frontSheetNote(value) {
  const s = String(value == null ? '' : value).replace(/\u0000/g, '').trim();
  return s ? s.slice(0, 2000) : null;
}
function frontSheetPublic(row) {
  return {
    sheet_id: row.sheet_id,
    suppid: row.suppid,
    supplier_name: row.supplier_name,
    sheet_date: String(row.sheet_date || '').slice(0, 10),
    damages: row.damages || '',
    extras: row.extras || '',
    missing_items: row.missing_items || '',
    barcode: row.barcode,
    status: row.status,
    has_file: !!row.file_rel
  };
}
const FRONT_SHEET_COLUMNS = `SHEET_ID, SUPPID, SUPPLIER_NAME, TO_CHAR(SHEET_DATE, 'YYYY-MM-DD') AS SHEET_DATE,
  DAMAGES, EXTRAS, MISSING_ITEMS, BARCODE, STATUS, FILE_REL`;
async function loadFrontSheet(id) {
  const result = await withConnection(conn => conn.execute(
    `SELECT ${FRONT_SHEET_COLUMNS} FROM FRONT_SHEETS WHERE SHEET_ID = :id`,
    { id }
  ));
  return lower(result.rows)[0] || null;
}
async function readFrontSheetBody(id) {
  return withConnection(async conn => {
    const result = await conn.execute(
      `SELECT FILE_BODY FROM FRONT_SHEETS WHERE SHEET_ID = :id`,
      { id }
    );
    const row = result.rows[0];
    if (!row) return null;
    const body = row.FILE_BODY || row.file_body;
    if (!body) return null;
    if (Buffer.isBuffer(body)) return body;
    const chunks = [];
    return await new Promise((resolve, reject) => {
      body.on('data', chunk => chunks.push(chunk));
      body.on('end', () => resolve(Buffer.concat(chunks)));
      body.on('error', reject);
    });
  });
}
function sendFrontSheetPdf(res, buffer, filename) {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="' + filename + '"');
  res.send(buffer);
}
function readFrontSheetUploads(req) {
  return new Promise((resolve, reject) => {
    let bb;
    try {
      bb = Busboy({ headers: req.headers, limits: { files: 20, fileSize: 140 * 1024 * 1024, fields: 5 } });
    } catch (e) {
      reject(e);
      return;
    }
    const files = [];
    const skipped = [];
    let pending = 0;
    let finished = false;
    const done = () => { if (finished && pending === 0) resolve({ files, skipped }); };
    bb.on('file', (name, stream, info) => {
      pending += 1;
      const chunks = [];
      let limited = false;
      const filename = info && info.filename ? path.basename(info.filename) : 'upload.pdf';
      stream.on('limit', () => { limited = true; });
      stream.on('data', (d) => chunks.push(d));
      stream.on('error', reject);
      stream.on('end', () => {
        pending -= 1;
        if (limited) skipped.push(filename + ' is larger than 140MB and was not saved');
        else {
          const buffer = Buffer.concat(chunks);
          const isPdf = buffer.length >= 5 && buffer.subarray(0, 5).toString() === '%PDF-';
          if (!isPdf) skipped.push(filename + ' is not a PDF and was not saved');
          else files.push({ filename, buffer });
        }
        done();
      });
    });
    bb.on('error', reject);
    bb.on('finish', () => { finished = true; done(); });
    req.pipe(bb);
  });
}

app.get('/api/invoices/front-sheets/barcode/:code', async (req, res) => {
  const code = String(req.params.code || '').trim();
  if (!code) return res.json({ item: null });
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT s.NAME
       FROM VEBARCODES b
       JOIN VESTOCK s ON s.STOCKID = b.STOCKID
       WHERE b.BARCODE = :code`,
      { code }
    ));
    const row = lower(result.rows)[0];
    res.json({ item: row ? { name: row.name, barcode: code } : null });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.get('/api/invoices/front-sheets/suppliers', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT SUPPID, NAME FROM SUPPLIERS WHERE NAME IS NOT NULL ORDER BY NAME`
    ));
    res.json({ items: lower(result.rows).map(r => ({ suppid: r.suppid, name: r.name })) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.get('/api/invoices/front-sheets', async (req, res) => {
  const status = String(req.query.status || '').trim().toUpperCase();
  if (status !== 'PENDING' && status !== 'SAVED') {
    return res.status(400).json({ error: 'status must be pending or saved' });
  }
  const q = String(req.query.q || '').trim().slice(0, 200);
  if (req.query.date && !frontSheetIsoDate(req.query.date)) {
    return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  }
  const sheetDate = frontSheetIsoDate(req.query.date);
  let sql = `SELECT ${FRONT_SHEET_COLUMNS} FROM FRONT_SHEETS WHERE STATUS = :status`;
  const binds = { status };
  if (q) {
    sql += ` AND UPPER(SUPPLIER_NAME) LIKE :q ESCAPE '\\'`;
    binds.q = '%' + q.toUpperCase().replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
  }
  if (sheetDate) {
    sql += ` AND SHEET_DATE = TO_DATE(:sheet_date, 'YYYY-MM-DD')`;
    binds.sheet_date = sheetDate;
  }
  sql += ` ORDER BY SHEET_DATE DESC, SUPPLIER_NAME, SHEET_ID DESC`;
  try {
    const result = await withConnection(conn => conn.execute(sql, binds));
    res.json({ sheets: lower(result.rows).map(frontSheetPublic) });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.post('/api/invoices/front-sheets', async (req, res) => {
  const body = req.body || {};
  const suppid = frontSheetId(body.suppid);
  const sheetDate = frontSheetIsoDate(body.sheet_date);
  if (!suppid) return res.status(400).json({ error: 'Choose a supplier' });
  if (!sheetDate) return res.status(400).json({ error: 'Choose a date' });
  try {
    const sheet = await withConnection(async conn => {
      const found = await conn.execute(
        `SELECT SUPPID, NAME FROM SUPPLIERS WHERE SUPPID = :suppid`,
        { suppid }
      );
      const supplier = lower(found.rows)[0];
      if (!supplier || !supplier.name) {
        const err = new Error('Choose a supplier');
        err.status = 400;
        throw err;
      }
      const inserted = await conn.execute(
        `INSERT INTO FRONT_SHEETS (SUPPID, SUPPLIER_NAME, SHEET_DATE, DAMAGES, EXTRAS, MISSING_ITEMS, STATUS, CREATED_BY)
         VALUES (:suppid, :supplier_name, TO_DATE(:sheet_date, 'YYYY-MM-DD'), :damages, :extras, :missing_items, 'PENDING', :created_by)
         RETURNING SHEET_ID INTO :new_id`,
        {
          suppid,
          supplier_name: String(supplier.name).slice(0, 200),
          sheet_date: sheetDate,
          damages: { val: frontSheetNote(body.damages), type: oracledb.STRING },
          extras: { val: frontSheetNote(body.extras), type: oracledb.STRING },
          missing_items: { val: frontSheetNote(body.missing_items), type: oracledb.STRING },
          created_by: { val: frontSheetUserName(req), type: oracledb.STRING },
          new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT }
        },
        { autoCommit: false }
      );
      const id = inserted.outBinds.new_id[0];
      const barcode = frontSheetPdf.barcodeText(id);
      await conn.execute(
        `UPDATE FRONT_SHEETS SET BARCODE = :barcode WHERE SHEET_ID = :id`,
        { barcode, id },
        { autoCommit: true }
      );
      const loaded = await conn.execute(
        `SELECT ${FRONT_SHEET_COLUMNS} FROM FRONT_SHEETS WHERE SHEET_ID = :id`,
        { id }
      );
      return lower(loaded.rows)[0];
    });
    res.json({ sheet: frontSheetPublic(sheet) });
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/invoices/front-sheets/:id/print', async (req, res) => {
  const id = frontSheetId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad sheet id' });
  try {
    const sheet = await loadFrontSheet(id);
    if (!sheet) return res.status(404).json({ error: 'That front sheet was not found' });
    const pdf = await frontSheetPdf.buildFrontSheetPdf(sheet);
    sendFrontSheetPdf(res, pdf, (sheet.barcode || 'front-sheet') + '.pdf');
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.get('/api/invoices/front-sheets/:id/file', async (req, res) => {
  const id = frontSheetId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad sheet id' });
  try {
    const sheet = await loadFrontSheet(id);
    if (!sheet || !sheet.file_rel) return res.status(404).json({ error: 'That invoice has not been saved' });
    let pdf = null;
    if (invoiceFiles.configured()) pdf = await invoiceFiles.readPdf(sheet.file_rel);
    if (!pdf) pdf = await readFrontSheetBody(id);
    if (!pdf) return res.status(404).json({ error: 'The saved invoice file is not in the OneDrive folder' });
    sendFrontSheetPdf(res, pdf, (sheet.barcode || 'invoice') + '.pdf');
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

app.delete('/api/invoices/front-sheets/:id', async (req, res) => {
  const id = frontSheetId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Bad sheet id' });
  try {
    const removed = await withConnection(conn => conn.execute(
      `DELETE FROM FRONT_SHEETS WHERE SHEET_ID = :id AND STATUS = 'PENDING' AND FILE_REL IS NULL`,
      { id },
      { autoCommit: true }
    ));
    if (!removed.rowsAffected) {
      return res.status(400).json({ error: 'Only a pending sheet with no saved invoice can be removed' });
    }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

async function saveUploadedFrontSheets(uploaded) {
  const canWriteFolder = invoiceFiles.configured();
  const saved = [];
  const duplicates = [];
  const unrecognized = [];
  const leading = [];
  const fileErrors = uploaded.skipped.slice();
  for (const file of uploaded.files) {
      let split;
      try {
        split = await frontSheetPdf.splitUploadedPdf(file.buffer);
      } catch (e) {
        console.error(e);
        fileErrors.push(file.filename + ' could not be read');
        continue;
      }
      if (split.leadingPages) leading.push({ file: file.filename, pages: split.leadingPages });
      for (const group of split.groups) {
        const id = Number(String(group.barcode).replace(/^FS/i, ''));
        const row = await loadFrontSheet(id);
        if (!row || row.barcode !== group.barcode) {
          unrecognized.push(group.barcode);
          continue;
        }
        if (row.status !== 'PENDING' || row.file_rel) {
          duplicates.push({
            barcode: row.barcode,
            supplier_name: row.supplier_name,
            sheet_date: String(row.sheet_date || '').slice(0, 10),
            sheet_id: row.sheet_id,
            file_rel: row.file_rel || null,
            stored: row.file_rel && !canWriteFolder ? 'database' : 'folder'
          });
          continue;
        }
        const filename = invoiceFiles.safeFileName(row.supplier_name, row.barcode);
        const dateFolder = String(row.sheet_date || '').slice(0, 10);
        let rel = dateFolder + '/' + filename;
        try {
          if (canWriteFolder) rel = await invoiceFiles.savePdf({ dateFolder, filename, buffer: group.pdf });
          const updated = await withConnection(conn => conn.execute(
            `UPDATE FRONT_SHEETS
                SET STATUS = 'SAVED', FILE_REL = :file_rel, FILE_BODY = :file_body, SAVED_AT = SYSTIMESTAMP
              WHERE SHEET_ID = :id AND STATUS = 'PENDING' AND FILE_REL IS NULL`,
            {
              file_rel: rel,
              file_body: canWriteFolder ? null : { val: group.pdf, type: oracledb.BLOB },
              id: row.sheet_id
            },
            { autoCommit: true }
          ));
          if (!updated.rowsAffected) {
            if (canWriteFolder) await invoiceFiles.removePdf(rel);
            duplicates.push({
              barcode: row.barcode,
              supplier_name: row.supplier_name,
              sheet_date: dateFolder,
              sheet_id: row.sheet_id,
              file_rel: row.file_rel || rel,
              stored: (row.file_rel || rel) && !canWriteFolder ? 'database' : 'folder'
            });
            continue;
          }
          saved.push({
            sheet_id: row.sheet_id,
            barcode: row.barcode,
            supplier_name: row.supplier_name,
            sheet_date: dateFolder,
            pages: group.pages,
            file_rel: rel,
            stored: canWriteFolder ? 'folder' : 'database'
          });
        } catch (e) {
          if (canWriteFolder) { try { await invoiceFiles.removePdf(rel); } catch (_) { /* leave the row pending */ } }
          console.error(e);
          fileErrors.push(row.barcode + ' could not be saved');
        }
      }
    }
  return {
    empty: !uploaded.files.length && !fileErrors.length,
    body: { saved, duplicates, unrecognized, leading_pages: leading, file_errors: fileErrors }
  };
}
async function respondFrontSheetUpload(req, res) {
  let uploaded;
  try {
    uploaded = await readFrontSheetUploads(req);
  } catch (e) {
    console.error(e);
    return res.status(400).json({ error: 'Upload the invoices as PDF files.' });
  }
  try {
    const result = await saveUploadedFrontSheets(uploaded);
    if (result.empty) return res.status(400).json({ error: 'Choose at least one PDF' });
    res.json(result.body);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
}
app.post('/api/invoices/front-sheets/upload', respondFrontSheetUpload);
app.post('/api/goodsin/scan-sheets/upload', respondFrontSheetUpload);

initPool()
  .then(async () => {
    await ensureReturnsTables();
    await ensureSupplierCreditNoteTables();
    await ensureFrontSheetTables();
    await ensureGoodsInFinishedByColumn();
    await ensureSupplierOrdersPlacedTable();
    await ensureGoodsInInvoiceTables();
    await ensureLabelTemplatesTable();
    await ensureLabelStandardsTable();
    await ensureLabelQueueTable();
    await ensureStockAdjustmentsTable();
    await ensureOnlineDataChecksTable();
    await ensureShopifySyncTable();
    await ensureShopifyContentTable();
    await ensureShopifyListAutoTables();
    await ensurePhotoJobTables();
    await ensureShopifyAutoTables();
    await ensureWooTables();
    await ensureInvoiceSupplierChecksTable();
    await ensureNewItemListsTable();
    await ensureWarehouseDamageTables();
    await ensureWarehouseDamagePriceColumns();
    await ensureWarehouseDamageLocationColumn();
    await ensureWarehouseDamageWriteoffColumns();
    await ensureWhatsappInboundChannelColumn();
    await ensureStaffHolidayTables();
    await ensureTokenVersionColumns();
    await ensurePortalTrustedDevices();
    await ensureStaffTrustedDevices();
    await ensureWholesaleCsvScheduleTables();
    await ensureWholesaleWhatsappScheduleTable();
    await ensureWholesaleWaFlyerPrefs();
    await ensureWholesaleFlyerWebpageScheduleTable();
    await ensureWholesaleOfferTables();
    // Closes off any WhatsApp schedule left mid-send by a restart/redeploy —
    // see recoverStaleWholesaleWhatsappRuns. Best-effort: a hiccup here must
    // never stop the server from starting.
    try { await recoverStaleWholesaleWhatsappRuns(); }
    catch (e) { console.error('[wholesale-wa-schedule] stale-run recovery failed:', e.message); }
    try { await recoverStaleWholesaleFlyerWebpageRuns(); }
    catch (e) { console.error('[wholesale-flyer-web-schedule] stale-run recovery failed:', e.message); }
    app.listen(PORT, () => console.log('Hallan picking backend listening on port ' + PORT));
    // Wholesale Pricing schedule runner — only starts once the pool exists,
    // so it never fires against an undefined pool during startup.
    setInterval(pollWholesaleSchedules, WHOLESALE_SCHEDULE_POLL_MS);
    // Wholesale WhatsApp flyer schedule runner — same reasoning as above.
    setInterval(pollWholesaleWhatsappSchedules, WHOLESALE_WA_SCHEDULE_POLL_MS);
    // Wholesale flyer webpage publish schedule runner — same reasoning as above.
    setInterval(pollWholesaleFlyerWebpageSchedules, WHOLESALE_FLYER_WEB_SCHEDULE_POLL_MS);
    // Shopify continuous stock sync (EPOS quantity -> Shopify). On unless SHOPIFY_SYNC_STOCK=0. Needs SHOPIFY_LOCATION_ID.
    startShopifyStockSync();
    // Shopify automation worker (Stock Info > Shopify > supplier > Automate)
    startShopifyAutomation();
    startShopifyListAuto();
  })
  .catch(err => {
    console.error('Failed to create Oracle pool:', err);
    process.exit(1);
  });
