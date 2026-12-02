"""Upload the local history cache to the shared store (Cloudflare R2) as day bundles.

    python -m backend.r2sync            # export everything that changed since the last run

Resumable and incremental: a local manifest of content hashes skips unchanged files; changed
bundles are merged with what is already in R2, so runs from different machines never drop data.
"""
from __future__ import annotations

import hashlib
import json
import sys
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

from dotenv import load_dotenv

from . import data as D
from .store import get_store, kv_path, pack_bundle, pack_json, safe, unpack_bundle, unpack_json

load_dotenv(D.ROOT / ".env")


def _key_folders() -> dict[str, tuple[str, str]]:
    meta: dict[str, tuple[str, str]] = {}
    with D._lock:
        rows = D._db.execute("SELECT k, v FROM kv WHERE k LIKE 'contracts:%' OR k LIKE 'future:%' OR k='master'").fetchall()
    for k, v in rows:
        v = json.loads(v)
        if k.startswith("contracts:"):
            _, und, exp = k.split(":")
            for c in v:
                meta[c["key"]] = (und, exp)
        elif k.startswith("future:") and v:
            meta[v["key"]] = (k.split(":")[1], "FUT-" + v["expiry"])
        elif k == "master":
            for x in v:
                if x["type"] == "FUT":
                    meta[x["key"]] = (x["und"], "FUT-" + x["expiry"])
    return meta


def export(verbose: bool = True) -> dict:
    st = get_store()
    if not st:
        sys.exit("No store configured: set R2_* variables (or STORE_DIR for a local test) in .env")
    import os
    mkey = "r2:manifest:" + (os.environ.get("R2_BUCKET") or os.environ.get("STORE_DIR", ""))  # one per store
    manifest: dict = D.kv_get(mkey) or {}
    stats = {"uploaded": 0, "skipped": 0}
    jobs: list[tuple[str, bytes, str]] = []  # (path, data, kind)

    # metadata
    with D._lock:
        kvs = D._db.execute("SELECT k, v, ts FROM kv").fetchall()
    for k, v, ts in kvs:
        if k.startswith(D.PERSIST_KV):
            jobs.append((kv_path(k), pack_json({"ts": ts, "v": json.loads(v)}), "kv"))

    # option + future bundles, one per (underlying, expiry, day)
    meta = _key_folders()
    groups: dict[tuple[str, str], list[str]] = defaultdict(list)
    for key, m in meta.items():
        groups[m].append(key)
    for (und, folder), keys in groups.items():
        per_day: dict[str, dict[str, bytes]] = defaultdict(dict)
        for i in range(0, len(keys), 500):
            chunk = keys[i:i + 500]
            q = ",".join("?" * len(chunk))
            with D._lock:
                for key, day in D._db.execute(f"SELECT key, day FROM fetched WHERE key IN ({q})", chunk):
                    per_day[day].setdefault(key, b"")
                for key, day, blob in D._db.execute(f"SELECT key, day, data FROM optday WHERE key IN ({q})", chunk):
                    per_day[day][key] = blob
        for day, ents in per_day.items():
            jobs.append((f"opt/{und}/{folder}/{day}.bin", pack_bundle(dict(sorted(ents.items()))), "opt"))

    # index / VIX month files
    with D._lock:
        idx_keys = [r[0] for r in D._db.execute("SELECT DISTINCT key FROM candles")]
    for key in idx_keys:
        with D._lock:
            rows = D._db.execute("SELECT ts, o, h, l, c, v, oi FROM candles WHERE key=? ORDER BY ts", (key,)).fetchall()
            days = [r[0] for r in D._db.execute("SELECT day FROM fetched WHERE key=?", (key,))]
        by_m: dict[str, dict] = defaultdict(lambda: {"rows": [], "days": []})
        for r in rows:
            by_m[datetime.fromtimestamp(r[0], D.IST).strftime("%Y-%m")]["rows"].append(list(r))
        for x in days:
            by_m[x[:7]]["days"].append(x)
        for mon, obj in by_m.items():
            obj["days"].sort()
            jobs.append((f"idx/{safe(key)}/{mon}.json.gz", pack_json(obj), "idx"))

    def run(job):
        path, data, kind = job
        h = hashlib.sha1(data).hexdigest()
        if manifest.get(path) == h:
            return path, h, False
        if kind == "opt":  # merge with what is already there (e.g. added by the daily job)
            remote = st.get(path)
            if remote:
                ents = unpack_bundle(remote)
                ents.update({k: b for k, b in unpack_bundle(data).items() if b or k not in ents})
                data = pack_bundle(dict(sorted(ents.items())))
        elif kind == "idx":
            remote = st.get(path)
            if remote:
                r, l = unpack_json(remote), unpack_json(data)
                rows = {x[0]: x for x in r["rows"]}
                rows.update({x[0]: x for x in l["rows"]})
                data = pack_json({"rows": [rows[t] for t in sorted(rows)], "days": sorted(set(r["days"]) | set(l["days"]))})
        st.put(path, data)
        return path, h, True

    t0 = time.time()
    with ThreadPoolExecutor(16) as ex:
        for n, (path, h, up) in enumerate(ex.map(run, jobs), 1):
            manifest[path] = h
            stats["uploaded" if up else "skipped"] += 1
            if verbose and n % 500 == 0:
                print(f"  {n}/{len(jobs)} files ({stats['uploaded']} uploaded)", flush=True)
                D.kv_set(mkey, manifest)
    D.kv_set(mkey, manifest)
    stats["files"] = len(jobs)
    stats["seconds"] = round(time.time() - t0, 1)
    if verbose:
        print(stats)
    return stats


if __name__ == "__main__":
    export()
