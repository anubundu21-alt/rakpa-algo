"""Indicator library for the strategy builder (TradingView conventions where one exists).

Every indicator works on a list of candles [{o, h, l, c, end, day}, ...] (any interval, optionally Heikin Ashi)
and returns one value per candle (None while not enough history). Values at candle i use candles <= i only.
Multi-line indicators pick their line with op["out"] (e.g. Bollinger "upper", MACD "signal").
Candle patterns return 1 (pattern on this candle) or 0.

NOT available (the index has no volume / open interest, or they are live-trading inputs):
VWAP, AVWAP, MFI, OI build-up / unwinding / covering, volume charts, TradingView / Chartink / manual signals.
"""
from __future__ import annotations

import math
from datetime import datetime

V = list  # list[float | None]


# ---------------------------------------------------------------- building blocks
def _nz(x, d=0.0):
    return d if x is None else x


def sma(v: list, n: int) -> V:
    out = []
    for i in range(len(v)):
        win = v[i + 1 - n:i + 1] if i + 1 >= n else None
        out.append(None if not win or any(x is None for x in win) else sum(win) / n)
    return out


def ema(v: list, n: int) -> V:
    out, k, prev, seed = [], 2 / (n + 1), None, []
    for x in v:
        if x is None:
            out.append(prev)
            continue
        if prev is None:
            seed.append(x)
            if len(seed) == n:
                prev = sum(seed) / n
            out.append(prev)
            continue
        prev = x * k + prev * (1 - k)
        out.append(prev)
    return out


def rma(v: list, n: int) -> V:
    out, prev, seed = [], None, []
    for x in v:
        if x is None:
            out.append(prev)
            continue
        if prev is None:
            seed.append(x)
            if len(seed) == n:
                prev = sum(seed) / n
            out.append(prev)
            continue
        prev = (prev * (n - 1) + x) / n
        out.append(prev)
    return out


def wma(v: list, n: int) -> V:
    w = n * (n + 1) / 2
    out = []
    for i in range(len(v)):
        win = v[i + 1 - n:i + 1] if i + 1 >= n else None
        out.append(None if not win or any(x is None for x in win) else sum(x * (j + 1) for j, x in enumerate(win)) / w)
    return out


