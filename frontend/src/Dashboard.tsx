import { useEffect, useState } from 'react'

// Sample strategy cards. `tpl` = template label in Backtest.tsx (opened there by name).
type Card = {
  title: string; tpl: string; index: string; tags: string[]; margin: string; marginNote: string
  stat: [string, string]; badge?: 'NEW'; range?: boolean
}
const CARDS: Card[] = [
  { title: 'Batman – Hold to Target', tpl: 'Batman – hold until 4% target / stop, re-enter', index: 'NIFTY', tags: ['Nifty', 'Options Spread', 'Positional'],
    margin: '₹ 2,00,000', marginNote: 'SPAN + exposure', stat: ['Exit', '4% target / 4% SL'], badge: 'NEW', range: true },
  { title: 'Batman – Intraday', tpl: 'Batman – new trade every day (intraday)', index: 'NIFTY', tags: ['Nifty', 'Options Spread', 'Intraday'],
    margin: '₹ 2,00,000', marginNote: 'SPAN + exposure', stat: ['Exit', '1% / 1% or 15:00'], range: true },
  { title: 'Batman – Monthly', tpl: 'Batman – one per month, hold to expiry', index: 'NIFTY', tags: ['Nifty', 'Monthly Expiry'],
    margin: '₹ 2,00,000', marginNote: 'SPAN + exposure', stat: ['Entry', '30–40 days to expiry'], range: true },
  { title: 'Turtle Breakout', tpl: 'Turtle Breakout – 20-day high, long only', index: 'NIFTY', tags: ['Nifty', 'Option Buying', 'Trend'],
    margin: '≈ ₹ 10,000', marginNote: 'premium, 1 lot ATM', stat: ['Signal', '20-day high breakout'] },
  { title: 'Supertrend + Pivot', tpl: 'Supertrend + Pivot (intraday options)', index: 'NIFTY', tags: ['Nifty', 'Option Buying', 'Intraday'],
    margin: '≈ ₹ 10,000', marginNote: 'premium, 1 lot ATM', stat: ['Signal', 'R1 / S1 + Supertrend'] },
]

export function openInBacktest(go: (p: 'bt') => void, tpl: string | null, strategy?: any, range?: boolean) {
  try {
    if (tpl) localStorage.setItem('algosim.bt.open', tpl)
    if (strategy) localStorage.setItem('algosim.bt.draft', JSON.stringify(strategy))
    if (range) localStorage.setItem('algosim.bd.mode', 'range')
  } catch { /* ignore */ }
  go('bt')
}

const I = {
  history: <svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l3 2" /></svg>,
  layers: <svg viewBox="0 0 24 24"><path d="m12 3 9 5-9 5-9-5 9-5Z" /><path d="m3 13 9 5 9-5" /></svg>,
  cal: <svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /></svg>,
  chart: <svg viewBox="0 0 24 24"><path d="M3 3v18h18" /><path d="m7 14 4-4 3 3 5-6" /></svg>,
  store: <svg viewBox="0 0 24 24"><path d="M4 9h16l-1-5H5L4 9Z" /><path d="M5 9v11h14V9" /><path d="M9 20v-6h6v6" /></svg>,
  rocket: <svg viewBox="0 0 24 24"><path d="M5 15c-1.5 1.5-2 5-2 5s3.5-.5 5-2" /><path d="M9 15l-3-3c2-6 7-9 14-9 0 7-3 12-9 14l-2-2Z" /><circle cx="15" cy="9" r="1.5" /></svg>,
  sliders: <svg viewBox="0 0 24 24"><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></svg>,
  crown: <svg viewBox="0 0 24 24" className="fill"><path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5L3 8Z" /></svg>,
}

