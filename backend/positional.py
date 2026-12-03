"""Positional (multi-day) option strategies with delta-based strikes, e.g. the "No-Adjustment Batman".

Rules (all explicit so a trade can be checked by hand):
  * Entry: the first trading day whose days-to-expiry (calendar days to the chosen monthly expiry) is
    inside [dteMin, dteMax], at the entry time. One trade per expiry cycle.
  * Strikes: for every leg the OTM strike whose |delta| is closest to the leg's target delta.
    Delta = Black-76 with the synthetic forward (put-call parity near ATM) and each strike's own IV
    from its last traded price at the entry minute (r = 0). Only strikes that traded on the entry day.
    A SELL leg is always further OTM than the BUY leg of the same wing (moved one strike out if needed).
  * Optional calibration: keeps the BUY strikes and moves both SELL strikes together (same number of
    strikes) until the centre profit at expiry (= net credit) / margin is inside the target band.
  * Fills: the option's 1-min close at the entry minute.
  * Management (no adjustments): every minute until exit, MTM = sum(sign x qty x (last price - entry)).
    TP / SL / trailing SL in % of entry margin, Rs, or % of the centre profit (net credit).
    Exit at the minute's last prices. Otherwise exit N days before expiry (or on expiry day) at the exit time.
  * Margin: SPAN + exposure model calibrated to Upstox (same as the simulator), at entry.
"""
from __future__ import annotations

import bisect
import math
from datetime import date, datetime, timedelta

from . import data as D
from .backtest import entry_margin
from .pricing import greeks, iv as _iv, price as _price

YEAR = 365 * 86400


def _fmt(ts: int) -> str:
    return datetime.fromtimestamp(ts, D.IST).strftime("%Y-%m-%d %H:%M")


def monthly_expiries(und: str) -> list[str]:
    allx = D.all_expiries(und)
    return [e for e in allx if not any(x[:7] == e[:7] and x > e for x in allx)]


def _index_minutes(und: str, d: date) -> list[tuple]:
    key = D.INDICES[und]["key"]
    D.ensure([(key, False, None)], d)
    return D.series([key], D.ist_ts(d, 9, 15), D.ist_ts(d, 15, 29))[key]


def _last(rows: list[tuple], ts: int):
    i = bisect.bisect_right(rows, (ts, math.inf)) - 1
    return rows[i] if i >= 0 else None


def _load(items: list[tuple], days: list[date]) -> None:
    """Make option data for these days available locally. With R2: all day bundles fetched in parallel,
    R2 only (never waits on Upstox; missing data is reported, the GitHub jobs fill it). Without R2: Upstox."""
    if not items or not days:
        return
    if D.get_store():
        from concurrent.futures import ThreadPoolExecutor
        todo = [d for d in days if D.missing(items[:3], d)]
        with ThreadPoolExecutor(12) as ex:
            list(ex.map(lambda d: D.fill_from_store(items, d), todo))
    else:
        for d in days:
            D.ensure(items, d, best_effort=True)


def _prefetch_range(und: str, tdays: list[str], months: list[str], start: str, end: str, dmin: int, hold_days) -> None:
    """Fetch every R2 file the date range needs (index months + option day bundles for the entry and
    holding days) in ONE parallel batch, instead of day by day."""
    if not D.get_store():
        return
    key = D.INDICES[und]["key"]
    jobs, cons_of = [], {}
    days = [x for x in tdays if start <= x <= end and D.day_closed(date.fromisoformat(x))]
    for i, x in enumerate(days):
        dx = date.fromisoformat(x)
        jobs.append(([(key, False, None)], dx))
        e = next((m for m in months if (date.fromisoformat(m) - dx).days >= dmin), None)
        if not e:
            continue
        if e not in cons_of:
            try:
                cons_of[e] = D.option_contracts(und, e)[:1]
            except Exception:  # noqa: BLE001
                cons_of[e] = []
        if not cons_of[e]:
            continue
        item = [(cons_of[e][0]["key"], D.is_expired(und, e), date.fromisoformat(e))]
        j = tdays.index(x)
        for h in tdays[j:j + (hold_days or 1)]:
            if h <= e and D.day_closed(date.fromisoformat(h)):
                jobs.append((item, date.fromisoformat(h)))
    D.fill_many(jobs)


