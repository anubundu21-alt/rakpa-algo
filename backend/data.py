"""Upstox data access with a local SQLite cache (data/cache.db)."""
from __future__ import annotations

import bisect
import gzip
import json
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent.parent
import os as _os

for _k in [k for k in _os.environ if k.startswith(("UPSTOX_", "R2_", "APP_", "ADMIN_"))]:
    _os.environ[_k] = _os.environ[_k].strip().strip('"').strip("'").strip()

from .store import get_store, kv_path, pack_json, safe, unpack_bundle, unpack_json

ON_VERCEL = bool(_os.environ.get("VERCEL"))
TOKEN_FILE = ROOT / ".token.json"
# Vercel has no persistent disk: use /tmp as a per-instance cache, R2 is the shared store
DB_FILE = Path(_os.environ["DB_PATH"]) if _os.environ.get("DB_PATH") else Path("/tmp/algosim-cache.db") if ON_VERCEL else ROOT / "data" / "cache.db"
WRITE_BACK = ON_VERCEL or bool(_os.environ.get("WRITE_BACK"))  # save on-demand Upstox fetches to R2
_dirty: dict[tuple, set] = {}  # ("opt", und, folder) -> days, ("idx", key) -> months
PERSIST_KV = ("expired_expiries:", "dhan_expiries:", "contracts:", "days:", "future:", "dailyhl:", "master")
BASE = "https://api.upstox.com"
IST = timezone(timedelta(hours=5, minutes=30))
VIX_KEY = "NSE_INDEX|India VIX"

INDICES = {
    "NIFTY": {"key": "NSE_INDEX|Nifty 50", "label": "NIFTY"},
    "BANKNIFTY": {"key": "NSE_INDEX|Nifty Bank", "label": "BANKNIFTY"},
    "FINNIFTY": {"key": "NSE_INDEX|Nifty Fin Service", "label": "FINNIFTY"},
    "MIDCPNIFTY": {"key": "NSE_INDEX|NIFTY MID SELECT", "label": "MIDCPNIFTY"},
}


class AuthError(Exception):
    pass


class ApiError(Exception):
    pass


# ---------------------------------------------------------------- storage
_lock = threading.RLock()
DB_FILE.parent.mkdir(exist_ok=True)
_db = sqlite3.connect(DB_FILE, check_same_thread=False, timeout=30)
_db.executescript(
    """
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS candles(key TEXT, ts INTEGER, o REAL, h REAL, l REAL, c REAL,
        v INTEGER, oi INTEGER, PRIMARY KEY(key, ts)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS fetched(key TEXT, day TEXT, PRIMARY KEY(key, day)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT, ts REAL);
    CREATE TABLE IF NOT EXISTS calls(ts REAL);
    CREATE TABLE IF NOT EXISTS optday(key TEXT, day TEXT, data BLOB, PRIMARY KEY(key, day)) WITHOUT ROWID;
    """
)


_mem: dict[str, tuple[float, object]] = {}


def kv_get(k: str, max_age: float | None = None):
    hit = _mem.get(k)
    if hit and (max_age is None or time.time() - hit[0] <= max_age):
        return hit[1]
    with _lock:
        row = _db.execute("SELECT v, ts FROM kv WHERE k=?", (k,)).fetchone()
    if row and (max_age is None or time.time() - row[1] <= max_age):
        v = json.loads(row[0])
        _mem[k] = (row[1], v)
        return v
    st = get_store()
    if st and k.startswith(PERSIST_KV) and (k, max_age) not in _kv_miss:
        data = st.get(kv_path(k))
        if data:
            obj = unpack_json(data)
            if max_age is None or time.time() - obj["ts"] <= max_age:
                _mem[k] = (obj["ts"], obj["v"])
                with _lock:
                    _db.execute("INSERT OR REPLACE INTO kv VALUES(?,?,?)", (k, json.dumps(obj["v"]), obj["ts"]))
                    _db.commit()
                return obj["v"]
        _kv_miss.add((k, max_age))
    return None


_kv_miss: set = set()


