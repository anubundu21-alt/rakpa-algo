import { Fragment, useEffect, useMemo, useState } from 'react'
import { EChart } from './charts'
import { inr } from './lib'
import Positional, { BATMAN, BATMAN_DAILY, BATMAN_MONTHLY, type PosStrategy } from './Positional'

// ---------------------------------------------------------------- strategy model
type Operand = { type: string; field?: string; period?: number; mult?: number; level?: string; value?: number }
type Cond = { lhs: Operand; op: string; rhs: Operand }
type Pair = { long: Cond; short: Cond }
type Inst = 'CE' | 'PE' | 'FUT'
type LegCfg = {
  side: 'BUY' | 'SELL'; lots: number; optLong: Inst; optShort: Inst; opt: Inst
  expiry: string; strike: { mode: string; value: number }; sl: number; tp: number
}
export type Strategy = {
  name: string; index: string; type: 'indicator' | 'time' | 'positional'; interval: string; chart: string
  startTime: string; squareOff: string; noTradeAfter: string; days: string[]; transaction: string
  join: 'AND' | 'OR'; entry: Pair[]; useExit: boolean; exit: Pair[]; legs: LegCfg[]
  maxTrades: number; dayProfit: number; dayLoss: number; reenter?: boolean
  trendStop?: { on: boolean; atrPeriod: number; atrMult: number; trailDays: number; carry: boolean }
  sizing?: { mode: 'fixed' | 'risk'; capital: number; riskPct: number }
  confirmSTPivot?: boolean
  confirmCfg?: { period: number; mult: number; interval: string; longLevel?: string; shortLevel?: string }
}

const close: Operand = { type: 'candle', field: 'close' }
const st73: Operand = { type: 'supertrend', period: 7, mult: 3 }
const newLeg = (): LegCfg => ({ side: 'SELL', lots: 1, optLong: 'PE', optShort: 'CE', opt: 'CE', expiry: 'WEEKLY', strike: { mode: 'ATM_PT', value: 0 }, sl: 0, tp: 0 })
const DEFAULT: Strategy = {
  name: 'Supertrend Pivot Strategy', index: 'NIFTY', type: 'indicator', interval: '5m', chart: 'candle',
  startTime: '09:16', squareOff: '15:10', noTradeAfter: '14:59', days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], transaction: 'both',
  join: 'AND',
  entry: [
    { long: { lhs: close, op: 'above', rhs: { type: 'pivot', level: 'R1' } }, short: { lhs: close, op: 'below', rhs: { type: 'pivot', level: 'S1' } } },
    { long: { lhs: close, op: 'above', rhs: st73 }, short: { lhs: close, op: 'below', rhs: st73 } },
  ],
  useExit: true,
  exit: [{ long: { lhs: close, op: 'crosses_below', rhs: st73 }, short: { lhs: close, op: 'crosses_above', rhs: st73 } }],
  legs: [newLeg()], maxTrades: 3, dayProfit: 3000, dayLoss: 0,
}
const TS_OFF = { on: false, atrPeriod: 20, atrMult: 2, trailDays: 10, carry: true }
const SZ_FIXED = { mode: 'fixed' as const, capital: 500000, riskPct: 2 }
const BLANK: Strategy = {
  name: '', index: 'NIFTY', type: 'indicator', interval: '5m', chart: 'candle',
  startTime: '09:16', squareOff: '15:15', noTradeAfter: '15:00', days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], transaction: 'both',
  join: 'AND', entry: [], useExit: false, exit: [], legs: [newLeg()], maxTrades: 3, dayProfit: 0, dayLoss: 0,
  trendStop: TS_OFF, sizing: SZ_FIXED,
}
// Turtle breakout, adapted to NSE (IST): daily 20-day high breakout, long only, stop = tighter of 2xATR(20) and 10-day low,
// flat at 15:15 every day (MIS) and re-entered at 09:16 next day while NIFTY/BANKNIFTY is still above the stop.
// Traded by BUYING the ATM call of the nearest expiry (a fresh ATM strike is picked at every entry).
const TURTLE: Strategy = {
  ...BLANK, name: 'Turtle Breakout (20-day high)', interval: '1m', transaction: 'long',
  entry: [{
    long: { lhs: { type: 'candle', field: 'close' }, op: 'crosses_above', rhs: { type: 'dhigh', period: 20 } },
    short: { lhs: { type: 'candle', field: 'close' }, op: 'crosses_below', rhs: { type: 'dlow', period: 20 } },
  }],
  legs: [{ ...newLeg(), side: 'BUY', optLong: 'CE', optShort: 'PE', expiry: 'WEEKLY', strike: { mode: 'ATM_PT', value: 0 }, sl: 30 }], // 30% premium SL = intraday exit; trend stays alive for next day
  trendStop: { on: true, atrPeriod: 20, atrMult: 2, trailDays: 10, carry: true },
  sizing: SZ_FIXED, // 1 lot by default; switch to '% risk of capital' to size by capital
}
const TEMPLATES: [string, Strategy][] = [['Supertrend + Pivot (intraday options)', DEFAULT], ['Turtle Breakout – 20-day high, long only', TURTLE],
  ['Batman – hold until 4% target / stop, re-enter', BATMAN as unknown as Strategy],
  ['Batman – new trade every day (intraday)', BATMAN_DAILY as unknown as Strategy],
  ['Batman – one per month, hold to expiry', BATMAN_MONTHLY as unknown as Strategy]]
