"""Which dates are fully stored in R2?

A trading day is "ready" when R2 has that day's index candles and the option day-file for
the nearest expiry (the one the website opens by default). Run:  python -m backend.coverage
"""
from __future__ import annotations

import sys
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

from dotenv import load_dotenv

from . import data as D
from .store import get_store, safe, unpack_json

load_dotenv(D.ROOT / ".env")
_cache: dict = {"t": 0, "v": None}


def compute(max_age: float = 600) -> dict:
    if _cache["v"] and time.time() - _cache["t"] < max_age:
        return _cache["v"]
    st = get_store()
    if not st:
        return {"error": "no store configured"}
    # every option day-file in R2: und -> expiry -> set(days)
    opt: dict[str, dict[str, set]] = defaultdict(lambda: defaultdict(set))
    pag = st.s3.get_paginator("list_objects_v2")
    size: dict[str, list] = defaultdict(lambda: [0, 0])  # prefix -> [files, bytes]
    for pre in ("idx/", "kv/", "users/", "private/"):
        for page in pag.paginate(Bucket=st.bucket, Prefix=pre):
            for o in page.get("Contents", []):
                size[pre.rstrip("/")][0] += 1
                size[pre.rstrip("/")][1] += o["Size"]
    for page in pag.paginate(Bucket=st.bucket, Prefix="opt/"):
        for o in page.get("Contents", []):
            size["opt/" + o["Key"].split("/")[1]][0] += 1
            size["opt/" + o["Key"].split("/")[1]][1] += o["Size"]
            parts = o["Key"].split("/")  # opt/UND/EXPIRY/DAY.bin
            if len(parts) == 4 and not parts[2].startswith("FUT"):
                opt[parts[1]][parts[2]].add(parts[3][:10])
    out = {"generated": time.strftime("%Y-%m-%d %H:%M"), "indices": {},
           "size": {k: {"files": v[0], "mb": round(v[1] / 1e6, 1)} for k, v in sorted(size.items())},
           "totalMB": round(sum(v[1] for v in size.values()) / 1e6, 1)}
    today = D.today_ist().isoformat()
    for und in ("NIFTY", "BANKNIFTY"):
        days = [x for x in (D.kv_get(f"days:{und}") or []) if x >= "2024-10-01" and x <= today]
        months = sorted({x[:7] for x in days})
        key = D.INDICES[und]["key"]

        def idx_days(mon):
            data = st.get(f"idx/{safe(key)}/{mon}.json.gz")
            if not data:
                return set()
            obj = unpack_json(data)
            have = {D.datetime.fromtimestamp(r[0], D.IST).date().isoformat() for r in obj["rows"]}
            return have
        with ThreadPoolExecutor(16) as ex:
            idx_have = set().union(*ex.map(idx_days, months)) if months else set()
        exps = sorted(set(D.all_expiries(und)) | set(opt[und]))
        per_month: dict[str, dict] = {}
        for x in days:
            nearest = next((e for e in exps if e >= x), None)
            ok_idx = x in idx_have
            ok_opt = bool(nearest) and x in opt[und].get(nearest, set())
            m = per_month.setdefault(x[:7], {"trading": 0, "ready": 0, "missing": []})
            m["trading"] += 1
            if ok_idx and ok_opt:
                m["ready"] += 1
            else:
                m["missing"].append(x)
                m.setdefault("why", []).append(f"{x}: " + ("no index" if not ok_idx else "")
                                               + ("" if ok_opt else f" no options for expiry {nearest}"
                                                  f" (expiry has {len(opt[und].get(nearest, ()))} day files)"))
        tot = sum(m["trading"] for m in per_month.values())
        rdy = sum(m["ready"] for m in per_month.values())
        out["indices"][und] = {"ready": rdy, "trading": tot, "pct": round(100 * rdy / tot, 1) if tot else 0,
                               "months": per_month}
    _cache.update(t=time.time(), v=out)
    return out


def markdown(cov: dict) -> str:
    lines = [f"### Data in R2 (generated {cov.get('generated')})", "",
             f"**Total stored: {cov.get('totalMB')} MB** – " + ", ".join(f"{k}: {v['mb']} MB ({v['files']} files)" for k, v in cov.get("size", {}).items()), ""]
    for und, v in cov.get("indices", {}).items():
        lines += [f"**{und}: {v['ready']}/{v['trading']} trading days ready ({v['pct']}%)**", "",
                  "| Month | Ready | Missing days |", "|---|---|---|"]
        for mon, m in sorted(v["months"].items()):
            miss = ", ".join(x[8:] for x in m["missing"][:12]) + (" …" if len(m["missing"]) > 12 else "")
            lines.append(f"| {mon} | {m['ready']}/{m['trading']} | {miss or '—'} |")
        lines.append("")
        why = [w for m in v["months"].values() for w in m.get("why", [])]
        if why:
            lines += ["<details><summary>Why days are missing</summary>", "", *[f"- {w}" for w in why], "", "</details>", ""]
    return "\n".join(lines)


if __name__ == "__main__":
    cov = compute(0)
    md = markdown(cov)
    print(md)
    if len(sys.argv) > 1:  # e.g. $GITHUB_STEP_SUMMARY
        with open(sys.argv[1], "a") as f:
            f.write(md + "\n")
