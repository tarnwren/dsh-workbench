// 「乐遇操作」面板：显示 agent 执行通道里正在跑/等确认的命令。
// 数据来自 WebSocket /workbench/agent/stream（命令、状态、输出实时推过来）。
// 布局是 SSH 页第三列（flex 子元素，终端让出宽度）；左缘可拖宽，可折叠成 28px 竖条。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { api, wsUrl } from '../api'
import './agentops.css'

type Task = {
  id: string
  cmd: string
  level: 'read' | 'risky' | 'blocked'
  status: 'awaiting' | 'running' | 'done' | 'error' | 'denied' | 'blocked' | 'expired'
  asset?: string
  ip?: string
  output?: string
  error?: string
  ms?: number
}

const STATUS_TEXT: Record<Task['status'], string> = {
  awaiting: '等你确认',
  running: '执行中',
  done: '完成',
  error: '失败',
  denied: '你拒绝了',
  blocked: '已拦截',
  expired: '确认超时',
}

const LEVEL_TEXT: Record<Task['level'], string> = { read: '只读', risky: '高危', blocked: '拦截' }

const WIDTH_KEY = 'wb.agentops.width'
const COLLAPSED_KEY = 'wb.agentops.collapsed'
const MIN_WIDTH = 320
const MAX_WIDTH = 720
const DEFAULT_WIDTH = 420
// 折叠后的竖条宽度
const STRIP_WIDTH = 28
// 终端至少留这么宽，否则面板自动收起成竖条（960px 宽的页面里默认就落在这一档）
const MIN_TERM = 420

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function readWidth() {
  const saved = Number(localStorage.getItem(WIDTH_KEY))
  return Number.isFinite(saved) && saved > 0 ? clamp(Math.round(saved), MIN_WIDTH, MAX_WIDTH) : DEFAULT_WIDTH
}

function readCollapsed() {
  return localStorage.getItem(COLLAPSED_KEY) === '1'
}