def hma(v: list, n: int) -> V:
    a, b = wma(v, max(1, n // 2)), wma(v, n)
    diff = [None if x is None or y is None else 2 * x - y for x, y in zip(a, b)]
    return wma(diff, max(1, int(math.sqrt(n))))


def stdev(v: list, n: int) -> V:
    m = sma(v, n)
    out = []
    for i, mu in enumerate(m):
        if mu is None:
            out.append(None)
            continue
        win = v[i + 1 - n:i + 1]
        out.append(math.sqrt(sum((x - mu) ** 2 for x in win) / n))
    return out


def highest(v: list, n: int) -> V:
    return [max(v[i + 1 - n:i + 1]) if i + 1 >= n else None for i in range(len(v))]


def lowest(v: list, n: int) -> V:
    return [min(v[i + 1 - n:i + 1]) if i + 1 >= n else None for i in range(len(v))]


def shift(v: list, k: int) -> V:
    return [None] * min(k, len(v)) + v[:len(v) - k] if k > 0 else v


def true_range(bs: list[dict]) -> list[float]:
    return [max(b["h"] - b["l"], abs(b["h"] - bs[i - 1]["c"]), abs(b["l"] - bs[i - 1]["c"])) if i else b["h"] - b["l"]
            for i, b in enumerate(bs)]


def atr(bs: list[dict], n: int) -> V:
    return rma(true_range(bs), n)


def rsi(c: list, n: int) -> V:
    g = [None] + [max(c[i] - c[i - 1], 0) for i in range(1, len(c))]
    l_ = [None] + [max(c[i - 1] - c[i], 0) for i in range(1, len(c))]
    ag, al = rma(g, n), rma(l_, n)
    return [None if a is None or b is None else (100.0 if b == 0 else 100 - 100 / (1 + a / b)) for a, b in zip(ag, al)]


def heikin(bs: list[dict]) -> list[dict]:
    out = []
    for i, b in enumerate(bs):
        c = (b["o"] + b["h"] + b["l"] + b["c"]) / 4
        o = (b["o"] + b["c"]) / 2 if i == 0 else (out[-1]["o"] + out[-1]["c"]) / 2
        out.append({**b, "o": o, "c": c, "h": max(b["h"], o, c), "l": min(b["l"], o, c), "ha": True})
    return out


def src(bs: list[dict], f: str) -> list[float]:
    if f == "hl2":
        return [(b["h"] + b["l"]) / 2 for b in bs]
    if f == "hlc3":
        return [(b["h"] + b["l"] + b["c"]) / 3 for b in bs]
    if f == "ohlc4":
        return [(b["o"] + b["h"] + b["l"] + b["c"]) / 4 for b in bs]
    return [b[{"open": "o", "high": "h", "low": "l", "close": "c"}.get(f, "c")] for b in bs]


def _mins(ts: int) -> int:
    from . import data as D
    t = datetime.fromtimestamp(ts, D.IST)
    return t.hour * 60 + t.minute


# ---------------------------------------------------------------- indicators
def supertrend(bs: list[dict], period: int, mult: float, out: str = "value") -> V:
    a = atr(bs, period)
    res, dirs, fu, fl, trend = [], [], None, None, 1
    for i, b in enumerate(bs):
        if a[i] is None:
            res.append(None)
            dirs.append(None)
            continue
        mid = (b["h"] + b["l"]) / 2
        bu, bl = mid + mult * a[i], mid - mult * a[i]
        pc = bs[i - 1]["c"] if i else b["c"]
        fl = bl if fl is None or bl > fl or pc < fl else fl
        fu = bu if fu is None or bu < fu or pc > fu else fu
        if res and res[-1] is not None:
            if trend == 1 and b["c"] < fl:
                trend = -1
            elif trend == -1 and b["c"] > fu:
                trend = 1
        else:
            trend = 1 if b["c"] >= mid else -1
        res.append(fl if trend == 1 else fu)
        dirs.append(trend)
    return dirs if out == "direction" else res


def macd(c: list, fast: int, slow: int, sig: int, out: str) -> V:
    f, s = ema(c, fast), ema(c, slow)
    line = [None if x is None or y is None else x - y for x, y in zip(f, s)]
    sg = ema(line, sig)
    if out == "signal":
        return sg
    if out == "hist":
        return [None if x is None or y is None else x - y for x, y in zip(line, sg)]
    return line


def bollinger(c: list, n: int, k: float, out: str) -> V:
    m, sd = sma(c, n), stdev(c, n)
    if out == "middle":
        return m
    sign = 1 if out == "upper" else -1
    return [None if x is None else x + sign * k * y for x, y in zip(m, sd)]


def keltner(bs: list[dict], n: int, atr_n: int, k: float, out: str) -> V:
    m, a = ema(src(bs, "close"), n), atr(bs, atr_n)
    if out == "middle":
        return m
    sign = 1 if out == "upper" else -1
    return [None if x is None or y is None else x + sign * k * y for x, y in zip(m, a)]


def donchian(bs: list[dict], n: int, out: str) -> V:
    hi, lo = highest([b["h"] for b in bs], n), lowest([b["l"] for b in bs], n)
    if out == "upper":
        return hi
    if out == "lower":
        return lo
    return [None if x is None else (x + y) / 2 for x, y in zip(hi, lo)]


def adx(bs: list[dict], n: int, out: str) -> V:
    up = [0.0] + [bs[i]["h"] - bs[i - 1]["h"] for i in range(1, len(bs))]
    dn = [0.0] + [bs[i - 1]["l"] - bs[i]["l"] for i in range(1, len(bs))]
    pdm = [u if u > d and u > 0 else 0.0 for u, d in zip(up, dn)]
    mdm = [d if d > u and d > 0 else 0.0 for u, d in zip(up, dn)]
    tr = rma(true_range(bs), n)
    p, m = rma(pdm, n), rma(mdm, n)
    pdi = [None if t in (None, 0) or x is None else 100 * x / t for x, t in zip(p, tr)]
    mdi = [None if t in (None, 0) or x is None else 100 * x / t for x, t in zip(m, tr)]
    if out == "plusdi":
        return pdi
    if out == "minusdi":
        return mdi
    dx = [None if a is None or b is None else (0.0 if a + b == 0 else 100 * abs(a - b) / (a + b)) for a, b in zip(pdi, mdi)]
    return rma(dx, n)


def cci(bs: list[dict], n: int) -> V:
    tp = src(bs, "hlc3")
    m = sma(tp, n)
    out = []
    for i, mu in enumerate(m):
        if mu is None:
            out.append(None)
            continue
        md = sum(abs(x - mu) for x in tp[i + 1 - n:i + 1]) / n
        out.append(0.0 if md == 0 else (tp[i] - mu) / (0.015 * md))
    return out


def stoch(bs: list[dict], n: int, smooth_k: int, d: int, out: str) -> V:
    hi, lo = highest([b["h"] for b in bs], n), lowest([b["l"] for b in bs], n)
    raw = [None if h is None else (50.0 if h == l else 100 * (b["c"] - l) / (h - l)) for b, h, l in zip(bs, hi, lo)]
    k = sma(raw, smooth_k)
    return sma(k, d) if out == "d" else k


def stoch_rsi(c: list, rsi_n: int, st_n: int, k_n: int, d_n: int, out: str) -> V:
    r = rsi(c, rsi_n)
    raw = []
    for i in range(len(r)):
        win = r[i + 1 - st_n:i + 1] if i + 1 >= st_n else None
        if not win or any(x is None for x in win):
            raw.append(None)
            continue
        h, l_ = max(win), min(win)
        raw.append(50.0 if h == l_ else 100 * (r[i] - l_) / (h - l_))
    k = sma(raw, k_n)
    return sma(k, d_n) if out == "d" else k


def williams_r(bs: list[dict], n: int) -> V:
    hi, lo = highest([b["h"] for b in bs], n), lowest([b["l"] for b in bs], n)
    return [None if h is None else (-50.0 if h == l else -100 * (h - b["c"]) / (h - l)) for b, h, l in zip(bs, hi, lo)]


def roc(c: list, n: int) -> V:
    return [None if i < n or c[i - n] == 0 else 100 * (c[i] - c[i - n]) / c[i - n] for i in range(len(c))]


def aroon(bs: list[dict], n: int, out: str) -> V:
    up, dn = [], []
    for i in range(len(bs)):
        if i < n:
            up.append(None)
            dn.append(None)
            continue
        hs = [b["h"] for b in bs[i - n:i + 1]]
        ls = [b["l"] for b in bs[i - n:i + 1]]
        hi_i = n - max(range(n + 1), key=lambda j: (hs[j], j))
        lo_i = n - max(range(n + 1), key=lambda j: (-ls[j], j))
        up.append(100 * (n - hi_i) / n)
        dn.append(100 * (n - lo_i) / n)
    if out == "down":
        return dn
    if out == "osc":
        return [None if a is None else a - b for a, b in zip(up, dn)]
    return up


def awesome(bs: list[dict], fast: int = 5, slow: int = 34) -> V:
    m = src(bs, "hl2")
    a, b = sma(m, fast), sma(m, slow)
    return [None if x is None or y is None else x - y for x, y in zip(a, b)]


def psar(bs: list[dict], start: float, inc: float, mx: float) -> V:
    if len(bs) < 2:
        return [None] * len(bs)
    out: list = [None]
    up = bs[1]["c"] >= bs[0]["c"]
    sar = bs[0]["l"] if up else bs[0]["h"]
    ep = bs[1]["h"] if up else bs[1]["l"]
    af = start
    for i in range(1, len(bs)):
        b = bs[i]
        sar = sar + af * (ep - sar)
        if up:
            sar = min(sar, bs[i - 1]["l"], bs[i - 2]["l"] if i >= 2 else bs[i - 1]["l"])
            if b["l"] < sar:
                up, sar, ep, af = False, ep, b["l"], start
            elif b["h"] > ep:
                ep, af = b["h"], min(af + inc, mx)
        else:
            sar = max(sar, bs[i - 1]["h"], bs[i - 2]["h"] if i >= 2 else bs[i - 1]["h"])
            if b["h"] > sar:
                up, sar, ep, af = True, ep, b["h"], start
            elif b["l"] < ep:
                ep, af = b["l"], min(af + inc, mx)
        out.append(sar)
    return out


def ichimoku(bs: list[dict], conv: int, base: int, span_b: int, disp: int, out: str) -> V:
    def mid(n):
        hi, lo = highest([b["h"] for b in bs], n), lowest([b["l"] for b in bs], n)
        return [None if h is None else (h + l) / 2 for h, l in zip(hi, lo)]
    t, k = mid(conv), mid(base)
    if out == "conversion":
        return t
    if out == "base":
        return k
    if out == "spanA":  # cloud shown at bar i was computed disp-1 bars earlier (no look-ahead)
        return shift([None if a is None or b is None else (a + b) / 2 for a, b in zip(t, k)], disp - 1)
    return shift(mid(span_b), disp - 1)  # spanB


def chandelier(bs: list[dict], n: int, k: float, out: str) -> V:
    a = atr(bs, n)
    if out == "short":
        lo = lowest([b["l"] for b in bs], n)
        return [None if x is None or y is None else x + k * y for x, y in zip(lo, a)]
    hi = highest([b["h"] for b in bs], n)
    return [None if x is None or y is None else x - k * y for x, y in zip(hi, a)]


def fisher(bs: list[dict], n: int, out: str) -> V:
    m = src(bs, "hl2")
    hi, lo = highest(m, n), lowest(m, n)
    val, fish, res = 0.0, 0.0, []
    prev = []
    for i in range(len(bs)):
        if hi[i] is None:
            res.append(None)
            prev.append(None)
            continue
        rng = hi[i] - lo[i]
        val = 0.66 * ((m[i] - lo[i]) / rng - 0.5 if rng else 0) + 0.67 * val
        val = max(min(val, 0.999), -0.999)
        fish = 0.5 * math.log((1 + val) / (1 - val)) + 0.5 * fish
        res.append(fish)
        prev.append(res[-2] if len(res) > 1 else None)
    return prev if out == "trigger" else res


def tii(c: list, n: int) -> V:
    m = sma(c, n)
    half = max(1, n // 2)
    out = []
    for i in range(len(c)):
        if i + 1 < n + half or m[i] is None:
            out.append(None)
            continue
        pos = neg = 0.0
        for j in range(i + 1 - half, i + 1):
            if m[j] is None:
                continue
            d = c[j] - m[j]
            pos += max(d, 0)
            neg += max(-d, 0)
        out.append(50.0 if pos + neg == 0 else 100 * pos / (pos + neg))
    return out


def coppock(c: list, wma_n: int, long_roc: int, short_roc: int) -> V:
    a, b = roc(c, long_roc), roc(c, short_roc)
    return wma([None if x is None or y is None else x + y for x, y in zip(a, b)], wma_n)


def alligator(bs: list[dict], out: str) -> V:
    m = src(bs, "hl2")
    n, s = {"jaw": (13, 8), "teeth": (8, 5), "lips": (5, 3)}.get(out, (13, 8))
    return shift(rma(m, n), s)


def halftrend(bs: list[dict], amp: int, dev_mult: float, out: str) -> V:
    a = atr(bs, 100)
    trend, nxt, up, down = 0, 0, None, None
    max_low = bs[0]["l"] if bs else 0
    min_high = bs[0]["h"] if bs else 0
    res, dirs, prev_trend = [], [], None
    hs, ls = [b["h"] for b in bs], [b["l"] for b in bs]
    hma_, lma_ = sma(hs, amp), sma(ls, amp)
    for i, b in enumerate(bs):
        hp = max(hs[max(0, i + 1 - amp):i + 1])
        lp = min(ls[max(0, i + 1 - amp):i + 1])
        if nxt == 1:
            max_low = max(lp, max_low)
            if hma_[i] is not None and hma_[i] < max_low and b["c"] < (bs[i - 1]["l"] if i else b["l"]):
                trend, nxt, min_high = 1, 0, hp
        else:
            min_high = min(hp, min_high)
            if lma_[i] is not None and lma_[i] > min_high and b["c"] > (bs[i - 1]["h"] if i else b["h"]):
                trend, nxt, max_low = 0, 1, lp
        if trend == 0:
            up = (down if down is not None else max_low) if prev_trend is not None and prev_trend != 0 else (max_low if up is None else max(max_low, up))
        else:
            down = (up if up is not None else min_high) if prev_trend is not None and prev_trend != 1 else (min_high if down is None else min(min_high, down))
        prev_trend = trend
        res.append((up if trend == 0 else down) if a[i] is not None else None)
        dirs.append((1 if trend == 0 else -1) if a[i] is not None else None)
    return dirs if out == "direction" else res


# ---------------------------------------------------------------- candles / day levels
def _days(bs: list[dict]) -> list[str]:
    return [b.get("day") or "" for b in bs]


def day_levels(bs: list[dict], which: str, field: str) -> V:
    """which: 'prev' = previous trading day's candle; 'today' = today so far (open / high / low / close)."""
    days = _days(bs)
    agg: dict[str, dict] = {}
    order: list[str] = []
    out = []
    for b, d in zip(bs, days):
        if d not in agg:
            agg[d] = {"o": b["o"], "h": b["h"], "l": b["l"], "c": b["c"]}
            order.append(d)
        else:
            a = agg[d]
            a["h"], a["l"], a["c"] = max(a["h"], b["h"]), min(a["l"], b["l"]), b["c"]
        f = {"open": "o", "high": "h", "low": "l", "close": "c"}.get(field, "c")
        if which == "today":
            out.append(agg[d][f])
        else:
            out.append(agg[order[-2]][f] if len(order) >= 2 else None)
    return out


def cpr(bs: list[dict], out: str) -> V:
    h, l_, c = (day_levels(bs, "prev", f) for f in ("high", "low", "close"))
    res = []
    for x, y, z in zip(h, l_, c):
        if x is None:
            res.append(None)
            continue
        pp, bc = (x + y + z) / 3, (x + y) / 2
        tc = 2 * pp - bc
        res.append({"pivot": pp, "bc": min(bc, tc), "tc": max(bc, tc)}.get(out, pp))
    return res


def candle_at(bs: list[dict], hhmm: str, field: str) -> V:
    """Today's candle that starts at hh:mm; known once that candle has closed."""
    t = int(hhmm[:2]) * 60 + int(hhmm[3:5])
    f = {"open": "o", "high": "h", "low": "l", "close": "c"}.get(field, "c")
    got: dict[str, float] = {}
    out = []
    for b in bs:
        d = b.get("day")
        if d not in got and _mins(b.get("start", b["end"])) == t:
            got[d] = b[f]
        out.append(got.get(d))
    return out


def range_levels(bs: list[dict], t0: str, t1: str, out: str) -> V:
    """High / low of today's candles between t0 and t1 (inclusive start, exclusive end); known after t1."""
    a = int(t0[:2]) * 60 + int(t0[3:5])
    z = int(t1[:2]) * 60 + int(t1[3:5])
    rng: dict[str, list] = {}
    res = []
    for b in bs:
        d = b.get("day")
        m0, m1 = _mins(b.get("start", b["end"])), _mins(b["end"]) + 1
        if a <= m0 and m1 <= z:
            r = rng.setdefault(d, [b["h"], b["l"]])
            r[0], r[1] = max(r[0], b["h"]), min(r[1], b["l"])
        done = m1 >= z and d in rng
        res.append((rng[d][0] if out == "high" else rng[d][1]) if done else None)
    return res


def gap_pct(bs: list[dict]) -> V:
    o, pc = day_levels(bs, "today", "open"), day_levels(bs, "prev", "close")
    return [None if x is None or y is None or y == 0 else 100 * (x - y) / y for x, y in zip(o, pc)]


# ---------------------------------------------------------------- candle patterns (1 = yes, 0 = no)
def _parts(b):
    body = abs(b["c"] - b["o"])
    rng = b["h"] - b["l"] or 1e-9
    return body, rng, b["h"] - max(b["o"], b["c"]), min(b["o"], b["c"]) - b["l"]


def pattern(bs: list[dict], name: str) -> V:
    out = []
    for i, b in enumerate(bs):
        body, rng, up, lo = _parts(b)
        green, red = b["c"] > b["o"], b["c"] < b["o"]
        p = bs[i - 1] if i >= 1 else None
        q = bs[i - 2] if i >= 2 else None
        doji = body <= 0.1 * rng
        r = False
        if name == "doji":
            r = doji
        elif name == "dragonfly_doji":
            r = doji and up <= 0.1 * rng and lo >= 0.6 * rng
        elif name == "gravestone_doji":
            r = doji and lo <= 0.1 * rng and up >= 0.6 * rng
        elif name == "long_legged_doji":
            r = doji and up >= 0.3 * rng and lo >= 0.3 * rng
        elif name in ("bullish_hammer", "bearish_hammer"):
            r = body > 0 and lo >= 2 * body and up <= 0.1 * rng and (green if name.startswith("bull") else red)
        elif name in ("bullish_inverted_hammer", "bearish_inverted_hammer"):
            r = body > 0 and up >= 2 * body and lo <= 0.1 * rng and (green if name.startswith("bull") else red)
        elif name in ("bullish_marubozu", "bearish_marubozu"):
            r = body >= 0.9 * rng and (green if name.startswith("bull") else red)
        elif name in ("bullish_spinning_top", "bearish_spinning_top"):
            r = 0.1 * rng < body <= 0.3 * rng and up >= body and lo >= body and (green if name.startswith("bull") else red)
        elif name == "bullish_engulfing" and p:
            r = p["c"] < p["o"] and green and b["o"] <= p["c"] and b["c"] >= p["o"] and body > abs(p["c"] - p["o"])
        elif name == "bearish_engulfing" and p:
            r = p["c"] > p["o"] and red and b["o"] >= p["c"] and b["c"] <= p["o"] and body > abs(p["c"] - p["o"])
        elif name == "piercing_line" and p:
            r = p["c"] < p["o"] and green and b["o"] < p["c"] and (p["o"] + p["c"]) / 2 < b["c"] < p["o"]
        elif name == "dark_cloud_cover" and p:
            r = p["c"] > p["o"] and red and b["o"] > p["c"] and p["o"] < b["c"] < (p["o"] + p["c"]) / 2
        elif name in ("morning_star", "evening_star") and q:
            qb, qr, _, _ = _parts(q)
            pb, _, _, _ = _parts(p)
            if name == "morning_star":
                r = q["c"] < q["o"] and qb >= 0.5 * qr and pb <= 0.5 * qb and green and b["c"] > (q["o"] + q["c"]) / 2
            else:
                r = q["c"] > q["o"] and qb >= 0.5 * qr and pb <= 0.5 * qb and red and b["c"] < (q["o"] + q["c"]) / 2
        elif name == "three_white_soldiers" and q:
            r = all(x["c"] > x["o"] for x in (q, p, b)) and p["c"] > q["c"] and b["c"] > p["c"] \
                and q["o"] <= p["o"] <= q["c"] and p["o"] <= b["o"] <= p["c"]
        elif name == "three_black_crows" and q:
            r = all(x["c"] < x["o"] for x in (q, p, b)) and p["c"] < q["c"] and b["c"] < p["c"] \
                and q["c"] <= p["o"] <= q["o"] and p["c"] <= b["o"] <= p["o"]
        out.append(1.0 if r else 0.0)
    return out


def ha_pattern(bs: list[dict], name: str) -> V:
    hb = bs if bs and bs[0].get("ha") else heikin(bs)
    out = []
    for b in hb:
        body, rng, up, lo = _parts(b)
        g, rd = b["c"] > b["o"], b["c"] < b["o"]
        flat = 0.02 * rng
        r = {
            "ha_bullish": g, "ha_bearish": rd,
            "ha_very_bullish": g and lo <= flat, "ha_very_bearish": rd and up <= flat,
            "ha_bullish_indecision": g and up > flat and lo > flat and body <= 0.3 * rng,
            "ha_bearish_indecision": rd and up > flat and lo > flat and body <= 0.3 * rng,
        }.get(name, False)
        out.append(1.0 if r else 0.0)
    return out


PATTERNS = {"doji", "dragonfly_doji", "gravestone_doji", "long_legged_doji", "bullish_hammer", "bearish_hammer",
            "bullish_inverted_hammer", "bearish_inverted_hammer", "bullish_marubozu", "bearish_marubozu",
            "bullish_spinning_top", "bearish_spinning_top", "bullish_engulfing", "bearish_engulfing", "piercing_line",
            "dark_cloud_cover", "morning_star", "evening_star", "three_white_soldiers", "three_black_crows"}
HA_PATTERNS = {"ha_bullish", "ha_bearish", "ha_very_bullish", "ha_very_bearish", "ha_bullish_indecision", "ha_bearish_indecision"}

# types handled here (the engine still handles candle / number / pivot / dhigh / dlow / time / dow / dte)
TYPES = {"ema", "sma", "wma", "hma", "smma", "wilder", "rsi", "ma_rsi", "atr", "ma_atr", "supertrend", "macd", "bb", "keltner",
         "donchian", "adx", "cci", "stoch", "stoch_rsi", "williams_r", "roc", "aroon", "aroon_osc", "ao", "psar", "ichimoku",
         "chandelier", "fisher", "tii", "coppock", "alligator", "halftrend", "prev_candle", "prev_nth", "last_n",
         "prev_day", "today", "cpr", "candle_at", "orb", "range_breakout", "gap"} | PATTERNS | HA_PATTERNS


def compute(op: dict, bs: list[dict]) -> V:
    t = op.get("type")
    p = lambda k, d: op.get(k) if op.get(k) not in (None, "") else d  # noqa: E731
    n = int(p("period", 14))
    f = p("field", "close")
    out = p("out", "")
    c = src(bs, f)
    if t == "ema":
        return ema(c, n)
    if t == "sma":
        return sma(c, n)
    if t == "wma":
        return wma(c, n)
    if t == "hma":
        return hma(c, n)
    if t in ("smma", "wilder"):
        return rma(c, n)
    if t == "rsi":
        return rsi(src(bs, "close"), n)
    if t == "ma_rsi":
        return sma(rsi(src(bs, "close"), n), int(p("maPeriod", 9)))
    if t == "atr":
        return atr(bs, n)
    if t == "ma_atr":
        return sma(atr(bs, n), int(p("maPeriod", 9)))
    if t == "supertrend":
        return supertrend(bs, int(p("period", 7)), float(p("mult", 3)), out or "value")
    if t == "macd":
        return macd(c, int(p("fast", 12)), int(p("slow", 26)), int(p("signal", 9)), out or "macd")
    if t == "bb":
        return bollinger(c, int(p("period", 20)), float(p("mult", 2)), out or "middle")
    if t == "keltner":
        return keltner(bs, int(p("period", 20)), int(p("atrPeriod", 10)), float(p("mult", 2)), out or "middle")
    if t == "donchian":
        return donchian(bs, int(p("period", 20)), out or "middle")
    if t == "adx":
        return adx(bs, n, out or "adx")
    if t == "cci":
        return cci(bs, int(p("period", 20)))
    if t == "stoch":
        return stoch(bs, n, int(p("smoothK", 3)), int(p("dPeriod", 3)), out or "k")
    if t == "stoch_rsi":
        return stoch_rsi(src(bs, "close"), n, int(p("stochPeriod", 14)), int(p("smoothK", 3)), int(p("dPeriod", 3)), out or "k")
    if t == "williams_r":
        return williams_r(bs, n)
    if t == "roc":
        return roc(c, n)
    if t == "aroon":
        return aroon(bs, n, out or "up")
    if t == "aroon_osc":
        return aroon(bs, n, "osc")
    if t == "ao":
        return awesome(bs, int(p("fast", 5)), int(p("slow", 34)))
    if t == "psar":
        return psar(bs, float(p("start", 0.02)), float(p("inc", 0.02)), float(p("max", 0.2)))
    if t == "ichimoku":
        return ichimoku(bs, int(p("conv", 9)), int(p("base", 26)), int(p("spanB", 52)), int(p("disp", 26)), out or "conversion")
    if t == "chandelier":
        return chandelier(bs, int(p("period", 22)), float(p("mult", 3)), out or "long")
    if t == "fisher":
        return fisher(bs, int(p("period", 9)), out or "fisher")
    if t == "tii":
        return tii(c, int(p("period", 30)))
    if t == "coppock":
        return coppock(c, int(p("period", 10)), int(p("longRoc", 14)), int(p("shortRoc", 11)))
    if t == "alligator":
        return alligator(bs, out or "jaw")
    if t == "halftrend":
        return halftrend(bs, int(p("amplitude", 2)), float(p("mult", 2)), out or "value")
    if t == "prev_candle":
        return shift(c, 1)
    if t == "prev_nth":
        return shift(c, int(p("n", 2)))
    if t == "last_n":
        k = int(p("n", 5))
        return highest([b["h"] for b in bs], k) if (out or "high") == "high" else lowest([b["l"] for b in bs], k)
    if t == "prev_day":
        return day_levels(bs, "prev", f)
    if t == "today":
        return day_levels(bs, "today", f)
    if t == "cpr":
        return cpr(bs, out or "pivot")
    if t == "candle_at":
        return candle_at(bs, p("time", "09:15"), f)
    if t == "orb":
        m = int(p("minutes", 15))
        return range_levels(bs, "09:15", f"{(555 + m) // 60:02d}:{(555 + m) % 60:02d}", out or "high")
    if t == "range_breakout":
        return range_levels(bs, p("from", "09:15"), p("to", "10:15"), out or "high")
    if t == "gap":
        return gap_pct(bs)
    if t in PATTERNS:
        return pattern(bs, t)
    if t in HA_PATTERNS:
        return ha_pattern(bs, t)
    raise ValueError(f"unknown indicator {t}")
