"""
Hallan Data Analysis.

Reads Vector sales already copied into Oracle (VESALES, VESTOCK, VEDEPTS,
STOCK_PRICES), scores each product, and writes the latest suggestions into
PROMOTION_* tables. The picking-sheets Data Analysis screen reads those tables
through the Node API. This script does not change till prices or publish a flyer.

Run:
    python promotions_analysis.py
"""

# ---------------------------------------------------------------------------
# Imports
# os / sys: settings and exit codes.
# datetime: stamp the run.
# oracledb: same Oracle database the Node API already uses.
# ---------------------------------------------------------------------------
import os
import sys
from datetime import datetime

try:
    import oracledb
except ImportError:
    print(
        "ERROR Python package oracledb is not installed. Run: pip install -r requirements-promotions.txt",
        file=sys.stderr,
    )
    sys.exit(1)

# How many days of sales history the scores use.
LOOKBACK_DAYS = 28

# Keep this many finished runs. Older item rows are deleted with the run.
KEEP_RUNS = 5


# ---------------------------------------------------------------------------
# Wallet folder
# Render unpacks the Oracle wallet to /tmp/wallet for the Node API.
# A local machine can point WALLET_DIR at the same folder Node uses.
# ---------------------------------------------------------------------------
def wallet_dir():
    configured = str(os.environ.get("WALLET_DIR") or "").strip()
    if configured:
        return configured
    if os.path.isdir("/tmp/wallet"):
        return "/tmp/wallet"
    return ""


# ---------------------------------------------------------------------------
# Open one Oracle connection with the same env vars as server.js.
# ---------------------------------------------------------------------------
def connect():
    user = os.environ.get("DB_USER")
    password = os.environ.get("DB_PASSWORD")
    dsn = os.environ.get("DB_CONNECT_STRING")
    if not user or not password or not dsn:
        raise RuntimeError("DB_USER, DB_PASSWORD and DB_CONNECT_STRING must be set")

    kwargs = {
        "user": user,
        "password": password,
        "dsn": dsn,
    }
    folder = wallet_dir()
    if folder:
        kwargs["config_dir"] = folder
        kwargs["wallet_location"] = folder
        wallet_password = os.environ.get("WALLET_PASSWORD")
        if wallet_password:
            kwargs["wallet_password"] = wallet_password
    return oracledb.connect(**kwargs)


# ---------------------------------------------------------------------------
# Create the result tables if this is the first run.
# Node also creates them on API startup. Doing it here lets the script run
# on its own from Task Scheduler later.
# ---------------------------------------------------------------------------
def ensure_tables(conn):
    statements = [
        """CREATE TABLE PROMOTION_RUNS (
             RUN_ID       NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
             STARTED_AT   TIMESTAMP DEFAULT SYSTIMESTAMP,
             FINISHED_AT  TIMESTAMP,
             STATUS       VARCHAR2(20) DEFAULT 'RUNNING' NOT NULL,
             MESSAGE      VARCHAR2(400),
             ITEM_COUNT   NUMBER DEFAULT 0,
             SALES_FROM   DATE,
             SALES_TO     DATE
           )""",
        """CREATE TABLE PROMOTION_ITEMS (
             ITEM_ID          NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
             RUN_ID           NUMBER NOT NULL,
             STOCKID          NUMBER,
             ITEM_NAME        VARCHAR2(300) NOT NULL,
             DEPARTMENT_NAME  VARCHAR2(200),
             QTY_ON_HAND      NUMBER,
             QTY_SOLD_7       NUMBER,
             QTY_SOLD_14      NUMBER,
             QTY_SOLD_28      NUMBER,
             WEEKS_COVER      NUMBER,
             RETAIL_PRICE     NUMBER,
             SUGGESTION       VARCHAR2(20) NOT NULL,
             REASON           VARCHAR2(400),
             SCORE            NUMBER
           )""",
        """CREATE TABLE PROMOTION_DEPTS (
             DEPT_ROW_ID      NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
             RUN_ID           NUMBER NOT NULL,
             DEPARTMENT_NAME  VARCHAR2(200) NOT NULL,
             ITEM_COUNT       NUMBER,
             QTY_SOLD_28      NUMBER,
             QTY_ON_HAND      NUMBER
           )""",
        "CREATE INDEX PROMOTION_ITEMS_RUN_IX ON PROMOTION_ITEMS (RUN_ID, SUGGESTION)",
        "CREATE INDEX PROMOTION_DEPTS_RUN_IX ON PROMOTION_DEPTS (RUN_ID)",
    ]
    cursor = conn.cursor()
    for sql in statements:
        try:
            cursor.execute(sql)
            conn.commit()
        except oracledb.DatabaseError as err:
            # ORA-00955: name already used. ORA-01408: index already exists.
            code = err.args[0].code if err.args else None
            if code not in (955, 1408):
                raise
            conn.rollback()


