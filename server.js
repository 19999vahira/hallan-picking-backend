const express = require('express');
const cors = require('cors');
const oracledb = require('oracledb');
const fs = require('fs');
const path = require('path');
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
