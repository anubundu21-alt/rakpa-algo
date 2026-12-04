import { createContext, Fragment, useContext, useEffect, useMemo, useState } from 'react'
import { EChart } from './charts'
import DateRange from './DateRange'
import { inr } from './lib'
import Positional, { BATMAN, BATMAN_DAILY, BATMAN_MONTHLY, type PosStrategy } from './Positional'

// ---------------------------------------------------------------- strategy model
type Operand = { type: string; field?: string; period?: number; mult?: number; level?: string; value?: number; tf?: number; chart?: string; ref?: string }
// a named indicator from the "Add Indicator" popup; conditions refer to it by name (ref)
export type Ind = { name: string; type: string; period?: number; mult?: number; field?: string; level?: string; interval: string; chart: 'candle' | 'heikin' }
type Cond = { lhs: Operand; op: string; rhs: Operand }
type Pair = { long: Cond; short: Cond }
type Inst = 'CE' | 'PE' | 'FUT'
type LegCfg = {
  side: 'BUY' | 'SELL'; lots: number; optLong: Inst; optShort: Inst; opt: Inst
  expiry: string; strike: { mode: string; value: number }; sl: number; tp: number
}
export type Strategy = {
  name: string; index: string; type: 'indicator' | 'time' | 'positional'; interval: string; chart: string; folder?: string
  startTime: string; squareOff: string; noTradeAfter: string; days: string[]; transaction: string
  join: 'AND' | 'OR'; entry: Pair[]; useExit: boolean; exit: Pair[]; legs: LegCfg[]
  maxTrades: number; dayProfit: number; dayLoss: number; reenter?: boolean
  trendStop?: { on: boolean; atrPeriod: number; atrMult: number; trailDays: number; carry: boolean }
  sizing?: { mode: 'fixed' | 'risk'; capital: number; riskPct: number }
  confirmSTPivot?: boolean
  indicators?: Ind[]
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

const TF: Record<string, number> = { '1m': 1, '3m': 3, '5m': 5, '10m': 10, '15m': 15, '30m': 30, '1h': 60 }
const ivLabel = (v: string) => (v === '1h' ? '1 hour' : v === '1m' ? '1 minute' : v.replace('m', ' minutes'))
const toOperand = (i: Ind): Operand => {
  const o: Operand = { ...defaults(i.type), ref: i.name }
  if (o.period != null && i.period) o.period = i.period
  if (o.mult != null && i.mult) o.mult = i.mult
  if (o.field != null && i.field) o.field = i.field
  if (i.type === 'pivot') o.level = i.level || 'PP'
  if (!['pivot', 'dhigh', 'dlow', 'number'].includes(i.type)) { o.tf = TF[i.interval] || 0; o.chart = i.chart }
  return o
}
const IndCtx = createContext<Ind[]>([])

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

const IND_TYPES: [string, string][] = [['ema', 'exponentialMovingAverage'], ['sma', 'simpleMovingAverage'], ['rsi', 'relativeStrengthIndex'], ['supertrend', 'superTrend'],
  ['candle', 'candle'], ['pivot', 'pivotPoint (previous day)'], ['dhigh', 'highestHigh (N completed days)'], ['dlow', 'lowestLow (N completed days)']]
const SHORT: Record<string, string> = { ema: 'ema', sma: 'sma', rsi: 'rsi', supertrend: 'supertrend', candle: 'candle', pivot: 'pivot', dhigh: 'dayhigh', dlow: 'daylow' }
const daily = (t: string) => ['pivot', 'dhigh', 'dlow'].includes(t)
function indText(i: Ind) {
  const base = i.type === 'pivot' ? `Pivot ${i.level || 'PP'}` : i.type === 'supertrend' ? `SuperTrend(${i.period}, ${i.mult})`
    : i.type === 'candle' ? `Candle ${i.field}` : i.type === 'dhigh' ? `${i.period}-day high` : i.type === 'dlow' ? `${i.period}-day low`
      : `${i.type.toUpperCase()}(${i.period}${i.type !== 'rsi' ? `, ${i.field}` : ''})`
  return daily(i.type) ? `${base} · daily` : `${base} · ${ivLabel(i.interval)} · ${i.chart === 'heikin' ? 'Heikin Ashi' : 'Candle'}`
}

function IndicatorModal({ init, names, interval, onSave, onClose }: { init: Ind | null; names: string[]; interval: string; onSave: (i: Ind) => void; onClose: () => void }) {
  const [i, setI] = useState<Ind>(init || { name: 'ema', type: 'ema', period: 9, field: 'close', interval, chart: 'candle' })
  const [q, setQ] = useState(init ? (IND_TYPES.find(([k]) => k === init.type) || ['', ''])[1] : 'exponentialMovingAverage')
  const [list, setList] = useState(false)
  const up = (p: Partial<Ind>) => setI((x) => ({ ...x, ...p }))
  const pickType = (t: string) => {
    const d = defaults(t)
    const auto = !init && Object.values(SHORT).includes(i.name.replace(/\d+$/, ''))
    up({ type: t, period: d.period, mult: d.mult, field: d.field, level: d.level, ...(auto ? { name: SHORT[t] } : {}) })
    setQ((IND_TYPES.find(([k]) => k === t) || ['', t])[1]); setList(false)
  }
  const dup = names.includes(i.name.trim()) && i.name.trim() !== init?.name
  const bad = !i.name.trim() || dup || /\s/.test(i.name.trim())
  const found = IND_TYPES.filter(([, l]) => l.toLowerCase().includes(q.toLowerCase()))
  return (
    <div className="modalbg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="mhead"><h3>{init ? 'Edit Indicator' : 'Add Indicator'}</h3><button className="mclose" onClick={onClose}>✕</button></div>
        <div className="mbody">
          <div className="mcol">
            <label>Indicator Type
              <div className="msearch">
                <span>⌕</span>
                <input value={q} onFocus={() => setList(true)} onChange={(e) => { setQ(e.target.value); setList(true) }} />
                {q && <button onClick={() => { setQ(''); setList(true) }}>✕</button>}
                {list && <div className="mlist">{found.length ? found.map(([k, l]) => <a key={k} className={i.type === k ? 'on' : ''} onMouseDown={() => pickType(k)}>{l}</a>) : <span>No match</span>}</div>}
              </div>
            </label>
            {!daily(i.type) && <>
              <label>Chart Type
                <div className="mpills">{([['candle', 'Candle'], ['heikin', 'Heikin Ashi']] as const).map(([k, l]) => <button key={k} className={i.chart === k ? 'on' : ''} onClick={() => up({ chart: k })}>{l}</button>)}
                  <button disabled title="Index has no open interest">Open Interest</button><button disabled title="Index has no volume">Volume</button></div>
              </label>
              <label>Candle Interval
                <select value={i.interval} onChange={(e) => up({ interval: e.target.value })}>{INTERVALS.map((v) => <option key={v} value={v}>{ivLabel(v)}</option>)}</select>
              </label>
              {TF[i.interval] < TF[interval] && <p className="mnote">Shorter than the strategy's {ivLabel(interval)} candles, so it is read on {ivLabel(interval)} candles.</p>}
            </>}
            {daily(i.type) && <p className="mnote">Daily level from completed days only (no look-ahead).</p>}
          </div>
          <div className="mcol">
            <label>Name
              <div className="mname"><span>✎</span><input value={i.name} onChange={(e) => up({ name: e.target.value.replace(/\s/g, '') })} /></div>
              {dup && <small className="neg">An indicator with this name already exists</small>}
            </label>
            {i.period != null && <label>Period<input type="number" min={1} value={i.period} onChange={(e) => up({ period: Math.max(1, +e.target.value) })} /></label>}
            {i.mult != null && <label>Multiplier<input type="number" min={0.5} step={0.5} value={i.mult} onChange={(e) => up({ mult: +e.target.value })} /></label>}
            {i.field != null && i.type !== 'rsi' && <label>Field<select value={i.field} onChange={(e) => up({ field: e.target.value })}>{['close', 'open', 'high', 'low'].map((f) => <option key={f}>{f}</option>)}</select></label>}
            {i.type === 'pivot' && <label>Level<select value={i.level} onChange={(e) => up({ level: e.target.value })}>{PIV_LEVELS.map((l) => <option key={l}>{l}</option>)}</select></label>}
          </div>
        </div>
        <div className="mfoot"><button className="msave" disabled={bad} onClick={() => onSave({ ...i, name: i.name.trim() })}>Save</button></div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- small editors
function OperandEdit({ v, onChange }: { v: Operand; onChange: (o: Operand) => void }) {
  const mine = useContext(IndCtx)
  const ref = v.ref && mine.find((i) => i.name === v.ref)
  if (ref) {
    return (
      <div className="opnd">
        <div className="row">
          <select value={`ref:${ref.name}`} onChange={(e) => { const x = e.target.value; const m = mine.find((i) => `ref:${i.name}` === x); onChange(m ? toOperand(m) : defaults(x)) }}>
            <optgroup label="My indicators">{mine.map((i) => <option key={i.name} value={`ref:${i.name}`}>{i.name}</option>)}</optgroup>
            <optgroup label="Built-in">{Object.entries(INDICATORS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</optgroup>
          </select>
        </div>
        <small>{indText(ref)}</small>
      </div>
    )
  }
  return (
    <div className="opnd">
      <div className="row">
        <select value={v.type} onChange={(e) => { const x = e.target.value; const m = mine.find((i) => `ref:${i.name}` === x); onChange(m ? toOperand(m) : defaults(x)) }}>
          {mine.length > 0 && <optgroup label="My indicators">{mine.map((i) => <option key={i.name} value={`ref:${i.name}`}>{i.name}</option>)}</optgroup>}
          <optgroup label="Built-in">{Object.entries(INDICATORS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</optgroup>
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
      const nf = localStorage.getItem('algosim.bt.new') // "Create new strategy" in a My Strategies folder
      if (nf != null) { localStorage.removeItem('algosim.bt.open'); localStorage.removeItem('algosim.bt.new'); return { ...clone(BLANK), folder: nf || 'Default' } }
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
  const [markers, setMarkers] = useState<any[]>([]) // empty folders (kept in the same saved list)
  const [adv, setAdv] = useState(false)
  const [editEntry, setEditEntry] = useState(false)
  const [editExit, setEditExit] = useState(false)
  const [msg, setMsg] = useState('')
  const [indModal, setIndModal] = useState<Ind | 'new' | null>(null)
  useEffect(() => {
    fetch('/api/strategies').then((r) => (r.ok ? r.json() : [])).then((all: any[]) => {
      setSaved(all.filter((x) => !x._folder)); setMarkers(all.filter((x) => x._folder))
    }).catch(() => {})
  }, [])
  const folders = [...new Set(['Default', ...markers.map((m) => m._folder), ...saved.map((x) => x.folder || 'Default'), s.folder || 'Default'])]

  const persist = async (list: Strategy[]) => {
    setSaved(list)
    await fetch('/api/strategies', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify([...list, ...markers]) })
  }
  const newStrategy = (tpl?: Strategy) => {
    setS(clone(tpl || BLANK)); setRes(null); setErr(''); setOpen(null)
  }
  const save = async () => {
    if (!s.name.trim()) { setErr('Enter a Run Name to save the strategy'); return }
    setErr('')
    await persist([{ ...s, folder: s.folder || 'Default' }, ...saved.filter((x) => x.name !== s.name)])
    setMsg(`Saved in folder “${s.folder || 'Default'}”`); setTimeout(() => setMsg(''), 3000)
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

  const isInd = s.type === 'indicator'
  const allSame = (k: 'sl' | 'tp') => (s.legs.length && s.legs.every((l) => l[k] === s.legs[0][k]) ? (s.legs[0][k] || '') : '')
  const setAll = (k: 'sl' | 'tp', v: number) => up({ legs: s.legs.map((l) => ({ ...l, [k]: v })) })
  const setLeg = (i: number, p: Partial<LegCfg>) => up({ legs: s.legs.map((x, j) => (j === i ? { ...x, ...p } : x)) })
  const used = [...new Set([...s.entry, ...(s.useExit ? s.exit : [])].flatMap((p) => [p.long.lhs, p.long.rhs]).filter((o) => !o.ref && o.type !== 'candle' && o.type !== 'number').map(caption))]
  const inds = s.indicators || []
  const mapOps = (f: (o: Operand) => Operand) => {
    const c = (x: Cond): Cond => ({ ...x, lhs: f(x.lhs), rhs: f(x.rhs) })
    const pr = (ps: Pair[]) => ps.map((p) => ({ long: c(p.long), short: c(p.short) }))
    return { entry: pr(s.entry), exit: pr(s.exit) }
  }
  const saveInd = (i: Ind) => {
    const old = indModal && indModal !== 'new' ? indModal.name : null
    const list = old ? inds.map((x) => (x.name === old ? i : x)) : [...inds, i]
    // every condition that uses this indicator follows the new settings (and the new name)
    up({ indicators: list, ...(old ? mapOps((o) => (o.ref === old ? toOperand(i) : o)) : {}) })
    setIndModal(null)
  }
  const delInd = (name: string) => up({ indicators: inds.filter((x) => x.name !== name), ...mapOps((o) => (o.ref === name ? { ...o, ref: undefined } : o)) })
  const condText = (pairs: Pair[], side: 'long' | 'short') => pairs.map((p) => `${p[side].lhs.ref || caption(p[side].lhs)} ${OPS[p[side].op]} ${p[side].rhs.ref || caption(p[side].rhs)}`).join(` ${s.join} `)
  const ts = s.trendStop || TS_OFF
  return (
    <IndCtx.Provider value={inds}>
    <div className="q">
      {indModal && <IndicatorModal init={indModal === 'new' ? null : indModal} names={inds.map((x) => x.name)} interval={s.interval} onSave={saveInd} onClose={() => setIndModal(null)} />}
      <div className="crumbs">HOME <span>›</span> STRATEGIES <span>›</span> <b>{s.name ? s.name.toUpperCase() : 'NEW'}</b></div>
      <div className="bltoggle"><button className="on">Backtest</button><button disabled title="Live trading is not available in AlgoSim">Live</button></div>

      <section className="qcard qtop">
        <div className="qlbl">Backtest Duration
          <DateRange from={from} to={to} onChange={(a, b) => { setFrom(a); setTo(b) }} />
        </div>
        <label>Run Name<input placeholder="Enter Run Name" value={s.name} onChange={(e) => up({ name: e.target.value })} /></label>
        <label>Folder Name<select value={s.folder || 'Default'} onChange={(e) => up({ folder: e.target.value })}>{folders.map((f) => <option key={f}>{f}</option>)}</select></label>
      </section>

      <section className="qcard">
        <div className="qrow qhead">
          <b>Instrument</b>
          <select value={s.index} onChange={(e) => up({ index: e.target.value })}><option value="NIFTY">NIFTY 50 (index)</option><option value="BANKNIFTY">BANKNIFTY (index)</option></select>
          <b className="ml">Strategy</b>
          <select value={s.type} onChange={(e) => e.target.value === 'positional' ? newStrategy(BATMAN as unknown as Strategy) : up({ type: e.target.value as any, ...(e.target.value === 'time' ? { maxTrades: 1 } : {}) })}>
            <option value="indicator">Indicator based (intraday)</option><option value="time">Time based (intraday)</option><option value="positional">Positional – Batman (strikes by delta)</option>
          </select>
          <span className="fill" />
          <label className="qchk"><input type="checkbox" checked={adv} onChange={(e) => setAdv(e.target.checked)} /> Advanced</label>
        </div>

        {isInd && <div className="qsec">
          <h5>Indicators</h5>
          <div className="indrow">
            <b>Current Candle</b>
            <span>Name : <b>Current</b></span>
            <span>Candle Interval : <select value={s.interval} onChange={(e) => up({ interval: e.target.value })}>{INTERVALS.map((v) => <option key={v} value={v}>{v.replace('m', ' Minutes').replace('1h', '1 Hour').replace(/^1 Minutes/, '1 Minute')}</option>)}</select></span>
            <span>Fields : <i className="fld">{s.index}</i></span>
            <span>Chart Type : <select value={s.chart} onChange={(e) => up({ chart: e.target.value })}><option value="candle">Candle</option><option value="heikin">Heikin Ashi</option></select></span>
          </div>
          {inds.map((i) => (
            <div className="indrow" key={i.name}>
              <b>{(IND_TYPES.find(([k]) => k === i.type) || ['', i.type])[1]}</b>
              <span>Name : <b>{i.name}</b></span>
              {i.period != null && <span>Period : <b>{i.period}</b></span>}
              {i.mult != null && <span>Multiplier : <b>{i.mult}</b></span>}
              {i.type === 'pivot' && <span>Level : <b>{i.level}</b></span>}
              {daily(i.type) ? <span>Candle Interval : <b>Daily</b></span> : <span>Candle Interval : <b>{ivLabel(i.interval).replace(/^./, (c) => c.toUpperCase())}</b></span>}
              {i.field != null && i.type !== 'rsi' && <span>Field : <b>{i.field}</b></span>}
              {!daily(i.type) && <span>Chart Type : <b>{i.chart === 'heikin' ? 'Heikin Ashi' : 'Candle'}</b></span>}
              <span className="fill" />
              <button className="ibtn" title="Delete" onClick={() => delInd(i.name)}>🗑</button>
              <button className="qedit" onClick={() => setIndModal(i)}>✎ Edit</button>
            </div>
          ))}
          {used.map((u) => <div className="indrow sub" key={u}><b>{u}</b><span className="muted">used in the conditions below</span></div>)}
          <div className="center"><button className="qbtn" onClick={() => setIndModal('new')}>⊞ Add Indicator</button></div>
          {inds.length > 0 && <p className="muted small center">Use them in Entry / Exit conditions: pick the indicator by its name under “My indicators”.</p>}
        </div>}

        <div className="qsec qfeat">
          <b>Features Enablement :</b>
          {s.type === 'time' && <label className="qchk"><input type="checkbox" checked={!!s.reenter} onChange={(e) => up({ reenter: e.target.checked })} /> Re-Entry <i title="Re-enter after all legs exit, until max transactions per day">ⓘ</i></label>}
          {isInd && <label className="qchk"><input type="checkbox" checked={ts.on} onChange={(e) => up({ trendStop: { ...ts, on: e.target.checked } })} /> Trailing Stop Loss (ATR trend) <i title="Turtle-style index stop: tighter of entry − k×ATR and the N-day low; re-enters next day while the trend holds">ⓘ</i></label>}
          {isInd && <label className="qchk"><input type="checkbox" checked={!!s.confirmSTPivot} onChange={(e) => up({ confirmSTPivot: e.target.checked, confirmCfg: { longLevel: 'R1', shortLevel: 'S1', period: 7, mult: 3, interval: '5m', ...(s.confirmCfg || {}) } })} /> SuperTrend + Pivot confirm <i title="Long only above R1 with SuperTrend up; short only below S1 with SuperTrend down">ⓘ</i></label>}
          <span className="fill" />
          <button className="qmore" onClick={() => setAdv((x) => !x)}>More ▾</button>
        </div>

        <div className="qsec">
          <div className="casetabs"><button className="on">Case 1</button></div>
          <div className="casebox">
            <div className="when entry">
              <span className="wl">Entry When <i title="Long / short entry rule on the index">ⓘ</i></span>
              <span className="wt">{s.type === 'time' ? `At ${s.startTime} every trading day` : s.entry.length ? <><b className="pos">Long:</b> {condText(s.entry, 'long')}<br /><b className="neg">Short:</b> {condText(s.entry, 'short')}</> : 'Is Empty'}</span>
              {isInd && <button className="qedit" onClick={() => setEditEntry((x) => !x)}>✎ {editEntry ? 'Done' : 'Edit'}</button>}
            </div>
            {isInd && editEntry && <div className="wedit"><PairsEdit pairs={s.entry} set={(entry) => up({ entry })} join={s.join} setJoin={(join) => up({ join })} entryWord="Entry" /></div>}
            <div className="when exit">
              <span className="wl">Exit When <i title="Optional exit rule; otherwise SL / TP / square-off">ⓘ</i></span>
              <span className="wt">{isInd && s.useExit && s.exit.length ? <><b className="pos">Long:</b> {condText(s.exit, 'long')}<br /><b className="neg">Short:</b> {condText(s.exit, 'short')}</> : `Is Empty — stop-loss / take-profit / square-off at ${s.squareOff}`}</span>
              {isInd && <button className="qedit" onClick={() => { setEditExit((x) => !x); if (!s.useExit) up({ useExit: true }) }}>✎ {editExit ? 'Done' : 'Edit'}</button>}
            </div>
            {isInd && editExit && <div className="wedit">
              <label className="qchk"><input type="checkbox" checked={s.useExit} onChange={(e) => up({ useExit: e.target.checked })} /> Use exit conditions</label>
              {s.useExit && <PairsEdit pairs={s.exit} set={(exit) => up({ exit })} entryWord="Exit" />}
            </div>}

            <div className="legtbl">
              <table>
                <thead><tr><th>Action</th><th>Segment</th><th>Instrument</th><th>Strike</th><th /><th>{isInd ? 'Option (long / short)' : 'Option'}</th><th>Lot</th><th>Action</th><th>Stop Loss %</th><th>Take Profit %</th><th /></tr></thead>
                <tbody>{s.legs.map((l, i) => {
                  const fut = isInd ? l.optLong === 'FUT' : l.opt === 'FUT'
                  const ot = (k: 'opt' | 'optLong' | 'optShort') => <div className="cepe">{(['CE', 'PE'] as const).map((o) => <button key={o} className={l[k] === o ? 'on' : ''} onClick={() => setLeg(i, { [k]: o } as any)}>{o}</button>)}</div>
                  return (
                    <tr key={i}>
                      <td><span className="legno">Leg {i + 1}</span><select disabled><option>Open</option></select></td>
                      <td><select value={fut ? 'FUT' : 'OPT'} onChange={(e) => setLeg(i, e.target.value === 'FUT' ? { opt: 'FUT', optLong: 'FUT', optShort: 'FUT' } : { opt: 'CE', optLong: 'CE', optShort: 'PE' })}><option value="OPT">Option</option><option value="FUT">Future</option></select></td>
                      <td>{fut ? <select disabled><option>Current Month</option></select> : <select value={l.expiry} onChange={(e) => setLeg(i, { expiry: e.target.value })}><option value="WEEKLY">Current Week</option><option value="NEXT_WEEKLY">Next Week</option><option value="MONTHLY">Monthly</option></select>}</td>
                      <td>{!fut && <select value={l.strike.mode} onChange={(e) => setLeg(i, { strike: { mode: e.target.value, value: e.target.value === 'PREMIUM' ? 100 : 0 } })}><option value="ATM_PT">Spot Based (ATM ± pts)</option><option value="OTM_STEPS">Strikes OTM</option><option value="PREMIUM">Premium ≈ ₹</option></select>}</td>
                      <td>{!fut && (l.strike.mode === 'ATM_PT'
                        ? <select value={l.strike.value} onChange={(e) => setLeg(i, { strike: { ...l.strike, value: +e.target.value } })}>{[-500, -400, -300, -200, -100, 0, 100, 200, 300, 400, 500].map((v) => <option key={v} value={v}>{v === 0 ? 'ATM' : `ATM${v > 0 ? '+' : ''}${v}`}</option>)}</select>
                        : <input className="sm" type="number" value={l.strike.value} onChange={(e) => setLeg(i, { strike: { ...l.strike, value: +e.target.value } })} />)}</td>
                      <td>{fut ? <span className="muted">FUT</span> : isInd ? <div className="lsopt"><span className="pos">L</span>{ot('optLong')}<span className="neg">S</span>{ot('optShort')}</div> : ot('opt')}</td>
                      <td><input className="sm" type="number" min={1} value={l.lots} onChange={(e) => setLeg(i, { lots: Math.max(1, +e.target.value) })} /></td>
                      <td><button className={`bsx ${l.side === 'BUY' ? 'buy' : 'sell'}`} onClick={() => setLeg(i, { side: l.side === 'BUY' ? 'SELL' : 'BUY' })}>{l.side === 'BUY' ? 'Buy' : 'Sell'}</button></td>
                      <td><input className="sm" type="number" min={0} value={l.sl || ''} placeholder="%" onChange={(e) => setLeg(i, { sl: +e.target.value })} /></td>
                      <td><input className="sm" type="number" min={0} value={l.tp || ''} placeholder="%" onChange={(e) => setLeg(i, { tp: +e.target.value })} /></td>
                      <td className="nowrap"><button className="ico" title="Duplicate" onClick={() => up({ legs: [...s.legs, clone(l)] })}>⧉</button><button className="ico del" title="Delete" onClick={() => up({ legs: s.legs.filter((_, j) => j !== i) })}>🗑</button></td>
                    </tr>)
                })}</tbody>
              </table>
            </div>
            {s.index === 'BANKNIFTY' && <p className="muted small">BANKNIFTY has monthly expiries only: “Current Week” = current month, “Next Week” = next month.</p>}
            <div className="right"><button className="qbtn" onClick={() => up({ legs: [...s.legs, newLeg()] })}>⊞ Add Leg</button></div>
          </div>
        </div>

        {adv && isInd && <div className="qsec">
          <h5>Advanced</h5>
          <div className="lgrid">
            <label>Transaction type<div className="seg">
              {[['both', 'Both side'], ['long', 'Only long'], ['short', 'Only short']].map(([k, l]) => <button key={k} className={s.transaction === k ? 'onb' : ''} onClick={() => up({ transaction: k })}>{l}</button>)}
            </div></label>
          </div>
          {s.confirmSTPivot && (() => {
            const cc = { longLevel: 'R1', shortLevel: 'S1', ...(s.confirmCfg || { period: 7, mult: 3, interval: '5m' }) }
            const setC = (p: Partial<typeof cc>) => up({ confirmCfg: { ...cc, ...p } })
            return <div className="lgrid">
              <label>SuperTrend period<input type="number" min={1} value={cc.period} onChange={(e) => setC({ period: Math.max(1, +e.target.value) })} /></label>
              <label>Multiplier<input type="number" min={0.5} step={0.5} value={cc.mult} onChange={(e) => setC({ mult: +e.target.value })} /></label>
              <label>SuperTrend candles<select value={cc.interval} onChange={(e) => setC({ interval: e.target.value })}>{INTERVALS.map((v) => <option key={v} value={v}>{v}</option>)}</select></label>
              <label>Long above<select value={cc.longLevel} onChange={(e) => setC({ longLevel: e.target.value })}>{PIV_LEVELS.map((x) => <option key={x}>{x}</option>)}</select></label>
              <label>Short below<select value={cc.shortLevel} onChange={(e) => setC({ shortLevel: e.target.value })}>{PIV_LEVELS.map((x) => <option key={x}>{x}</option>)}</select></label>
            </div>
          })()}
          {ts.on && (() => {
            const z = s.sizing || SZ_FIXED
            const setT = (p: Partial<typeof ts>) => up({ trendStop: { ...ts, ...p } })
            const setZ = (p: Partial<typeof z>) => up({ sizing: { ...z, ...p } })
            return <>
              <div className="lgrid">
                <label>Stop: ATR multiple<input type="number" step={0.5} min={0.5} value={ts.atrMult} onChange={(e) => setT({ atrMult: +e.target.value })} /></label>
                <label>ATR period (days)<input type="number" min={1} value={ts.atrPeriod} onChange={(e) => setT({ atrPeriod: Math.max(1, +e.target.value) })} /></label>
                <label>Trailing: N-day low/high<input type="number" min={1} value={ts.trailDays} onChange={(e) => setT({ trailDays: Math.max(1, +e.target.value) })} /></label>
                <label>Position size<div className="seg">{([['fixed', 'Fixed lots'], ['risk', '% risk']] as const).map(([k, l]) => <button key={k} className={z.mode === k ? 'onb' : ''} onClick={() => setZ({ mode: k })}>{l}</button>)}</div></label>
                {z.mode === 'risk' && <><label>Capital ₹<input type="number" min={0} step={100000} value={z.capital} onChange={(e) => setZ({ capital: +e.target.value })} /></label>
                  <label>Risk per trade %<input type="number" min={0.1} step={0.5} value={z.riskPct} onChange={(e) => setZ({ riskPct: +e.target.value })} /></label></>}
              </div>
              <label className="qchk"><input type="checkbox" checked={ts.carry} onChange={(e) => setT({ carry: e.target.checked })} /> Re-enter next morning while the index is still beyond the stop</label>
            </>
          })()}
        </div>}

        <div className="qsec qtargets">
          <div>
            <h5>Transaction Targets <i title="Per leg, % of that leg's entry premium (applies to every leg)">ⓘ</i></h5>
            <div className="trow"><span>Stop Loss</span><div className="unit"><b>%</b></div><input type="number" min={0} value={allSame('sl')} placeholder="off" onChange={(e) => setAll('sl', +e.target.value)} /></div>
            <div className="trow"><span>Take Profit</span><div className="unit"><b>%</b></div><input type="number" min={0} value={allSame('tp')} placeholder="off" onChange={(e) => setAll('tp', +e.target.value)} /></div>
          </div>
          <div>
            <h5>Daily Targets <i title="Close everything for the day when the day's P&L reaches this">ⓘ</i></h5>
            <div className="trow"><span>Stop Loss</span><div className="unit"><b>₹</b></div><input type="number" min={0} value={s.dayLoss || ''} placeholder="off" onChange={(e) => up({ dayLoss: +e.target.value })} /></div>
            <div className="trow"><span>Take Profit</span><div className="unit"><b>₹</b></div><input type="number" min={0} value={s.dayProfit || ''} placeholder="off" onChange={(e) => up({ dayProfit: +e.target.value })} /></div>
          </div>
        </div>

        <div className="qsec qexp">
          <h5>Expiry</h5>
          <div className="erow"><span>Trade Type</span><div className="pill2"><button className="on">Intraday</button><button onClick={() => newStrategy(BATMAN as unknown as Strategy)}>Positional</button></div></div>
          <div className="erow"><span>Trade During</span><input type="time" value={s.startTime} onChange={(e) => up({ startTime: e.target.value })} /><span className="tdash">-</span><input type="time" value={s.squareOff} onChange={(e) => up({ squareOff: e.target.value })} /></div>
          {isInd && <div className="erow"><span>No New Trade After</span><input type="time" value={s.noTradeAfter} onChange={(e) => up({ noTradeAfter: e.target.value })} /></div>}
          <div className="erow"><span>Max Transactions Per Day</span><input type="number" min={1} value={s.maxTrades} onChange={(e) => up({ maxTrades: Math.max(1, +e.target.value) })} /></div>
          <div className="erow"><span>Trading Days</span><div className="days">{DAYS.map((d) => <button key={d} className={s.days.includes(d) ? 'on' : ''} onClick={() => up({ days: s.days.includes(d) ? s.days.filter((x) => x !== d) : [...s.days, d] })}>{d}</button>)}</div></div>
        </div>
      </section>

      <div className="qactions">
        {err && <span className="neg">{err}</span>}
        {msg && <span className="pos">{msg}</span>}
        <button className="qsave" onClick={save}>Save</button>
        <button className="qsubmit" disabled={running} onClick={run}>{running ? progress || 'Running…' : 'Submit'}</button>
      </div>
      <p className="muted small qnote">Signals: index 1-min data → {s.interval} candles. Fills: the real contract's price when the signal candle closes. SL/TP checked every minute. Margin = SPAN + exposure (calibrated to Upstox).</p>

      <div className="qres">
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
    </IndCtx.Provider>
  )
}
