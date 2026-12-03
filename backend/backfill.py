"""Background backfill: pre-download all history into the local DB so every date opens instantly.

Order: index + VIX minute data, then option contracts expiry by expiry (newest first),
NIFTY and BANKNIFTY interleaved. For each expiry it stores the last ~4 weeks of every strike
the index could reach in that period (+10 strikes margin). Resumable: anything already in the
DB is skipped. Uses a low-priority slice of the Upstox rate limit so the app stays responsive.
"""
from __future__ import annotations

import threading
import time
from datetime import date, timedelta

from . import data as D

UNDERLYINGS = ["NIFTY", "BANKNIFTY"]
MARGIN = 30  # strikes stored beyond the range the index traded in (covers the visible option chain)
START = date(2024, 10, 1)
MONTHLY_DAYS = 70  # monthly expiries are stored from this many days before expiry (positional strategies)
DEADLINE: float | None = None  # epoch seconds: stop cleanly (GitHub job time limit), the next run resumes


class TimeUp(Exception):
    pass


status: dict = {"state": "idle", "done": 0, "total": 0, "phase": "", "current": "", "started": None, "error": None}
_thread: threading.Thread | None = None


def _daily_ranges(und: str) -> dict[str, tuple[float, float]]:
    k = f"dailyhl:{und}"
    v = D.kv_get(k, 6 * 3600)
    if v is None:
        try:
            v = _daily_fetch(und)
            D.kv_set(k, v)
        except (D.AuthError, D.ApiError):
            v = D.kv_get(k)  # last known (from R2)
            if v is None:
                raise
            D._mem[k] = (time.time(), v)
    return v


def _daily_fetch(und: str) -> dict:
    if True:  # noqa: SIM108
        key = D.INDICES[und]["key"]
        v, s, today = {}, START - timedelta(days=40), D.today_ist()
        while s <= today:
            e = min(date(s.year, 12, 31), today)
            for r in (D.api(f"/v3/historical-candle/{key}/days/1/{e}/{s}") or {}).get("candles", []):
                v[r[0][:10]] = (r[3], r[2])  # low, high
            s = e + timedelta(days=1)
        return v


def _idx_missing(items, x: date) -> list:
    """Index/VIX: a day counts as present only if candle rows exist (a 'fetched' mark with no rows
    means an earlier download came back empty and must be retried)."""
    t0, t1 = D.ist_ts(x, 9, 15), D.ist_ts(x, 15, 29)
    out = []
    with D._lock:
        for it in items:
            if not D._db.execute("SELECT 1 FROM candles WHERE key=? AND ts BETWEEN ? AND ? LIMIT 1", (it[0], t0, t1)).fetchone():
                out.append(it)
    return out


def _run_items(items, d, label, check: list[date] | None = None):
    """Download items for the window starting at d. `check` = trading days the window must cover;
    an item is re-downloaded if ANY of those days is missing (not just the first one)."""
    from .store import get_store
    days = check or [d]
    is_idx = not D._is_fo(items[0][0])

    def todo_now():
        miss: dict = {}
        for x in days:
            for it in (_idx_missing(items, x) if is_idx else D.missing(items, x)):
                miss.setdefault(it[0], it)
        return list(miss.values())
    if get_store() and todo_now():  # load what an earlier run already put in R2
        probe = sorted({days[min(i, len(days) - 1)] for i in range(0, len(days) + 6, 7)})
        for x in probe:
            try:
                D.fill_from_store(items, x)
            except Exception:  # noqa: BLE001
                pass
    todo = todo_now()
    status["done"] += len(items) - len(todo)
    for key, expired, last in todo:
        if DEADLINE and time.time() > DEADLINE:
            raise TimeUp()
        while True:
            try:
                D._fetch(key, d, expired, last)
                break
            except D.RateLimited as e:
                status["current"] = f"{label} (waiting for Upstox rate limit)"
                time.sleep(max(5, min(getattr(e, "retry_after", 20), 120)))
            except D.AuthError:
                raise
            except Exception:  # noqa: BLE001 - skip contracts Upstox can't serve
                break
        status["done"] += 1
        status["current"] = label
        _maybe_upload()


_last_upload = [0]
UPLOAD_EVERY = int(__import__("os").environ.get("UPLOAD_EVERY", "1000"))


def _maybe_upload(force: bool = False) -> None:
    """Push newly downloaded history to R2 every 1,000 contracts (and at the end)."""
    from .store import get_store
    if not get_store() or (not force and status["done"] - _last_upload[0] < UPLOAD_EVERY):
        return
    _last_upload[0] = status["done"]
    try:
        from .r2sync import export
        export(verbose=False)
    except Exception as e:  # noqa: BLE001
        status["error"] = f"R2 upload failed: {e}"


def _tdays(und: str, a: date, b: date) -> list[date]:
    """Completed trading days in [a, b]."""
    return [date.fromisoformat(x) for x in D.trading_days(und) if a.isoformat() <= x <= b.isoformat()
            and D.day_closed(date.fromisoformat(x))] or [a]


