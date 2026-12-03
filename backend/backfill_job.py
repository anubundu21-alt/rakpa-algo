"""Full-history download as a one-shot job (GitHub Actions).

    python -m backend.backfill_job

Downloads every stored-range contract from Oct 2024 to today and uploads it to R2. Resumable:
anything already in R2 is skipped, so if the job hits GitHub's time limit, just run it again.
Needs the Upstox token in R2 (the admin connects Upstox on the website that day).
"""
from __future__ import annotations

import sys
import time

from dotenv import load_dotenv

from . import backfill as BF
from . import data as D

load_dotenv(D.ROOT / ".env")


def main() -> None:
    if not D.token():
        sys.exit("Upstox login failed - check UPSTOX_PIN / UPSTOX_TOTP_SECRET secrets: " + str(D._auto.get("error")))
    D._tl.bg = True
    t0 = time.time()
    import os
    BF.DEADLINE = t0 + float(os.environ.get("JOB_MINUTES", "320")) * 60  # stop cleanly before GitHub's limit
    ok = False
    for attempt in range(20):
        ok = BF._one_pass()
        s = BF.status
        print(f"pass {attempt + 1}: {s['state']} {s['done']}/{s['total']} {s.get('error') or ''}", flush=True)
        if ok:
            break
        time.sleep(30)
    BF._maybe_upload(force=True)
    print(f"finished in {(time.time() - t0) / 60:.0f} min: {BF.status}")
    if BF.status.get("state") == "timeup":  # more to download: the workflow starts the next run right away
        out = os.environ.get("GITHUB_OUTPUT")
        if out:
            with open(out, "a") as f:
                f.write("more=1\n")
        return
    if not ok or BF.status.get("state") != "complete":
        sys.exit(1)


if __name__ == "__main__":
    main()
