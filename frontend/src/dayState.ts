// Client-side simulator state from day files (see backend/dayfile.py).
// One file per (index, day, expiry) is downloaded once; every minute of that day is then computed here,
// with the same rules as the server's /api/state (last trade at/before the minute, synthetic forward,
// Black-76 IV by bisection, Greeks, ITM IV from the OTM side).
import type { Cell, Quote, Row, SimState } from './lib'

type Contract = [number, 'CE' | 'PE', [number, number, number] | null, number[], number[], number[]]
export type DayFile = {
  v: number; und: string; day: string; expiry: string; expiries: string[]; t0: number; lot: number
  idx: (number | null)[]; idxPrev: [number, number] | null
  vix: (number | null)[]; vixPrev: [number, number] | null
  fut: { expiry: string; c: (number | null)[]; prev: [number, number] | null } | null
  k: Contract[]; complete: boolean; end?: number
}
export type LegReq = { expiry: string; strike: number; type: 'CE' | 'PE' }

const YEAR = 365 * 86400

// ---------------------------------------------------------------- loading (memory cache + HTTP/CDN cache)
const files = new Map<string, Promise<DayFile>>()
const settles = new Map<string, Promise<number | null>>()

export class DayError extends Error { code: string; constructor(m: string, code: string) { super(m); this.code = code } }

export function loadDay(und: string, day: string, expiry?: string | null): Promise<DayFile> {
  const url = `/api/day?v=2&index=${und}&date=${day}${expiry ? `&expiry=${expiry}` : ''}` // v: day-file format (busts year-long browser/CDN caches)
  let p = files.get(url)
  if (!p) {
    p = fetch(url).then(async (r) => {
      if (!r.ok) {
        const j = await r.json().catch(() => ({}))
        throw new DayError(j.detail || `Server error ${r.status}`, j.error || 'error')
      }
      const f = (await r.json()) as DayFile
      if (!f.complete) setTimeout(() => files.delete(url), 60000) // incomplete (today / still filling): refresh later
      return f
    })
    p.catch(() => files.delete(url))
    files.set(url, p)
    if (files.size > 60) files.delete(files.keys().next().value as string)
    // the same file is also reachable by its explicit expiry
    if (!expiry) p.then((f) => { const u2 = `/api/day?v=2&index=${und}&date=${day}&expiry=${f.expiry}`; if (!files.has(u2)) files.set(u2, p!) }).catch(() => {})
  }
  return p
}

function loadSettle(und: string, expiry: string): Promise<number | null> {
  const k = `${und}|${expiry}`
  let p = settles.get(k)
  if (!p) {
    p = fetch(`/api/settle?index=${und}&expiry=${expiry}`).then((r) => (r.ok ? r.json() : null)).then((j) => (j ? j.settle : null)).catch(() => null)
    settles.set(k, p)
  }
  return p
}

/** Warm the cache for neighbouring days (called after a day is shown). */
export function preload(und: string, days: string[], day: string, expiry: string) {
  const i = days.indexOf(day)
  const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10)
  for (const d of [days[i + 1], days[i - 1]]) {
    if (!d || d >= today) continue // today's file is built live on the server: only when asked for
    loadDay(und, d).catch(() => {})
    if (expiry >= d) loadDay(und, d, expiry).catch(() => {})
  }
}

