// Positional (multi-day) option strategies with delta-based strikes — e.g. the No-Adjustment Batman.
import { Fragment, useMemo, useState, type ReactNode } from 'react'
import { EChart, payoffOption } from './charts'
import { analyse, inr, type PLeg } from './lib'

type PLegCfg = { side: 'BUY' | 'SELL'; type: 'CE' | 'PE'; delta: number; lots: number }
type Lim = { on: boolean; mode: 'pct_margin' | 'amount' | 'pct_credit'; value: number }
export type PosStrategy = {
  name: string; type: 'positional'; index: string; hold?: 'positional' | 'intraday'
  entry: { dteMin: number; dteMax: number; time: string }
  legs: PLegCfg[]; lots: number
  calibrate: { on: boolean; minPct: number; maxPct: number }
  exit: { tp: Lim; sl: Lim; trail: { on: boolean; mode: Lim['mode']; activate: number; gap: number }; daysBefore: number; time: string }
}

export const BATMAN: PosStrategy = {
  name: 'Batman – no adjustment (monthly)', type: 'positional', index: 'NIFTY', hold: 'positional',
  entry: { dteMin: 30, dteMax: 40, time: '09:30' },
  legs: [
    { side: 'BUY', type: 'PE', delta: 20, lots: 1 }, { side: 'SELL', type: 'PE', delta: 16, lots: 2 },
    { side: 'BUY', type: 'CE', delta: 20, lots: 1 }, { side: 'SELL', type: 'CE', delta: 16, lots: 2 },
  ],
  lots: 1,
  calibrate: { on: true, minPct: 3.5, maxPct: 4.0 },
  exit: {
    tp: { on: true, mode: 'pct_margin', value: 4 }, sl: { on: true, mode: 'pct_margin', value: 4 },
    trail: { on: false, mode: 'pct_margin', activate: 2, gap: 1 }, daysBefore: 0, time: '15:15',
  },
}

// same Batman on the 30-40 DTE monthly expiry, but a fresh trade every day, closed the same day
export const BATMAN_DAILY: PosStrategy = {
  ...BATMAN, name: 'Batman – daily intraday (30-40 DTE monthly)', hold: 'intraday',
  exit: { ...BATMAN.exit, tp: { on: true, mode: 'pct_margin', value: 2 }, sl: { on: true, mode: 'pct_margin', value: 2 }, time: '15:15' },
}

const MODES: Record<Lim['mode'], string> = { pct_margin: '% of margin', pct_credit: '% of centre profit', amount: '₹ amount' }
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x))

function monthChunks(a: string, b: string): [string, string][] {
  const out: [string, string][] = []
  let cur = new Date(a + 'T00:00:00')
  const end = new Date(b + 'T00:00:00')
  const f = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  while (cur <= end) {
    const mEnd = new Date(cur.getFullYear(), cur.getMonth() + 1, 0)
    const to = mEnd < end ? mEnd : end
    out.push([f(cur), f(to)])
    cur = new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1)
  }
  return out
}

