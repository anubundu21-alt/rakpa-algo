"""Strategy backtester: indicator- or time-based option strategies on NIFTY / BANKNIFTY.

Data used (all real, from R2 / Upstox 1-minute candles):
  * signals  : index (spot) 1-min OHLC, aggregated to the chosen interval (optionally Heikin Ashi)
  * prices   : option 1-min close of the exact contract (strike + expiry) on that date
  * contracts: the contract list that existed for that expiry (real strikes, real lot size)

Execution rules (kept simple and explicit so results can be checked by hand):
  * a signal is evaluated when an interval candle closes; orders fill at the option's close of that
    candle's last minute (the price at the moment the candle closes)
  * SL / TP are checked every minute on the option's 1-min close (intraday OHLC is not stored for
    options, so an intra-minute spike that reverses within the minute is not seen)
  * all positions are squared off at the square-off time (MIS / intraday)
  * optional trend stop (Turtle style): stop = max(entry - k x daily ATR, lowest low of the last N days),
    checked on every 1-min close of the index; with "carry" the trend is re-entered next morning while
    the index is still above the stop. Daily levels use exchange daily candles of completed days only.
"""
from __future__ import annotations

import bisect
import math
from datetime import date, datetime, timedelta

from . import data as D
from . import indicators as IND
from .pricing import greeks as _greeks, iv as _iv, price as _price

INTERVALS = {"1m": 1, "3m": 3, "5m": 5, "10m": 10, "15m": 15, "30m": 30, "1h": 60}
WEEKDAYS = ["MON", "TUE", "WED", "THU", "FRI"]


# ---------------------------------------------------------------- helpers
def hm(s: str) -> int:
    h, m = s.split(":")[:2]
    return int(h) * 60 + int(m)


def mins_of(ts: int) -> int:
    t = datetime.fromtimestamp(ts, D.IST)
    return t.hour * 60 + t.minute


def fmt(ts: int) -> str:
    return datetime.fromtimestamp(ts, D.IST).strftime("%Y-%m-%d %H:%M")


# ---------------------------------------------------------------- candles
def index_minutes(und: str, d: date) -> list[tuple]:
    """1-min (ts, o, h, l, c) for the index on trading day d (09:15-15:29)."""
    key = D.INDICES[und]["key"]
    D.ensure([(key, False, None)], d)
    rows = D.series([key], D.ist_ts(d, 9, 15), D.ist_ts(d, 15, 29))[key]
    return [(r[0], r[1], r[2], r[3], r[4]) for r in rows]


def aggregate(minutes: list[tuple], n: int) -> list[dict]:
    """Group 1-min bars into n-minute bars aligned to 09:15. Each bar knows its last minute's ts."""
    out: list[dict] = []
    for ts, o, h, l, c in minutes:
        day = datetime.fromtimestamp(ts, D.IST).date().isoformat()
        slot = (mins_of(ts) - (9 * 60 + 15)) // n
        if out and out[-1]["slot"] == slot and out[-1]["day"] == day:
            b = out[-1]
            b["h"], b["l"], b["c"], b["end"] = max(b["h"], h), min(b["l"], l), c, ts
        else:
            out.append({"slot": slot, "day": day, "start": ts, "end": ts, "o": o, "h": h, "l": l, "c": c})
    return out


def heikin_ashi(bars: list[dict]) -> list[dict]:
    out = []
    for i, b in enumerate(bars):
        c = (b["o"] + b["h"] + b["l"] + b["c"]) / 4
        o = (b["o"] + b["c"]) / 2 if i == 0 else (out[-1]["o"] + out[-1]["c"]) / 2
        out.append({**b, "o": o, "c": c, "h": max(b["h"], o, c), "l": min(b["l"], o, c), "ha": True})
    return out


# ---------------------------------------------------------------- indicators (TradingView conventions)
def ema(vals: list[float], n: int) -> list[float | None]:
    out, k, prev = [], 2 / (n + 1), None
    for i, v in enumerate(vals):
        if i + 1 < n:
            out.append(None)
            continue
        prev = sum(vals[i + 1 - n:i + 1]) / n if prev is None else v * k + prev * (1 - k)
        out.append(prev)
    return out


def sma(vals: list[float], n: int) -> list[float | None]:
    return [None if i + 1 < n else sum(vals[i + 1 - n:i + 1]) / n for i in range(len(vals))]


def rma(vals: list[float], n: int) -> list[float | None]:
    out, prev = [], None
    for i, v in enumerate(vals):
        if i + 1 < n:
            out.append(None)
            continue
        prev = sum(vals[i + 1 - n:i + 1]) / n if prev is None else (prev * (n - 1) + v) / n
        out.append(prev)
    return out


def rsi(closes: list[float], n: int) -> list[float | None]:
    gains = [0.0] + [max(closes[i] - closes[i - 1], 0) for i in range(1, len(closes))]
    losses = [0.0] + [max(closes[i - 1] - closes[i], 0) for i in range(1, len(closes))]
    ag, al = rma(gains[1:], n), rma(losses[1:], n)
    out = [None]
    for g, l in zip(ag, al):
        out.append(None if g is None else (100.0 if l == 0 else 100 - 100 / (1 + g / l)))
    return out


def supertrend(bars: list[dict], period: int, mult: float) -> list[float | None]:
    """ta.supertrend: ATR (RMA) on true range, hl2 bands, final-band ratchet."""
    tr = []
    for i, b in enumerate(bars):
        pc = bars[i - 1]["c"] if i else b["c"]
        tr.append(max(b["h"] - b["l"], abs(b["h"] - pc), abs(b["l"] - pc)))
    atr = rma(tr, period)
    out: list[float | None] = []
    fu = fl = None
    trend = 1
    for i, b in enumerate(bars):
        if atr[i] is None:
            out.append(None)
            continue
        mid = (b["h"] + b["l"]) / 2
        bu, bl = mid + mult * atr[i], mid - mult * atr[i]
        pc = bars[i - 1]["c"]
        fl = bl if fl is None or bl > fl or pc < fl else fl
        fu = bu if fu is None or bu < fu or pc > fu else fu
        if out and out[-1] is not None:
            if trend == 1 and b["c"] < fl:
                trend = -1
            elif trend == -1 and b["c"] > fu:
                trend = 1
        else:
            trend = 1 if b["c"] >= mid else -1
        out.append(fl if trend == 1 else fu)
    return out


