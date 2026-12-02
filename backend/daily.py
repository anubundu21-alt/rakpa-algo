"""Daily job (GitHub Actions, after market close): pull today's data from Upstox and publish it to R2.

Needs the Upstox token in R2 (saved automatically when you log in to the app that day).
Covers the last 7 days, so a missed day is caught up on the next run.
"""
from __future__ import annotations

import sys
from datetime import timedelta

from dotenv import load_dotenv

from . import data as D

load_dotenv(D.ROOT / ".env")


def main() -> None:
    if not D.token():
        sys.exit("Upstox login failed - check UPSTOX_PIN / UPSTOX_TOTP_SECRET secrets: " + str(D._auto.get("error")))
    today = D.today_ist()
    D._tl.bg = True
    for und in ("NIFTY", "BANKNIFTY"):
        D._mem.clear()
        days = D._trading_days_fetch(und, None)  # fresh trading-day list
        D.kv_set(f"days:{und}", days)
        D.kv_set(f"expired_expiries:{und}", sorted(D.api("/v2/expired-instruments/expiries", {"instrument_key": D.INDICES[und]["key"]}) or []))
        last = max(x for x in days if x <= today.isoformat())
        d = D.date.fromisoformat(last)
        idx = D.INDICES[und]["key"]
        for key in (idx, D.VIX_KEY):
            D._fetch(key, d, False, None)
        spot = D.last_values([idx], D.ist_ts(d, 15, 29), D.ist_ts(d, 9, 15))[idx][0]
        fc = D.future_for(und, d)
        if fc:
            D._fetch(fc["key"], d, fc["expired"], D.date.fromisoformat(fc["expiry"]))
        exps = [e for e in D.all_expiries(und) if (d - timedelta(days=7)).isoformat() <= e <= (d + timedelta(days=35)).isoformat()]
        for e in exps:
            cons = D.option_contracts(und, e)
            strikes = sorted({c["strike"] for c in cons})
            if not strikes:
                continue
            i = min(range(len(strikes)), key=lambda j: abs(strikes[j] - spot))
            keep = set(strikes[max(0, i - 40): i + 40])
            ed = D.date.fromisoformat(e)
            n = 0
            for c in cons:
                if c["strike"] in keep:
                    try:
                        D._fetch(c["key"], min(d, ed), D.is_expired(und, e), ed)
                        n += 1
                    except D.ApiError as ex:
                        print("skip", c["key"], ex)
            print(f"{und} {e}: {n} contracts", flush=True)
    from .r2sync import export
    export()


if __name__ == "__main__":
    main()
