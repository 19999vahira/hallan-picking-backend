const express = require('express');
const cors = require('cors');
const oracledb = require('oracledb');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
 
const app = express();
app.use(cors());
app.use(express.json());
 
const PORT = process.env.PORT || 3000;
 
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
    poolMin: 1,
    poolMax: 4,
    poolIncrement: 1
  });
  console.log('Oracle connection pool created');
}
 
oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
 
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
  let totalDistance = 0;
  for (const qw of queryWords) {
    if (!wordFuzzyMatches(qw, nameWords)) return null; // every query word must match something
    // accumulate best-case distance for ranking purposes
    let best = Infinity;
    for (const nw of nameWords) best = Math.min(best, levenshtein(qw, nw));
    totalDistance += best;
  }
  return totalDistance;
}
 
 
 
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
      `SELECT NAME, QUANTITY, REORDERLEVEL, MAXSTOCKLEVEL, DEPTID
       FROM (
         SELECT NAME, QUANTITY, REORDERLEVEL, MAXSTOCKLEVEL, DEPTID,
                (${matchCountExpr}) AS MATCH_COUNT
         FROM VESTOCK
         WHERE ${orClauses}
       )
       ORDER BY MATCH_COUNT DESC
       FETCH FIRST 500 ROWS ONLY`,
      binds
    ));
 
    const candidates = lower(result.rows);
    const scored = candidates
      .map(row => ({ row, score: scoreMatch(q, row.name) }))
      .filter(x => x.score !== null)
      .sort((a, b) => a.score - b.score)
      .slice(0, 25)
      .map(x => x.row);
 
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
 
// ---- Barcode lookup: barcode -> stock item ----
// Requires a VEBARCODE table (BARCODE, STOCKID) synced from Firebird. See test_oracle.py.
app.get('/api/stock/barcode/:code', async (req, res) => {
  const code = (req.params.code || '').trim();
  if (!code) return res.json({ item: null });
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT s.STOCKID, s.NAME, s.QUANTITY, s.REORDERLEVEL, s.MAXSTOCKLEVEL, s.DEPTID, b.BARCODE
       FROM VEBARCODES b
       JOIN VESTOCK s ON s.STOCKID = b.STOCKID
       WHERE b.BARCODE = :code`,
      { code }
    ));
    const rows = lower(result.rows);
    res.json({ item: rows[0] || null });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

/* ---------------------------------------------------------
   STOCK INFO (search by product name OR barcode, used by the
   "Stock Info" home tile; also used to resolve where a product
   is stored via the Location lookup below)
   --------------------------------------------------------- */

// ---- Combined search: tries an exact barcode match first, then falls
//      back to the same fuzzy name search used elsewhere, with each
//      row's barcode (if any) attached ----
app.get('/api/stock/full-search', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ items: [] });
  try {
    const barcodeHit = await withConnection(conn => conn.execute(
      `SELECT s.STOCKID, s.NAME, s.QUANTITY, b.BARCODE
       FROM VEBARCODES b JOIN VESTOCK s ON s.STOCKID = b.STOCKID
       WHERE b.BARCODE = :q`,
      { q }
    ));
    let items = lower(barcodeHit.rows);
    if (items.length === 0) {
      const words = q.toLowerCase().split(/\s+/).filter(Boolean);
      const binds = {};
      const matchExprs = words.map((w, i) => {
        binds['w' + i] = w;
        return `CASE WHEN UPPER(s.NAME) LIKE '%' || UPPER(:w${i}) || '%' THEN 1 ELSE 0 END`;
      });
      const orClauses = words.map((w, i) => `UPPER(s.NAME) LIKE '%' || UPPER(:w${i}) || '%'`).join(' OR ');
      const matchCountExpr = matchExprs.join(' + ');
      const result = await withConnection(conn => conn.execute(
        `SELECT * FROM (
           SELECT s.STOCKID, s.NAME, s.QUANTITY,
                  (SELECT MIN(b.BARCODE) FROM VEBARCODES b WHERE b.STOCKID = s.STOCKID) AS BARCODE,
                  (${matchCountExpr}) AS MATCH_COUNT
           FROM VESTOCK s
           WHERE ${orClauses}
         )
         ORDER BY MATCH_COUNT DESC
         FETCH FIRST 30 ROWS ONLY`,
        binds
      ));
      items = lower(result.rows);
    }
    res.json({ items });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Where is it stored? Joins LOCATION_PRODUCTS up to Zone / Shelf / Row ----
app.get('/api/location/lookup', async (req, res) => {
  const { stockid, barcode, name } = req.query;
  const conds = [];
  const binds = {};
  if (stockid) { conds.push('p.STOCKID = :stockid'); binds.stockid = stockid; }
  if (barcode) { conds.push('p.BARCODE = :barcode'); binds.barcode = barcode; }
  if (name) { conds.push('UPPER(p.ITEM_NAME) = UPPER(:name)'); binds.name = name; }
  if (conds.length === 0) return res.json({ items: [] });
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT p.PRODUCT_ROW_ID, p.ITEM_NAME, p.BARCODE,
              r.ROW_ID, r.ROW_NAME, r.BARCODE AS ROW_BARCODE,
              sh.SHELF_ID, sh.SHELF_NAME,
              z.ZONE_ID, z.ZONE_NAME
       FROM LOCATION_PRODUCTS p
       JOIN LOCATION_ROWS r ON r.ROW_ID = p.ROW_ID
       JOIN LOCATION_SHELVES sh ON sh.SHELF_ID = r.SHELF_ID
       JOIN LOCATION_ZONES z ON z.ZONE_ID = sh.ZONE_ID
       WHERE ${conds.join(' OR ')}
       ORDER BY z.ZONE_NAME, sh.SHELF_NAME, r.ROW_NAME`,
      binds
    ));
    res.json({ items: lower(result.rows) });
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
   --------------------------------------------------------- */