# ---------------------------------------------------------------------------
# Read one row per product: stock, department, retail price, and sales
# over 7, 14 and 28 days. Aggregation stays in Oracle so Python does not
# pull every till line.
# ---------------------------------------------------------------------------
def load_products(conn):
    cursor = conn.cursor()
    cursor.execute(
        """
        SELECT s.STOCKID,
               s.NAME,
               NVL(s.QUANTITY, 0) AS QUANTITY,
               NVL(d.NAME, 'Unknown') AS DEPARTMENT_NAME,
               NVL(SUM(CASE WHEN v.TRANS_DATE >= SYSDATE - 7 THEN v.SELL_QTY ELSE 0 END), 0) AS QTY_SOLD_7,
               NVL(SUM(CASE WHEN v.TRANS_DATE >= SYSDATE - 14 THEN v.SELL_QTY ELSE 0 END), 0) AS QTY_SOLD_14,
               NVL(SUM(CASE WHEN v.TRANS_DATE >= SYSDATE - 28 THEN v.SELL_QTY ELSE 0 END), 0) AS QTY_SOLD_28,
               (SELECT MAX(p.PRICE_NET) FROM STOCK_PRICES p
                 WHERE p.STOCKID = s.STOCKID AND p.PRICEID = 1) AS RETAIL_PRICE
          FROM VESTOCK s
          LEFT JOIN VEDEPTS d ON d.DEPTID = s.DEPTID
          LEFT JOIN VESALES v
            ON v.STOCKID = s.STOCKID
           AND v.TRANS_DATE >= SYSDATE - 28
         GROUP BY s.STOCKID, s.NAME, s.QUANTITY, d.NAME
        """
    )
    columns = [col[0].lower() for col in cursor.description]
    return [dict(zip(columns, row)) for row in cursor.fetchall()]


# ---------------------------------------------------------------------------
# Weeks of cover: how long current stock would last at the last 28 days'
# selling rate. No sales and stock on hand is treated as a long cover.
# ---------------------------------------------------------------------------
def weeks_cover(qty_on_hand, qty_sold_28):
    weekly = float(qty_sold_28 or 0) / 4.0
    stock = float(qty_on_hand or 0)
    if weekly <= 0:
        return 999.0 if stock > 0 else 0.0
    return round(stock / weekly, 1)


# ---------------------------------------------------------------------------
# Score and label one product.
# PROTECT  = fast seller. Keep it in stock. Avoid a deep discount.
# PROMOTE  = stock sitting with weak sales. Candidate for an offer.
# WATCH    = was selling, this week dropped sharply.
# HOLD     = no promotion action from this run.
# ---------------------------------------------------------------------------
def classify(row, sold_28_values):
    sold_7 = float(row["qty_sold_7"] or 0)
    sold_28 = float(row["qty_sold_28"] or 0)
    stock = float(row["quantity"] or 0)
    cover = weeks_cover(stock, sold_28)
    name = str(row["name"] or "item")

    ranked = sorted(sold_28_values, reverse=True)
    cutoff_index = max(0, int(len(ranked) * 0.15) - 1) if ranked else 0
    fast_cutoff = ranked[cutoff_index] if ranked else 0
    is_fast = sold_28 >= 8 and sold_28 >= fast_cutoff and fast_cutoff > 0

    if is_fast:
        return {
            "suggestion": "PROTECT",
            "reason": f"{name} sold {sold_28:g} in 28 days. Keep stock up and avoid a deep cut.",
            "score": sold_28,
            "weeks_cover": cover,
        }

    if stock >= 6 and (sold_28 == 0 or cover >= 8):
        if sold_28 == 0:
            reason = f"{stock:g} still in stock and none sold in 28 days."
        else:
            reason = f"Sold {sold_28:g} in 28 days, {stock:g} still in stock, about {cover:g} weeks of cover."
        return {
            "suggestion": "PROMOTE",
            "reason": reason,
            "score": cover + stock / 10.0,
            "weeks_cover": cover,
        }

    weekly_avg = sold_28 / 4.0
    if sold_28 >= 4 and weekly_avg > 0 and sold_7 < weekly_avg * 0.4:
        return {
            "suggestion": "WATCH",
            "reason": f"Sold {sold_28:g} in 28 days, but only {sold_7:g} in the last 7 days.",
            "score": weekly_avg - sold_7,
            "weeks_cover": cover,
        }

    return {
        "suggestion": "HOLD",
        "reason": "No promotion action from this run.",
        "score": 0,
        "weeks_cover": cover,
    }