const INDICATORS: Record<string, string> = { candle: 'Candle', number: 'Number', supertrend: 'SuperTrend', ema: 'EMA', sma: 'SMA', rsi: 'RSI', pivot: 'Pivot Point', dhigh: 'N-day high (daily)', dlow: 'N-day low (daily)' }
const PIV_LEVELS = ['PP', 'R1', 'R2', 'R3', 'S1', 'S2', 'S3', 'PDH', 'PDL', 'PDC']
const OPS: Record<string, string> = { above: 'Higher than', below: 'Less than', crosses_above: 'Crosses Above', crosses_below: 'Crosses Below' }
const INTERVALS = ['1m', '3m', '5m', '10m', '15m', '30m', '1h']
const DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI']
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x))

function defaults(type: string): Operand {
  switch (type) {
    case 'candle': return { type, field: 'close' }
    case 'number': return { type, value: 0 }
    case 'supertrend': return { type, period: 7, mult: 3 }
    case 'pivot': return { type, level: 'PP' }
    case 'rsi': return { type, period: 14 }
    case 'dhigh': case 'dlow': return { type, period: 20 }
    default: return { type, period: 20, field: 'close' }
  }
}
function caption(o: Operand) {
  switch (o.type) {
    case 'candle': return `Candle price (${o.field})`
    case 'number': return `Value ${o.value}`
    case 'supertrend': return `SuperTrend period ${o.period} · multiplier ${o.mult}`
    case 'pivot': return `Previous-day pivot (${o.level})`
    case 'rsi': return `RSI period ${o.period}`
    case 'dhigh': return `Highest high of the last ${o.period} completed days`
    case 'dlow': return `Lowest low of the last ${o.period} completed days`
    default: return `${o.type.toUpperCase()} period ${o.period} on ${o.field}`
  }
}

