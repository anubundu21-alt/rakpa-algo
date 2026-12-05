"""Older history (Jan 2022 – Sep 2024) from Dhan's expired-options API, stored in the SAME R2 format as Upstox data.

    python -m backend.dhan            (GitHub Actions job: .github/workflows/dhan.yml)

Upstox only keeps expired contracts from Oct 2024. Dhan's /charts/rollingoption keeps 5 years, but only by
position relative to the index (ATM, ATM±1 … ATM±10 for the near weekly expiry, ATM±3 for others), one day per call.
Every minute's row carries the real strike, so the rows are regrouped into real contracts (strike + CE/PE)
and saved exactly like Upstox contracts:

  opt/<UND>/<EXPIRY>/<DAY>.bin       one bundle per (expiry, day): key -> 1-min (ts, close, oi)
  kv contracts:<UND>:<EXPIRY>        contract list (key, strike, type, lot)
  kv dhan_expiries:<UND>             expiry dates (merged into the Upstox list by data.expired_expiries)
  idx/<INDEX>/<MONTH>.json.gz        index + VIX 1-min (from Upstox, which keeps index history from Jan 2022)
  dhan/<UND>/<DAY>.done              marker: that day is finished (the job resumes from here)

So only near-the-money strikes exist for these years; far strikes report "no price" instead of a made-up price.
Expiry dates are not in Dhan's response, so they follow NSE's calendar rules (holiday -> previous trading day).
Secrets: DHAN_CLIENT_ID, DHAN_ACCESS_TOKEN (needs Dhan's Data API plan), plus the usual Upstox + R2 secrets.
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta

from . import data as D
from .store import get_store, kv_path, pack_bundle, pack_json, unpack_json

START = date(2022, 1, 3)       # Upstox index 1-min history starts here
END = date(2024, 9, 30)        # Upstox expired contracts start in Oct 2024
UND = {"NIFTY": "13", "BANKNIFTY": "25"}
URL = "https://api.dhan.co/v2/charts/rollingoption"
DAILY_CAP = int(os.environ.get("DHAN_DAILY_CAP", "95000"))   # Dhan: 100,000 data calls a day
PER_SEC = float(os.environ.get("DHAN_PER_SEC", "4.5"))       # Dhan: 5 a second
DEADLINE = 0.0


class Stop(Exception):
    pass


# ---------------------------------------------------------------- NSE expiry calendar (2022 – Sep 2024)
def lot_size(und: str, expiry: str) -> int:
    if und == "NIFTY":
        return 50 if expiry < "2024-05-01" else 25
    return 25 if expiry < "2023-07-01" else 15


def _last_trading_on_or_before(x: date, tdays: set[str]) -> date:
    while x.isoformat() not in tdays:
        x -= timedelta(days=1)
    return x


def expiries(und: str, tdays: list[str]) -> tuple[list[str], list[str]]:
    """(all expiries, monthly expiries). Weekly: NIFTY Thursday; BANKNIFTY Thursday, Wednesday from Sep 2023.
    Monthly: last Thursday; BANKNIFTY last Wednesday from Mar 2024. A holiday moves expiry to the previous trading day.
    In the week of a monthly expiry there is no separate weekly expiry."""
    ts = set(tdays)
    lo, hi = date.fromisoformat(tdays[0]), date.fromisoformat(tdays[-1]) + timedelta(days=40)
    monthly: list[date] = []
    m = date(lo.year, lo.month, 1)
    while m <= hi:
        nxt = date(m.year + (m.month == 12), m.month % 12 + 1, 1)
        wd = 2 if (und == "BANKNIFTY" and m >= date(2024, 3, 1)) else 3
        x = nxt - timedelta(days=1)
        while x.weekday() != wd:
            x -= timedelta(days=1)
        if x.isoformat() <= tdays[-1]:
            x = _last_trading_on_or_before(x, ts)
        monthly.append(x)
        m = nxt
    mweeks = {x.isocalendar()[:2] for x in monthly}
    weekly: list[date] = []
    x = lo - timedelta(days=lo.weekday())  # Monday
    while x <= hi:
        wd = 2 if (und == "BANKNIFTY" and x >= date(2023, 9, 4)) else 3
        e = x + timedelta(days=wd)
        if e.isocalendar()[:2] not in mweeks:
            if e.isoformat() <= tdays[-1]:
                e = _last_trading_on_or_before(e, ts)
            weekly.append(e)
        x += timedelta(days=7)
    allx = sorted({e.isoformat() for e in monthly + weekly})
    return allx, sorted(e.isoformat() for e in monthly)


# ---------------------------------------------------------------- Dhan API
class _Rate:
    def __init__(self, per_sec: float):
        self.gap, self.next, self.lock, self.calls = 1.0 / per_sec, 0.0, threading.Lock(), 0

    def wait(self):
        with self.lock:
            if self.calls >= DAILY_CAP:
                raise Stop("daily call limit")
            if DEADLINE and time.time() > DEADLINE:
                raise Stop("time up")
            now = time.time()
            t = max(now, self.next)
            self.next = t + self.gap
            self.calls += 1
        if t > now:
            time.sleep(t - now)


RATE = _Rate(PER_SEC)


def rolling(sid: str, flag: str, offset: int, opt: str, day: str) -> list[tuple[int, float, int, float]]:
    """One day of one rolling series -> [(ts, close, oi, strike)]."""
    strike = "ATM" if offset == 0 else f"ATM{offset:+d}"
    body = {"exchangeSegment": "NSE_FNO", "interval": "1", "securityId": sid, "instrument": "OPTIDX",
            "expiryFlag": flag, "expiryCode": 1, "strike": strike, "drvOptionType": opt,
            "requiredData": ["close", "oi", "strike"],
            "fromDate": day, "toDate": (date.fromisoformat(day) + timedelta(days=1)).isoformat()}
    for attempt in range(6):
        RATE.wait()
        req = urllib.request.Request(URL, data=json.dumps(body).encode(), method="POST", headers={
            "Content-Type": "application/json", "Accept": "application/json",
            "access-token": os.environ["DHAN_ACCESS_TOKEN"], "client-id": os.environ.get("DHAN_CLIENT_ID", "")})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                j = json.loads(r.read() or b"{}")
            break
        except urllib.error.HTTPError as e:
            msg = e.read()[:300].decode("utf-8", "replace")
            if e.code in (401, 403):
                raise SystemExit(f"Dhan refused the token ({e.code}): {msg}. Renew DHAN_ACCESS_TOKEN / check the Data API plan.")
            if e.code == 400 and "DH-905" not in msg and "DH-904" not in msg:
                return []  # no data for this series/day
            time.sleep(2 * (attempt + 1))
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            time.sleep(2 * (attempt + 1))
    else:
        raise RuntimeError(f"Dhan: no answer for {sid} {flag} {strike} {opt} {day}")
    side = ((j.get("data") or {}).get("ce" if opt == "CALL" else "pe")) or {}
    tsl, cl, oil, stl = (side.get(k) or [] for k in ("timestamp", "close", "oi", "strike"))
    lo, hi = D.ist_ts(date.fromisoformat(day), 9, 15), D.ist_ts(date.fromisoformat(day), 15, 30)
    out = []
    for i in range(min(len(tsl), len(cl), len(stl))):
        t, c, k = int(tsl[i]), cl[i], stl[i]
        if c and c > 0 and k and lo <= t < hi:
            out.append((t, float(c), int(oil[i] or 0) if i < len(oil) else 0, float(k)))
    return out


def ckey(und: str, expiry: str, strike: float, typ: str) -> str:
    return f"NSE_FO|DHAN:{und}:{expiry}:{int(round(strike))}:{typ}"


# ---------------------------------------------------------------- one trading day
def do_day(und: str, day: str, near_w: str, near_m: str, contracts: dict, pool: ThreadPoolExecutor) -> int:
    sid = UND[und]
    jobs = [("WEEK", near_w, o, t) for o in range(-10, 11) for t in ("CALL", "PUT")]
    if near_m != near_w:
        jobs += [("MONTH", near_m, o, t) for o in range(-3, 4) for t in ("CALL", "PUT")]
    res = list(pool.map(lambda jb: (jb, rolling(sid, jb[0], jb[2], jb[3], day)), jobs))
    per: dict[str, dict[str, dict[int, tuple]]] = {}  # expiry -> key -> ts -> (ts, close, oi)
    for (flag, exp, _o, opt), rows in res:
        typ = "CE" if opt == "CALL" else "PE"
        for t, c, oi, k in rows:
            key = ckey(und, exp, k, typ)
            per.setdefault(exp, {}).setdefault(key, {})[t] = (t, c, oi)
            contracts.setdefault(exp, {})[key] = {"type": typ, "strike": int(round(k)) if k == int(k) else k, "key": key, "lot": lot_size(und, exp)}
    st = get_store()
    d = date.fromisoformat(day)
    n = 0
    for exp in {near_w, near_m}:
        ents = {k: D._enc(d, sorted(v.values())) for k, v in sorted(per.get(exp, {}).items())}
        for k in contracts.get(exp, {}):  # known contract, no trade today: stored as "checked, empty"
            ents.setdefault(k, b"")
        st.put(f"opt/{und}/{exp}/{day}.bin", pack_bundle(dict(sorted(ents.items()))))
        n += sum(1 for b in ents.values() if b)
    # expiry-day sanity check: at the close, ATM time value is tiny; a big one means the expiry date is wrong
    if day == near_w and near_w in per:
        last = {}
        for k, v in per[near_w].items():
            last[k] = max(v.values())[1]
        spot = next((r[3] for (f, _e, o, _t), rows in res if f == "WEEK" and o == 0 for r in rows[-1:]), None)
        if spot:
            atm = [last[k] for k in last if abs(int(k.split(":")[3]) - spot) <= (50 if und == "NIFTY" else 100)]
            if atm and min(atm) > 0.01 * spot:
                print(f"WARNING {und} {day}: ATM still worth {min(atm)} at the close - is {near_w} really an expiry?", flush=True)
    return n


def save_contracts(und: str, contracts: dict) -> None:
    st = get_store()
    for exp, cons in contracts.items():
        k = f"contracts:{und}:{exp}"
        old = st.get(kv_path(k))
        merged = {c["key"]: c for c in (unpack_json(old)["v"] if old else [])}
        merged.update(cons)
        st.put(kv_path(k), pack_json({"ts": time.time(), "v": sorted(merged.values(), key=lambda c: (c["strike"], c["type"]))}))


# ---------------------------------------------------------------- index + VIX 1-min for the same years
def index_months(und: str, months: list[str]) -> None:
    from .r2sync import _idx_month
    from .store import safe
    st = get_store()
    for key in (D.INDICES[und]["key"], D.VIX_KEY):
        for mon in months:
            p = f"idx/{safe(key)}/{mon}.json.gz"
            if st.exists(p):
                continue
            x = date.fromisoformat(mon + "-01")
            while x.strftime("%Y-%m") == mon:
                D._fetch(key, x, False, None)
                x += timedelta(days=21)
            data = _idx_month(key, mon)
            if data:
                st.put(p, data)


def main() -> None:
    global DEADLINE
    from dotenv import load_dotenv
    load_dotenv(D.ROOT / ".env")
    st = get_store()
    if not st:
        sys.exit("R2 settings missing")
    if not D.token():
        sys.exit("Upstox login failed (needed for index history): " + str(D._auto.get("error")))
    D._tl.bg = True
    DEADLINE = time.time() + float(os.environ.get("JOB_MINUTES", "300")) * 60
    unds = [u for u in os.environ.get("DHAN_UND", "NIFTY,BANKNIFTY").split(",") if u in UND and not st.exists(f"dhan/{u}/complete")]
    if not unds:
        print("Dhan history already complete - nothing to do")
        return
    if not os.environ.get("DHAN_ACCESS_TOKEN"):
        sys.exit("DHAN_ACCESS_TOKEN secret is not set (GitHub repo -> Settings -> Secrets -> Actions)")
    more = False
    with ThreadPoolExecutor(8) as pool:
        for und in unds:
            tdays = [x for x in D.trading_days(und) if START.isoformat() <= x <= END.isoformat()]
            if not tdays:
                sys.exit(f"no trading days for {und} (index history not loaded)")
            allx, monthly = expiries(und, tdays)
            st.put(kv_path(f"dhan_expiries:{und}"), pack_json({"ts": time.time(), "v": [e for e in allx if e <= END.isoformat()]}))
            index_months(und, sorted({x[:7] for x in tdays}, reverse=True))
            contracts: dict = {}
            done = n = 0
            t0 = time.time()
            try:
                for day in reversed(tdays):  # newest first
                    if st.exists(f"dhan/{und}/{day}.done"):
                        continue
                    near_w = next(e for e in allx if e >= day)
                    near_m = next(e for e in monthly if e >= day)
                    n += do_day(und, day, near_w, near_m, contracts, pool)
                    st.put(f"dhan/{und}/{day}.done", b"1")
                    done += 1
                    if done % 10 == 0:
                        save_contracts(und, contracts)
                        print(f"{und} {day}: {done} days, {n} contract-days, {RATE.calls} calls, {(time.time() - t0) / done:.1f}s/day", flush=True)
            except Stop as e:
                print(f"stopped: {e}", flush=True)
                more = True
            finally:
                save_contracts(und, contracts)
            print(f"{und}: {done} days this run, {RATE.calls} Dhan calls so far", flush=True)
            if not more:
                st.put(f"dhan/{und}/complete", b"1")
            if more:
                break
    if more and RATE.calls < DAILY_CAP:  # time up but calls left: the workflow starts the next run now
        out = os.environ.get("GITHUB_OUTPUT")
        if out:
            with open(out, "a") as f:
                f.write("more=1\n")


if __name__ == "__main__":
    main()