# ---------------------------------------------------------------------------
# Keep the strongest rows for the screen. HOLD rows stay out of the table
# so the Promotions page stays readable.
# ---------------------------------------------------------------------------
def pick_screen_rows(scored):
    promote = sorted(
        [row for row in scored if row["suggestion"] == "PROMOTE"],
        key=lambda row: row["score"],
        reverse=True,
    )[:80]
    protect = sorted(
        [row for row in scored if row["suggestion"] == "PROTECT"],
        key=lambda row: row["score"],
        reverse=True,
    )[:25]
    watch = sorted(
        [row for row in scored if row["suggestion"] == "WATCH"],
        key=lambda row: row["score"],
        reverse=True,
    )[:40]
    return promote + protect + watch


# ---------------------------------------------------------------------------
# Department totals for the 28-day window.
# ---------------------------------------------------------------------------
def department_rows(products):
    totals = {}
    for row in products:
        name = str(row["department_name"] or "Unknown")
        bucket = totals.setdefault(name, {"item_count": 0, "qty_sold_28": 0.0, "qty_on_hand": 0.0})
        bucket["item_count"] += 1
        bucket["qty_sold_28"] += float(row["qty_sold_28"] or 0)
        bucket["qty_on_hand"] += float(row["quantity"] or 0)
    out = []
    for name, bucket in totals.items():
        out.append(
            {
                "department_name": name,
                "item_count": bucket["item_count"],
                "qty_sold_28": bucket["qty_sold_28"],
                "qty_on_hand": bucket["qty_on_hand"],
            }
        )
    out.sort(key=lambda row: row["qty_sold_28"], reverse=True)
    return out


