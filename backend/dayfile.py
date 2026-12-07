"""Day files: everything the simulator needs for one (index, trading day, expiry) in ONE small file.

The browser downloads the file once and then does time travel (+1m / +5m / autoplay / EOD) by itself,
with no server round trip. Files for closed days never change, so they are stored in R2 under
day/<UND>/<DAY>/<EXPIRY>.json.gz and cached by the CDN and the browser.

Format (v1, JSON, gzip):
  idx / vix  : 405 closes (09:15 .. 15:59), one per minute from 09:15 (null = no trade that minute) + "idxPrev"/"vixPrev"
               [close, ts] = last value before 09:15 (up to 6 days back)
  fut        : {"expiry", "c": [...405], "prev": [close, ts] | null} for the nearest monthly future
  k          : one entry per contract of the expiry: [strike, "CE"|"PE", prev, minutes, closes, ois]
               prev = [close, oi, ts] of the last trade before 09:15 (up to 6 days back) or null
               minutes = minute offsets (0..404) that had a trade that day, with their close and OI
Values are exactly the 1-minute closes stored in R2 (same numbers as /api/state).
"""
from __future__ import annotations

import sys
from datetime import date

from . import data as D
from .store import get_store, pack_json

VERSION = 2
MINUTES = 405  # 09:15 .. 15:59: F&O trades after the index closes (to 15:39 / 15:44 since Aug 2026)


def path(und: str, day: str, expiry: str) -> str:
    return f"day/{und}/{day}/{expiry}.v{VERSION}.json.gz"


def _minute_series(rows: list[tuple], day0: int) -> tuple[list, list | None]:
    """rows (ts, ..., close at [4]) -> (405 closes for the day, [close, ts] before the day)."""
    out: list = [None] * MINUTES
    prev = None
    for r in rows:
        if r[0] < day0:
            prev = [r[4], r[0]]
            continue
        m = (r[0] - day0) // 60
        if 0 <= m < MINUTES:
            out[m] = r[4]
    return out, prev


def nearest_expiry(und: str, day: str) -> str | None:
    return next((e for e in D.all_expiries(und) if e >= day), None)


