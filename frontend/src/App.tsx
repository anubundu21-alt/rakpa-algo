import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { dayState, preload } from './dayState'
import {
  Leg, PLeg, Quote, SimState, STRATEGIES, Template, analyse, daysBetween, spanMargin, MLeg, MarginInfo, fmtDate, fmtTs, inr,
  legSig, thumbPayoff, toMin, withMin, SOD, EOD,
} from './lib'
import { EChart, payoffOption, seriesOption } from './charts'
const Backtest = lazy(() => import('./Backtest'))
import Dashboard from './Dashboard'
import MyStrategies from './MyStrategies'

const INDICES = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY']
const BADGE: Record<string, string> = { NIFTY: '50', BANKNIFTY: 'BN', FINNIFTY: 'FN', MIDCPNIFTY: 'MC' }
const SPEEDS = [
  { label: '1 min/1 sec', step: 1, ms: 1000 }, { label: '1 min/2 sec', step: 1, ms: 2000 },
  { label: '5 min/1 sec', step: 5, ms: 1000 }, { label: '15 min/1 sec', step: 15, ms: 1000 },
]
type Saved = { name: string; index: string; ts: string; expiry: string | null; legs: Leg[]; mult: number; at: number }

async function post(url: string, body: any, timeoutMs = 30000) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  let r: Response
  try {
    r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal })
  } catch {
    throw Object.assign(new Error('Server is slow to respond — retrying'), { code: 'timeout' })
  } finally { clearTimeout(timer) }
  const j = await r.json()
  if (!r.ok) throw Object.assign(new Error(j.detail || 'error'), { code: j.error, retryAfter: j.retryAfter })
  return j
}
const loadSaved = (): Saved[] => { try { return JSON.parse(localStorage.getItem('algosim.saved') || '[]') } catch { return [] } }

let nextId = 1

/** Day the simulator opens on: the latest CLOSED trading day (its data file is pre-built and loads instantly).
 *  Today (market still open) is one click away with ▶ / Live. */
function openDay(d: string[]): string {
  const now = new Date(Date.now() + 5.5 * 3600e3) // IST
  const today = now.toISOString().slice(0, 10)
  const closed = now.getUTCHours() * 60 + now.getUTCMinutes() >= 15 * 60 + 50
  const past = d.filter((x) => x < today || (x === today && closed))
  return past.length ? past[past.length - 1] : d[d.length - 1]
}

// ---------------------------------------------------------------- sign-in gate
export default function App() {
  const [me, setMe] = useState<any>(() => { try { const m = JSON.parse(localStorage.getItem('algosim.me') || 'null'); return m && !m.needAuth && !m.missingEnv ? m : null } catch { return null } })
  const load = () => fetch('/api/meta').then((r) => r.json()).then((m) => {
    try { localStorage.setItem('algosim.me', JSON.stringify(m)) } catch { /* private mode */ }
    setMe(m)
  }).catch(() => setMe((cur: any) => cur || { error: true }))
  useEffect(() => { load() }, [])
  if (!me) return <div className="boot">Loading…</div>
  if (me.missingEnv) return <div className="boot neg">Server setup incomplete: {me.missingEnv.join(', ')}</div>
  if (me.needAuth) return <Login onDone={load} />
  return <Simulator me={me} />
}

function Login({ onDone }: { onDone: () => void }) {
  const [u, setU] = useState('')
  const [p, setP] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    setBusy(true); setErr('')
    const r = await fetch('/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: u, password: p }) })
    setBusy(false)
    if (r.ok) onDone(); else setErr('Wrong username or password')
  }
  return (
    <div className="loginpage">
      <form className="logincard" onSubmit={(e) => { e.preventDefault(); submit() }}>
        <div className="brand"><span className="logo">◆</span> AlgoSim</div>
        <p className="muted">Options backtesting simulator</p>
        <label>Username<input autoFocus autoComplete="username" value={u} onChange={(e) => setU(e.target.value)} /></label>
        <label>Password<input type="password" autoComplete="current-password" value={p} onChange={(e) => setP(e.target.value)} /></label>
        {err && <p className="neg">{err}</p>}
        <button className="btn blue-solid" type="submit" disabled={busy || !u || !p}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </div>
  )
}

