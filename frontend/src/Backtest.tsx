import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import DateRange from './DateRange'
import RunReport, { RunPage, useResultView } from './RunReport'
import { inr } from './lib'
import Positional, { BATMAN, BATMAN_DAILY, BATMAN_MONTHLY, type PosStrategy } from './Positional'
import { CATALOG, DEF_BY_ID, SHORTNAME, type IndDef } from './indcat'

// ---------------------------------------------------------------- strategy model
type Operand = { type: string; ref?: string; out?: string; tf?: number; chart?: string; value?: number; field?: string; period?: number; mult?: number; level?: string; [k: string]: any }
// a named indicator from the "Add Indicator" popup; conditions refer to it by name (ref) and pick an output line (out)
export type Ind = { name: string; type: string; interval: string; chart: 'candle' | 'heikin'; [k: string]: any }
type Cond = { lhs: Operand; op: string; rhs: Operand; join?: 'AND' | 'OR' }
type Pair = { long: Cond; short: Cond } // old format (still read)
type Inst = 'CE' | 'PE' | 'FUT'
type Unit = 'pct' | 'rs' | 'pts' | 'spot_pct' | 'spot_pts'
type LegCfg = {
  side: 'BUY' | 'SELL'; lots: number; opt: Inst; optLong?: Inst; optShort?: Inst
  expiry: string; strike: { mode: string; value: number }; sl: number; tp: number
  slType?: Unit; tpType?: Unit; trail?: { x: number; y: number } | null; reType?: '' | 'reentry' | 'reexecute'; reCount?: number
}
type Case = { entry: Cond[]; exit: Cond[]; useExit: boolean; legs: LegCfg[]; moveToCost?: boolean; dir?: 'long' | 'short' }
export type Strategy = {
  name: string; index: string; type: 'indicator' | 'time' | 'positional'; interval: string; chart: string; folder?: string
  startTime: string; squareOff: string; noTradeAfter: string; days: string[]; transaction: string
  join: 'AND' | 'OR'; entry: Pair[]; useExit: boolean; exit: Pair[]; legs: LegCfg[]
  cases?: Case[]; features?: { trail?: boolean; reentry?: boolean; reexecute?: boolean }; reTiming?: 'next' | 'immediate' | 'delay'; reDelay?: number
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
const freshLeg = (): LegCfg => ({ side: 'BUY', lots: 1, opt: 'CE', expiry: 'WEEKLY', strike: { mode: 'OTM_STEPS', value: 0 }, sl: 0, tp: 0, slType: 'pct', tpType: 'pct' })
const newCase = (): Case => ({ entry: [], exit: [], useExit: false, legs: [freshLeg()] })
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
  join: 'AND', entry: [], useExit: false, exit: [], legs: [], cases: [newCase()], maxTrades: 3, dayProfit: 0, dayLoss: 0,
  trendStop: TS_OFF, sizing: SZ_FIXED,
}
// Turtle breakout, adapted to NSE (IST): daily 20-day high breakout, long only, stop = tighter of 2xATR(20) and 10-day low,
// flat at 15:15 every day (MIS) and re-entered at 09:16 next day while NIFTY/BANKNIFTY is still above the stop.
// Traded by BUYING the ATM call of the nearest expiry (a fresh ATM strike is picked at every entry).
const TURTLE: Strategy = {
  ...BLANK, cases: undefined, name: 'Turtle Breakout (20-day high)', interval: '1m', transaction: 'long',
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
const PIV_LEVELS = ['PP', 'R1', 'R2', 'R3', 'S1', 'S2', 'S3', 'PDH', 'PDL', 'PDC']
const OPS: Record<string, string> = { equal: 'Equal To', above: 'Is Above', below: 'Is Below', crosses_above: 'Crosses Above', crosses_below: 'Crosses Below', gte: 'Equal Or Above', lte: 'Equal Or Below' }
const INTERVALS = ['1m', '3m', '5m', '10m', '15m', '30m', '1h']
const DAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI']
const UNITS: [Unit, string][] = [['pct', '%'], ['rs', '₹'], ['pts', 'Pts'], ['spot_pct', 'Spot %'], ['spot_pts', 'Spot Pts']]
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x))

const TF: Record<string, number> = { '1m': 1, '3m': 3, '5m': 5, '10m': 10, '15m': 15, '30m': 30, '1h': 60 }
const ivLabel = (v: string) => (v === '1h' ? '1 hour' : v === '1m' ? '1 minute' : v.replace('m', ' minutes'))
const isDaily = (t: string) => !!DEF_BY_ID[t]?.daily
const toOperand = (i: Ind, out?: string): Operand => {
  const d = DEF_BY_ID[i.type]
  const o: Operand = { type: i.type, ref: i.name }
  for (const p of d?.params || []) o[p.k] = i[p.k] ?? p.def
  if (d?.outs) o.out = out && d.outs.some(([k]) => k === out) ? out : d.outs[0][0]
  if (!isDaily(i.type)) { o.tf = TF[i.interval] || 0; o.chart = i.chart }
  return o
}
const IndCtx = createContext<Ind[]>([])

