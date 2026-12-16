// dsh-workbench · SSH 连接服务（host 半边）
//
// 2026-12-02 改成多会话：一个服务管多条 pty（工作台服务器页多 tab 用），
// 同时保留旧的单会话接口（默认会话 'default'），旧前端/旧脚本照常能用。
//
// 连接的是 JumpServer（JMS）堡垒机，登录后是它自己的菜单（Opt> / [Host]>），我们不重写它。
import { readFile, appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { Client } from 'ssh2'

const ANSI = /\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g

/** 去掉终端控制序列，只留可见文本；解析菜单、判断提示符都先过一遍。 */
export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI, '')
}

/**
 * 升级路由的来源判定（只判来源，票是另一道闸）。
 * - 没有 Origin：原生客户端，放行（它得有票）。
 * - `null` / `file://`：桌面壳里的页面，放行。
 * - http(s)：必须和请求的 Host 同源。
 * - 其它（如 chrome-extension://）：拒绝。
 */
export function isAllowedOrigin(origin, host) {
  const o = String(origin || '')
  if (!o) return true
  if (o === 'null') return true
  if (o.startsWith('file://')) return true
  try {
    const u = new URL(o)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    return u.host === String(host || '')
  } catch {
    return false
  }
}

const MAX_LINES = 2000
const TICKET_TTL = 30_000
const DEFAULT_SESSION = 'default'
/** 菜单读取专用会话：读节点树/资产表不占用用户的终端 tab */
export const MENU_SESSION = 'menu'

let CONFIG_CACHE = null

/** 读 data/ssh.json；没有就返回 null（表示还没配） */
async function loadConfig(root) {
  if (CONFIG_CACHE) return CONFIG_CACHE
  try {
    const raw = await readFile(`${root}/data/ssh.json`, 'utf8')
    const c = JSON.parse(raw)
    if (!c?.host || !c?.username || !c?.privateKey) return null
    CONFIG_CACHE = { port: 22, cols: 200, rows: 50, ...c }
    return CONFIG_CACHE
  } catch {
    return null
  }
}

