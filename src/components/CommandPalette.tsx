// 全局搜索面板（Ctrl/Cmd + K）：一处搜表 / 机器 / 项目 / 知识。
// 数据来自 /workbench/api/search；回车直接跳到能干活的地方。
import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api'

type Item = {
  kind: 'table' | 'machine' | 'project' | 'note'
  name: string
  sub?: string
  goto?: Record<string, string>
}

const KIND_TEXT: Record<Item['kind'], string> = { table: '表', machine: '机器', project: '项目', note: '知识' }

export default function CommandPalette() {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [items, setItems] = useState<Item[]>([])
  const [idx, setIdx] = useState(0)
  const [loading, setLoading] = useState(false)
  const [note, setNote] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)
  const timerRef = useRef<number | undefined>(undefined)

  // 快捷键 + 打开时清空
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault()
        setOpen((v) => !v)
        setNote('')
      }
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (!open) return
    const id = window.setTimeout(() => inputRef.current?.focus(), 30)
    return () => window.clearTimeout(id)
  }, [open])

  // 输入防抖查接口
  useEffect(() => {
    if (!open) return
    window.clearTimeout(timerRef.current)
    const text = q.trim()
    if (!text) { setItems([]); setIdx(0); return }
    setLoading(true)
    timerRef.current = window.setTimeout(() => {
      fetch(api(`/api/search?q=${encodeURIComponent(text)}`))
        .then((r) => r.json())
        .then((d) => { setItems(Array.isArray(d?.items) ? d.items : []); setIdx(0) })
        .catch(() => setItems([]))
        .finally(() => setLoading(false))
    }, 180)
    return () => window.clearTimeout(timerRef.current)
  }, [q, open])

  const go = (it: Item) => {
    const g = it.goto || {}
    if (it.kind === 'table') {
      window.dispatchEvent(new CustomEvent('wb-pick-table', { detail: { connId: g.connId, db: g.db, schema: g.schema, table: g.table } }))
      window.dispatchEvent(new CustomEvent('wb-tab', { detail: 'db' }))
    } else if (it.kind === 'machine') {
      window.dispatchEvent(new CustomEvent('wb-ssh-focus', { detail: { env: g.env, asset: g.asset, ip: g.ip } }))
      window.dispatchEvent(new CustomEvent('wb-tab', { detail: 'ssh' }))
    } else {
      // 项目和知识：没有"打开"的能力，复制路径最有用来
      const p = it.kind === 'project' ? `~/work/${it.name}` : `~/work/知识/${g.file || ''}`
      navigator.clipboard?.writeText(p).then(() => setNote(`已复制：${p}`)).catch(() => setNote(p))
      return
    }
    setOpen(false)
  }

  const groups = useMemo(() => {
    const order: Item['kind'][] = ['table', 'machine', 'project', 'note']
    return order.map((k) => ({ kind: k, rows: items.filter((x) => x.kind === k) })).filter((g) => g.rows.length > 0)
  }, [items])

  const flat = useMemo(() => groups.flatMap((g) => g.rows), [groups])

  if (!open) return null

  return (
    <div className="palette-mask" onClick={() => setOpen(false)}>
      <div className="palette" onClick={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="palette-input"
          value={q}
          placeholder="搜表 / 机器 / 项目 / 知识…（Esc 关）"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setIdx((i) => Math.min(flat.length - 1, i + 1)) }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setIdx((i) => Math.max(0, i - 1)) }
            else if (e.key === 'Enter') { e.preventDefault(); const it = flat[idx]; if (it) go(it) }
            else if (e.key === 'Escape') { setOpen(false) }
          }}
        />
        <div className="palette-body">
          {loading && <p className="palette-note">搜…</p>}
          {!loading && q.trim() && flat.length === 0 && <p className="palette-note">没搜到。表名要已经抓过缓存；机器来自环境档案。</p>}
          {!q.trim() && <p className="palette-note">输入关键词：表名、IP、机器名、项目名、知识文件名。</p>}
          {groups.map((g) => (
            <div key={g.kind} className="palette-group">
              <div className="palette-group-hd">{KIND_TEXT[g.kind]}（{g.rows.length}）</div>
              {g.rows.map((it) => {
                const active = flat[idx] === it
                return (
                  <button
                    key={`${it.kind}:${it.name}:${it.sub || ''}`}
                    type="button"
                    className={`palette-row${active ? ' on' : ''}`}
                    onMouseEnter={() => setIdx(flat.indexOf(it))}
                    onClick={() => go(it)}
                  >
                    <span className="palette-kind">{KIND_TEXT[it.kind]}</span>
                    <span className="palette-name">{it.name}</span>
                    {it.sub && <span className="palette-sub">{it.sub}</span>}
                  </button>
                )
              })}
            </div>
          ))}
          {note && <p className="palette-note">{note}</p>}
        </div>
      </div>
    </div>
  )
}