def kv_set(k: str, v) -> None:
    _mem[k] = (time.time(), v)
    with _lock:
        _db.execute("INSERT OR REPLACE INTO kv VALUES(?,?,?)", (k, json.dumps(v), time.time()))
        _db.commit()
    st = get_store()
    if st and ON_VERCEL and k.startswith(PERSIST_KV):  # share fresh metadata with other instances
        try:
            st.put(kv_path(k), pack_json({"ts": time.time(), "v": v}))
        except Exception:  # noqa: BLE001
            pass


# ---------------------------------------------------------------- http
_tok_cache: list = [0.0, None]


def token() -> str | None:
    t = _token_raw()
    if t is None and auto_login():
        t = _token_raw()
    return t


def _token_raw() -> str | None:
    if not ON_VERCEL and TOKEN_FILE.exists():
        return json.loads(TOKEN_FILE.read_text()).get("access_token")
    st = get_store()
    if st:
        if time.time() - _tok_cache[0] > 60:
            data = st.get("private/token.json")
            _tok_cache[:] = [time.time(), json.loads(data).get("access_token") if data else None]
        return _tok_cache[1]
    return None


# ---- automatic daily login (Upstox TOTP login API) - no browser, no human step
#      needs UPSTOX_API_KEY, UPSTOX_PIN (6-digit PIN) and UPSTOX_TOTP_SECRET (authenticator secret key)
_auto = {"last": 0.0, "error": None}