// ---------------------------------------------------------------- math (same as backend/pricing.py)
function erf(x: number) {
  // W. J. Cody rational approximation via erfc for |x| large; series for small |x| — accurate to ~1e-15
  const ax = Math.abs(x)
  if (ax < 0.5) {
    const t = x * x
    const p = [3.16112374387056560e0, 1.13864154151050156e2, 3.77485237685302021e2, 3.20937758913846947e3, 1.85777706184603153e-1]
    const q = [2.36012909523441209e1, 2.44024637934444173e2, 1.28261652607737228e3, 2.84423683343917062e3]
    let num = p[4] * t, den = t
    for (let i = 0; i < 3; i++) { num = (num + p[i]) * t; den = (den + q[i]) * t }
    return (x * (num + p[3])) / (den + q[3])
  }
  return x > 0 ? 1 - erfc(ax) : erfc(ax) - 1
}
function erfc(x: number) { // x >= 0.5
  let r: number
  if (x <= 4) {
    const p = [5.64188496988670089e-1, 8.88314979438837594e0, 6.61191906371416295e1, 2.98635138197400131e2, 8.81952221241769090e2, 1.71204761263407058e3, 2.05107837782607147e3, 1.23033935479799725e3, 2.15311535474403846e-8]
    const q = [1.57449261107098347e1, 1.17693950891312499e2, 5.37181101862009858e2, 1.62138957456669019e3, 3.29079923573345963e3, 4.36261909014324716e3, 3.43936767414372164e3, 1.23033935480374942e3]
    let num = p[8] * x, den = x
    for (let i = 0; i < 7; i++) { num = (num + p[i]) * x; den = (den + q[i]) * x }
    r = (num + p[7]) / (den + q[7])
  } else {
    const p = [3.05326634961232344e-1, 3.60344899949804439e-1, 1.25781726111229246e-1, 1.60837851487422766e-2, 6.58749161529837803e-4, 1.63153871373020978e-2]
    const q = [2.56852019228982242e0, 1.87295284992346725e0, 5.27905102951428412e-1, 6.05183413124413191e-2, 2.33520497626869185e-3]
    const z = 1 / (x * x)
    let num = p[5] * z, den = z
    for (let i = 0; i < 4; i++) { num = (num + p[i]) * z; den = (den + q[i]) * z }
    r = (z * (num + p[4])) / (den + q[4])
    r = (1 / Math.sqrt(Math.PI) - r) / x
  }
  const xs = Math.trunc(x * 16) / 16
  const del = (x - xs) * (x + xs)
  return Math.exp(-xs * xs) * Math.exp(-del) * r
}
const Nc = (x: number) => 0.5 * (1 + erf(x / Math.SQRT2))
const pdf = (x: number) => Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI)

function price(F: number, K: number, T: number, v: number, cp: string) {
  if (T <= 0 || v <= 0) return Math.max(0, cp === 'CE' ? F - K : K - F)
  const s = v * Math.sqrt(T)
  const d1 = (Math.log(F / K) + (s * s) / 2) / s
  const d2 = d1 - s
  return cp === 'CE' ? F * Nc(d1) - K * Nc(d2) : K * Nc(-d2) - F * Nc(-d1)
}

function impliedVol(p: number | null, F: number, K: number, T: number, cp: string): number | null {
  const intrinsic = Math.max(0, cp === 'CE' ? F - K : K - F)
  if (p == null || T <= 0 || p <= intrinsic + 1e-6) return null
  let lo = 0.005, hi = 4.0
  for (let i = 0; i < 60; i++) {
    const m = (lo + hi) / 2
    if (price(F, K, T, m, cp) > p) hi = m
    else lo = m
  }
  return (lo + hi) / 2
}

function greeks(F: number, K: number, T: number, v: number | null, cp: string) {
  if (!v || T <= 0) {
    const itm = cp === 'CE' ? F > K : F < K
    return { delta: itm ? (cp === 'CE' ? 1 : -1) : 0, gamma: 0, theta: 0, vega: 0 }
  }
  const s = v * Math.sqrt(T)
  const d1 = (Math.log(F / K) + (s * s) / 2) / s
  return {
    delta: cp === 'CE' ? Nc(d1) : Nc(d1) - 1,
    gamma: pdf(d1) / (F * s),
    vega: (F * pdf(d1) * Math.sqrt(T)) / 100,
    theta: price(F, K, Math.max(T - 1 / 365, 0), v, cp) - price(F, K, T, v, cp),
  }
}
const r2 = (x: number) => Math.round(x * 100) / 100