export default function Dashboard({ go, days }: { go: (p: 'bt' | 'sim') => void; days: string[] }) {
  const [tab, setTab] = useState<'sample' | 'mine' | 'builder'>('sample')
  const [mine, setMine] = useState<any[] | null>(null)
  useEffect(() => { fetch('/api/strategies').then((r) => (r.ok ? r.json() : [])).then(setMine).catch(() => setMine([])) }, [])
  const last = days[days.length - 1]
  const fmt = (d?: string) => (d ? new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—')

  return (
    <div className="dash">
      <div className="dstats">
        <div className="dstat"><div><label>Sample Strategies</label><b>{CARDS.length}</b></div><span className="dico">{I.layers}</span></div>
        <div className="dstat"><div><label>My Strategies</label><b>{mine == null ? '…' : mine.length}</b></div><span className="dico">{I.history}</span></div>
        <div className="dstat"><div><label>History From</label><b>{fmt(days[0] || '2024-10-01')}</b></div><span className="dico">{I.cal}</span></div>
        <div className="dstat"><div><label>Data Till</label><b>{fmt(last)}</b></div><span className="dico">{I.chart}</span></div>
      </div>

      <div className="dtabs">
        <button className={tab === 'sample' ? 'on' : ''} onClick={() => setTab('sample')}>{I.store} Sample Strategies</button>
        <button className={tab === 'mine' ? 'on' : ''} onClick={() => setTab('mine')}>{I.rocket} My Strategies</button>
        <button className={tab === 'builder' ? 'on' : ''} onClick={() => setTab('builder')}>{I.sliders} Options Builder</button>
      </div>

      <div className="dpanel">
        {tab === 'sample' && <>
          <div className="dgrid">
            {CARDS.map((c) => (
              <div className="dcard" key={c.title}>
                <div className="dhead"><span>{c.title}</span><span className="pro">{I.crown}PRO</span></div>
                <div className="dbody">
                  <div className="dinst">Instruments : <b>{c.index}</b></div>
                  <div className="dtags">{c.tags.map((t) => <span key={t}>{t}</span>)}</div>
                </div>
                <div className="dnums">
                  <div><label>Margin Required (Approx)</label><b>{c.margin}</b><small>{c.marginNote}</small></div>
                  <div><label>{c.stat[0]}</label><b className="sm">{c.stat[1]}</b></div>
                </div>
                <div className="dfoot">
                  <a onClick={() => openInBacktest(go, c.tpl, undefined, c.range)}>View Details ›</a>
                  {c.badge && <span className="ribbon">{c.badge}</span>}
                </div>
              </div>
            ))}
          </div>
          <div className="dmore"><button onClick={() => go('bt')}>Go to Strategy Backtest <span>→</span></button></div>
        </>}

        {tab === 'mine' && (
          mine == null ? <p className="dempty">Loading…</p>
            : mine.length === 0 ? <div className="dempty">No saved strategies yet.<button onClick={() => { try { localStorage.setItem('algosim.bt.new', 'Default') } catch { /* ignore */ } go('bt') }}>+ Create new strategy</button></div>
              : <div className="dgrid">
                {mine.map((s, i) => (
                  <div className="dcard" key={i}>
                    <div className="dhead"><span>{s.name || 'Untitled'}</span></div>
                    <div className="dbody">
                      <div className="dinst">Instruments : <b>{s.index}</b></div>
                      <div className="dtags"><span>{s.type === 'positional' ? 'Positional' : s.type === 'time' ? 'Time based' : 'Indicator based'}</span><span>{(s.legs || []).length} leg(s)</span></div>
                    </div>
                    <div className="dfoot"><a onClick={() => openInBacktest(go, null, s, s.type === 'positional')}>Open & Backtest ›</a></div>
                  </div>
                ))}
              </div>
        )}

        {tab === 'builder' && (
          <div className="dbuilder">
            <div>
              <h3>Options Builder</h3>
              <p>Build any option position on any past day: pick strikes from the option chain, then move minute by minute (+1m, +5m, +1h, end of day) to see the live P&amp;L, payoff, Greeks and margin.</p>
              <button onClick={() => go('sim')}>Open Options Builder <span>→</span></button>
            </div>
            <span className="dico big">{I.sliders}</span>
          </div>
        )}
      </div>
    </div>
  )
}
