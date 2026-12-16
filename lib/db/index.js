// dsh-workbench · 数据库执行服务（host 半边）
//
// 只读 SQL 执行：查询转给本机的 dbx-mcp-server（stdio + MCP 协议），凭据全在 DBX 那边，我们不碰密码。
// 传输层用官方 MCP SDK（Client + StdioClientTransport）：握手、协议版本、超时、进程重启都由它管，
// 我们只保留「只读闸」和「把 markdown 表解析成行列」这两件自己的事。
//
// 对外：createDbService({ root, log }) → { runQuery, listConnections, status, close }
import { existsSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

// dbx-mcp-server 的入口脚本（shebang 脚本，不能靠 PATH 里的 node 跑）
const DEFAULT_SERVER_SCRIPT =
  `${process.env.HOME || ''}/.nvm/versions/node/v24.15.0/lib/node_modules/@dbx-app/mcp-server/bin/dbx-mcp-server.js`
const SERVER_SCRIPT = process.env.DBX_MCP_SERVER_SCRIPT || DEFAULT_SERVER_SCRIPT

const CLIENT_INFO = { name: 'dsh-workbench', version: '0.1.0' }
const REQUEST_TIMEOUT = 15_000

const DEFAULT_MAX_ROWS = 200
const MAX_ROWS = 500
const MAX_CELL_CHARS = 200 // 单元格超长截断（服务端自己也会截，我们再兜一次）

// 只读闸：允许的开头
const ALLOWED_START = /^(select|with|explain|show)\b/i
// 整条 SQL 里出现这些词就拒（带 into 是因为 SELECT ... INTO 会建表）
const WRITE_KEYWORDS = /\b(insert|update|delete|drop|alter|create|truncate|grant|copy|merge|into)\b/i

/** 带阶段标记的错误：spawn=服务没拉起来，其余算查询失败 */
function fail(phase, message) {
  const err = new Error(message)
  err.phase = phase
  return err
}

/** 去掉注释、字符串、引号标识符，只留下能看关键字的骨架 */
function stripNoise(sql) {
  let out = ''
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]
    const next = sql[i + 1]
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i)
      i = end < 0 ? sql.length : end
      out += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2)
      i = end < 0 ? sql.length : end + 2
      out += ' '
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      i += 1
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue } // '' 转义
          i += 1
          break
        }
        i += 1
      }
      out += ' '
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/** 只读闸：放行 select/with/explain/show，其余一律拒绝；返回拒绝原因（null=放行） */
function checkReadOnly(sql) {
  if (typeof sql !== 'string' || !sql.trim()) return '空 SQL，没有可执行的内容'
  const bare = stripNoise(sql).trim()
  if (!ALLOWED_START.test(bare)) {
    const first = (bare.match(/^[A-Za-z_]+/) || [''])[0]
    return `只允许 select/with/explain/show，收到的是 ${first ? first.toUpperCase() : '无法识别的语句'}`
  }
  // 开头合法不代表安全：WITH x AS (INSERT ...) SELECT、EXPLAIN ANALYZE DELETE、SELECT ... INTO 都会写
  const hit = WRITE_KEYWORDS.exec(bare)
  if (hit) return `只允许 select/with/explain/show，SQL 里出现了 ${hit[1].toUpperCase()}（写操作）`
  return null
}

/** 切一行表格：dbx 用 " | " 拼单元格；值里带竖线时按列数兜底换一种切法 */
function splitCells(line, expected) {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const bySpaced = inner.split(' | ').map((cell) => cell.trim())
  if (!expected || bySpaced.length === expected) return bySpaced
  const byBare = inner.split('|').map((cell) => cell.trim())
  return byBare.length === expected ? byBare : bySpaced
}

/**
 * 解析 dbx 返回的 markdown 表格：
 *   | a | b |
 *   |---|---|
 *   | 1 | NULL |
 *   (1 rows, 34ms)
 * 末尾那行带行数和耗时；服务端截断时会多插一行 "... (...)"。
 */
function parseTable(text) {
  let rowCount = null
  let ms = null
  let truncated = false
  const body = []

  for (const line of String(text ?? '').split(/\r?\n/)) {
    const tail = /^\((\d+) rows?, (\d+)ms\)$/.exec(line.trim())
    if (tail) {
      rowCount = Number(tail[1])
      ms = Number(tail[2])
      continue
    }
    if (line.trim().startsWith('...')) {
      // 服务端的截断提示：行数被 cap、或单元格只给了一部分
      if (/showing \d+ rows/.test(line)) truncated = true
      if (/next cell_char_offset=/.test(line)) truncated = true
      continue
    }
    body.push(line)
  }

  let columns = []
  const rowLines = []
  if (body.length > 0) {
    columns = splitCells(body[0], 0)
    // 第二行是 |---|---| 分隔线
    let start = 1
    if (body[1] && /^\|[\s:|-]+\|$/.test(body[1].trim())) start = 2
    for (let i = start; i < body.length; i += 1) {
      const line = body[i]
      if (line.trim().startsWith('|')) rowLines.push(line)
      else if (rowLines.length > 0 && line.trim() !== '') {
        // 值里有换行：并回上一行，保持一条记录
        rowLines[rowLines.length - 1] += `\n${line}`
      }
    }
  }

  const rows = rowLines.map((line) =>
    splitCells(line, columns.length).map((cell) => {
      if (cell.length > MAX_CELL_CHARS) {
        truncated = true
        return cell.slice(0, MAX_CELL_CHARS)
      }
      return cell
    }),
  )

  return { columns, rows, rowCount: rowCount ?? rows.length, ms, truncated }
}

