"""AlgoSim backend: Upstox login + options simulator API."""
from __future__ import annotations

import hashlib as _hashlib
import json as _json
from datetime import timedelta as _td

import bisect
import json
import math
import os
import time
from datetime import date, datetime
from pathlib import Path
from urllib.parse import urlencode

import httpx
from dotenv import load_dotenv
from fastapi import BackgroundTasks, FastAPI, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import backfill as BF
from . import data as D

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")
REQUIRED_ENV = ["UPSTOX_API_KEY", "UPSTOX_API_SECRET", "UPSTOX_REDIRECT_URI"]
if os.environ.get("VERCEL"):
    REQUIRED_ENV += ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET"]
MISSING_ENV = [k for k in REQUIRED_ENV if not os.environ.get(k)]
if os.environ.get("VERCEL") and not (os.environ.get("APP_USERS") or os.environ.get("APP_PASSWORD")):
    MISSING_ENV.append("APP_USERS")
API_KEY = os.environ.get("UPSTOX_API_KEY", "")
API_SECRET = os.environ.get("UPSTOX_API_SECRET", "")
REDIRECT = os.environ.get("UPSTOX_REDIRECT_URI", "")
DIST = ROOT / "frontend" / "dist"
YEAR = 365 * 86400

app = FastAPI()

# ---------------------------------------------------------------- user accounts
# APP_USERS="rakesh:pass1,priya:pass2"   ADMIN_USERS="rakesh"  (admins manage the Upstox connection)
# Fallback: APP_PASSWORD alone -> one admin account "admin".
import hashlib as _hl
import hmac as _hmac

USERS: dict[str, str] = {}
for _pair in os.environ.get("APP_USERS", "").split(","):
    if ":" in _pair:
        _u, _p = _pair.split(":", 1)
        USERS[_u.strip().lower()] = _p.strip()
ADMINS = {a.strip().lower() for a in os.environ.get("ADMIN_USERS", "").split(",") if a.strip()}
if os.environ.get("APP_PASSWORD"):
    USERS.setdefault("admin", os.environ["APP_PASSWORD"])
    ADMINS.add("admin")
if USERS and not ADMINS:
    ADMINS.add(next(iter(USERS)))  # first user is admin by default
AUTH_ON = bool(USERS)
_COOKIE = "algosim_auth"
_SECRET = (API_SECRET + os.environ.get("R2_SECRET_ACCESS_KEY", "") + "algosim").encode()


def _sign(user: str) -> str:
    # includes the password so changing it logs that user out everywhere
    mac = _hmac.new(_SECRET, f"{user}|{USERS.get(user, '')}".encode(), _hl.sha256).hexdigest()
    return f"{user}|{mac}"


def current_user(request: Request) -> str | None:
    if not AUTH_ON:
        return "local"
    raw = request.cookies.get(_COOKIE, "")
    user = raw.split("|", 1)[0]
    if user in USERS and _hmac.compare_digest(raw, _sign(user)):
        return user
    return None


def is_admin(user: str | None) -> bool:
    return user == "local" or (user is not None and user in ADMINS)


@app.middleware("http")
async def _require_login(request: Request, call_next):
    p = request.url.path
    if MISSING_ENV and p != "/api/meta":
        return JSONResponse({"error": "config", "detail": "Server setup incomplete: " + ", ".join(MISSING_ENV)}, status_code=503)
    user = current_user(request)
    request.state.user = user
    open_paths = ("/api/auth", "/api/meta", "/api/logout")
    if (p.startswith("/api/") or p in ("/login", "/callback")) and p not in open_paths and user is None:
        return JSONResponse({"error": "needauth", "detail": "Please sign in"}, status_code=401)
    if p in ("/login", "/callback", "/api/backfill") and not is_admin(user):
        return JSONResponse({"error": "forbidden", "detail": "Admins only"}, status_code=403)
    resp = await call_next(request)
    if p.startswith("/api/"):  # never let the shared CDN keep signed-in data (cache hits skip this check)
        resp.headers["CDN-Cache-Control"] = resp.headers["Vercel-CDN-Cache-Control"] = "no-store"
        if "public" in resp.headers.get("Cache-Control", ""):
            resp.headers["Cache-Control"] = resp.headers["Cache-Control"].replace("public", "private")
    return resp


class AuthReq(BaseModel):
    username: str = "admin"
    password: str