def _plan():
    """Build the work list: [(label, items, fetch_day)]."""
    jobs = []
    today = D.today_ist()
    for und in UNDERLYINGS:
        # index + VIX minute data in 3-week windows
        for key in (D.INDICES[und]["key"], D.VIX_KEY):
            d = START
            while d <= today:
                jobs.append((f"{und} index {d:%b %Y}", [(key, False, None)], d, _tdays(und, d, min(d + timedelta(days=20), today))))
                d += timedelta(days=21)
    per_und = {}
    for und in UNDERLYINGS:
        hl = _daily_ranges(und)
        lst = []
        exps = [e for e in D.all_expiries(und) if START.isoformat() <= e <= (today + timedelta(days=MONTHLY_DAYS + 5)).isoformat()]
        allx = D.all_expiries(und)
        for e in sorted(exps, reverse=True):
            ed = date.fromisoformat(e)
            # cover every day this expiry is the NEAREST one: from the day after the previous expiry
            # (monthly-only BANKNIFTY gaps can be 35+ days), and at least the last 27 days before expiry
            prev = max((x for x in allx if x < e), default=None)
            first = min(date.fromisoformat(prev) + timedelta(days=1) if prev else ed, ed - timedelta(days=27))
            if not any(x[:7] == e[:7] and x > e for x in allx):  # monthly expiry: positional strategies
                first = min(first, ed - timedelta(days=MONTHLY_DAYS))  # enter 30-45 days before expiry
            first = max(first, START)
            lo_d, hi_d = first.isoformat(), min(ed, today).isoformat()
            vals = [v for k, v in hl.items() if lo_d <= k <= hi_d]
            if not vals:
                continue
            lo, hi = min(v[0] for v in vals), max(v[1] for v in vals)
            lst.append((und, e, ed, lo, hi, first))
        # monthly expiries first (positional strategies need them most), each group newest first
        mset = {x for x in allx if not any(y[:7] == x[:7] and y > x for y in allx)}
        lst.sort(key=lambda t: (t[1] not in mset, -date.fromisoformat(t[1]).toordinal()))
        per_und[und] = lst
    # interleave NIFTY / BANKNIFTY, newest first
    opt = []
    for i in range(max(len(v) for v in per_und.values())):
        for und in UNDERLYINGS:
            if i < len(per_und[und]):
                opt.append(per_und[und][i])
    return jobs, opt


def _worker():
    D._tl.bg = True
    for attempt in range(1000):  # resumable: restart the pass after transient failures
        if _one_pass():
            return
        time.sleep(30)


def _one_pass() -> bool:
    status.update(state="running", started=time.time(), error=None, done=0, total=0)
    try:
        jobs, opt = _plan()
        status["phase"] = "index & VIX"
        status["total"] = len(jobs)
        for label, items, d, check in jobs:
            _run_items(items, d, label, check)
        status["phase"] = "listing contracts"
        opt_jobs = []
        for und, e, ed, lo, hi, first in opt:
            end = min(ed, D.today_ist())
            if first > end:
                continue
            while True:
                try:
                    cons = D.option_contracts(und, e)
                    break
                except D.RateLimited as ex:
                    time.sleep(max(5, min(ex.retry_after, 120)))
            strikes = sorted({c["strike"] for c in cons})
            if not strikes:
                continue
            step = min((b - a for a, b in zip(strikes, strikes[1:]) if b > a), default=50)
            expired = D.is_expired(und, e)
            items = [(c["key"], expired, ed) for c in cons if lo - MARGIN * step <= c["strike"] <= hi + MARGIN * step]
            # windows of 21 days (each download covers its day + 20 days, Upstox allows max 1 month)
            d0 = first
            while d0 <= end:
                d1 = min(d0 + timedelta(days=20), end)
                opt_jobs.append((f"{und} {ed:%d %b %Y} expiry", items, d0, _tdays(und, d0, d1)))
                status["total"] += len(items)
                d0 = d1 + timedelta(days=1)
        status["phase"] = "option contracts"
        for label, items, fetch_day, check in opt_jobs:
            _run_items(items, fetch_day, label, check)
        _maybe_upload(force=True)
        status.update(state="complete", current="", phase="done")
        return True
    except TimeUp:
        status.update(state="timeup", current="", error="time limit reached - continuing in the next run")
        return True
    except D.AuthError as e:
        status.update(state="paused", error=f"Upstox login needed ({e})")
        return True
    except Exception as e:  # noqa: BLE001
        status.update(state="retrying", error=str(e))
        return False


def start() -> None:
    global _thread
    if _thread and _thread.is_alive():
        return
    if not D.token():
        status.update(state="paused", error="Upstox login needed")
        return
    _thread = threading.Thread(target=_worker, name="backfill", daemon=True)
    _thread.start()