// dbx_list_connections 的表头 → 字段名
const CONNECTION_FIELDS = {
  id: 'id',
  name: 'name',
  'group path': 'groupPath',
  type: 'type',
  host: 'host',
  port: 'port',
  database: 'database',
  note: 'note',
}

// 出错时 reason 的前缀：启动失败单独说，关闭就不加套话
const REASON_PREFIX = { spawn: 'dbx-mcp-server 启动失败：', closed: '' }

/** maxRows 归一：默认 200，上限 500 */
function clampRows(value) {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_ROWS
  return Math.min(MAX_ROWS, n)
}

/** 给 SDK 的调用套一层超时（SDK 自己不保证工具调用会超时） */
function withTimeout(promise, ms, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export function createDbService({ root, log = () => {} }) {
  // root：工作台包根目录，当前用不上（DBX 走它自己的全局配置）
  const state = {
    client: null,
    connecting: null, // 正在建立的连接（并发调用共用一次）
    closed: false,
    spawnCount: 0,
    lastError: '',
    lastMs: null,
    serverInfo: null,
  }

  const note = (msg) => {
    try { log(msg) } catch (_err) { /* 日志函数坏掉不能影响查询 */ }
  }

  /** 建立连接：一个子进程一个 Client，之后复用 */
  function connect() {
    if (state.closed) return Promise.reject(fail('closed', '数据库服务已关闭'))
    if (state.client) return Promise.resolve(state.client)
    if (state.connecting) return state.connecting

    state.connecting = (async () => {
      if (!existsSync(SERVER_SCRIPT)) throw fail('spawn', `找不到入口脚本 ${SERVER_SCRIPT}`)
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [SERVER_SCRIPT],
        // DSH 是 Electron 宿主：让它以 node 模式跑，别依赖 PATH
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stderr: 'pipe',
      })
      const client = new Client(CLIENT_INFO)
      await client.connect(transport)
      state.client = client
      state.spawnCount += 1
      state.lastError = ''
      try {
        const info = client.getServerVersion?.()
        state.serverInfo = info ? `${info.name}@${info.version}` : null
      } catch (_err) { /* 拿不到版本不影响用 */ }
      note(`db: 已连上 dbx-mcp-server（MCP SDK）spawn=${state.spawnCount} server=${state.serverInfo ?? '?'}`)
      return client
    })()

    state.connecting = state.connecting
      .catch((err) => {
        state.lastError = err.message
        throw fail(err.phase || 'spawn', err.message)
      })
      .finally(() => { state.connecting = null })

    return state.connecting
  }

  /** 丢掉当前连接（下次调用重建） */
  async function reset(reason) {
    const client = state.client
    state.client = null
    state.lastError = reason
    if (!client) return
    try { await client.close() } catch (_err) { /* 已经断了 */ }
  }

  /** 调一个 MCP 工具；失败就重建连接再试一次。timeoutMs 给短一点，界面上展开死连接时不至于卡 15 秒 */
  async function callTool(name, args, timeoutMs = REQUEST_TIMEOUT) {
    let lastErr = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const client = await connect()
        const res = await withTimeout(
          client.callTool({ name, arguments: args }),
          timeoutMs,
          `MCP 工具 ${name} 超时（${timeoutMs}ms）：dbx-mcp-server 没有响应`,
        )
        const text = (res?.content ?? [])
          .filter((item) => item?.type === 'text')
          .map((item) => item.text)
          .join('\n')
        if (res?.isError) return { error: text || `${name} 返回 isError，但没有内容` }
        return { text }
      } catch (err) {
        lastErr = err
        if (attempt > 0) break
        note(`db: ${name} 失败（${err.message}），重建客户端后重试一次`)
        await reset(err.message)
      }
    }
    throw fail('transport', lastErr?.message || '未知错误')
  }

  /**
   * 只读执行。
   * @returns {Promise<{ok:true,columns:string[],rows:string[][],rowCount:number,ms:number,truncated:boolean}
   *                  | {ok:false,reason:string,sql:string}>}
   */
  async function runQuery({ connectionId, connectionName, database, sql, maxRows } = {}) {
    const startedAt = Date.now()
    try {
      const refused = checkReadOnly(sql)
      if (refused) {
        note(`db: 拒绝非只读 SQL（${refused}）`)
        return { ok: false, reason: `写操作被拒绝：${refused}`, sql }
      }
      if (!connectionId && !connectionName) {
        return { ok: false, reason: '缺少连接：connectionId 和 connectionName 至少给一个', sql }
      }

      const args = { sql, max_rows: clampRows(maxRows) }
      if (connectionId) args.connection_id = String(connectionId)
      if (connectionName) args.connection_name = String(connectionName)
      if (database) args.database = String(database)

      const res = await callTool('dbx_execute_query', args)
      if (res.error) return { ok: false, reason: `查询失败：${res.error}`, sql }

      const parsed = parseTable(res.text)
      state.lastMs = parsed.ms ?? Date.now() - startedAt
      return {
        ok: true,
        columns: parsed.columns,
        rows: parsed.rows,
        rowCount: parsed.rowCount,
        ms: state.lastMs,
        truncated: parsed.truncated,
      }
    } catch (err) {
      const prefix = REASON_PREFIX[err.phase] ?? '查询失败：'
      return { ok: false, reason: `${prefix}${err.message}`, sql }
    }
  }

  /**
   * 用 information_schema 列一个库里的「schema → 表」。
   * 为什么不用 dbx_list_tables：它只给表名、不带 schema，Postgres 多 schema 库会把所有表
   * 混成一个假 public，工作台树里就看不到 data_center / close_park 这些真实 schema。
   */
  async function listSchemas(connectionId, database) {
    const sql = "select table_schema as s, table_name as t from information_schema.tables " +
      "where table_schema not in ('information_schema','pg_catalog','mysql','performance_schema','sys') " +
      "order by table_schema, table_name limit 5000"
    const res = await callTool('dbx_execute_query', {
      connection_id: String(connectionId),
      database: String(database),
      sql,
      max_rows: 2000,
    }, 20000)
    if (res.error) throw new Error(res.error)
    const { rows } = parseTable(res.text)
    const grouped = new Map()
    for (const row of rows) {
      const schema = row[0] || 'public'
      const table = row[1]
      if (!table) continue
      if (!grouped.has(schema)) grouped.set(schema, [])
      grouped.get(schema).push(table)
    }
    return [...grouped.entries()]
      .map(([name, tables]) => ({ name, tableCount: tables.length, tables }))
      .sort((a, b) => (a.name === 'public' ? -1 : b.name === 'public' ? 1 : a.name.localeCompare(b.name)))
  }

  /** 列出一个连接下的库名（dbx_list_databases 返回 markdown 列表） */
  async function listDatabases(connectionId, timeoutMs = 6000) {
    const res = await callTool('dbx_list_databases', { connection_id: String(connectionId) }, timeoutMs)
    if (res.error) throw new Error(res.error)
    return String(res.text || '')
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*[-*]\s*/, '').trim())
      .filter((line) => line && !line.startsWith('|') && !line.startsWith('...'))
  }

  /** 列出一个库下的表（dbx_list_tables 返回 markdown 列表，行形如 "- 表名 (BASE TABLE) -- 注释"） */
  async function listTables(connectionId, database) {
    const res = await callTool('dbx_list_tables', { connection_id: String(connectionId), database: String(database) }, 8000)
    if (res.error) throw new Error(res.error)
    return String(res.text || '')
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*[-*]\s*/, '').trim())
      .filter((line) => line && !line.startsWith('|') && !line.startsWith('...'))
      .map((line) => {
        const m = /^([^\s(]+)\s+\(([^)]+)\)(?:\s*--\s*(.*))?$/.exec(line)
        if (!m) return { name: line.split(/\s+/)[0], kind: '', comment: '' }
        return { name: m[1], kind: m[2], comment: (m[3] || '').trim() }
      })
      .filter((t) => t.name)
  }

  /** 列出 DBX 里的连接（面板下拉用） */
  async function listConnections() {
    try {
      const res = await callTool('dbx_list_connections', {})
      if (res.error) return { ok: false, reason: `列连接失败：${res.error}` }
      const { columns, rows } = parseTable(res.text)
      const connections = rows.map((cells) => {
        const item = {}
        columns.forEach((header, index) => {
          const field = CONNECTION_FIELDS[header.trim().toLowerCase()]
          if (field) item[field] = cells[index] ?? ''
        })
        return item
      })
      return { ok: true, connections }
    } catch (err) {
      const prefix = REASON_PREFIX[err.phase] ?? '列连接失败：'
      return { ok: false, reason: `${prefix}${err.message}` }
    }
  }

  function status() {
    return {
      running: Boolean(state.client),
      spawnCount: state.spawnCount,
      server: state.serverInfo,
      lastMs: state.lastMs,
      lastError: state.lastError || null,
      script: SERVER_SCRIPT,
      transport: 'mcp-sdk',
    }
  }

  async function close() {
    state.closed = true
    const client = state.client
    state.client = null
    if (client) {
      try { await client.close() } catch (_err) { /* 已经断了 */ }
    }
    note('db: 服务已关闭')
  }

  return { runQuery, listConnections, listDatabases, listTables, listSchemas, status, close }
}
