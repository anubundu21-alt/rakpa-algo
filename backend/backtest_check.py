"""Month-by-month sanity check of a backtest against independent daily data (runs in GitHub Actions on R2 data).

For each month: trades, entry signals, entries skipped for missing data, and the number of days whose daily
high broke the previous 20-day high (an independent count from exchange daily candles).
Usage: python -m backend.backtest_check [summary.md]
"""
from __future__ import annotations

import calendar
import sys
from datetime import date

from . import backtest as BT
from . import data as D

CLOSE = {"type": "candle", "field": "close"}
TURTLE = {
    "name": "Turtle", "type": "indicator", "interval": "1m", "chart": "candle", "startTime": "09:16", "squareOff": "15:15",
    "noTradeAfter": "15:00", "days": ["MON", "TUE", "WED", "THU", "FRI"], "transaction": "long", "join": "AND",
    "entry": [{"long": {"lhs": CLOSE, "op": "crosses_above", "rhs": {"type": "dhigh", "period": 20}},
               "short": {"lhs": CLOSE, "op": "crosses_below", "rhs": {"type": "dlow", "period": 20}}}],
    "useExit": False, "exit": [],
    "legs": [{"side": "BUY", "lots": 1, "optLong": "CE", "optShort": "PE", "opt": "CE", "expiry": "WEEKLY",
              "strike": {"mode": "ATM_PT", "value": 0}, "sl": 30, "tp": 0}],
    "maxTrades": 1, "dayProfit": 0, "dayLoss": 0,
    "trendStop": {"on": True, "atrPeriod": 20, "atrMult": 2, "trailDays": 10, "carry": True}, "sizing": {"mode": "fixed"},
}


def main(out: str | None) -> None:
    lines = ["## Turtle backtest check (1 lot, ATM CE, SL 30%)", ""]
    today = D.today_ist()
    for und in ("NIFTY", "BANKNIFTY"):
        rows = D.daily_candles(und)
        dc = BT.Daily(rows)
        lines += [f"### {und}", "", "| Month | Days | Trades | P&L | Signals | Skipped (no data) | Breakout days (independent) | First skip note |",
                  "|---|---|---|---|---|---|---|---|"]
        st, s = None, {**TURTLE, "index": und}
        y, m = 2025, 1
        while date(y, m, 1) <= today:
            a, b = f"{y}-{m:02d}-01", f"{y}-{m:02d}-{calendar.monthrange(y, m)[1]}"
            try:
                r = BT.run({**s, "_state": st}, a, b)
                st = r["state"]
                bo = sum(1 for x in rows if a <= x[0] <= b and (h := dc.high(x[0], 20)) and x[2] > h)
                sk = sum(d.get("skipped", 0) for d in r["days"])
                note = next((w for w in r["warnings"] if "skipped" in w), "")
                lines.append(f"| {a[:7]} | {len(r['days'])} | {len(r['trades'])} | {sum(t['pnl'] for t in r['trades']):,.0f} | "
                             f"{sum(d.get('signals', 0) for d in r['days'])} | {sk} | {bo} | {note} |")
            except Exception as e:  # noqa: BLE001
                st = None
                lines.append(f"| {a[:7]} | error: {e} |")
            print(lines[-1], flush=True)
            y, m = (y + 1, 1) if m == 12 else (y, m + 1)
        lines.append("")
    if out:
        with open(out, "a") as f:
            f.write("\n".join(lines) + "\n")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else None)