function Simulator({ me }: { me: any }) {
  const isAdmin = !!me.isAdmin
  type Page = 'dash' | 'my' | 'sim' | 'bt'
  const HASH: Record<Page, string> = { dash: '#', my: '#strategies', bt: '#backtest', sim: '#simulator' }
  const [page, setPage] = useState<Page>(() => (Object.keys(HASH) as Page[]).find((k) => k !== 'dash' && HASH[k] === location.hash) || 'dash')
  const go = (p: Page) => { setPage(p); history.replaceState(null, '', HASH[p]); window.scrollTo(0, 0) }
  const openStrategy = (x: any) => { try { localStorage.setItem('algosim.bt.draft', JSON.stringify(x)); if (x.type === 'positional') localStorage.setItem('algosim.bd.mode', 'range') } catch { /* ignore */ } go('bt') }
  const createIn = (folder: string) => { try { localStorage.setItem('algosim.bt.new', folder) } catch { /* ignore */ } go('bt') }
  const [index, setIndex] = useState('NIFTY')
  const [days, setDays] = useState<string[]>([])
  const [ts, setTs] = useState<string>('')
  const autoDay = useRef('') // day the page opened on by itself (not picked by the user)
  const [expiry, setExpiry] = useState<string | null>(null)
  const [st, setSt] = useState<SimState | null>(null)
  const [quotes, setQuotes] = useState<Record<string, Quote>>({})
  const [legs, setLegs] = useState<Leg[]>([])
  const [mult, setMult] = useState(1)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [auth, setAuth] = useState(true)
  const [cov, setCov] = useState<any>(null)
  const [covOpen, setCovOpen] = useState(false)
  const openCov = () => { setCovOpen(true); setCov(null); fetch('/api/coverage').then((r) => r.json()).then(setCov).catch(() => setCov({ error: 'failed' })) }
  const logout = () => fetch('/api/logout', { method: 'POST' }).finally(() => location.reload())
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(0)
  const [tab, setTab] = useState<'payoff' | 'strategy' | 'index' | 'both'>('payoff')
  const [cat, setCat] = useState('Neutral')
  const [hideChain, setHideChain] = useState(false)
  const [bottom, setBottom] = useState<'positions' | 'greeks'>('positions')
  const [showOI, setShowOI] = useState(true)
  const [saved, setSaved] = useState<Saved[]>(loadSaved)
  const [savedOpen, setSavedOpen] = useState(false)
  const [series, setSeries] = useState<any>(null)
  const [live, setLive] = useState(false)
  const [nonce, setNonce] = useState(0)
  const [width, setWidth] = useState(40)
  const [tick, setTick] = useState(0)
  const [showGreeks, setShowGreeks] = useState(false)
  const reqId = useRef(0)
  const silent = useRef(false)
  const [filling, setFilling] = useState(false)
  const [bf, setBf] = useState<any>(null)
  useEffect(() => {
    const load = () => fetch('/api/backfill').then((r) => r.json()).then(setBf).catch(() => {})
    load()
    const t = setInterval(load, 10000)
    return () => clearInterval(t)
  }, [])

  // ---- trading days
  useEffect(() => {
    const ck = `algosim.days.${index}`
    // open on the latest prices (end of the latest closed day, i.e. the closing prices the broker shows);
    // a newer day list (cached list first, then the server's) moves the view along until the user picks a time
    const use = (d: string[]) => {
      if (!d.length) return
      setDays(d)
      const want = `${openDay(d)}T15:59`
      setTs((cur) => {
        if (cur && !(cur.slice(0, 10) === autoDay.current && want.slice(0, 10) > autoDay.current)) return cur
        autoDay.current = want.slice(0, 10)
        return want
      })
    }
    try { use(JSON.parse(localStorage.getItem(ck) || '[]')) } catch { /* ignore */ }
    fetch(`/api/days?index=${index}`).then(async (r) => {
      if (r.status === 401) { const j = await r.json().catch(() => ({})); if (j.error === 'needauth') { localStorage.removeItem('algosim.me'); location.reload() } else setErr(j.detail || 'Data not available'); return }
      if (!r.ok) { const j = await r.json().catch(() => ({})); setErr(j.detail || `Server error ${r.status}`); return }
      const d: string[] = await r.json()
      try { localStorage.setItem(ck, JSON.stringify(d)) } catch { /* ignore */ }
      use(d)
    }).catch(() => setErr('Backend not reachable'))
  }, [index])

  const sigs = useMemo(() => [...new Set(legs.map(legSig))], [legs])
  const sigKey = sigs.join(',')

  // ---- simulator state
  useEffect(() => {
    if (!ts) return
    const id = ++reqId.current
    const quiet = silent.current
    silent.current = false
    const showSpin = quiet ? null : setTimeout(() => { if (id === reqId.current) setLoading(true) }, 400)
    const legReq = sigs.map((s) => { const [e, k, t] = s.split('|'); return { expiry: e, strike: +k, type: t as 'CE' | 'PE' } })
    // history: one day file per (day, expiry) from R2/CDN, every minute computed in the browser (instant);
    // live mode still asks the server (Upstox option chain)
    const req: Promise<SimState> = live ? post('/api/state', { index, ts, expiry, live, width, legs: legReq }) : dayState(index, ts, expiry, legReq, width)
    req
      .then((j: SimState) => {
        if (id !== reqId.current) return
        setErr(null); setAuth(true); setSt(j)
        const q: Record<string, Quote> = {}
        sigs.forEach((s, i) => { q[s] = j.legs[i] })
        setQuotes(q)
        setLegs((ls) => ls.some((l) => l.entry == null && q[legSig(l)]?.ltp != null)
          ? ls.map((l) => (l.entry == null && q[legSig(l)]?.ltp != null ? { ...l, entry: q[legSig(l)].ltp! } : l)) : ls)
        if (j.ts !== ts && !live) setTs(j.ts)
        if (!live) preload(index, days, j.day, j.expiry)
        // keep filling strikes / legs that Upstox hasn't delivered yet, without blocking the UI
        const more = (j as any).pending > 0 || j.legs.some((q) => q.error && !/expired|not found|no data/.test(q.error))
        setFilling(more)
        if (more && !live) setTimeout(() => { if (id === reqId.current) { silent.current = true; setNonce((n) => n + 1) } }, 1500)
      })
      .catch((e) => {
        if (id !== reqId.current) return
        if (e.code === 'needauth') { location.reload(); return }
        if (e.code === 'auth') { setErr('Data not available for this date yet'); return }
        if (e.code === 'ratelimit' || e.code === 'timeout') {
          const wait = Math.min(e.retryAfter || 5, 60)
          setErr(`Data server busy — retrying in ${wait}s`)
          setTimeout(() => { if (id === reqId.current) setNonce((n) => n + 1) }, wait * 1000)
          return
        }
        setErr(e.message); setPlaying(false)
      })
      .finally(() => { if (showSpin) clearTimeout(showSpin); if (id === reqId.current) setLoading(false) })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, ts, expiry, sigKey, live, tick, nonce, width, days.length > 0])

  // ---- live polling (Upstox option chain API, every 5s)
  useEffect(() => {
    if (!live) return
    const t = setInterval(() => setTick((x) => x + 1), 5000)
    return () => clearInterval(t)
  }, [live])
  const goLive = () => { setPlaying(false); setLive((l) => { if (l && st) setTs(st.ts); return !l }) }

  // ---- time navigation
  const shiftDay = useCallback((dir: number) => {
    if (!ts || !days.length) return
    const base = live && st ? st.ts : ts
    setLive(false)
    const d = base.slice(0, 10)
    const i = days.indexOf(d)
    const j = Math.min(Math.max((i < 0 ? days.length - 1 : i) + dir, 0), days.length - 1)
    setTs(`${days[j]}${base.slice(10)}`)
  }, [ts, days, live, st])
  const move = (m: number) => { if (!ts) return; const base = live && st ? st.ts : ts; setLive(false); setTs(withMin(base, toMin(base) + m)) }

  // ---- autoplay
  useEffect(() => {
    if (!playing || loading || !ts) return
    if (toMin(ts) >= (st?.endMin ?? EOD)) { setPlaying(false); return }
    const t = setTimeout(() => move(SPEEDS[speed].step), SPEEDS[speed].ms)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, loading, ts, speed])

  // ---- legs helpers
  const lotOf = (l: Leg) => quotes[legSig(l)]?.lot || st?.lot || 1
  const qtyOf = (l: Leg) => l.lots * lotOf(l) * mult
  const addLeg = (side: 'B' | 'S', type: 'CE' | 'PE', strike: number, exp = st?.expiry, lots = 1) => {
    if (!exp || !ts) return
    setLegs((ls) => [...ls, { id: nextId++, side, type, strike, expiry: exp, lots, entry: null, entryTs: live && st ? st.ts : ts, on: true }])
  }
  const upd = (id: number, patch: Partial<Leg>, reprice = false) => {
    setLegs((ls) => ls.map((l) => (l.id === id ? { ...l, ...patch, ...(reprice ? { entry: null, entryTs: live && st ? st.ts : ts, exit: undefined } : {}) } : l)))
    if (reprice) setNonce((n) => n + 1)
  }

  const applyTemplate = (t: Template) => {
    if (!st) return
    const strikes = st.chain.map((r) => r.strike)
    const fwd = st.F || st.spot // ATM = strike nearest the forward (delta ~0.50), as brokers / futures-based chains show
    const atm = strikes.reduce((a, b) => (Math.abs(b - fwd) < Math.abs(a - fwd) ? b : a), strikes[0])
    const ei = st.expiries.indexOf(st.expiry)
    const next = st.expiries[ei + 1] || st.expiry
    const newLegs: Leg[] = t.legs.map((tl) => {
      const want = atm + tl.off * st.step
      const k = strikes.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a), strikes[0])
      return { id: nextId++, side: tl.side, type: tl.type, strike: k, expiry: tl.exp ? next : st.expiry, lots: tl.lots ?? 1, entry: null, entryTs: ts, on: true }
    })
    setLegs(newLegs)
  }

  // ---- analytics
  const calc = useMemo(() => {
    if (!st) return null
    const active: MLeg[] = []
    let realized = 0, current = 0
    const used: Leg[] = []
    for (const l of legs) {
      if (!l.on || l.entry == null) continue
      const q = quotes[legSig(l)]
      const sign = l.side === 'B' ? 1 : -1
      const qty = qtyOf(l)
      if (l.exit) { realized += sign * qty * (l.exit.price - l.entry); continue }
      if (q && (q as any).settled && q.ltp != null) { realized += sign * qty * (q.ltp - l.entry); continue }
      if (!q || q.error || q.ltp == null) continue
      active.push({ sign, qty, K: l.strike, type: l.type, entry: l.entry, ltp: q.ltp, iv: q.iv!, T: q.T!, Fratio: q.F! / st.spot })
      current += sign * qty * (q.ltp - l.entry)
      used.push(l)
    }
    if (!active.length) return { current: current + realized, realized, a: null as any, margin: 0, mi: null as MarginInfo | null, active, spot: st.spot }
    const atmRow = st.chain.reduce((a, b) => (Math.abs(b.strike - st.F) < Math.abs(a.strike - st.F) ? b : a), st.chain[0])
    const atmIv = ((atmRow?.ce?.iv || 0) + (atmRow?.pe?.iv || 0)) / ((atmRow?.ce?.iv ? 1 : 0) + (atmRow?.pe?.iv ? 1 : 0) || 1) || (st.vix || 15) / 100
    const a = analyse(active, st.spot, realized, atmIv, null)
    const mi = spanMargin(active, st.spot, st.fut?.price || st.F)
    const margin = mi.total
    return { current: current + realized, realized, a, margin, mi, active, spot: st.spot }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st, legs, quotes, mult])

  // ---- intraday series for chart tabs
  useEffect(() => {
    if (tab === 'payoff' || !ts || !st) return
    const body = {
      index, ts,
      legs: legs.filter((l) => l.on && l.entry != null).map((l) => ({
        expiry: l.expiry, strike: l.strike, type: l.type, side: l.side, qty: qtyOf(l), entry: l.entry, entryTs: l.entryTs,
        exitTs: l.exit?.ts, exitPrice: l.exit?.price,
      })),
    }
    post('/api/series', body).then(setSeries).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, st, legs, mult])

  // ---- save / load
  const persist = (s: Saved[]) => { setSaved(s); try { localStorage.setItem('algosim.saved', JSON.stringify(s)) } catch { /* ignore */ } }
  const save = () => {
    const name = prompt('Name this strategy', `${index} ${ts.replace('T', ' ')}`)
    if (name) persist([{ name, index, ts, expiry, legs, mult, at: Date.now() }, ...saved])
  }
  const load = (s: Saved) => { setIndex(s.index); setTs(s.ts); setExpiry(s.expiry); setLegs(s.legs); setMult(s.mult); setSavedOpen(false) }

  const switchIndex = (dir: number) => {
    const i = (INDICES.indexOf(index) + dir + INDICES.length) % INDICES.length
    setIndex(INDICES[i]); setLegs([]); setExpiry(null); setSt(null)
  }

  // ---------------------------------------------------------------- render
  return (
    <div className="app">
      <header className="top">
        <div className="brand" onClick={() => go('dash')}><span className="logo">◆</span> AlgoSim</div>
        <nav className="pills">
          <a className={page === 'dash' ? 'active' : ''} onClick={() => go('dash')}>Dashboard</a>
          <a className={page === 'my' ? 'active' : ''} onClick={() => go('my')}>My Strategies</a>
          <a className={page === 'bt' ? 'active' : ''} onClick={() => go('bt')}>Backtest / Algo</a>
          <a className={page === 'sim' ? 'active' : ''} onClick={() => go('sim')}>Options Builder</a>
        </nav>
        {bf && bf.state !== 'complete' && bf.total > 0 && (
          <div className="bf" title={`Downloading all history into the local database so every date opens instantly.\n${bf.current || ''}\nDB size: ${bf.dbMB} MB${bf.error ? '\n' + bf.error : ''}`}>
            History download {bf.pct}%{bf.etaMin != null ? ` · ~${bf.etaMin < 90 ? bf.etaMin + ' min' : Math.round(bf.etaMin / 60) + ' h'} left` : ''}
            <div className="bfbar"><div style={{ width: `${bf.pct}%` }} /></div>
          </div>
        )}
        <div className="who">
          {isAdmin && <button className="ghost" onClick={openCov} title="Which dates are fully stored">Data coverage</button>}
          {me.authOn && <><span className="muted">{me.user}</span><button className="ghost" onClick={logout}>Sign out</button></>}
        </div>
        <div className="status">{page !== 'sim' ? <span className="dot" /> : loading ? <span className="spin">Loading data…</span> : filling ? <span className="spin soft">Filling strikes…</span> : err ? <span className="neg">{err}</span> : <span className="dot" />}</div>
      </header>

      {page === 'dash' ? <Dashboard go={go} days={days} /> : page === 'my' ? <div className="dash"><MyStrategies open={openStrategy} create={createIn} /></div> : page === 'bt' ? <Suspense fallback={<div className="boot">Loading…</div>}><Backtest /></Suspense> : (<>
      <div className="bar2">
        <div className="idx">
          <span className="badge">{BADGE[index]}</span>
          <select value={index} onChange={(e) => { setIndex(e.target.value); setLegs([]); setExpiry(null); setSt(null) }}>
            {INDICES.map((i) => <option key={i}>{i}</option>)}
          </select>
          <button className="ghost" onClick={() => switchIndex(-1)}>‹</button>
          <button className="ghost" onClick={() => switchIndex(1)}>›</button>
        </div>
        <div className="mid">
          {legs.length > 0 && <button className="btn green" onClick={save}>💾 Save</button>}
          <div className="rel">
            <button className="btn" onClick={() => setSavedOpen((o) => !o)}>🗂 Saved</button>
            {savedOpen && (
              <div className="menu">
                {saved.length === 0 && <div className="muted pad">Nothing saved yet</div>}
                {saved.map((s, i) => (
                  <div key={s.at} className="menu-row">
                    <a onClick={() => load(s)}>{s.name}</a>
                    <button className="ghost" onClick={() => persist(saved.filter((_, j) => j !== i))}>✕</button>
                  </div>
                ))}
              </div>
            )}
          </div>
          {legs.length > 0 && <button className="btn red" onClick={() => { setLegs([]); setTab('payoff') }}>Reset/New</button>}
        </div>
        <div className="play">
          {isAdmin && <button className={`btn live ${live ? 'on' : ''}`} onClick={goLive} title="Live prices & Greeks">● Live</button>}
          <button className={`btn ${playing ? 'blue-solid' : 'blue'}`} disabled={live} onClick={() => setPlaying((p) => !p)}>{playing ? '❚❚ Pause' : '▶ Autoplay'}</button>
          <select value={speed} onChange={(e) => setSpeed(+e.target.value)}>
            {SPEEDS.map((s, i) => <option key={i} value={i}>{s.label}</option>)}
          </select>
        </div>
      </div>

      <div className="timebar">
        <button onClick={() => shiftDay(-1)}>-1d</button>
        <button onClick={() => { setLive(false); ts && setTs(withMin(live && st ? st.ts : ts, SOD)) }}>SOD</button>
        <button onClick={() => move(-60)}>-1h</button>
        <button onClick={() => move(-15)}>-15m</button>
        <button onClick={() => move(-5)}>-5m</button>
        <button onClick={() => move(-1)}>-1m</button>
        <div className="when">
          {live ? <span className="livetag">● LIVE {st?.ts?.slice(11, 16)}</span> : <span className="wday">{ts ? fmtTs(ts).split(' ')[0] : ''}</span>}
          <input type="date" aria-label="Date" value={(live && st ? st.ts : ts).slice(0, 10)} min={days[0]} max={days[days.length - 1]}
            onChange={(e) => {
              const v = e.target.value
              if (!v) return
              const i = days.findIndex((d) => d > v)
              const d = i === -1 ? days[days.length - 1] : i === 0 ? days[0] : days.includes(v) ? v : days[i - 1]
              setLive(false); setTs(`${d}${ts.slice(10) || 'T09:15'}`)
            }} />
          <input type="time" aria-label="Time" min="09:15" max="15:59" step={60} value={(live && st ? st.ts : ts).slice(11, 16)}
            onChange={(e) => { const v = e.target.value; if (v) { setLive(false); setTs(withMin(ts, +v.slice(0, 2) * 60 + +v.slice(3, 5))) } }} />
        </div>
        <button onClick={() => move(1)}>+1m</button>
        <button onClick={() => move(5)}>+5m</button>
        <button onClick={() => move(15)}>+15m</button>
        <button onClick={() => move(60)}>+1h</button>
        <button onClick={() => { setLive(false); ts && setTs(withMin(live && st ? st.ts : ts, EOD)) }}>EOD</button>
        <button onClick={() => shiftDay(1)}>+1d</button>
      </div>

      <main className={`body ${hideChain ? 'nochain' : ''} ${loading && !live && !st ? 'busy' : ''}`}>
        {!hideChain && (
          <section className="panel left">
            <div className="quote">
              <span>SPOT: <b>{st ? inr(st.spot) : '—'}</b></span>
              <span>VIX: <b>{st?.vix ?? '—'}</b></span>
              <span>FUT {st?.fut ? `(${fmtDate(st.fut.expiry)})` : ''}: <b>{st?.fut ? inr(st.fut.price) : '—'}</b></span>
              <label className="gtoggle"><input type="checkbox" checked={showGreeks} onChange={(e) => setShowGreeks(e.target.checked)} /> Greeks</label>
              <button className="link" onClick={() => setHideChain(true)}>Hide Chain</button>
            </div>
            <div className="expiries">
              {st?.expiries.slice(0, 4).map((e) => (
                <button key={e} className={e === st.expiry ? 'on' : ''} onClick={() => setExpiry(e)}>
                  {fmtDate(e)} ({daysBetween(st.day, e)}d)
                </button>
              ))}
              {st && st.expiries.length > 4 && (
                <select value={st.expiries.indexOf(st.expiry) >= 4 ? st.expiry : ''} onChange={(e) => setExpiry(e.target.value)}>
                  <option value="">More…</option>
                  {st.expiries.slice(4).map((e) => <option key={e} value={e}>{fmtDate(e)} ({daysBetween(st.day, e)}d)</option>)}
                </select>
              )}
            </div>
            {st && <Chain st={st} onAdd={addLeg} greeks={showGreeks} />}
            {st && (st as any).totalStrikes > st.chain.length && (
              <button className="more" onClick={() => setWidth(999)}>Show all {(st as any).totalStrikes} strikes (currently {st.chain.length}, ±{Math.round((st.chain[st.chain.length - 1].strike - st.chain[0].strike) / 2)} pts)</button>
            )}
            {st?.source && <div className="src">Prices: {st.source}</div>}
          </section>
        )}

        <section className="panel right">
          <div className="tabs">
            {hideChain && <button className="link" onClick={() => setHideChain(false)}>Show Chain</button>}
            {([['payoff', 'Payoff'], ['strategy', 'Strategy Chart'], ['index', `${index} Chart`], ['both', `Strategy Chart + ${index} Chart`]] as const).map(([k, l]) => (
              <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>
            ))}
            {legs.length > 0 && tab === 'payoff' && (
              <label className="toggle"><input type="checkbox" checked={showOI} onChange={(e) => setShowOI(e.target.checked)} /> Show OI</label>
            )}
          </div>

          {tab !== 'payoff' ? (
            <div className="chartbox big">
              {series ? <EChart option={seriesOption(series, tab, index)} /> : <div className="muted pad">Loading chart…</div>}
            </div>
          ) : legs.length === 0 ? (
            <Strategies cat={cat} setCat={setCat} onPick={applyTemplate} />
          ) : (
            <>
              <div className="payoff">
                <Stats calc={calc} />
                <div className="chartbox">
                  {calc?.a ? <EChart option={payoffOption(calc.a, st!.spot, st!.chain, st!.step, showOI)} /> : <div className="muted pad">Waiting for prices…</div>}
                </div>
              </div>
              <div className="subtabs">
                <button className={bottom === 'positions' ? 'on' : ''} onClick={() => setBottom('positions')}>Positions</button>
                <button className={bottom === 'greeks' ? 'on' : ''} onClick={() => setBottom('greeks')}>Greeks</button>
              </div>
              {bottom === 'positions'
                ? <Positions legs={legs} quotes={quotes} st={st} mult={mult} setMult={setMult} qtyOf={qtyOf} upd={upd} ts={ts} total={calc?.current ?? 0}
                    remove={(id) => setLegs((ls) => ls.filter((l) => l.id !== id))} setAll={(on) => setLegs((ls) => ls.map((l) => ({ ...l, on })))} />
                : <Greeks legs={legs} quotes={quotes} qtyOf={qtyOf} />}
            </>
          )}
        </section>
      </main>

      </>)}
      {covOpen && (
        <div className="overlay" onClick={() => setCovOpen(false)}>
          <div className="dialog cov" onClick={(e) => e.stopPropagation()}>
            <h3>Data stored in R2</h3>
            {!cov ? <p className="muted">Checking R2…</p> : cov.error ? <p className="neg">{cov.detail || cov.error}</p> : (
              <>
                <p className="muted">A day is ready when its index data and nearest-expiry option chain are stored. Updated {cov.generated}.</p>
                {cov.totalMB != null && <p><b>Total size in R2: {cov.totalMB >= 1000 ? `${(cov.totalMB / 1000).toFixed(2)} GB` : `${cov.totalMB} MB`}</b>
                  <span className="muted"> · {Object.entries(cov.size || {}).map(([k, v]: any) => `${k.replace('opt/', '')} ${v.mb} MB`).join(' · ')}</span></p>}
                {Object.entries(cov.indices).map(([und, v]: any) => (
                  <div key={und} className="covblock">
                    <b>{und}: {v.ready}/{v.trading} days ready ({v.pct}%)</b>
                    <table>
                      <tbody>
                        {Object.entries(v.months).sort().map(([mon, m]: any) => (
                          <tr key={mon} title={m.missing.length ? 'Missing: ' + m.missing.join(', ') : 'Complete'}>
                            <td>{mon}</td>
                            <td className="covbar"><div style={{ width: `${(100 * m.ready) / m.trading}%` }} /></td>
                            <td className={m.ready === m.trading ? 'pos' : ''}>{m.ready}/{m.trading}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))}
              </>
            )}
            <button className="btn" onClick={() => setCovOpen(false)}>Close</button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------- option chain
function Chain({ st, onAdd, greeks }: { st: SimState; onAdd: (s: 'B' | 'S', t: 'CE' | 'PE', k: number) => void; greeks: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const maxOI = Math.max(1, ...st.chain.flatMap((r) => [r.ce?.oi || 0, r.pe?.oi || 0]))
  const fwd = st.F || st.spot // ATM = strike nearest the forward (delta ~0.50)
  const atm = st.chain.reduce((a, b) => (Math.abs(b.strike - fwd) < Math.abs(a.strike - fwd) ? b : a), st.chain[0])?.strike
  useEffect(() => {
    ref.current?.querySelector('.atm')?.scrollIntoView({ block: 'center' })
  }, [st.expiry, st.day, st.chain.length])
  const stale = (c: any) => (c.age > 300 ? <span className="stale" title={`Last trade ${Math.round(c.age / 60)} min before this time`}>⚠ </span> : null)
  const bs = (t: 'CE' | 'PE', k: number) => (
    <span className="bs"><button className="b" onClick={() => onAdd('B', t, k)}>B</button><button className="s" onClick={() => onAdd('S', t, k)}>S</button></span>
  )
  return (
    <div className="chain" ref={ref}>
      <table>
        <thead><tr>{greeks && <><th>Vega</th><th>Theta</th><th>Gamma</th><th>IV</th></>}<th>CallΔ</th><th className="l">LTP</th><th className="r">OI</th><th className="c">Strike</th><th className="l">OI</th><th className="r">LTP</th><th>PutΔ</th>{greeks && <><th>IV</th><th>Gamma</th><th>Theta</th><th>Vega</th></>}</tr></thead>
        <tbody>
          {st.chain.map((r) => {
            const itmC = r.strike < st.spot, itmP = r.strike > st.spot
            return (
              <tr key={r.strike} className={r.strike === atm ? 'atm' : ''}>
                {greeks && <G c={r.ce} itm={itmC} order="ce" />}
                <td className={itmC ? 'itm' : ''}>{r.ce?.delta ?? '—'}</td>
                <td className={`l ${itmC ? 'itm' : ''} cell`}>{r.ce ? <>{stale(r.ce)}{inr(r.ce.ltp)}</> : <span className="nodata" title="No trades in this contract up to this time">—</span>}{bs('CE', r.strike)}</td>
                <td className={`r ${itmC ? 'itm' : ''}`}><div className="oibar ce" style={{ width: `${((r.ce?.oi || 0) / maxOI) * 100}%` }} /></td>
                <td className="c"><span className="strike">{r.strike}</span></td>
                <td className={`l ${itmP ? 'itm' : ''}`}><div className="oibar pe" style={{ width: `${((r.pe?.oi || 0) / maxOI) * 100}%` }} /></td>
                <td className={`r ${itmP ? 'itm' : ''} cell`}>{bs('PE', r.strike)}{r.pe ? <>{stale(r.pe)}{inr(r.pe.ltp)}</> : <span className="nodata" title="No trades in this contract up to this time">—</span>}</td>
                <td className={itmP ? 'itm' : ''}>{r.pe?.delta ?? '—'}</td>
                {greeks && <G c={r.pe} itm={itmP} order="pe" />}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function G({ c, itm, order }: { c: any; itm: boolean; order: 'ce' | 'pe' }) {
  const cls = itm ? 'itm g' : 'g'
  const v = [
    <td key="iv" className={cls}>{c?.iv != null ? (c.iv * 100).toFixed(1) : '—'}</td>,
    <td key="ga" className={cls}>{c?.gamma != null ? c.gamma.toFixed(4) : '—'}</td>,
    <td key="th" className={cls}>{c?.theta != null ? c.theta.toFixed(1) : '—'}</td>,
    <td key="ve" className={cls}>{c?.vega != null ? c.vega.toFixed(1) : '—'}</td>,
  ]
  return <>{order === 'ce' ? v.reverse() : v}</>
}

// ---------------------------------------------------------------- ready-made strategies
function Thumb({ t, id }: { t: Template; id: string }) {
  const ys = thumbPayoff(t)
  const W = 240, H = 110, pad = 8
  const mx = Math.max(...ys.map(Math.abs), 0.01)
  const y = (v: number) => H / 2 - (v / mx) * (H / 2 - pad)
  const pts = ys.map((v, i) => `${(i / (ys.length - 1)) * W},${y(v)}`).join(' ')
  const area = `0,${H / 2} ${pts} ${W},${H / 2}`
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="thumb">
      <defs>
        <clipPath id={`${id}a`}><rect x="0" y="0" width={W} height={H / 2} /></clipPath>
        <clipPath id={`${id}b`}><rect x="0" y={H / 2} width={W} height={H / 2} /></clipPath>
      </defs>
      <polygon points={area} fill="rgba(22,163,74,.15)" clipPath={`url(#${id}a)`} />
      <polygon points={area} fill="rgba(220,38,38,.13)" clipPath={`url(#${id}b)`} />
      <polyline points={pts} fill="none" stroke="#16a34a" strokeWidth="3" clipPath={`url(#${id}a)`} />
      <polyline points={pts} fill="none" stroke="#dc2626" strokeWidth="3" clipPath={`url(#${id}b)`} />
    </svg>
  )
}

function Strategies({ cat, setCat, onPick }: { cat: string; setCat: (c: string) => void; onPick: (t: Template) => void }) {
  return (
    <div className="ready">
      <h4>Ready-Made Strategies</h4>
      <div className="cats">
        {Object.keys(STRATEGIES).map((c) => <button key={c} className={cat === c ? 'on' : ''} onClick={() => setCat(c)}>{c}</button>)}
      </div>
      <div className="grid">
        {STRATEGIES[cat].map((t, i) => (
          <div key={t.name} className="card" onClick={() => onPick(t)}>
            <Thumb t={t} id={`th${cat}${i}`} />
            <div className="name">{t.name}</div>
          </div>
        ))}
      </div>
      <p className="muted hint">Or click <b>B</b> / <b>S</b> next to any price in the option chain to build your own.</p>
    </div>
  )
}

// ---------------------------------------------------------------- stats
function Stats({ calc }: { calc: any }) {
  if (!calc) return <div className="stats" />
  const { a, margin, current } = calc
  const pct = (v: number) => (margin ? ` (${((v / margin) * 100).toFixed(2)}%)` : '')
  const money = (v: number | 'Unlimited') => (v === 'Unlimited' ? 'Unlimited' : `${v >= 0 ? '+' : ''}${inr(v, 1)}${pct(v)}`)
  const rr = a && a.maxProfit !== 'Unlimited' && a.maxLoss !== 'Unlimited' && a.maxLoss < 0 ? (a.maxProfit / -a.maxLoss).toFixed(2) : '—'
  return (
    <div className="stats">
      <div><label>P&L</label><div className={`pill ${current >= 0 ? 'pos' : 'neg'}`}>{inr(current)}{pct(current)}</div></div>
      <div className="margin">
        <label>Margin required <i title={calc.mi ? `SPAN ${inr(calc.mi.span, 0)} + Exposure ${inr(calc.mi.exposure, 0)} + Premium paid ${inr(calc.mi.buyPremium, 0)}\nWith sold-premium credit (final): ${inr(calc.mi.withCredit, 0)}\nNSE SPAN-style model calibrated to broker margins` : ''}>ⓘ</i></label>
        <b>{inr(margin)}</b>
        {calc.mi && <div className="msub">SPAN {inr(calc.mi.span, 0)} · Exp {inr(calc.mi.exposure, 0)} · Prem {inr(calc.mi.buyPremium, 0)}<br />After premium credit: {inr(calc.mi.withCredit, 0)}</div>}
      </div>
      {a && <>
        <div className="two"><div><label>POP</label><b>{(a.pop * 100).toFixed(0)}%</b></div><div><label>Reward : Risk</label><b>{rr}</b></div></div>
        <div><label>Max Profit</label><b className="pos">{money(a.maxProfit)}</b></div>
        <div><label>Max Loss</label><b className="neg">{money(a.maxLoss)}</b></div>
        <div><label>Breakevens</label>{a.breakevens.length ? a.breakevens.map((b: number, i: number) => <div key={i}>{inr(b, 0)} <span className="muted">({(((b - calc.spot) / calc.spot) * 100).toFixed(2)}%)</span></div>) : <b>—</b>}</div>
      </>}
    </div>
  )
}

// ---------------------------------------------------------------- positions
function Positions({ legs, quotes, st, mult, setMult, qtyOf, upd, remove, setAll, ts, total }: any) {
  const exps: string[] = st?.expiries || []
  const step = st?.step || 50
  return (
    <div className="positions">
      <table>
        <thead>
          <tr>
            <th><input type="checkbox" checked={legs.every((l: Leg) => l.on)} onChange={(e) => setAll(e.target.checked)} /></th>
            <th>B/S</th><th>Lots</th><th>Expiry</th><th>Strike</th><th>Type</th><th>Entry</th><th>LTP/Exit</th><th>P&L</th><th>Exit</th>
          </tr>
          <tr className="sub">
            <td colSpan={10}>
              Multiplier: <button className="ghost" onClick={() => setMult(Math.max(1, mult - 1))}>−</button><b>{mult}</b>
              <button className="ghost" onClick={() => setMult(mult + 1)}>+</button>
              <span className="muted"> Qty/lot: {st?.lot}</span>
              <span className="right">Total P&L: <b className={total >= 0 ? 'pos' : 'neg'}>{total >= 0 ? '+' : ''}{inr(total)}</b></span>
            </td>
          </tr>
        </thead>
        <tbody>
          {legs.map((l: Leg) => {
            const q: Quote = quotes[legSig(l)] || {}
            const sign = l.side === 'B' ? 1 : -1
            const px = l.exit ? l.exit.price : q.ltp
            const raw = l.entry != null && px != null ? sign * qtyOf(l) * (px - l.entry) : null
            const pnl = raw == null ? null : Math.abs(raw) < 0.5 ? 0 : raw
            return (
              <tr key={l.id} className={l.on ? '' : 'off'}>
                <td><input type="checkbox" checked={l.on} onChange={(e) => upd(l.id, { on: e.target.checked })} /></td>
                <td><button className={`tag ${l.side === 'B' ? 'b' : 's'}`} onClick={() => upd(l.id, { side: l.side === 'B' ? 'S' : 'B' })}>{l.side}</button></td>
                <td><input className="num" type="number" min={1} value={l.lots} onChange={(e) => upd(l.id, { lots: Math.max(1, +e.target.value) })} /></td>
                <td>
                  <select value={l.expiry} onChange={(e) => upd(l.id, { expiry: e.target.value }, true)}>
                    {(exps.includes(l.expiry) ? exps : [l.expiry, ...exps]).map((e) => <option key={e} value={e}>{fmtDate(e)}</option>)}
                  </select>
                </td>
                <td className="strikecell">
                  <button className="ghost" onClick={() => upd(l.id, { strike: l.strike - step }, true)}>−</button>
                  <span>{l.strike}</span>
                  <button className="ghost" onClick={() => upd(l.id, { strike: l.strike + step }, true)}>+</button>
                </td>
                <td><button className={`tag ${l.type === 'CE' ? 'ce' : 'pe'}`} onClick={() => upd(l.id, { type: l.type === 'CE' ? 'PE' : 'CE' }, true)}>{l.type}</button></td>
                <td>{l.entry != null ? inr(l.entry) : '…'}</td>
                <td>{q.error ? <span className="neg" title={q.error}>n/a</span> : px != null ? inr(px) : '…'}{l.exit && <span className="muted"> (exited)</span>}{(q as any).settled && !l.exit && <span className="muted"> (settled)</span>}</td>
                <td className={pnl == null ? '' : pnl >= 0 ? 'pos' : 'neg'}>{pnl == null ? '—' : `${pnl >= 0 ? '+' : ''}${inr(pnl, 0)}`}</td>
                <td className="actions">
                  {!l.exit && q.ltp != null && <button className="ghost" title="Exit at LTP" onClick={() => upd(l.id, { exit: { price: q.ltp!, ts } })}>⏏</button>}
                  <button className="ghost" title="Re-enter at current price" onClick={() => upd(l.id, {}, true)}>↻</button>
                  <button className="ghost del" title="Delete" onClick={() => remove(l.id)}>🗑</button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function Greeks({ legs, quotes, qtyOf }: any) {
  const tot = { delta: 0, gamma: 0, theta: 0, vega: 0 }
  const rows = legs.filter((l: Leg) => l.on && !l.exit).map((l: Leg) => {
    const q: Quote = quotes[legSig(l)] || {}
    const m = (l.side === 'B' ? 1 : -1) * qtyOf(l)
    const g = { delta: (q.delta || 0) * m, gamma: (q.gamma || 0) * m, theta: (q.theta || 0) * m, vega: (q.vega || 0) * m }
    ;(Object.keys(tot) as (keyof typeof tot)[]).forEach((k) => (tot[k] += g[k]))
    return { l, q, g }
  })
  return (
    <div className="positions">
      <table>
        <thead><tr><th>Leg</th><th>IV</th><th>Delta</th><th>Gamma</th><th>Theta/day</th><th>Vega</th></tr></thead>
        <tbody>
          {rows.map(({ l, q, g }: any) => (
            <tr key={l.id}>
              <td>{l.side} {l.lots}× {l.strike} {l.type} {fmtDate(l.expiry)}</td>
              <td>{q.iv ? (q.iv * 100).toFixed(1) + '%' : '—'}</td>
              <td>{g.delta.toFixed(1)}</td><td>{g.gamma.toFixed(3)}</td><td>{g.theta.toFixed(0)}</td><td>{g.vega.toFixed(0)}</td>
            </tr>
          ))}
          <tr className="total"><td>Total</td><td /><td>{tot.delta.toFixed(1)}</td><td>{tot.gamma.toFixed(3)}</td><td>{tot.theta.toFixed(0)}</td><td>{tot.vega.toFixed(0)}</td></tr>
        </tbody>
      </table>
    </div>
  )
}