// ---------------------------------------------------------------- small editors
function OperandEdit({ v, onChange }: { v: Operand; onChange: (o: Operand) => void }) {
  return (
    <div className="opnd">
      <div className="row">
        <select value={v.type} onChange={(e) => onChange(defaults(e.target.value))}>
          {Object.entries(INDICATORS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        {(v.type === 'candle' || v.type === 'ema' || v.type === 'sma') && (
          <select value={v.field} onChange={(e) => onChange({ ...v, field: e.target.value })}>
            {['close', 'open', 'high', 'low'].map((f) => <option key={f}>{f}</option>)}
          </select>
        )}
        {v.period != null && <input type="number" min={1} title="Period" value={v.period} onChange={(e) => onChange({ ...v, period: +e.target.value })} />}
        {v.mult != null && <input type="number" step={0.5} min={0.5} title="Multiplier" value={v.mult} onChange={(e) => onChange({ ...v, mult: +e.target.value })} />}
        {v.type === 'pivot' && (
          <select value={v.level} onChange={(e) => onChange({ ...v, level: e.target.value })}>
            {['PP', 'R1', 'R2', 'R3', 'S1', 'S2', 'S3', 'PDH', 'PDL', 'PDC'].map((l) => <option key={l}>{l}</option>)}
          </select>
        )}
        {v.type === 'number' && <input type="number" value={v.value} onChange={(e) => onChange({ ...v, value: +e.target.value })} />}
      </div>
      <small>{caption(v)}</small>
    </div>
  )
}

function CondEdit({ label, color, c, onChange }: { label: string; color: string; c: Cond; onChange: (c: Cond) => void }) {
  return (
    <div className="cond">
      <div className={`clabel ${color}`}>{label}</div>
      <div className="cgrid">
        <OperandEdit v={c.lhs} onChange={(lhs) => onChange({ ...c, lhs })} />
        <select className="opsel" value={c.op} onChange={(e) => onChange({ ...c, op: e.target.value })}>
          {Object.entries(OPS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <OperandEdit v={c.rhs} onChange={(rhs) => onChange({ ...c, rhs })} />
      </div>
    </div>
  )
}

function PairsEdit({ pairs, set, join, setJoin, entryWord }: { pairs: Pair[]; set: (p: Pair[]) => void; join?: string; setJoin?: (j: any) => void; entryWord: string }) {
  return (
    <div className="pairs">
      {pairs.map((p, i) => (
        <div key={i}>
          {i > 0 && setJoin && (
            <div className="join">
              {(['AND', 'OR'] as const).map((j) => <button key={j} className={join === j ? 'on' : ''} onClick={() => setJoin(j)}>{j}</button>)}
            </div>
          )}
          <CondEdit label={`Long ${entryWord}`} color="pos" c={p.long} onChange={(c) => set(pairs.map((x, j) => (j === i ? { ...x, long: c } : x)))} />
          <CondEdit label={`Short ${entryWord}`} color="neg" c={p.short} onChange={(c) => set(pairs.map((x, j) => (j === i ? { ...x, short: c } : x)))} />
          <div className="right"><button className="ghost del" onClick={() => set(pairs.filter((_, j) => j !== i))}>🗑 Remove pair</button></div>
        </div>
      ))}
      <button className="btn blue-solid small" onClick={() => set([...pairs, { long: { lhs: clone(close), op: 'above', rhs: clone(st73) }, short: { lhs: clone(close), op: 'below', rhs: clone(st73) } }])}>
        + Add {entryWord.toLowerCase()} condition pair
      </button>
    </div>
  )
}

function LegEdit({ l, i, type, set, remove, copy }: { l: LegCfg; i: number; type: string; set: (l: LegCfg) => void; remove: () => void; copy: () => void }) {
  const opts = (k: 'optLong' | 'optShort' | 'opt') => (
    <select value={l[k]} onChange={(e) => set({ ...l, [k]: e.target.value } as LegCfg)}><option value="CE">CE (call)</option><option value="PE">PE (put)</option><option value="FUT">FUT (futures)</option></select>
  )
  const crit = l.strike.mode
  const fut = type === 'time' ? l.opt === 'FUT' : l.optLong === 'FUT' && l.optShort === 'FUT'
  return (
    <div className="leg">
      <div className="leghead">
        <b>Leg {i + 1}</b> <span className={l.side === 'SELL' ? 'neg' : 'pos'}>{l.side} {type === 'time' ? l.opt : `${l.optLong}/${l.optShort}`}</span>
        {fut ? <span className="muted"> · {l.lots} lot · nearest monthly future · long = BUY, short = SELL</span> : <span className="muted"> · {l.lots} lot · {l.expiry.toLowerCase().replace('_', ' ')} · {crit === 'ATM_PT' ? `ATM${l.strike.value ? (l.strike.value > 0 ? '+' : '') + l.strike.value : ''}` : crit === 'OTM_STEPS' ? `${l.strike.value} strikes OTM` : `premium ≈ ₹${l.strike.value}`} · SL {l.sl}% · TP {l.tp}%</span>}
      </div>
      <div className="lgrid">
        {type === 'time'
          ? <label>Option type{opts('opt')}</label>
          : <><label className="pos">When Long condition{opts('optLong')}</label><label className="neg">When Short condition{opts('optShort')}</label></>}
        <label>Lots<input type="number" min={1} value={l.lots} onChange={(e) => set({ ...l, lots: Math.max(1, +e.target.value) })} /></label>
        {!fut && <><label>Position
          <div className="seg">
            {(['BUY', 'SELL'] as const).map((s) => <button key={s} className={l.side === s ? (s === 'BUY' ? 'onb' : 'ons') : ''} onClick={() => set({ ...l, side: s })}>{s}</button>)}
          </div>
        </label>
        <label>Expiry
          <select value={l.expiry} onChange={(e) => set({ ...l, expiry: e.target.value })}>
            <option value="WEEKLY">Weekly (nearest)</option><option value="NEXT_WEEKLY">Next weekly</option><option value="MONTHLY">Monthly</option>
          </select>
        </label>
        <label>Strike criteria
          <select value={crit} onChange={(e) => set({ ...l, strike: { mode: e.target.value, value: e.target.value === 'PREMIUM' ? 100 : 0 } })}>
            <option value="ATM_PT">ATM ± points</option><option value="OTM_STEPS">Strikes OTM (− = ITM)</option><option value="PREMIUM">Premium closest to ₹</option>
          </select>
        </label>
        <label>{crit === 'ATM_PT' ? 'Points from ATM' : crit === 'OTM_STEPS' ? 'Strikes' : 'Premium ₹'}
          <input type="number" step={crit === 'ATM_PT' ? 50 : 1} value={l.strike.value} onChange={(e) => set({ ...l, strike: { ...l.strike, value: +e.target.value } })} />
        </label></>}
        <label>SL % (0 = off)<input type="number" min={0} value={l.sl} onChange={(e) => set({ ...l, sl: +e.target.value })} /></label>
        <label>TP % (0 = off)<input type="number" min={0} value={l.tp} onChange={(e) => set({ ...l, tp: +e.target.value })} /></label>
      </div>
      <div className="right"><button className="ghost" title="Duplicate" onClick={copy}>⧉</button><button className="ghost del" title="Delete" onClick={remove}>🗑</button></div>
    </div>
  )
}

// ---------------------------------------------------------------- results
function monthChunks(a: string, b: string): [string, string][] {
  const out: [string, string][] = []
  let cur = new Date(a + 'T00:00:00')
  const end = new Date(b + 'T00:00:00')
  while (cur <= end) {
    const mEnd = new Date(cur.getFullYear(), cur.getMonth() + 1, 0)
    const to = mEnd < end ? mEnd : end
    const f = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    out.push([f(cur), f(to)])
    cur = new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1)
  }
  return out
}

function stats(days: any[], trades: any[]) {
  const total = days.reduce((a, d) => a + d.pnl, 0)
  const wins = trades.filter((t) => t.pnl > 0), losses = trades.filter((t) => t.pnl < 0)
  let peak = 0, cum = 0, mdd = 0
  const curve = days.map((d) => { cum += d.pnl; peak = Math.max(peak, cum); mdd = Math.min(mdd, cum - peak); return [d.date, +cum.toFixed(2)] })
  const gp = wins.reduce((a, t) => a + t.pnl, 0), gl = -losses.reduce((a, t) => a + t.pnl, 0)
  const traded = days.filter((d) => d.trades > 0)
  const maxMargin = trades.reduce((a, t) => Math.max(a, t.margin || 0), 0)
  return {
    maxMargin, roi: maxMargin ? (100 * total) / maxMargin : 0,
    total, curve, mdd, trades: trades.length, winRate: trades.length ? (100 * wins.length) / trades.length : 0,
    avgWin: wins.length ? gp / wins.length : 0, avgLoss: losses.length ? -gl / losses.length : 0,
    pf: gl ? gp / gl : wins.length ? Infinity : 0, daysTraded: traded.length,
    winDays: traded.filter((d) => d.pnl > 0).length,
    best: traded.length ? Math.max(...traded.map((d) => d.pnl)) : 0, worst: traded.length ? Math.min(...traded.map((d) => d.pnl)) : 0,
  }
}

function toCSV(trades: any[]) {
  const rows = [['date', 'side', 'entry_time', 'exit_time', 'entry_spot', 'exit_spot', 'leg', 'qty', 'entry_price', 'exit_price', 'leg_exit_reason', 'leg_pnl', 'trade_pnl', 'trade_exit_reason', 'margin_needed']]
  for (const t of trades) for (const l of t.legs) rows.push([t.date, t.side, t.entryTime, t.exitTime, t.entrySpot, t.exitSpot, `${l.side} ${l.opt === 'FUT' ? 'FUT' : l.strike + ' ' + l.opt} ${l.expiry}`, l.qty, l.entry, l.exit, l.exitReason, l.pnl, t.pnl, t.exitReason, t.margin])
  return rows.map((r) => r.join(',')).join('\n')
}

// ---------------------------------------------------------------- page
export default function Backtest() {
  const [s, setS] = useState<Strategy>(() => {
    try {
      const want = localStorage.getItem('algosim.bt.open') // a sample strategy opened from the dashboard
      if (want) { localStorage.removeItem('algosim.bt.open'); const t = TEMPLATES.find(([l]) => l === want); if (t) return clone(t[1]) }
      const d = localStorage.getItem('algosim.bt.draft'); const j = d ? JSON.parse(d) : null
      return j ? (j.type === 'positional' ? j : { ...clone(DEFAULT), ...j }) : clone(DEFAULT)
    } catch { return clone(DEFAULT) }
  })
  const [saved, setSaved] = useState<Strategy[]>([])
  const [from, setFrom] = useState('2026-11-01')
  const [to, setTo] = useState('2026-11-30')
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState('')
  const [res, setRes] = useState<{ days: any[]; trades: any[]; warnings: string[] } | null>(null)
  const [err, setErr] = useState('')
  const [open, setOpen] = useState<number | null>(null)
  const up = (p: Partial<Strategy>) => setS((x) => ({ ...x, ...p }))

  useEffect(() => { try { localStorage.setItem('algosim.bt.draft', JSON.stringify(s)) } catch { /* ignore */ } }, [s])
  useEffect(() => { fetch('/api/strategies').then((r) => (r.ok ? r.json() : [])).then(setSaved).catch(() => {}) }, [])

  const persist = async (list: Strategy[]) => {
    setSaved(list)
    await fetch('/api/strategies', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(list) })
  }
  const newStrategy = (tpl?: Strategy) => {
    setS(clone(tpl || BLANK)); setRes(null); setErr(''); setOpen(null)
  }
  const save = () => {
    if (!s.name.trim()) { setErr('Give the strategy a name'); return }
    persist([s, ...saved.filter((x) => x.name !== s.name)])
  }

  const run = async () => {
    setErr(''); setRes(null); setOpen(null)
    if (!s.legs.length) { setErr('Add at least one leg'); return }
    if (s.type === 'indicator' && !s.entry.length) { setErr('Add at least one entry condition'); return }
    setRunning(true)
    const all = { days: [] as any[], trades: [] as any[], warnings: [] as string[] }
    const chunks = monthChunks(from, to)
    let state: any = null // open trend + account equity carried from one month to the next
    try {
      for (let i = 0; i < chunks.length; i++) {
        setProgress(`Backtesting ${chunks[i][0].slice(0, 7)} (${i + 1}/${chunks.length})…`)
        const r = await fetch('/api/backtest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ strategy: { ...s, _state: state }, start: chunks[i][0], end: chunks[i][1] }) })
        const j = await r.json()
        if (!r.ok) throw new Error(j.detail || 'Backtest failed')
        state = j.state || null
        all.days.push(...j.days); all.trades.push(...j.trades); all.warnings.push(...j.warnings)
        setRes({ ...all, days: [...all.days], trades: [...all.trades] })
      }
    } catch (e: any) { setErr(e.message) } finally { setRunning(false); setProgress('') }
  }

  const st = useMemo(() => (res ? stats(res.days, res.trades) : null), [res])
  const monthly = useMemo(() => {
    const m: Record<string, { pnl: number; trades: number; days: number; signals: number; skipped: number }> = {}
    for (const d of res?.days || []) {
      const k = d.date.slice(0, 7); m[k] = m[k] || { pnl: 0, trades: 0, days: 0, signals: 0, skipped: 0 }
      m[k].pnl += d.pnl; m[k].trades += d.trades; m[k].days += 1; m[k].signals += d.signals || 0; m[k].skipped += d.skipped || 0
    }
    return Object.entries(m)
  }, [res])

  const downloadCSV = () => {
    const blob = new Blob([toCSV(res!.trades)], { type: 'text/csv' })
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `${s.name.replace(/\W+/g, '_')}_${from}_${to}.csv`; a.click()
  }

  const header = (
    <>
          <section className="bcard">
            <div className="hrow">
              <h4>{s.name || 'New strategy'}</h4>
              <button className="btn blue-solid small" onClick={() => newStrategy()}>＋ Create new strategy</button>
            </div>
            <div className="chips"><span className="muted">Start from a template</span>
              {TEMPLATES.map(([l, t]) => <button key={l} onClick={() => newStrategy(t)}>{l}</button>)}
            </div>
          </section>
          <section className="bcard">
            <h4>Strategy type</h4>
            <label className="chk"><input type="radio" checked={s.type === 'time'} onChange={() => (s.type === 'positional' ? newStrategy({ ...BLANK, type: 'time', maxTrades: 1 }) : up({ type: 'time', maxTrades: 1 }))} /> Option trading – time based (intraday)</label>
            <label className="chk"><input type="radio" checked={s.type === 'indicator'} onChange={() => (s.type === 'positional' ? newStrategy(BLANK) : up({ type: 'indicator' }))} /> Option trading – indicator based (intraday)</label>
            <label className="chk"><input type="radio" checked={s.type === 'positional'} onChange={() => newStrategy(BATMAN as unknown as Strategy)} /> Option positional – multi-day, strikes by delta (e.g. Batman)</label>
          </section>
    </>
  )
  const loadSaved = (x: any) => { setS(x.type === 'positional' ? clone(x) : { ...clone(BLANK), ...clone(x) }); setRes(null) }
  if (s.type === 'positional') {
    return <Positional s={s as unknown as PosStrategy} setS={(x) => setS(x as unknown as Strategy)} header={header} save={save}
      saved={saved} loadSaved={loadSaved} removeSaved={(x) => persist(saved.filter((y) => y.name !== x.name))} />
  }

  return (
    <div className="bt">
      <div className="btcols">
        <div className="btleft">
          {header}
          <section className="bcard">
            <h4>Instrument</h4>
            <div className="lgrid">
              <label>Index<select value={s.index} onChange={(e) => up({ index: e.target.value })}><option>NIFTY</option><option>BANKNIFTY</option></select></label>
              <label>Signals on<div className="seg"><button className="onb">Spot</button><button disabled title="Coming soon">Future</button></div></label>
              <label>Order type<div className="seg"><button className="onb">MIS (intraday)</button></div></label>
            </div>
          </section>
          <section className="bcard">
            <h4>Timing</h4>
            <div className="lgrid">
              <label>{s.type === 'time' ? 'Entry time' : 'Start time'}<input type="time" value={s.startTime} onChange={(e) => up({ startTime: e.target.value })} /></label>
              <label>Square off<input type="time" value={s.squareOff} onChange={(e) => up({ squareOff: e.target.value })} /></label>
              {s.type === 'indicator' && <label>No new trade after<input type="time" value={s.noTradeAfter} onChange={(e) => up({ noTradeAfter: e.target.value })} /></label>}
            </div>
            <div className="chips">
              {DAYS.map((d) => <button key={d} className={s.days.includes(d) ? 'on' : ''} onClick={() => up({ days: s.days.includes(d) ? s.days.filter((x) => x !== d) : [...s.days, d] })}>{d}</button>)}
            </div>
            {s.type === 'indicator' && (
              <div className="lgrid">
                <label>Transaction type<div className="seg">
                  {[['both', 'Both side'], ['long', 'Only long'], ['short', 'Only short']].map(([k, l]) => <button key={k} className={s.transaction === k ? 'onb' : ''} onClick={() => up({ transaction: k })}>{l}</button>)}
                </div></label>
                <label>Chart type<div className="seg">
                  {[['candle', 'Candle'], ['heikin', 'Heikin Ashi']].map(([k, l]) => <button key={k} className={s.chart === k ? 'onb' : ''} onClick={() => up({ chart: k })}>{l}</button>)}
                </div></label>
              </div>
            )}
            {s.type === 'indicator' && (
              <div className="chips"><span className="muted">Interval</span>
                {INTERVALS.map((v) => <button key={v} className={s.interval === v ? 'on' : ''} onClick={() => up({ interval: v })}>{v.replace('m', ' min').replace('1h', '1 hour')}</button>)}
              </div>
            )}
          </section>
          {s.type === 'indicator' && (
            <section className="bcard">
              <h4>Entry conditions</h4>
              <PairsEdit pairs={s.entry} set={(entry) => up({ entry })} join={s.join} setJoin={(join) => up({ join })} entryWord="Entry" />
              {(() => {
                const cc = { longLevel: 'R1', shortLevel: 'S1', ...(s.confirmCfg || { period: 7, mult: 3, interval: '5m' }) }
                const setC = (p: Partial<typeof cc>) => up({ confirmCfg: { ...cc, ...p } })
                return (<div className="confirmbox">
                  <label className="chk top"><input type="checkbox" checked={!!s.confirmSTPivot} onChange={(e) => up({ confirmSTPivot: e.target.checked, confirmCfg: cc })} />
                    <b>Confirm with SuperTrend + Pivot</b> <span className="muted">(combine with the conditions above)</span></label>
                  {s.confirmSTPivot && <>
                    <div className="lgrid">
                      <label>SuperTrend period<input type="number" min={1} value={cc.period} onChange={(e) => setC({ period: Math.max(1, +e.target.value) })} /></label>
                      <label>Multiplier<input type="number" min={0.5} step={0.5} value={cc.mult} onChange={(e) => setC({ mult: +e.target.value })} /></label>
                      <label>SuperTrend candles<select value={cc.interval} onChange={(e) => setC({ interval: e.target.value })}>{INTERVALS.map((v) => <option key={v} value={v}>{v.replace('m', ' min').replace('1h', '1 hour')}</option>)}</select></label>
                    </div>
                    <div className="cond">
                      <div className="clabel pos">▲ Long (BUY) confirmation – all must be true</div>
                      <div className="confrow">
                        <span>Candle close</span><b>Higher than</b>
                        <select value={cc.longLevel} onChange={(e) => setC({ longLevel: e.target.value })}>{PIV_LEVELS.map((l) => <option key={l}>{l}</option>)}</select>
                        <span className="muted">(previous-day pivot)</span>
                      </div>
                      <div className="confand">AND</div>
                      <div className="confrow">
                        <span>Candle close</span><b>Higher than</b><span>SuperTrend({cc.period}, {cc.mult}) on {cc.interval} candles</span>
                        <span className="muted">(SuperTrend is up / green)</span>
                      </div>
                    </div>
                    <div className="cond">
                      <div className="clabel neg">▼ Short (SELL) confirmation – all must be true</div>
                      <div className="confrow">
                        <span>Candle close</span><b>Less than</b>
                        <select value={cc.shortLevel} onChange={(e) => setC({ shortLevel: e.target.value })}>{PIV_LEVELS.map((l) => <option key={l}>{l}</option>)}</select>
                        <span className="muted">(previous-day pivot)</span>
                      </div>
                      <div className="confand">AND</div>
                      <div className="confrow">
                        <span>Candle close</span><b>Less than</b><span>SuperTrend({cc.period}, {cc.mult}) on {cc.interval} candles</span>
                        <span className="muted">(SuperTrend is down / red)</span>
                      </div>
                      {s.transaction === 'long' && <p className="muted small">Transaction type is “Only long”, so the short side is not traded. Choose “Both side” to use it.</p>}
                    </div>
                    <p className="muted small">
                      The trade is taken only when your entry conditions above <b>and</b> this confirmation are true on the same candle close.
                      “Crosses” above is treated as “higher/less than” so all can agree. Next-day trend re-entry also waits for this confirmation (until “No new trade after”).
                    </p>
                  </>}
                </div>)
              })()}
              <label className="chk top"><input type="checkbox" checked={s.useExit} onChange={(e) => up({ useExit: e.target.checked })} /> Exit conditions <span className="muted">(optional)</span></label>
              {s.useExit && <PairsEdit pairs={s.exit} set={(exit) => up({ exit })} entryWord="Exit" />}
            </section>
          )}
          <section className="bcard">
            {s.index === 'BANKNIFTY' && <p className="muted small">BANKNIFTY has monthly expiries only: “Weekly” = current month, “Next weekly” = next month.</p>}
            <div className="hrow"><h4>Strategy legs</h4><button className="btn blue-solid small" onClick={() => up({ legs: [...s.legs, newLeg()] })}>+ Add leg</button></div>
            {s.legs.map((l, i) => (
              <LegEdit key={i} l={l} i={i} type={s.type} set={(nl) => up({ legs: s.legs.map((x, j) => (j === i ? nl : x)) })}
                remove={() => up({ legs: s.legs.filter((_, j) => j !== i) })} copy={() => up({ legs: [...s.legs, clone(l)] })} />
            ))}
          </section>
          <section className="bcard">
            <h4>Risk management</h4>
            <div className="lgrid">
              <label>Exit day when profit ≥ ₹ (0 = off)<input type="number" min={0} value={s.dayProfit} onChange={(e) => up({ dayProfit: +e.target.value })} /></label>
              <label>Exit day when loss ≥ ₹ (0 = off)<input type="number" min={0} value={s.dayLoss} onChange={(e) => up({ dayLoss: +e.target.value })} /></label>
              <label>Max trades per day<input type="number" min={1} value={s.maxTrades} onChange={(e) => up({ maxTrades: Math.max(1, +e.target.value) })} /></label>
            </div>
            {s.type === 'time' && <label className="chk"><input type="checkbox" checked={!!s.reenter} onChange={(e) => up({ reenter: e.target.checked })} /> Re-enter after all legs exit (until max trades)</label>}
            {s.type === 'indicator' && (() => {
              const t = s.trendStop || TS_OFF, z = s.sizing || SZ_FIXED
              const setT = (p: Partial<typeof t>) => up({ trendStop: { ...t, ...p } })
              const setZ = (p: Partial<typeof z>) => up({ sizing: { ...z, ...p } })
              return (<>
                <label className="chk top"><input type="checkbox" checked={t.on} onChange={(e) => setT({ on: e.target.checked })} /> Trend stop on the index (Turtle style)</label>
                {t.on && <>
                  <div className="lgrid">
                    <label>Fixed stop: ATR multiple<input type="number" step={0.5} min={0.5} value={t.atrMult} onChange={(e) => setT({ atrMult: +e.target.value })} /></label>
                    <label>ATR period (days)<input type="number" min={1} value={t.atrPeriod} onChange={(e) => setT({ atrPeriod: Math.max(1, +e.target.value) })} /></label>
                    <label>Trailing stop: N-day low/high<input type="number" min={1} value={t.trailDays} onChange={(e) => setT({ trailDays: Math.max(1, +e.target.value) })} /></label>
                  </div>
                  <label className="chk"><input type="checkbox" checked={t.carry} onChange={(e) => setT({ carry: e.target.checked })} /> Flat at square-off (or after a leg SL/TP), re-enter next morning at start time if the index is still beyond the stop</label>
                  <div className="lgrid">
                    <label>Position size<div className="seg">
                      {([['fixed', 'Fixed lots'], ['risk', '% risk of capital']] as const).map(([k, l]) => <button key={k} className={z.mode === k ? 'onb' : ''} onClick={() => setZ({ mode: k })}>{l}</button>)}
                    </div></label>
                    {z.mode === 'risk' && <>
                      <label>Capital ₹<input type="number" min={0} step={100000} value={z.capital} onChange={(e) => setZ({ capital: +e.target.value })} /></label>
                      <label>Risk per trade %<input type="number" min={0.1} step={0.5} value={z.riskPct} onChange={(e) => setZ({ riskPct: +e.target.value })} /></label>
                    </>}
                  </div>
                  <p className="muted small">
                    Stop = the tighter of entry − {t.atrMult}×ATR({t.atrPeriod}) (fixed at entry) and the {t.trailDays}-day low (moves up after each daily close).
                    Checked on every 1-min close of {s.index}. Daily levels use completed days only (no look-ahead).
                    {z.mode === 'risk' && ` Lots = ${z.riskPct}% of peak equity ÷ risk per lot, rounded down (trade skipped if below 1 lot). Risk per lot: option BUY = premium × lot size (the most you can lose); futures / option SELL = (entry − stop) × lot size.`}
                  </p>
                </>}
              </>)
            })()}
            <div>
            </div>
          </section>
          <section className="bcard">
            <h4>Strategy name</h4>
            <div className="hrow">
              <input className="grow" value={s.name} onChange={(e) => up({ name: e.target.value })} />
              <button className="btn blue-solid" onClick={save}>Save</button>
            </div>
            {saved.length > 0 && (
              <div className="savedlist">
                {saved.map((x) => (
                  <div key={x.name}><a onClick={() => loadSaved(x)}>{x.name}</a>
                    <button className="ghost" onClick={() => persist(saved.filter((y) => y.name !== x.name))}>✕</button></div>
                ))}
              </div>
            )}
          </section>
        </div>

        <div className="btright">
          <section className="bcard sticky">
            <h4>Backtest</h4>
            <div className="lgrid">
              <label>From<input type="date" value={from} min="2024-10-01" onChange={(e) => setFrom(e.target.value)} /></label>
              <label>To<input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
            </div>
            <div className="chips">
              {[['1M', 1], ['3M', 3], ['6M', 6], ['1Y', 12]].map(([l, m]) => (
                <button key={l} onClick={() => { const e = new Date(); const b = new Date(e.getFullYear(), e.getMonth() - (m as number), e.getDate()); setTo(e.toISOString().slice(0, 10)); setFrom(b.toISOString().slice(0, 10)) }}>{l}</button>
              ))}
            </div>
            <button className="btn green big" disabled={running} onClick={run}>{running ? progress || 'Running…' : '▶ Run backtest'}</button>
            {err && <p className="neg">{err}</p>}
            <p className="muted small">Signals: index 1-min data → {s.interval} candles. Fills: real contract's price at the moment the signal candle closes (times shown are fill times). SL/TP checked every minute and filled at the trigger price.</p>
          </section>

          {st && res && (
            <>
              <section className="bcard">
                <div className="kpis">
                  <div><label>Total P&L</label><b className={st.total >= 0 ? 'pos' : 'neg'}>₹{inr(st.total, 0)}</b></div>
                  <div><label>Trades</label><b>{st.trades}</b></div>
                  <div><label>Win rate</label><b>{st.winRate.toFixed(1)}%</b></div>
                  <div><label>Profit factor</label><b>{st.pf === Infinity ? '∞' : st.pf.toFixed(2)}</b></div>
                  <div><label>Avg win / loss</label><b><span className="pos">{inr(st.avgWin, 0)}</span> / <span className="neg">{inr(st.avgLoss, 0)}</span></b></div>
                  <div><label>Max drawdown</label><b className="neg">₹{inr(st.mdd, 0)}</b></div>
                  <div><label>Winning days</label><b>{st.winDays}/{st.daysTraded}</b></div>
                  <div><label>Max money needed (margin)</label><b>₹{inr(st.maxMargin, 0)}</b></div>
                  <div><label>Return on that money</label><b className={st.roi >= 0 ? 'pos' : 'neg'}>{st.roi.toFixed(1)}%</b></div>
                  <div><label>Best / worst day</label><b><span className="pos">{inr(st.best, 0)}</span> / <span className="neg">{inr(st.worst, 0)}</span></b></div>
                </div>
                <div className="eq">
                  <EChart option={{
                    animation: false, grid: { left: 60, right: 16, top: 16, bottom: 30 }, tooltip: { trigger: 'axis' },
                    xAxis: { type: 'category', data: st.curve.map((c) => c[0]) }, yAxis: { type: 'value', scale: true },
                    series: [
                      { name: 'Cumulative P&L', type: 'line', showSymbol: false, data: st.curve.map((c) => c[1]), lineStyle: { width: 2, color: '#2563eb' }, areaStyle: { opacity: 0.08, color: '#2563eb' } },
                      { name: 'Day P&L', type: 'bar', data: res.days.map((d) => ({ value: d.pnl, itemStyle: { color: d.pnl >= 0 ? 'rgba(22,163,74,.5)' : 'rgba(220,38,38,.5)' } })) },
                    ],
                  }} />
                </div>
              </section>
              <section className="bcard">
                <div className="hrow"><h4>Monthly</h4><button className="btn small" onClick={downloadCSV}>⬇ Trades CSV</button></div>
                <table className="tbl"><thead><tr><th>Month</th><th>Days checked</th><th>Trades</th><th>P&L</th><th>Note</th></tr></thead>
                  <tbody>{monthly.map(([m, v]) => <tr key={m}><td>{m}</td><td>{v.days}</td><td>{v.trades}</td><td className={v.pnl >= 0 ? 'pos' : 'neg'}>{inr(v.pnl, 0)}</td>
                    <td className="muted small">{v.skipped ? <span className="neg">{v.skipped} entr{v.skipped === 1 ? 'y' : 'ies'} skipped – price data missing (see notes)</span>
                      : !v.trades && !v.signals ? 'No entry signal this month (conditions never met)' : ''}</td></tr>)}</tbody>
                </table>
              </section>
              <section className="bcard">
                <h4>Trades ({res.trades.length})</h4>
                <p className="muted small">
                  Signal = what the index rule said. Position = the order placed for that signal (from your legs:
                  {' '}{s.legs.map((l, i) => s.type === 'time' ? `${l.side} ${l.opt}` : `long → ${l.side} ${l.optLong}, short → ${l.side} ${l.optShort}`).join('; ')}).
                  Margin needed = money blocked to enter: option BUY = premium × qty; option SELL / futures = SPAN + exposure (same model as the simulator, calibrated to Upstox). Click a row for prices of each leg.
                </p>
                <table className="tbl trades">
                  <thead><tr><th>Date</th><th>Signal</th><th>Entry</th><th>Exit</th><th>Position (orders)</th><th>Margin needed</th><th>Exit reason</th><th>P&L</th></tr></thead>
                  <tbody>
                    {res.trades.map((t, i) => (
                      <Fragment key={i}>
                        <tr className="click" onClick={() => setOpen(open === i ? null : i)}>
                          <td>{t.date}</td>
                          <td>{String(t.entryReason).startsWith('re-entry') ? <span className={`sig ${t.side === 'long' ? 'up' : 'dn'}`}>↻ {t.side === 'long' ? 'Long' : 'Short'} re-entry (trend on)</span> : t.side === 'long' ? <span className="sig up">▲ Long (bullish)</span> : t.side === 'short' ? <span className="sig dn">▼ Short (bearish)</span> : <span className="sig">⏱ Time entry</span>}</td>
                          <td>{t.entryTime}<small> @{t.entrySpot}</small></td><td>{t.exitTime}<small> @{t.exitSpot}</small></td>
                          <td>{t.legs.map((l: any, j: number) => (
                            <div key={j} className="legline">
                              <span className={`tag ${l.side === 'SELL' ? 's' : 'b'}`}>{l.side}</span>{' '}
                              <b>{l.opt === 'FUT' ? 'FUTURE' : l.opt === 'PE' ? 'PUT' : 'CALL'}</b> {l.opt === 'FUT' ? l.expiry : l.strike} <span className="muted">({l.opt}, {l.qty} qty)</span>
                              <span className="muted"> · {l.entry} → {l.exit}</span>
                            </div>
                          ))}</td>
                          <td title={t.premiumPaid ? 'Option buy: premium × qty' : 'SPAN + exposure (+ premium paid)'}>₹{inr(t.margin || 0, 0)}<small className="muted"><br />{t.premiumPaid && !t.premiumReceived && t.premiumPaid === t.margin ? 'premium paid' : 'SPAN + exposure'}</small></td>
                          <td>{t.exitReason}{t.stop != null && <small className="muted"><br />stop {t.stop}</small>}</td><td className={t.pnl >= 0 ? 'pos' : 'neg'}>{inr(t.pnl, 0)}</td>
                        </tr>
                        {open === i && (
                          <tr className="detail"><td colSpan={8}>
                            {t.legs.map((l: any, j: number) => (
                              <div key={j}>{l.side} {l.qty} × {l.opt === 'FUT' ? 'FUT' : `${l.strike} ${l.opt}`} ({l.expiry}) · entry {l.entry} → exit {l.exit} at {l.exitTime} ({l.exitReason}) · <b className={l.pnl >= 0 ? 'pos' : 'neg'}>{inr(l.pnl, 2)}</b>{l.stale ? ' ⚠ last trade >5 min before entry' : ''}</div>
                            ))}
                            <div className="muted">Entry reason: {t.entryReason}</div>
                          </td></tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
                {res.warnings.length > 0 && <details className="warn"><summary>{res.warnings.length} notes (skipped entries / missing data)</summary>{res.warnings.map((w, i) => <div key={i}>{w}</div>)}</details>}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
