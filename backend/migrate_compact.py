"""One-off: move F&O candles from the row table into compressed per-day blobs."""
import sys
from datetime import date, datetime
sys.path.insert(0, __file__.rsplit("/backend/", 1)[0])
from backend import data as D

db = D._db
keys = [r[0] for r in db.execute("SELECT DISTINCT key FROM candles WHERE key LIKE 'NSE_FO%'")]
print("contracts to migrate:", len(keys))
for n, k in enumerate(keys, 1):
    rows = db.execute("SELECT ts, c, oi FROM candles WHERE key=? ORDER BY ts", (k,)).fetchall()
    by = {}
    for ts, c, oi in rows:
        by.setdefault(datetime.fromtimestamp(ts, D.IST).date().isoformat(), []).append((ts, c, oi))
    with D._lock:
        db.executemany("INSERT OR REPLACE INTO optday VALUES(?,?,?)",
                       [(k, day, D._enc(date.fromisoformat(day), r)) for day, r in by.items()])
        db.execute("DELETE FROM candles WHERE key=?", (k,))
        db.commit()
    if n % 500 == 0:
        print(n, flush=True)
print("vacuuming...")
db.execute("VACUUM")
print("done")