// ---------------------------------------------------------------- lookups
/** IST epoch of HH:MM on expiry day (IST = UTC+5:30). */
function istTs(day: string, hh: number, mm: number) {
  return Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10), hh, mm) / 1000 - 19800
}
function lastClose(arr: (number | null)[], prev: [number, number] | null, m: number): number | null {
  for (let i = Math.min(m, arr.length - 1); i >= 0; i--) if (arr[i] != null) return arr[i]
  return prev ? prev[0] : null
}
/** (close, oi, ts) of the last trade at or before minute m. */
function lastTrade(c: Contract, m: number, t0: number): [number, number, number] | null {
  const mins = c[3]
  let lo = 0, hi = mins.length - 1, at = -1
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (mins[mid] <= m) { at = mid; lo = mid + 1 } else hi = mid - 1 }
  if (at >= 0) return [c[4][at], c[5][at], t0 + mins[at] * 60]
  return c[2]
}

function forward(cons: Contract[], spot: number, q: Map<Contract, [number, number, number]>) {
  const by = new Map<string, Contract>()
  for (const c of cons) by.set(`${c[0]}|${c[1]}`, c)
  const strikes = [...new Set(cons.map((c) => c[0]))].sort((a, b) => a - b)
  if (!strikes.length) return spot
  const near = [...strikes].sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot) || a - b).slice(0, 12)
  const fwds: number[] = []
  for (const k of near) {
    const ce = by.get(`${k}|CE`), pe = by.get(`${k}|PE`)
    const a = ce && q.get(ce), b = pe && q.get(pe)
    if (a && b && Math.abs(a[2] - b[2]) <= 600) fwds.push(k + a[0] - b[0])
    if (fwds.length === 3) break
  }
  if (fwds.length) return fwds.sort((a, b) => a - b)[Math.floor(fwds.length / 2)]
  return spot
}

function strikeStep(strikes: number[], spot: number) {
  const s = [...new Set(strikes)].sort((a, b) => a - b)
  let i = s.findIndex((x) => x >= spot); if (i < 0) i = s.length
  const near = s.slice(Math.max(0, i - 6), i + 6)
  const diffs = near.slice(1).map((b, j) => b - near[j]).filter((d) => d > 0)
  return diffs.length ? Math.min(...diffs) : 50
}

// ---------------------------------------------------------------- state
export function minuteOf(ts: string, end = 374) {
  const m = +ts.slice(11, 13) * 60 + +ts.slice(14, 16) - (9 * 60 + 15)
  return Math.min(Math.max(m, 0), end) // end = last minute with F&O trades that day (15:39 / 15:44 since Aug 2026)
}

