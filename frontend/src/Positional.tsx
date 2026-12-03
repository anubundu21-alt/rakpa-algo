// Positional (multi-day) option strategies with delta-based strikes — e.g. the No-Adjustment Batman.
import { Fragment, useMemo, useState, type ReactNode } from 'react'
import { EChart, payoffOption } from './charts'
import { analyse, inr, type PLeg } from './lib'
import BatmanDay from './BatmanDay'

type PLegCfg = { side: 'BUY' | 'SELL'; type: 'CE' | 'PE'; delta: number; lots: number }
type Lim = { on: boolean; mode: 'pct_margin' | 'amount' | 'pct_credit'; value: number }
export type PosStrategy = {
  name: string; type: 'positional'; index: string; hold?: 'daily' | 'positional' | 'intraday' | 'cycle'
  entry: { dteMin: number; dteMax: number; time: string; maxOpen?: number }
  legs: PLegCfg[]; lots: number
  calibrate: { on: boolean; minPct: number; maxPct: number }
  exit: { tp: Lim; sl: Lim; trail: { on: boolean; mode: Lim['mode']; activate: number; gap: number }; daysBefore: number; time: string; holdDays?: number }
}

export const BATMAN: PosStrategy = {
  name: 'Batman – hold until target / stop, then re-enter', type: 'positional', index: 'NIFTY', hold: 'cycle',
  entry: { dteMin: 30, dteMax: 40, time: '09:30', maxOpen: 0 },
  legs: [
    { side: 'BUY', type: 'PE', delta: 20, lots: 1 }, { side: 'SELL', type: 'PE', delta: 16, lots: 2 },
    { side: 'BUY', type: 'CE', delta: 20, lots: 1 }, { side: 'SELL', type: 'CE', delta: 16, lots: 2 },
  ],
  lots: 1,
  calibrate: { on: true, minPct: 3.5, maxPct: 4.0 },
  exit: {
    tp: { on: true, mode: 'pct_margin', value: 4 }, sl: { on: true, mode: 'pct_margin', value: 4 },
    trail: { on: false, mode: 'pct_margin', activate: 2, gap: 1 }, daysBefore: 0, time: '15:00', holdDays: 0,
  },
}

// the original rules: one trade per monthly cycle, held until TP / SL (4% / 4%) or expiry
// a new trade every day, closed the same day at 1% / 1% or 15:00
export const BATMAN_DAILY: PosStrategy = {
  ...BATMAN, name: 'Batman – new trade every day (intraday)', hold: 'daily',
  exit: { ...BATMAN.exit, tp: { on: true, mode: 'pct_margin', value: 1 }, sl: { on: true, mode: 'pct_margin', value: 1 }, holdDays: 1 },
}

