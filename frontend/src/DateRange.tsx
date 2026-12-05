import { useEffect, useRef, useState } from 'react'

// Date range picker: "04-Nov-2026 To 03-Dec-2026 (a month)" + presets (Yesterday … Last year) + Custom panel.
// first day with option prices = first day of the cached trading-day list (Jan 2022 with Dhan data, else Oct 2024)
const minDay = () => { try { return (JSON.parse(localStorage.getItem('algosim.days.NIFTY') || '[]') as string[])[0] || '2024-10-01' } catch { return '2024-10-01' } }
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const nice = (s: string) => { const [y, m, d] = s.split('-'); return `${d}-${MON[+m - 1]}-${y}` }
function span(a: string, b: string) {
  const days = Math.round((new Date(b).getTime() - new Date(a).getTime()) / 864e5) + 1
  if (days <= 1) return 'a day'
  if (days < 7) return `${days} days`
  if (days < 28) return `${Math.round(days / 7)} week${days >= 11 ? 's' : ''}`
  const m = Math.round(days / 30.4)
  if (m <= 1) return 'a month'
  if (m < 12) return `${m} months`
  const y = Math.round(days / 365)
  return y <= 1 ? 'a year' : `${y} years`
}
const PRESETS: [string, () => [string, string]][] = [
  ['Yesterday', () => { const d = new Date(); d.setDate(d.getDate() - 1); return [iso(d), iso(d)] }],
  ['Last 3 days', () => { const e = new Date(); e.setDate(e.getDate() - 1); const s = new Date(e); s.setDate(s.getDate() - 2); return [iso(s), iso(e)] }],
  ['Last week', () => { const e = new Date(); e.setDate(e.getDate() - 1); const s = new Date(e); s.setDate(s.getDate() - 6); return [iso(s), iso(e)] }],
  ['Last month', () => { const e = new Date(); e.setDate(e.getDate() - 1); const s = new Date(e); s.setMonth(s.getMonth() - 1); s.setDate(s.getDate() + 1); return [iso(s), iso(e)] }],
  ['Last 3 months', () => { const e = new Date(); e.setDate(e.getDate() - 1); const s = new Date(e); s.setMonth(s.getMonth() - 3); s.setDate(s.getDate() + 1); return [iso(s), iso(e)] }],
  ['Last year', () => { const e = new Date(); e.setDate(e.getDate() - 1); const s = new Date(e); s.setFullYear(s.getFullYear() - 1); s.setDate(s.getDate() + 1); return [iso(s), iso(e)] }],
]
const clamp = (x: string) => { const m = minDay(); return x < m ? m : x }

export default function DateRange({ from, to, onChange }: { from: string; to: string; onChange: (a: string, b: string) => void }) {
  const [open, setOpen] = useState(false)
  const [custom, setCustom] = useState(false)
  const [a, setA] = useState(from)
  const [b, setB] = useState(to)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [open])
  const show = () => { setA(from); setB(to); setCustom(true); setOpen((o) => !o) }
  const pick = (f: () => [string, string]) => { const [x, y] = f(); onChange(clamp(x), y); setOpen(false) }
  const today = iso(new Date())
  return (
    <div className="dr" ref={ref}>
      <button type="button" className="drbtn" onClick={show}>
        <span>{nice(from)} &nbsp;To&nbsp; {nice(to)} &nbsp;({span(from, to)})</span>
        <svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4M7 14h2M11 14h2M15 14h2M7 17h2M11 17h2" /></svg>
      </button>
      {open && (
        <div className="drpop">
          <div className="drlist">
            {PRESETS.map(([l, f]) => <button key={l} onClick={() => pick(f)}>{l}</button>)}
            <button className={custom ? 'on' : ''} onClick={() => setCustom(true)}>Custom <span>▸</span></button>
          </div>
          {custom && (
            <div className="drcustom">
              <div className="drfields">
                <label>Start Date<input type="date" value={a} min={minDay()} max={b || today} onChange={(e) => setA(e.target.value)} /></label>
                <label>End Date<input type="date" value={b} min={a || minDay()} max={today} onChange={(e) => setB(e.target.value)} /></label>
              </div>
              {a > b && <p className="neg small">Start date must be before the end date</p>}
              <div className="drbtns">
                <button className="drcancel" onClick={() => setOpen(false)}>Cancel</button>
                <button className="drapply" disabled={!a || !b || a > b} onClick={() => { onChange(clamp(a), b); setOpen(false) }}>Apply</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