# ---------------------------------------------------------------------------
# Write one finished run, then drop runs older than KEEP_RUNS.
# ---------------------------------------------------------------------------
def save_run(conn, products, screen_rows, depts):
    cursor = conn.cursor()
    run_id_var = cursor.var(oracledb.NUMBER)
    cursor.execute(
        """INSERT INTO PROMOTION_RUNS (STATUS, SALES_FROM, SALES_TO)
           VALUES ('RUNNING', SYSDATE - 28, SYSDATE)
           RETURNING RUN_ID INTO :run_id""",
        run_id=run_id_var,
    )
    run_id = int(run_id_var.getvalue()[0])

    for row in screen_rows:
        cursor.execute(
            """INSERT INTO PROMOTION_ITEMS (
                 RUN_ID, STOCKID, ITEM_NAME, DEPARTMENT_NAME, QTY_ON_HAND,
                 QTY_SOLD_7, QTY_SOLD_14, QTY_SOLD_28, WEEKS_COVER, RETAIL_PRICE,
                 SUGGESTION, REASON, SCORE
               ) VALUES (
                 :run_id, :stockid, :item_name, :department_name, :qty_on_hand,
                 :qty_sold_7, :qty_sold_14, :qty_sold_28, :weeks_cover, :retail_price,
                 :suggestion, :reason, :score
               )""",
            {
                "run_id": run_id,
                "stockid": row["stockid"],
                "item_name": str(row["name"] or "")[:300],
                "department_name": str(row["department_name"] or "")[:200],
                "qty_on_hand": row["quantity"],
                "qty_sold_7": row["qty_sold_7"],
                "qty_sold_14": row["qty_sold_14"],
                "qty_sold_28": row["qty_sold_28"],
                "weeks_cover": row["weeks_cover"],
                "retail_price": row["retail_price"],
                "suggestion": row["suggestion"],
                "reason": str(row["reason"] or "")[:400],
                "score": row["score"],
            },
        )

    for dept in depts:
        cursor.execute(
            """INSERT INTO PROMOTION_DEPTS (
                 RUN_ID, DEPARTMENT_NAME, ITEM_COUNT, QTY_SOLD_28, QTY_ON_HAND
               ) VALUES (
                 :run_id, :department_name, :item_count, :qty_sold_28, :qty_on_hand
               )""",
            {
                "run_id": run_id,
                "department_name": dept["department_name"][:200],
                "item_count": dept["item_count"],
                "qty_sold_28": dept["qty_sold_28"],
                "qty_on_hand": dept["qty_on_hand"],
            },
        )

    cursor.execute(
        """UPDATE PROMOTION_RUNS
              SET STATUS = 'OK',
                  FINISHED_AT = SYSTIMESTAMP,
                  ITEM_COUNT = :item_count,
                  MESSAGE = :message
            WHERE RUN_ID = :run_id""",
        {
            "item_count": len(screen_rows),
            "message": f"Analysed {len(products)} products from the last {LOOKBACK_DAYS} days.",
            "run_id": run_id,
        },
    )

    cursor.execute(
        """SELECT RUN_ID FROM PROMOTION_RUNS
            WHERE STATUS = 'OK'
            ORDER BY RUN_ID DESC
            OFFSET :keep_runs ROWS""",
        keep_runs=KEEP_RUNS,
    )
    old_ids = [int(row[0]) for row in cursor.fetchall()]
    for old_id in old_ids:
        cursor.execute("DELETE FROM PROMOTION_ITEMS WHERE RUN_ID = :run_id", run_id=old_id)
        cursor.execute("DELETE FROM PROMOTION_DEPTS WHERE RUN_ID = :run_id", run_id=old_id)
        cursor.execute("DELETE FROM PROMOTION_RUNS WHERE RUN_ID = :run_id", run_id=old_id)

    conn.commit()
    return run_id


# ---------------------------------------------------------------------------
# Mark a run as failed if scoring or writing breaks after the RUNNING row.
# ---------------------------------------------------------------------------
def mark_failed(conn, message):
    try:
        cursor = conn.cursor()
        cursor.execute(
            """INSERT INTO PROMOTION_RUNS (STATUS, FINISHED_AT, MESSAGE, SALES_FROM, SALES_TO)
               VALUES ('ERROR', SYSTIMESTAMP, :message, SYSDATE - 28, SYSDATE)""",
            message=str(message)[:400],
        )
        conn.commit()
    except Exception:
        conn.rollback()


# ---------------------------------------------------------------------------
# Main: connect, score, save, print a one-line result for the Node API.
# ---------------------------------------------------------------------------
def main():
    started = datetime.now()
    conn = None
    try:
        conn = connect()
        ensure_tables(conn)
        products = load_products(conn)
        sold_28_values = [float(row["qty_sold_28"] or 0) for row in products if float(row["qty_sold_28"] or 0) > 0]
        scored = []
        for row in products:
            label = classify(row, sold_28_values)
            scored.append({**row, **label})
        screen_rows = pick_screen_rows(scored)
        depts = department_rows(products)
        run_id = save_run(conn, products, screen_rows, depts)
        elapsed = (datetime.now() - started).total_seconds()
        print(
            f"OK run_id={run_id} products={len(products)} suggestions={len(screen_rows)} seconds={elapsed:.1f}"
        )
        return 0
    except Exception as err:
        if conn is not None:
            mark_failed(conn, err)
        print("ERROR " + str(err), file=sys.stderr)
        return 1
    finally:
        if conn is not None:
            conn.close()


if __name__ == "__main__":
    sys.exit(main())