@app.post("/api/auth")
def auth(req: AuthReq):
    u = req.username.strip().lower()
    if not AUTH_ON or u not in USERS or not _hmac.compare_digest(req.password, USERS[u]):
        return JSONResponse({"error": "badpassword", "detail": "Wrong username or password"}, status_code=401)
    r = JSONResponse({"ok": True, "user": u})
    r.set_cookie(_COOKIE, _sign(u), max_age=30 * 86400, httponly=True, samesite="lax", secure=D.ON_VERCEL)
    return r


@app.post("/api/logout")
def logout():
    r = JSONResponse({"ok": True})
    r.delete_cookie(_COOKIE)
    return r


@app.on_event("startup")
def _start_backfill():
    if not D.ON_VERCEL and not os.environ.get("NO_BACKFILL"):
        BF.start()


@app.get("/api/debug/threads")
def _threads():
    import sys
    import traceback
    return {t.name: "".join(traceback.format_stack(sys._current_frames()[t.ident])[-6:])
            for t in __import__("threading").enumerate() if t.name == "backfill" and t.ident in sys._current_frames()}


@app.get("/api/backfill")
def backfill_status():
    st = dict(BF.status)
    st["pct"] = round(100 * st["done"] / st["total"], 1) if st["total"] else 0
    try:
        st["dbMB"] = round(D.DB_FILE.stat().st_size / 1e6)
    except OSError:
        st["dbMB"] = None
    if st.get("started") and st["done"] and st["state"] == "running" and st["phase"] == "option contracts":
        rate = st["done"] / max(time.time() - st["started"], 1)
        st["etaMin"] = round((st["total"] - st["done"]) / max(rate, 1e-6) / 60)
    return st


@app.exception_handler(D.AuthError)
def _auth(request: Request, e: D.AuthError):
    if not is_admin(getattr(request.state, "user", None)):
        return JSONResponse({"error": "nodata", "detail": "Data for this date is not available yet. Please try another date."}, status_code=503)
    return JSONResponse({"error": "auth", "detail": str(e)}, status_code=401)


@app.exception_handler(D.RateLimited)
def _rl(_: Request, e: D.RateLimited):
    return JSONResponse({"error": "ratelimit", "detail": str(e), "retryAfter": max(2, round(e.retry_after))}, status_code=429)


@app.exception_handler(D.ApiError)
def _apierr(_: Request, e: D.ApiError):
    return JSONResponse({"error": "upstox", "detail": str(e)}, status_code=502)


# ---------------------------------------------------------------- login
@app.get("/login")
def login():
    q = urlencode({"response_type": "code", "client_id": API_KEY, "redirect_uri": REDIRECT})
    return RedirectResponse(f"{D.BASE}/v2/login/authorization/dialog?{q}")


@app.get("/callback")
def callback(code: str):
    r = httpx.post(
        f"{D.BASE}/v2/login/authorization/token",
        data={"code": code, "client_id": API_KEY, "client_secret": API_SECRET,
              "redirect_uri": REDIRECT, "grant_type": "authorization_code"},
        headers={"Accept": "application/json"},
    )
    j = r.json()
    if "access_token" not in j:
        return HTMLResponse(f"<h3>Login failed</h3><pre>{j}</pre>", status_code=400)
    D.save_token(j)
    BF.start()
    return RedirectResponse("/")


# ---------------------------------------------------------------- black-76 (r=0)
from .pricing import _n, _pdf, greeks, price, iv  # noqa: E402,F401


# ---------------------------------------------------------------- helpers
def parse_ts(s: str, und: str):
    """'YYYY-MM-DDTHH:MM' (IST) -> (trading day, epoch secs, normalized string)."""
    dt = datetime.fromisoformat(s[:16])
    days = D.trading_days(und)
    ds = dt.date().isoformat()
    i = bisect.bisect_right(days, ds) - 1
    d = date.fromisoformat(days[max(i, 0)])
    mins = min(max(dt.hour * 60 + dt.minute, 9 * 60 + 15), 15 * 60 + 59)
    hh, mm = divmod(mins, 60)
    return d, D.ist_ts(d, hh, mm), f"{d.isoformat()}T{hh:02d}:{mm:02d}"


def expiry_T(expiry: str, t: int) -> float:
    e = D.ist_ts(date.fromisoformat(expiry), 15, 30)
    return max(e - t, 300) / YEAR