export const BATMAN_MONTHLY: PosStrategy = {
  ...BATMAN, name: 'Batman – one per month, hold to expiry', hold: 'positional',
  exit: { ...BATMAN.exit, tp: { on: true, mode: 'pct_margin', value: 4 }, sl: { on: true, mode: 'pct_margin', value: 4 } },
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
  const cycle = s.hold === 'cycle' // hold until target / stop-loss / expiry, then re-enter the next trading day
  const daily = s.hold === 'daily' || s.hold === 'intraday'
  // what the server runs: 'cycle' = a daily entry that waits while a trade is open (max 1), held up to expiry
  const sx: PosStrategy = cycle ? { ...s, hold: 'daily', entry: { ...s.entry, maxOpen: 1 }, exit: { ...s.exit, holdDays: 0 } }
    : s.hold === 'intraday' ? { ...s, hold: 'daily', exit: { ...s.exit, holdDays: 1 } } : s
  const [from, setFrom] = useState('2025-01-01')
  const [to, setTo] = useState('2026-11-30')
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState('')
  const [res, setRes] = useState<{ trades: any[]; warnings: string[] } | null>(null)
  const [err, setErr] = useState('')
  const [open, setOpen] = useState<number | null>(null)
  const [adv, setAdv] = useState(false)
  const [mode, setMode] = useState<'day' | 'range'>(() => { try { return (localStorage.getItem('algosim.bd.mode') as any) || 'day' } catch { return 'day' } })
  const pickMode = (m: 'day' | 'range') => { setMode(m); try { localStorage.setItem('algosim.bd.mode', m) } catch { /* ignore */ } }
  const modeCard = (
    <section className="bcard">
      <div className="seg big">
        <button className={mode === 'day' ? 'onb' : ''} onClick={() => pickMode('day')}>Single day – I pick the date, expiry and strikes</button>
        <button className={mode === 'range' ? 'onb' : ''} onClick={() => pickMode('range')}>Date range – automatic every day</button>
      </div>
    </section>
  )
  const unit = (m: Lim['mode']) => (m === 'amount' ? '₹' : m === 'pct_credit' ? '% of centre profit' : '% of margin')

  const run = async () => {
    setErr(''); setRes(null); setOpen(null); setRunning(true)
    const all = { trades: [] as any[], warnings: [] as string[] }
    const chunks = monthChunks(from, to)
    // months are independent: run 6 at a time on the server; the result is shown once, when every month is done
    let done = 0, next = 0
    const sequential = sx.hold === 'daily' && !!sx.entry.maxOpen // "max open trades" needs the open trades of the previous month
    let state: any = null
    setProgress(`Backtesting 0/${chunks.length} months…`)
    const worker = async () => {
      while (next < chunks.length) {
        const c = chunks[next++]
        const r = await fetch('/api/positional', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ strategy: { ...sx, _state: state }, start: c[0], end: c[1] }) })
        const j = await r.json()
        if (!r.ok) throw new Error(j.detail || 'Backtest failed')
        if (sequential) state = j.state || null
        all.trades.push(...j.trades); all.warnings.push(...j.warnings)
        done++
        setProgress(`Backtesting ${done}/${chunks.length} months…`)
      }
    }
    try {
      await Promise.all(sequential ? [worker()] : Array.from({ length: 6 }, worker))
      all.trades.sort((a, b) => (a.date + a.entryTime).localeCompare(b.date + b.entryTime)); all.warnings.sort()
      setRes({ trades: all.trades, warnings: all.warnings })
    } catch (e: any) { setErr(e.message) } finally { setRunning(false); setProgress('') }
  }

  const st = useMemo(() => {
    if (!res) return null
    const tr = [...res.trades].sort((a, b) => a.exitDate.localeCompare(b.exitDate))
    let cum = 0, peak = 0, mdd = 0
    const curve = tr.map((t) => { cum += t.pnl; peak = Math.max(peak, cum); mdd = Math.min(mdd, cum - peak); return [t.exitDate, +cum.toFixed(2)] })
    const wins = tr.filter((t) => t.pnl > 0), losses = tr.filter((t) => t.pnl <= 0)
    // peak margin of all trades open at the same time
    const ev: [number, number][] = []
    for (const t of tr) { ev.push([t.entryTs ?? 0, t.margin || 0]); ev.push([t.open ? 1e12 : (t.exitTs ?? 0), -(t.margin || 0)]) }
    ev.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    let curM = 0, maxMargin = 0
    for (const [, m] of ev) { curM += m; maxMargin = Math.max(maxMargin, curM) }
    const gp = wins.reduce((a, t) => a + t.pnl, 0), gl = -losses.reduce((a, t) => a + t.pnl, 0)
    return {
      total: cum, curve, mdd, n: tr.length, winRate: tr.length ? (100 * wins.length) / tr.length : 0,
      avgWin: wins.length ? gp / wins.length : 0, avgLoss: losses.length ? -gl / losses.length : 0, pf: gl ? gp / gl : wins.length ? Infinity : 0,
      maxMargin, roi: maxMargin ? (100 * cum) / maxMargin : 0, avgDays: tr.length ? tr.reduce((a, t) => a + t.daysHeld, 0) / tr.length : 0,
    }
  }, [res])

  const legEdit = (i: number, p: Partial<PLegCfg>) => up({ legs: s.legs.map((l, j) => (j === i ? { ...l, ...p } : l)) })

  if (mode === 'day') {
    return (
      <div className="bt">
        <div className="bdwrap">{header}{modeCard}<BatmanDay /></div>
      </div>
    )
  }

  return (
    <div className="bt">
      <div className="btcols">
        <div className="btleft">
          {header}
          {modeCard}
          <section className="bcard simple">
            <div className="seg holdseg">
              <button className={cycle ? 'onb' : ''} onClick={() => up({ hold: 'cycle', exit: { ...s.exit, holdDays: 0 } })}>Hold until target / stop, then re-enter</button>
              <button className={daily ? 'onb' : ''} onClick={() => up({ hold: 'daily' })}>New trade every day</button>
              <button className={!daily && !cycle ? 'onb' : ''} onClick={() => up({ hold: 'positional' })}>One trade per monthly expiry</button>
            </div>
            <div className="sentence">
              <span>Index</span>
              <select value={s.index} onChange={(e) => up({ index: e.target.value })}><option>NIFTY</option><option>BANKNIFTY</option></select>
              <span>· enter at</span>
              <input type="time" value={s.entry.time} onChange={(e) => up({ entry: { ...s.entry, time: e.target.value } })} />
              {daily || cycle ? <>
                <span>on the nearest monthly expiry at least</span>
                <input type="number" min={1} value={s.entry.dteMin} onChange={(e) => up({ entry: { ...s.entry, dteMin: +e.target.value } })} />
                <span>days away</span>
              </> : <>
                <span>on the monthly expiry</span>
                <input type="number" min={1} value={s.entry.dteMin} onChange={(e) => up({ entry: { ...s.entry, dteMin: +e.target.value } })} />
                <span>–</span>
                <input type="number" min={1} value={s.entry.dteMax} onChange={(e) => up({ entry: { ...s.entry, dteMax: +e.target.value } })} />
                <span>days away</span>
              </>}
            </div>
            <div className="sentence">
              <span className="pos"><b>Close</b> when profit ≥</span>
              <input type="number" min={0} step={0.5} value={s.exit.tp.value} onChange={(e) => upEx({ tp: { ...s.exit.tp, on: +e.target.value > 0, value: +e.target.value } })} />
              <span>{unit(s.exit.tp.mode)}</span>
              <span className="neg">· or loss ≥</span>
              <input type="number" min={0} step={0.5} value={s.exit.sl.value} onChange={(e) => upEx({ sl: { ...s.exit.sl, on: +e.target.value > 0, value: +e.target.value } })} />
              <span>{unit(s.exit.sl.mode)}</span>
              <span>· otherwise at</span>
              <input type="time" value={s.exit.time} onChange={(e) => upEx({ time: e.target.value })} />
              <span>{daily ? ((s.exit.holdDays ?? 1) === 1 ? 'the same day' : (s.exit.holdDays ? `on day ${s.exit.holdDays}` : 'on expiry day')) : 'on expiry day'}</span>
            </div>
            {cycle && <p className="hint">Profit and loss are checked <b>every minute of every day</b> the trade is open — including the next morning's opening (a gap-up/gap-down exits at 09:15 at that price, even if it is above the target).
              It is <b>not</b> held to expiry when the target is reached earlier. After a trade closes, a new one is entered at the next {s.entry.time} (the same morning if it closed before {s.entry.time}, otherwise the next trading day). One trade open at a time.</p>}
            <p className="muted small">Position: {s.legs.map((l) => `${l.side} ${l.lots * s.lots} × ${l.delta}Δ ${l.type === 'PE' ? 'put' : 'call'}`).join(' + ')} (lots; strikes picked by delta at entry). 0 = rule off.</p>
            <button className="btn small" onClick={() => setAdv((a) => !a)}>{adv ? '▲ Hide advanced settings' : '▼ Advanced settings (legs, deltas, holding days, trailing SL…)'}</button>
          </section>
          {adv && <>
          <section className="bcard">
            <h4>Instrument & entry</h4>
            <div className="lgrid">
              <label>Index<select value={s.index} onChange={(e) => up({ index: e.target.value })}><option>NIFTY</option><option>BANKNIFTY</option></select></label>
              <label>Expiry<div className="seg"><button className="onb">Monthly</button></div></label>
              <label>Holding<div className="seg">
                <button className={cycle ? 'onb' : ''} onClick={() => up({ hold: 'cycle', exit: { ...s.exit, holdDays: 0 } })}>Until target / stop, re-enter</button>
                <button className={daily ? 'onb' : ''} onClick={() => up({ hold: 'daily' })}>New trade every day</button>
                <button className={!daily && !cycle ? 'onb' : ''} onClick={() => up({ hold: 'positional' })}>One trade per monthly expiry</button>
              </div></label>
              <label>Enter when days to expiry ≥<input type="number" min={1} value={s.entry.dteMin} onChange={(e) => up({ entry: { ...s.entry, dteMin: +e.target.value } })} /></label>
              {!daily && !cycle && <label>and ≤<input type="number" min={1} value={s.entry.dteMax} onChange={(e) => up({ entry: { ...s.entry, dteMax: +e.target.value } })} /></label>}
              <label>Entry time<input type="time" value={s.entry.time} onChange={(e) => up({ entry: { ...s.entry, time: e.target.value } })} /></label>
            </div>
            {daily && <div className="lgrid">
              <label>Max open trades at once (0 = no limit)<input type="number" min={0} value={s.entry.maxOpen ?? 0} onChange={(e) => up({ entry: { ...s.entry, maxOpen: Math.max(0, +e.target.value) } })} /></label>
            </div>}
            <p className="muted small">{cycle
              ? `Enters at ${s.entry.time} on the nearest monthly expiry with at least ${s.entry.dteMin} days left, holds until the target, stop-loss or expiry day ${s.exit.time}, then re-enters at the next ${s.entry.time}.`
              : daily
              ? `Every trading day: enters at ${s.entry.time} on the nearest monthly expiry with at least ${s.entry.dteMin} days left.${s.entry.maxOpen ? ` No new entry while ${s.entry.maxOpen} trade(s) are still open.` : ' Trades can overlap (each needs its own margin).'}`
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
              {daily
                ? <><label>Hold each trade up to (trading days; 1 = same day, 0 = until expiry)<input type="number" min={0} value={s.exit.holdDays ?? 1} onChange={(e) => upEx({ holdDays: Math.max(0, +e.target.value) })} /></label>
                  <label>Square-off time on the last day<input type="time" value={s.exit.time} onChange={(e) => upEx({ time: e.target.value })} /></label></>
                : <><label>Otherwise exit (trading days before expiry)<input type="number" min={0} value={s.exit.daysBefore} onChange={(e) => upEx({ daysBefore: Math.max(0, +e.target.value) })} /></label>
                  <label>at<input type="time" value={s.exit.time} onChange={(e) => upEx({ time: e.target.value })} /></label></>}
            </div>
            <p className="muted small">Checked every minute on the last traded prices of all legs; when a rule is hit, all legs are closed at that minute's prices. No rolling or adjustments.
              “Centre profit” = net credit received = profit at expiry if the index stays between the BUY strikes.</p>
          </section>
          </>}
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
            {(() => {
              const miss = res.warnings.filter((w) => /not downloaded/.test(w))
              const noPx = res.warnings.filter((w) => /no price data/.test(w))
              if (!miss.length && !noPx.length) return null
              const name = (m: string) => new Date(m + '-01T00:00:00').toLocaleString('en-IN', { month: 'short', year: 'numeric' })
              const months = (ws: string[]) => [...new Set(ws.map((w) => w.slice(0, 7)))].sort().map(name).join(', ')
              return <div className="warnbox">
                <b>{miss.length + noPx.length} trading day(s) skipped — results below cover only the {res.trades.length} days with complete prices.</b>
                {miss.length > 0 && <div>• {miss.length} day(s): option prices not downloaded yet ({months(miss)}). The cloud download fills these automatically; run again later.</div>}
                {noPx.length > 0 && <div>• {noPx.length} day(s): the far strikes had no trades by the entry time in the stored data ({months(noPx)}), so no fair fill price exists. Details in the notes below.</div>}
              </div>
            })()}
            <section className="bcard">
              <div className="kpis">
                <div><label>Total P&L</label><b className={st.total >= 0 ? 'pos' : 'neg'}>₹{inr(st.total, 0)}</b></div>
                <div><label>Trades</label><b>{st.n}</b></div>
                <div><label>Win rate</label><b>{st.winRate.toFixed(1)}%</b></div>
                <div><label>Profit factor</label><b>{st.pf === Infinity ? '∞' : st.pf.toFixed(2)}</b></div>
                <div><label>Avg win / loss</label><b><span className="pos">{inr(st.avgWin, 0)}</span> / <span className="neg">{inr(st.avgLoss, 0)}</span></b></div>
                <div><label>Max drawdown</label><b className="neg">₹{inr(st.mdd, 0)}</b></div>
                <div><label>Max margin needed (all open trades)</label><b>₹{inr(st.maxMargin, 0)}</b></div>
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
              <p className="muted small">{cycle ? 'One trade at a time: held until target / stop-loss / expiry, then a new trade at the next entry time.' : daily ? `One new trade per day, held up to ${s.exit.holdDays || 'expiry'}${s.exit.holdDays ? ' day(s)' : ''}.` : 'One trade per monthly expiry.'} Click a row for the payoff at entry, Greeks and the day-by-day MTM.</p>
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