def pivots(prev_day: list[tuple]) -> dict[str, float]:
    h = max(r[2] for r in prev_day)
    l = min(r[3] for r in prev_day)
    c = prev_day[-1][4]
    pp = (h + l + c) / 3
    return {"PP": pp, "R1": 2 * pp - l, "S1": 2 * pp - h, "R2": pp + (h - l), "S2": pp - (h - l),
            "R3": h + 2 * (pp - l), "S3": l - 2 * (h - pp), "PDH": h, "PDL": l, "PDC": c}


def resample(bars: list[dict], n: int, tf: int) -> tuple[list[dict], list[int]]:
    """Group n-minute bars into tf-minute bars (same 09:15 alignment); owner[i] = group of bar i."""
    groups: list[dict] = []
    owner: list[int] = []
    for b in bars:
        key = (b["day"], (b["slot"] * n) // tf)
        if groups and groups[-1]["key"] == key:
            g = groups[-1]
            g["h"], g["l"], g["c"], g["end"] = max(g["h"], b["h"]), min(g["l"], b["l"]), b["c"], b["end"]
        else:
            groups.append({"key": key, "day": b["day"], "start": b["start"], "o": b["o"], "h": b["h"], "l": b["l"], "c": b["c"], "end": b["end"]})
        owner.append(len(groups) - 1)
    return groups, owner


def on_higher_tf(bars: list[dict], n: int, tf: int, fn) -> list[float | None]:
    """Indicator on tf-minute candles, mapped to each n-minute bar using only tf candles already closed."""
    groups, owner = resample(bars, n, tf)
    vals = fn(groups)
    out = []
    for i, g in enumerate(owner):
        closed = i + 1 == len(owner) or owner[i + 1] != g  # bar i is the last bar of its tf candle
        out.append(vals[g] if closed else (vals[g - 1] if g > 0 else None))
    return out


class Daily:
    """Daily candles; every value for day x uses only days strictly before x (no look-ahead)."""

    def __init__(self, rows: list[list]):
        self.rows = rows
        self.dates = [r[0] for r in rows]
        self.tr = [rows[0][2] - rows[0][3]] + [
            max(r[2] - r[3], abs(r[2] - p[4]), abs(r[3] - p[4])) for p, r in zip(rows, rows[1:])] if rows else []
        self._atr: dict[int, list] = {}

    def _n(self, x: str) -> int:
        return bisect.bisect_left(self.dates, x)

    def high(self, x: str, n: int) -> float | None:
        i = self._n(x)
        return max(r[2] for r in self.rows[i - n:i]) if i >= n else None

    def low(self, x: str, n: int) -> float | None:
        i = self._n(x)
        return min(r[3] for r in self.rows[i - n:i]) if i >= n else None

    def atr(self, x: str, n: int) -> float | None:
        if n not in self._atr:
            self._atr[n] = rma(self.tr, n)
        i = self._n(x)
        return self._atr[n][i - 1] if i >= 1 else None


def operand_series(op: dict, bars: list[dict], day_piv: list[dict | None], bar_day: list[str] | None = None,
                   daily: Daily | None = None, n: int = 1) -> list[float | None]:
    t = op.get("type", "candle")
    field = {"open": "o", "high": "h", "low": "l", "close": "c"}.get(op.get("field", "close"), "c")
    if t == "number":
        return [float(op.get("value", 0))] * len(bars)
    if t in ("candle", "ema", "sma", "rsi", "supertrend"):
        # per-indicator candles: own interval (tf minutes, only closed candles are used) and own chart type
        ha = op.get("chart") == "heikin" and not (bars and bars[0].get("ha"))

        def calc(bs: list[dict]) -> list[float | None]:
            bs = heikin_ashi(bs) if ha else bs
            if t == "candle":
                return [b[field] for b in bs]
            if t == "ema":
                return ema([b[field] for b in bs], int(op.get("period", 20)))
            if t == "sma":
                return sma([b[field] for b in bs], int(op.get("period", 20)))
            if t == "rsi":
                return rsi([b["c"] for b in bs], int(op.get("period", 14)))
            return supertrend(bs, int(op.get("period", 7)), float(op.get("mult", 3)))
        tf = int(op.get("tf", 0) or 0)
        return on_higher_tf(bars, n, tf, calc) if tf > n else calc(bars)
    if t in IND.TYPES:
        ha = op.get("chart") == "heikin" and not (bars and bars[0].get("ha"))

        def calc2(bs: list[dict]) -> list[float | None]:
            return IND.compute(op, heikin_ashi(bs) if ha else bs)
        tf = int(op.get("tf", 0) or 0)
        return on_higher_tf(bars, n, tf, calc2) if tf > n else calc2(bars)
    if t == "time":  # candle close time as HHMM (e.g. 1015)
        out = []
        for b in bars:
            m = mins_of(b["end"]) + 1
            out.append(float((m // 60) * 100 + m % 60))
        return out
    if t == "dow":  # 1 = Monday … 5 = Friday
        return [float(date.fromisoformat(x).weekday() + 1) for x in bar_day]
    if t == "dte":  # calendar days to the nearest expiry
        und = op.get("_und", "NIFTY")
        exps = D.all_expiries(und)
        memo: dict[str, float | None] = {}
        for x in set(bar_day):
            e = next((e for e in exps if e >= x), None)
            memo[x] = float((date.fromisoformat(e) - date.fromisoformat(x)).days) if e else None
        return [memo[x] for x in bar_day]
    if t == "pivot":
        lvl = op.get("level", "PP")
        return [p[lvl] if p else None for p in day_piv]
    if t in ("dhigh", "dlow", "datr"):
        n_ = int(op.get("period", 20))
        f = {"dhigh": daily.high, "dlow": daily.low, "datr": daily.atr}[t]
        per_day = {x: f(x, n_) for x in set(bar_day)}
        return [per_day[x] for x in bar_day]
    raise ValueError(f"unknown indicator {t}")


def describe(op: dict) -> str:
    t = op.get("type", "candle")
    if t == "candle":
        return f"Candle {op.get('field', 'close')}"
    if t == "number":
        return str(op.get("value"))
    if t == "supertrend":
        return f"SuperTrend({op.get('period', 7)},{op.get('mult', 3)})"
    if t == "pivot":
        return f"Pivot {op.get('level', 'PP')}"
    if t == "dhigh":
        return f"{op.get('period')}-day high"
    if t == "dlow":
        return f"{op.get('period')}-day low"
    return f"{t.upper()}({op.get('period')})"


def compare(a_prev, a, b_prev, b, op: str) -> bool:
    if a is None or b is None:
        return False
    if op == "above":
        return a > b
    if op == "below":
        return a < b
    if op == "equal":
        return abs(a - b) <= 1e-9 * max(1.0, abs(b))
    if op == "gte":
        return a >= b
    if op == "lte":
        return a <= b
    if a_prev is None or b_prev is None:
        return False
    if op == "crosses_above":
        return a_prev <= b_prev and a > b
    if op == "crosses_below":
        return a_prev >= b_prev and a < b
    raise ValueError(op)


def eval_rules(rules: list[dict], side: str, series_cache: dict, i: int, joiner: str) -> bool:
    """rules: [{long:{lhs,op,rhs}, short:{lhs,op,rhs}}]; side: 'long'|'short'."""
    results = []
    for r in rules:
        c = r.get(side)
        if not c:
            continue
        a = series_cache[id(c["lhs"])]
        b = series_cache[id(c["rhs"])]
        results.append(compare(a[i - 1] if i else None, a[i], b[i - 1] if i else None, b[i], c["op"]))
    if not results:
        return False
    return all(results) if joiner == "AND" else any(results)


def eval_conds(conds: list[dict], series_cache: dict, i: int) -> bool:
    """conds: [{lhs, op, rhs, join}] read left to right; join (AND / OR) links a condition to the ones before it."""
    res = None
    for c in conds:
        a = series_cache[id(c["lhs"])]
        b = series_cache[id(c["rhs"])]
        r = compare(a[i - 1] if i else None, a[i], b[i - 1] if i else None, b[i], c["op"])
        res = r if res is None else ((res or r) if c.get("join") == "OR" else (res and r))
    return bool(res)


def leg_dir(leg: dict) -> str:
    """bullish leg (BUY CE / SELL PE / BUY FUT) -> 'long', else 'short'."""
    bull = (leg.get("opt") in ("CE", "FUT")) == (leg.get("side", "SELL") == "BUY")
    return "long" if bull else "short"


def build_cases(s: dict, mode: str) -> list[dict]:
    """New format: s["cases"] = [{entry:[cond], exit:[cond], useExit, legs:[leg with opt], dir?}].
    Old format (long / short condition pairs + optLong / optShort legs) becomes case long + case short."""
    legs = s.get("legs", [])
    if s.get("cases"):
        out = []
        for k, c in enumerate(s["cases"]):
            cl = c.get("legs") or []
            out.append({"no": k + 1, "entry": c.get("entry", []), "exit": c.get("exit", []) if c.get("useExit", True) else [],
                        "legs": cl, "dir": c.get("dir") or (leg_dir(cl[0]) if cl else "long"),
                        "moveToCost": bool(c.get("moveToCost"))})
        return out
    if mode == "time":
        return [{"no": 1, "entry": [], "exit": [], "legs": [{**l, "opt": l.get("opt", "CE")} for l in legs], "dir": "time",
                 "moveToCost": bool(s.get("moveToCost"))}]
    j = s.get("join", "AND")
    ex = s.get("exit", []) if s.get("useExit") else []
    tx = s.get("transaction", "both")
    out = []
    for side, key in (("long", "optLong"), ("short", "optShort")):
        if tx not in ("both", side):
            continue
        out.append({"no": len(out) + 1, "dir": side, "moveToCost": bool(s.get("moveToCost")),
                    "entry": [{**r[side], "join": j} for r in s.get("entry", []) if r.get(side)],
                    "exit": [{**r[side], "join": j} for r in ex if r.get(side)],
                    "legs": [{**l, "opt": l.get(key, "PE" if side == "long" else "CE"),
                              **({"side": "BUY" if side == "long" else "SELL"} if l.get(key) == "FUT" else {})} for l in legs]})
    return out


# ---------------------------------------------------------------- options
def pick_expiry(und: str, d: date, kind: str) -> str | None:
    exps = [e for e in D.all_expiries(und) if e >= d.isoformat()]
    if not exps:
        return None
    if kind == "NEXT_WEEKLY":
        return exps[1] if len(exps) > 1 else exps[0]
    if kind in ("MONTHLY", "NEXT_MONTHLY"):
        allx = D.all_expiries(und)
        monthly = [e for e in exps if not any(x[:7] == e[:7] and x > e for x in allx)]  # last expiry of its month
        if kind == "NEXT_MONTHLY":
            return monthly[1] if len(monthly) > 1 else None
        return monthly[0] if monthly else exps[-1]
    return exps[0]


def atm_strike(strikes: list[float], spot: float) -> float:
    """Nearest strike to spot; exactly halfway rounds up (platform convention)."""
    return min(strikes, key=lambda k: (abs(k - spot), -k))


def pick_strike(cons: list[dict], opt: str, spot: float, crit: dict, price_at, T: float | None = None) -> tuple[float, str] | None:
    """Returns (strike, key) using the real contract list of that expiry."""
    strikes = sorted({c["strike"] for c in cons if c["type"] == opt})
    if not strikes:
        return None
    by = {c["strike"]: c["key"] for c in cons if c["type"] == opt}
    atm = atm_strike(strikes, spot)
    mode = crit.get("mode", "ATM_PT")
    if mode == "ATM_PT":  # ATM + points (e.g. +100 = 100 points above ATM)
        want = atm + float(crit.get("value", 0))
        k = min(strikes, key=lambda x: abs(x - want))
    elif mode == "OTM_STEPS":  # n strikes out of the money (negative = in the money)
        n = int(crit.get("value", 0))
        i = strikes.index(atm) + (n if opt == "CE" else -n)
        k = strikes[max(0, min(len(strikes) - 1, i))]
    elif mode == "STRIKE":  # a fixed strike price (nearest listed)
        k = min(strikes, key=lambda x: abs(x - float(crit.get("value", atm))))
    elif mode.startswith("PREMIUM") or mode.startswith("DELTA"):
        # PREMIUM / DELTA = closest to the value; _GT = closest one at or above it; _LT = closest at or below it
        target = float(crit.get("value", 100 if mode.startswith("PREMIUM") else 30))
        cands = []
        for k in strikes:
            p = price_at(by[k])  # None unless the contract traded earlier the same day
            if p is None:
                continue
            if mode.startswith("PREMIUM"):
                val = p
            else:
                v = _iv(p, spot, k, T or 1 / 365, opt)
                if v is None:
                    continue
                val = abs(_greeks(spot, k, T or 1 / 365, v, opt)["delta"]) * 100
            cands.append((k, val))
        if mode.endswith("_GT"):
            cands = [c for c in cands if c[1] >= target]
        elif mode.endswith("_LT"):
            cands = [c for c in cands if c[1] <= target]
        if not cands:
            return None
        k = min(cands, key=lambda c: abs(c[1] - target))[0]
    else:
        raise ValueError(mode)
    return k, by[k]


def entry_margin(legs: list[dict], spot: float, ts: int) -> dict:
    """Money needed to enter, same model as the simulator (calibrated to the Upstox margin API):
    option BUY = premium x qty; option SELL / futures = SPAN-style worst case over +/-9% price and
    +/-35% volatility, plus 2% exposure margin. Total = SPAN + exposure + premium paid."""
    PSR, VSHIFT = 0.09, 0.35
    prepared = []
    for l in legs:
        sign = 1 if l["side"] == "BUY" else -1
        if l["opt"] == "FUT":
            prepared.append((sign, l["qty"], None, 0, 0, "FUT", l["entry"]))
            continue
        exp_ts = D.ist_ts(date.fromisoformat(l["expiry"]), 15, 30)
        T = max(exp_ts - ts, 60) / (365 * 86400)
        v = _iv(l["entry"], spot, l["strike"], T, l["opt"]) or 0.15
        prepared.append((sign, l["qty"], l["strike"], T, v, l["opt"], l["entry"]))
    span = 0.0
    for m in (-1, -2 / 3, -1 / 3, 0, 1 / 3, 2 / 3, 1):
        for vs in (-1, 1):
            liab = 0.0
            for sign, qty, K, T, v, typ, px in prepared:
                if typ == "FUT":
                    liab += -sign * qty * px * m * PSR
                else:
                    liab += -sign * qty * _price(spot * (1 + m * PSR), K, T, max(v * (1 + vs * VSHIFT), 0.01), typ)
            span = max(span, liab)
    exposure = sum(0.02 * spot * q for sg, q, K, T, v, typ, px in prepared if typ == "FUT" or sg < 0)
    buy_prem = sum(q * px for sg, q, K, T, v, typ, px in prepared if typ != "FUT" and sg > 0)
    return {"margin": round(span + exposure + buy_prem), "premiumPaid": round(buy_prem),
            "premiumReceived": round(sum(q * px for sg, q, K, T, v, typ, px in prepared if typ != "FUT" and sg < 0))}


class Prices:
    """Minute-close lookup for option contracts on one day (data from R2 / Upstox)."""

    def __init__(self, und: str, d: date):
        self.und, self.d = und, d
        self.day0, self.day1 = D.ist_ts(d, 9, 15), D.ist_ts(d, 15, 29)
        self.rows: dict[str, list] = {}

    def load(self, keys: list[str], expiry: str) -> None:
        need = [k for k in keys if k not in self.rows]
        if not need:
            return
        ed = date.fromisoformat(expiry)
        D.ensure([(k, D.is_expired(self.und, expiry), ed) for k in need], self.d, best_effort=True)
        ser = D.series(need, self.day0 - 6 * 86400, self.day1)
        for k in need:
            self.rows[k] = [(r[0], r[4]) for r in ser.get(k, [])]

    def at(self, key: str, ts: int) -> tuple[float, int] | None:
        """(close, ts_of_that_trade) of the last trade at or before ts."""
        rows = self.rows.get(key) or []
        i = bisect.bisect_right(rows, (ts, math.inf)) - 1
        return (rows[i][1], rows[i][0]) if i >= 0 else None


# ---------------------------------------------------------------- engine
def run(strategy: dict, start: str, end: str) -> dict:
    s = strategy
    und = s.get("index", "NIFTY")
    n = INTERVALS.get(s.get("interval", "5m"), 5)
    t_start, t_sq = hm(s.get("startTime", "09:16")), hm(s.get("squareOff", "15:15"))
    t_last_entry = hm(s.get("noTradeAfter", s.get("squareOff", "15:15")))
    days_ok = set(s.get("days", WEEKDAYS))
    mode = s.get("type", "indicator")  # indicator | time
    tx = s.get("transaction", "both")  # both | long | short
    max_cycles = int(s.get("maxTrades", 1 if mode == "time" else 3) or 1)
    tgt = float(s.get("dayProfit", 0) or 0)
    stop = float(s.get("dayLoss", 0) or 0)
    legs_cfg = s.get("legs", [])
    entry_rules, exit_rules = s.get("entry", []), s.get("exit", []) if s.get("useExit") else []
    joiner = s.get("join", "AND")
    cases = build_cases(s, mode)
    case_by_dir = {c["dir"]: c for c in reversed(cases)}
    re_delay = {"immediate": 0, "next": 60}.get(s.get("reTiming", "next"), 60 * int(s.get("reDelay", 1) or 1))
    # trend stop (Turtle style) + risk-based sizing; state carries across month chunks via _state
    tcfg = s.get("trendStop") or {}
    use_trend = mode == "indicator" and bool(tcfg.get("on"))
    t_atr_n, t_mult, t_trail = int(tcfg.get("atrPeriod", 20)), float(tcfg.get("atrMult", 2)), int(tcfg.get("trailDays", 10))
    carry = use_trend and bool(tcfg.get("carry", True))
    sz = s.get("sizing") or {}
    risk_sizing = use_trend and sz.get("mode") == "risk"
    capital, risk_pct = float(sz.get("capital", 0) or 0), float(sz.get("riskPct", 2) or 0)
    st_in = s.get("_state") or {}
    trend = st_in.get("trend") if carry else None
    acct = {"realized": float(st_in.get("realized", 0) or 0)}
    acct["hwm"] = max(float(st_in.get("hwm", 0) or 0), capital + acct["realized"])
    # optional confirmation: previous-day pivot (R1 / S1) + SuperTrend on its own candle interval.
    # When on, every entry needs the main rules AND the confirmation; crossing rules become "above/below"
    # so the entry fires when all are true together.
    confirm = mode == "indicator" and bool(s.get("confirmSTPivot"))
    conf_rules: list[dict] = []
    if confirm:
        cc = s.get("confirmCfg") or {}
        st_op = {"type": "supertrend", "period": int(cc.get("period", 7)), "mult": float(cc.get("mult", 3)),
                 "tf": INTERVALS.get(cc.get("interval", "5m"), 5)}
        cl = {"type": "candle", "field": "close"}
        conf_rules = [
            {"long": {"lhs": cl, "op": "above", "rhs": {"type": "pivot", "level": cc.get("longLevel", "R1")}},
             "short": {"lhs": cl, "op": "below", "rhs": {"type": "pivot", "level": cc.get("shortLevel", "S1")}}},
            {"long": {"lhs": cl, "op": "above", "rhs": st_op}, "short": {"lhs": cl, "op": "below", "rhs": st_op}},
        ]
        state_op = {"crosses_above": "above", "crosses_below": "below"}
        for cs in cases:
            cs["entry"] = [{**c, "op": state_op.get(c["op"], c["op"])} for c in cs["entry"]]
        entry_rules = [{k: ({**c, "op": state_op.get(c["op"], c["op"])} if isinstance(c, dict) and "op" in c else c)
                        for k, c in r.items()} for r in entry_rules]
    daily_ops = any(c[k].get("type") in ("dhigh", "dlow", "datr") for cs in cases for c in cs["entry"] + cs["exit"] for k in ("lhs", "rhs"))
    daily = Daily(D.daily_candles(und)) if (use_trend or daily_ops) else None

    all_days = [x for x in D.trading_days(und) if start <= x <= end]
    if not all_days:
        return {"trades": [], "days": [], "warnings": ["No trading days in range"]}
    warm_start = D.trading_days(und)
    first_i = warm_start.index(all_days[0])
    # warm-up days so indicators are ready at 09:15 (5 days, more for long periods / long candle intervals)
    need = 0
    for c in [c for cs in cases for c in cs["entry"] + cs["exit"]]:
        for op in (c["lhs"], c["rhs"]):
            if op.get("type") in ("number", "pivot", "dhigh", "dlow", "datr", "time", "dow", "dte", "candle"):
                continue
            m = max([int(v) for k, v in op.items() if k in ("period", "slow", "maPeriod", "stochPeriod", "longRoc", "n")
                     and isinstance(v, (int, float))] + [1])
            if op.get("type") == "ichimoku":
                m = int(op.get("spanB", 52)) + int(op.get("disp", 26))
            elif op.get("type") == "halftrend":
                m = 100
            if op.get("type") in ("ema", "rsi", "smma", "wilder", "adx", "supertrend", "atr", "ma_atr", "ma_rsi", "stoch_rsi", "macd", "halftrend"):
                m *= 3  # recursive averages need extra history to settle
            need = max(need, m * max(int(op.get("tf", 0) or 0), n))
    warm = warm_start[max(0, first_i - max(5, math.ceil(need / 375) + 1)):first_i]

    # index minutes for warm-up + range
    minutes_by_day: dict[str, list] = {}
    for x in warm + all_days:
        minutes_by_day[x] = index_minutes(und, date.fromisoformat(x))
    seq_days = [x for x in warm + all_days if minutes_by_day[x]]
    bars: list[dict] = []
    bar_day: list[str] = []
    for x in seq_days:
        b = aggregate(minutes_by_day[x], n)
        bars += b
        bar_day += [x] * len(b)
    if s.get("chart") == "heikin":
        bars = heikin_ashi(bars)
    # previous-day pivots per bar
    piv_by_day: dict[str, dict | None] = {}
    for i, x in enumerate(seq_days):
        prev = [y for y in seq_days[:i] if date.fromisoformat(y).weekday() < 5 and len(minutes_by_day[y]) >= 300]
        piv_by_day[x] = pivots(minutes_by_day[prev[-1]]) if prev else None
    day_piv = [piv_by_day[x] for x in bar_day]
    cache: dict[int, list] = {}
    all_conds = [c for cs in cases for c in cs["entry"] + cs["exit"]] + [r[sd] for r in conf_rules for sd in ("long", "short") if r.get(sd)]
    for c in all_conds:
        for k in ("lhs", "rhs"):
            if c[k].get("type") == "dte":
                c[k]["_und"] = und
            cache[id(c[k])] = operand_series(c[k], bars, day_piv, bar_day, daily, n)

    trades, days_out, warnings = [], [], []
    bar_idx_by_day: dict[str, list[int]] = {}
    for i, x in enumerate(bar_day):
        bar_idx_by_day.setdefault(x, []).append(i)

    for x in all_days:
        d = date.fromisoformat(x)
        if d.weekday() > 4 or WEEKDAYS[d.weekday()] not in days_ok:
            continue
        mins = minutes_by_day.get(x) or []
        if not mins:
            warnings.append(f"{x}: no index data")
            continue
        spot_at = {r[0]: r[4] for r in mins}
        minute_ts = [r[0] for r in mins]
        px = Prices(und, d)
        realized, cycles, open_pos = 0.0, 0, None
        reentry_checked = False  # the carried trend is re-checked once, at the start time
        n_signals = n_skipped = 0  # entry-signal candles while flat / entries skipped for missing data

        def trend_level(tr):
            """(stop, label) for today: the tighter of the fixed ATR stop and the N-day trailing stop."""
            if tr["side"] == "long":
                trail = daily.low(x, t_trail)
                return (trail, f"{t_trail}-day low") if trail is not None and trail > tr["fixed"] else (tr["fixed"], f"{t_mult:g}xATR")
            trail = daily.high(x, t_trail)
            return (trail, f"{t_trail}-day high") if trail is not None and trail < tr["fixed"] else (tr["fixed"], f"{t_mult:g}xATR")
        day_trades = []
        stopped = False

        def spot(ts):
            i = bisect.bisect_right(minute_ts, ts) - 1
            return mins[max(i, 0)][4]

        def make_leg(lc: dict, ts: int, side: str, new_trend, stop_lvl, mult: int):
            """One leg from its settings at minute ts -> (leg, error, mult)."""
            opt = lc.get("opt", "CE")
            if opt == "FUT":
                fut = D.future_for(und, d)
                if not fut:
                    return None, "no futures contract", mult
                exp, key, k = fut["expiry"], fut["key"], None
                cons = D.option_contracts(und, exp)
                lot = cons[0]["lot"] if cons else next((c["lot"] for c in D.option_contracts(und, pick_expiry(und, d, "WEEKLY") or exp)), 1)
                px.load([key], exp)
                p = px.at(key, ts)
                if not p:
                    return None, f"no futures price at {fmt(ts)}", mult
                if risk_sizing and new_trend is not None and new_trend.get("lots") is None:
                    risk_pts = abs(spot(ts) - stop_lvl)
                    budget = acct["hwm"] * risk_pct / 100
                    mult = int(budget // (risk_pts * lot))
                    if mult < 1:
                        return None, f"{risk_pct:g}% risk = Rs {budget:,.0f} is less than 1 lot risk Rs {risk_pts * lot:,.0f}", mult
                    new_trend["lots"] = mult
                elif risk_sizing and new_trend is not None:
                    mult = new_trend["lots"]
            else:
                exp = pick_expiry(und, d, lc.get("expiry", "WEEKLY"))
                if not exp:
                    return None, "no expiry", mult
                cons = D.option_contracts(und, exp)
                crit = lc.get("strike", {"mode": "ATM_PT", "value": 0})
                sp = spot(ts)
                if crit.get("mode", "").startswith(("PREMIUM", "DELTA")):
                    band = [c["key"] for c in cons if c["type"] == opt and abs(c["strike"] - sp) <= (0.08 if crit.get("mode", "").startswith("DELTA") else 0.15) * sp]
                    px.load(band, exp)

                def same_day_price(k):
                    p = px.at(k, ts)
                    return p[0] if p and p[1] >= px.day0 else None
                T = max(D.ist_ts(date.fromisoformat(exp), 15, 30) - ts, 300) / (365 * 86400)
                pk = pick_strike(cons, opt, sp, crit, same_day_price, T)
                if not pk:
                    return None, f"no strike for {opt} {exp}", mult
                k, key = pk
                px.load([key], exp)
                p = px.at(key, ts)
                if not p:
                    return None, f"no price for {opt} {k:g} {exp} at {fmt(ts)}", mult
                lot = next((c["lot"] for c in cons if c["key"] == key), 1)
                if risk_sizing and new_trend is not None and new_trend.get("lots") is None:
                    # option BUY: the most a lot can lose is its premium; option SELL: index distance to stop (delta 1, upper bound)
                    per_lot = (p[0] if lc.get("side", "SELL") == "BUY" else abs(sp - stop_lvl)) * lot
                    budget = acct["hwm"] * risk_pct / 100
                    mult = int(budget // per_lot) if per_lot > 0 else 0
                    if mult < 1:
                        return None, f"{risk_pct:g}% risk = Rs {budget:,.0f} is less than 1 lot risk Rs {per_lot:,.0f}", mult
                    new_trend["lots"] = mult
                elif risk_sizing and new_trend is not None:
                    mult = new_trend["lots"]
            qty = int(lc.get("lots", 1)) * mult * lot
            leg = {"opt": opt, "strike": k, "expiry": exp, "key": key, "side": lc.get("side", "SELL" if opt != "FUT" else "BUY"),
                   "qty": qty, "lot": lot, "entry": p[0], "entryTs": ts, "stale": ts - p[1] > 300, "spot0": spot(ts),
                   "sl": float(lc.get("sl", 0) or 0), "tp": float(lc.get("tp", 0) or 0), "exit": None,
                   "slType": lc.get("slType", "pct"), "tpType": lc.get("tpType", "pct"), "trail": lc.get("trail") or None,
                   "reType": lc.get("reType") or "", "reLeft": int(lc.get("reCount", 0) or 0), "cfg": lc, "best": 0.0}
            return leg, None, mult

        def open_position(case: dict, ts: int, reason: str):
            nonlocal trend
            side = case["dir"]
            new_trend, mult, stop_lvl = None, 1, None
            if use_trend:
                if trend and trend["side"] == side:  # re-entry of a running trend: same stop, same size
                    new_trend = trend
                else:
                    atr = daily.atr(x, t_atr_n)
                    if atr is None:
                        return None, f"not enough daily history for ATR({t_atr_n})"
                    sp0 = spot(ts)
                    new_trend = {"side": side, "entry": round(sp0, 2), "atr": round(atr, 2), "since": x,
                                 "fixed": sp0 - t_mult * atr if side == "long" else sp0 + t_mult * atr, "lots": None}
                stop_lvl = trend_level(new_trend)[0]
                if (side == "long" and spot(ts) <= stop_lvl) or (side == "short" and spot(ts) >= stop_lvl):
                    return None, f"price already beyond stop {stop_lvl:.2f}"
            legs = []
            for lc in case["legs"]:
                leg, err, mult = make_leg(lc, ts, side, new_trend, stop_lvl, mult)
                if err:
                    return None, err
                legs.append(leg)
            if new_trend is not None:
                new_trend["carried"] = False
                trend = new_trend
            return {"side": side, "case": case, "ts": ts, "spot": spot(ts), "legs": legs, "reason": reason, "pending": [],
                    **entry_margin(legs, spot(ts), ts), "stop": round(stop_lvl, 2) if stop_lvl is not None else None}, None

        def leg_pnl(l, price):
            sign = 1 if l["side"] == "BUY" else -1
            return sign * (price - l["entry"]) * l["qty"]

        def mtm(pos, ts):
            tot = 0.0
            for l in pos["legs"]:
                if l["exit"]:
                    tot += leg_pnl(l, l["exit"]["price"])
                else:
                    p = px.at(l["key"], ts)
                    tot += leg_pnl(l, p[0] if p else l["entry"])
            return tot

        def close_leg(l, ts, reason, price=None):
            p = px.at(l["key"], ts)
            l["exit"] = {"price": round(price, 2) if price is not None else (p[0] if p else l["entry"]), "ts": ts, "reason": reason}

        def close_position(pos, ts, reason):
            nonlocal realized, trend
            for l in pos["legs"]:
                if not l["exit"]:
                    close_leg(l, ts, reason)
            pnl = sum(leg_pnl(l, l["exit"]["price"]) for l in pos["legs"])
            realized += pnl
            acct["realized"] += pnl
            acct["hwm"] = max(acct["hwm"], capital + acct["realized"])
            if trend:
                # a day exit (square-off, option SL/TP, day limits) keeps the trend alive for tomorrow;
                # only the trend stop, an exit condition or an opposite signal ends it
                if carry and (reason in ("square-off", "end of data", "day profit target", "day loss limit") or reason.startswith("leg exit")):
                    trend["carried"] = True
                else:
                    trend = None
            day_trades.append({
                "date": x, "side": pos["side"], "case": pos["case"]["no"], "entryTime": fmt(pos["ts"] + 60)[11:], "exitTime": fmt(ts + 60)[11:],
                "entrySpot": round(pos["spot"], 2), "exitSpot": round(spot(ts), 2), "entryReason": pos["reason"],
                "exitReason": reason, "pnl": round(pnl, 2), "stop": pos.get("stop"),
                "margin": pos["margin"], "premiumPaid": pos["premiumPaid"], "premiumReceived": pos["premiumReceived"],
                "legs": [{"opt": l["opt"], "strike": l["strike"], "expiry": l["expiry"], "side": l["side"], "qty": l["qty"],
                          "entry": l["entry"], "exit": l["exit"]["price"], "entryTime": fmt(l["entryTs"] + 60)[11:], "exitTime": fmt(l["exit"]["ts"] + 60)[11:],
                          "exitReason": l["exit"]["reason"], "stale": l["stale"],
                          "pnl": round(leg_pnl(l, l["exit"]["price"]), 2)} for l in pos["legs"]],
            })

        def leg_check(l, price, ts):
            """SL / TP / trailing SL / SL-at-cost for one leg at this minute -> (reason, fill price) or None.
            Units: pct = % of entry premium, pts = premium points, rs = rupees on the leg,
            spot_pct / spot_pts = index move against the leg since its entry."""
            sign = -1 if l["side"] == "SELL" else 1  # +1: a BUY leg gains when the premium rises
            up = -sign  # direction of an adverse premium move

            def adverse(unit):
                if unit == "pts":
                    return -sign * (price - l["entry"])
                if unit == "rs":
                    return -sign * (price - l["entry"]) * l["qty"]
                if unit in ("spot_pct", "spot_pts"):
                    mv = spot(ts) - l["spot0"]
                    mv = -mv if leg_dir(l) == "long" else mv
                    return mv / l["spot0"] * 100 if unit == "spot_pct" else mv
                return -sign * (price - l["entry"]) / l["entry"] * 100 if l["entry"] else 0.0
            if l.get("mtc") and adverse("pct") >= 0:
                return "SL moved to cost", None
            if l["sl"]:
                a = adverse(l["slType"])
                lim = l["sl"]
                tr = l.get("trail")
                if tr and float(tr.get("x", 0) or 0) > 0:
                    l["best"] = max(l["best"], -a)
                    lim = l["sl"] - math.floor(l["best"] / float(tr["x"])) * float(tr.get("y", 0) or 0)
                if a >= lim:
                    lbl = {"pct": "%", "pts": " pts", "rs": " Rs", "spot_pct": "% spot", "spot_pts": " spot pts"}.get(l["slType"], "%")
                    if l["slType"] == "pct":
                        fill = l["entry"] * (1 + up * lim / 100)  # fill at the trigger price, like broker SL orders
                    elif l["slType"] == "pts":
                        fill = l["entry"] + up * lim
                    else:
                        fill = None
                    why = f"SL {l['sl']:g}{lbl}" if lim == l["sl"] else (f"trailing SL {lim:g}{lbl}" if lim > 0 else f"trailing SL (profit locked {-lim:g}{lbl})")
                    return why, fill
            if l["tp"]:
                a = adverse(l["tpType"])
                if -a >= l["tp"]:
                    lbl = {"pct": "%", "pts": " pts", "rs": " Rs", "spot_pct": "% spot", "spot_pts": " spot pts"}.get(l["tpType"], "%")
                    fill = l["entry"] * (1 - up * l["tp"] / 100) if l["tpType"] == "pct" else (l["entry"] - up * l["tp"] if l["tpType"] == "pts" else None)
                    return f"TP {l['tp']:g}{lbl}", fill
            return None

        # candle closes of this day (signal checks) mapped by their last minute
        closes = {bars[i]["end"]: i for i in bar_idx_by_day.get(x, [])}
        for ts in minute_ts:
            mm = mins_of(ts)
            # 1) per-minute risk checks on the open position
            if open_pos:
                for l in list(open_pos["legs"]):
                    if l["exit"]:
                        continue
                    p = px.at(l["key"], ts)
                    if not p:
                        continue
                    hit = leg_check(l, p[0], ts)
                    if hit:
                        reason, price = hit
                        close_leg(l, ts, reason, price)
                        if reason.startswith("SL"):
                            if open_pos["case"].get("moveToCost"):
                                for o in open_pos["legs"]:
                                    if not o["exit"] and o is not l:
                                        o["mtc"] = True
                            if l["reType"] and l["reLeft"] > 0:
                                open_pos["pending"].append({"leg": l, "at": ts + re_delay})
                # re-entry (same strike, when its price is back at the entry price) / re-execute (fresh strike)
                for pe in list(open_pos["pending"]):
                    l0 = pe["leg"]
                    if ts < pe["at"]:
                        continue
                    if l0["reType"] == "reexecute":
                        nl, err, _ = make_leg(l0["cfg"], ts, open_pos["side"], None, None, 1)
                        if err:
                            warnings.append(f"{x} {fmt(ts + 60)[11:]}: re-execute skipped ({err})")
                            open_pos["pending"].remove(pe)
                            continue
                    else:
                        q = px.at(l0["key"], ts)
                        back = q and q[1] >= pe["at"] - 60 and ((q[0] <= l0["entry"]) if l0["side"] == "SELL" else (q[0] >= l0["entry"]))
                        if not back:
                            continue
                        nl = {**l0, "entry": q[0], "entryTs": ts, "spot0": spot(ts), "exit": None, "best": 0.0, "mtc": False}
                    nl["qty"] = l0["qty"]
                    nl["reType"], nl["reLeft"] = l0["reType"], l0["reLeft"] - 1
                    nl["again"] = ("re-execute" if l0["reType"] == "reexecute" else "re-entry")
                    open_pos["legs"].append(nl)
                    open_pos["pending"].remove(pe)
                if all(l["exit"] for l in open_pos["legs"]) and not open_pos["pending"]:
                    close_position(open_pos, ts, "leg exit: " + ", ".join(sorted({l["exit"]["reason"] for l in open_pos["legs"]})))
                    open_pos = None
            if open_pos and trend:
                lvl, lbl = trend_level(trend)
                c = spot_at[ts]
                if (trend["side"] == "long" and c <= lvl) or (trend["side"] == "short" and c >= lvl):
                    close_position(open_pos, ts, f"stop hit: {lbl} {lvl:.2f}")
                    open_pos = None
            day_now = realized + (mtm(open_pos, ts) if open_pos else 0)
            if (tgt and day_now >= tgt) or (stop and day_now <= -stop):
                if open_pos:
                    close_position(open_pos, ts, "day profit target" if day_now > 0 else "day loss limit")
                    open_pos = None
                stopped = True
                break
            mm = mm + 1  # this minute's candle closes at mm+1 (fill time)
            if mm >= t_sq:
                if open_pos:
                    close_position(open_pos, ts, "square-off")
                    open_pos = None
                break
            if mm < t_start:
                continue
            # 2) signals
            want = None
            if trend and trend.get("carried") and not open_pos and not reentry_checked and (
                    not confirm or (ts in closes and mm <= t_last_entry)):  # overnight filter
                lvl, lbl = trend_level(trend)
                c = spot_at[ts]
                ok = (trend["side"] == "long" and c > lvl) or (trend["side"] == "short" and c < lvl)
                if ok and confirm and not eval_rules(conf_rules, trend["side"], cache, closes[ts], "AND"):
                    pass  # trend still on: wait for SuperTrend + pivot confirmation at a later candle close
                elif ok:
                    reentry_checked = True
                    if cycles < max_cycles:
                        pos, err = open_position(case_by_dir[trend["side"]], ts, f"re-entry: trend from {trend['since']} still above stop {lvl:.2f} ({lbl})"
                                                 if trend["side"] == "long" else f"re-entry: trend from {trend['since']} still below stop {lvl:.2f} ({lbl})")
                        if confirm and not err:
                            pos["reason"] += " + SuperTrend/pivot confirmed"
                        if err:
                            n_skipped += 1
                            warnings.append(f"{x} {fmt(ts + 60)[11:]}: re-entry skipped ({err})")
                            trend = None
                        else:
                            open_pos = pos
                            cycles += 1
                else:
                    reentry_checked = True
                    warnings.append(f"{x}: trend from {trend['since']} ended before re-entry (index {c:.2f} beyond stop {lvl:.2f})")
                    trend = None
            if mode == "time":
                if not open_pos and cycles < max_cycles and mm <= t_last_entry and (cycles == 0 or s.get("reenter")):
                    want = cases[0]
            elif ts in closes:
                i = closes[ts]
                fire = [c for c in cases if c["entry"] and eval_conds(c["entry"], cache, i) and (
                    not confirm or eval_rules(conf_rules, c["dir"], cache, i, "AND"))]
                if open_pos:
                    oc = open_pos["case"]
                    ex = eval_conds(oc["exit"], cache, i) if oc["exit"] else False
                    flip = any(c is not oc for c in fire)
                    if ex or flip:
                        close_position(open_pos, ts, "exit condition" if ex else "opposite signal")
                        open_pos = None
                if not open_pos and mm <= t_last_entry and fire:
                    n_signals += 1
                if not open_pos and cycles < max_cycles and mm <= t_last_entry:
                    want = fire[0] if fire else None
            if want:
                pos, err = open_position(want, ts, "start time" if mode == "time" else (
                    "entry signal + SuperTrend/pivot confirmed" if confirm else "entry signal"))
                if err:
                    n_skipped += 1
                    warnings.append(f"{x} {fmt(ts + 60)[11:]}: skipped entry ({err})")
                else:
                    open_pos = pos
                    cycles += 1
                    reentry_checked = True
        if open_pos:  # data ended before square-off
            close_position(open_pos, minute_ts[-1], "end of data")
        if trend and not trend.get("carried"):
            trend = None
        trades += day_trades
        days_out.append({"date": x, "pnl": round(realized, 2), "trades": len(day_trades), "stopped": stopped,
                         "signals": n_signals, "skipped": n_skipped})
    return {"trades": trades, "days": days_out, "warnings": warnings[:200],
            "state": {"trend": trend, "realized": round(acct["realized"], 2), "hwm": round(acct["hwm"], 2)}}
