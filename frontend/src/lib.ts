// Shared types, Black-76 math, payoff analytics, strategy templates, time helpers.

export type Cell = { ltp: number; oi: number; iv: number | null; delta: number; age?: number; gamma?: number; theta?: number; vega?: number; pop?: number } | null
export type Row = { strike: number; ce?: Cell; pe?: Cell }
export type Quote = {
  key?: string; ltp?: number | null; iv?: number; F?: number; T?: number; lot?: number
  delta?: number; gamma?: number; theta?: number; vega?: number; error?: string
}
export type SimState = {
  ts: string; day: string; spot: number; vix: number | null
  fut: { expiry: string; price: number } | null
  expiries: string[]; expiry: string; F: number; T: number; lot: number; step: number
  chain: Row[]; legs: Quote[]; source?: string; endMin?: number
}
export type Leg = {
  id: number; side: 'B' | 'S'; lots: number; expiry: string; strike: number; type: 'CE' | 'PE'
  entry: number | null; entryTs: string; exit?: { price: number; ts: string }; on: boolean
}

export const legSig = (l: { expiry: string; strike: number; type: string }) => `${l.expiry}|${l.strike}|${l.type}`

// ---------------------------------------------------------------- math
const N = (x: number) => {
  // Abramowitz-Stegun erf approximation
  const t = 1 / (1 + 0.3275911 * Math.abs(x / Math.SQRT2))
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2)
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2
}

export function b76(F: number, K: number, T: number, v: number, cp: string) {
  if (T <= 1e-9 || v <= 0) return Math.max(0, cp === 'CE' ? F - K : K - F)
  const s = v * Math.sqrt(T)
  const d1 = (Math.log(F / K) + (s * s) / 2) / s
  const d2 = d1 - s
  return cp === 'CE' ? F * N(d1) - K * N(d2) : K * N(-d2) - F * N(-d1)
}

// ---------------------------------------------------------------- payoff
export type PLeg = { sign: number; qty: number; K: number; type: string; entry: number; iv: number; T: number; Fratio: number }

/** P&L at underlying S. horizon = time elapsed from now (years); legs valued with remaining T-horizon. */
export function pnlAt(legs: PLeg[], S: number, horizon: number, realized = 0) {
  let p = realized
  for (const l of legs) {
    const rem = Math.max(l.T - horizon, 0)
    const v = b76(rem > 1e-9 ? S * l.Fratio : S, l.K, rem, l.iv, l.type)
    p += l.sign * l.qty * (v - l.entry)
  }
  return p
}

export type Analysis = {
  grid: number[]; expiry: number[]; t0: number[]
  maxProfit: number | 'Unlimited'; maxLoss: number | 'Unlimited'
  breakevens: number[]; pop: number; lo: number; hi: number
}

export function analyse(legs: PLeg[], spot: number, realized: number, atmIv: number, view: [number, number] | null): Analysis {
  const Tmin = Math.min(...legs.map((l) => l.T))
  const sd = atmIv * Math.sqrt(Math.max(Tmin, 1 / 365)) * spot
  const strikes = legs.map((l) => l.K)
  let lo = Math.min(spot - 1.6 * sd, ...strikes.map((k) => k - sd * 0.35))
  let hi = Math.max(spot + 1.6 * sd, ...strikes.map((k) => k + sd * 0.35))
  lo = Math.max(lo, spot * 0.85); hi = Math.min(hi, spot * 1.15)
  if (view) [lo, hi] = view
  const n = 240
  const grid = Array.from({ length: n + 1 }, (_, i) => lo + ((hi - lo) * i) / n)
  const expiry = grid.map((S) => pnlAt(legs, S, Tmin, realized))
  const t0 = grid.map((S) => pnlAt(legs, S, 0, realized))

  // wide grid for extremes / breakevens / POP
  const wl = spot * 1e-6, wh = spot * 2
  const base = Array.from({ length: 2401 }, (_, i) => wl + ((wh - wl) * i) / 2400)
  const wg = [...new Set([...base, ...strikes])].sort((a, b) => a - b)
  const W = wg.length - 1
  const wp = wg.map((S) => pnlAt(legs, S, Tmin, realized))
  const slopeR = (wp[W] - wp[W - 1]) / (wg[W] - wg[W - 1])
  const mx = Math.max(...wp), mn = Math.min(...wp)
  const qtySum = legs.reduce((a, l) => a + l.qty, 0)
  const eps = 1e-3 * qtySum
  const maxProfit = slopeR > eps ? 'Unlimited' : mx
  const maxLoss = slopeR < -eps ? 'Unlimited' : mn
  const breakevens: number[] = []
  for (let i = 1; i <= W; i++) {
    if ((wp[i - 1] < 0 && wp[i] >= 0) || (wp[i - 1] >= 0 && wp[i] < 0)) {
      const x = wg[i - 1] + ((0 - wp[i - 1]) * (wg[i] - wg[i - 1])) / (wp[i] - wp[i - 1])
      breakevens.push(x)
    }
  }
  // POP under lognormal
  const s = atmIv * Math.sqrt(Math.max(Tmin, 1e-6))
  const cdf = (S: number) => N((Math.log(S / spot) + (s * s) / 2) / s)
  let pop = 0
  for (let i = 1; i <= W; i++) {
    if ((wp[i - 1] + wp[i]) / 2 > 0) pop += cdf(wg[i]) - cdf(wg[i - 1])
  }
  if (wp[0] > 0) pop += cdf(wg[0])
  if (wp[W] > 0) pop += 1 - cdf(wg[W])
  return { grid, expiry, t0, maxProfit, maxLoss, breakevens, pop, lo, hi }
}