export default function AgentOps({ onClose }: { onClose: () => void }) {
  const [tasks, setTasks] = useState<Task[]>([])
  const [connected, setConnected] = useState(false)
  const [current, setCurrent] = useState<{ name: string; ip: string } | null>(null)
  const [busy, setBusy] = useState('')
  const [width, setWidth] = useState(readWidth)
  const [collapsed, setCollapsed] = useState(readCollapsed)
  // 空间不够时面板自动收窄条；用户点竖条仍然明确要展开 → forceOpen 先放行这一次
  const [forceOpen, setForceOpen] = useState(false)
  const [hostWidth, setHostWidth] = useState(0)
  const [dragging, setDragging] = useState(false)
  const socketRef = useRef<WebSocket | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)

  // 父容器（.ssh-main）多宽：决定面板实际能占多宽、要不要自动收起
  useLayoutEffect(() => {
    const host = panelRef.current?.parentElement
    if (!host) return
    const measure = () => setHostWidth(host.clientWidth)
    measure()
    const observer = new ResizeObserver(() => {
      measure()
      // 窗口尺寸变了，重新按空间判断自动收起，不保留上次的强制展开
      setForceOpen(false)
    })
    observer.observe(host)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    let disposed = false
    let retry: number | undefined
    const connect = () => {
      if (disposed) return
      const ws = new WebSocket(wsUrl('/agent/stream'))
      socketRef.current = ws
      ws.onopen = () => setConnected(true)
      ws.onclose = () => {
        setConnected(false)
        if (!disposed) retry = window.setTimeout(connect, 3000)
      }
      ws.onmessage = (event) => {
        let msg: any
        try { msg = JSON.parse(String(event.data)) } catch { return }
        if (msg.t === 'hello' && msg.status) {
          setCurrent(msg.status.currentAsset || null)
          setTasks((msg.status.tasks || []).slice().reverse())
          return
        }
        if (msg.t === 'out' && msg.id) {
          setTasks((list) => list.map((t) => (t.id === msg.id ? { ...t, output: msg.text } : t)))
          return
        }
        if (msg.t === 'task' && msg.id) {
          if (msg.asset || msg.ip) setCurrent({ name: msg.asset || '', ip: msg.ip || '' })
          setTasks((list) => {
            const idx = list.findIndex((t) => t.id === msg.id)
            if (idx < 0) return [{ ...msg } as Task, ...list].slice(0, 60)
            const next = list.slice()
            next[idx] = { ...next[idx], ...msg }
            return next
          })
        }
      }
    }
    connect()
    // 首次也拉一次完整状态（WS 重连后补）
    fetch(api('/api/agent/status')).then((r) => r.json()).then((d) => {
      if (disposed || !d?.ok) return
      setCurrent(d.currentAsset || null)
      setTasks((list) => (list.length ? list : (d.tasks || []).slice().reverse()))
    }).catch(() => {})
    return () => { disposed = true; window.clearTimeout(retry); socketRef.current?.close() }
  }, [])

  // 兜底：WS 事件可能丢（后台标签页/重连空档），页面可见时每 2 秒拉一次状态合并；
  // 有待确认任务时自动把面板展开——不让爸在别的页面干等。
  useEffect(() => {
    let cancelled = false
    const pull = async () => {
      if (document.visibilityState !== 'visible') return
      try {
        const r = await fetch(api('/api/agent/status'), { cache: 'no-store' })
        const d = await r.json()
        if (cancelled || !d?.ok) return
        setCurrent(d.currentAsset || null)
        const fresh: Task[] = (d.tasks || []).slice().reverse()
        if (!fresh.length) return
        setTasks((list) => {
          const map = new Map(list.map((t) => [t.id, t]))
          for (const t of fresh) map.set(t.id, { ...(map.get(t.id) || {}), ...t })
          return [...map.values()].slice(0, 60)
        })
      } catch { /* 网络抖一下下次再拉 */ }
    }
    const timer = window.setInterval(pull, 2000)
    const onVisible = () => { if (document.visibilityState === 'visible') void pull() }
    document.addEventListener('visibilitychange', onVisible)
    return () => { cancelled = true; window.clearInterval(timer); document.removeEventListener('visibilitychange', onVisible) }
  }, [])

  // 有待确认任务：面板如果是竖条/收起的，自动展开
  useEffect(() => {
    const hasAwaiting = tasks.some((t) => t.status === 'awaiting')
    if (!hasAwaiting) return
    setForceOpen(true)
    setCollapsed((prev) => {
      if (!prev) return prev
      localStorage.setItem(COLLAPSED_KEY, '0')
      return false
    })
  }, [tasks])

  // 待确认排最上面；其余按任务号倒序（最新的在最上面）
  const { ordered, awaiting } = useMemo(() => {
    const num = (t: Task) => Number(String(t.id).replace(/\D/g, '')) || 0
    const waiting = tasks.filter((t) => t.status === 'awaiting').sort((a, b) => num(b) - num(a))
    const rest = tasks.filter((t) => t.status !== 'awaiting').sort((a, b) => num(b) - num(a))
    return { ordered: [...waiting, ...rest], awaiting: waiting.length }
  }, [tasks])
  const firstAwaitingId = ordered.find((t) => t.status === 'awaiting')?.id

  // 面板的实际宽度：先按用户偏好，再受「终端至少 MIN_TERM」约束
  const maxAllowedWidth =
    hostWidth > 0 ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, hostWidth - MIN_TERM)) : MAX_WIDTH
  const shownWidth = Math.min(width, maxAllowedWidth)
  const autoNarrow = !forceOpen && hostWidth > 0 && hostWidth - shownWidth < MIN_TERM
  const isStrip = collapsed || autoNarrow

  // 有新的待确认任务 / 从竖条展开：滚到第一条待确认，别让人在下面翻
  useEffect(() => {
    if (!firstAwaitingId || !bodyRef.current) return
    bodyRef.current.querySelector<HTMLElement>('[data-awaiting="first"]')?.scrollIntoView({ block: 'nearest' })
  }, [firstAwaitingId, isStrip])

  const setCollapsedStored = (next: boolean) => {
    setCollapsed(next)
    localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0')
  }

  const expandFromStrip = () => {
    setForceOpen(true)
    setCollapsedStored(false)
  }

  const approve = async (id: string, ok: boolean) => {
    setBusy(id)
    try {
      await fetch(api('/api/agent/approve'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, ok }),
      })
    } finally {
      setBusy('')
    }
  }

  // 左缘 5px 拖拽条：往左拖变宽；上限同时受窗口和「终端至少 MIN_TERM」约束
  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    const startX = event.clientX
    const startWidth = shownWidth
    const limit = maxAllowedWidth
    const prevUserSelect = document.body.style.userSelect
    const prevCursor = document.body.style.cursor
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'col-resize'
    setDragging(true)
    let moved = false
    const move = (ev: PointerEvent) => {
      const next = clamp(startWidth + (startX - ev.clientX), MIN_WIDTH, limit)
      if (next !== startWidth) moved = true
      setWidth(next)
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      document.body.style.userSelect = prevUserSelect
      document.body.style.cursor = prevCursor
      setDragging(false)
      // 松手才落盘；没真拖动就不写，免得把「被窗口挤窄后的宽度」记成偏好
      if (!moved) return
      setWidth((value) => {
        const saved = clamp(value, MIN_WIDTH, limit)
        localStorage.setItem(WIDTH_KEY, String(saved))
        return saved
      })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  const resetWidth = () => {
    setWidth(DEFAULT_WIDTH)
    localStorage.setItem(WIDTH_KEY, String(DEFAULT_WIDTH))
  }

  if (isStrip) {
    return (
      <div
        ref={panelRef}
        className={`ops ops-strip${awaiting > 0 ? ' has-awaiting' : ''}`}
        style={{ width: STRIP_WIDTH }}
        role="button"
        tabIndex={0}
        title={`乐遇操作${awaiting > 0 ? ` · ${awaiting} 条待确认` : ''}${autoNarrow ? '（窗口偏窄，终端优先已自动收起）' : ''} · 点击展开`}
        aria-live="polite"
        onClick={expandFromStrip}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          expandFromStrip()
        }}
      >
        <span className={`ops-dot${connected ? ' on' : ''}${awaiting > 0 ? ' awaiting' : ''}`} />
        {awaiting > 0 && <span className="ops-strip-count">{awaiting}</span>}
      </div>
    )
  }

  return (
    <div ref={panelRef} className={`ops${dragging ? ' is-dragging' : ''}`} style={{ width: shownWidth }}>
      <div
        className="ops-resize"
        onPointerDown={startDrag}
        onDoubleClick={resetWidth}
        title="拖动调宽（320–720px），双击恢复 420px"
      />
      <div className="ops-hd">
        <span className={`ops-dot${connected ? ' on' : ''}`} />
        <b>乐遇操作</b>
        <span className="ops-sub" title={current ? `${current.name} · ${current.ip}` : '未登录机器'}>
          {current ? `${current.name} · ${current.ip}` : '未登录机器'}
        </span>
        {awaiting > 0 && <span className="ops-badge">{awaiting} 待确认</span>}
        <button
          type="button"
          className="ops-icon"
          onClick={() => setCollapsedStored(true)}
          title="折叠成竖条"
          aria-label="折叠成竖条"
        >
          —
        </button>
        <button type="button" className="ops-icon" onClick={onClose} title="关闭面板" aria-label="关闭面板">
          ×
        </button>
      </div>
      <div className="ops-body" ref={bodyRef}>
        {ordered.length === 0 && <p className="ops-empty">还没有操作。乐遇执行命令时会出现在这里，高危的会等你点确认。</p>}
        {ordered.map((t) => (
          <div
            key={t.id}
            className={`ops-row st-${t.status}`}
            data-awaiting={t.id === firstAwaitingId ? 'first' : undefined}
          >
            <div className="ops-meta">
              <span className={`ops-level lv-${t.level}`}>{LEVEL_TEXT[t.level]}</span>
              <span className="ops-cmd" title={t.cmd}>{t.cmd}</span>
              <span className={`ops-status s-${t.status}`}>{STATUS_TEXT[t.status]}{t.ms ? ` · ${t.ms}ms` : ''}</span>
            </div>
            {(t.asset || t.ip) && <div className="ops-target">{t.asset || ''} {t.ip ? `· ${t.ip}` : ''}</div>}
            {t.status === 'awaiting' && (
              <div className="ops-actions">
                <button type="button" className="ok" disabled={busy === t.id} onClick={() => void approve(t.id, true)}>同意执行</button>
                <button type="button" className="no" disabled={busy === t.id} onClick={() => void approve(t.id, false)}>拒绝</button>
              </div>
            )}
            {t.error && <div className="ops-err">{t.error}</div>}
            {t.output && <pre className="ops-out">{t.output.slice(-1200)}</pre>}
          </div>
        ))}
      </div>
    </div>
  )
}