/** Simulator state at ts (YYYY-MM-DDTHH:MM) — same output shape as POST /api/state. */
export async function dayState(und: string, ts: string, expiry: string | null, legs: LegReq[], width: number): Promise<SimState> {
  const day = ts.slice(0, 10)
  const f = await loadDay(und, day, expiry && expiry >= day ? expiry : null)
  const m = minuteOf(ts, f.end ?? 374)
  const t = f.t0 + m * 60
  const hh = Math.floor((m + 555) / 60), mm = (m + 555) % 60
  const tsn = `${day}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
  const spot = lastClose(f.idx, f.idxPrev, m)
  if (spot == null) throw new DayError(`No index data for ${day}`, 'nodata')
  const vix = lastClose(f.vix, f.vixPrev, m)
  const fp = f.fut ? lastClose(f.fut.c, f.fut.prev, m) : null
  const fut = f.fut && fp != null ? { expiry: f.fut.expiry, price: fp } : null

  const chainOf = (file: DayFile) => {
    const strikes = [...new Set(file.k.map((c) => c[0]))].sort((a, b) => a - b)
    let i = strikes.findIndex((x) => x >= spot); if (i < 0) i = strikes.length
    const window = width >= 999 ? strikes : strikes.slice(Math.max(0, i - width), i + width)
    const wset = new Set(window)
    const sel = file.k.filter((c) => wset.has(c[0]))
    const q = new Map<Contract, [number, number, number]>()
    for (const c of sel) { const v = lastTrade(c, m, file.t0); if (v) q.set(c, v) }
    const F = forward(sel, spot, q)
    const T = Math.max(istTs(file.expiry, 15, 30) - t, 300) / YEAR
    return { strikes, sel, q, F, T }
  }

  const main = chainOf(f)
  const { strikes, sel, q, F, T } = main
  const rows = new Map<number, Row>()
  for (const c of sel) {
    const v = q.get(c)
    let cell: Cell = null
    if (v) {
      const vol = impliedVol(v[0], F, c[0], T, c[1])
      const g = greeks(F, c[0], T, vol, c[1])
      cell = { ltp: v[0], oi: v[1], iv: vol, delta: r2(g.delta), gamma: g.gamma, theta: g.theta, vega: g.vega, age: t - v[2] }
    }
    const r = rows.get(c[0]) || { strike: c[0] }
    ;(r as any)[c[1].toLowerCase()] = cell
    rows.set(c[0], r)
  }
  for (const [k, r] of rows) {
    const itm = k < F ? 'ce' : 'pe', otm = itm === 'ce' ? 'pe' : 'ce'
    const a = (r as any)[itm] as any, b = (r as any)[otm] as any
    if (a && b && b.iv && (a.iv == null || a.age > 300 || b.age < a.age)) {
      const g = greeks(F, k, T, b.iv, itm.toUpperCase())
      Object.assign(a, { iv: b.iv, delta: r2(g.delta), gamma: g.gamma, theta: g.theta, vega: g.vega, ivFrom: 'otm' })
    }
  }
  const chain = [...rows.keys()].sort((a, b) => a - b).map((k) => rows.get(k)!)

  // ---- legs (any expiry): same-day file of that expiry
  const legsOut: Quote[] = await Promise.all(legs.map(async (leg): Promise<Quote> => {
    try {
      if (leg.expiry < day) {
        const sp = await loadSettle(und, leg.expiry)
        if (sp == null) return { error: 'expired' }
        const lf = await loadDay(und, day).catch(() => f)
        return { ltp: r2(Math.max(0, leg.type === 'CE' ? sp - leg.strike : leg.strike - sp)), settled: true, settle: sp, iv: 0, F: sp, T: 0, lot: lf.lot, delta: 0, gamma: 0, theta: 0, vega: 0 } as any
      }
      const lf = leg.expiry === f.expiry ? f : await loadDay(und, day, leg.expiry)
      const c = lf.k.find((x) => x[0] === leg.strike && x[1] === leg.type)
      if (!c) return { error: 'contract not found' }
      let lF: number
      if (leg.expiry === f.expiry) lF = F
      else {
        const ls = [...new Set(lf.k.map((x) => x[0]))]
        const atm = ls.reduce((a, b) => (Math.abs(b - spot) < Math.abs(a - spot) ? b : a), ls[0])
        const need = lf.k.filter((x) => x === c || x[0] === atm)
        const lq = new Map<Contract, [number, number, number]>()
        for (const x of need) { const v = lastTrade(x, m, lf.t0); if (v) lq.set(x, v) }
        lF = forward([...lq.keys()], spot, lq)
      }
      const lT = Math.max(istTs(leg.expiry, 15, 30) - t, 300) / YEAR
      const v = lastTrade(c, m, lf.t0)
      const ltp = v ? v[0] : null
      let vol = ltp != null ? impliedVol(ltp, lF, leg.strike, lT, leg.type) : null
      if (vol == null) vol = (vix || 15) / 100
      const g = greeks(lF, leg.strike, lT, vol, leg.type)
      return { ltp, iv: vol, F: lF, T: lT, lot: lf.lot, ...g }
    } catch (e: any) {
      return { error: e?.code === 'nodata' ? 'no data' : e?.message || 'error' }
    }
  }))

  return {
    ts: tsn, day, spot, vix, fut, expiries: f.expiries, expiry: f.expiry, F, T, lot: sel[0] ? f.lot : f.lot,
    step: strikeStep(strikes, spot), chain, legs: legsOut, totalStrikes: strikes.length,
    source: '1-minute exchange data (close of minute); IV & Greeks calculated (Black-76)',
    endMin: 555 + (f.end ?? 374),
  } as SimState
}