export type MLeg = PLeg & { ltp: number }
export type MarginInfo = { span: number; exposure: number; buyPremium: number; sellPremium: number; total: number; withCredit: number }

/**
 * NSE SPAN-style margin, calibrated against the Upstox margin API (12 strategies, weekly+monthly: RMS error ~1.5%, worst ~3%):
 *  SPAN     = worst scenario value of (short options - long options); price scan range 9% of forward,
 *             7 price points x volatility ±35%
 *  Exposure = 2% of futures price x qty for every short option
 *  Total    = SPAN + Exposure + premium paid for bought options   (what brokers block, like StockMojo)
 *  withCredit = Total - premium received from sold options        (Upstox "final margin")
 */
export function spanMargin(legs: MLeg[], spot: number, fut: number): MarginInfo {
  const PSR = 0.09, VSHIFT = 0.35
  let span = 0
  for (const m of [-1, -2 / 3, -1 / 3, 0, 1 / 3, 2 / 3, 1]) {
    for (const vs of [-1, 1]) {
      let liab = 0
      for (const l of legs) {
        const F = spot * l.Fratio * (1 + m * PSR)
        const v = Math.max(l.iv * (1 + vs * VSHIFT), 0.01)
        liab += -l.sign * l.qty * b76(F, l.K, Math.max(l.T, 1e-6), v, l.type)
      }
      span = Math.max(span, liab)
    }
  }
  let exposure = 0, buyPremium = 0, sellPremium = 0
  for (const l of legs) {
    if (l.sign < 0) { exposure += 0.02 * (fut || spot) * l.qty; sellPremium += l.ltp * l.qty }
    else buyPremium += l.ltp * l.qty
  }
  const total = span + exposure + buyPremium
  return { span, exposure, buyPremium, sellPremium, total, withCredit: total - sellPremium }
}

// ---------------------------------------------------------------- strategies
export type TLeg = { side: 'B' | 'S'; type: 'CE' | 'PE'; off: number; lots?: number; exp?: 0 | 1 }
export type Template = { name: string; legs: TLeg[] }
const L = (side: 'B' | 'S', type: 'CE' | 'PE', off: number, lots = 1, exp: 0 | 1 = 0): TLeg => ({ side, type, off, lots, exp })

