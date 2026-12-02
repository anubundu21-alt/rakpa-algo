// Single-trade backtest: pick a date -> pick an expiry (30+ days) -> legs pre-filled by delta (editable) -> backtest.
import { useEffect, useMemo, useRef, useState } from 'react'
import { EChart, payoffOption } from './charts'
import { analyse, inr, type PLeg } from './lib'

type Leg = { side: 'BUY' | 'SELL'; type: 'CE' | 'PE'; strike: number; lots: number; delta: number }
type ChainRow = { strike: number; CE?: { ltp: number; delta: number | null; age: number }; PE?: { ltp: number; delta: number | null; age: number } }
type Lim = { on: boolean; mode: 'pct_margin' | 'amount' | 'pct_credit'; value: number }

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
const fmtExp = (e: string) => new Date(e + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })

export default function BatmanDay() {
  const [index, setIndex] = useState<string>(load('index', 'NIFTY'))
  const [days, setDays] = useState<string[]>([])
  const [day, setDay] = useState<string>(load('day', ''))
  const [time, setTime] = useState<string>(load('time', '09:30'))
  const [minDte, setMinDte] = useState<number>(load('minDte', 30))
  const [exps, setExps] = useState<{ expiry: string; dte: number; monthly: boolean }[]>([])
  const [expiry, setExpiry] = useState<string>('')
  const [legs, setLegs] = useState<Leg[]>(load('legs', BATMAN_LEGS))
  const [setup, setSetup] = useState<any>(null)
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')
  const [tp, setTp] = useState<Lim>(load('tp', { on: true, mode: 'pct_margin', value: 1 }))
  const [sl, setSl] = useState<Lim>(load('sl', { on: true, mode: 'pct_margin', value: 1 }))
  const [exitTime, setExitTime] = useState<string>(load('exitTime', '15:00'))
  const [holdDays, setHoldDays] = useState<number>(load('holdDays', 1))
  const [res, setRes] = useState<any>(null)
  const prevDte = useRef<number | null>(null)
  useEffect(() => { const e = exps.find((x) => x.expiry === expiry); if (e) prevDte.current = e.dte }, [expiry, exps])
  useEffect(() => { prevDte.current = null }, [minDte])

  useEffect(() => { save('index', index); save('day', day); save('time', time); save('minDte', minDte); save('legs', legs.map((l) => ({ ...l, strike: 0 }))) }, [index, day, time, minDte, legs])
  useEffect(() => { save('tp', tp); save('sl', sl); save('exitTime', exitTime); save('holdDays', holdDays) }, [tp, sl, exitTime, holdDays])

  // trading days
  useEffect(() => {
    fetch(`/api/days?index=${index}`).then((r) => r.json()).then((d: string[]) => {
      setDays(d)
      if (!day || !d.includes(day)) setDay(d[d.length - 2] || d[d.length - 1])
    }).catch(() => setErr('Could not load trading days'))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index])

  // step 2: expiries with >= minDte days
  useEffect(() => {
    if (!day) return
    setExps([]); setSetup(null); setRes(null)
    fetch(`/api/pos/expiries?index=${index}&date=${day}&min_dte=${minDte}`).then((r) => r.json()).then((x) => {
      setExps(x)
      // keep the same expiry if still listed and ≥ min days; else the one with the closest days-to-expiry
      setExpiry((cur) => {
        if (x.some((e: any) => e.expiry === cur)) return cur
        const want = prevDte.current ?? minDte
        const best = x.reduce((a: any, e: any) => (!a || Math.abs(e.dte - want) < Math.abs(a.dte - want) ? e : a), null)
        return best?.expiry || ''
      })
    }).catch(() => setErr('Could not load expiries'))
  }, [index, day, minDte])

  // step 3: strikes + pre-filled legs (by delta)
  const loadLegs = async (fixed?: Leg[]) => {
    if (!day || !expiry) return
    setErr(''); setRes(null); setBusy(fixed ? 'Updating…' : 'Loading strikes and prices…')
    try {
      const j = await post('/api/pos/setup', {
        index, date: day, time, expiry, lots: 1,
        legs: legs.map((l) => ({ side: l.side, type: l.type, delta: l.delta, lots: l.lots })),
        fixed: fixed ? fixed.map((l) => ({ side: l.side, type: l.type, strike: l.strike, lots: l.lots, delta: l.delta })) : null,
      })
      setSetup(j)
      if (!fixed) setLegs(legs.map((l, i) => ({ ...l, strike: j.legs[i]?.strike ?? l.strike })))
    } catch (e: any) { setErr(e.message); setSetup(null) } finally { setBusy('') }
  }
  useEffect(() => { if (expiry) loadLegs() /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [expiry, time])

  const chain: ChainRow[] = setup?.chain || []
  const byStrike = useMemo(() => new Map(chain.map((r) => [r.strike, r])), [chain])
  const priceOf = (l: Leg) => byStrike.get(l.strike)?.[l.type]?.ltp
  const editLeg = (i: number, p: Partial<Leg>) => {
    const next = legs.map((l, j) => (j === i ? { ...l, ...p } : l))
    setLegs(next); setRes(null)
    if ('strike' in p || 'lots' in p || 'side' in p || 'type' in p) loadLegs(next)
  }

  const run = async () => {
    setErr(''); setRes(null); setBusy('Backtesting…')
    try {
      const j = await post('/api/pos/run', {
        index, date: day, time, expiry, lots: 1,
        legs: legs.map((l) => ({ side: l.side, type: l.type, strike: l.strike, lots: l.lots, delta: l.delta })),
        exit: { tp, sl, time: exitTime, holdDays },
      })
      setRes(j)
    } catch (e: any) { setErr(e.message) } finally { setBusy('') }
  }
  const nextDay = (dir: number) => {
    const i = days.indexOf(day)
    let j = i + dir
    while (days[j] && new Date(days[j] + 'T00:00:00').getDay() % 6 === 0) j += dir // skip weekend sessions
    if (days[j]) setDay(days[j])
  }

  const payoff = useMemo(() => {
    if (!setup) return null
    const pl: PLeg[] = setup.legs.map((l: any) => ({
      sign: l.side === 'BUY' ? 1 : -1, qty: l.qty, K: l.strike, type: l.opt, entry: l.entry, iv: l.iv || 0.13, T: setup.T, Fratio: setup.F / setup.spot,
    }))
    const atm = setup.legs.reduce((a: number, l: any) => a + (l.iv || 0), 0) / setup.legs.length || 0.13
    return analyse(pl, setup.spot, 0, atm, [setup.spot * 0.85, setup.spot * 1.15])
  }, [setup])
  const unit = (m: Lim['mode']) => (m === 'amount' ? '₹' : m === 'pct_credit' ? '% of centre profit' : '% of margin')
  const amt = (l: Lim) => (!setup || !l.on || !l.value ? null : l.mode === 'amount' ? l.value : l.mode === 'pct_credit' ? (l.value / 100) * setup.credit : (l.value / 100) * setup.margin)

  return (
    <div className="btcols">
      <div className="btleft">
        <section className="bcard">
          <h4>1 · Date and expiry</h4>
          <div className="lgrid">
            <label>Index<select value={index} onChange={(e) => setIndex(e.target.value)}><option>NIFTY</option><option>BANKNIFTY</option></select></label>
            <label>Date
              <div className="hrow">
                <button className="btn small" onClick={() => nextDay(-1)}>◀</button>
                <input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
                <button className="btn small" onClick={() => nextDay(1)}>▶</button>
              </div>
            </label>
            <label>Entry time<input type="time" value={time} onChange={(e) => setTime(e.target.value)} /></label>
            <label>Expiry at least … days away<input type="number" min={1} value={minDte} onChange={(e) => setMinDte(Math.max(1, +e.target.value))} /></label>
            <label>Expiry
              <select value={expiry} onChange={(e) => setExpiry(e.target.value)}>
                {!exps.length && <option value="">—</option>}
                {exps.map((e) => <option key={e.expiry} value={e.expiry}>{fmtExp(e.expiry)} · {e.dte} days{e.monthly ? ' · monthly' : ''}</option>)}
              </select>
            </label>
          </div>
          {day && !days.includes(day) && days.length > 0 && <p className="neg small">{day} is not a trading day.</p>}
        </section>

        <section className="bcard">
          <div className="hrow"><h4>2 · Legs {setup ? `at ${setup.entryTime} · ${index} ${inr(setup.spot, 2)}` : ''}</h4>
            <button className="btn small" disabled={!expiry || !!busy} onClick={() => loadLegs()}>↺ Re-pick by delta</button></div>
          {busy && <p className="muted">{busy}</p>}
          {err && <p className="neg">{err}</p>}
          {setup && <>
            <table className="tbl legs">
              <thead><tr><th>Position</th><th>Type</th><th>Strike</th><th>Lots</th><th>Price</th><th>Delta</th><th>Pick by Δ</th></tr></thead>
              <tbody>{legs.map((l, i) => {
                const c = byStrike.get(l.strike)?.[l.type]
                return (
                  <tr key={i}>
                    <td><div className="seg">{(['BUY', 'SELL'] as const).map((x) => <button key={x} className={l.side === x ? (x === 'BUY' ? 'onb' : 'ons') : ''} onClick={() => editLeg(i, { side: x })}>{x}</button>)}</div></td>
                    <td><select value={l.type} onChange={(e) => editLeg(i, { type: e.target.value as any })}><option value="PE">PE</option><option value="CE">CE</option></select></td>
                    <td><select value={l.strike} onChange={(e) => editLeg(i, { strike: +e.target.value })}>
                      {chain.filter((r) => r[l.type]).map((r) => <option key={r.strike} value={r.strike}>{r.strike} · ₹{r[l.type]!.ltp} · Δ{r[l.type]!.delta != null ? Math.abs(r[l.type]!.delta!).toFixed(2) : '–'}</option>)}
                    </select></td>
                    <td><input type="number" min={1} value={l.lots} onChange={(e) => editLeg(i, { lots: Math.max(1, +e.target.value) })} /></td>
                    <td>{c ? `₹${c.ltp}` : '–'}</td>
                    <td>{c?.delta != null ? Math.abs(c.delta).toFixed(2) : '–'}</td>
                    <td><input type="number" min={1} max={50} value={l.delta} title="Target delta used by Re-pick" onChange={(e) => setLegs(legs.map((x, j) => (j === i ? { ...x, delta: +e.target.value } : x)))} /></td>
                  </tr>
                )
              })}</tbody>
            </table>
            <div className="hrow">
              <button className="btn small" onClick={() => { const last = legs[legs.length - 1]; const n = [...legs, { ...last, lots: 1 }]; setLegs(n); loadLegs(n) }}>+ Add leg</button>
              <button className="btn small" onClick={() => { const n = legs.slice(0, -1); setLegs(n); loadLegs(n) }} disabled={legs.length < 2}>− Remove last leg</button>
            </div>
            <div className="kpis small">
              <div><label>Margin needed</label><b>₹{inr(setup.margin, 0)}</b></div>
              <div><label>Net credit (profit at expiry if inside)</label><b className={setup.credit >= 0 ? 'pos' : 'neg'}>₹{inr(setup.credit, 0)} ({((100 * setup.credit) / setup.margin).toFixed(2)}%)</b></div>
              <div><label>Breakevens at expiry</label><b>{payoff?.breakevens.map((b) => inr(b, 0)).join(' · ') || '—'}</b></div>
              <div><label>Net Δ / Θ per day / Vega</label><b>{inr(setup.net.delta, 1)} / <span className="pos">{inr(setup.net.theta, 0)}</span> / {inr(setup.net.vega, 0)}</b></div>
            </div>
            {payoff && <div className="eq"><EChart option={payoffOption(payoff, setup.spot, [], setup.step, false)} /></div>}
            <p className="muted small">Prices = last trade at or before {setup.entryTime} on {day}. Δ from Black-76 with each strike's own IV. Change any strike or lots; margin and Greeks update.</p>
          </>}
        </section>
      </div>

      <div className="btright">
        <section className="bcard sticky">
          <h4>3 · Exit rules and backtest</h4>
          <div className="sentence">
            <span className="pos"><b>Close</b> when profit ≥</span>
            <input type="number" min={0} step={0.5} value={tp.value} onChange={(e) => setTp({ ...tp, on: +e.target.value > 0, value: +e.target.value })} />
            <select value={tp.mode} onChange={(e) => setTp({ ...tp, mode: e.target.value as any })}><option value="pct_margin">% of margin</option><option value="amount">₹</option><option value="pct_credit">% of credit</option></select>
            {amt(tp) != null && <span className="muted">= ₹{inr(amt(tp)!, 0)}</span>}
          </div>
          <div className="sentence">
            <span className="neg">or loss ≥</span>
            <input type="number" min={0} step={0.5} value={sl.value} onChange={(e) => setSl({ ...sl, on: +e.target.value > 0, value: +e.target.value })} />
            <select value={sl.mode} onChange={(e) => setSl({ ...sl, mode: e.target.value as any })}><option value="pct_margin">% of margin</option><option value="amount">₹</option><option value="pct_credit">% of credit</option></select>
            {amt(sl) != null && <span className="muted">= ₹{inr(amt(sl)!, 0)}</span>}
          </div>
          <div className="sentence">
            <span>otherwise close at</span>
            <input type="time" value={exitTime} onChange={(e) => setExitTime(e.target.value)} />
            <span>on day</span>
            <input type="number" min={1} value={holdDays} onChange={(e) => setHoldDays(Math.max(1, +e.target.value))} />
            <span className="muted">(1 = same day)</span>
          </div>
          <button className="btn green big" disabled={!setup || !!busy} onClick={run}>{busy === 'Backtesting…' ? 'Backtesting…' : '▶ Backtest this trade'}</button>
        </section>

        {res && (
          <section className="bcard">
            <div className="kpis">
              <div><label>P&L</label><b className={res.pnl >= 0 ? 'pos' : 'neg'}>₹{inr(res.pnl, 0)}</b></div>
              <div><label>Return on margin</label><b className={res.pnl >= 0 ? 'pos' : 'neg'}>{((100 * res.pnl) / res.margin).toFixed(2)}%</b></div>
              <div><label>Exit</label><b>{res.exitDate} {res.exitTime}</b></div>
              <div><label>Reason</label><b>{res.exitReason}</b></div>
              <div><label>Best / worst during trade</label><b><span className="pos">{inr(res.maxMtm, 0)}</span> / <span className="neg">{inr(res.minMtm, 0)}</span></b></div>
              <div><label>{index} entry → exit</label><b>{inr(res.entrySpot, 2)} → {inr(res.exitSpot, 2)}</b></div>
            </div>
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
            <div className="hrow"><span className="muted small">Checked every minute on last traded prices; all legs closed together.</span>
              <button className="btn small" onClick={() => nextDay(1)}>Next trading day ▶</button></div>
          </section>
        )}
      </div>
    </div>
  )
}