def _totp(secret: str, t: float | None = None) -> str:
    import base64
    import hashlib
    import hmac
    import struct as st_
    key = base64.b32decode(secret.replace(" ", "").upper() + "=" * (-len(secret.replace(" ", "")) % 8))
    msg = st_.pack(">Q", int((t or time.time()) // 30))
    h = hmac.new(key, msg, hashlib.sha1).digest()
    o = h[-1] & 0x0F
    return f"{(st_.unpack('>I', h[o:o + 4])[0] & 0x7FFFFFFF) % 1_000_000:06d}"


def auto_login_available() -> bool:
    return all(_os.environ.get(k) for k in ("UPSTOX_API_KEY", "UPSTOX_PIN", "UPSTOX_TOTP_SECRET"))


def auto_login() -> bool:
    """Get a fresh Upstox token with the TOTP login API. Rate-limited to one try per minute."""
    if not auto_login_available() or time.time() - _auto["last"] < 60:
        return False
    _auto["last"] = time.time()
    try:
        r = httpx.post(
            BASE + "/v2/totp-login/authorization/token",
            headers={"x-api-key": _os.environ["UPSTOX_API_KEY"], "Content-Type": "application/json", "Accept": "application/json"},
            json={"totp": _totp(_os.environ["UPSTOX_TOTP_SECRET"]), "pin": _os.environ["UPSTOX_PIN"]},
            timeout=20,
        )
        j = r.json()
        data = j.get("data") or j
        if r.status_code == 200 and data.get("access_token"):
            save_token(data)
            _auto["error"] = None
            return True
        _auto["error"] = str(j.get("errors") or j)[:300]
    except Exception as e:  # noqa: BLE001
        _auto["error"] = str(e)[:300]
    return False


def save_token(j: dict) -> None:
    if not ON_VERCEL:
        old = _os.umask(0o077)
        TOKEN_FILE.write_text(json.dumps(j))
        _os.umask(old)
    st = get_store()
    if st:  # shared with the Vercel app and the daily GitHub job
        st.put("private/token.json", json.dumps(j).encode())
        _tok_cache[:] = [time.time(), j.get("access_token")]


_client = httpx.Client(timeout=15, limits=httpx.Limits(max_connections=24, max_keepalive_connections=24))


class RateLimited(ApiError):
    def __init__(self, msg: str, retry_after: float = 20):
        super().__init__(msg)
        self.retry_after = retry_after


_tl = threading.local()
BG_MIN = int(_os.environ.get("BG_PER_MIN", "300"))
BG_30MIN = int(_os.environ.get("BG_PER_30MIN", "1350"))


class _Limiter:
    """Client-side limiter well under Upstox limits (50/s, 500/min, 2000/30min)."""
    def __init__(self):
        self.lock = threading.Lock()
        with _lock:  # survive server restarts: remember calls from the last 30 min
            _db.execute("DELETE FROM calls WHERE ts < ?", (time.time() - 1800,))
            self.hist = [r[0] for r in _db.execute("SELECT ts FROM calls ORDER BY ts")]
            _db.commit()
        self.cool_until = 0.0

    def wait(self):
        bg = getattr(_tl, "bg", False)
        while True:
            with self.lock:
                now = time.time()
                if now < self.cool_until and bg:
                    pass
                elif now < self.cool_until:
                    raise RateLimited("Upstox rate limit - retrying shortly", self.cool_until - now)
                self.hist = [x for x in self.hist if now - x < 1800]
                sec = sum(1 for x in self.hist if now - x < 1)
                mn = sum(1 for x in self.hist if now - x < 60)
                if bg and now < self.cool_until:
                    pass
                elif bg:  # background backfill leaves headroom for interactive use
                    ok = sec < 12 and mn < BG_MIN and len(self.hist) < BG_30MIN and now >= self.cool_until
                    if not ok:
                        pass
                    else:
                        self.hist.append(now)
                        with _lock:
                            _db.execute("INSERT INTO calls VALUES(?)", (now,))
                        return
                elif sec < 40 and mn < 450 and len(self.hist) < 1900:
                    self.hist.append(now)
                    with _lock:
                        _db.execute("INSERT INTO calls VALUES(?)", (now,))
                    return
                if bg:
                    pass
                elif len(self.hist) >= 1900:
                    raise RateLimited("Upstox 30-minute request budget used - retrying shortly", self.hist[0] + 1800 - now)
            time.sleep(0.5 if bg else 0.05)

    def hit_429(self):
        with self.lock:
            self.cool_until = time.time() + 20


limiter = _Limiter()


def api(path: str, params: dict | None = None):
    tok = token()
    if not tok:
        raise AuthError("not logged in")
    for attempt in range(2):
        limiter.wait()
        r = _client.get(
            BASE + path,
            params=params,
            headers={"Accept": "application/json", "Authorization": f"Bearer {tok}"},
        )
        if r.status_code == 401:
            if attempt == 0 and auto_login():
                tok = token()
                continue
            raise AuthError("Upstox session expired")
        if r.status_code == 429:
            if attempt == 0:
                time.sleep(1.0)
                continue
            limiter.hit_429()
            raise RateLimited(f"{path}: Upstox rate limit")
        j = r.json()
        if r.status_code != 200:
            raise ApiError(f"{path}: {j.get('errors', j)}")
        return j.get("data")
    raise RateLimited(f"{path}: rate limited")


# ---------------------------------------------------------------- time helpers
def today_ist() -> date:
    return datetime.now(IST).date()


def ist_ts(d: date, hh: int, mm: int) -> int:
    return int(datetime(d.year, d.month, d.day, hh, mm, tzinfo=IST).timestamp())


def parse_candle_ts(s: str) -> int:
    return int(datetime.fromisoformat(s).timestamp())


def day_closed(d: date) -> bool:
    now = datetime.now(IST)
    # F&O trades until ~15:45 now (index stops at 15:30): a day counts as closed (cacheable) from 15:50
    return d < now.date() or (d == now.date() and now.hour * 60 + now.minute >= 15 * 60 + 50)


# ---------------------------------------------------------------- instruments
def master() -> list[dict]:
    """Active NSE F&O index instruments (refreshed every 6h)."""
    m = kv_get("master", 6 * 3600)
    if m is None:
        try:
            m = _master_download()
            kv_set("master", m)
        except Exception:  # noqa: BLE001
            m = kv_get("master")
            if m is None:
                raise
            _mem["master"] = (time.time(), m)
    return m


def _master_download() -> list[dict]:
    if True:  # noqa: SIM108
        r = httpx.get(
            "https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz", timeout=90
        )
        allrows = json.loads(gzip.decompress(r.content))
        m = []
        for x in allrows:
            if x.get("segment") == "NSE_FO" and x.get("underlying_type") == "INDEX":
                m.append(
                    {
                        "und": x["underlying_symbol"],
                        "expiry": datetime.fromtimestamp(x["expiry"] / 1000, IST).date().isoformat(),
                        "type": x["instrument_type"],
                        "strike": x.get("strike_price") or 0,
                        "key": x["instrument_key"],
                        "lot": x["lot_size"],
                    }
                )
        return m


def expired_expiries(und: str) -> list[str]:
    k = f"expired_expiries:{und}"
    v = kv_get(k, 12 * 3600)
    if v is None:
        try:
            v = sorted(api("/v2/expired-instruments/expiries", {"instrument_key": INDICES[und]["key"]}) or [])
            kv_set(k, v)
        except (AuthError, ApiError):
            v = kv_get(k)  # last known list (from R2)
            if v is None:
                raise
            _mem[k] = (time.time(), v)  # don't retry the refresh on every call
    old = dhan_expiries(und)
    return sorted(set(v) | set(old)) if old else v


def dhan_expiries(und: str) -> list[str]:
    """Jan 2022 – Sep 2024 expiries whose prices came from Dhan (see dhan.py); empty until that job ran."""
    return kv_get(f"dhan_expiries:{und}", 6 * 3600) or kv_get(f"dhan_expiries:{und}") or []


def history_from(und: str) -> str:
    """First day with option prices: Jan 2022 once the Dhan job has run, else Oct 2024 (Upstox)."""
    return "2022-01-03" if dhan_expiries(und) else "2024-10-01"


def all_expiries(und: str) -> list[str]:
    active = {x["expiry"] for x in master() if x["und"] == und and x["type"] in ("CE", "PE")}
    t = today_ist().isoformat()
    active = {e for e in active if e >= t}
    return sorted(set(expired_expiries(und)) | active)


def is_expired(und: str, expiry: str) -> bool:
    return expiry < today_ist().isoformat() and expiry in set(expired_expiries(und))


_key_meta: dict[str, tuple[str, str]] = {}  # F&O key -> (underlying, bundle folder)


def option_contracts(und: str, expiry: str) -> list[dict]:
    v = _option_contracts(und, expiry)
    for c in v:
        _key_meta[c["key"]] = (und, expiry)
    return v


def _option_contracts(und: str, expiry: str) -> list[dict]:
    k = f"contracts:{und}:{expiry}"
    v = kv_get(k, None if is_expired(und, expiry) else 6 * 3600)
    if v is None and not is_expired(und, expiry):
        try:
            master()
        except Exception:  # noqa: BLE001
            v = kv_get(k)
    if v is None and expiry in set(dhan_expiries(und)):
        return []  # older expiry from Dhan whose contract list is not saved yet
    if v is None:
        if is_expired(und, expiry):
            rows = api(
                "/v2/expired-instruments/option/contract",
                {"instrument_key": INDICES[und]["key"], "expiry_date": expiry},
            ) or []
            v = [
                {"type": x["instrument_type"], "strike": x["strike_price"], "key": x["instrument_key"], "lot": x["lot_size"]}
                for x in rows
            ]
        else:
            v = [
                {"type": x["type"], "strike": x["strike"], "key": x["key"], "lot": x["lot"]}
                for x in master()
                if x["und"] == und and x["expiry"] == expiry and x["type"] in ("CE", "PE")
            ]
        kv_set(k, v)
    return v


def future_for(und: str, d: date) -> dict | None:
    """Nearest monthly future alive on day d: {key, expiry, expired}."""
    ds = d.isoformat()
    exp = expired_expiries(und)
    # candidate monthly expiries = last expiry of each month (live expiries included, so a weekly that
    # already expired early in the current month is not mistaken for that month's futures expiry)
    by_month: dict[str, str] = {}
    try:
        allx = all_expiries(und)
    except (AuthError, ApiError):
        allx = exp
    for e in allx:
        by_month[e[:7]] = max(by_month.get(e[:7], e), e)
    for e in sorted(by_month.values()):
        if e < ds or e >= today_ist().isoformat():
            continue
        k = f"future:{und}:{e}"
        v = kv_get(k)
        if v is None:
            try:
                rows = api(
                    "/v2/expired-instruments/future/contract",
                    {"instrument_key": INDICES[und]["key"], "expiry_date": e},
                ) or []
            except (AuthError, ApiError):
                return None
            v = {"key": rows[0]["instrument_key"], "expiry": e, "expired": True} if rows else {}
            kv_set(k, v)
        if v:
            _key_meta[v["key"]] = (und, "FUT-" + v["expiry"])
            return v
    futs = sorted(
        (x for x in master() if x["und"] == und and x["type"] == "FUT" and x["expiry"] >= ds),
        key=lambda x: x["expiry"],
    )
    if futs:
        _key_meta[futs[0]["key"]] = (und, "FUT-" + futs[0]["expiry"])
        return {"key": futs[0]["key"], "expiry": futs[0]["expiry"], "expired": False}
    return None


# ---------------------------------------------------------------- candles
# ---- compact storage for F&O contracts: one zlib-compressed blob per (contract, day)
#      minute offsets (uint16) + close*100 (int64) + oi (int64)  ->  ~10x smaller than row-per-candle
import array as _array
import struct as _struct
import zlib as _zlib
from collections import OrderedDict as _OD


def _enc(day: date, rows: list[tuple[int, float, int]]) -> bytes:
    base = ist_ts(day, 0, 0)
    m, c, oi = _array.array("H"), _array.array("q"), _array.array("q")
    for ts, cl, o in rows:
        m.append((ts - base) // 60); c.append(round(cl * 100)); oi.append(int(o or 0))
    return _zlib.compress(_struct.pack("<I", len(m)) + m.tobytes() + c.tobytes() + oi.tobytes(), 6)


def _dec(day: date, blob: bytes) -> list[tuple[int, float, int]]:
    raw = _zlib.decompress(blob)
    n = _struct.unpack_from("<I", raw)[0]
    m = _array.array("H"); m.frombytes(raw[4:4 + 2 * n])
    c = _array.array("q"); c.frombytes(raw[4 + 2 * n:4 + 10 * n])
    oi = _array.array("q"); oi.frombytes(raw[4 + 10 * n:4 + 18 * n])
    base = ist_ts(day, 0, 0)
    return [(base + m[i] * 60, c[i] / 100, oi[i]) for i in range(n)]


_blob_cache: "_OD[tuple[str, str], list]" = _OD()


def _day_rows(key: str, day: str) -> list[tuple[int, float, int]]:
    k = (key, day)
    hit = _blob_cache.get(k)
    if hit is not None:
        _blob_cache.move_to_end(k)
        return hit
    with _lock:
        row = _db.execute("SELECT data FROM optday WHERE key=? AND day=?", k).fetchone()
    rows = _dec(date.fromisoformat(day), row[0]) if row else []
    _blob_cache[k] = rows
    if len(_blob_cache) > 30000:
        _blob_cache.popitem(last=False)
    return rows


def _is_fo(key: str) -> bool:
    return key.startswith("NSE_FO") or key.startswith("BSE_FO")


def _store(key: str, candles: list, days: list[str]) -> None:
    if _is_fo(key):
        by: dict[str, list] = {}
        for c in candles:
            ts = parse_candle_ts(c[0])
            by.setdefault(datetime.fromtimestamp(ts, IST).date().isoformat(), []).append((ts, c[4], c[6] if len(c) > 6 else 0))
        recs = []
        for day, rows in by.items():
            rows.sort()
            recs.append((key, day, _enc(date.fromisoformat(day), rows)))
            _blob_cache.pop((key, day), None)
        with _lock:
            _db.executemany("INSERT OR REPLACE INTO optday VALUES(?,?,?)", recs)
            _db.executemany("INSERT OR IGNORE INTO fetched VALUES(?,?)", [(key, d) for d in days])
            _db.commit()
            if WRITE_BACK and key in _key_meta:
                _dirty.setdefault(("opt",) + _key_meta[key], set()).update(set(by) | set(days))
        return
    rows = [(key, parse_candle_ts(c[0]), c[1], c[2], c[3], c[4], c[5], c[6] if len(c) > 6 else 0) for c in candles]
    with _lock:
        _db.executemany("INSERT OR REPLACE INTO candles VALUES(?,?,?,?,?,?,?,?)", rows)
        _db.executemany("INSERT OR IGNORE INTO fetched VALUES(?,?)", [(key, d) for d in days])
        _db.commit()
        if WRITE_BACK:
            months = {datetime.fromtimestamp(r[1], IST).strftime("%Y-%m") for r in rows} | {x[:7] for x in days}
            _dirty.setdefault(("idx", key), set()).update(months)


def _has_lookback(key: str, d: date) -> bool:
    """True if a price before day d (up to 6 days back) is already cached for this key."""
    if _is_fo(key):
        return any(_day_rows(key, (d - timedelta(days=b)).isoformat()) for b in range(1, 7))
    with _lock:
        return _db.execute("SELECT 1 FROM candles WHERE key=? AND ts<? AND ts>=? LIMIT 1",
                           (key, ist_ts(d, 0, 0), ist_ts(d, 0, 0) - 6 * 86400)).fetchone() is not None


def _fetch(key: str, d: date, expired: bool, last: date | None) -> None:
    """Fetch 1-min candles for key from day d up to ~4 weeks ahead (cached)."""
    if "|DHAN:" in key:  # older contracts exist only in R2 (dhan.py); nothing to ask Upstox
        _store(key, [], [d.isoformat()])
        return
    today = today_ist()
    end = min(d + timedelta(days=20), today, last or today)
    mark_from = d
    d = d - timedelta(days=7)  # include previous days so illiquid strikes have a last price
    candles: list = []
    hist_end = end if end < today else today - timedelta(days=1)
    if not expired and mark_from == today and _has_lookback(key, today):
        hist_end = d - timedelta(days=1)  # previous days already cached (from R2): one intraday call is enough
    if expired:
        candles = (api(f"/v2/expired-instruments/historical-candle/{key}/1minute/{end}/{d}") or {}).get("candles", [])
    else:
        if hist_end >= d:
            candles = (api(f"/v3/historical-candle/{key}/minutes/1/{hist_end}/{d}") or {}).get("candles", [])
        if end >= today >= d:
            candles += (api(f"/v3/historical-candle/intraday/{key}/minutes/1") or {}).get("candles", [])
    days = []
    x = mark_from  # only days whose own 7-day lookback is covered
    while x <= end:
        if day_closed(x):
            days.append(x.isoformat())
        x += timedelta(days=1)
    _store(key, candles, days)


def missing(items: list[tuple[str, bool, date | None]], d: date) -> list:
    ds = d.isoformat()
    if not items:
        return []
    with _lock:
        have = {r[0] for r in _db.execute(
            f"SELECT key FROM fetched WHERE day=? AND key IN ({','.join('?' * len(items))})",
            [ds] + [i[0] for i in items])}
    return [i for i in items if i[0] not in have]


_bg = ThreadPoolExecutor(6)
_bg_pending: set[tuple[str, str]] = set()


def prefetch(items: list[tuple[str, bool, date | None]], d: date) -> int:
    """Fetch in the background (best effort). Returns how many are still missing."""
    if ON_VERCEL:  # no background work after the response on serverless: load synchronously
        try:
            ensure(items, d, best_effort=True, prefer_store=True)
        except Exception:  # noqa: BLE001
            pass
        return len(missing(items, d))
    todo = [i for i in missing(items, d) if (i[0], d.isoformat()) not in _bg_pending]
    for i in todo:
        _bg_pending.add((i[0], d.isoformat()))

        def run(i=i):
            try:
                _fetch(i[0], d, i[1], i[2])
            except Exception:  # noqa: BLE001
                pass
            finally:
                _bg_pending.discard((i[0], d.isoformat()))
        _bg.submit(run)
    return len(missing(items, d))


def ensure(items: list[tuple[str, bool, date | None]], d: date, best_effort: bool = False, prefer_store: bool = False) -> None:
    """prefer_store: if R2 already has this date for some of these contracts, use only R2 (no Upstox wait)."""
    """items: (key, expired, last_day). Fetch any not cached for day d, in parallel."""
    ds = d.isoformat()
    with _lock:
        have = {
            r[0]
            for r in _db.execute(
                f"SELECT key FROM fetched WHERE day=? AND key IN ({','.join('?' * len(items))})",
                [ds] + [i[0] for i in items],
            )
        } if items else set()
    todo = [i for i in items if i[0] not in have]
    if todo and get_store():
        n0 = len(todo)
        fill_from_store(todo, d)
        todo = missing(todo, d)
        if prefer_store and len(todo) < n0:
            return
    if not todo:
        return
    errors: list[Exception] = []

    def run(i):
        try:
            _fetch(i[0], d, i[1], i[2])
        except Exception as e:  # noqa: BLE001
            errors.append(e)

    with ThreadPoolExecutor(12) as ex:
        list(ex.map(run, todo))
    for e in errors:
        if isinstance(e, AuthError) and not best_effort:
            raise e
    if errors and len(errors) == len(todo) and not best_effort:
        raise errors[0]


def last_values(keys: list[str], t: int, day_start: int) -> dict[str, tuple[float, int, int]]:
    """Latest (close, oi, ts) per key at or before t (same day; falls back up to 6 days)."""
    if not keys:
        return {}
    out: dict[str, tuple[float, int, int]] = {}
    fo = [k for k in keys if _is_fo(k)]
    idx = [k for k in keys if not _is_fo(k)]
    if idx:
        q = ",".join("?" * len(idx))
        with _lock:
            rows = _db.execute(
                f"SELECT key, c, oi, MAX(ts) FROM candles WHERE key IN ({q}) AND ts<=? AND ts>=? GROUP BY key",
                idx + [t, day_start - 6 * 86400],
            ).fetchall()
        out.update({r[0]: (r[1], r[2], r[3]) for r in rows})
    d0 = datetime.fromtimestamp(t, IST).date()
    for k in fo:
        for back in range(7):
            rows = _day_rows(k, (d0 - timedelta(days=back)).isoformat())
            if not rows:
                continue
            i = bisect.bisect_right(rows, (t, float("inf"), 0)) - 1
            if i >= 0:
                r = rows[i]
                out[k] = (r[1], r[2], r[0])
                break
    return out


def series(keys: list[str], start: int, end: int) -> dict[str, list[tuple]]:
    """(ts, o, h, l, c, oi) rows. F&O blobs only keep close, so o=h=l=c for them."""
    if not keys:
        return {}
    out: dict[str, list[tuple]] = {k: [] for k in keys}
    idx = [k for k in keys if not _is_fo(k)]
    if idx:
        q = ",".join("?" * len(idx))
        with _lock:
            rows = _db.execute(
                f"SELECT key, ts, o, h, l, c, oi FROM candles WHERE key IN ({q}) AND ts>=? AND ts<=? ORDER BY ts",
                idx + [start, end],
            ).fetchall()
        for r in rows:
            out[r[0]].append(r[1:])
    d = datetime.fromtimestamp(start, IST).date()
    dend = datetime.fromtimestamp(end, IST).date()
    for k in keys:
        if not _is_fo(k):
            continue
        x = d
        while x <= dend:
            out[k] += [(ts, c, c, c, c, oi) for ts, c, oi in _day_rows(k, x.isoformat()) if start <= ts <= end]
            x += timedelta(days=1)
    return out


def trading_days(und: str) -> list[str]:
    k = f"days:{und}"
    v = kv_get(k, 1800)
    if v is None:
        try:
            v = _trading_days_fetch(und, kv_get(k))
            kv_set(k, v)
        except (ApiError, AuthError):
            v = kv_get(k)
            if v is None:
                raise
            _mem[k] = (time.time(), v)
    return v


def _trading_days_fetch(und: str, old: list[str] | None) -> list[str]:
    if True:  # noqa: SIM108 (kept for diff clarity)
        key = INDICES[und]["key"]
        today = today_ist()
        start = date(2022, 1, 1)  # index 1-min history (Upstox) starts Jan 2022
        days: set[str] = set()
        if old and old[0] <= "2022-01-03":  # only refresh the last ~3 weeks
            days = {x for x in old if x < (today - timedelta(days=21)).isoformat()}
            start = today - timedelta(days=21)
        s = start
        while s <= today:
            e = min(date(s.year + 1, 1, 1) - timedelta(days=1), today)
            rows = (api(f"/v3/historical-candle/{key}/days/1/{e}/{s}") or {}).get("candles", [])
            days |= {r[0][:10] for r in rows}
            s = e + timedelta(days=1)
        # today (intraday) if market traded
        try:
            if (api(f"/v3/historical-candle/intraday/{key}/minutes/1") or {}).get("candles"):
                days.add(today.isoformat())
        except ApiError:
            pass
        return sorted(days)


def daily_candles(und: str) -> list[list]:
    """Exchange daily candles of the index [[YYYY-MM-DD, o, h, l, c], ...] (same as a daily chart).
    Cached in kv (R2) and refreshed for the last ~3 weeks every 30 min."""
    k = f"daily:{und}"
    v = kv_get(k, 1800)
    if v is None:
        old = kv_get(k)
        try:
            key = INDICES[und]["key"]
            today = today_ist()
            start = date(2021, 6, 1)  # daily history before 2022 for indicator warm-up
            rows: dict[str, list] = {}
            if old and old[0][0] <= "2021-06-30":
                start = today - timedelta(days=21)
                rows = {r[0]: r for r in old if r[0] < start.isoformat()}
            s = start
            while s <= today:
                e = min(date(s.year + 1, 1, 1) - timedelta(days=1), today)
                for r in (api(f"/v3/historical-candle/{key}/days/1/{e}/{s}") or {}).get("candles", []):
                    rows[r[0][:10]] = [r[0][:10], r[1], r[2], r[3], r[4]]
                s = e + timedelta(days=1)
            v = [rows[x] for x in sorted(rows)]
            kv_set(k, v)
        except (ApiError, AuthError):
            v = old
            if v is None:
                raise
            _mem[k] = (time.time(), v)
    return v


# ---------------------------------------------------------------- shared store (R2) read-through
_loaded: dict[str, float] = {}


def _sget(path: str):
    hit = _loaded.get(path)
    if hit and time.time() - hit < 600:  # already loaded (or known missing) recently
        return None
    data = get_store().get(path)
    _loaded[path] = time.time()
    return data


def fill_from_store(items: list[tuple[str, bool, date | None]], d: date) -> None:
    """Load the day bundles (and 6 days of look-back) for these contracts from R2 into the local cache."""
    _fill_paths(_store_paths(items, d))


def fill_many(jobs: list[tuple[list, date]], threads: int = 32) -> None:
    """Many (items, day) at once: every R2 file needed is fetched once, all in parallel."""
    seen, paths = set(), []
    for items, d in jobs:
        for p in _store_paths(items, d):
            if p[1] not in seen:
                seen.add(p[1])
                paths.append(p)
    _fill_paths(paths, threads)


def _store_paths(items, d: date) -> list:
    fo: set[tuple[str, str]] = set()
    paths = []
    for key, _, _ in items:
        if _is_fo(key):
            m = _key_meta.get(key)
            if m:
                fo.add(m)
        else:
            for mon in {d.strftime("%Y-%m"), (d - timedelta(days=7)).strftime("%Y-%m")}:
                paths.append(("idx", f"idx/{safe(key)}/{mon}.json.gz", key))
    for und, folder in fo:
        for back in range(7):
            x = d - timedelta(days=back)
            paths.append(("opt", f"opt/{und}/{folder}/{x.isoformat()}.bin", x.isoformat()))
    return paths


def _fill_paths(paths: list, threads: int = 16) -> None:
    if not paths:
        return
    with ThreadPoolExecutor(threads) as ex:
        res = list(ex.map(lambda p: (p, _sget(p[1])), paths))
    for (kind, _path, extra), data in res:
        if not data:
            continue
        if kind == "opt":
            ents = unpack_bundle(data)
            with _lock:
                _db.executemany("INSERT OR REPLACE INTO optday VALUES(?,?,?)", [(k, extra, b) for k, b in ents.items() if b])
                _db.executemany("INSERT OR IGNORE INTO fetched VALUES(?,?)", [(k, extra) for k in ents])
                _db.commit()
            for k in ents:
                _blob_cache.pop((k, extra), None)
        else:
            obj = unpack_json(data)
            with _lock:
                _db.executemany("INSERT OR REPLACE INTO candles VALUES(?,?,?,?,?,?,?,?)", [[extra] + r for r in obj["rows"]])
                _db.executemany("INSERT OR IGNORE INTO fetched VALUES(?,?)", [(extra, x) for x in obj["days"]])
                _db.commit()