export const STRATEGIES: Record<string, Template[]> = {
  Bullish: [
    { name: 'Buy Call', legs: [L('B', 'CE', 0)] },
    { name: 'Sell Put', legs: [L('S', 'PE', 0)] },
    { name: 'Bull Call Spread', legs: [L('B', 'CE', 0), L('S', 'CE', 4)] },
    { name: 'Bull Put Spread', legs: [L('S', 'PE', 0), L('B', 'PE', -4)] },
    { name: 'Call Ratio Back Spread', legs: [L('S', 'CE', 0), L('B', 'CE', 4, 2)] },
    { name: 'Long Synthetic', legs: [L('B', 'CE', 0), L('S', 'PE', 0)] },
    { name: 'Range Forward', legs: [L('B', 'CE', 4), L('S', 'PE', -4)] },
    { name: 'Bullish Butterfly', legs: [L('B', 'CE', 0), L('S', 'CE', 4, 2), L('B', 'CE', 8)] },
  ],
  Bearish: [
    { name: 'Buy Put', legs: [L('B', 'PE', 0)] },
    { name: 'Sell Call', legs: [L('S', 'CE', 0)] },
    { name: 'Bear Put Spread', legs: [L('B', 'PE', 0), L('S', 'PE', -4)] },
    { name: 'Bear Call Spread', legs: [L('S', 'CE', 0), L('B', 'CE', 4)] },
    { name: 'Put Ratio Back Spread', legs: [L('S', 'PE', 0), L('B', 'PE', -4, 2)] },
    { name: 'Short Synthetic', legs: [L('S', 'CE', 0), L('B', 'PE', 0)] },
    { name: 'Risk Reversal', legs: [L('S', 'CE', 4), L('B', 'PE', -4)] },
    { name: 'Bearish Butterfly', legs: [L('B', 'PE', 0), L('S', 'PE', -4, 2), L('B', 'PE', -8)] },
  ],
  Neutral: [
    { name: 'Short Straddle', legs: [L('S', 'CE', 0), L('S', 'PE', 0)] },
    { name: 'Short Strangle', legs: [L('S', 'CE', 4), L('S', 'PE', -4)] },
    { name: 'Short Iron Condor', legs: [L('S', 'CE', 3), L('B', 'CE', 7), L('S', 'PE', -3), L('B', 'PE', -7)] },
    { name: 'Short Iron Butterfly', legs: [L('S', 'CE', 0), L('S', 'PE', 0), L('B', 'CE', 4), L('B', 'PE', -4)] },
    { name: 'Batman', legs: [L('B', 'CE', 0), L('S', 'CE', 3, 2), L('B', 'CE', 6), L('B', 'PE', 0), L('S', 'PE', -3, 2), L('B', 'PE', -6)] },
    { name: 'Jade Lizard', legs: [L('S', 'PE', -3), L('S', 'CE', 3), L('B', 'CE', 6)] },
    { name: 'Reverse Jade Lizard', legs: [L('S', 'CE', 3), L('S', 'PE', -3), L('B', 'PE', -6)] },
    { name: 'Double Plateau', legs: [L('B', 'CE', 1), L('S', 'CE', 3), L('S', 'CE', 5), L('B', 'CE', 7), L('B', 'PE', -1), L('S', 'PE', -3), L('S', 'PE', -5), L('B', 'PE', -7)] },
  ],
  Other: [
    { name: 'Long Straddle', legs: [L('B', 'CE', 0), L('B', 'PE', 0)] },
    { name: 'Long Strangle', legs: [L('B', 'CE', 4), L('B', 'PE', -4)] },
    { name: 'Long Iron Condor', legs: [L('B', 'CE', 3), L('S', 'CE', 7), L('B', 'PE', -3), L('S', 'PE', -7)] },
    { name: 'Long Iron Butterfly', legs: [L('B', 'CE', 0), L('B', 'PE', 0), L('S', 'CE', 4), L('S', 'PE', -4)] },
    { name: 'Strip', legs: [L('B', 'CE', 0), L('B', 'PE', 0, 2)] },
    { name: 'Strap', legs: [L('B', 'CE', 0, 2), L('B', 'PE', 0)] },
    { name: 'Call Calendar', legs: [L('S', 'CE', 0, 1, 0), L('B', 'CE', 0, 1, 1)] },
    { name: 'Put Calendar', legs: [L('S', 'PE', 0, 1, 0), L('B', 'PE', 0, 1, 1)] },
  ],
}

/** Schematic payoff for thumbnails (S=100, step=1). */
export function thumbPayoff(t: Template) {
  const legs: PLeg[] = t.legs.map((l) => {
    const T = (l.exp ? 14 : 5) / 365
    return { sign: l.side === 'B' ? 1 : -1, qty: l.lots ?? 1, K: 100 + l.off, type: l.type, entry: b76(100, 100 + l.off, T, 0.25, l.type), iv: 0.25, T, Fratio: 1 }
  })
  const Tmin = Math.min(...legs.map((l) => l.T))
  const xs = Array.from({ length: 81 }, (_, i) => 88 + (24 * i) / 80)
  return xs.map((S) => pnlAt(legs, S, Tmin))
}

// ---------------------------------------------------------------- time helpers
export const SOD = 9 * 60 + 15
export const EOD = 15 * 60 + 59 // latest possible; each day's real end comes with its data (SimState.endMin)
export const toMin = (ts: string) => +ts.slice(11, 13) * 60 + +ts.slice(14, 16)
export const withMin = (ts: string, m: number) => {
  const c = Math.min(Math.max(m, SOD), EOD)
  return `${ts.slice(0, 10)}T${String(Math.floor(c / 60)).padStart(2, '0')}:${String(c % 60).padStart(2, '0')}`
}
export const fmtDate = (d: string) => {
  const dt = new Date(d + 'T00:00:00')
  return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })
}
export const fmtTs = (ts: string) => {
  const dt = new Date(ts.slice(0, 10) + 'T00:00:00')
  return `${dt.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' })} ${ts.slice(11, 16)}`
}
export const daysBetween = (a: string, b: string) => Math.round((+new Date(b) - +new Date(a)) / 86400000)
export const inr = (n: number, d = 2) => n.toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d })
