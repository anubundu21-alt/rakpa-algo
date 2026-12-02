"""Object store for shared history files: Cloudflare R2 (S3 API) or a local folder (for testing).

Layout
  kv/<name>.json                      metadata (expiry lists, contract lists, trading days, futures)
  opt/<UND>/<EXPIRY>/<DAY>.bin        bundle: every stored contract of that expiry for that day
  idx/<KEY>/<YYYY-MM>.json.gz         index / VIX 1-min candles for a month
  private/token.json                  Upstox access token (bucket is private)

Bundle format: 4-byte header length + JSON header {"k": {key: [offset, length]}} + concatenated
per-contract zlib blobs (same encoding as the local optday table). length 0 = fetched, no trades.
"""
from __future__ import annotations

import gzip
import json
import os
import struct
import threading
from pathlib import Path


class LocalStore:
    def __init__(self, root: str):
        self.root = Path(root)

    def get(self, key: str) -> bytes | None:
        p = self.root / key
        return p.read_bytes() if p.exists() else None

    def exists(self, key: str) -> bool:
        return (self.root / key).exists()

    def size(self, key: str) -> int:
        p = self.root / key
        return p.stat().st_size if p.exists() else 0

    def put(self, key: str, data: bytes) -> None:
        p = self.root / key
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)


def env(k: str, default: str | None = None) -> str:
    """Read a setting, ignoring stray spaces, line breaks and quotes pasted into secret fields."""
    v = os.environ.get(k, default)
    if v is None:
        raise KeyError(k)
    return v.strip().strip('"').strip("'").strip()


def check_r2_settings() -> list[str]:
    """Describe malformed R2 settings without revealing them."""
    import re
    rules = {
        "R2_ACCOUNT_ID": (r"[0-9a-f]{32}", "32 characters, 0-9 and a-f (Cloudflare dashboard > R2 > Account ID)"),
        "R2_ACCESS_KEY_ID": (r"[0-9a-f]{32}", "32 characters, 0-9 and a-f"),
        "R2_SECRET_ACCESS_KEY": (r"[0-9a-f]{64}", "64 characters, 0-9 and a-f"),
        "R2_BUCKET": (r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", "lowercase bucket name, e.g. algosim-data"),
    }
    problems = []
    for k, (rx, want) in rules.items():
        v = env(k, "")
        if not re.fullmatch(rx, v):
            problems.append(f"{k} looks wrong (got {len(v)} characters{', contains upper-case' if v != v.lower() else ''}"
                            f"{', contains https://' if '://' in v else ''}); expected {want}")
    return problems


class R2Store:
    def __init__(self):
        bad = check_r2_settings()
        if bad:
            raise RuntimeError("R2 settings problem: " + " | ".join(bad))
        import boto3
        from botocore.config import Config

        self.bucket = env("R2_BUCKET")
        self.s3 = boto3.client(
            "s3",
            endpoint_url=f"https://{env('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com",
            aws_access_key_id=env("R2_ACCESS_KEY_ID"),
            aws_secret_access_key=env("R2_SECRET_ACCESS_KEY"),
            region_name="auto",
            config=Config(max_pool_connections=32, retries={"max_attempts": 3}),
        )

    def get(self, key: str) -> bytes | None:
        try:
            return self.s3.get_object(Bucket=self.bucket, Key=key)["Body"].read()
        except self.s3.exceptions.NoSuchKey:
            return None
        except Exception as e:  # noqa: BLE001
            if "NoSuchKey" in str(e) or "404" in str(e):
                return None
            raise

    def put(self, key: str, data: bytes) -> None:
        self.s3.put_object(Bucket=self.bucket, Key=key, Body=data)

    def exists(self, key: str) -> bool:
        return self.size(key) > 0

    def size(self, key: str) -> int:
        try:
            return int(self.s3.head_object(Bucket=self.bucket, Key=key)["ContentLength"])
        except Exception:  # noqa: BLE001
            return 0


_store = None
_lock = threading.Lock()


def get_store():
    """R2 when R2_BUCKET is set, a local folder when STORE_DIR is set, otherwise None (local-only mode)."""
    global _store
    with _lock:
        if _store is None:
            if os.environ.get("R2_BUCKET"):
                _store = R2Store()
            elif os.environ.get("STORE_DIR"):
                _store = LocalStore(os.environ["STORE_DIR"])
            else:
                _store = False
    return _store or None


# ---------------------------------------------------------------- encoding helpers
def pack_bundle(entries: dict[str, bytes]) -> bytes:
    header, body, off = {}, bytearray(), 0
    for k, blob in entries.items():
        header[k] = [off, len(blob)]
        body += blob
        off += len(blob)
    h = json.dumps({"k": header}, separators=(",", ":")).encode()
    return struct.pack("<I", len(h)) + h + bytes(body)


def unpack_bundle(data: bytes) -> dict[str, bytes]:
    n = struct.unpack_from("<I", data)[0]
    header = json.loads(data[4:4 + n])["k"]
    base = 4 + n
    return {k: data[base + o: base + o + ln] for k, (o, ln) in header.items()}


def pack_json(obj) -> bytes:
    return gzip.compress(json.dumps(obj, separators=(",", ":")).encode(), 6)


def unpack_json(data: bytes):
    return json.loads(gzip.decompress(data))


def kv_path(name: str) -> str:
    return "kv/" + name.replace(":", "/").replace("|", "_") + ".json"


def safe(key: str) -> str:
    return key.replace("|", "_").replace(" ", "_")