function LimEdit({ label, v, set, extra }: { label: string; v: Lim; set: (l: Lim) => void; extra?: ReactNode }) {
  return (
    <div className="limrow">
      <label className="chk"><input type="checkbox" checked={v.on} onChange={(e) => set({ ...v, on: e.target.checked })} /> <b>{label}</b></label>
      {v.on && <>
        <input type="number" min={0} step={v.mode === 'amount' ? 500 : 0.5} value={v.value} onChange={(e) => set({ ...v, value: +e.target.value })} />
        <select value={v.mode} onChange={(e) => set({ ...v, mode: e.target.value as Lim['mode'] })}>
          {Object.entries(MODES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        {extra}
      </>}
    </div>
  )
}

function Profile({ t }: { t: any }) {
  const p = t.profile
  const a = useMemo(() => {
    const legs: PLeg[] = t.legs.map((l: any) => ({
      sign: l.side === 'BUY' ? 1 : -1, qty: l.qty, K: l.strike, type: l.opt, entry: l.entry, iv: l.iv || 0.15, T: p.T, Fratio: p.F / p.spot,
    }))
    const atm = t.legs.reduce((s: number, l: any) => s + (l.iv || 0), 0) / t.legs.length || 0.13
    return analyse(legs, p.spot, 0, atm, [p.spot * 0.85, p.spot * 1.15])
  }, [t])
  const be = a.breakevens.map((b) => `${inr(b, 0)} (${(((b - p.spot) / p.spot) * 100).toFixed(1)}%)`)
  return (
    <div className="profile">
      <div className="kpis small">
        <div><label>Centre profit at expiry (net credit)</label><b className="pos">₹{inr(t.credit, 0)} ({t.creditPct}% of margin)</b></div>
        <div><label>Max profit (at short strikes)</label><b className="pos">{a.maxProfit === 'Unlimited' ? 'Unlimited' : `₹${inr(a.maxProfit, 0)}`}</b></div>
        <div><label>Max loss</label><b className="neg">{a.maxLoss === 'Unlimited' ? 'Unlimited (naked short beyond ratio)' : `₹${inr(a.maxLoss, 0)}`}</b></div>
        <div><label>Breakevens at expiry</label><b>{be.join(' · ') || '—'}</b></div>
        <div><label>Probability of profit</label><b>{(a.pop * 100).toFixed(0)}%</b></div>
        <div><label>Net Delta (₹ per 1 pt)</label><b>{inr(p.net.delta, 2)}</b></div>
        <div><label>Net Gamma</label><b>{p.net.gamma.toFixed(3)}</b></div>
        <div><label>Net Theta (₹ / day)</label><b className={p.net.theta >= 0 ? 'pos' : 'neg'}>{inr(p.net.theta, 0)}</b></div>
        <div><label>Net Vega (₹ per 1% IV)</label><b className={p.net.vega >= 0 ? 'pos' : 'neg'}>{inr(p.net.vega, 0)}</b></div>
      </div>
      <div className="eq"><EChart option={payoffOption(a, p.spot, [], 50, false)} /></div>
      <p className="muted small">Payoff at entry ({t.date}, spot {inr(p.spot, 2)}): solid = at expiry, dashed = today. Greeks are for the whole position in ₹.</p>
      {t.path?.length > 1 && (
        <div className="eq small"><EChart option={{
          animation: false, grid: { left: 60, right: 16, top: 16, bottom: 30 }, tooltip: { trigger: 'axis' },
          xAxis: { type: 'category', data: t.path.map((x: any) => x[0]) }, yAxis: { type: 'value', scale: true },
          series: [{ name: 'MTM at day close', type: 'line', data: t.path.map((x: any) => x[1]), lineStyle: { color: '#2563eb' } },
            ...(t.tp ? [{ type: 'line', name: 'Target', data: t.path.map(() => t.tp), lineStyle: { type: 'dashed', color: '#16a34a' }, showSymbol: false }] : []),
            ...(t.sl ? [{ type: 'line', name: 'Stop', data: t.path.map(() => -t.sl), lineStyle: { type: 'dashed', color: '#dc2626' }, showSymbol: false }] : [])],
        }} /></div>
      )}
    </div>
  )
}

export default function Positional({ s, setS, header, save, saved, loadSaved, removeSaved }: {
  s: PosStrategy; setS: (s: PosStrategy) => void; header: ReactNode
  save: () => void; saved: any[]; loadSaved: (x: any) => void; removeSaved: (x: any) => void
}) {
  const up = (p: Partial<PosStrategy>) => setS({ ...s, ...p })
  const upEx = (p: Partial<PosStrategy['exit']>) => up({ exit: { ...s.exit, ...p } })
  const [from, setFrom] = useState('2025-01-01')
  const [to, setTo] = useState('2026-11-30')
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState('')
  const [res, setRes] = useState<{ trades: any[]; warnings: string[] } | null>(null)
  const [err, setErr] = useState('')
  const [open, setOpen] = useState<number | null>(null)

  const run = async () => {
    setErr(''); setRes(null); setOpen(null); setRunning(true)
    const all = { trades: [] as any[], warnings: [] as string[] }
    const chunks = monthChunks(from, to)
    // months are independent: run 4 at a time, show results as they arrive (sorted by date)
    let done = 0, next = 0
    setProgress(`Backtesting 0/${chunks.length} months…`)
    const worker = async () => {
      while (next < chunks.length) {
        const c = chunks[next++]
        const r = await fetch('/api/positional', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ strategy: s, start: c[0], end: c[1] }) })
        const j = await r.json()
        if (!r.ok) throw new Error(j.detail || 'Backtest failed')
        all.trades.push(...j.trades); all.warnings.push(...j.warnings)
        all.trades.sort((a, b) => (a.date + a.entryTime).localeCompare(b.date + b.entryTime)); all.warnings.sort()
        done++
        setProgress(`Backtesting ${done}/${chunks.length} months…`)
        setRes({ trades: [...all.trades], warnings: [...all.warnings] })
      }
    }
    try { await Promise.all([worker(), worker(), worker(), worker()]) } catch (e: any) { setErr(e.message) } finally { setRunning(false); setProgress('') }
  }

  const st = useMemo(() => {
    if (!res) return null
    const tr = [...res.trades].sort((a, b) => a.exitDate.localeCompare(b.exitDate))
    let cum = 0, peak = 0, mdd = 0
    const curve = tr.map((t) => { cum += t.pnl; peak = Math.max(peak, cum); mdd = Math.min(mdd, cum - peak); return [t.exitDate, +cum.toFixed(2)] })
    const wins = tr.filter((t) => t.pnl > 0), losses = tr.filter((t) => t.pnl <= 0)
    const maxMargin = tr.reduce((a, t) => Math.max(a, t.margin || 0), 0)
    const gp = wins.reduce((a, t) => a + t.pnl, 0), gl = -losses.reduce((a, t) => a + t.pnl, 0)
    return {
      total: cum, curve, mdd, n: tr.length, winRate: tr.length ? (100 * wins.length) / tr.length : 0,
      avgWin: wins.length ? gp / wins.length : 0, avgLoss: losses.length ? -gl / losses.length : 0, pf: gl ? gp / gl : wins.length ? Infinity : 0,
      maxMargin, roi: maxMargin ? (100 * cum) / maxMargin : 0, avgDays: tr.length ? tr.reduce((a, t) => a + t.daysHeld, 0) / tr.length : 0,
    }
  }, [res])

  const legEdit = (i: number, p: Partial<PLegCfg>) => up({ legs: s.legs.map((l, j) => (j === i ? { ...l, ...p } : l)) })

  return (
    <div className="bt">
      <div className="btcols">
        <div className="btleft">
          {header}
          <section className="bcard">
            <h4>Instrument & entry</h4>
            <div className="lgrid">
              <label>Index<select value={s.index} onChange={(e) => up({ index: e.target.value })}><option>NIFTY</option><option>BANKNIFTY</option></select></label>
              <label>Expiry<div className="seg"><button className="onb">Monthly</button></div></label>
              <label>Holding<div className="seg">
                <button className={s.hold !== 'intraday' ? 'onb' : ''} onClick={() => up({ hold: 'positional' })}>Positional (until exit / expiry)</button>
                <button className={s.hold === 'intraday' ? 'onb' : ''} onClick={() => up({ hold: 'intraday' })}>Intraday – new trade every day</button>
              </div></label>
              <label>Enter when days to expiry ≥<input type="number" min={1} value={s.entry.dteMin} onChange={(e) => up({ entry: { ...s.entry, dteMin: +e.target.value } })} /></label>
              <label>and ≤<input type="number" min={1} value={s.entry.dteMax} onChange={(e) => up({ entry: { ...s.entry, dteMax: +e.target.value } })} /></label>
              <label>Entry time<input type="time" value={s.entry.time} onChange={(e) => up({ entry: { ...s.entry, time: e.target.value } })} /></label>
            </div>
            <p className="muted small">{s.hold === 'intraday'
              ? `Every trading day: enters at ${s.entry.time} on the monthly expiry that is ${s.entry.dteMin}–${s.entry.dteMax} days away, and closes the same day at the target, the stop-loss or the square-off time.`
              : `Enters on the first trading day of each monthly cycle that is ${s.entry.dteMin}–${s.entry.dteMax} days before the monthly expiry. One trade per expiry.`}</p>
          </section>
          <section className="bcard">
            <div className="hrow"><h4>Legs (strike by delta at entry)</h4>
              <button className="btn blue-solid small" onClick={() => up({ legs: [...s.legs, { side: 'SELL', type: 'CE', delta: 16, lots: 1 }] })}>+ Add leg</button></div>
            <table className="tbl legs">
              <thead><tr><th>Position</th><th>Type</th><th>Target delta</th><th>Lots (ratio)</th><th /></tr></thead>
              <tbody>{s.legs.map((l, i) => (
                <tr key={i}>
                  <td><div className="seg">{(['BUY', 'SELL'] as const).map((x) => <button key={x} className={l.side === x ? (x === 'BUY' ? 'onb' : 'ons') : ''} onClick={() => legEdit(i, { side: x })}>{x}</button>)}</div></td>
                  <td><select value={l.type} onChange={(e) => legEdit(i, { type: e.target.value as any })}><option value="PE">PE (put)</option><option value="CE">CE (call)</option></select></td>
                  <td><input type="number" min={1} max={50} value={l.delta} onChange={(e) => legEdit(i, { delta: +e.target.value })} /></td>
                  <td><input type="number" min={1} value={l.lots} onChange={(e) => legEdit(i, { lots: Math.max(1, +e.target.value) })} /></td>
                  <td><button className="ghost del" onClick={() => up({ legs: s.legs.filter((_, j) => j !== i) })}>🗑</button></td>
                </tr>
              ))}</tbody>
            </table>
            <div className="lgrid">
              <label>Lot multiplier<input type="number" min={1} value={s.lots} onChange={(e) => up({ lots: Math.max(1, +e.target.value) })} /></label>
            </div>
            <label className="chk top"><input type="checkbox" checked={s.calibrate.on} onChange={(e) => up({ calibrate: { ...s.calibrate, on: e.target.checked } })} />
              <b>Calibrate SELL strikes</b> so the centre profit at expiry is between</label>
            {s.calibrate.on && <div className="lgrid">
              <label>Min % of margin<input type="number" step={0.1} value={s.calibrate.minPct} onChange={(e) => up({ calibrate: { ...s.calibrate, minPct: +e.target.value } })} /></label>
              <label>Max % of margin<input type="number" step={0.1} value={s.calibrate.maxPct} onChange={(e) => up({ calibrate: { ...s.calibrate, maxPct: +e.target.value } })} /></label>
            </div>}
            <p className="muted small">Delta = Black-76 on the synthetic forward with each strike's own IV at the entry minute. SELL strikes are always further out than the BUY strike of the same side.
              {s.calibrate.on ? ' Calibration keeps the BUY strikes and moves both SELL strikes out together until the net credit ÷ margin is in the band.' : ''}</p>
          </section>
          <section className="bcard">
            <h4>Exit (no adjustments)</h4>
            <LimEdit label="Target profit" v={s.exit.tp} set={(tp) => upEx({ tp })} />
            <LimEdit label="Stop-loss" v={s.exit.sl} set={(sl) => upEx({ sl })} />
            <div className="limrow">
              <label className="chk"><input type="checkbox" checked={s.exit.trail.on} onChange={(e) => upEx({ trail: { ...s.exit.trail, on: e.target.checked } })} /> <b>Trailing stop-loss</b></label>
              {s.exit.trail.on && <>
                <span>start when profit ≥</span><input type="number" min={0} step={0.5} value={s.exit.trail.activate} onChange={(e) => upEx({ trail: { ...s.exit.trail, activate: +e.target.value } })} />
                <span>then exit if it falls by</span><input type="number" min={0} step={0.5} value={s.exit.trail.gap} onChange={(e) => upEx({ trail: { ...s.exit.trail, gap: +e.target.value } })} />
                <select value={s.exit.trail.mode} onChange={(e) => upEx({ trail: { ...s.exit.trail, mode: e.target.value as any } })}>
                  {Object.entries(MODES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              </>}
            </div>
            <div className="lgrid">
              {s.hold === 'intraday'
                ? <label>Square-off time (same day)<input type="time" value={s.exit.time} onChange={(e) => upEx({ time: e.target.value })} /></label>
                : <><label>Otherwise exit (trading days before expiry)<input type="number" min={0} value={s.exit.daysBefore} onChange={(e) => upEx({ daysBefore: Math.max(0, +e.target.value) })} /></label>
                  <label>at<input type="time" value={s.exit.time} onChange={(e) => upEx({ time: e.target.value })} /></label></>}
            </div>
            <p className="muted small">Checked every minute on the last traded prices of all legs; when a rule is hit, all legs are closed at that minute's prices. No rolling or adjustments.
              “Centre profit” = net credit received = profit at expiry if the index stays between the BUY strikes.</p>
          </section>
          <section className="bcard">
            <h4>Strategy name</h4>
            <div className="hrow"><input className="grow" value={s.name} onChange={(e) => up({ name: e.target.value })} /><button className="btn blue-solid" onClick={save}>Save</button></div>
            {saved.length > 0 && <div className="savedlist">{saved.map((x) => (
              <div key={x.name}><a onClick={() => loadSaved(x)}>{x.name}</a><button className="ghost" onClick={() => removeSaved(x)}>✕</button></div>
            ))}</div>}
          </section>
        </div>

        <div className="btright">
          <section className="bcard sticky">
            <h4>Backtest</h4>
            <div className="lgrid">
              <label>From<input type="date" value={from} min="2024-10-01" onChange={(e) => setFrom(e.target.value)} /></label>
              <label>To<input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
            </div>
            <button className="btn green big" disabled={running} onClick={run}>{running ? progress || 'Running…' : '▶ Run backtest'}</button>
            {err && <p className="neg">{err}</p>}
            <p className="muted small">Real 1-minute prices of the exact monthly contracts. Fills at the entry minute's close; exits at the minute a rule is hit. Margin = SPAN + exposure (calibrated to Upstox) at entry.</p>
          </section>

          {st && res && <>
            <section className="bcard">
              <div className="kpis">
                <div><label>Total P&L</label><b className={st.total >= 0 ? 'pos' : 'neg'}>₹{inr(st.total, 0)}</b></div>
                <div><label>Trades</label><b>{st.n}</b></div>
                <div><label>Win rate</label><b>{st.winRate.toFixed(1)}%</b></div>
                <div><label>Profit factor</label><b>{st.pf === Infinity ? '∞' : st.pf.toFixed(2)}</b></div>
                <div><label>Avg win / loss</label><b><span className="pos">{inr(st.avgWin, 0)}</span> / <span className="neg">{inr(st.avgLoss, 0)}</span></b></div>
                <div><label>Max drawdown</label><b className="neg">₹{inr(st.mdd, 0)}</b></div>
                <div><label>Max margin needed</label><b>₹{inr(st.maxMargin, 0)}</b></div>
                <div><label>Return on that margin</label><b className={st.roi >= 0 ? 'pos' : 'neg'}>{st.roi.toFixed(1)}%</b></div>
                <div><label>Avg days held</label><b>{st.avgDays.toFixed(1)}</b></div>
              </div>
              <div className="eq"><EChart option={{
                animation: false, grid: { left: 60, right: 16, top: 16, bottom: 30 }, tooltip: { trigger: 'axis' },
                xAxis: { type: 'category', data: st.curve.map((c) => c[0]) }, yAxis: { type: 'value', scale: true },
                series: [{ name: 'Cumulative P&L', type: 'line', data: st.curve.map((c) => c[1]), lineStyle: { width: 2, color: '#2563eb' }, areaStyle: { opacity: 0.08, color: '#2563eb' } }],
              }} /></div>
            </section>
            <section className="bcard">
              <h4>Trades ({res.trades.length})</h4>
              <p className="muted small">{s.hold === 'intraday' ? 'One trade per day.' : 'One trade per monthly expiry.'} Click a row for the payoff at entry, Greeks and the day-by-day MTM.</p>
              <table className="tbl trades">
                <thead><tr><th>Entry</th><th>Exit</th><th>Expiry (DTE)</th><th>Position</th><th>Centre profit</th><th>Margin</th><th>Exit reason</th><th>P&L</th></tr></thead>
                <tbody>{res.trades.map((t, i) => (
                  <Fragment key={i}>
                    <tr className="click" onClick={() => setOpen(open === i ? null : i)}>
                      <td>{t.date} {t.entryTime}<small className="muted"><br />@{t.entrySpot}</small></td>
                      <td>{t.exitDate} {t.exitTime}<small className="muted"><br />@{t.exitSpot} · {t.daysHeld}d</small></td>
                      <td>{t.expiry} ({t.dte})</td>
                      <td>{t.legs.map((l: any, j: number) => (
                        <div key={j} className="legline"><span className={`tag ${l.side === 'SELL' ? 's' : 'b'}`}>{l.side}</span> {l.qty} × <b>{l.strike} {l.opt}</b>
                          <span className="muted"> Δ{Math.abs(l.delta).toFixed(2)} · {l.entry} → {l.exit}</span></div>
                      ))}</td>
                      <td>₹{inr(t.credit, 0)}<small className="muted"><br />{t.creditPct}%</small></td>
                      <td>₹{inr(t.margin, 0)}</td>
                      <td>{t.exitReason}<small className="muted"><br />max {inr(t.maxMtm, 0)} / min {inr(t.minMtm, 0)}</small></td>
                      <td className={t.pnl >= 0 ? 'pos' : 'neg'}>{inr(t.pnl, 0)}</td>
                    </tr>
                    {open === i && <tr className="detail"><td colSpan={8}><Profile t={t} />
                      {t.legs.map((l: any, j: number) => <div key={j}>{l.side} {l.qty} × {l.strike} {l.opt} · IV {(l.iv * 100).toFixed(1)}% · Δ {l.delta.toFixed(3)} (target {l.tdelta}) · {l.entry} → {l.exit} · <b className={l.pnl >= 0 ? 'pos' : 'neg'}>{inr(l.pnl, 2)}</b></div>)}
                      <div className="muted">{t.entryReason}</div>
                    </td></tr>}
                  </Fragment>
                ))}</tbody>
              </table>
              {res.warnings.length > 0 && <details className="warn"><summary>{res.warnings.length} notes (skipped months / missing data)</summary>{res.warnings.map((w, i) => <div key={i}>{w}</div>)}</details>}
            </section>
          </>}
        </div>
      </div>
    </div>
  )
}

export const isPositional = (x: any) => x?.type === 'positional'
export const freshBatman = () => clone(BATMAN)