// old (built-in) operands that conditions written before named indicators may still use
function caption(o: Operand) {
  switch (o.type) {
    case 'candle': return `Current ${o.field || 'close'}`
    case 'number': return `${o.value}`
    case 'supertrend': return `SuperTrend(${o.period}, ${o.mult})`
    case 'pivot': return `Pivot ${o.level}`
    case 'rsi': return `RSI(${o.period})`
    case 'dhigh': return `${o.period}-day high`
    case 'dlow': return `${o.period}-day low`
    case 'time': return 'Time Of Day'
    case 'dow': return 'Day Of Week'
    case 'dte': return 'Days To Expire'
    default: return `${(DEF_BY_ID[o.type]?.label || o.type).split(' (')[0]}${o.period ? `(${o.period})` : ''}`
  }
}
const outLabel = (o: Operand) => { const d = DEF_BY_ID[o.type]; return d?.outs && o.out ? (d.outs.find(([k]) => k === o.out) || ['', o.out])[1] : '' }
const opndText = (o: Operand) => (o.ref ? `${o.ref}${outLabel(o) ? '.' + outLabel(o) : ''}` : caption(o))
const DOW = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']
const hhmm = (v: number) => `${String(Math.floor(v / 100)).padStart(2, '0')}:${String(v % 100).padStart(2, '0')}`
const valText = (o: Operand, other: Operand) => (o.type === 'number' && other.type === 'time' ? hhmm(o.value || 0) : o.type === 'number' && other.type === 'dow' ? DOW[o.value || 0] || String(o.value) : opndText(o))
const condsText = (cs: Cond[]) => cs.map((c, i) => `${i ? ` ${c.join || 'AND'} ` : ''}${valText(c.lhs, c.rhs)} ${OPS[c.op] || c.op} ${valText(c.rhs, c.lhs)}`).join('')

// old long/short pairs + optLong/optShort legs -> case "long" + case "short" (what the engine also does)
function withCases(s: Strategy): Strategy {
  if (s.type === 'positional' || s.cases?.length) return s
  if (s.type === 'time') return { ...s, cases: [{ entry: [], exit: [], useExit: false, legs: s.legs.map((l) => ({ ...l, opt: l.opt || 'CE' })) }] }
  const sides = (['long', 'short'] as const).filter((sd) => s.transaction === 'both' || s.transaction === sd)
  return {
    ...s,
    cases: sides.map((sd) => ({
      dir: sd,
      entry: s.entry.map((p) => ({ ...clone(p[sd]), join: s.join })),
      exit: s.useExit ? s.exit.map((p) => ({ ...clone(p[sd]), join: s.join })) : [], useExit: s.useExit && s.exit.length > 0,
      legs: s.legs.map((l) => {
        const o = (sd === 'long' ? l.optLong : l.optShort) || (sd === 'long' ? 'PE' : 'CE')
        return { ...l, opt: o, ...(o === 'FUT' ? { side: sd === 'long' ? 'BUY' as const : 'SELL' as const } : {}) }
      }),
    })),
  }
}