app.get('/api/wholesale/pricing', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT STOCK_NAME, SUPPCOST_NET, PRICE_NET, PRICENAME, DEPARTMENT_NAME
       FROM WHOLESALE_PRICING
       ORDER BY DEPARTMENT_NAME, STOCK_NAME`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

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
const DEFAULT_WHOLESALE_PASSWORD = 'hallan2026';
const SCRYPT_KEYLEN = 64;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPasswordAgainstStored(password, stored) {
  if (!stored) return password === DEFAULT_WHOLESALE_PASSWORD;
  if (!stored.includes(':')) {
    // Row predates hashing (e.g. an earlier plaintext seed insert) — compare directly.
    // It gets upgraded to a hash automatically on the next successful password change.
    return password === stored;
  }
  const hash = crypto.scryptSync(password, stored.split(':')[0], SCRYPT_KEYLEN);
  const storedHash = Buffer.from(stored.split(':')[1], 'hex');
  return hash.length === storedHash.length && crypto.timingSafeEqual(hash, storedHash);
}
async function getStoredWholesalePassword(conn) {
  const result = await conn.execute(
    `SELECT SETTING_VALUE FROM APP_SETTINGS WHERE SETTING_KEY = 'WHOLESALE_PASSWORD'`
  );
  const rows = lower(result.rows);
  return rows.length ? rows[0].setting_value : null;
}
app.post('/api/wholesale/auth/verify', async (req, res) => {
  const { password } = req.body || {};
  try {
    const stored = await withConnection(conn => getStoredWholesalePassword(conn));
    res.json({ ok: verifyPasswordAgainstStored(password, stored) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});
app.post('/api/wholesale/auth/change', async (req, res) => {
  const { old_password, new_password } = req.body || {};
  if (!new_password || !new_password.trim()) {
    return res.status(400).json({ error: 'new_password is required' });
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
 
// ---- Categories: list ----
app.get('/api/categories', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT CATEGORY_ID, CATEGORY_NAME, LIST_TYPE, SORT_ORDER
       FROM PICK_CATEGORIES ORDER BY LIST_TYPE, SORT_ORDER, CATEGORY_NAME`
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
 
// ---- Items: list ----
app.get('/api/items', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT i.ITEM_ROW_ID, i.CATEGORY_ID, i.ITEM_NAME, i.QTY_REQUIRED,
              s.QUANTITY AS STOCK_AVAILABLE
       FROM PICK_CATEGORY_ITEMS i
       LEFT JOIN VESTOCK s ON s.NAME = i.ITEM_NAME
       ORDER BY i.CATEGORY_ID, i.SORT_ORDER, i.ITEM_NAME`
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
   LOCATION (Zone > Shelf > Row > Products)
   Requires these tables — run once against Oracle before deploying:

     CREATE TABLE LOCATION_ZONES (
       ZONE_ID    NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       ZONE_NAME  VARCHAR2(100) NOT NULL,
       SORT_ORDER NUMBER DEFAULT 0
     );
     CREATE TABLE LOCATION_SHELVES (
       SHELF_ID   NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       ZONE_ID    NUMBER NOT NULL REFERENCES LOCATION_ZONES(ZONE_ID),
       SHELF_NAME VARCHAR2(100) NOT NULL,
       SORT_ORDER NUMBER DEFAULT 0
     );
     CREATE TABLE LOCATION_ROWS (
       ROW_ID     NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       SHELF_ID   NUMBER NOT NULL REFERENCES LOCATION_SHELVES(SHELF_ID),
       ROW_NAME   VARCHAR2(50) NOT NULL,
       BARCODE    VARCHAR2(100),
       SORT_ORDER NUMBER DEFAULT 0
     );
     CREATE TABLE LOCATION_PRODUCTS (
       PRODUCT_ROW_ID NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       ROW_ID         NUMBER NOT NULL REFERENCES LOCATION_ROWS(ROW_ID),
       ITEM_NAME      VARCHAR2(200) NOT NULL,
       STOCKID        NUMBER,
       BARCODE        VARCHAR2(100),
       QUANTITY       NUMBER DEFAULT 1,
       ADDED_AT       TIMESTAMP DEFAULT SYSTIMESTAMP
     );

   Deletes cascade manually (child rows removed before parent) rather
   than relying on DB-level ON DELETE CASCADE, to match the pattern
   already used for PICK_CATEGORIES / PICK_CATEGORY_ITEMS above.
   --------------------------------------------------------- */

// ---- Zones: list ----
app.get('/api/location/zones', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT ZONE_ID, ZONE_NAME, SORT_ORDER FROM LOCATION_ZONES ORDER BY SORT_ORDER, ZONE_NAME`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Zones: create ----
app.post('/api/location/zones', async (req, res) => {
  const { zone_name } = req.body;
  if (!zone_name || !zone_name.trim()) return res.status(400).json({ error: 'zone_name is required' });
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO LOCATION_ZONES (ZONE_NAME) VALUES (:zone_name)
       RETURNING ZONE_ID INTO :new_id`,
      { zone_name: zone_name.trim(), new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
      { autoCommit: true }
    ));
    res.json({ new_id: result.outBinds.new_id[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Zones: rename ----
app.put('/api/location/zones/:id', async (req, res) => {
  const { id } = req.params;
  const { zone_name } = req.body;
  if (!zone_name || !zone_name.trim()) return res.status(400).json({ error: 'zone_name is required' });
  try {
    await withConnection(conn => conn.execute(
      `UPDATE LOCATION_ZONES SET ZONE_NAME = :zone_name WHERE ZONE_ID = :id`,
      { zone_name: zone_name.trim(), id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Zones: delete (cascades to shelves, rows, products) ----
app.delete('/api/location/zones/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(async conn => {
      await conn.execute(
        `DELETE FROM LOCATION_PRODUCTS WHERE ROW_ID IN (
           SELECT ROW_ID FROM LOCATION_ROWS WHERE SHELF_ID IN (
             SELECT SHELF_ID FROM LOCATION_SHELVES WHERE ZONE_ID = :id))`,
        { id }, { autoCommit: true }
      );
      await conn.execute(
        `DELETE FROM LOCATION_ROWS WHERE SHELF_ID IN (
           SELECT SHELF_ID FROM LOCATION_SHELVES WHERE ZONE_ID = :id)`,
        { id }, { autoCommit: true }
      );
      await conn.execute(
        `DELETE FROM LOCATION_SHELVES WHERE ZONE_ID = :id`,
        { id }, { autoCommit: true }
      );
      await conn.execute(
        `DELETE FROM LOCATION_ZONES WHERE ZONE_ID = :id`,
        { id }, { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Shelves: list (all — frontend filters by zone_id) ----
app.get('/api/location/shelves', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT SHELF_ID, ZONE_ID, SHELF_NAME, SORT_ORDER FROM LOCATION_SHELVES ORDER BY ZONE_ID, SORT_ORDER, SHELF_NAME`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Shelves: create ----
app.post('/api/location/shelves', async (req, res) => {
  const { zone_id, shelf_name } = req.body;
  if (!zone_id) return res.status(400).json({ error: 'zone_id is required' });
  if (!shelf_name || !shelf_name.trim()) return res.status(400).json({ error: 'shelf_name is required' });
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO LOCATION_SHELVES (ZONE_ID, SHELF_NAME) VALUES (:zone_id, :shelf_name)
       RETURNING SHELF_ID INTO :new_id`,
      { zone_id, shelf_name: shelf_name.trim(), new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
      { autoCommit: true }
    ));
    res.json({ new_id: result.outBinds.new_id[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Shelves: rename ----
app.put('/api/location/shelves/:id', async (req, res) => {
  const { id } = req.params;
  const { shelf_name } = req.body;
  if (!shelf_name || !shelf_name.trim()) return res.status(400).json({ error: 'shelf_name is required' });
  try {
    await withConnection(conn => conn.execute(
      `UPDATE LOCATION_SHELVES SET SHELF_NAME = :shelf_name WHERE SHELF_ID = :id`,
      { shelf_name: shelf_name.trim(), id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Shelves: delete (cascades to rows, products) ----
app.delete('/api/location/shelves/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(async conn => {
      await conn.execute(
        `DELETE FROM LOCATION_PRODUCTS WHERE ROW_ID IN (
           SELECT ROW_ID FROM LOCATION_ROWS WHERE SHELF_ID = :id)`,
        { id }, { autoCommit: true }
      );
      await conn.execute(
        `DELETE FROM LOCATION_ROWS WHERE SHELF_ID = :id`,
        { id }, { autoCommit: true }
      );
      await conn.execute(
        `DELETE FROM LOCATION_SHELVES WHERE SHELF_ID = :id`,
        { id }, { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Rows: list (all — frontend filters by shelf_id) ----
app.get('/api/location/rows', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT ROW_ID, SHELF_ID, ROW_NAME, BARCODE, SORT_ORDER FROM LOCATION_ROWS ORDER BY SHELF_ID, SORT_ORDER, ROW_NAME`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Rows: create ----
app.post('/api/location/rows', async (req, res) => {
  const { shelf_id, row_name, barcode } = req.body;
  if (!shelf_id) return res.status(400).json({ error: 'shelf_id is required' });
  if (!row_name || !row_name.trim()) return res.status(400).json({ error: 'row_name is required' });
  try {
    const result = await withConnection(conn => conn.execute(
      `INSERT INTO LOCATION_ROWS (SHELF_ID, ROW_NAME, BARCODE) VALUES (:shelf_id, :row_name, :barcode)
       RETURNING ROW_ID INTO :new_id`,
      { shelf_id, row_name: row_name.trim(), barcode: (barcode && barcode.trim()) || null,
        new_id: { type: oracledb.NUMBER, dir: oracledb.BIND_OUT } },
      { autoCommit: true }
    ));
    res.json({ new_id: result.outBinds.new_id[0] });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Rows: rename and/or set its own location barcode ----
app.put('/api/location/rows/:id', async (req, res) => {
  const { id } = req.params;
  const { row_name, barcode } = req.body;
  const sets = [];
  const binds = { id };
  if (row_name !== undefined) {
    if (!row_name.trim()) return res.status(400).json({ error: 'row_name cannot be blank' });
    sets.push('ROW_NAME = :row_name'); binds.row_name = row_name.trim();
  }
  if (barcode !== undefined) { sets.push('BARCODE = :barcode'); binds.barcode = (barcode && String(barcode).trim()) || null; }
  if (sets.length === 0) return res.json({ ok: true });
  try {
    await withConnection(conn => conn.execute(
      `UPDATE LOCATION_ROWS SET ${sets.join(', ')} WHERE ROW_ID = :id`,
      binds, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Rows: delete (cascades to products) ----
app.delete('/api/location/rows/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(async conn => {
      await conn.execute(
        `DELETE FROM LOCATION_PRODUCTS WHERE ROW_ID = :id`,
        { id }, { autoCommit: true }
      );
      await conn.execute(
        `DELETE FROM LOCATION_ROWS WHERE ROW_ID = :id`,
        { id }, { autoCommit: true }
      );
    });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Products: list (all — frontend filters by row_id) ----
app.get('/api/location/products', async (req, res) => {
  try {
    const result = await withConnection(conn => conn.execute(
      `SELECT PRODUCT_ROW_ID, ROW_ID, ITEM_NAME, STOCKID, BARCODE, QUANTITY, ADDED_AT
       FROM LOCATION_PRODUCTS ORDER BY ROW_ID, ADDED_AT`
    ));
    res.json({ items: lower(result.rows) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Products: add (from search or barcode scan) — a simple deletable block, one per product per row ----
app.post('/api/location/products', async (req, res) => {
  const { row_id, item_name, stockid, barcode } = req.body;
  if (!row_id) return res.status(400).json({ error: 'row_id is required' });
  if (!item_name) return res.status(400).json({ error: 'item_name is required' });
  try {
    await withConnection(async conn => {
      const existing = await conn.execute(
        `SELECT PRODUCT_ROW_ID FROM LOCATION_PRODUCTS
         WHERE ROW_ID = :row_id AND (BARCODE = :barcode OR ITEM_NAME = :item_name)`,
        { row_id, barcode: barcode || null, item_name }
      );
      if (lower(existing.rows).length === 0) {
        await conn.execute(
          `INSERT INTO LOCATION_PRODUCTS (ROW_ID, ITEM_NAME, STOCKID, BARCODE, QUANTITY)
           VALUES (:row_id, :item_name, :stockid, :barcode, 1)`,
          { row_id, item_name, stockid: stockid || null, barcode: barcode || null },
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

// ---- Products: update quantity ----
app.put('/api/location/products/:id', async (req, res) => {
  const { id } = req.params;
  const { quantity } = req.body;
  try {
    await withConnection(conn => conn.execute(
      `UPDATE LOCATION_PRODUCTS SET QUANTITY = :quantity WHERE PRODUCT_ROW_ID = :id`,
      { quantity, id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ---- Products: remove from a row ----
app.delete('/api/location/products/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await withConnection(conn => conn.execute(
      `DELETE FROM LOCATION_PRODUCTS WHERE PRODUCT_ROW_ID = :id`,
      { id }, { autoCommit: true }
    ));
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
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
              s.QUANTITY AS STOCK_AVAILABLE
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
          `UPDATE RETAIL_LIST_ITEMS SET QTY_ADDED = :qty WHERE ITEM_ROW_ID = :rowId`,
          { qty: rows[0].qty_added + qty, rowId: rows[0].item_row_id },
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
 
/* ---------------------------------------------------------
   STARTUP
   --------------------------------------------------------- */
initPool()
  .then(() => {
    app.listen(PORT, () => console.log('Hallan picking backend listening on port ' + PORT));
  })
  .catch(err => {
    console.error('Failed to create Oracle pool:', err);
    process.exit(1);
  });
