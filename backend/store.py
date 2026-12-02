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


class R2Store:
    def __init__(self):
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
