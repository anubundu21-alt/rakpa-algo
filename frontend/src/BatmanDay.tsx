// Single-trade backtest: pick a date -> pick an expiry (30+ days) -> legs pre-filled by delta (editable) -> backtest.
import { useEffect, useMemo, useRef, useState } from 'react'
import { EChart, payoffOption } from './charts'
import { analyse, inr, type PLeg } from './lib'

type Leg = { side: 'BUY' | 'SELL'; type: 'CE' | 'PE'; strike: number; lots: number; delta: number }
type Quote = { ltp: number; delta: number | null; age: number }
type ChainRow = { strike: number; CE?: Quote; PE?: Quote }
type Lim = { on: boolean; mode: 'pct_margin' | 'amount' | 'pct_credit'; value: number }
type Exp = { expiry: string; dte: number; monthly: boolean; ready?: boolean }

const BATMAN_LEGS: Leg[] = [
  { side: 'BUY', type: 'PE', strike: 0, lots: 1, delta: 20 }, { side: 'SELL', type: 'PE', strike: 0, lots: 2, delta: 16 },
  { side: 'BUY', type: 'CE', strike: 0, lots: 1, delta: 20 }, { side: 'SELL', type: 'CE', strike: 0, lots: 2, delta: 16 },
]
const save = (k: string, v: any) => { try { localStorage.setItem('algosim.bd.' + k, JSON.stringify(v)) } catch { /* ignore */ } }
const load = <T,>(k: string, d: T): T => { try { const v = localStorage.getItem('algosim.bd.' + k); return v ? JSON.parse(v) : d } catch { return d } }
const post = async (url: string, body: any) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const j = await r.json()
  if (!r.ok) throw new Error(j.detail || 'Failed')
  return j
}
const fmtDay = (e: string) => new Date(e + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' })
const fmtExp = (e: string) => new Date(e + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })

export default function BatmanDay() {
  const [index, setIndex] = useState<string>(load('index', 'NIFTY'))
  const [days, setDays] = useState<string[]>([])
  const [day, setDay] = useState<string>(load('day', ''))
  const [time, setTime] = useState<string>(load('time', '09:30'))
  const [minDte, setMinDte] = useState<number>(load('minDte2', 0))
  const [maxDte, setMaxDte] = useState<number>(load('maxDte', 40))
  const [exps, setExps] = useState<{ day: string; list: Exp[] } | null>(null)
  const [expiry, setExpiry] = useState<string>('')
  const [legs, setLegs] = useState<Leg[]>(load('legs', BATMAN_LEGS))
  const [setupRaw, setSetup] = useState<any>(null)
  // only show legs that belong to the current date / expiry / time (never a previous selection)
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')
  const [tp, setTp] = useState<Lim>(load('tp', { on: true, mode: 'pct_margin', value: 1 }))
  const [sl, setSl] = useState<Lim>(load('sl', { on: true, mode: 'pct_margin', value: 1 }))
  const [exitTime, setExitTime] = useState<string>(load('exitTime', '15:00'))
  const [holdDays, setHoldDays] = useState<number>(load('holdDays', 1))
  const [res, setRes] = useState<any>(null)
  const [weekly, setWeekly] = useState<boolean>(load('weekly', false))
  useEffect(() => save('weekly', weekly), [weekly])
  const setup = setupRaw && setupRaw._day === day && setupRaw._expiry === expiry && setupRaw._time === time ? setupRaw : null
  const req = useRef(0) // only the latest request may update the page
  const upNow = useRef(false) // this day/expiry was downloaded from Upstox on request
  const prevDte = useRef<number | null>(null)

  useEffect(() => { save('index', index); save('day', day); save('time', time); save('minDte2', minDte); save('maxDte', maxDte); save('legs', legs.map((l) => ({ ...l, strike: 0 }))) }, [index, day, time, minDte, maxDte, legs])
  useEffect(() => { save('tp', tp); save('sl', sl); save('exitTime', exitTime); save('holdDays', holdDays) }, [tp, sl, exitTime, holdDays])

  // trading days (weekday sessions only)
  useEffect(() => {
    fetch(`/api/days?index=${index}`).then((r) => r.json()).then((d: string[]) => {
      const wd = d.filter((x) => { const g = new Date(x + 'T00:00:00').getDay(); return g > 0 && g < 6 })
      setDays(wd)
      if (!day || !wd.includes(day)) setDay(wd[wd.length - 2] || wd[wd.length - 1])
    }).catch(() => setErr('Could not load trading days'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index])

  // step 1: expiries with >= minDte days for this date (marked ready when prices are stored)
  useEffect(() => {
    if (!day || (days.length && !days.includes(day))) return
    const id = ++req.current
    setExps(null); setSetup(null); setRes(null); setErr('')
    fetch(`/api/pos/expiries?index=${index}&date=${day}&min_dte=${minDte}&max_dte=${maxDte}`).then((r) => r.json()).then((x: Exp[]) => {
      if (id !== req.current) return
      x = x.filter((e) => weekly || e.monthly)
      setExps({ day, list: x })
      // keep the expiry if still listed; else the ready one closest to the previous days-to-expiry (or the minimum)
      const want = prevDte.current ?? minDte
      const pool = x.some((e) => e.ready !== false) ? x.filter((e) => e.ready !== false) : x // prefer expiries with prices
      const keep = x.find((e) => e.expiry === expiry && e.ready !== false)
      const best = keep || pool.reduce((a: Exp | null, e) => (!a || Math.abs(e.dte - want) < Math.abs(a.dte - want) ? e : a), null)
      setExpiry(best?.expiry || '')
    }).catch(() => setErr('Could not load expiries'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index, day, minDte, maxDte, days.length, weekly])

  // step 2: strikes + pre-filled legs (by delta) — reloads whenever date, expiry or entry time changes
  const loadLegs = async (fixed?: Leg[], fromUpstox = false) => {
    if (!day || !expiry || exps?.day !== day) return
    const e = exps.list.find((x) => x.expiry === expiry)
    const id = ++req.current
    setRes(null)
    if (e?.ready === false && !fromUpstox && !upNow.current) { setSetup(null); setErr(''); setBusy(''); return } // shows the download box
    setErr(''); setBusy(fromUpstox ? 'Downloading this day from Upstox… (up to 1–2 minutes while the history download is running)' : fixed ? 'Updating…' : 'Loading strikes and prices…')
    if (fromUpstox) upNow.current = true
    try {
      const j = await post('/api/pos/setup', {
        upstox: fromUpstox || upNow.current,
        index, date: day, time, expiry, lots: 1,
        legs: legs.map((l) => ({ side: l.side, type: l.type, delta: l.delta, lots: l.lots })),
        fixed: fixed ? fixed.map((l) => ({ side: l.side, type: l.type, strike: l.strike, lots: l.lots, delta: l.delta })) : null,
      })
      if (id !== req.current) return
      setSetup({ ...j, _day: day, _expiry: expiry, _time: time })
      if (!fixed) setLegs(legs.map((l, i) => ({ ...l, strike: j.legs[i]?.strike ?? l.strike })))
    } catch (e: any) { if (id === req.current) { setErr(e.message); setSetup(null) } } finally { if (id === req.current) setBusy('') }
  }
  useEffect(() => {
    const e = exps?.list.find((x) => x.expiry === expiry)
    if (e) prevDte.current = e.dte
    upNow.current = false
    loadLegs()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expiry, time, exps])

  const chain: ChainRow[] = setup?.chain || []
  const byStrike = useMemo(() => new Map(chain.map((r) => [r.strike, r])), [chain])
  const editLeg = (i: number, p: Partial<Leg>) => {
    const next = legs.map((l, j) => (j === i ? { ...l, ...p } : l))
    setLegs(next); setRes(null)
    if ('strike' in p || 'lots' in p || 'side' in p || 'type' in p) loadLegs(next)
  }

  const run = async () => {
    const id = ++req.current
    setErr(''); setRes(null); setBusy('Backtesting…')
    try {
      const j = await post('/api/pos/run', {
        index, date: day, time, expiry, lots: 1,
        legs: legs.map((l) => ({ side: l.side, type: l.type, strike: l.strike, lots: l.lots, delta: l.delta })),
        exit: { tp, sl, time: exitTime, holdDays, upstox: upNow.current },
      })
      if (id === req.current) setRes(j)
    } catch (e: any) { if (id === req.current) setErr(e.message) } finally { if (id === req.current) setBusy('') }
  }
  const step = (dir: number) => {
    const i = days.indexOf(day)
    if (days[i + dir]) setDay(days[i + dir])
  }

  const payoff = useMemo(() => {
    if (!setup) return null
    const pl: PLeg[] = setup.legs.map((l: any) => ({
      sign: l.side === 'BUY' ? 1 : -1, qty: l.qty, K: l.strike, type: l.opt, entry: l.entry, iv: l.iv || 0.13, T: setup.T, Fratio: setup.F / setup.spot,
    }))
    const atm = setup.legs.reduce((a: number, l: any) => a + (l.iv || 0), 0) / setup.legs.length || 0.13
    return analyse(pl, setup.spot, 0, atm, [setup.spot * 0.85, setup.spot * 1.15])
  }, [setup])
  const amt = (l: Lim) => (!setup || !l.on || !l.value ? null : l.mode === 'amount' ? l.value : l.mode === 'pct_credit' ? (l.value / 100) * setup.credit : (l.value / 100) * setup.margin)
  const list = exps?.day === day ? exps.list : []
  const readyCount = list.filter((e) => e.ready).length
  const sel = list.find((e) => e.expiry === expiry)

  return (
    <div className="bd">
      {/* ---------- 1 */}
      <section className="bcard">
        <h4><span className="stepn">1</span> Choose the day and the expiry</h4>
        <div className="bdrow">
          <label>Index<select value={index} onChange={(e) => setIndex(e.target.value)}><option>NIFTY</option><option>BANKNIFTY</option></select></label>
          <label>Date
            <span className="datebox">
              <button className="btn small" title="Previous trading day" onClick={() => step(-1)}>◀</button>
              <input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
              <button className="btn small" title="Next trading day" onClick={() => step(1)}>▶</button>
            </span>
          </label>
          <label>Entry time<input type="time" value={time} onChange={(e) => setTime(e.target.value)} /></label>
          <label>Days to expiry (from – to)
            <span className="datebox">
              <input type="number" min={0} value={minDte} onChange={(e) => setMinDte(Math.max(0, +e.target.value))} />
              <span>–</span>
              <input type="number" min={1} value={maxDte} onChange={(e) => setMaxDte(Math.max(1, +e.target.value))} />
            </span>
          </label>
        </div>
        {day && days.length > 0 && !days.includes(day) && <p className="neg">{fmtDay(day)} is not a trading day — pick another date.</p>}
        {list.length > 0 && <>
          <div className="hrow"><span className="muted small">{weekly ? 'Expiry' : 'Monthly expiry'} ({readyCount} of {list.length} have prices for {fmtDay(day)}):</span>
            <label className="chk small"><input type="checkbox" checked={weekly} onChange={(e) => setWeekly(e.target.checked)} /> show weekly expiries too</label></div>
          <div className="expchips">
            {list.map((e) => (
              <button key={e.expiry} className={`${e.expiry === expiry ? 'on' : ''} ${e.ready === false ? 'notready' : ''}`}
                title={e.ready === false ? 'Prices not downloaded yet for this day' : ''} onClick={() => setExpiry(e.expiry)}>
                <b>{fmtExp(e.expiry)}</b><small>{e.dte} days{e.monthly ? ' · monthly' : ''} · {e.ready === false ? '⏳ not ready' : '✓ ready'}</small>
              </button>
            ))}
          </div>
          {readyCount === 0 && <p className="warnbox">None of these expiries has stored prices for {fmtDay(day)} yet — the history download is filling them (monthly expiries first). Pick an expiry and press “Download now”, or try another date.</p>}
        </>}
        {exps?.day === day && list.length === 0 && <p className="warnbox">No {weekly ? '' : 'monthly '}expiry is {minDte}–{maxDte} days away from {fmtDay(day)}. Widen the range{weekly ? '' : ' or tick “show weekly expiries too”'}.</p>}
      </section>

      {/* ---------- 2 */}
      <section className="bcard">
        <div className="hrow">
          <h4><span className="stepn">2</span> Legs {setup && <span className="muted">— {fmtDay(day)} {setup.entryTime} · {index} {inr(setup.spot, 2)} · expiry {fmtExp(expiry)} ({sel?.dte} days)</span>}</h4>
          {setup && <button className="btn small" disabled={!!busy} onClick={() => loadLegs()}>↺ Re-pick by delta</button>}
        </div>
        {busy && busy !== 'Backtesting…' && <p className="muted">{busy}</p>}
        {err && !res && <p className="warnbox">{err}</p>}
        {!setup && !busy && !err && sel?.ready === false && (
          <div className="warnbox">Prices for the <b>{fmtExp(expiry)}</b> expiry on {fmtDay(day)} are not in our stored data yet.
            <div className="hrow" style={{ marginTop: 8 }}><button className="btn blue-solid small" onClick={() => loadLegs(undefined, true)}>⬇ Download now from Upstox</button>
              <span className="muted small">takes up to 1–2 minutes while the history download is running; after that it is instant</span></div>
          </div>
        )}
        {!setup && !busy && !err && sel?.ready !== false && <p className="muted">Pick an expiry above — the Batman legs are filled in automatically.</p>}
        {setup && <>
          <table className="tbl legs">
            <thead><tr><th>Buy / Sell</th><th>Type</th><th>Strike · price · delta</th><th>Lots</th><th>Qty</th><th>Target Δ</th></tr></thead>
            <tbody>{legs.map((l, i) => (
              <tr key={i}>
                <td><div className="seg">{(['BUY', 'SELL'] as const).map((x) => <button key={x} className={l.side === x ? (x === 'BUY' ? 'onb' : 'ons') : ''} onClick={() => editLeg(i, { side: x })}>{x}</button>)}</div></td>
                <td><select value={l.type} onChange={(e) => editLeg(i, { type: e.target.value as any })}><option value="PE">PE (put)</option><option value="CE">CE (call)</option></select></td>
                <td><select value={l.strike} onChange={(e) => editLeg(i, { strike: +e.target.value })}>
                  {chain.filter((r) => r[l.type]).map((r) => <option key={r.strike} value={r.strike}>{r.strike} · ₹{r[l.type]!.ltp} · Δ {r[l.type]!.delta != null ? Math.abs(r[l.type]!.delta!).toFixed(2) : '–'}</option>)}
                </select></td>
                <td><input type="number" min={1} value={l.lots} onChange={(e) => editLeg(i, { lots: Math.max(1, +e.target.value) })} /></td>
                <td>{l.lots * (setup.lot || 1)}</td>
                <td><input type="number" min={1} max={50} value={l.delta} title="Used by ‘Re-pick by delta’" onChange={(e) => setLegs(legs.map((x, j) => (j === i ? { ...x, delta: +e.target.value } : x)))} /></td>
              </tr>
            ))}</tbody>
          </table>
          <div className="kpis">
            <div><label>Margin needed</label><b>₹{inr(setup.margin, 0)}</b></div>
            <div><label>Net credit</label><b className={setup.credit >= 0 ? 'pos' : 'neg'}>₹{inr(setup.credit, 0)} ({((100 * setup.credit) / setup.margin).toFixed(2)}%)</b></div>
            <div><label>Breakevens (expiry)</label><b>{payoff?.breakevens.map((b) => inr(b, 0)).join(' · ') || '—'}</b></div>
            <div><label>Theta per day</label><b className="pos">₹{inr(setup.net.theta, 0)}</b></div>
          </div>
          {payoff && <div className="eq"><EChart option={payoffOption(payoff, setup.spot, [], setup.step, false)} /></div>}
        </>}
      </section>

      {/* ---------- 3 */}
      <section className="bcard">
        <h4><span className="stepn">3</span> Exit rules</h4>
        <div className="sentence">
          <span className="pos"><b>Close</b> when profit ≥</span>
          <input type="number" min={0} step={0.5} value={tp.value} onChange={(e) => setTp({ ...tp, on: +e.target.value > 0, value: +e.target.value })} />
          <select value={tp.mode} onChange={(e) => setTp({ ...tp, mode: e.target.value as any })}><option value="pct_margin">% of margin</option><option value="amount">₹</option><option value="pct_credit">% of credit</option></select>
          {amt(tp) != null && <span className="muted">(₹{inr(amt(tp)!, 0)})</span>}
          <span className="neg">· or loss ≥</span>
          <input type="number" min={0} step={0.5} value={sl.value} onChange={(e) => setSl({ ...sl, on: +e.target.value > 0, value: +e.target.value })} />
          <select value={sl.mode} onChange={(e) => setSl({ ...sl, mode: e.target.value as any })}><option value="pct_margin">% of margin</option><option value="amount">₹</option><option value="pct_credit">% of credit</option></select>
          {amt(sl) != null && <span className="muted">(₹{inr(amt(sl)!, 0)})</span>}
        </div>
        <div className="sentence">
          <span>· otherwise close at</span>
          <input type="time" value={exitTime} onChange={(e) => setExitTime(e.target.value)} />
          <span>on day</span>
          <input type="number" min={1} value={holdDays} onChange={(e) => setHoldDays(Math.max(1, +e.target.value))} />
          <span className="muted">(1 = same day)</span>
        </div>
        <button className="btn green big" disabled={!setup || !!busy} onClick={run}>{busy === 'Backtesting…' ? 'Backtesting…' : '▶ Backtest this trade'}</button>
      </section>

      {/* ---------- result */}
      {res && (
        <section className="bcard">
          <h4>Result — {fmtDay(day)}</h4>
          <div className="kpis">
            <div><label>P&L</label><b className={res.pnl >= 0 ? 'pos' : 'neg'}>₹{inr(res.pnl, 0)}</b></div>
            <div><label>Return on margin</label><b className={res.pnl >= 0 ? 'pos' : 'neg'}>{((100 * res.pnl) / res.margin).toFixed(2)}%</b></div>
            <div><label>Closed</label><b>{res.exitDate === day ? '' : res.exitDate + ' '}{res.exitTime} · {res.exitReason}</b></div>
            <div><label>Best / worst during the trade</label><b><span className="pos">{inr(res.maxMtm, 0)}</span> / <span className="neg">{inr(res.minMtm, 0)}</span></b></div>
          </div>
          {(() => {
            const mins: [string, number][] = res.minutes
            if (!mins.length) return null
            const best = mins.reduce((a, m) => (m[1] > a[1] ? m : a), mins[0])
            const worst = mins.reduce((a, m) => (m[1] < a[1] ? m : a), mins[0])
            const pct = (v: number) => `${((100 * v) / res.margin).toFixed(2)}%`
            const hit = res.exitReason.startsWith('target'), stopped = res.exitReason.startsWith('stop')
            // P&L at fixed times after entry
            const marks: [string, number][] = [['15 min', 15], ['30 min', 30], ['1 hour', 60], ['2 hours', 120], ['3 hours', 180], ['4 hours', 240]]
            const rows = marks.filter(([, k]) => k < mins.length).map(([l, k]) => [l, mins[k - 1]] as [string, [string, number]])
            rows.push(['Close', mins[mins.length - 1]])
            return (<>
              <div className={hit ? 'okbox' : 'warnbox'}>
                {hit ? <>Target reached at {res.exitTime}.</>
                  : <>Target {res.tp ? <>₹{inr(res.tp, 0)} ({pct(res.tp)})</> : ''} was <b>not reached</b> — the best P&L during the trade was <b>₹{inr(best[1], 0)} ({pct(best[1])})</b> at {best[0].slice(6)}{stopped ? <>, then the stop-loss ₹{inr(res.sl, 0)} hit at {res.exitTime}</> : ''}.
                    {' '}Any target above {pct(Math.max(best[1], 0))} gives this same result.</>}
                <div className="muted small" style={{ marginTop: 6 }}>For reference: this position earns about ₹{inr(res.profile?.net?.theta || 0, 0)} per full day from time decay ({pct(res.profile?.net?.theta || 0)} of margin); most of the intraday P&L comes from the index moving and from option prices changing.</div>
              </div>
              <table className="tbl small">
                <thead><tr><th>After entry</th>{rows.map(([l]) => <th key={l}>{l}</th>)}</tr></thead>
                <tbody>
                  <tr><td>Time</td>{rows.map(([l, m]) => <td key={l}>{m[0].slice(6)}</td>)}</tr>
                  <tr><td>P&L</td>{rows.map(([l, m]) => <td key={l} className={m[1] >= 0 ? 'pos' : 'neg'}>₹{inr(m[1], 0)}</td>)}</tr>
                  <tr><td>% of margin</td>{rows.map(([l, m]) => <td key={l} className={m[1] >= 0 ? 'pos' : 'neg'}>{pct(m[1])}</td>)}</tr>
                </tbody>
              </table>
              <div className="muted small">Best ₹{inr(best[1], 0)} at {best[0].slice(6)} · worst ₹{inr(worst[1], 0)} at {worst[0].slice(6)}</div>
            </>)
          })()}
          <div className="eq"><EChart option={{
            animation: false, grid: { left: 60, right: 16, top: 16, bottom: 30 }, tooltip: { trigger: 'axis' },
            xAxis: { type: 'category', data: res.minutes.map((m: any) => m[0]) }, yAxis: { type: 'value', scale: true },
            series: [
              { name: 'P&L', type: 'line', showSymbol: false, data: res.minutes.map((m: any) => m[1]), lineStyle: { width: 2, color: '#2563eb' }, areaStyle: { opacity: 0.06, color: '#2563eb' } },
              ...(res.tp ? [{ name: 'Target', type: 'line', showSymbol: false, data: res.minutes.map(() => res.tp), lineStyle: { type: 'dashed', color: '#16a34a' } }] : []),
              ...(res.sl ? [{ name: 'Stop', type: 'line', showSymbol: false, data: res.minutes.map(() => -res.sl), lineStyle: { type: 'dashed', color: '#dc2626' } }] : []),
            ],
          }} /></div>
          <table className="tbl">
            <thead><tr><th>Leg</th><th>Qty</th><th>Entry</th><th>Exit</th><th>P&L</th></tr></thead>
            <tbody>{res.legs.map((l: any, i: number) => (
              <tr key={i}><td><span className={`tag ${l.side === 'SELL' ? 's' : 'b'}`}>{l.side}</span> {l.strike} {l.opt}</td><td>{l.qty}</td><td>{l.entry}</td><td>{l.exit}</td>
                <td className={l.pnl >= 0 ? 'pos' : 'neg'}>{inr(l.pnl, 0)}</td></tr>
            ))}</tbody>
          </table>
          <div className="hrow"><span className="muted small">{index} {inr(res.entrySpot, 2)} → {inr(res.exitSpot, 2)} · checked every minute; all legs closed together.</span>
            <button className="btn small" onClick={() => step(1)}>Next trading day ▶</button></div>
        </section>
      )}
    </div>
  )
}