function IndicatorModal({ init, names, interval, onSave, onClose }: { init: Ind | null; names: string[]; interval: string; onSave: (i: Ind) => void; onClose: () => void }) {
  const [i, setI] = useState<Ind>(init || { name: '', type: '', interval, chart: 'candle' })
  const [q, setQ] = useState(init ? (DEF_BY_ID[init.type]?.label || init.type) : '')
  const [list, setList] = useState(!init)
  const def = DEF_BY_ID[i.type]
  const up = (p: Partial<Ind>) => setI((x) => ({ ...x, ...p }))
  const pickType = (d: IndDef) => {
    const ps: Record<string, any> = {}
    for (const p of d.params) ps[p.k] = p.def
    let nm = i.name
    if (!init && (!nm || names.includes(nm) || CATALOG.some((c) => SHORTNAME(c.id) === nm.replace(/\d+$/, '')))) {
      const base = SHORTNAME(d.id); let k = 1; nm = base
      while (names.includes(nm)) nm = base + ++k
    }
    setI({ name: nm, type: d.id, interval: i.interval, chart: i.chart, ...ps })
    setQ(d.label); setList(false)
  }
  const dup = names.includes(i.name.trim()) && i.name.trim() !== init?.name
  const bad = !def || !i.name.trim() || dup || /\s/.test(i.name.trim())
  const found = CATALOG.filter((d) => d.label.toLowerCase().includes(q.toLowerCase()) || d.id.includes(q.toLowerCase()))
  return (
    <div className="modalbg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="mhead"><h3>{init ? 'Edit Indicator' : 'Add Indicator'}</h3><button className="mclose" onClick={onClose}>✕</button></div>
        <div className="mbody">
          <div className="mcol">
            <label>Indicator Type
              <div className="msearch">
                <span>⌕</span>
                <input value={q} placeholder="Select an option..." onFocus={() => setList(true)} onChange={(e) => { setQ(e.target.value); setList(true) }} />
                {q && <button onClick={() => { setQ(''); setList(true) }}>✕</button>}
                {list && <div className="mlist">{found.length ? found.map((d) => d.off
                  ? <a key={d.label} className="off" title={d.off}>{d.label}<small>{d.off}</small></a>
                  : <a key={d.label} className={i.type === d.id ? 'on' : ''} onMouseDown={() => pickType(d)}>{d.label}</a>) : <span>No match</span>}</div>}
              </div>
            </label>
            {def && !def.daily && <>
              <label>Chart Type
                <div className="mpills">{([['candle', 'Candle'], ['heikin', 'Heikin Ashi']] as const).map(([k, l]) => <button key={k} className={i.chart === k ? 'on' : ''} onClick={() => up({ chart: k })}>{l}</button>)}
                  <button disabled title="The index has no open interest">Open Interest</button><button disabled title="The index has no volume">Volume</button></div>
              </label>
              <label>Candle Interval
                <select value={i.interval} onChange={(e) => up({ interval: e.target.value })}>{INTERVALS.map((v) => <option key={v} value={v}>{ivLabel(v)}</option>)}</select>
              </label>
              {TF[i.interval] < TF[interval] && <p className="mnote">Shorter than the strategy's {ivLabel(interval)} candles, so it is read on {ivLabel(interval)} candles.</p>}
            </>}
            {def?.daily && <p className="mnote">Daily level from completed days only (no look-ahead).</p>}
            {def?.pattern && <p className="mnote">Pattern: value is 1 on a candle that forms it, else 0. Use “Equal To 1” in a condition.</p>}
            {def?.outs && <p className="mnote">Lines: {def.outs.map(([, l]) => l).join(', ')} — pick the line in the Entry / Exit condition.</p>}
          </div>
          <div className="mcol">
            <label>Name
              <div className="mname"><span>✎</span><input value={i.name} onChange={(e) => up({ name: e.target.value.replace(/\s/g, '') })} /></div>
              {dup && <small className="neg">An indicator with this name already exists</small>}
            </label>
            {def?.params.map((p) => (
              <label key={p.k}>{p.label}
                {p.kind === 'field' ? <select value={i[p.k] ?? p.def} onChange={(e) => up({ [p.k]: e.target.value })}>{['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4'].map((f) => <option key={f}>{f}</option>)}</select>
                  : p.kind === 'level' ? <select value={i[p.k] ?? p.def} onChange={(e) => up({ [p.k]: e.target.value })}>{PIV_LEVELS.map((l) => <option key={l}>{l}</option>)}</select>
                    : p.kind === 'time' ? <input type="time" value={i[p.k] ?? p.def} onChange={(e) => up({ [p.k]: e.target.value })} />
                      : <input type="number" min={p.kind === 'int' ? 1 : 0} step={p.kind === 'int' ? 1 : 0.01} value={i[p.k] ?? p.def} onChange={(e) => up({ [p.k]: p.kind === 'int' ? Math.max(1, Math.round(+e.target.value)) : +e.target.value })} />}
              </label>
            ))}
          </div>
        </div>
        <div className="mfoot"><button className="msave" disabled={bad} onClick={() => onSave({ ...i, name: i.name.trim() })}>Save</button></div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- signal (Entry When / Exit When) editor
function OpPick({ v, other, onChange }: { v: Operand; other?: Operand; onChange: (o: Operand) => void }) {
  const mine = useContext(IndCtx)
  const key = v.ref ? `ref:${v.ref}:${v.out || ''}` : v.type === 'candle' ? `cur:${v.field || 'close'}` : ['time', 'dow', 'dte', 'number'].includes(v.type) ? v.type : 'keep'
  const pick = (k: string) => {
    if (k.startsWith('cur:')) return onChange({ type: 'candle', field: k.slice(4) })
    if (k.startsWith('ref:')) { const [, nm, out] = k.split(':'); const m = mine.find((x) => x.name === nm); if (m) onChange(toOperand(m, out)); return }
    if (k === 'number') return onChange({ type: 'number', value: other?.type === 'time' ? 915 : other?.type === 'dow' ? 1 : DEF_BY_ID[other?.type || '']?.pattern ? 1 : 0 })
    if (k !== 'keep') onChange({ type: k })
  }
  return (
    <div className="oppick">
      <select value={key} onChange={(e) => pick(e.target.value)}>
        {key === 'keep' && <option value="keep">{caption(v)}</option>}
        <optgroup label="Current candle">{['close', 'open', 'high', 'low'].map((f) => <option key={f} value={`cur:${f}`}>Current {f[0].toUpperCase() + f.slice(1)}</option>)}</optgroup>
        <optgroup label="Time"><option value="time">Time Of Day</option><option value="dow">Day Of Week</option><option value="dte">Days To Expire</option></optgroup>
        {mine.length > 0 && <optgroup label="My indicators">{mine.flatMap((i) => {
          const d = DEF_BY_ID[i.type]
          return d?.outs ? d.outs.map(([k, l]) => <option key={i.name + k} value={`ref:${i.name}:${k}`}>{i.name}.{l}</option>) : [<option key={i.name} value={`ref:${i.name}:`}>{i.name}</option>]
        })}</optgroup>}
        <optgroup label="Value"><option value="number">Number</option></optgroup>
      </select>
      {v.type === 'number' && (other?.type === 'time'
        ? <input type="time" value={hhmm(v.value || 0)} onChange={(e) => onChange({ ...v, value: +e.target.value.replace(':', '') })} />
        : other?.type === 'dow' ? <select value={v.value} onChange={(e) => onChange({ ...v, value: +e.target.value })}>{DOW.slice(1).map((d, i) => <option key={d} value={i + 1}>{d}</option>)}</select>
          : <input type="number" value={v.value ?? 0} onChange={(e) => onChange({ ...v, value: +e.target.value })} />)}
    </div>
  )
}

function SignalModal({ title, init, onSave, onClose }: { title: string; init: Cond[]; onSave: (c: Cond[]) => void; onClose: () => void }) {
  const mine = useContext(IndCtx)
  const [cs, setCs] = useState<Cond[]>(clone(init))
  const first = mine[0] ? toOperand(mine[0]) : { type: 'number', value: 0 }
  const add = () => setCs([...cs, { lhs: { type: 'candle', field: 'close' }, op: 'crosses_above', rhs: first, join: 'AND' }])
  const set = (i: number, c: Partial<Cond>) => setCs(cs.map((x, j) => (j === i ? { ...x, ...c } : x)))
  return (
    <div className="modalbg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal sig">
        <div className="mhead"><h3>{title}</h3><button className="mclose" onClick={onClose}>✕</button></div>
        <div className="sigbody">
          {!cs.length && <p className="muted small">No condition yet. Add one, e.g. “Current Close Crosses Above ema”.</p>}
          {cs.map((c, i) => (
            <div key={i}>
              {i > 0 && <div className="sigjoin">{(['AND', 'OR'] as const).map((j) => <button key={j} className={(c.join || 'AND') === j ? 'on' : ''} onClick={() => set(i, { join: j })}>{j}</button>)}</div>}
              <div className="sigrow">
                <OpPick v={c.lhs} other={c.rhs} onChange={(lhs) => set(i, { lhs })} />
                <select className="sigop" value={c.op} onChange={(e) => set(i, { op: e.target.value })}>{Object.entries(OPS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
                <OpPick v={c.rhs} other={c.lhs} onChange={(rhs) => set(i, { rhs })} />
                <button className="ico del" title="Remove" onClick={() => setCs(cs.filter((_, j) => j !== i))}>🗑</button>
              </div>
            </div>
          ))}
          <div className="center"><button className="qbtn grey" onClick={add}>Add Condition</button></div>
          {!mine.length && <p className="muted small center">Tip: add indicators first (⊞ Add Indicator) — they appear here under “My indicators”.</p>}
        </div>
        <div className="mfoot sigfoot"><button className="mdel" onClick={() => setCs([])}>Delete</button><button className="msave" onClick={() => onSave(cs)}>Save</button></div>
      </div>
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

// ---------------------------------------------------------------- page
export default function Backtest() {
  const [s, setS] = useState<Strategy>(() => {
    try {
      const nf = localStorage.getItem('algosim.bt.new') // "Create new strategy" in a My Strategies folder
      if (nf != null) { localStorage.removeItem('algosim.bt.open'); localStorage.removeItem('algosim.bt.new'); return { ...clone(BLANK), folder: nf || 'Default' } }
      const want = localStorage.getItem('algosim.bt.open') // a sample strategy opened from the dashboard
      if (want) { localStorage.removeItem('algosim.bt.open'); const t = TEMPLATES.find(([l]) => l === want); if (t) return withCases(clone(t[1])) }
      const d = localStorage.getItem('algosim.bt.draft'); const j = d ? JSON.parse(d) : null
      return withCases(j ? (j.type === 'positional' ? j : { ...clone(DEFAULT), ...j }) : clone(DEFAULT))
    } catch { return withCases(clone(DEFAULT)) }
  })
  const [saved, setSaved] = useState<Strategy[]>([])
  const [from, setFrom] = useState('2026-11-01')
  const [to, setTo] = useState('2026-11-30')
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState('')
  const [prog, setProg] = useState<[number, number]>([0, 0])
  const [showRes, openRes, closeRes] = useResultView()
  const [res, setRes] = useState<{ days: any[]; trades: any[]; warnings: string[] } | null>(null)
  const [err, setErr] = useState('')
  const [open, setOpen] = useState<number | null>(null)
  const up = (p: Partial<Strategy>) => setS((x) => ({ ...x, ...p }))

  useEffect(() => { try { localStorage.setItem('algosim.bt.draft', JSON.stringify(s)) } catch { /* ignore */ } }, [s])
  const [markers, setMarkers] = useState<any[]>([]) // empty folders (kept in the same saved list)
  const [adv, setAdv] = useState(false)
  const [sig, setSig] = useState<'entry' | 'exit' | null>(null)
  const [caseIx, setCaseIx] = useState(0)
  const [more, setMore] = useState(false)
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
    setS(withCases(clone(tpl || BLANK))); setCaseIx(0); setRes(null); setErr(''); setOpen(null)
  }
  const save = async () => {
    if (!s.name.trim()) { setErr('Enter a Run Name to save the strategy'); return }
    setErr('')
    await persist([{ ...s, folder: s.folder || 'Default' }, ...saved.filter((x) => x.name !== s.name)])
    setMsg(`Saved in folder “${s.folder || 'Default'}”`); setTimeout(() => setMsg(''), 3000)
  }

  const run = async () => {
    setErr(''); setRes(null); setOpen(null)
    const cs0 = withCases(s).cases || []
    if (!cs0.length || cs0.some((c) => !c.legs.length)) { setErr('Every case needs at least one leg'); return }
    if (s.type === 'indicator' && cs0.some((c) => !c.entry.length)) { setErr('Every case needs an Entry When condition'); return }
    const payload = { ...s, cases: s.type === 'time' ? [{ ...cs0[0], dir: 'time' }] : cs0 }
    setRunning(true)
    const all = { days: [] as any[], trades: [] as any[], warnings: [] as string[] }
    const chunks = monthChunks(from, to)
    setProg([0, chunks.length]); openRes()
    let state: any = null // open trend + account equity carried from one month to the next
    try {
      for (let i = 0; i < chunks.length; i++) {
        setProgress(`Backtesting ${chunks[i][0].slice(0, 7)} (${i + 1}/${chunks.length})…`)
        const r = await fetch('/api/backtest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ strategy: { ...payload, _state: state }, start: chunks[i][0], end: chunks[i][1] }) })
        const j = await r.json()
        if (!r.ok) throw new Error(j.detail || 'Backtest failed')
        state = j.state || null
        all.days.push(...j.days); all.trades.push(...j.trades); all.warnings.push(...j.warnings)
        setProg([i + 1, chunks.length])
      }
      setRes(all)
    } catch (e: any) { setErr(e.message) } finally { setRunning(false); setProgress('') }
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
  const loadSaved = (x: any) => { setS(x.type === 'positional' ? clone(x) : withCases({ ...clone(BLANK), cases: undefined, ...clone(x) })); setCaseIx(0); setRes(null) }
  if (s.type === 'positional') {
    return <Positional s={s as unknown as PosStrategy} setS={(x) => setS(x as unknown as Strategy)} header={header} save={save}
      saved={saved} loadSaved={loadSaved} removeSaved={(x) => persist(saved.filter((y) => y.name !== x.name))} />
  }

  const isInd = s.type === 'indicator'
  const cases: Case[] = s.cases?.length ? s.cases : (withCases(s).cases || [newCase()])
  const ci = Math.min(caseIx, cases.length - 1)
  const cs = cases[ci]
  const feat = s.features || {}
  const setCases = (list: Case[]) => up({ cases: list })
  const setCase = (p: Partial<Case>) => setCases(cases.map((c, j) => (j === ci ? { ...c, ...p } : c)))
  const setLeg = (i: number, p: Partial<LegCfg>) => setCase({ legs: cs.legs.map((x, j) => (j === i ? { ...x, ...p } : x)) })
  const allLegs = cases.flatMap((c) => c.legs)
  const allSame = (k: 'sl' | 'tp') => (allLegs.length && allLegs.every((l) => l[k] === allLegs[0][k]) ? (allLegs[0][k] || '') : '')
  const allUnit = (k: 'slType' | 'tpType') => (allLegs.every((l) => (l[k] || 'pct') === (allLegs[0]?.[k] || 'pct')) ? allLegs[0]?.[k] || 'pct' : 'pct')
  const setAll = (p: Partial<LegCfg>) => setCases(cases.map((c) => ({ ...c, legs: c.legs.map((l) => ({ ...l, ...p })) })))
  const inds = s.indicators || []
  const mapOps = (f: (o: Operand) => Operand) => {
    const c = (x: Cond): Cond => ({ ...x, lhs: f(x.lhs), rhs: f(x.rhs) })
    return { cases: cases.map((k) => ({ ...k, entry: k.entry.map(c), exit: k.exit.map(c) })) }
  }
  const used = [...new Set(cases.flatMap((c) => [...c.entry, ...(c.useExit ? c.exit : [])]).flatMap((x) => [x.lhs, x.rhs])
    .filter((o) => !o.ref && !['candle', 'number', 'time', 'dow', 'dte'].includes(o.type)).map(caption))]
  const saveInd = (i: Ind) => {
    const old = indModal && indModal !== 'new' ? indModal.name : null
    const list = old ? inds.map((x) => (x.name === old ? i : x)) : [...inds, i]
    // every condition that uses this indicator follows the new settings (and the new name)
    up({ indicators: list, ...(old ? mapOps((o) => (o.ref === old ? toOperand(i, o.out) : o)) : {}) })
    setIndModal(null)
  }
  const delInd = (name: string) => up({ indicators: inds.filter((x) => x.name !== name), ...mapOps((o) => (o.ref === name ? { ...o, ref: undefined } : o)) })
  const ts = s.trendStop || TS_OFF
  const indParams = (i: Ind) => (DEF_BY_ID[i.type]?.params || []).map((p) => <span key={p.k}>{p.label} : <b>{String(i[p.k] ?? p.def)}</b></span>)
  const strikeVal = (m: string) => (m.startsWith('PREMIUM') ? 100 : m.startsWith('DELTA') ? 50 : m === 'STRIKE' ? (s.index === 'NIFTY' ? 24000 : 52000) : 0)
  const unitSel = (v: Unit | undefined, set: (u: Unit) => void) => <select className="unitsel" value={v || 'pct'} onChange={(e) => set(e.target.value as Unit)}>{UNITS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
  if (showRes) {
    return (
      <RunPage name={s.name} folder={s.folder} from={from} to={to} running={running} done={prog[0]} total={prog[1]} err={err} onBack={closeRes}>
        {res && <RunReport name={s.name} index={s.index} from={from} to={to} trades={res.trades} warnings={res.warnings} onEdit={closeRes} />}
      </RunPage>
    )
  }
  return (
    <IndCtx.Provider value={inds}>
    <div className="q">
      {indModal && <IndicatorModal init={indModal === 'new' ? null : indModal} names={inds.map((x) => x.name)} interval={s.interval} onSave={saveInd} onClose={() => setIndModal(null)} />}
      {sig && <SignalModal title={sig === 'entry' ? 'Entry When' : 'Exit When'} init={sig === 'entry' ? cs.entry : cs.exit}
        onSave={(c) => { setCase(sig === 'entry' ? { entry: c } : { exit: c, useExit: c.length > 0 }); setSig(null) }} onClose={() => setSig(null)} />}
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
            <span>Candle Interval : <select value={s.interval} onChange={(e) => up({ interval: e.target.value })}>{INTERVALS.map((v) => <option key={v} value={v}>{ivLabel(v).replace(/^./, (c) => c.toUpperCase())}</option>)}</select></span>
            <span>Fields : <i className="fld">{s.index}</i></span>
            <span>Chart Type : <select value={s.chart} onChange={(e) => up({ chart: e.target.value })}><option value="candle">Candle</option><option value="heikin">Heikin Ashi</option></select></span>
          </div>
          {inds.map((i) => (
            <div className="indrow" key={i.name}>
              <b>{(DEF_BY_ID[i.type]?.label || i.type).split(' (')[0]}</b>
              <span>Name : <b>{i.name}</b></span>
              {indParams(i)}
              {isDaily(i.type) ? <span>Candle Interval : <b>Daily</b></span> : <span>Candle Interval : <b>{ivLabel(i.interval).replace(/^./, (c) => c.toUpperCase())}</b></span>}
              {!isDaily(i.type) && <span>Chart Type : <b>{i.chart === 'heikin' ? 'Heikin Ashi' : 'Candle'}</b></span>}
              <span className="fill" />
              <button className="ibtn" title="Delete" onClick={() => delInd(i.name)}>🗑</button>
              <button className="qedit" onClick={() => setIndModal(i)}>✎ Edit</button>
            </div>
          ))}
          {used.map((u) => <div className="indrow sub" key={u}><b>{u}</b><span className="muted">built into the template's conditions</span></div>)}
          <div className="center"><button className="qbtn" onClick={() => setIndModal('new')}>⊞ Add Indicator</button></div>
        </div>}

        <div className="qsec qfeat">
          <b>Features Enablement :</b>
          <label className="qchk"><input type="checkbox" checked={!!feat.trail} onChange={(e) => up({ features: { ...feat, trail: e.target.checked } })} /> Trailing Stop Loss <i title="Per leg: for every X move in your favour, move the stop loss by Y">ⓘ</i></label>
          <label className="qchk"><input type="checkbox" checked={!!feat.reentry} onChange={(e) => up({ features: { ...feat, reentry: e.target.checked } })} /> Re-Entry <i title="Per leg: after SL / TP, enter the same leg again when price comes back to the original entry price">ⓘ</i></label>
          <label className="qchk"><input type="checkbox" checked={!!feat.reexecute} onChange={(e) => up({ features: { ...feat, reexecute: e.target.checked } })} /> Re-Execute <i title="Per leg: after SL / TP, take the same leg again right away at a freshly picked strike">ⓘ</i></label>
          <span className="fill" />
          <div className="qmorewrap">
            <button className="qmore" onClick={() => setMore((x) => !x)}>More ▾</button>
            {more && <div className="qmenu" onMouseLeave={() => setMore(false)}>
              {s.type === 'time' && <label className="qchk"><input type="checkbox" checked={!!s.reenter} onChange={(e) => up({ reenter: e.target.checked })} /> Re-enter strategy after all legs exit</label>}
              {isInd && <label className="qchk"><input type="checkbox" checked={ts.on} onChange={(e) => { up({ trendStop: { ...ts, on: e.target.checked } }); if (e.target.checked) setAdv(true) }} /> ATR trend stop (Turtle)</label>}
              {isInd && <label className="qchk"><input type="checkbox" checked={!!s.confirmSTPivot} onChange={(e) => { up({ confirmSTPivot: e.target.checked, confirmCfg: { longLevel: 'R1', shortLevel: 'S1', period: 7, mult: 3, interval: '5m', ...(s.confirmCfg || {}) } }); if (e.target.checked) setAdv(true) }} /> SuperTrend + Pivot confirm</label>}
              <label className="qchk"><input type="checkbox" checked={!!cs.moveToCost} onChange={(e) => setCase({ moveToCost: e.target.checked })} /> Move SL to cost (this case)</label>
            </div>}
          </div>
        </div>

        <div className="qsec">
          <div className="casetabs">
            {cases.map((c, j) => <button key={j} className={j === ci ? 'on' : ''} onClick={() => setCaseIx(j)}>Case {j + 1}{c.dir && s.type !== 'time' ? <small className={c.dir === 'long' ? 'pos' : 'neg'}> {c.dir}</small> : null}</button>)}
            {isInd && <>
              <button className="ctool" title="Copy this case" onClick={() => { setCases([...cases, { ...clone(cs), dir: undefined }]); setCaseIx(cases.length) }}>⧉</button>
              {cases.length > 1 && <button className="ctool" title="Delete this case" onClick={() => { setCases(cases.filter((_, j) => j !== ci)); setCaseIx(0) }}>🗑</button>}
              <button className="ctool add" onClick={() => { setCases([...cases, newCase()]); setCaseIx(cases.length) }}>＋ Add Case</button>
            </>}
          </div>
          <div className="casebox">
            <div className="when entry">
              <span className="wl">Entry When <i title="This case's legs open when these conditions are true at a candle close">ⓘ</i></span>
              <span className="wt">{s.type === 'time' ? `At ${s.startTime} every trading day` : cs.entry.length ? condsText(cs.entry) : 'Is Empty'}</span>
              {isInd && <button className="qedit" onClick={() => setSig('entry')}>✎ Edit</button>}
            </div>
            <div className="when exit">
              <span className="wl">Exit When <i title="Optional; otherwise legs close on SL / TP / another case's signal / square-off">ⓘ</i></span>
              <span className="wt">{isInd && cs.useExit && cs.exit.length ? condsText(cs.exit) : `Is Empty — stop-loss / take-profit / square-off at ${s.squareOff}`}</span>
              {isInd && <button className="qedit" onClick={() => setSig('exit')}>✎ Edit</button>}
            </div>

            <div className="legtbl">
              <table>
                <thead><tr><th>Action</th><th>Segment</th><th>Instrument</th><th>Strike</th><th /><th>Type</th><th>Lot</th><th>Buy/Sell</th><th>Stop Loss</th><th>Take Profit</th>
                  {feat.trail && <th>Trailing SL (X / Y)</th>}{(feat.reentry || feat.reexecute) && <th>Re-Entry / Re-Execute</th>}<th /></tr></thead>
                <tbody>{cs.legs.map((l, i) => {
                  const fut = l.opt === 'FUT'
                  const m = l.strike.mode
                  return (
                    <tr key={i}>
                      <td><span className="legno">Leg {i + 1}</span><select disabled><option>Open</option></select></td>
                      <td><select value={fut ? 'FUT' : 'OPT'} onChange={(e) => setLeg(i, e.target.value === 'FUT' ? { opt: 'FUT' } : { opt: 'CE' })}><option value="OPT">Option</option><option value="FUT">Future</option></select></td>
                      <td>{fut ? <select disabled><option>Current Month</option></select> : <select value={l.expiry} onChange={(e) => setLeg(i, { expiry: e.target.value })}><option value="WEEKLY">Current Week</option><option value="NEXT_WEEKLY">Next Week</option><option value="MONTHLY">Current Month</option><option value="NEXT_MONTHLY">Next Month</option></select>}</td>
                      <td>{!fut && <select value={m} onChange={(e) => setLeg(i, { strike: { mode: e.target.value, value: strikeVal(e.target.value) } })}>
                        <option value="OTM_STEPS">Spot Based</option><option value="ATM_PT">ATM ± Points</option><option value="STRIKE">Strike Price</option>
                        <option value="PREMIUM">Premium Near</option><option value="PREMIUM_GT">Premium Greater Than</option><option value="PREMIUM_LT">Premium Less Than</option>
                        <option value="DELTA">Delta Near</option><option value="DELTA_GT">Delta Greater Than</option><option value="DELTA_LT">Delta Less Than</option>
                      </select>}</td>
                      <td>{!fut && (m === 'OTM_STEPS'
                        ? <select value={l.strike.value} onChange={(e) => setLeg(i, { strike: { ...l.strike, value: +e.target.value } })}>{Array.from({ length: 21 }, (_, k) => k - 10).map((v) => <option key={v} value={v}>{v === 0 ? 'ATM' : v < 0 ? `ITM ${-v}` : `OTM ${v}`}</option>)}</select>
                        : m === 'ATM_PT'
                          ? <select value={l.strike.value} onChange={(e) => setLeg(i, { strike: { ...l.strike, value: +e.target.value } })}>{[-1000, -500, -400, -300, -200, -100, 0, 100, 200, 300, 400, 500, 1000].map((v) => <option key={v} value={v}>{v === 0 ? 'ATM' : `ATM${v > 0 ? '+' : ''}${v}`}</option>)}</select>
                          : <input className="sm" type="number" min={0} title={m.startsWith('DELTA') ? 'Delta 0 – 100' : m.startsWith('PREMIUM') ? 'Premium ₹' : 'Strike'} value={l.strike.value} onChange={(e) => setLeg(i, { strike: { ...l.strike, value: +e.target.value } })} />)}</td>
                      <td>{fut ? <span className="muted">FUT</span> : <div className="cepe">{(['CE', 'PE'] as const).map((o) => <button key={o} className={l.opt === o ? 'on' : ''} onClick={() => setLeg(i, { opt: o })}>{o}</button>)}</div>}</td>
                      <td><input className="sm" type="number" min={1} value={l.lots} onChange={(e) => setLeg(i, { lots: Math.max(1, +e.target.value) })} /></td>
                      <td><button className={`bsx ${l.side === 'BUY' ? 'buy' : 'sell'}`} onClick={() => setLeg(i, { side: l.side === 'BUY' ? 'SELL' : 'BUY' })}>{l.side === 'BUY' ? 'Buy' : 'Sell'}</button></td>
                      <td><div className="vu">{unitSel(l.slType, (u) => setLeg(i, { slType: u }))}<input className="sm" type="number" min={0} value={l.sl || ''} placeholder="off" onChange={(e) => setLeg(i, { sl: +e.target.value })} /></div></td>
                      <td><div className="vu">{unitSel(l.tpType, (u) => setLeg(i, { tpType: u }))}<input className="sm" type="number" min={0} value={l.tp || ''} placeholder="off" onChange={(e) => setLeg(i, { tp: +e.target.value })} /></div></td>
                      {feat.trail && <td><div className="vu"><input className="sm" type="number" min={0} placeholder="X" value={l.trail?.x || ''} onChange={(e) => setLeg(i, { trail: { x: +e.target.value, y: l.trail?.y || 0 } })} /><input className="sm" type="number" min={0} placeholder="Y" value={l.trail?.y || ''} onChange={(e) => setLeg(i, { trail: { x: l.trail?.x || 0, y: +e.target.value } })} /></div></td>}
                      {(feat.reentry || feat.reexecute) && <td><div className="vu">
                        <select value={l.reType || ''} onChange={(e) => setLeg(i, { reType: e.target.value as any, reCount: e.target.value ? l.reCount || 1 : 0 })}>
                          <option value="">Off</option>{feat.reentry && <option value="reentry">Re-Entry</option>}{feat.reexecute && <option value="reexecute">Re-Execute</option>}
                        </select>
                        {l.reType && <select value={l.reCount || 1} onChange={(e) => setLeg(i, { reCount: +e.target.value })}>{[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}×</option>)}</select>}
                      </div></td>}
                      <td className="nowrap"><button className="ico" title="Copy leg" onClick={() => setCase({ legs: [...cs.legs, clone(l)] })}>⧉</button><button className="ico del" title="Delete" onClick={() => setCase({ legs: cs.legs.filter((_, j) => j !== i) })}>🗑</button></td>
                    </tr>)
                })}</tbody>
              </table>
            </div>
            {feat.trail && <p className="muted small">Trailing SL: for every X (in the SL unit) the leg moves in your favour, the stop loss moves Y.</p>}
            {s.index === 'BANKNIFTY' && <p className="muted small">BANKNIFTY has monthly expiries only since Nov 2024: “Current Week” = current month there.</p>}
            <div className="legfoot">
              <label className="qchk"><input type="checkbox" checked={!!cs.moveToCost} onChange={(e) => setCase({ moveToCost: e.target.checked })} /> Move to Cost <i title="When one leg hits its stop loss, move the other legs' stop loss to their entry price">ⓘ</i></label>
              <span className="fill" />
              <button className="qbtn" onClick={() => setCase({ legs: [...cs.legs, freshLeg()] })}>⊞ Add Leg</button>
            </div>
          </div>
        </div>

        {adv && <div className="qsec">
          <h5>Advanced Options</h5>
          <div className="lgrid">
            <label>Re-Entry / Re-Execute timing<div className="seg">
              {([['next', 'Next Minute Start'], ['immediate', 'Immediate'], ['delay', 'Delay By']] as const).map(([k, l]) => <button key={k} className={(s.reTiming || 'next') === k ? 'onb' : ''} onClick={() => up({ reTiming: k })}>{l}</button>)}
            </div></label>
            {s.reTiming === 'delay' && <label>Delay (minutes)<input type="number" min={1} value={s.reDelay || 1} onChange={(e) => up({ reDelay: Math.max(1, +e.target.value) })} /></label>}
          </div>
          {s.confirmSTPivot && isInd && (() => {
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
          {ts.on && isInd && (() => {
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
            <h5>Transaction Targets <i title="Sets this stop loss / take profit on every leg of every case">ⓘ</i></h5>
            <div className="trow"><span>Stop Loss</span>{unitSel(allUnit('slType'), (u) => setAll({ slType: u }))}<input type="number" min={0} value={allSame('sl')} placeholder="off" onChange={(e) => setAll({ sl: +e.target.value })} /></div>
            <div className="trow"><span>Take Profit</span>{unitSel(allUnit('tpType'), (u) => setAll({ tpType: u }))}<input type="number" min={0} value={allSame('tp')} placeholder="off" onChange={(e) => setAll({ tp: +e.target.value })} /></div>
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
      <p className="muted small qnote">Signals: index 1-min data → {s.interval} candles (each indicator can use its own interval). Fills: the real contract's price when the signal candle closes. SL/TP checked every minute. Margin = SPAN + exposure (calibrated to Upstox).</p>

    </div>
    </IndCtx.Provider>
  )
}