def build(und: str, d: date, expiry: str | None = None) -> tuple[dict, bool]:
    """Returns (day file, complete). complete = closed day and every contract's data is stored."""
    ds = d.isoformat()
    exps = [e for e in D.all_expiries(und) if e >= ds][:12]
    if not exps:
        raise ValueError(f"no expiries on {ds}")
    expiry = expiry if expiry in exps else exps[0]
    day0, day1 = D.ist_ts(d, 9, 15), D.ist_ts(d, 15, 59)
    look = day0 - 6 * 86400
    idx_key = D.INDICES[und]["key"]
    D.ensure([(idx_key, False, None), (D.VIX_KEY, False, None)], d)
    fc = D.future_for(und, d)
    contracts = D.option_contracts(und, expiry)
    exp_d = date.fromisoformat(expiry)
    expired = D.is_expired(und, expiry)
    items = [(c["key"], expired, exp_d) for c in contracts]
    if fc:
        items.append((fc["key"], fc["expired"], date.fromisoformat(fc["expiry"])))
    # R2 first (this day + 6 days of look-back). If R2 does not have this day yet (today, or a day the
    # GitHub job has not stored), ask Upstox only for strikes near the index: all 200+ contracts at once
    # would hit Upstox's rate limit and leave the whole chain on the previous day's prices.
    D.fill_from_store(D.missing(items, d), d)

    idx, idx_prev = _minute_series(D.series([idx_key], look, day1).get(idx_key, []), day0)
    vals = [v for v in idx if v is not None]
    strikes = sorted({c["strike"] for c in contracts})
    step = min((b - a for a, b in zip(strikes, strikes[1:]) if b > a), default=50)
    band = [(c["key"], expired, exp_d) for c in contracts
            if vals and min(vals) - 20 * step <= c["strike"] <= max(vals) + 20 * step]
    todo = D.missing(band + ([items[-1]] if fc else []), d)
    if todo and not expired:  # expired expiries come only from R2 (the GitHub jobs store them)
        D.ensure(todo, d, best_effort=True)

    ser = D.series([idx_key, D.VIX_KEY] + [i[0] for i in items], look, day1)
    # complete = closed day, full index minutes, and every strike within 20 strikes of the day's range stored
    # (far strikes outside the downloaded band are never traded enough to matter and are not required)
    complete = D.day_closed(d) and len(vals) >= 370 and bool(band) and not D.missing(band, d)
    vix, vix_prev = _minute_series(ser.get(D.VIX_KEY, []), day0)
    if not any(v is not None for v in idx):
        raise LookupError(f"No index data for {ds}")
    fut = None
    if fc:
        fcl, fprev = _minute_series(ser.get(fc["key"], []), day0)
        if any(v is not None for v in fcl) or fprev:
            fut = {"expiry": fc["expiry"], "c": fcl, "prev": fprev}
    ks = []
    for c in sorted(contracts, key=lambda c: (c["strike"], c["type"])):
        rows = ser.get(c["key"], [])
        prev = None
        mins, cl, oi = [], [], []
        for r in rows:
            if r[0] < day0:
                prev = [r[4], r[5], r[0]]
            elif r[0] <= day1:
                mins.append((r[0] - day0) // 60)
                cl.append(r[4])
                oi.append(r[5])
        ks.append([c["strike"], c["type"], prev, mins, cl, oi])
    # last minute of the session = last F&O trade (index stops at 15:29 but options trade on), at least 15:29
    end = max([374] + [k[3][-1] for k in ks if k[3]] + ([max(i for i, v in enumerate(fut["c"]) if v is not None)] if fut and any(v is not None for v in fut["c"]) else []))
    lot = contracts[0]["lot"] if contracts else 1
    return {
        "v": VERSION, "und": und, "day": ds, "expiry": expiry, "expiries": exps, "t0": day0, "lot": lot,
        "end": end, "idx": idx, "idxPrev": idx_prev, "vix": vix, "vixPrev": vix_prev, "fut": fut, "k": ks,
        "complete": complete,
    }, complete


def get_bytes(und: str, d: date, expiry: str | None = None) -> tuple[bytes, bool, str]:
    """gzip JSON day file: from R2 if prepared, else built now (and saved to R2 when complete)."""
    ds = d.isoformat()
    expiry = expiry or nearest_expiry(und, ds)
    st = get_store()
    if st and expiry:
        data = st.get(path(und, ds, expiry))
        if data:
            return data, True, expiry
    obj, complete = build(und, d, expiry)
    data = pack_json(obj)
    if st and complete:
        try:
            st.put(path(und, ds, obj["expiry"]), data)
        except Exception:  # noqa: BLE001
            pass
    return data, complete, obj["expiry"]


def settle(und: str, expiry: str) -> float | None:
    """Index value at 15:30 on expiry day (expired option legs settle at intrinsic value)."""
    ed = date.fromisoformat(expiry)
    key = D.INDICES[und]["key"]
    D.ensure([(key, False, None)], ed)
    v = D.last_values([key], D.ist_ts(ed, 15, 30), D.ist_ts(ed, 9, 15)).get(key)
    return v[0] if v else None


def prebuild(days_back: int | None = None, force: bool = False) -> None:
    """Build and upload day files (nearest + next expiry) for every trading day (GitHub job)."""
    st = get_store()
    if not st:
        raise SystemExit("R2 not configured")
    existing: set[str] = set()
    pag = st.s3.get_paginator("list_objects_v2")
    for page in pag.paginate(Bucket=st.bucket, Prefix="day/"):
        existing |= {o["Key"] for o in page.get("Contents", [])}
    for und in ("NIFTY", "BANKNIFTY"):
        days = [x for x in D.trading_days(und) if x >= "2024-10-01" and D.day_closed(date.fromisoformat(x))]
        if days_back:
            days = days[-days_back:]
        done = skipped = 0
        for ds in reversed(days):
            exps = [e for e in D.all_expiries(und) if e >= ds][:2]
            for e in exps:
                if not force and path(und, ds, e) in existing:
                    continue
                try:
                    obj, complete = build(und, date.fromisoformat(ds), e)
                    if complete:
                        st.put(path(und, ds, e), pack_json(obj))
                        done += 1
                    else:
                        skipped += 1
                except Exception as ex:  # noqa: BLE001
                    skipped += 1
                    print(f"{und} {ds} {e}: {ex}", flush=True)
            D._blob_cache.clear() if hasattr(D, "_blob_cache") else None
        print(f"{und}: {done} day files uploaded, {skipped} skipped (incomplete data)", flush=True)


if __name__ == "__main__":
    # python -m backend.dayfile [days_back]
    prebuild(int(sys.argv[1]) if len(sys.argv) > 1 else None)