/** 审计：一行一条 JSON，写到 data/ssh/audit.jsonl（失败不影响主流程） */
function audit(root, entry, log) {
  const dir = join(root, 'data', 'ssh')
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`
  mkdir(dir, { recursive: true })
    .then(() => appendFile(join(dir, 'audit.jsonl'), line))
    .catch((err) => log(`ssh audit 写失败：${err.message}`))
}

export function createSshService({ root, log = () => {} }) {
  /** id -> 会话状态 */
  const sessions = new Map()
  /** 一次性票 -> { sessionId, exp } */
  const tickets = new Map()

  const newState = (id) => ({
    id,
    meta: null,
    client: null,
    stream: null,
    connected: false,
    connecting: null,
    lines: [],
    partial: '',
    lineSeq: 0,
    firstLineSeq: 0,
    width: 200,
    height: 50,
    lastDataAt: 0,
    lastError: '',
    subscribers: new Set(),
  })

  function stateOf(id = DEFAULT_SESSION) {
    let st = sessions.get(id)
    if (!st) {
      st = newState(id)
      sessions.set(id, st)
    }
    return st
  }

  const emit = (st, msg) => {
    const s = JSON.stringify(msg)
    for (const fn of st.subscribers) {
      try { fn(s) } catch { /* 单个订阅者坏掉不影响别人 */ }
    }
  }

  const pushText = (st, text) => {
    const joined = st.partial + text
    const parts = joined.split(/\r?\n/)
    st.partial = parts.pop() ?? ''
    for (const line of parts) {
      st.lines.push(stripAnsi(line))
      st.lineSeq += 1
    }
    if (st.lines.length > MAX_LINES) {
      const drop = st.lines.length - MAX_LINES
      st.lines.splice(0, drop)
      st.firstLineSeq += drop
    }
  }

  async function ensure(id = DEFAULT_SESSION) {
    const st = stateOf(id)
    if (st.connected && st.stream) return st
    if (st.connecting) return st.connecting
    st.connecting = (async () => {
      const cfg = await loadConfig(root)
      if (!cfg) throw new Error('还没配 data/ssh.json（host / username / privateKey）')
      st.width = cfg.cols
      st.height = cfg.rows

      const client = new Client()
      await new Promise((resolve, reject) => {
        client.once('ready', resolve).once('error', reject)
        client.connect({
          host: cfg.host,
          port: Number(cfg.port) || 22,
          username: cfg.username,
          privateKey: readFileSync(cfg.privateKey),
          readyTimeout: 20_000,
          keepaliveInterval: 30_000,
        })
      })

      const stream = await new Promise((resolve, reject) => {
        client.shell({ term: 'xterm-256color', cols: st.width, rows: st.height }, (err, s) => {
          if (err) reject(err)
          else resolve(s)
        })
      })

      st.client = client
      st.stream = stream
      st.connected = true
      st.lastError = ''
      st.lines = []
      st.partial = ''
      st.firstLineSeq = st.lineSeq

      stream.on('data', (chunk) => {
        const text = chunk.toString('utf8')
        st.lastDataAt = Date.now()
        pushText(st, text)
        emit(st, { t: 'out', d: text })
      })
      stream.on('close', () => {
        st.connected = false
        st.stream = null
        emit(st, { t: 'status', connected: false, reason: '会话关闭' })
      })
      client.on('close', () => {
        st.connected = false
        st.stream = null
        emit(st, { t: 'status', connected: false, reason: '连接断开' })
      })
      client.on('error', (e) => {
        st.lastError = e.message
        log(`ssh [${id}] error: ${e.message}`)
        emit(st, { t: 'status', connected: false, reason: e.message })
      })

      audit(root, { kind: 'connect', session: id, host: cfg.host, port: cfg.port, user: cfg.username }, log)
      emit(st, { t: 'status', connected: true, cols: st.width, rows: st.height })
      return st
    })()
    try {
      return await st.connecting
    } catch (err) {
      st.lastError = err.message
      st.connected = false
      throw err
    } finally {
      st.connecting = null
    }
  }

  function sendText(id, text, meta = {}) {
    const st = stateOf(id)
    if (!st.stream) throw new Error('还没连上堡垒机')
    st.stream.write(text)
    const clean = String(text).replace(/[\r\n]+$/, '')
    if (clean) audit(root, { kind: 'send', session: id, text: clean.slice(0, 400), ...meta }, log)
  }

  function resize(id, cols, rows) {
    const st = stateOf(id)
    if (!st.stream) return
    st.width = Math.max(40, Math.min(400, Math.floor(cols) || st.width))
    st.height = Math.max(10, Math.min(200, Math.floor(rows) || st.height))
    try { st.stream.setWindow(st.height, st.width) } catch { /* 窗口设不上不影响读写 */ }
  }

  function screenOf(id, lines = 200) {
    const st = stateOf(id)
    const n = Math.max(1, Math.min(MAX_LINES, Math.floor(lines) || 200))
    return {
      connected: st.connected,
      lastError: st.lastError,
      text: st.lines.slice(-n).join('\n'),
      tail: st.partial,
      idleMs: st.lastDataAt ? Date.now() - st.lastDataAt : null,
    }
  }

  function linesSinceOf(id, markSeq) {
    const st = stateOf(id)
    const from = Math.max(0, Math.min(st.lines.length, (Number(markSeq) || 0) - st.firstLineSeq))
    return {
      lineSeq: st.lineSeq,
      lines: st.lines.slice(from),
      tail: st.partial,
      idleMs: st.lastDataAt ? Date.now() - st.lastDataAt : null,
    }
  }

  function statusOf(id = DEFAULT_SESSION) {
    const st = stateOf(id)
    return {
      id: st.id,
      connected: st.connected,
      configured: Boolean(CONFIG_CACHE),
      lastError: st.lastError,
      cols: st.width,
      rows: st.height,
      idleMs: st.lastDataAt ? Date.now() - st.lastDataAt : null,
    }
  }

  function subscribeOf(id, fn) {
    const st = stateOf(id)
    st.subscribers.add(fn)
    return () => st.subscribers.delete(fn)
  }

  function closeSession(id) {
    const st = sessions.get(id)
    if (!st) return false
    try { st.stream?.end() } catch { /* 已经关了 */ }
    try { st.client?.end() } catch { /* 已经关了 */ }
    st.connected = false
    st.stream = null
    st.client = null
    sessions.delete(id)
    return true
  }

  /** 把一个会话包成旧接口形状，方便菜单读取等老代码原样复用 */
  function bind(id) {
    return {
      id,
      ensure: () => ensure(id),
      send: (text, meta = {}) => sendText(id, text, meta),
      resize: (cols, rows) => resize(id, cols, rows),
      screen: (lines) => screenOf(id, lines),
      mark: () => stateOf(id).lineSeq,
      linesSince: (m) => linesSinceOf(id, m),
      subscribe: (fn) => subscribeOf(id, fn),
      close: () => closeSession(id),
      status: () => statusOf(id),
    }
  }

  // 一次性票：只在 WebSocket 握手那一秒验一次，连上之后长连不断
  function issueTicket(sessionId = DEFAULT_SESSION) {
    stateOf(sessionId)
    const token = randomUUID()
    tickets.set(token, { sessionId, exp: Date.now() + TICKET_TTL })
    for (const [k, v] of tickets) if (v.exp < Date.now()) tickets.delete(k)
    return { token, ttl: TICKET_TTL, sessionId }
  }

  function consumeTicket(token) {
    const v = tickets.get(token)
    tickets.delete(token)
    if (!v || v.exp < Date.now()) return false
    stateOf(v.sessionId)
    return v.sessionId
  }

  /** 关掉空闲太久的会话（menu 用它省 JMS 并发；有 WebSocket 订阅者的会话不动） */
  function closeIfIdle(id, idleMs) {
    const st = sessions.get(id)
    if (!st || st.subscribers.size > 0) return false
    const last = st.lastDataAt || 0
    if (Date.now() - last < idleMs) return false
    closeSession(id)
    log(`ssh [${id}] 空闲 ${Math.round(idleMs / 1000)}s，自动断开`)
    return true
  }

  const defaultScope = bind(DEFAULT_SESSION)

  return {
    // 旧接口：默认会话（旧前端 / 菜单读取照常）
    ...defaultScope,
    // 多会话
    scope: (id = DEFAULT_SESSION) => bind(id),
    list: () => [...sessions.values()].map((st) => ({
      id: st.id,
      connected: st.connected,
      cols: st.width,
      rows: st.height,
      meta: st.meta,
      lastDataAt: st.lastDataAt,
    })),
    create: (id, meta = null) => {
      const st = stateOf(id)
      st.meta = meta
      return { id: st.id, ...statusOf(st.id) }
    },
    remove: (id) => closeSession(id),
    closeIfIdle,
    issueTicket,
    consumeTicket,
    snapshot: (id = DEFAULT_SESSION) => stateOf(id),
  }
}

// ── JMS 菜单输出解析（g 的节点树 / g<节点ID> 的资产表）──

// 节点树一行：行首是每层 4 个字符的树前缀（`├── ` / `│   ` / `    `），后面是 `ID.名称(资产数量)`
const TREE_LINE = /^([│├└─ ]+)(\d+)\.(.+)\((\d+)\)$/
const ASSET_TOTAL = /总数量：\s*(\d+)/
const ASSET_PAGE = /页码：\s*(\d+)，每页行数：\s*(\d+)，总页数：\s*(\d+)/

/**
 * 解析 JMS 节点树（`g` 的输出）。
 * 名称里可能有全角括号和点（`4.三维测试环境（湖州）`、`31.吉口3.6系统`），
 * 所以名称贪婪取，只把行尾半角的 `(数字)` 当资产数量；depth 从 1 开始。
 * 返回按出现顺序排的扁平数组，parentId 是上一层最近的节点（顶层为 null）。
 */
export function parseNodeTree(text) {
  const nodes = []
  const stack = [] // stack[depth-1] = 该层最近见过的节点
  for (const rawLine of stripAnsi(text).split('\n')) {
    const m = rawLine.replace(/\r/g, '').trimEnd().match(TREE_LINE)
    if (!m) continue
    const depth = Math.floor(m[1].length / 4)
    if (depth < 1) continue
    const node = {
      id: Number(m[2]),
      name: m[3].trim(),
      count: Number(m[4]),
      depth,
      parentId: depth > 1 ? stack[depth - 2]?.id ?? null : null,
    }
    stack.length = depth - 1
    stack.push(node)
    nodes.push(node)
  }
  return nodes
}

/**
 * 解析 JMS 资产表（`g<节点ID>` / `b` `n` 翻页后的输出）。
 * 按 `|` 分列、trim；行首为数字的才是资产行（表头第一列是「ID」，`-----+---` 分隔行不含 `|`）。
 * 翻页时 rows 是当前页，total 用页脚「总数量：N」核对。
 */
export function parseAssetTable(text) {
  const rows = []
  let total = null
  let page = null
  let pages = null
  let pageSize = null
  for (const rawLine of stripAnsi(text).split('\n')) {
    const line = rawLine.replace(/\r/g, '')
    const totalMatch = line.match(ASSET_TOTAL)
    if (totalMatch) total = Number(totalMatch[1])
    const pageMatch = line.match(ASSET_PAGE)
    if (pageMatch) {
      page = Number(pageMatch[1])
      pageSize = Number(pageMatch[2])
      pages = Number(pageMatch[3])
    }
    if (!line.includes('|')) continue
    const cells = line.split('|').map((cell) => cell.trim())
    if (!/^\d+$/.test(cells[0] ?? '')) continue
    const [id, name = '', address = '', platform = '', org = '', note = ''] = cells
    rows.push({ id: Number(id), name, address, platform, org, note })
  }
  return { total: total ?? rows.length, rows, page, pages, pageSize }
}
