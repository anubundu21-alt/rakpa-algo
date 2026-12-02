"""Black-76 (r=0) pricing shared by the simulator and the backtester."""
import math


def _n(x):
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def _pdf(x):
    return math.exp(-x * x / 2) / math.sqrt(2 * math.pi)


def price(F, K, T, v, cp):
    if T <= 0 or v <= 0:
        return max(0.0, (F - K) if cp == "CE" else (K - F))
    s = v * math.sqrt(T)
    d1 = (math.log(F / K) + s * s / 2) / s
    d2 = d1 - s
    return F * _n(d1) - K * _n(d2) if cp == "CE" else K * _n(-d2) - F * _n(-d1)


def iv(p, F, K, T, cp):
    intrinsic = max(0.0, (F - K) if cp == "CE" else (K - F))
    if p is None or T <= 0 or p <= intrinsic + 1e-6:
        return None
    lo, hi = 0.005, 4.0
    for _ in range(60):
        m = (lo + hi) / 2
        if price(F, K, T, m, cp) > p:
            hi = m
        else:
            lo = m
    return (lo + hi) / 2