def _forward(quotes: dict, spot: float) -> float:
    """quotes: {(strike, type): (price, trade_ts)} -> synthetic forward (median of up to 3 parities)."""
    strikes = sorted({k for k, _ in quotes})
    near = sorted(strikes, key=lambda k: abs(k - spot))[:12]
    fw = []
    for k in near:
        ce, pe = quotes.get((k, "CE")), quotes.get((k, "PE"))
        if ce and pe and abs(ce[1] - pe[1]) <= 600:
            fw.append(k + ce[0] - pe[0])
        if len(fw) == 3:
            break
    return sorted(fw)[len(fw) // 2] if fw else spot


def run(s: dict, start: str, end: str) -> dict:
    und = s.get("index", "NIFTY")
    ent = s.get("entry") or {}
    dmin, dmax = int(ent.get("dteMin", 30)), int(ent.get("dteMax", 40))
    eh, em = (int(x) for x in ent.get("time", "09:30").split(":"))
    legs_cfg = s.get("legs") or []
    lots = max(1, int(s.get("lots", 1) or 1))
    cal = s.get("calibrate") or {}
    ex = s.get("exit") or {}
    tp, sl, trail = ex.get("tp") or {}, ex.get("sl") or {}, ex.get("trail") or {}
    days_before = int(ex.get("daysBefore", 0) or 0)
    xh, xm = (int(x) for x in ex.get("time", "15:15").split(":"))
    tdays = D.trading_days(und)
    trades, warnings, days_out = [], [], []
    hold = s.get("hold", "daily")
    if hold in ("daily", "intraday"):
        # a new trade every trading day; each one is held up to holdDays trading days (1 = closed the same day)
        hold_days = 1 if hold == "intraday" else max(0, int(ex.get("holdDays", 1) or 0)) or None
        max_open = max(0, int(ent.get("maxOpen", 0) or 0))
        open_until = list((s.get("_state") or {}).get("openUntil", []))  # exit times of trades still open
        months = monthly_expiries(und)
        _prefetch_range(und, tdays, months, start, end, dmin, hold_days)
        for x in tdays:
            if not (start <= x <= end) or not D.day_closed(date.fromisoformat(x)) or date.fromisoformat(x).weekday() > 4:
                continue  # weekends = special (Muhurat) sessions are skipped
            # every day: the nearest monthly expiry with at least dteMin days left (dteMax is not a limit here,
            # otherwise most days of the month would have no expiry inside a 30-40 day window)
            e = next((m for m in months if (date.fromisoformat(m) - date.fromisoformat(x)).days >= dmin), None)
            if not e:
                continue
            ets = D.ist_ts(date.fromisoformat(x), eh, em)
            open_until = [u for u in open_until if u > ets]
            if max_open and len(open_until) >= max_open:
                days_out.append({"date": x, "pnl": 0, "trades": 0, "skipped": 0, "signals": 1})
                continue
            try:
                t = _trade(und, e, date.fromisoformat(e), date.fromisoformat(x), (eh, em), legs_cfg, lots, cal, tp, sl, trail,
                           0 if hold_days else days_before, (xh, xm), tdays, warnings, hold_days=hold_days)
            except Exception as err:  # noqa: BLE001
                warnings.append(f"{x} ({e}): skipped ({err})")
                days_out.append({"date": x, "pnl": 0, "trades": 0, "skipped": 1, "signals": 1})
                continue
            trades.append(t)
            open_until.append(t["exitTs"] if not t.get("open") else 10 ** 12)
            days_out.append({"date": t["exitDate"], "pnl": t["pnl"], "trades": 1, "signals": 1, "skipped": 0})
        return {"trades": trades, "days": sorted(days_out, key=lambda r: r["date"]), "warnings": warnings[:200],
                "state": {"openUntil": open_until}}

    for e in monthly_expiries(und):
        ed = date.fromisoformat(e)
        # first trading day of this cycle inside the DTE window, and inside [start, end]
        cands = [x for x in tdays if dmin <= (ed - date.fromisoformat(x)).days <= dmax and date.fromisoformat(x).weekday() < 5]
        if not cands:
            continue
        x0 = cands[0]
        if not (start <= x0 <= end) or not D.day_closed(date.fromisoformat(x0)):
            continue
        d0 = date.fromisoformat(x0)
        try:
            t = _trade(und, e, ed, d0, (eh, em), legs_cfg, lots, cal, tp, sl, trail, days_before, (xh, xm), tdays, warnings)
        except Exception as err:  # noqa: BLE001
            warnings.append(f"{x0} ({e}): skipped ({err})")
            days_out.append({"date": x0, "pnl": 0, "trades": 0, "skipped": 1, "signals": 1})
            continue
        if t:
            trades.append(t)
            days_out.append({"date": t["exitDate"], "pnl": t["pnl"], "trades": 1, "signals": 1, "skipped": 0})
    return {"trades": trades, "days": sorted(days_out, key=lambda r: r["date"]), "warnings": warnings[:200]}


def _select(und, e, ed, d0, entry_hm, legs_cfg, lots, cal, fixed=None, upstox=False):
    """Entry snapshot + legs. fixed = [{side, type, strike, lots}] uses those strikes as given.
    upstox=True: data missing in R2 is downloaded from Upstox (single-day setup on the website)."""
    ts = D.ist_ts(d0, *entry_hm)
    day0 = D.ist_ts(d0, 9, 15)
    idx = _index_minutes(und, d0)
    sp_row = _last(idx, ts)
    if not sp_row:
        raise ValueError("no index data at entry")
    spot = sp_row[4]
    cons = D.option_contracts(und, e)
    if not cons:
        raise ValueError("no contracts")
    expired = D.is_expired(und, e)
    strikes = sorted({c["strike"] for c in cons})
    step = min((b - a for a, b in zip(strikes, strikes[1:]) if b > a), default=50)
    band = [c for c in cons if abs(c["strike"] - spot) <= 0.12 * spot]
    if upstox:
        D.ensure([(c["key"], expired, ed) for c in band if abs(c["strike"] - spot) <= 0.07 * spot], d0, best_effort=True)  # ±7%: covers 10-30 delta up to ~60 days
    else:
        _load([(c["key"], expired, ed) for c in band], [d0])
    ser = D.series([c["key"] for c in band], day0, ts)
    quotes, key_of, lot = {}, {}, cons[0]["lot"]
    for c in band:
        key_of[(c["strike"], c["type"])] = c["key"]
        r = _last(ser.get(c["key"], []), ts)
        if r:  # traded on the entry day, at or before the entry minute
            quotes[(c["strike"], c["type"])] = (r[4], r[0])
    if len(quotes) < 10:
        raise ValueError(f"Prices for the {e} expiry on {d0} are not downloaded yet. Pick an expiry marked ✓ (data ready).")
    F = _forward(quotes, spot)
    T = max(D.ist_ts(ed, 15, 30) - ts, 300) / YEAR

    def delta_of(k, typ):
        q = quotes.get((k, typ))
        if not q:
            return None
        v = _iv(q[0], F, k, T, typ)
        return None if v is None else greeks(F, k, T, v, typ)["delta"]

    def pick(typ, target):
        otm = [k for k in strikes if (k > F if typ == "CE" else k < F) and (k, typ) in quotes]
        best = None
        for k in otm:
            dl = delta_of(k, typ)
            if dl is None:
                continue
            err = abs(abs(dl) - target)
            if best is None or err < best[1]:
                best = (k, err, dl)
        return best

    def beyond(typ, k, n):
        """n-th strike further OTM than k that has a real price (far months: often only every 100/500 trades)."""
        far = [x for x in strikes if (x < k if typ == "PE" else x > k) and (x, typ) in quotes]
        far.sort(reverse=(typ == "PE"))
        return far[n - 1] if len(far) >= n else None

    chosen = []
    for lc in ([] if fixed else legs_cfg):
        typ, side = lc.get("type", "PE"), lc.get("side", "SELL")
        b = pick(typ, float(lc.get("delta", 16)) / 100)
        if not b:
            raise ValueError(f"no {typ} strike near {lc.get('delta')} delta")
        chosen.append({"type": typ, "side": side, "ratio": int(lc.get("lots", 1) or 1), "strike": b[0], "tdelta": lc.get("delta")})
    # a SELL leg must be further OTM than the BUY leg of the same type
    for typ in ("PE", "CE"):
        buys = [c["strike"] for c in chosen if c["type"] == typ and c["side"] == "BUY"]
        for c in chosen:
            if c["type"] == typ and c["side"] == "SELL" and buys:
                b = buys[0]
                if (typ == "PE" and c["strike"] >= b) or (typ == "CE" and c["strike"] <= b):
                    c["strike"] = beyond(typ, b, 1) or (b - step if typ == "PE" else b + step)

    def build(ch):
        out = []
        for c in ch:
            q = quotes.get((c["strike"], c["type"]))
            if not q:
                return None
            out.append({"opt": c["type"], "strike": c["strike"], "expiry": e, "side": c["side"], "key": key_of[(c["strike"], c["type"])],
                        "qty": c["ratio"] * lots * lot, "entry": q[0], "tdelta": c["tdelta"]})
        return out

    def credit_of(ls):
        return sum((1 if l["side"] == "SELL" else -1) * l["qty"] * l["entry"] for l in ls)

    if fixed:
        chosen = [{"type": f["type"], "side": f["side"], "ratio": int(f.get("lots", 1) or 1), "strike": float(f["strike"]), "tdelta": f.get("delta")}
                  for f in fixed]
        for c in chosen:
            if (c["strike"], c["type"]) not in quotes:
                raise ValueError(f"{c['strike']:g} {c['type']} did not trade on {d0} before {entry_hm[0]:02d}:{entry_hm[1]:02d}")
    legs = build(chosen)
    if not legs:
        bad = next(c for c in chosen if (c["strike"], c["type"]) not in quotes)
        raise ValueError(f"no price data: no {bad['type']} strike beyond {bad['strike']:g} traded by "
                         f"{entry_hm[0]:02d}:{entry_hm[1]:02d} in the stored data, so the far leg cannot be filled")
    calib_note = ""
    if cal.get("on") and not fixed:
        lo_pct, hi_pct = float(cal.get("minPct", 3.5)), float(cal.get("maxPct", 4.0))
        best = None
        for n in range(1, 21):  # SELL strikes n strikes beyond their BUY strike, both wings
            ch2 = []
            for c in chosen:
                c2 = dict(c)
                if c["side"] == "SELL":
                    bk = next((x["strike"] for x in chosen if x["type"] == c["type"] and x["side"] == "BUY"), None)
                    if bk is not None:
                        c2["strike"] = beyond(c["type"], bk, n) or (bk - n * step if c["type"] == "PE" else bk + n * step)
                ch2.append(c2)
            ls = build(ch2)
            if not ls:
                continue
            m = entry_margin(ls, spot, ts)["margin"]
            pct = 100 * credit_of(ls) / m if m else 0
            score = 0 if lo_pct <= pct <= hi_pct else min(abs(pct - lo_pct), abs(pct - hi_pct))
            score += abs(pct - (lo_pct + hi_pct) / 2) / 1000
            if best is None or score < best[0]:
                best = (score, ls, pct, n)
        if best:
            legs = best[1]
            calib_note = f"calibrated: SELL {best[3]} traded strike(s) beyond BUY, centre profit {best[2]:.2f}% of margin"
    mg = entry_margin(legs, spot, ts)
    margin = mg["margin"]
    credit = credit_of(legs)

    # entry profile (per leg IV + Greeks, net Greeks in Rs)
    net = {"delta": 0.0, "gamma": 0.0, "theta": 0.0, "vega": 0.0}
    for l in legs:
        v = _iv(l["entry"], F, l["strike"], T, l["opt"]) or 0.0
        g = greeks(F, l["strike"], T, v, l["opt"])
        sign = 1 if l["side"] == "BUY" else -1
        l.update({"iv": v, "delta": g["delta"]})
        for k in net:
            net[k] += sign * l["qty"] * g[k]
    chain = []
    for k in strikes:
        row = {"strike": k}
        for typ in ("CE", "PE"):
            q = quotes.get((k, typ))
            if q:
                v = _iv(q[0], F, k, T, typ)
                row[typ] = {"ltp": q[0], "delta": round(greeks(F, k, T, v, typ)["delta"], 3) if v else None, "age": ts - q[1]}
        if len(row) > 1:
            chain.append(row)
    return {"ts": ts, "spot": spot, "F": F, "T": T, "legs": legs, "margin": margin, "credit": credit, "mg": mg, "net": net,
            "lot": lot, "expired": expired, "calib_note": calib_note, "chain": chain, "step": step}


def _trade(und, e, ed, d0, entry_hm, legs_cfg, lots, cal, tp, sl, trail, days_before, exit_hm, tdays, warnings,
           hold_days=None, fixed=None, upstox=False, minute_path=False):
    sel = _select(und, e, ed, d0, entry_hm, legs_cfg, lots, cal, fixed, upstox)
    ts, spot, F, T, legs, margin, credit = (sel[k] for k in ("ts", "spot", "F", "T", "legs", "margin", "credit"))
    mg, net, lot, expired, calib_note = (sel[k] for k in ("mg", "net", "lot", "expired", "calib_note"))

    def limit(cfg, default_pct):
        mode, val = cfg.get("mode", "pct_margin"), float(cfg.get("value", default_pct) or 0)
        if not cfg.get("on", True) or val <= 0:
            return None
        return val / 100 * margin if mode == "pct_margin" else val / 100 * credit if mode == "pct_credit" else val
    tp_amt, sl_amt = limit(tp, 4), limit(sl, 4)
    tr_on = bool(trail.get("on"))
    tr_act = limit({**trail, "value": trail.get("activate", 2)}, 2) if tr_on else None
    tr_gap = limit({**trail, "value": trail.get("gap", 1)}, 1) if tr_on else None

    # last day: N trading days before expiry (or expiry day)
    life = [x for x in tdays if d0.isoformat() <= x <= e]
    if not life:
        raise ValueError("no trading days to expiry")
    if hold_days:
        life = life[:hold_days]
        last_day = life[-1]
    else:
        last_day = life[max(0, len(life) - 1 - days_before)]
    held = [date.fromisoformat(x) for x in life if x <= last_day and D.day_closed(date.fromisoformat(x))]
    if upstox:
        for dx in held:
            D.ensure([(l["key"], expired, ed) for l in legs], dx, best_effort=True)
    else:
        _load([(l["key"], expired, ed) for l in legs], held)
    mpath = []
    peak, low, exit_info, path, still_open = 0.0, 0.0, None, [], False
    rows_by_key = {}
    for x in life:
        if x > last_day:
            break
        dx = date.fromisoformat(x)
        if not D.day_closed(dx):
            warnings.append(f"{e}: position still open (data ends {x})")
            break
        a, b = D.ist_ts(dx, 9, 15), D.ist_ts(dx, 15, 29)
        ser = D.series([l["key"] for l in legs], a - 6 * 86400, b)
        for l in legs:
            rows_by_key[l["key"]] = ser.get(l["key"], [])
        t_end = D.ist_ts(dx, *exit_hm) if x == last_day else b
        t = ts + 60 if x == d0.isoformat() else a
        day_close = None
        while t <= t_end:
            prices = []
            for l in legs:
                r = _last(rows_by_key[l["key"]], t)
                prices.append(r[4] if r else l["entry"])
            mtm = sum((1 if l["side"] == "BUY" else -1) * l["qty"] * (p - l["entry"]) for l, p in zip(legs, prices))
            peak, low = max(peak, mtm), min(low, mtm)
            if minute_path:
                mpath.append([_fmt(t + 60)[5:16], round(mtm, 2)])
            day_close = (t, mtm, prices)
            reason = None
            if tp_amt is not None and mtm >= tp_amt:
                reason = f"target {tp.get('value')}{'%' if tp.get('mode', 'pct_margin') != 'amount' else ' Rs'}"
            elif sl_amt is not None and mtm <= -sl_amt:
                reason = f"stop-loss {sl.get('value')}{'%' if sl.get('mode', 'pct_margin') != 'amount' else ' Rs'}"
            elif tr_on and tr_act is not None and peak >= tr_act and mtm <= peak - tr_gap:
                reason = f"trailing SL (peak {peak:,.0f})"
            if reason:
                exit_info = (t, prices, reason, mtm)
                break
            t += 60
        if day_close:
            path.append([x, round(day_close[1], 2)])
        if exit_info:
            break
    if not exit_info:
        if not day_close:
            raise ValueError("no prices after entry")
        t_last, mtm, prices = day_close
        data_ended = (len(life) < hold_days and life[-1] < e) if hold_days else life[-1] < e
        if data_ended or not D.day_closed(date.fromisoformat(last_day)):  # no later data yet
            exit_info = (t_last, prices, f"still open – valued at {_fmt(t_last + 60)[:16]} (expiry {e})", mtm)
            still_open = True
        elif hold_days:
            exit_info = (t_last, prices, f"square-off {exit_hm[0]:02d}:{exit_hm[1]:02d}" if hold_days == 1
                         else f"held {hold_days} days – square-off {exit_hm[0]:02d}:{exit_hm[1]:02d}", mtm)
        else:
            exit_info = (t_last, prices, "expiry day exit" if last_day == e else f"time exit ({days_before} day(s) before expiry)", mtm)
    t_x, prices, reason, mtm = exit_info
    xs = _last(_index_minutes(und, datetime.fromtimestamp(t_x, D.IST).date()), t_x)
    for l, p in zip(legs, prices):
        l["exit"] = p
        l["pnl"] = round((1 if l["side"] == "BUY" else -1) * l["qty"] * (p - l["entry"]), 2)
    pnl = round(sum(l["pnl"] for l in legs), 2)
    out_legs = [{k: l[k] for k in ("opt", "strike", "expiry", "side", "qty", "entry", "exit", "pnl", "iv", "delta", "tdelta")} for l in legs]
    return {
        "date": d0.isoformat(), "exitDate": _fmt(t_x)[:10], "side": "positional",
        "entryTime": _fmt(ts + 60)[11:], "exitTime": _fmt(t_x + 60)[11:], "entrySpot": round(spot, 2),
        "exitSpot": round(xs[4], 2) if xs else None, "expiry": e, "dte": (ed - d0).days,
        "daysHeld": len([x for x in life if x <= _fmt(t_x)[:10]]),
        "entryReason": f"{(ed - d0).days} days to expiry" + (f"; {calib_note}" if calib_note else ""),
        "exitReason": reason, "pnl": pnl, "open": still_open, "entryTs": ts, "exitTs": t_x, "margin": margin, "credit": round(credit, 2),
        "creditPct": round(100 * credit / margin, 2) if margin else None,
        "tp": round(tp_amt, 2) if tp_amt else None, "sl": round(sl_amt, 2) if sl_amt else None,
        "maxMtm": round(peak, 2), "minMtm": round(low, 2), "path": path, "minutes": mpath,
        "profile": {"F": F, "T": T, "spot": spot, "lot": lot, "net": {k: round(v, 2) for k, v in net.items()}},
        "legs": out_legs, "premiumPaid": mg["premiumPaid"], "premiumReceived": mg["premiumReceived"],
    }


# ---------------------------------------------------------------- single trade (website: date -> expiry -> legs -> backtest)
def expiries_for(und: str, day: str, min_dte: int = 0, max_dte: int = 40) -> list[dict]:
    """Expiries >= min_dte days away; ready = that day's option prices for the expiry are stored (R2)."""
    from concurrent.futures import ThreadPoolExecutor
    d = date.fromisoformat(day)
    monthly = set(monthly_expiries(und))
    out = [{"expiry": e, "dte": (date.fromisoformat(e) - d).days, "monthly": e in monthly}
           for e in D.all_expiries(und) if min_dte <= (date.fromisoformat(e) - d).days <= max_dte][:12]
    st = D.get_store()
    if st:
        with ThreadPoolExecutor(10) as ex:
            # a day bundle with real trades for a full chain is tens of KB; tiny files = a few contracts only
            ok = list(ex.map(lambda o: st.size(f"opt/{und}/{o['expiry']}/{day}.bin") > 20000, out))
        for o, r in zip(out, ok):
            o["ready"] = r
    else:
        d0, d1 = D.ist_ts(d, 9, 15), D.ist_ts(d, 15, 29)
        for o in out:
            cons = D.option_contracts(und, o["expiry"])
            ser = D.series([c["key"] for c in cons], d0, d1) if cons else {}
            o["ready"] = sum(1 for v in ser.values() if v) >= 20  # at least 20 contracts traded that day
    return out


def setup(und: str, day: str, time_s: str, expiry: str, legs_cfg: list[dict], lots: int = 1, fixed=None, upstox=False) -> dict:
    hm = tuple(int(x) for x in time_s.split(":"))
    sel = _select(und, expiry, date.fromisoformat(expiry), date.fromisoformat(day), hm, legs_cfg, lots, {}, fixed, upstox=upstox)
    legs = [{k: l[k] for k in ("opt", "strike", "side", "qty", "entry", "iv", "delta", "tdelta")} for l in sel["legs"]]
    return {"spot": sel["spot"], "F": sel["F"], "T": sel["T"], "lot": sel["lot"], "margin": sel["margin"],
            "credit": round(sel["credit"], 2), "net": {k: round(v, 2) for k, v in sel["net"].items()}, "legs": legs,
            "chain": sel["chain"], "step": sel["step"], "entryTime": _fmt(sel["ts"] + 60)[11:]}


def single(und: str, day: str, time_s: str, expiry: str, legs: list[dict], lots: int, ex: dict) -> dict:
    hm = tuple(int(x) for x in time_s.split(":"))
    xh, xm = (int(x) for x in ex.get("time", "15:00").split(":"))
    tdays = D.trading_days(und)
    hold = max(1, int(ex.get("holdDays", 1) or 1))
    warnings: list[str] = []
    t = _trade(und, expiry, date.fromisoformat(expiry), date.fromisoformat(day), hm, [], lots, {}, ex.get("tp") or {},
               ex.get("sl") or {}, ex.get("trail") or {}, 0, (xh, xm), tdays, warnings, hold_days=hold,
               fixed=legs, upstox=bool(ex.get("upstox")), minute_path=True)
    t["warnings"] = warnings
    return t
