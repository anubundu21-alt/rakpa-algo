import { useEffect, useMemo, useState } from 'react'

// Folders of saved strategies. Saved list = strategies + {_folder} markers for empty folders (same /api/strategies file).
const ico = {
  search: <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m20 20-4-4" /></svg>,
  folderAdd: <svg viewBox="0 0 24 24"><path d="M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6Z" /><path d="M12 11v5M9.5 13.5h5" /></svg>,
  folder: <svg viewBox="0 0 24 24"><path d="M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6Z" /></svg>,
  trash: <svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" /><path d="m10 11 4 5M14 11l-4 5" /></svg>,
  file: <svg viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6V3Z" /><path d="M14 3v4h4" /></svg>,
  chev: <svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6" /></svg>,
}
const TYPE: Record<string, string> = { indicator: 'Indicator based', time: 'Time based', positional: 'Positional (Batman)' }

export default function MyStrategies({ open, create }: { open: (s: any) => void; create: (folder: string) => void }) {
  const [all, setAll] = useState<any[] | null>(null)
  const [q, setQ] = useState('')
  const [nf, setNf] = useState('')
  const [shut, setShut] = useState<Record<string, boolean>>({})
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [err, setErr] = useState('')
  useEffect(() => { fetch('/api/strategies').then((r) => (r.ok ? r.json() : [])).then(setAll).catch(() => setAll([])) }, [])
  const save = async (list: any[]) => {
    setAll(list)
    const r = await fetch('/api/strategies', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(list) })
    if (!r.ok) setErr('Could not save – please try again')
  }
  const strategies = (all || []).filter((x) => !x._folder)
  const folders = useMemo(() => [...new Set(['Default', ...(all || []).filter((x) => x._folder).map((x) => x._folder), ...strategies.map((x) => x.folder || 'Default')])],
    [all]) // eslint-disable-line react-hooks/exhaustive-deps
  const match = (x: any) => !q || (x.name || '').toLowerCase().includes(q.toLowerCase())
  const addFolder = () => {
    const n = nf.trim()
    if (!n) return
    if (folders.includes(n)) { setErr(`Folder “${n}” already exists`); return }
    setErr(''); setNf(''); save([...(all || []), { _folder: n }])
  }
  const delSelected = () => {
    if (!sel.size) { setErr('Tick the strategies (or empty folders) to delete first'); return }
    if (!confirm(`Delete ${sel.size} item(s)? This cannot be undone.`)) return
    setErr(''); save((all || []).filter((x) => !sel.has(x._folder ? `f:${x._folder}` : `s:${x.name}`))); setSel(new Set())
  }
  const tick = (k: string) => setSel((s0) => { const s = new Set(s0); if (s.has(k)) s.delete(k); else s.add(k); return s })

  return (
    <div className="ms">
      <div className="crumbs">HOME <span>›</span> <b>STRATEGIES</b></div>
      <div className="mshead">
        <h2>Folders</h2>
        <div className="mstools">
          <div className="ibox"><input placeholder="Search Strategy..." value={q} onChange={(e) => setQ(e.target.value)} /><button>{ico.search}</button></div>
          <div className="ibox"><input placeholder="Enter new folder name" value={nf} onChange={(e) => setNf(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addFolder()} /><button title="Create folder" onClick={addFolder}>{ico.folderAdd}</button></div>
          <div className="msseg"><button className="on">Backtest</button><button className="on dark">All</button></div>
          <button className="msicon" title="Create new strategy" onClick={() => create('Default')}>{ico.folderAdd}</button>
          <button className="msicon red" title="Delete selected" onClick={delSelected}>{ico.trash}</button>
        </div>
      </div>
      {err && <p className="neg mserr">{err}</p>}
      {all == null ? <p className="msempty">Loading…</p> : folders.map((f) => {
        const items = strategies.filter((x) => (x.folder || 'Default') === f && match(x))
        const isOpen = !shut[f]
        return (
          <div className="msfolder" key={f}>
            <div className="msfhead" onClick={() => setShut({ ...shut, [f]: isOpen })}>
              <span className={`chev ${isOpen ? '' : 'shut'}`}>{ico.chev}</span>
              {f !== 'Default' && !strategies.some((x) => (x.folder || 'Default') === f) && <input type="checkbox" checked={sel.has(`f:${f}`)} onClick={(e) => e.stopPropagation()} onChange={() => tick(`f:${f}`)} title="Select empty folder" />}
              <span className="fico">{ico.folder}</span><b>{f}</b>
              <span className="fill" />
              <span className="mscount">Historic <b>{strategies.filter((x) => (x.folder || 'Default') === f).length}</b></span>
            </div>
            {isOpen && <div className="msfbody">
              <div className="right"><button className="mscreate" onClick={() => create(f)}>{ico.file} Create new strategy</button></div>
              {items.length === 0 ? <p className="msnone">{q ? 'No matching strategies' : 'No strategies'}</p> : (
                <table className="mstbl">
                  <thead><tr><th /><th>Strategy</th><th>Type</th><th>Instrument</th><th>Legs</th><th /></tr></thead>
                  <tbody>{items.map((x) => (
                    <tr key={x.name}>
                      <td><input type="checkbox" checked={sel.has(`s:${x.name}`)} onChange={() => tick(`s:${x.name}`)} /></td>
                      <td><a onClick={() => open(x)}>{x.name}</a></td>
                      <td>{TYPE[x.type] || x.type}</td>
                      <td>{x.index}</td>
                      <td>{(x.legs || []).length}</td>
                      <td className="right"><button className="msopen" onClick={() => open(x)}>Open &amp; Backtest ›</button></td>
                    </tr>
                  ))}</tbody>
                </table>
              )}
            </div>}
          </div>
        )
      })}
    </div>
  )
}
