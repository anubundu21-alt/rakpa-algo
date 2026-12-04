import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react'
import { EChart } from './charts'
import { inr } from './lib'

// Backtest run report (QuantMan-style): summary cards, slippage + filters, P&L curve, stats,
// transaction analytics (hit/miss, profit/loss by instrument / type / weekday / year, month heatmap) and the order table.
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const rs = (v: number) => `${v < 0 ? '- ' : ''}₹ ${inr(Math.abs(v), 2).replace(/\.00$/, '')}`
const ord = (n: number) => n + (n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th')
const longDate = (s: string) => { const [y, m, d] = s.split('-').map(Number); return `${MON[m - 1]} ${ord(d)} ${y}` }
const upDate = (s: string) => { const [y, m, d] = s.split('-'); return `${d} ${MON[+m - 1].toUpperCase()} ${y}` }
const dayOf = (s: string) => new Date(s + 'T00:00:00').getDay()

function tradeType(t: any) {
  const ls: any[] = t.legs || []
  if (ls.length >= 4 && t.side === 'positional') return 'Batman Spread'
  const one = (l: any) => `${l.opt === 'FUT' ? 'Future' : l.opt === 'PE' ? 'Put Option' : 'Call Option'} ${l.side === 'SELL' ? 'Short' : 'Long'}`
  return [...new Set(ls.map(one))].join(' + ') || '—'
}
const legText = (l: any) => `${l.side} ${l.qty} × ${l.opt === 'FUT' ? 'FUT' : `${l.strike} ${l.opt}`}`
const dteOf = (t: any) => t.dte ?? (t.legs?.[0]?.expiry ? Math.round((new Date(t.legs[0].expiry).getTime() - new Date(t.date).getTime()) / 864e5) : 0)

type Row = { id: number; t: any; entry: string; exit: string; pnl: number; cum: number; type: string; wd: number; dte: number }

function Bar2({ a, b, ca, cb, la, lb }: { a: number; b: number; ca: string; cb: string; la: string; lb: string }) {
  const tot = a + b || 1
  return (
    <div className="rbar">
      <div className="rbl"><b>{la}</b><b>{lb}</b></div>
      <div className="rbt"><span style={{ width: `${(100 * a) / tot}%`, background: ca }} /><span style={{ width: `${(100 * b) / tot}%`, background: cb }} /></div>
    </div>
  )
}
function Group({ title, rows }: { title: string; rows: [string, Row[]][] }) {
  return (
    <div className="rgroup">
      <h5>{title}</h5>
      {rows.map(([k, xs]) => {
        const hit = xs.filter((r) => r.pnl > 0).length, gp = xs.filter((r) => r.pnl > 0).reduce((a, r) => a + r.pnl, 0)
        const gl = -xs.filter((r) => r.pnl < 0).reduce((a, r) => a + r.pnl, 0)
        return (
          <div className="rgrow" key={k}>
            <span className="rgk">{k}</span>
            <Bar2 a={hit} b={xs.length - hit} ca="#26a69a" cb="#f2b01e" la={`Hit ${hit}`} lb={`Miss ${xs.length - hit}`} />
            <Bar2 a={gp} b={gl} ca="#16a34a" cb="#c81e1e" la={rs(gp)} lb={gl ? rs(-gl) : '₹ 0'} />
          </div>
        )
      })}
    </div>
  )
}

export default function RunReport({ name, index, from, to, trades, warnings = [], detail, onEdit }: {
  name: string; index: string; from: string; to: string; trades: any[]; warnings?: string[]
  detail?: (t: any) => ReactNode; onEdit?: () => void
}) {
  const [slipMode, setSlipMode] = useState<'%' | '₹'>('%')
  const [slipIn, setSlipIn] = useState('')
  const [slip, setSlip] = useState(0)
  const [panel, setPanel] = useState<'' | 'wd' | 'dte'>('')
  const [wds, setWds] = useState<number[]>([])
  const [dtes, setDtes] = useState<number[]>([])
  const [legQ, setLegQ] = useState('')
  const [per, setPer] = useState(10)
  const [page, setPage] = useState(0)
  const [open, setOpen] = useState<number | null>(null)

  // slippage: % of each fill price, or ₹ (points) per unit on each fill – entry and exit of every leg
  const cost = (t: any) => (t.legs || []).reduce((a: number, l: any) => a + l.qty * (slipMode === '%' ? (slip / 100) * (Math.abs(l.entry) + Math.abs(l.exit)) : 2 * slip), 0)
  const all: Row[] = useMemo(() => {
    const xs = [...trades].sort((a, b) => `${a.date} ${a.entryTime}`.localeCompare(`${b.date} ${b.entryTime}`))
    let cum = 0
    return xs.map((t, i) => {
      const pnl = +(t.pnl - (slip ? cost(t) : 0)).toFixed(2)
      cum += pnl
      return { id: i + 1, t, entry: `${t.date} ${t.entryTime}`, exit: `${t.exitDate || t.date} ${t.exitTime}`, pnl, cum: +cum.toFixed(2), type: tradeType(t), wd: dayOf(t.date), dte: dteOf(t) }
    })
  }, [trades, slip, slipMode]) // eslint-disable-line react-hooks/exhaustive-deps
  const dteList = useMemo(() => [...new Set(all.map((r) => r.dte))].sort((a, b) => a - b), [all])
  const rows = useMemo(() => {
    const q = legQ.trim().toLowerCase()
    const xs = all.filter((r) => (!wds.length || wds.includes(r.wd)) && (!dtes.length || dtes.includes(r.dte))
      && (!q || (r.t.legs || []).some((l: any) => legText(l).toLowerCase().includes(q)) || r.type.toLowerCase().includes(q)))
    let cum = 0
    return xs.map((r) => { cum += r.pnl; return { ...r, cum: +cum.toFixed(2) } })
  }, [all, wds, dtes, legQ])

  const s = useMemo(() => {
    const p = rows.map((r) => r.pnl), wins = p.filter((x) => x > 0), loss = p.filter((x) => x <= 0)
    let peak = 0, peakAt = from, mdd = 0, ddDays = 0, ws = 0, ls = 0, cw = 0, cl = 0
    for (const r of rows) {
      const d = r.exit.slice(0, 10)
      if (r.cum >= peak) { peak = r.cum; peakAt = d } else {
        mdd = Math.max(mdd, peak - r.cum)
        ddDays = Math.max(ddDays, Math.round((new Date(d).getTime() - new Date(peakAt).getTime()) / 864e5))
      }
      if (r.pnl > 0) { cw++; cl = 0 } else { cl++; cw = 0 }
      ws = Math.max(ws, cw); ls = Math.max(ls, cl)
    }
    const margins = rows.map((r) => r.t.margin || 0).filter(Boolean)
    const avgM = margins.length ? margins.reduce((a, b) => a + b, 0) / margins.length : 0
    const avgLoss = loss.length ? loss.reduce((a, b) => a + b, 0) / loss.length : 0
    return {
      total: p.reduce((a, b) => a + b, 0), wins: wins.length, losses: loss.length,
      winPct: p.length ? (100 * wins.length) / p.length : 0,
      avgWin: wins.length ? wins.reduce((a, b) => a + b, 0) / wins.length : 0, avgLoss,
      maxP: p.length ? Math.max(0, ...p) : 0, maxL: p.length ? Math.min(0, ...p) : 0,
      mdd, ddDays, ws, ls, maxM: margins.length ? Math.max(...margins) : 0,
      risk: avgM ? (100 * Math.abs(avgLoss)) / avgM : 0,
    }
  }, [rows, from])
  const openN = trades.filter((t) => t.open).length

  const chart = useMemo(() => {
    const pts: [number, number][] = [[new Date(from + 'T09:15:00+05:30').getTime(), 0]]
    for (const r of rows) pts.push([new Date(r.exit.replace(' ', 'T') + ':00+05:30').getTime(), r.cum])
    const pos: any[] = [], neg: any[] = []
    for (let i = 0; i < pts.length; i++) {
      const [x, y] = pts[i]
      if (i > 0) {
        const [x0, y0] = pts[i - 1]
        if ((y0 > 0 && y < 0) || (y0 < 0 && y > 0)) { const xc = x0 + ((0 - y0) * (x - x0)) / (y - y0); pos.push([xc, 0]); neg.push([xc, 0]) }
      }
      pos.push([x, y >= 0 ? y : null]); neg.push([x, y <= 0 ? y : null])
    }
    const line = (data: any[], c: string) => ({ type: 'line', data, showSymbol: false, connectNulls: false, lineStyle: { width: 1.6, color: c }, itemStyle: { color: c }, areaStyle: { color: c, opacity: 0.15 } })
    return {
      animation: false, grid: { left: 64, right: 20, top: 16, bottom: 30 },
      tooltip: { trigger: 'axis', formatter: (ps: any[]) => { const p = ps.find((q) => q.value[1] != null); return p ? `${new Date(p.value[0]).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}<br/><b>${rs(p.value[1])}</b>` : '' } },
      xAxis: { type: 'time', splitLine: { show: false }, axisLabel: { fontSize: 10 } },
      yAxis: { type: 'value', splitLine: { show: false }, axisLabel: { formatter: (v: number) => inr(v, 0), fontSize: 10 } },
      series: [{ ...line(pos, '#16a34a'), markLine: { symbol: 'none', silent: true, data: [{ yAxis: 0 }], lineStyle: { color: '#475569', type: 'solid' }, label: { show: false } } }, line(neg, '#dc2626')],
    }
  }, [rows, from])

  const by = (f: (r: Row) => string, order?: string[]) => {
    const m = new Map<string, Row[]>()
    for (const r of rows) { const k = f(r); m.set(k, [...(m.get(k) || []), r]) }
    const ks = [...m.keys()]
    if (order) ks.sort((a, b) => order.indexOf(a) - order.indexOf(b)); else ks.sort()
    return ks.map((k) => [k, m.get(k)!] as [string, Row[]])
  }
  const heat = useMemo(() => {
    const m: Record<string, number> = {}
    for (const r of rows) { const k = r.exit.slice(0, 7); m[k] = (m[k] || 0) + r.pnl }
    const years = [...new Set(rows.map((r) => r.exit.slice(0, 4)))].sort()
    const mx = Math.max(1, ...Object.values(m).map(Math.abs))
    return { m, years, mx }
  }, [rows])

  const csv = () => {
    const out = [['T.Id', 'Instrument', 'Type', 'Entry', 'Exit', 'Leg', 'Leg entry', 'Leg exit', 'Leg P&L', 'Trade P&L', 'Cumulative P&L', 'Exit reason']]
    for (const r of rows) for (const l of r.t.legs || []) out.push([r.id, index, r.type, r.entry, r.exit, `${legText(l)} ${l.expiry || ''}`, l.entry, l.exit, l.pnl, r.pnl, r.cum, `"${String(r.t.exitReason || '').replace(/"/g, "'")}"`] as any)
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([out.map((x) => x.join(',')).join('\n')], { type: 'text/csv' }))
    a.download = `${(name || 'backtest').replace(/\W+/g, '_')}_${from}_${to}.csv`; a.click()
  }

  const desc = [...rows].reverse()
  const pages = Math.max(1, Math.ceil(desc.length / per))
  const pg = Math.min(page, pages - 1)
  const shown = desc.slice(pg * per, pg * per + per)
  const pageBtns = (() => {
    const n = Math.min(pages, 9); let s0 = Math.max(0, Math.min(pg - 4, pages - n))
    return Array.from({ length: n }, () => s0++)
  })()
  const toggle = (xs: number[], set: (v: number[]) => void, v: number) => set(xs.includes(v) ? xs.filter((x) => x !== v) : [...xs, v])

  return (
    <div className="rr">
      <div className="rrhead">
        <h3>{name || 'Untitled strategy'} {onEdit && <button className="rpen" title="Edit strategy" onClick={onEdit}>✎</button>}</h3>
        <div className="rrbtns">
          {onEdit && <button onClick={onEdit}>Copy and Edit</button>}
          <button onClick={csv}>Download CSV</button>
        </div>
      </div>

      <div className="rcards">
        <div className="rcard"><span className={`rico ${s.total >= 0 ? 'g' : 'r'}`}>₹</span><div><label>{s.total >= 0 ? 'Profit' : 'Loss'}</label><b className={s.total >= 0 ? 'pos' : 'neg'}>{rs(s.total)}</b></div></div>
        <div className="rcard"><span className="rico">⟲</span><div><label>Run Type</label><b>Historic</b></div></div>
        <div className="rcard"><span className="rico">▦</span><div className="rft"><div><label>From</label><b>{longDate(from)}</b></div><div><label>To</label><b>{longDate(to)}</b></div></div></div>
        <div className="rcard"><span className="rico g">✓</span><div><label>Status</label><b className="pos">Completed</b>{openN > 0 && <small className="muted">{openN} trade{openN > 1 ? 's' : ''} still open</small>}</div></div>
      </div>

      <div className="rtools">
        <span className="rchip">ⓘ {rows.length} of {all.length} transactions</span>
        <div className="rslip">
          <span>Slippage</span>
          <div className="rseg">{(['%', '₹'] as const).map((m) => <button key={m} className={slipMode === m ? 'on' : ''} onClick={() => setSlipMode(m)}>{m}</button>)}</div>
          <input type="number" min={0} step={slipMode === '%' ? 0.1 : 0.5} placeholder={slipMode === '%' ? '% of each fill' : '₹ per unit per fill'} value={slipIn} onChange={(e) => setSlipIn(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && setSlip(Math.max(0, +slipIn || 0))} />
          <button onClick={() => setSlip(Math.max(0, +slipIn || 0))}>Go</button>
        </div>
        <div className="rinst">Instruments <span className="rseg"><button className="on">{index}</button><button className="on dark">All</button></span></div>
      </div>
      <div className="rfilter">
        <div>
          <label>Filter by</label>
          <div className="rfbtns">
            <button className={panel === 'wd' || wds.length ? 'on' : ''} onClick={() => setPanel(panel === 'wd' ? '' : 'wd')}>WeekDays{wds.length ? ` (${wds.length})` : ''}</button>
            <button className={panel === 'dte' || dtes.length ? 'on' : ''} onClick={() => setPanel(panel === 'dte' ? '' : 'dte')}>DTE{dtes.length ? ` (${dtes.length})` : ''}</button>
            {(wds.length > 0 || dtes.length > 0) && <button className="rclear" onClick={() => { setWds([]); setDtes([]) }}>Clear</button>}
          </div>
        </div>
        <input className="rlegq" placeholder="Filter Legs... (e.g. PE, SELL, 24000)" value={legQ} onChange={(e) => { setLegQ(e.target.value); setPage(0) }} />
      </div>
      {panel === 'wd' && <div className="rpanel">{[1, 2, 3, 4, 5].map((d) => <button key={d} className={wds.includes(d) ? 'on' : ''} onClick={() => { toggle(wds, setWds, d); setPage(0) }}>{WD[d]}</button>)}</div>}
      {panel === 'dte' && <div className="rpanel">{dteList.map((d) => <button key={d} className={dtes.includes(d) ? 'on' : ''} onClick={() => { toggle(dtes, setDtes, d); setPage(0) }}>{d} DTE</button>)}</div>}

      <section className="rsec">
        <h4>Run Summary</h4>
        <div className="rchart">{rows.length ? <EChart option={chart} /> : <p className="muted pad">No transactions for this filter.</p>}</div>
        <div className="rstats">
          <div><label>Winning Probability</label><b className={s.winPct >= 50 ? 'pos' : 'neg'}>{s.winPct.toFixed(1)}</b></div>
          <div><label>Win Loss Ratio</label><b>{s.wins}:{s.losses}</b></div>
          <div><label>Risk Per Trade</label><b className="neg">{s.risk.toFixed(2)} %</b><small className="muted">avg loss ÷ avg margin</small></div>
          <div className="two"><div><label>Max Drawdown</label><b>{inr(s.mdd, 2)}</b></div><div><label>Drawdown Days</label><b>{s.ddDays}</b></div></div>
          <div className="two"><div><label>AVG Profit</label><b className="pos">{rs(s.avgWin)}</b></div><div><label>Avg Loss</label><b className="neg">{rs(s.avgLoss)}</b></div></div>
          <div className="two"><div><label>Win Streak</label><b>{s.ws}</b></div><div><label>Loss Streak</label><b>{s.ls}</b></div></div>
          <div className="two"><div><label>MAX Profit</label><b className="pos">{rs(s.maxP)}</b></div><div><label>Max Loss</label><b className="neg">{rs(s.maxL)}</b></div></div>
          <div className="two"><div><label>Max Margin</label><b>{rs(s.maxM)}</b></div><div><label>Return</label><b className={s.total >= 0 ? 'pos' : 'neg'}>{s.maxM ? ((100 * s.total) / s.maxM).toFixed(1) : '0'} %</b></div></div>
        </div>
      </section>

      <section className="rsec">
        <h4>Transactions Analytics</h4>
        <div className="rlegend"><span><i style={{ background: '#26a69a' }} />HIT</span><span><i style={{ background: '#f2b01e' }} />MISS</span><span><i style={{ background: '#16a34a' }} />PROFIT</span><span><i style={{ background: '#c81e1e' }} />LOSS</span></div>
        <Group title="Instruments" rows={rows.length ? [[index, rows]] : []} />
        <div className="rgrid2">
          <Group title="Trade Type" rows={by((r) => r.type)} />
          <Group title="Day Of Week" rows={by((r) => WD[r.wd], WD)} />
          <Group title="Year" rows={by((r) => r.exit.slice(0, 4))} />
          <div className="rgroup">
            <h5>Profit Loss</h5>
            <div className="rheat">
              {heat.years.map((y) => (
                <Fragment key={y}>
                  <span className="rhy">{y}</span>
                  {MON.map((m, i) => {
                    const k = `${y}-${String(i + 1).padStart(2, '0')}`, v = heat.m[k]
                    const a = v == null ? 0 : 0.15 + 0.85 * Math.min(1, Math.abs(v) / heat.mx)
                    return <span key={m} className="rhc" title={v == null ? `${m} ${y}: no trades` : `${m} ${y}: ${rs(v)}`}
                      style={{ background: v == null ? '#f1f3f5' : v >= 0 ? `rgba(22,163,74,${a})` : `rgba(220,38,38,${a})` }} />
                  })}
                </Fragment>
              ))}
              <span />{MON.map((m) => <span key={m} className="rhm">{m}</span>)}
            </div>
          </div>
        </div>
      </section>

      <section className="rsec">
        <h4>Transaction order details</h4>
        <div className="rtblbar">
          <span className="rchip blue">{rows.length} Transactions</span>
          <button className="rdl" onClick={csv}>Download CSV</button>
          <span>Show <select value={per} onChange={(e) => { setPer(+e.target.value); setPage(0) }}>{[10, 25, 50, 100].map((n) => <option key={n}>{n}</option>)}</select> orders</span>
        </div>
        <table className="rtbl">
          <thead><tr><th>Case</th><th>T.Id</th><th>Instrument</th><th>Entry</th><th>Exit</th><th className="r">Profit</th><th className="r">Cumulative Profit</th><th>Chart</th></tr></thead>
          <tbody>{shown.map((r) => (
            <Fragment key={r.id}>
              <tr className={open === r.id ? 'open' : ''} onClick={() => setOpen(open === r.id ? null : r.id)}>
                <td><span className="rexp">{open === r.id ? '▴' : '▾'}</span> 1</td>
                <td>{r.id}</td>
                <td><b>{index}</b><small className="muted"><br />{r.type}</small></td>
                <td className="it">{upDate(r.entry.slice(0, 10))} {r.entry.slice(11)}</td>
                <td className="it">{upDate(r.exit.slice(0, 10))} {r.exit.slice(11)}<small className="muted"><br />{r.t.exitReason}</small></td>
                <td className={`r ${r.pnl >= 0 ? 'pos' : 'neg'}`}>{rs(r.pnl)}</td>
                <td className={`r ${r.cum >= 0 ? 'pos' : 'neg'}`}>{rs(r.cum)}</td>
                <td><button className="rview" title="Show legs / chart">📈</button></td>
              </tr>
              {open === r.id && <tr className="rdetail"><td colSpan={8}>
                {detail ? detail(r.t) : (r.t.legs || []).map((l: any, j: number) => (
                  <div key={j}>{legText(l)} {l.expiry ? `(${l.expiry})` : ''} · entry {l.entry} → exit {l.exit}{l.exitTime ? ` at ${l.exitTime}` : ''}{l.exitReason ? ` (${l.exitReason})` : ''} · <b className={l.pnl >= 0 ? 'pos' : 'neg'}>{inr(l.pnl, 2)}</b></div>
                ))}
                {!detail && r.t.entryReason && <div className="muted">Entry reason: {r.t.entryReason}</div>}
                {slip > 0 && <div className="muted">After slippage: {rs(r.pnl)} (before: {rs(r.t.pnl)})</div>}
              </td></tr>}
            </Fragment>
          ))}</tbody>
        </table>
        <div className="rpager">
          <span className="muted">Showing {desc.length ? pg * per + 1 : 0} to {Math.min(desc.length, pg * per + per)} of {desc.length} entries</span>
          <div>
            <button disabled={pg === 0} onClick={() => setPage(pg - 1)}>‹</button>
            {pageBtns.map((i) => <button key={i} className={i === pg ? 'on' : ''} onClick={() => setPage(i)}>{i + 1}</button>)}
            <button disabled={pg >= pages - 1} onClick={() => setPage(pg + 1)}>›</button>
          </div>
        </div>
        {warnings.length > 0 && <details className="warn"><summary>{warnings.length} notes (skipped entries / missing data)</summary>{warnings.map((w, i) => <div key={i}>{w}</div>)}</details>}
      </section>
    </div>
  )
}

// Submit opens the result as its own page (browser Back returns to the strategy).
export function useResultView(): [boolean, () => void, () => void] {
  const [on, setOn] = useState(false)
  useEffect(() => {
    const h = () => setOn(!!history.state?.runResult)
    window.addEventListener('popstate', h)
    return () => window.removeEventListener('popstate', h)
  }, [])
  const open = () => { if (!history.state?.runResult) history.pushState({ runResult: 1 }, '', location.href); setOn(true); window.scrollTo(0, 0) }
  const close = () => { if (history.state?.runResult) history.back(); else setOn(false); window.scrollTo(0, 0) }
  return [on, open, close]
}

export function RunPage({ name, folder, from, to, running, done, total, err, onBack, notice, children }: {
  name: string; folder?: string; from: string; to: string; running: boolean; done: number; total: number; err: string
  onBack: () => void; notice?: ReactNode; children?: ReactNode
}) {
  const pct = total ? Math.round((100 * done) / total) : 0
  return (
    <div className="rpage">
      <div className="rpnav">
        <div className="crumbs">HOME <span>›</span> STRATEGIES <span>›</span> {(folder || 'Default').toUpperCase()} <span>›</span> <b>{(name || 'Untitled').toUpperCase()}</b></div>
        <button className="rback" onClick={onBack}>← Back to strategy</button>
      </div>
      {running && (
        <div className="rload">
          <div className="rlspin" />
          <h3>Running backtest…</h3>
          <p className="muted">{name || 'Untitled strategy'} · {longDate(from)} to {longDate(to)}</p>
          <div className="rlbar"><span style={{ width: `${Math.max(3, pct)}%` }} /></div>
          <p className="rlpct"><b>{pct}%</b> · {done} of {total} month{total === 1 ? '' : 's'} done</p>
          <p className="muted small">The full result appears here when every month is calculated.</p>
        </div>
      )}
      {!running && err && (
        <div className="rload">
          <h3 className="neg">Backtest failed</h3>
          <p>{err}</p>
          <button className="rback" onClick={onBack}>← Back to strategy</button>
        </div>
      )}
      {!running && !err && notice}
      {!running && !err && children}
    </div>
  )
}