def strike_step(strikes: list[float], spot: float) -> float:
    s = sorted(set(strikes))
    i = bisect.bisect_left(s, spot)
    near = s[max(0, i - 6): i + 6]
    diffs = [b - a for a, b in zip(near, near[1:]) if b - a > 0]
    return min(diffs) if diffs else 50


def settlement(und: str, expiry: str) -> float | None:
    """Index close on expiry day (used to settle expired option legs at intrinsic value)."""
    ed = date.fromisoformat(expiry)
    key = D.INDICES[und]["key"]
    D.ensure([(key, False, None)], ed)
    v = D.last_values([key], D.ist_ts(ed, 15, 30), D.ist_ts(ed, 9, 15)).get(key)
    return v[0] if v else None


def intrinsic(S: float, K: float, cp: str) -> float:
    return max(0.0, S - K) if cp == "CE" else max(0.0, K - S)


class Leg(BaseModel):
    expiry: str
    strike: float
    type: str


class StateReq(BaseModel):
    index: str = "NIFTY"
    ts: str
    expiry: str | None = None
    legs: list[Leg] = []
    width: int = 40
    live: bool = False


def _forward(und, expiry, contracts, spot, t, d, quotes):
    """Synthetic forward from put-call parity at the strike nearest spot."""
    by = {(c["strike"], c["type"]): c["key"] for c in contracts}
    strikes = sorted({c["strike"] for c in contracts})
    if not strikes:
        return spot
    near = sorted(strikes, key=lambda k: abs(k - spot))[:12]
    fwds = []
    for k in near:
        ce, pe = quotes.get(by.get((k, "CE"))), quotes.get(by.get((k, "PE")))
        if ce and pe and abs(ce[2] - pe[2]) <= 600:  # both traded within 10 min of each other
            fwds.append(k + ce[0] - pe[0])
        if len(fwds) == 3:
            break
    if fwds:
        return sorted(fwds)[len(fwds) // 2]
    return spot


@app.post("/api/state")
def state(req: StateReq, request: Request, background: BackgroundTasks):
    und = req.index
    background.add_task(_flush_writeback)
    if req.live:
        if not is_admin(getattr(request.state, "user", None)):
            return JSONResponse({"error": "forbidden", "detail": "Live mode is not available"}, status_code=403)
        return live_state(req)
    d, t, tsn = parse_ts(req.ts, und)
    day0 = D.ist_ts(d, 9, 15)
    idx_key = D.INDICES[und]["key"]
    from concurrent.futures import ThreadPoolExecutor as _TP
    with _TP(4) as ex:
        f_idx = ex.submit(D.ensure, [(idx_key, False, None), (D.VIX_KEY, False, None)], d)
        f_fc = ex.submit(D.future_for, und, d)
        f_exps = ex.submit(D.all_expiries, und)
        f_idx.result()
        fc_pre, exps_pre = f_fc.result(), f_exps.result()
        exp0 = req.expiry if req.expiry and req.expiry >= d.isoformat() else next((e for e in exps_pre if e >= d.isoformat()), None)
        f_con = ex.submit(D.option_contracts, und, exp0) if exp0 else None
        if fc_pre:
            f_fut = ex.submit(D.ensure, [(fc_pre["key"], fc_pre["expired"], date.fromisoformat(fc_pre["expiry"]))], d, True)
        if f_con:
            f_con.result()
    base = D.last_values([idx_key, D.VIX_KEY], t, day0)
    if idx_key not in base:
        return JSONResponse({"error": "nodata", "detail": f"No index data for {d}"}, status_code=404)
    spot = base[idx_key][0]
    vix = base.get(D.VIX_KEY, (None,))[0]

    fut = None
    fc = D.future_for(und, d)
    if fc:
        D.ensure([(fc["key"], fc["expired"], date.fromisoformat(fc["expiry"]))], d, best_effort=True)
        fv = D.last_values([fc["key"]], t, day0).get(fc["key"])
        if fv:
            fut = {"expiry": fc["expiry"], "price": fv[0]}

    exps = [e for e in D.all_expiries(und) if e >= d.isoformat()][:12]
    expiry = req.expiry if req.expiry in exps else exps[0]

    # ---- chain for selected expiry
    contracts = D.option_contracts(und, expiry)
    strikes = sorted({c["strike"] for c in contracts})
    i = bisect.bisect_left(strikes, spot)
    window = strikes if req.width >= 999 else strikes[max(0, i - req.width): i + req.width]
    wset = set(window)
    sel = [c for c in contracts if c["strike"] in wset]
    exp_d = date.fromisoformat(expiry)
    expired = D.is_expired(und, expiry)
    # fast path: near-ATM strikes synchronously, the rest of the window in the background
    near = set(strikes[max(0, i - 8): i + 8])
    items = [(c["key"], expired, exp_d) for c in sel]
    try:
        D.ensure([x for x, c in zip(items, sel) if c["strike"] in near], d, best_effort=True, prefer_store=D.ON_VERCEL)
    except D.RateLimited:
        pass
    pending = D.prefetch(items, d)
    if D.ON_VERCEL:
        pending = 0  # the website never waits/polls for missing strikes; the GitHub jobs fill R2
    q = D.last_values([c["key"] for c in sel], t, day0)
    F = _forward(und, expiry, sel, spot, t, d, q)
    T = expiry_T(expiry, t)
    rows = {}
    for c in sel:
        v = q.get(c["key"])
        cell = None
        if v:
            vol = iv(v[0], F, c["strike"], T, c["type"])
            g = greeks(F, c["strike"], T, vol, c["type"])
            cell = {"ltp": v[0], "oi": v[1], "iv": vol, "delta": round(g["delta"], 2), "gamma": g["gamma"], "theta": g["theta"], "vega": g["vega"], "age": t - v[2]}
        rows.setdefault(c["strike"], {"strike": c["strike"]})[c["type"].lower()] = cell
    for k, r in rows.items():
        itm = "ce" if k < F else "pe"
        otm = "pe" if itm == "ce" else "ce"
        a, b = r.get(itm), r.get(otm)
        if a and b and b.get("iv") and (a.get("iv") is None or a["age"] > 300 or b["age"] < a["age"]):
            g = greeks(F, k, T, b["iv"], itm.upper())
            a.update({"iv": b["iv"], "delta": round(g["delta"], 2), "gamma": g["gamma"], "theta": g["theta"], "vega": g["vega"], "ivFrom": "otm"})
    chain = [rows[k] for k in sorted(rows)]
    lot = sel[0]["lot"] if sel else contracts[0]["lot"] if contracts else 1

    # ---- legs
    legs_out = []
    fwd_cache = {expiry: F}
    for leg in req.legs:
        try:
            lc = D.option_contracts(und, leg.expiry)
            key = next((c["key"] for c in lc if c["strike"] == leg.strike and c["type"] == leg.type), None)
            if not key:
                legs_out.append({"error": "contract not found"})
                continue
            le = D.is_expired(und, leg.expiry)
            led = date.fromisoformat(leg.expiry)
            need = [(key, le, led)]
            if leg.expiry not in fwd_cache:
                ls = sorted({c["strike"] for c in lc})
                atm = min(ls, key=lambda k: abs(k - spot))
                need += [(c["key"], le, led) for c in lc if c["strike"] == atm]
            if leg.expiry < d.isoformat():
                sp = settlement(und, leg.expiry)
                if sp is None:
                    legs_out.append({"error": "expired", "key": key})
                else:
                    legs_out.append({"key": key, "ltp": round(intrinsic(sp, leg.strike, leg.type), 2), "settled": True, "settle": sp,
                                     "iv": 0, "F": sp, "T": 0, "lot": next(c["lot"] for c in lc if c["key"] == key),
                                     "delta": 0, "gamma": 0, "theta": 0, "vega": 0})
                continue
            D.ensure(need, d)
            lq = D.last_values([n[0] for n in need], t, day0)
            if leg.expiry not in fwd_cache:
                fwd_cache[leg.expiry] = _forward(und, leg.expiry, [c for c in lc if c["key"] in lq], spot, t, d, lq)
            lF = fwd_cache[leg.expiry]
            lT = expiry_T(leg.expiry, t)
            v = lq.get(key)
            ltp = v[0] if v else None
            vol = iv(ltp, lF, leg.strike, lT, leg.type) if ltp is not None else None
            if vol is None:
                vol = (vix or 15) / 100
            g = greeks(lF, leg.strike, lT, vol, leg.type)
            legs_out.append({"key": key, "ltp": ltp, "iv": vol, "F": lF, "T": lT, "lot": next(c["lot"] for c in lc if c["key"] == key), **g})
        except Exception as e:  # noqa: BLE001
            legs_out.append({"error": "no data" if isinstance(e, D.AuthError) else str(e)})

    return {
        "ts": tsn, "day": d.isoformat(), "spot": spot, "vix": vix, "fut": fut,
        "expiries": exps, "expiry": expiry, "F": F, "T": T, "lot": lot,
        "step": strike_step(strikes, spot), "chain": chain, "legs": legs_out, "totalStrikes": len(strikes),
        "pending": pending,
        "source": "1-minute exchange data (close of minute); IV & Greeks calculated (Black-76)",
    }


def _flush_writeback():
    """After responding, save anything fetched live from Upstox into R2 so the next visit is fast."""
    if D.WRITE_BACK and D._dirty:
        try:
            from .r2sync import flush_dirty
            flush_dirty()
        except Exception:  # noqa: BLE001
            pass


class BacktestReq(BaseModel):
    strategy: dict
    start: str
    end: str


@app.post("/api/backtest")
def backtest(req: BacktestReq, background: BackgroundTasks):
    from datetime import date as _date
    from . import backtest as BT
    a, b = _date.fromisoformat(req.start), _date.fromisoformat(req.end)
    if b < a or (b - a).days > 62:
        return JSONResponse({"error": "range", "detail": "Run at most ~2 months per request (the page splits longer ranges)"}, status_code=400)
    background.add_task(_flush_writeback)
    try:
        return BT.run(req.strategy, req.start, req.end)
    except (ValueError, KeyError) as e:
        return JSONResponse({"error": "strategy", "detail": f"Strategy problem: {e}"}, status_code=400)


@app.post("/api/positional")
def positional(req: BacktestReq, background: BackgroundTasks):
    from datetime import date as _date
    from . import positional as P
    a, b = _date.fromisoformat(req.start), _date.fromisoformat(req.end)
    if b < a or (b - a).days > 62:
        return JSONResponse({"error": "range", "detail": "Run at most ~2 months per request (the page splits longer ranges)"}, status_code=400)
    background.add_task(_flush_writeback)
    # finished months never change: their result is kept in R2 and returned instantly next time
    # (the key includes a hash of the engine code, so any code change recomputes)
    from .store import get_store, pack_json, unpack_json
    st, ck = get_store(), None
    if st and D.day_closed(b + _td(days=1)):  # the key includes _state (trades still open from the month before)
        body = _json.dumps({"s": req.strategy, "a": req.start, "b": req.end, "v": _ENGINE_V}, sort_keys=True)
        ck = f"cache/positional/{_hashlib.sha256(body.encode()).hexdigest()}.json.gz"
        try:
            hit = st.get(ck)
            if hit:
                return unpack_json(hit)
        except Exception:  # noqa: BLE001
            pass
    try:
        out = P.run(req.strategy, req.start, req.end)
    except (ValueError, KeyError) as e:
        return JSONResponse({"error": "strategy", "detail": f"Strategy problem: {e}"}, status_code=400)
    if ck and not out.get("warnings") and not any(t.get("open") for t in out.get("trades", [])):
        try:
            st.put(ck, pack_json(out))
        except Exception:  # noqa: BLE001
            pass
    return out


def _engine_version() -> str:
    import pathlib
    h = _hashlib.sha256()
    for f in ("positional.py", "backtest.py", "pricing.py", "data.py"):
        h.update((pathlib.Path(__file__).parent / f).read_bytes())
    return h.hexdigest()[:16]


_ENGINE_V = _engine_version()


@app.get("/api/pos/expiries")
def pos_expiries(index: str = "NIFTY", date: str = "", min_dte: int = 0, max_dte: int = 40):
    from . import positional as P
    return P.expiries_for(index, date, min_dte, max_dte)


class PosSetupReq(BaseModel):
    index: str = "NIFTY"
    date: str
    time: str = "09:30"
    expiry: str
    legs: list[dict] = []
    lots: int = 1
    fixed: list[dict] | None = None
    upstox: bool = False  # True = download missing prices from Upstox now (slower)


@app.post("/api/pos/setup")
def pos_setup(req: PosSetupReq, background: BackgroundTasks):
    from . import positional as P
    background.add_task(_flush_writeback)
    try:
        return P.setup(req.index, req.date, req.time, req.expiry, req.legs, req.lots, req.fixed, req.upstox)
    except (ValueError, KeyError) as e:
        return JSONResponse({"error": "setup", "detail": str(e)}, status_code=400)


class PosRunReq(BaseModel):
    index: str = "NIFTY"
    date: str
    time: str = "09:30"
    expiry: str
    legs: list[dict]
    lots: int = 1
    exit: dict = {}


@app.post("/api/pos/run")
def pos_run(req: PosRunReq, background: BackgroundTasks):
    from . import positional as P
    background.add_task(_flush_writeback)
    try:
        return P.single(req.index, req.date, req.time, req.expiry, req.legs, req.lots, req.exit)
    except (ValueError, KeyError) as e:
        return JSONResponse({"error": "run", "detail": str(e)}, status_code=400)


@app.get("/api/day")
def day_file(index: str = "NIFTY", date: str = "", expiry: str | None = None):
    """One gzip JSON per (index, day, expiry) for client-side time travel. Closed, complete days are
    immutable: cached by the CDN and the browser for a year."""
    from datetime import date as _date
    from . import dayfile as DF
    days = D.trading_days(index)
    if date not in days:
        return JSONResponse({"error": "nodata", "detail": f"{date} is not a trading day"}, status_code=404)
    try:
        data, complete, exp = DF.get_bytes(index, _date.fromisoformat(date), expiry)
    except LookupError as e:
        return JSONResponse({"error": "nodata", "detail": str(e)}, status_code=404)
    headers = {"Content-Encoding": "gzip", "X-Expiry": exp}
    # private: only the signed-in user's browser may cache it. A shared (CDN) cache would hand the file to
    # anyone, because cached responses never reach the sign-in check. Closed days come from R2 (fast).
    no_cdn = "no-store"
    headers["CDN-Cache-Control"] = headers["Vercel-CDN-Cache-Control"] = no_cdn
    if complete:
        headers["Cache-Control"] = "private, max-age=31536000, immutable"
    else:  # today / still filling
        headers["Cache-Control"] = "private, no-cache"
    return Response(content=data, media_type="application/json", headers=headers)


@app.get("/api/settle")
def settle_price(index: str = "NIFTY", expiry: str = ""):
    from . import dayfile as DF
    v = DF.settle(index, expiry)
    if v is None:
        return JSONResponse({"error": "nodata"}, status_code=404)
    return JSONResponse({"settle": v}, headers={"Cache-Control": "private, max-age=31536000, immutable",
                                                "CDN-Cache-Control": "no-store", "Vercel-CDN-Cache-Control": "no-store"})


def _strategies_path(user: str) -> str:
    return f"users/{user}/strategies.json"


@app.get("/api/strategies")
def get_strategies(request: Request):
    user = getattr(request.state, "user", None) or "local"
    st = D.get_store()
    if st:
        data = st.get(_strategies_path(user))
        return json.loads(data) if data else []
    return D.kv_get(f"strategies:{user}") or []


@app.put("/api/strategies")
async def put_strategies(request: Request):
    user = getattr(request.state, "user", None) or "local"
    items = await request.json()
    if not isinstance(items, list) or len(json.dumps(items)) > 500_000:
        return JSONResponse({"error": "bad", "detail": "Invalid strategies"}, status_code=400)
    st = D.get_store()
    if st:
        st.put(_strategies_path(user), json.dumps(items).encode())
    else:
        D.kv_set(f"strategies:{user}", items)
    return {"ok": True, "count": len(items)}


@app.get("/api/coverage")
def coverage(request: Request):
    if not is_admin(getattr(request.state, "user", None)):
        return JSONResponse({"error": "forbidden", "detail": "Admins only"}, status_code=403)
    from .coverage import compute
    return compute()


@app.get("/api/meta")
def meta(request: Request):
    if MISSING_ENV:
        return {"needAuth": False, "indices": list(D.INDICES), "missingEnv": MISSING_ENV}
    user = current_user(request)
    out = {"needAuth": user is None, "user": user, "isAdmin": is_admin(user), "indices": list(D.INDICES), "authOn": AUTH_ON}
    if is_admin(user):  # only admins learn about the data connection
        out["upstoxConnected"] = D.token() is not None
    return out


@app.get("/api/days")
def days(index: str = "NIFTY"):
    h = D.history_from(index)
    return JSONResponse([x for x in D.trading_days(index) if x >= h], headers={"Cache-Control": "private, max-age=300"})


class SeriesLeg(Leg):
    side: str
    qty: int
    entry: float
    entryTs: str
    exitTs: str | None = None
    exitPrice: float | None = None


class SeriesReq(BaseModel):
    index: str = "NIFTY"
    ts: str
    legs: list[SeriesLeg] = []


def _epoch(s: str) -> int:
    dt = datetime.fromisoformat(s[:16])
    return D.ist_ts(dt.date(), dt.hour, dt.minute)


@app.post("/api/series")
def series(req: SeriesReq, background: BackgroundTasks):
    und = req.index
    background.add_task(_flush_writeback)
    d, t, _ = parse_ts(req.ts, und)
    day0, day1 = D.ist_ts(d, 9, 15), D.ist_ts(d, 15, 29)
    idx_key = D.INDICES[und]["key"]
    D.ensure([(idx_key, False, None)], d)
    idx = D.series([idx_key], day0, min(day1, t))[idx_key]  # never reveal the future
    times = [r[0] for r in idx]
    legkeys = []
    settled = {}
    for leg in req.legs:
        if leg.expiry < d.isoformat():
            sp = settlement(und, leg.expiry)
            if sp is not None:
                settled[id(leg)] = intrinsic(sp, leg.strike, leg.type)
        lc = D.option_contracts(und, leg.expiry)
        key = next((c["key"] for c in lc if c["strike"] == leg.strike and c["type"] == leg.type), None)
        if key and leg.expiry >= d.isoformat():
            D.ensure([(key, D.is_expired(und, leg.expiry), date.fromisoformat(leg.expiry))], d)
        legkeys.append(key)
    keys = [k for k in legkeys if k]
    ser = D.series(keys, day0, day1)
    prev = D.last_values(keys, day0 - 1, day0)
    pnl = []
    ptr = {k: 0 for k in keys}
    last = {k: (prev[k][0] if k in prev else None) for k in keys}
    for m in times:
        for k in keys:
            s = ser[k]
            while ptr[k] < len(s) and s[ptr[k]][0] <= m:
                last[k] = s[ptr[k]][4]
                ptr[k] += 1
        total = 0.0
        for leg, k in zip(req.legs, legkeys):
            if not k or _epoch(leg.entryTs) > m:
                continue
            sign = 1 if leg.side == "B" else -1
            if leg.exitTs and _epoch(leg.exitTs) <= m and leg.exitPrice is not None:
                px = leg.exitPrice
            elif id(leg) in settled:
                px = settled[id(leg)]
            else:
                px = last[k] if last[k] is not None else leg.entry
            total += sign * leg.qty * (px - leg.entry)
        pnl.append(round(total, 2))
    return {
        "times": [datetime.fromtimestamp(x, D.IST).strftime("%H:%M") for x in times],
        "ohlc": [[r[1], r[4], r[3], r[2]] for r in idx],
        "pnl": pnl,
        "now": datetime.fromtimestamp(t, D.IST).strftime("%H:%M"),
    }


# ---------------------------------------------------------------- frontend
if DIST.exists():
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")


@app.get("/")
def index():
    if (DIST / "index.html").exists():
        return FileResponse(DIST / "index.html")
    return HTMLResponse("<p>Frontend not built. <a href='/login'>Login</a></p>")


# ---------------------------------------------------------------- live mode (Upstox Option Chain API)
_live_cache: dict = {}


def _chain_api(und: str, expiry: str):
    k = (und, expiry)
    hit = _live_cache.get(k)
    if hit and time.time() - hit[0] < 3:
        return hit[1]
    rows = D.api("/v2/option/chain", {"instrument_key": D.INDICES[und]["key"], "expiry_date": expiry}) or []
    _live_cache[k] = (time.time(), rows)
    return rows


def _live_cell(o):
    if not o:
        return None
    m, g = o.get("market_data") or {}, o.get("option_greeks") or {}
    if m.get("ltp") is None:
        return None
    iv = g.get("iv")
    return {"ltp": m["ltp"], "oi": m.get("oi") or 0, "iv": (iv / 100) if iv else None,
            "delta": round(g.get("delta") or 0, 2), "gamma": g.get("gamma"), "theta": g.get("theta"),
            "vega": g.get("vega"), "pop": g.get("pop"), "age": 0, "key": o.get("instrument_key")}


def live_state(req: StateReq):
    und = req.index
    now = datetime.now(D.IST)
    t = int(now.timestamp())
    d = now.date()
    closed = now.hour * 60 + now.minute >= 15 * 60 + 30
    exps = [e for e in D.all_expiries(und) if e > d.isoformat() or (e == d.isoformat() and not closed)][:12]
    expiry = req.expiry if req.expiry in exps else exps[0]
    rows = _chain_api(und, expiry)
    if not rows:
        return JSONResponse({"error": "nodata", "detail": "Upstox option chain returned no data"}, status_code=404)
    spot = rows[0]["underlying_spot_price"]
    # VIX + nearest future LTP
    fc = D.future_for(und, d)
    keys = [D.VIX_KEY] + ([fc["key"]] if fc else [])
    q = D.api("/v2/market-quote/ltp", {"instrument_key": ",".join(keys)}) or {}
    ltp = {v.get("instrument_token"): v.get("last_price") for v in q.values()}
    vix = ltp.get(D.VIX_KEY)
    fut = {"expiry": fc["expiry"], "price": ltp.get(fc["key"])} if fc and ltp.get(fc["key"]) else None

    def build(rws):
        out = {}
        for r in rws:
            out[r["strike_price"]] = {"strike": r["strike_price"], "ce": _live_cell(r.get("call_options")), "pe": _live_cell(r.get("put_options"))}
        return out

    allrows = build(rows)
    strikes = sorted(allrows)
    i = bisect.bisect_left(strikes, spot)
    chain = [allrows[k] for k in (strikes if req.width >= 999 else strikes[max(0, i - req.width): i + req.width])]

    def fwd(rmap):
        for k in sorted(rmap, key=lambda k: abs(k - spot))[:3]:
            c, p = rmap[k]["ce"], rmap[k]["pe"]
            if c and p:
                return k + c["ltp"] - p["ltp"]
        return spot

    F = fwd(allrows)
    lots = {c["strike"]: c["lot"] for c in D.option_contracts(und, expiry)}
    lot = next(iter(lots.values()), 1)
    legs_out = []
    cache = {expiry: allrows}
    for leg in req.legs:
        try:
            if leg.expiry < d.isoformat():
                sp = settlement(und, leg.expiry)
                legs_out.append({"ltp": round(intrinsic(sp, leg.strike, leg.type), 2), "settled": True, "iv": 0, "F": sp, "T": 0, "lot": lot,
                                 "delta": 0, "gamma": 0, "theta": 0, "vega": 0} if sp else {"error": "expired"})
                continue
            if leg.expiry not in cache:
                cache[leg.expiry] = build(_chain_api(und, leg.expiry))
            rm = cache[leg.expiry]
            cell = (rm.get(leg.strike) or {}).get(leg.type.lower())
            if not cell:
                legs_out.append({"error": "no live quote"})
                continue
            lT = expiry_T(leg.expiry, t)
            lF = fwd(rm)
            # price the leg with IV implied from its LTP under the app's own model (keeps T+0 P&L = 0 at entry);
            # for ITM legs use the OTM option's IV at the same strike
            otm = "pe" if leg.strike < lF else "ce"
            ref = (rm.get(leg.strike) or {}).get(otm)
            lv = iv(ref["ltp"], lF, leg.strike, lT, otm.upper()) if ref else None
            lv = lv or iv(cell["ltp"], lF, leg.strike, lT, leg.type) or (vix or 15) / 100
            leg_lot = next((c["lot"] for c in D.option_contracts(und, leg.expiry) if c["strike"] == leg.strike), lot)
            legs_out.append({"key": cell["key"], "ltp": cell["ltp"], "iv": lv, "F": lF, "T": lT, "lot": leg_lot,
                             "delta": cell["delta"], "gamma": cell["gamma"] or 0, "theta": cell["theta"] or 0, "vega": cell["vega"] or 0})
        except (D.AuthError, D.ApiError):
            raise
        except Exception as e:  # noqa: BLE001
            legs_out.append({"error": str(e)})
    hm = min(max(now.hour * 60 + now.minute, 9 * 60 + 15), 15 * 60 + 29)
    return {
        "ts": f"{d.isoformat()}T{hm // 60:02d}:{hm % 60:02d}", "day": d.isoformat(), "spot": spot, "vix": vix, "fut": fut,
        "expiries": exps, "expiry": expiry, "F": F, "T": expiry_T(expiry, t), "lot": lot,
        "step": strike_step(strikes, spot), "chain": chain, "legs": legs_out, "totalStrikes": len(strikes),
        "source": f"Upstox Option Chain API (live LTP, OI, IV & Greeks) · updated {now.strftime('%H:%M:%S')}",
    }
