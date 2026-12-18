// dsh-workbench · host 半边
//
// 对外接口（都挂在 /workbench 前缀下）：
//   GET  /workbench/                面板页面（dist/index.html）
//   GET  /workbench/assets/*        前端构建产物
//   GET  /workbench/api/board       看板：待办、项目、最近改动的文件
//   GET  /workbench/api/db          数据库连接清单（只读 DBX 的 sqlite，不含密码）
//
// 这里不执行任何 SQL、不连任何业务库：SQL 只由对话侧生成，用户自己拿去跑。
import { spawn, execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appendFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { WebSocketServer } from 'ws'
import { createSshService, isAllowedOrigin, parseAssetTable, parseNodeTree, stripAnsi, MENU_SESSION } from './ssh/index.js'
import { createDbService } from './db/index.js'
import { createAgentExec } from './agent-exec/index.js'
import { createReleaseService } from './release/index.js'

export const name = 'dsh-workbench'
export const inject = ['webServer', 'tools']

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const DIST_DIR = join(PACKAGE_ROOT, 'dist')
const ROUTE_PREFIX = '/workbench'

// 工作台子会话挂在谁下面（爸指定的那条）
const PARENT_SESSION = 'session-86483ad7-9c90-479b-9f7f-c85851183ad8'

// 工作台的对话固定发到这条会话（爸在 work 工作区新建的那个）
const DEFAULT_SESSION = 'session-d64073f9-2bc8-4f66-83b4-001069b951c8'

// 固定会话 id 的配置文件：每个请求读一次，改文件就换会话
const PINNED_TARGET_FILE = join(PACKAGE_ROOT, 'data', 'session-target.json')
// DSH 的会话投影缓存（用来判断固定会话最后活动时间，不用 resume）
const PROJECT_CACHE_DIR = join(homedir(), '.dsh', 'storages', 'session_projcache', 'sessions')

// 每条提问后面附的索引提示（不是人说的话，展示历史时去掉）
const QUERY_HINT = '（找表：先读 data/semantic/tables.md 里的业务表字典；找列：再 grep -i "关键字" data/semantic/columns.idx.tsv，格式 连接id/表/列/类型/中文注释；全量字段缓存在 data/columns/ 下）'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ico': 'image/x-icon',
}

/** 工作台根目录：默认 ~/work（homedir()/work），可用 DSH_WORKBENCH_ROOT 覆盖。 */
function rootDir() {
  return process.env.DSH_WORKBENCH_ROOT || join(homedir(), 'work')
}

// host 拿到的服务，给路由用
let HOST = {}

export async function apply(ctx, config = {}) {
  const svc = (name) => {
    try { return ctx.get?.(name) ?? ctx[name] } catch { return undefined }
  }
  HOST = {
    agents: svc('agents'),
    sessions: svc('sessions'),
    sessionTitle: svc('sessionTitle'),
  }
  // SSH 连接服务：一条 pty 会话，人和 agent 共用
  const ssh = createSshService({ root: PACKAGE_ROOT, log: (m) => ctx.logger?.info?.(m) })
  const db = createDbService({ root: PACKAGE_ROOT, log: (m) => ctx.logger?.info?.(m) })
  // agent 执行通道：给乐遇单独一条 SSH 会话（不占面板终端）
  const agentExec = createAgentExec({ root: PACKAGE_ROOT, log: (m) => ctx.logger?.info?.(m) })
  const release = createReleaseService({ root: PACKAGE_ROOT, ssh, agentExec, log: (m) => ctx.logger?.info?.(m) })
  ctx.effect(() => () => agentExec.close())

  // 把「执行通道」注册成宿主工具：面板那条会话（以及任何会话）都能用——
  // 这样"面板里问一句 → 我这里真的能上机器"就闭环了。
  try {
    const defineTool = (def) => def // 不依赖 dsh-tools：宿主 tools.register 接受普通对象
    ctx.tools.register(defineTool({
      name: 'wb_ssh_exec',
      description: '通过工作台的独立 SSH 通道，在某台服务器上执行一条命令。只读命令直接执行并返回输出；写操作/重启类会立刻返回 status=awaiting（任务 id），需请用户在「工作台 → 服务器 → 乐遇操作」面板点确认，之后用 wb_ssh_task 查结果。node=环境节点名，asset=机器名片段。',
      parameters: {
        cmd: { type: 'string', required: true, description: '要执行的命令' },
        node: { type: 'string', description: '堡垒机节点名片段' },
        asset: { type: 'string', description: '机器名片段' },
        ip: { type: 'string', description: '机器内网 IP（给了就优先按 IP 登录）' },
        wait: { type: 'boolean', description: '等任务真正跑完再返回（默认 false；高危命令会等面板确认，超时返回任务号）' },
        timeout: { type: 'number', description: 'wait 的最长等待秒数，默认 120，最大 600' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            ok: { type: 'boolean' },
            id: { type: 'string' },
            status: { type: 'string' },
            level: { type: 'string' },
            output: { type: 'string' },
            error: { type: 'string' },
            hint: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args) {
        const r = await agentExec.exec({
          cmd: String(args.cmd || ''),
          node: String(args.node || ''),
          asset: String(args.asset || ''),
          ip: String(args.ip || ''),
        })
        const snapshot = (t) => ({
          // 只回可 JSON 的字段（undefined 会让宿主判成 invalid output）
          ok: t.status === 'done',
          id: String(t.id || ''),
          status: String(t.status || ''),
          level: String(t.level || ''),
          output: String(t.output || ''),
          error: String(t.error || ''),
          hint: t.status === 'awaiting'
            ? `高危命令已提交，等用户在面板确认（任务 ${t.id}）；确认后可用 wb_ssh_task 查结果`
            : t.status === 'running'
              ? `命令执行中（任务 ${t.id}），稍后用 wb_ssh_task 查结果`
              : '',
        })
        if (!args.wait || r.status !== 'awaiting') return snapshot(r)
        // wait=true：在同一次工具调用里轮询，等面板确认 + 执行完；超时返回任务号，不让调用方干等。
        const cap = Math.min(600, Math.max(1, Number(args.timeout) || 120))
        const deadline = Date.now() + cap * 1000
        const sleep = (ms) => new Promise((res) => setTimeout(res, ms))
        let cur = r
        while (Date.now() < deadline) {
          await sleep(2000)
          const t = agentExec.status().tasks.find((x) => x.id === r.id)
          if (!t) break
          cur = t
          if (t.status !== 'awaiting' && t.status !== 'running') break
        }
        return snapshot(cur)
      },
    }))
    ctx.tools.register(defineTool({
      name: 'wb_ssh_task',
      description: '查询工作台执行通道里某个任务的状态与输出（配合 wb_ssh_exec 使用；高危命令等用户确认后由面板批准执行）。',
      parameters: {
        id: { type: 'string', required: true, description: '任务 id（wb_ssh_exec 返回）' },
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      async execute(args) {
        const t = agentExec.status().tasks.find((x) => x.id === args.id)
        if (!t) return { ok: false, status: 'missing', output: '', error: '没有这个任务' }
        return {
          ok: t.status === 'done',
          id: String(t.id || ''),
          status: String(t.status || ''),
          level: String(t.level || ''),
          output: String(t.output || ''),
          error: String(t.error || ''),
        }
      },
    }))
    await mkdir(join(PACKAGE_ROOT, 'data', 'agent'), { recursive: true })
    await writeFile(join(PACKAGE_ROOT, 'data', 'agent', 'tools-registered.json'), JSON.stringify({ at: new Date().toISOString(), tools: ['wb_ssh_exec', 'wb_ssh_task'] }))
  } catch (err) {
    ctx.logger?.warn?.(`workbench: agent 工具没注册上（${err?.message || err}）`)
    try {
      await mkdir(join(PACKAGE_ROOT, 'data', 'agent'), { recursive: true })
      await writeFile(join(PACKAGE_ROOT, 'data', 'agent', 'tools-error.json'), JSON.stringify({ at: new Date().toISOString(), error: String(err?.message || err) }))
    } catch { /* 写不进去算了 */ }
  }
  ctx.effect(() => () => db.close())
  // 菜单会话（读节点树/资产表）不常驻占用堡垒机连接：空闲 5 分钟自动断，下次读自动重连
  ctx.effect(() => {
    const timer = setInterval(() => {
      try { ssh.closeIfIdle(MENU_SESSION, 5 * 60 * 1000) } catch { /* 清理失败不影响主流程 */ }
    }, 60 * 1000)
    return () => clearInterval(timer)
  })
  const wss = new WebSocketServer({ noServer: true })

  ctx.effect(() => ctx.webServer.register({
    name,
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: createHandler({ ctx, config, ssh, db, wss, agentExec, release }),
  }))
  // WebSocket 升级：/workbench/agent/stream —— agent 执行事件（命令、状态、输出）
  ctx.effect(() => ctx.webServer.registerUpgrade({
    path: `${ROUTE_PREFIX}/agent/stream`,
    handler: (req, socket, head) => {
      const originOk = isAllowedOrigin(req.headers.origin, req.headers.host)
      if (!originOk) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const send = (msg) => { try { ws.send(JSON.stringify(msg)) } catch { /* 对端已断 */ } }
        const off = agentExec.subscribe(send)
        send({ t: 'hello', status: agentExec.status() })
        ws.on('close', () => off())
        ws.on('error', () => off())
      })
    },
  }))

  // WebSocket 升级：网址 /workbench/ssh/stream?t=<一次性票>
  ctx.effect(() => ctx.webServer.registerUpgrade({
    path: `${ROUTE_PREFIX}/ssh/stream`,
    handler: (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const token = url.searchParams.get('t') || ''
      // 双重闸：票（一次性，且绑定会话）+ 来源（同源放行；null / file:// 的桌面壳放行；原生客户端无 Origin 也放行）
      const originOk = isAllowedOrigin(req.headers.origin, req.headers.host)
      const sessionId = ssh.consumeTicket(token)
      if (!originOk || !sessionId) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
        socket.destroy()
        return
      }
      const scope = ssh.scope(sessionId)
      wss.handleUpgrade(req, socket, head, (ws) => {
        const send = (msg) => { try { ws.send(msg) } catch { /* 对端已断 */ } }
        const off = scope.subscribe(send)
        ws.on('message', async (raw) => {
          let m
          try { m = JSON.parse(String(raw)) } catch { return }
          try {
            if (m.t === 'in' && typeof m.d === 'string') scope.send(m.d)
            else if (m.t === 'resize') scope.resize(m.cols, m.rows)
            else if (m.t === 'ping') send(JSON.stringify({ t: 'pong' }))
          } catch (err) {
            send(JSON.stringify({ t: 'status', connected: false, reason: err.message }))
          }
        })
        ws.on('close', () => off())
        // 连上先把当前屏幕补给它（刷新/切回来不至于空屏），再惰性确保连接
        const snap = scope.screen(2000)
        if (snap.text) send(JSON.stringify({ t: 'out', d: `${snap.text.replace(/\r/g, '')}\n` }))
        send(JSON.stringify({ t: 'status', ...scope.status() }))
        scope.ensure()
          .then(() => send(JSON.stringify({ t: 'status', ...scope.status() })))
          .catch((err) => send(JSON.stringify({ t: 'status', connected: false, reason: err.message })))
      })
    },
  }))
}

function createHandler({ ctx, ssh, db, wss, agentExec, release }) {
  return async function workbenchRoute(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost')
      const path = url.pathname.replace(ROUTE_PREFIX, '') || '/'

      if (path === '/' || path === '/index.html') {
        return await sendFile(res, join(DIST_DIR, 'index.html'))
      }
      if (path === '/api/board') {
        return sendJson(res, 200, await buildBoard())
      }
      // 发版 tab：项目列表 / 启动阶段一 / SSE 日志 / 单条发版记录 / 单项目状态
      if (path === '/api/release/projects') {
        return sendJson(res, 200, await release.projects())
      }
      if (path === '/api/release/start' && req.method === 'POST') {
        const body = await readBody(req)
        return sendJson(res, 200, await release.startRelease(String(body?.projectId || ''), String(body?.env || 'test'), { dryRun: Boolean(body?.dryRun), commit: body?.commit ? String(body.commit) : undefined }))
      }
      {
        const m = path.match(/^\/api\/release\/([^/]+)\/status$/)
        if (m) {
          const envName = url.searchParams.get('env') || 'test'
          return sendJson(res, 200, await release.status(decodeURIComponent(m[1]), envName))
        }
      }
      {
        const m = path.match(/^\/api\/release\/([^/]+)\/stream$/)
        if (m) return release.stream(decodeURIComponent(m[1]), res)
      }
      {
        const m = path.match(/^\/api\/release\/([^/]+)\/log$/)
        if (m) {
          const from = Number(url.searchParams.get('from') || 0)
          return sendJson(res, 200, await release.logOf(decodeURIComponent(m[1]), from))
        }
      }
      if (path === '/api/release/diagnostics' && req.method === 'POST') {
        const body = await readBody(req)
        return sendJson(res, 200, await release.diagnose(String(body?.projectId || ''), String(body?.env || 'test')))
      }
      if (path === '/api/release/pick-directory' && req.method === 'POST') {
        const body = await readBody(req)
        return sendJson(res, 200, await release.pickDirectory(String(body?.defaultPath || '')))
      }
      if (path === '/api/release/active') {
        return sendJson(res, 200, { ok: true, tasks: await release.active() })
      }
      if (path === '/api/release/online' && req.method === 'GET') {
        return sendJson(res, 200, await release.onlineReadings())
      }
      if (path === '/api/release/online' && req.method === 'POST') {
        const body = await readBody(req)
        return sendJson(res, 200, await release.readOnline(String(body?.environment || ''), String(body?.projectId || '')))
      }
      {
        const m = path.match(/^\/api\/release\/([^/]+)\/abandon$/)
        if (m && req.method === 'POST') return sendJson(res, 200, await release.abandon(decodeURIComponent(m[1])))
      }
      if (path === '/api/release/config' && req.method === 'GET') {
        return sendJson(res, 200, await release.getConfig())
      }
      if (path === '/api/release/settings' && req.method === 'PUT') {
        const body = await readBody(req)
        return sendJson(res, 200, await release.saveGeneral(body || {}))
      }
      if (path === '/api/release/inspect' && req.method === 'POST') {
        const body = await readBody(req)
        return sendJson(res, 200, await release.inspectProject(String(body?.path || '')))
      }
      if (path === '/api/release/scan-service' && req.method === 'POST') {
        const body = await readBody(req)
        return sendJson(res, 200, await release.scanService(body || {}))
      }
      {
        const m = path.match(/^\/api\/release\/projects\/([^/]+)$/)
        if (m && req.method === 'PUT') {
          const body = await readBody(req)
          return sendJson(res, 200, await release.saveProject(decodeURIComponent(m[1]), body || {}))
        }
        if (m && req.method === 'DELETE') {
          return sendJson(res, 200, await release.deleteProject(decodeURIComponent(m[1])))
        }
      }
      {
        const m = path.match(/^\/api\/release\/history$/)
        if (m) {
          const projectId = url.searchParams.get('projectId') || ''
          const envName = url.searchParams.get('env') || ''
          return sendJson(res, 200, { ok: true, items: await release.history(projectId, envName) })
        }
      }
      {
        const m = path.match(/^\/api\/release\/([^/]+)\/confirm$/)
        if (m && req.method === 'POST') return sendJson(res, 200, await release.confirmDeploy(decodeURIComponent(m[1])))
      }
      {
        const m = path.match(/^\/api\/release\/([^/]+)\/rollback$/)
        if (m && req.method === 'POST') return sendJson(res, 200, await release.rollbackTo(decodeURIComponent(m[1])))
      }
      {
        const m = path.match(/^\/api\/release\/([^/]+)$/)
        if (m) return sendJson(res, 200, await release.getRelease(decodeURIComponent(m[1])))
      }
      if (path === '/api/sql-log' && req.method === 'GET') {
        // 最近用过的 SQL（工作台自己的小账本）
        try {
          const raw = await readFile(join(PACKAGE_ROOT, 'data', 'sql-history.jsonl'), 'utf8')
          const items = raw.split('\n').filter(Boolean)
            .map((l) => { try { return JSON.parse(l) } catch { return null } })
            .filter(Boolean)
          return sendJson(res, 200, { ok: true, items: items.slice(-30).reverse() })
        } catch {
          return sendJson(res, 200, { ok: true, items: [] })
        }
      }
      if (path === '/api/sql-log' && req.method === 'POST') {
        const body = await readBody(req)
        const sql = String(body?.sql || '').trim().slice(0, 8000)
        if (!sql) return sendJson(res, 400, { ok: false, reason: '空 SQL' })
        const entry = {
          at: new Date().toISOString(),
          conn: String(body?.conn || '').slice(0, 64),
          table: String(body?.table || '').slice(0, 200),
          sql,
        }
        try {
          await mkdir(join(PACKAGE_ROOT, 'data'), { recursive: true })
          await appendFile(join(PACKAGE_ROOT, 'data', 'sql-history.jsonl'), JSON.stringify(entry) + '\n', 'utf8')
        } catch { /* 记不上不影响使用 */ }
        return sendJson(res, 200, { ok: true })
      }
      if (path === '/api/semantic') {
        // 按中文注释/字段名找列：只读索引文件，grep 一把就走
        const q = (url.searchParams.get('q') || '').trim()
        const conn = url.searchParams.get('conn') || ''
        if (!q) return sendJson(res, 200, { ok: true, items: [] })
        const file = join(PACKAGE_ROOT, 'data', 'semantic', 'columns.idx.tsv')
        const args = ['-i', '-m', '200', '--', q, file]
        const child = spawn('grep', args)
        let out = ''
        child.stdout.on('data', (b) => { out += b.toString() })
        await new Promise((r) => child.on('close', r))
        const items = out.split('\n').filter(Boolean).map((line) => {
          const [connId, table, column, type, comment] = line.split('\t')
          return { connId, table, column, type, comment }
        }).filter((x) => !conn || x.connId === conn)
        return sendJson(res, 200, { ok: true, count: items.length, items: items.slice(0, 40) })
      }
      // ── 数据库执行（只读，走 dbx-mcp-server）──
      if (path === '/api/db/connections') {
        try {
          const items = await db.listConnections()
          return sendJson(res, 200, { ok: true, items })
        } catch (err) {
          return sendJson(res, 500, { ok: false, reason: err.message })
        }
      }
      if (path === '/api/db/query' && req.method === 'POST') {
        const body = await readBody(req)
        const sql = String(body?.sql || '').trim()
        if (!sql) return sendJson(res, 400, { ok: false, reason: '空 SQL' })
        try {
          const r = await db.runQuery({
            connectionId: body?.connectionId,
            connectionName: body?.connectionName,
            database: body?.database,
            sql,
            maxRows: Number(body?.maxRows) || 200,
          })
          return sendJson(res, 200, r)
        } catch (err) {
          return sendJson(res, 500, { ok: false, reason: err.message })
        }
      }

      // ── SSH（JumpServer 堡垒机）──
      // 多会话：列出 / 新建 / 关闭（服务器页的 tab 用）
      if (path === '/api/ssh/sessions' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, sessions: ssh.list() })
      }
      if (path === '/api/ssh/sessions' && req.method === 'POST') {
        const body = await readBody(req)
        const id = `s-${randomUUID().slice(0, 8)}`
        ssh.create(id, { name: String(body?.name || ''), address: String(body?.address || ''), assetId: Number(body?.assetId) || null, at: Date.now() })
        return sendJson(res, 200, { ok: true, id })
      }
      // 在指定会话里登录一台资产。
      // 教训（2026-12-02）：不能盲敲资产行号——新会话的菜单位置可能是上次留下的资产列表，
      // 必须先把菜单带回节点树（g），再 g<节点> 拉列表，解析出「地址/名称匹配的那一行」的行号再登录；
      // 匹配不上就报错，绝不盲选（否则会登错机器）。
      if (path === '/api/ssh/login' && req.method === 'POST') {
        const body = await readBody(req)
        const sid = String(body?.sessionId || '')
        const nodeId = Number(body?.nodeId)
        const assetId = Number(body?.assetId)
        const wantAddress = String(body?.address || '').trim()
        const wantName = String(body?.name || '').trim()
        if (!sid || (!assetId && !wantAddress && !wantName)) {
          return sendJson(res, 400, { ok: false, reason: '缺 sessionId / 资产信息' })
        }
        const scope = ssh.scope(sid)
        const deadline = Date.now() + 30_000
        const sleepLocal = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

        // 发一条菜单命令，等提示符回到菜单且解析出目标内容（tree: 节点树 / table: 资产表）
        const runMenu = async (command, kind, ms) => {
          const mark = scope.mark()
          scope.send(`${command}\r`)
          const until = Math.min(deadline, Date.now() + ms)
          while (Date.now() < until) {
            const fresh = scope.linesSince(mark)
            if (fresh.lineSeq > mark && sshPrompt(scope) === 'menu') {
              const raw = fresh.lines.join('\n')
              if (kind === 'tree' && parseNodeTree(raw).length > 0) return { ok: true, raw }
              if (kind === 'table' && parseAssetTable(raw).rows.length > 0) return { ok: true, raw }
              return { ok: false, raw }
            }
            await sleepLocal(100)
          }
          return { ok: false, raw: scope.linesSince(mark).lines.join('\n') }
        }

        try {
          const ensured = await withTimeout(scope.ensure().then(() => null, (err) => err), deadline - Date.now())
          if (ensured === TIMEOUT) return sendJson(res, 200, { ok: false, reason: '连接堡垒机超时' })
          if (ensured) return sendJson(res, 200, { ok: false, reason: ensured.message })
          await waitSshPrompt(scope, deadline)

          // 1) 先回节点树：g（若当前处在「搜索：」输入态，先 Esc 再试一次）
          let tree = await runMenu('g', 'tree', 4000)
          if (!tree.ok) {
            scope.send('\x1b')
            await sleepLocal(300)
            tree = await runMenu('g', 'tree', 4000)
          }
          if (!tree.ok) return sendJson(res, 200, { ok: false, reason: '菜单没回到节点树，先不登录（避免登错机器）' })
          const nodes = parseNodeTree(tree.raw)
          const node = Number.isInteger(nodeId) && nodeId > 0 ? nodes.find((n) => n.id === nodeId) : null
          if (Number.isInteger(nodeId) && nodeId > 0 && !node) {
            return sendJson(res, 200, { ok: false, reason: `节点 #${nodeId} 不在菜单树里，先不登录` })
          }

          // 2) 拉节点资产列表：g<节点>
          let table = null
          let raw = ''
          if (node) {
            const got = await runMenu(`g${node.id}`, 'table', 6000)
            if (got.ok) {
              table = parseAssetTable(got.raw)
              raw = got.raw
            }
          }
          // 3) 按地址（其次名称）精确匹配行；匹配不到就直接报错
          const findRow = (t) => {
            if (!t) return null
            const rows = t.rows || []
            if (wantAddress) {
              const byAddress = rows.find((r) => r.address === wantAddress)
              if (byAddress) return byAddress
            }
            if (wantName) {
              const byName = rows.find((r) => r.name === wantName)
              if (byName) return byName
            }
            if (assetId) {
              const byId = rows.find((r) => r.id === assetId && (!wantName || r.name === wantName))
              if (byId && !wantAddress) return byId
            }
            return null
          }
          let hit = findRow(table)

          // 4) 兜底：用 JMS 二级搜索 //<地址> 再找一次
          if (!hit && wantAddress && /^[\d.]+$/.test(wantAddress)) {
            const got = await runMenu(`//${wantAddress}`, 'table', 6000)
            if (got.ok) {
              const searched = parseAssetTable(got.raw)
              const byAddress = searched.rows.find((r) => r.address === wantAddress)
              if (byAddress) hit = byAddress
            }
          }
          if (!hit) {
            return sendJson(res, 200, {
              ok: false,
              reason: `没在节点里找到这台资产（${wantName || ''} ${wantAddress || ''}），先不登录，避免登错机器`,
              rows: (table?.rows || []).slice(0, 12),
              raw: raw.slice(-800),
            })
          }

          // 5) 用刚解析出来的行号登录（这个行号来自本会话当前屏幕，才是对的）
          scope.send(`${hit.id}\r`)
          return sendJson(res, 200, {
            ok: true,
            matched: { id: hit.id, name: hit.name, address: hit.address },
          })
        } catch (err) {
          return sendJson(res, 200, { ok: false, reason: err.message })
        }
      }
      if (path === '/api/ssh/sessions/close' && req.method === 'POST') {
        const body = await readBody(req)
        const id = String(body?.sessionId || '')
        if (!id) return sendJson(res, 400, { ok: false, reason: '缺 sessionId' })
        return sendJson(res, 200, { ok: ssh.remove(id) })
      }
      if (path === '/api/ssh/ticket') {
        // 同时把「该连哪个 WebSocket 地址」告诉前端：桌面壳里 location.host 可能是空的，
        // 让前端自己拼地址会拼出 ws:///workbench/... 这种废地址。
        const host = String(req.headers.host || '')
        const wsOrigin = host
          ? `${req.socket?.encrypted ? 'wss' : 'ws'}://${host}`
          : String(ctx.webServer?.getOrigin?.() || '').replace(/^http/, 'ws')
        const sessionId = url.searchParams.get('session') || 'default'
        return sendJson(res, 200, {
          ok: true,
          ...ssh.issueTicket(sessionId),
          ws: wsOrigin ? `${wsOrigin}${ROUTE_PREFIX}/ssh/stream` : '',
          origin: host ? `${req.socket?.encrypted ? 'https' : 'http'}://${host}` : '',
        })
      }
      if (path === '/api/ssh/status') {
        const scope = ssh.scope(url.searchParams.get('session') || url.searchParams.get('id') || 'default')
        return sendJson(res, 200, { ok: true, ...scope.status() })
      }
      if (path === '/api/ssh/audit') {
        const lines = Number(url.searchParams.get('lines') || 8)
        return sendJson(res, 200, { ok: true, items: await readSshAudit(lines) })
      }
      if (path === '/api/ssh/screen') {
        const lines = Number(url.searchParams.get('lines') || 200)
        const scope = ssh.scope(url.searchParams.get('session') || url.searchParams.get('id') || 'default')
        try {
          await scope.ensure()
        } catch (err) {
          return sendJson(res, 200, { ok: false, reason: err.message })
        }
        return sendJson(res, 200, { ok: true, ...scope.screen(lines) })
      }
      if (path === '/api/ssh/send' && req.method === 'POST') {
        const body = await readBody(req)
        const text = typeof body?.text === 'string' ? body.text : ''
        if (!text) return sendJson(res, 400, { ok: false, reason: '空命令' })
        const scope = ssh.scope(String(body?.sessionId || url.searchParams.get('session') || 'default'))
        try {
          await scope.ensure()
          scope.send(text.endsWith('\r') || text.endsWith('\n') ? text : `${text}\r`)
          return sendJson(res, 200, { ok: true })
        } catch (err) {
          return sendJson(res, 500, { ok: false, reason: err.message })
        }
      }
      // 资产树：把 JMS 菜单输出解析成节点树 / 资产表（左栏用）
      if (path === '/api/ssh/tree') {
        const deadline = Date.now() + SSH_READ_TIMEOUT
        const read = await queueSshMenu(() => readSshMenu(ssh.scope(MENU_SESSION), 'g', SSH_TREE_MARKER, deadline))
        const nodes = parseNodeTree(read.raw)
        const ok = read.ok && nodes.length > 0
        return sendJson(res, 200, {
          ok,
          nodes,
          raw: read.raw,
          ...(read.timeout ? { timeout: true } : {}),
          ...(ok ? {} : { reason: read.reason || '没解析到节点（屏幕原文见 raw）' }),
        })
      }
      // ── agent 执行通道（乐遇的操作手，独立 SSH 会话）──
      if (path === '/api/agent/status') {
        return sendJson(res, 200, { ok: true, ...agentExec.status() })
      }
      if (path === '/api/agent/exec' && req.method === 'POST') {
        const body = await readBody(req)
        const cmd = String(body?.cmd || '').trim()
        if (!cmd) return sendJson(res, 400, { ok: false, reason: '空命令' })
        const run = agentExec.exec({
          cmd,
          node: String(body?.node || '').slice(0, 64),
          asset: String(body?.asset || '').slice(0, 64),
          ip: String(body?.ip || '').slice(0, 64),
        })
        // 高危命令会挂在 awaiting 等确认；直接返回任务 id，结果通过 /api/agent/task/:id 或事件流取
        const result = await Promise.race([
          run,
          new Promise((resolve) => setTimeout(() => resolve({ id: null, status: 'running' }), 1200)),
        ])
        return sendJson(res, 200, { ok: true, result })
      }
      if (path === '/api/agent/approve' && req.method === 'POST') {
        const body = await readBody(req)
        const r = agentExec.approve(String(body?.id || ''), Boolean(body?.ok))
        return sendJson(res, r.ok ? 200 : 400, r)
      }
      if (path.startsWith('/api/agent/task/')) {
        const id = path.slice('/api/agent/task/'.length)
        const t = agentExec.status().tasks.find((x) => x.id === id)
        return sendJson(res, t ? 200 : 404, t ? { ok: true, task: t } : { ok: false, reason: '没这个任务' })
      }
      if (path === '/api/agent/audit') {
        // 执行审计（data/agent/exec.jsonl）：给「历史」页用
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 200)))
        const q = (url.searchParams.get('q') || '').trim().toLowerCase()
        try {
          const raw = await readFile(join(PACKAGE_ROOT, 'data', 'agent', 'exec.jsonl'), 'utf8')
          const items = raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
            .filter((x) => !q || String(x.cmd || '').toLowerCase().includes(q) || String(x.target?.name || '').toLowerCase().includes(q) || String(x.error || '').toLowerCase().includes(q))
            .slice(-limit)
            .reverse()
            .map((x) => ({ at: x.at, id: x.id, cmd: x.cmd, level: x.level, ok: x.ok, ms: x.ms ?? null, target: x.target || null, approved: x.approved, reason: x.reason || '', error: x.error || '', outputTail: x.outputTail || '' }))
          return sendJson(res, 200, { ok: true, items })
        } catch {
          return sendJson(res, 200, { ok: true, items: [] })
        }
      }
      if (path === '/api/session/status') {
        // 「会话可见性」：固定会话到底在不在、最后一句是什么、什么时候，别让人去猜
        const pinned = await livePinned()
        const pinnedId = await readPinnedId()
        const base = {
          ok: true,
          pinnedId,
          live: Boolean(pinned),
          agent: agentExec.status(),
        }
        if (!pinned) {
          // 没 resume 不等于会话没了：读一下它的投影文件，把「最后活动时间」带出去
          let fileAt = null
          try {
            const st = await stat(join(PROJECT_CACHE_DIR, `${pinnedId}.json`))
            fileAt = new Date(st.mtimeMs).toISOString()
          } catch { /* 没文件就算了 */ }
          return sendJson(res, 200, { ...base, history: { count: 0, lastUser: '', lastAssistantAt: fileAt }, note: '会话文件在，面板里问一句就会重新加载' })
        }
        try {
          const h = sessionHistory(pinned.id)
          const items = h.items || []
          const lastUser = [...items].reverse().find((x) => x.role === 'user')?.text || ''
          const lastAssistantAt = h.at || null
          return sendJson(res, 200, { ...base, history: { count: items.length, lastUser: String(lastUser).slice(0, 200), lastAssistantAt } })
        } catch (err) {
          return sendJson(res, 200, { ...base, history: { count: 0, lastUser: '', lastAssistantAt: null }, error: err.message })
        }
      }
      if (path === '/api/faults') {
        const dir = join(PACKAGE_ROOT, '..', '知识', '故障')
        let files = []
        try { files = (await readdir(dir)).filter((f) => f.endsWith('.md')) } catch { files = [] }
        const items = []
        for (const f of files.slice(-200)) {
          try {
            const text = await readFile(join(dir, f), 'utf8')
            const title = (text.match(/^#\s+(.+)$/m) || [])[1] || f
            const at = (text.match(/(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2})?)/) || [])[1] || ''
            const env = (text.match(/([\u4e00-\u9fa5]{2,10}(?:项目|环境))/ ) || [])[1] || ''
            const service = (text.match(/`([a-z0-9-]+-server|[a-z0-9-]+-service)`/) || [])[1] || ''
            const summary = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))[0]?.slice(0, 120) || ''
            items.push({ file: f, title, at, env, service, summary })
          } catch { /* 跳过坏文件 */ }
        }
        items.sort((a, b) => String(b.at).localeCompare(String(a.at)))
        return sendJson(res, 200, { ok: true, items })
      }
      if (path === '/api/faults/one') {
        const file = String(url.searchParams.get('file') || '')
        if (!/^[\w\u4e00-\u9fa5.\- ]+\.md$/.test(file)) return sendJson(res, 400, { ok: false, reason: 'bad file' })
        try {
          return sendJson(res, 200, { ok: true, text: await readFile(join(PACKAGE_ROOT, '..', '知识', '故障', file), 'utf8') })
        } catch {
          return sendJson(res, 404, { ok: false, reason: '没有这个文件' })
        }
      }
      // ── 环境优先（A 方案第 1 步）：环境列表 + 单环境档案 ──
      if (path === '/api/envs') {
        const out = []
        const seen = new Set()
        try {
          const dir = join(PACKAGE_ROOT, '..', '知识', '环境档案')
          for (const f of (await readdir(dir)).filter((x) => x.endsWith('.md'))) {
            const name = f.replace(/\.md$/, '')
            const text = await readFile(join(dir, f), 'utf8')
            // 只数「机器清单」那一节里的行（别的表里也有 IP/端口，会数错）
            const section = (text.split(/##\s*[二三]/)[1] || text)
            let machines = 0
            for (const line of section.split('\n')) {
              if (!line.trim().startsWith('|')) continue
              if (/\d{1,3}(\.\d{1,3}){3}/.test(line) && !/IP/.test(line) && !/^\|\s*资产ID/.test(line)) machines += 1
            }
            out.push({ name, node: name, machines, conn: '', status: /演示/.test(name) ? 'demo' : 'online', archive: f })
            seen.add(name)
          }
        } catch { /* 没有档案目录就跳过 */ }
        // 第 1 步只上有档案的环境（干净）；DBX 推出来的环境等第 2 步再接。
        if (false) try {
          const d = await readDbxConnections()
          for (const c of (d?.connections || [])) {
            const raw = String(c.name || '')
            const name = raw.split(/[-－]/)[0].trim()
            if (!name || seen.has(name) || name.length < 2) continue
            if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) continue   // 纯 IP 的不算环境
            if (/失效/.test(name)) continue
            seen.add(name)
            out.push({ name, node: '', machines: 0, conn: raw, status: 'offline', archive: null })
          }
        } catch { /* 连接读不到就算了 */ }
        // 给每个环境补上 DBX 连接名：按"公共子串"松匹配，并排除失效/演示这类会配错的连接。
        try {
          const d = await readDbxConnections()
          const all = (d?.connections || [])
            .filter((c) => !c.type || /postgres|pgsql|mysql|mariadb|sqlserver|oracle|clickhouse|pg/i.test(String(c.type)))
            .map((c) => String(c.name || ''))
            .filter(Boolean)
          const commonLen = (a, b) => {
            let best = 0
            for (let i = 0; i < a.length; i += 1) {
              for (let len = best + 1; i + len <= a.length; len += 1) {
                if (b.includes(a.slice(i, i + len))) best = len
                else break
              }
            }
            return best
          }
          for (const env of out) {
            if (env.conn) continue
            const name = String(env.name || '')
            const base = name.replace(/[（(].*?[)）]/g, '').trim()
            const wantDemo = /演示/.test(name)
            const pool = all.filter((n) => {
              if (/失效|kafka|redis|zookeeper|rocketmq|rabbit|mqtt/i.test(n)) return false
              if (/演示/.test(n) && !wantDemo) return false
              return true
            })
            let best = null
            for (const n of pool) {
              const score = commonLen(base, n)
              if (score >= 2 && (!best || score > best.score)) best = { name: n, score }
            }
            if (best) { env.conn = best.name; env.status = wantDemo ? 'demo' : 'online' }
          }
        } catch { /* 读不到连接就算了，前端会显示"未登记" */ }
        return sendJson(res, 200, { ok: true, items: out.slice(0, 80) })
      }
      if (path === '/api/envs/one') {
        const name = String(url.searchParams.get('name') || '').trim()
        if (!name) return sendJson(res, 400, { ok: false, reason: '缺 name' })
        const safe = name.replace(/\//g, '_')
        let text = ''
        let archive = null
        try {
          const dir = join(PACKAGE_ROOT, '..', '知识', '环境档案')
          const files = (await readdir(dir)).filter((x) => x.endsWith('.md'))
          const hit = files.find((f) => f.replace(/\.md$/, '') === name) || files.find((f) => f.includes(name))
          if (hit) { archive = hit; text = await readFile(join(dir, hit), 'utf8') }
        } catch { /* 没有档案 */ }
        const machines = []
        for (const line of text.split('\n')) {
          if (!line.trim().startsWith('|')) continue
          const cells = line.split('|').map((x) => x.trim())
          const ipIdx = cells.findIndex((c) => /^\d{1,3}(\.\d{1,3}){3}$/.test(c))
          if (ipIdx <= 0) continue
          const mname = cells[ipIdx - 1]
          if (!mname || /^\d+$/.test(mname)) continue
          machines.push({ name: mname, ip: cells[ipIdx], role: cells[ipIdx + 1] || '' })
        }
        return sendJson(res, 200, { ok: true, name: safe, status: /演示/.test(name) ? 'demo' : machines.length ? 'online' : 'offline', machines, text, archive })
      }
      if (path === '/api/search') {
        // 全局搜索：表 / 机器 / 项目 / 知识，一处搜
        const q = (url.searchParams.get('q') || '').trim()
        if (q.length < 1) return sendJson(res, 200, { ok: true, items: [] })
        const ql = q.toLowerCase()
        const hit = (s) => String(s || '').toLowerCase().includes(ql)
        const items = []
        // 1) 表：扫 data/schema/<id>.json 的表名
        try {
          const dir = join(PACKAGE_ROOT, 'data', 'schema')
          const files = (await readdir(dir)).filter((f) => f.endsWith('.json') && f !== 'index.json')
          for (const f of files) {
            const d = JSON.parse(await readFile(join(dir, f), 'utf8'))
            const conn = (d.databases || []).length
            if (!conn) continue
            for (const db of d.databases || []) {
              for (const sc of db.schemas || []) {
                for (const t of sc.tables || []) {
                  if (!hit(t)) continue
                  items.push({ kind: 'table', name: t, sub: `${db.name}.${sc.name || ''}`.replace(/\.$/, ''), goto: { connId: d.id, db: db.name, schema: sc.name || '', table: t } })
                  if (items.filter((x) => x.kind === 'table').length >= 30) break
                }
              }
            }
            if (items.filter((x) => x.kind === 'table').length >= 30) break
          }
        } catch { /* 表缓存读不到就跳过 */ }
        // 2) 机器 + 环境：从 知识/环境档案/*.md 里抽 IP 和机器名
        try {
          const dir = join(PACKAGE_ROOT, '..', '知识', '环境档案')
          for (const f of (await readdir(dir)).filter((x) => x.endsWith('.md'))) {
            const text = await readFile(join(dir, f), 'utf8')
            const env = f.replace(/\.md$/, '')
            // 档案里的机器表列顺序不固定（有的第一列是资产ID），所以找「IP 那一格」，名称取它前一格
            for (const line of text.split('\n')) {
              if (!line.trim().startsWith('|')) continue
              const cells = line.split('|').map((x) => x.trim())
              const ipIdx = cells.findIndex((c) => /^\d{1,3}(\.\d{1,3}){3}$/.test(c))
              if (ipIdx <= 0) continue
              const name = cells[ipIdx - 1]
              if (!name || /^\d+$/.test(name)) continue
              const ip = cells[ipIdx]
              if (!hit(name) && !hit(ip) && !hit(env)) continue
              items.push({ kind: 'machine', name, sub: `${ip} · ${env}`, goto: { env, asset: name, ip } })
            }
          }
        } catch { /* 环境档案没有就算了 */ }
        // 3) 项目：知识/projects.json
        try {
          const proj = JSON.parse(await readFile(join(PACKAGE_ROOT, '..', '知识', 'projects.json'), 'utf8'))
          for (const p of proj.projects || []) {
            if (!hit(p.name)) continue
            items.push({ kind: 'project', name: p.name, sub: (p.git && p.git.branch) || '', goto: { path: p.name } })
            if (items.filter((x) => x.kind === 'project').length >= 12) break
          }
        } catch { /* 没有就跳过 */ }
        // 4) 知识文件：知识/ 及子目录（环境档案 / 服务 / 流程 / 故障），只扫标题不读正文
        for (const sub of ['', '环境档案', '服务', '流程', '故障']) {
          try {
            const dir = join(PACKAGE_ROOT, '..', '知识', sub)
            for (const f of (await readdir(dir)).filter((x) => x.endsWith('.md'))) {
              const name = f.replace(/\.md$/, '')
              if (!hit(name) && !hit(sub)) continue
              items.push({ kind: 'note', name, sub: sub || '知识', goto: { file: sub ? `${sub}/${f}` : f } })
            }
          } catch { /* 目录不存在就跳过 */ }
        }
        return sendJson(res, 200, { ok: true, items: items.slice(0, 60) })
      }
      if (path === '/api/agent/history') {
        return sendJson(res, 200, { ok: true, items: agentExec.status().history })
      }
      if (path === '/api/ssh/assets') {
        const node = (url.searchParams.get('node') || '').trim()
        const page = (url.searchParams.get('page') || '').trim()
        if (!/^\d{1,7}$/.test(node)) return sendJson(res, 400, { ok: false, reason: 'node 需要是数字节点 ID' })
        if (page && page !== 'b' && page !== 'n') {
          return sendJson(res, 400, { ok: false, reason: 'page 只支持 b（上一页）/ n（下一页）' })
        }
        const deadline = Date.now() + SSH_READ_TIMEOUT
        const command = page === 'b' ? 'b' : page === 'n' ? 'n' : `g${node}`
        const read = await queueSshMenu(() => readSshMenu(ssh.scope(MENU_SESSION), command, SSH_ASSET_MARKER, deadline))
        const table = parseAssetTable(read.raw)
        const ok = read.ok && (table.rows.length > 0 || /总数量/.test(read.raw))
        return sendJson(res, 200, {
          ok,
          total: table.total,
          rows: table.rows,
          page: table.page,
          pages: table.pages,
          pageSize: table.pageSize,
          raw: read.raw,
          ...(read.timeout ? { timeout: true } : {}),
          ...(ok ? {} : { reason: read.reason || '没解析到资产表（屏幕原文见 raw）' }),
        })
      }
      // ── 环境优先（A 方案第 1 步）：环境列表 + 单环境档案 ──
      if (path === '/api/envs') {
        const out = []
        const seen = new Set()
        try {
          const dir = join(PACKAGE_ROOT, '..', '知识', '环境档案')
          for (const f of (await readdir(dir)).filter((x) => x.endsWith('.md'))) {
            const name = f.replace(/\.md$/, '')
            const text = await readFile(join(dir, f), 'utf8')
            // 只数「机器清单」那一节里的行（别的表里也有 IP/端口，会数错）
            const section = (text.split(/##\s*[二三]/)[1] || text)
            let machines = 0
            for (const line of section.split('\n')) {
              if (!line.trim().startsWith('|')) continue
              if (/\d{1,3}(\.\d{1,3}){3}/.test(line) && !/IP/.test(line) && !/^\|\s*资产ID/.test(line)) machines += 1
            }
            out.push({ name, node: name, machines, conn: '', status: /演示/.test(name) ? 'demo' : 'online', archive: f })
            seen.add(name)
          }
        } catch { /* 没有档案目录就跳过 */ }
        // 第 1 步只上有档案的环境（干净）；DBX 推出来的环境等第 2 步再接。
        if (false) try {
          const d = await readDbxConnections()
          for (const c of (d?.connections || [])) {
            const raw = String(c.name || '')
            const name = raw.split(/[-－]/)[0].trim()
            if (!name || seen.has(name) || name.length < 2) continue
            if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) continue   // 纯 IP 的不算环境
            if (/失效/.test(name)) continue
            seen.add(name)
            out.push({ name, node: '', machines: 0, conn: raw, status: 'offline', archive: null })
          }
        } catch { /* 连接读不到就算了 */ }
        return sendJson(res, 200, { ok: true, items: out.slice(0, 80) })
      }
      if (path === '/api/envs/one') {
        const name = String(url.searchParams.get('name') || '').trim()
        if (!name) return sendJson(res, 400, { ok: false, reason: '缺 name' })
        const safe = name.replace(/\//g, '_')
        let text = ''
        let archive = null
        try {
          const dir = join(PACKAGE_ROOT, '..', '知识', '环境档案')
          const files = (await readdir(dir)).filter((x) => x.endsWith('.md'))
          const hit = files.find((f) => f.replace(/\.md$/, '') === name) || files.find((f) => f.includes(name))
          if (hit) { archive = hit; text = await readFile(join(dir, hit), 'utf8') }
        } catch { /* 没有档案 */ }
        const machines = []
        for (const line of text.split('\n')) {
          if (!line.trim().startsWith('|')) continue
          const cells = line.split('|').map((x) => x.trim())
          const ipIdx = cells.findIndex((c) => /^\d{1,3}(\.\d{1,3}){3}$/.test(c))
          if (ipIdx <= 0) continue
          const mname = cells[ipIdx - 1]
          if (!mname || /^\d+$/.test(mname)) continue
          machines.push({ name: mname, ip: cells[ipIdx], role: cells[ipIdx + 1] || '' })
        }
        return sendJson(res, 200, { ok: true, name: safe, status: /演示/.test(name) ? 'demo' : machines.length ? 'online' : 'offline', machines, text, archive })
      }
      if (path === '/api/search') {
        // 搜表：可按连接限定，返回前 40 条
        const q = (url.searchParams.get('q') || '').trim().toLowerCase()
        const conn = (url.searchParams.get('conn') || '')
        const prefix = (url.searchParams.get('prefix') || '').toLowerCase()
        // 没输入关键字时：直接把当前 schema 下的表列出来（打 @ 就有候选）
        if (!q && !prefix) return sendJson(res, 200, { ok: true, items: [] })
        const all = await loadTableIndex()
        const items = []
        for (const row of all) {
          if (conn && row.connId !== conn) continue
          const full = row.full.toLowerCase()
          if (prefix && !full.startsWith(prefix)) continue
          if (q && !full.includes(q)) continue
          items.push(row)
          if (items.length >= 40) break
        }
        return sendJson(res, 200, { ok: true, items })
      }
      if (path === '/api/columns') {
        // 表字段缓存：<连接id>.json 里 库.schema.表 → 字段数组
        const id = url.searchParams.get('id') || ''
        const key = url.searchParams.get('key') || ''
        if (!/^[\w-]{8,64}$/.test(id)) return sendJson(res, 400, { ok: false, reason: 'bad id' })
        try {
          const map = await loadColumns(id)
          return sendJson(res, 200, { ok: true, columns: map[key] || [] })
        } catch {
          return sendJson(res, 200, { ok: false, columns: [], reason: '还没有字段缓存' })
        }
      }
      if (path === '/api/history') {
        // 固定会话活着就直接展示它（所有连接的问题都在同一条里累积）
        const pinned = await livePinned()
        if (pinned) return sendJson(res, 200, { ...sessionHistory(pinned.id), source: 'session' })
        // 固定会话没开起来：保持旧逻辑（按连接读工作台自己的聊天记录）
        const connId = url.searchParams.get('conn') || 'default'
        const own = await readChatLog(60, connId)
        if (own.length) return sendJson(res, 200, { ok: true, source: 'workbench', items: own })
        const id = url.searchParams.get('id') || [...SESSIONS.values()][0]?.sessionId || DEFAULT_SESSION
        return sendJson(res, 200, sessionHistory(id))
      }
      if (path === '/api/reply') {
        // 读目标会话最后一条 assistant 消息；读到新的就存进工作台历史
        const connId = url.searchParams.get('conn') || 'default'
        const rec = SESSIONS.get(connId)
        const pinned = await livePinned()
        const id = pinned?.id || url.searchParams.get('id') || rec?.sessionId || DEFAULT_SESSION
        const r = lastReply(id, rec)
        // 「新回复才写日志」：固定会话用自己那条槽的 lastSeq，别混用连接会话的
        const seen = pinned?.st || rec
        if (r.ok && r.text && typeof r.seq === 'number' && seen && r.seq > seen.lastSeq) {
          seen.lastSeq = r.seq
          await appendChat({ role: 'assistant', text: r.text, at: new Date().toISOString(), connId })
        }
        return sendJson(res, 200, r)
      }
      if (path === '/api/wb-dump') {
        return sendJson(res, 200, {
          sessions: [...SESSIONS.values()].map((r) => ({
            connId: r.connId, sessionId: r.sessionId, lastSeq: r.lastSeq, fresh: r.fresh,
            eventCount: eventsOf(sessionOf(r)).length,
          })),
          error: WB_ERROR,
        })
      }
      if (path === '/api/who') {
        const id = url.searchParams.get('id') || DEFAULT_SESSION
        const a = HOST.agents?.get?.(id)
        const pinnedId = await pinnedSessionId()
        return sendJson(res, 200, {
          id, alive: !!a, default: DEFAULT_SESSION,
          pinned: { id: pinnedId, alive: !!HOST.agents?.get?.(pinnedId) },
        })
      }
      if (path === '/api/sessions') {
        return sendJson(res, 200, { items: listSessions() })
      }
      if (path === '/api/ask' && req.method === 'POST') {
        // 面板里说的话：固定会话优先（上下文能累积），起不来才退回按连接新建
        const body = await readBody(req)
        let text = String(body?.text || '').trim().slice(0, 2000)
        if (!text) return sendJson(res, 400, { ok: false, reason: '空消息' })

        const connId = String(body?.connectionId || 'default')
        let agent = null
        let fallback = null
        const pinned = await pinnedAgent()
        if (pinned.agent) {
          agent = { agent: pinned.agent, id: pinned.id }
        } else {
          // 固定会话没开起来：保持旧行为，但把原因带回面板，不静默
          fallback = { fallback: true, reason: pinned.error || '固定会话没开起来' }
          const rec = await ensureSession(connId)
          if (rec) {
            agent = { agent: rec.handle.agent, id: rec.sessionId, rec }
            // ensureSession 成功会清空 WB_ERROR，把固定会话失败的原因留回去，方便事后查
            if (pinned.error) WB_ERROR = pinned.error
          } else {
            agent = pickAgent(body?.sessionId || DEFAULT_SESSION)
          }
        }
        if (!agent) {
          return sendJson(res, 503, {
            ok: false,
            reason: `会话 ${String(body?.sessionId || DEFAULT_SESSION).slice(-8)} 没开着`,
          })
        }

        // 告诉它语义索引在哪：找字段不用瞎猜
        text = `${text}\n\n${QUERY_HINT}`

        // 回退新建的会话：第一次先把前情带上，免得它什么都不记得
        if (agent.rec?.fresh) {
          const prev = await recentChat(10, connId)
          if (prev) text = `${prev}\n\n（以上是之前这个连接里的对话，供你接话用；下面是我这次要问的）\n${text}`
          agent.rec.fresh = false
        }

        try {
          await agent.agent.followup({
            id: `wb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            role: 'user',
            content: [{ type: 'text', text }],
            source: { kind: 'workbench' },
          })
          await appendChat({ role: 'user', text: String(body?.text || ''), at: new Date().toISOString(), connId })
          await logDelivery({ at: new Date().toISOString(), sessionId: agent.id, ok: true, text })
          return sendJson(res, 200, { ok: true, sessionId: agent.id, at: new Date().toISOString(), ...(fallback || {}) })
        } catch (err) {
          // 一定要接住：followup 的 rejection 不处理会让宿主进程退出
          await logDelivery({ at: new Date().toISOString(), sessionId: agent.id, ok: false, reason: err.message, text })
          return sendJson(res, 500, { ok: false, reason: err.message })
        }
      }
      if (path === '/api/inbox' && req.method === 'GET') {
        // 未读的排队消息（agent 用；读过的用 ack 关掉）
        return sendJson(res, 200, { items: await readInbox(false) })
      }
      if (path === '/api/schema') {
        // 索引（连接 + 库清单），小文件
        try {
          const raw = await readFile(join(PACKAGE_ROOT, 'data', 'schema', 'index.json'), 'utf8')
          return sendJson(res, 200, JSON.parse(raw))
        } catch {
          return sendJson(res, 200, { ok: false, reason: '还没有抓取缓存', connections: [] })
        }
      }
      if (path === '/api/schema/one') {
        // 单个连接的明细（库 → schema → 表）
        // 缓存没有就**现场向 DBX 取**并写回缓存（懒加载回退），否则新连接永远是空树。
        const id = url.searchParams.get('id') || ''
        const onlyDb = url.searchParams.get('db') || ''
        if (!/^[\w-]{8,64}$/.test(id)) return sendJson(res, 400, { ok: false, reason: 'bad id' })
        const file = join(PACKAGE_ROOT, 'data', 'schema', `${id}.json`)
        let cached = null
        try {
          cached = JSON.parse(await readFile(file, 'utf8'))
        } catch { cached = null }

        const hasTables = (dbNode) => Boolean(dbNode && dbNode.v === 2 && (dbNode.schemas || []).some((sc) => (sc.tables || []).length))
        const ready = onlyDb
          ? hasTables((cached?.databases || []).find((d) => d.name === onlyDb))
          : (cached?.databases || []).length > 0 && (cached.databases || []).some(hasTables)
        if (ready) return sendJson(res, 200, cached)

        try {
          if (!cached?.databases?.length) {
            const dbs = await db.listDatabases(id, url.searchParams.get('slow') ? 20000 : 6000)
            cached = { id, databases: dbs.map((name) => ({ name, schemas: [] })) }
          }
          if (onlyDb) {
            // 用 information_schema 拿真实的 schema.表；旧的「假 public」缓存视为过期重抓
            const schemas = await db.listSchemas(id, onlyDb)
            const node = cached.databases.find((d) => d.name === onlyDb) || { name: onlyDb, schemas: [] }
            node.schemas = schemas
            node.v = 2
            if (!cached.databases.includes(node)) cached.databases.push(node)
          }
          await mkdir(join(PACKAGE_ROOT, 'data', 'schema'), { recursive: true })
          await writeFile(file, JSON.stringify(cached))
          return sendJson(res, 200, cached)
        } catch (err) {
          // 取不到：把已知的部分 + 原因给出去，并落盘（索引里就能看到失败原因，下次展开仍会重试）
          const failed = { ...(cached || { id, databases: [] }), liveError: err.message, at: new Date().toISOString() }
          try {
            await mkdir(join(PACKAGE_ROOT, 'data', 'schema'), { recursive: true })
            await writeFile(file, JSON.stringify(failed))
          } catch { /* 写不进去也不影响返回 */ }
          return sendJson(res, 200, failed)
        }
      }
      if (path === '/api/db') {
        return sendJson(res, 200, await readDbxConnections())
      }
      // 静态资源：只放行 dist 下、后缀在 MIME 白名单里的文件
      const abs = join(DIST_DIR, path)
      if (!abs.startsWith(DIST_DIR) || !MIME[extname(abs)]) {
        return sendText(res, 404, 'not found')
      }
      return await sendFile(res, abs)
    } catch (err) {
      // 把原因带上，别让面板只看到 internal error；同时落一行日志方便事后查
      try {
        const dir = join(PACKAGE_ROOT, 'data')
        await mkdir(dir, { recursive: true })
        await appendFile(join(dir, 'error.log'), `${new Date().toISOString()}\t${req.url}\t${err?.stack || err?.message}\n`, 'utf8')
      } catch { /* 日志失败不影响返回 */ }
      return sendJson(res, 500, { ok: false, reason: String(err?.message || err) })
    }
  }
}

// ── SSH 资产树：把 JMS 菜单屏幕读成文本（解析在 lib/ssh/index.js）──
// 两个接口都往同一条 pty 里发菜单命令，必须串行，否则屏幕内容会交叉。
const SSH_READ_TIMEOUT = 6000   // 接口硬上限：超时也要把已经拿到的屏幕原文带回去
const SSH_IDLE_MS = 500         // 输出连续安静这么久才算吐完
const SSH_TREE_MARKER = /^\s*节点：\[/
const SSH_ASSET_MARKER = /^\s*ID\s*\|\s*名称/

let sshMenuQueue = Promise.resolve()

/** 菜单命令排队执行：同一时刻只有一条 g / g<id> / b / n 在跑。 */
function queueSshMenu(task) {
  const run = sshMenuQueue.then(task, task)
  sshMenuQueue = run.then(() => {}, () => {})
  return run
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const TIMEOUT = Symbol('timeout')

/** 跑 promise，超时返回 TIMEOUT（不取消底层操作）。 */
async function withTimeout(promise, ms) {
  let timer = null
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), Math.max(0, ms)) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 屏幕尾巴上的提示符：menu（Opt> / [Host]>）/ shell（ops@xx:~$ / [ops@xx ~]$）/ unknown。 */
function sshPrompt(ssh) {
  const tail = stripAnsi(ssh.screen(20).tail || '').replace(/\r/g, '').trimEnd()
  if (/(?:^|\s)(?:Opt|\[Host\])>$/.test(tail)) return 'menu'
  // shell 提示符样式很多：ops@ubuntu:~$ / [ops@web-01 ~]$ / root@x:~#，认 user@host 加 $/# 结尾
  if (/[\w.-]+@[\w.-]+[^\n]*[$#]$/.test(tail)) return 'shell'
  return 'unknown'
}

/** 等屏幕尾巴出现提示符（登录横幅可能晚于 ensure() 才吐完）。 */
async function waitSshPrompt(ssh, deadline) {
  while (Date.now() < deadline) {
    const kind = sshPrompt(ssh)
    if (kind !== 'unknown') return kind
    await sleep(120)
  }
  return 'unknown'
}

/** 等 mark 之后的新输出吐完（exit 这种短命令用）。 */
async function waitSshOutputSettled(ssh, mark, deadline) {
  while (Date.now() < deadline) {
    const snap = ssh.linesSince(mark)
    if (snap.lineSeq > mark && (snap.idleMs ?? 0) >= SSH_IDLE_MS) return true
    await sleep(80)
  }
  return false
}

/** 把会话带回 JMS 菜单：在 shell 里（或认不出的状态）就先 exit 退一层。 */
async function returnToSshMenu(ssh, deadline) {
  for (let i = 0; i < 3 && Date.now() < deadline; i++) {
    if (sshPrompt(ssh) === 'menu') return true
    const mark = ssh.mark()
    ssh.send('exit\r')
    if (!(await waitSshOutputSettled(ssh, mark, deadline))) return false
  }
  return sshPrompt(ssh) === 'menu'
}

/** 取最近一次 marker 之后的文本；找不到就把最后 120 行交出去。 */
function recentLines(lines, marker) {
  // 菜单重绘的行首可能带 \r（如 "\r节点：[ ..."），先清掉再匹配/返回
  const clean = lines.map((line) => line.replace(/\r/g, ''))
  for (let i = clean.length - 1; i >= 0; i--) {
    if (marker.test(clean[i])) return clean.slice(i).join('\n')
  }
  return clean.slice(-120).join('\n')
}

/** 屏幕上（当前滚动缓冲里）最近一次菜单输出。 */
function recentSshScreen(ssh, marker) {
  return recentLines(ssh.linesSince(0).lines, marker)
}

/**
 * 发一条菜单命令，等提示符回到菜单后再取这次新推入的行。
 * 命令回显会先到，所以不能只看「有新行」；用「提示符回到菜单」确认这条命令真的跑完了。
 */
async function runSshMenuCommand(ssh, command, marker, deadline) {
  const mark = ssh.mark()
  ssh.send(`${command}\r`)
  while (Date.now() < deadline) {
    const fresh = ssh.linesSince(mark)
    if (fresh.lineSeq > mark && sshPrompt(ssh) === 'menu') {
      return { ok: true, timeout: false, reason: '', raw: recentLines(fresh.lines, marker) }
    }
    await sleep(80)
  }
  const fresh = ssh.linesSince(mark)
  return {
    ok: false,
    timeout: true,
    reason: '等菜单输出超时',
    raw: recentLines(fresh.lines, marker),
  }
}

/**
 * 发一条菜单命令并取回这次菜单输出；会先把会话从 shell 之类的地方带回菜单。
 * 超时不抛错：把已经拿到的 raw 和 timeout 一起返回，前端自己决定怎么展示。
 */
async function readSshMenu(ssh, command, marker, deadline) {
  const ensured = await withTimeout(ssh.ensure().then(() => null, (err) => err), deadline - Date.now())
  if (ensured === TIMEOUT) {
    return { ok: false, timeout: true, reason: '连接堡垒机超时', raw: recentSshScreen(ssh, marker) }
  }
  if (ensured) {
    return { ok: false, timeout: false, reason: ensured.message, raw: recentSshScreen(ssh, marker) }
  }

  // 刚连上时登录横幅可能还在吐，先等提示符出来再判断在哪
  if ((await waitSshPrompt(ssh, deadline)) === 'unknown') {
    return { ok: false, timeout: true, reason: '没等到菜单提示符', raw: recentSshScreen(ssh, marker) }
  }
  if (!(await returnToSshMenu(ssh, deadline))) {
    return {
      ok: false,
      timeout: Date.now() >= deadline,
      reason: '没回到 JMS 菜单',
      raw: recentSshScreen(ssh, marker),
    }
  }
  return runSshMenuCommand(ssh, command, marker, deadline)
}

/** 看板数据：全部现读文件，不缓存。 */
export async function buildBoard() {
  const root = rootDir()
  const [todos, projects, recent] = await Promise.all([
    readTodos(root),
    readProjects(root),
    readRecent(root),
  ])
  return { root, todos, projects, recent }
}

async function readTodos(root) {
  for (const f of ['待办.md', 'TODO.md']) {
    try {
      const text = await readFile(join(root, f), 'utf8')
      return text.split('\n')
        .map((raw, i) => ({ line: i, raw }))
        .filter(({ raw }) => /^-\s*\[( |x|X)\]/.test(raw))
        .map(({ line, raw }) => ({
          line,
          done: /\[[xX]\]/.test(raw),
          text: raw.replace(/^-\s*\[[^\]]*\]\s*/, '').replace(/\*\*|`/g, '').trim(),
        }))
        .slice(0, 40)
    } catch { /* 没有就算了 */ }
  }
  return []
}

const GIT_CACHE = new Map() // dir -> { at, value }
const GIT_TTL = 60_000

/** 一个目录的 git 状态：分支 + 有没有未提交改动（不是 git 仓库就返回空） */
async function readGit(dir) {
  const hit = GIT_CACHE.get(dir)
  if (hit && Date.now() - hit.at < GIT_TTL) return hit.value
  const value = await readGitUncached(dir)
  GIT_CACHE.set(dir, { at: Date.now(), value })
  return value
}

async function readGitUncached(dir) {
  try {
    const branch = await execFileText('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], 1500)
    const status = await execFileText('git', ['-C', dir, 'status', '--porcelain'], 1500)
    return { branch: branch.trim() || null, dirty: status.trim().length > 0 }
  } catch {
    return {}
  }
}

/** 跑一个命令拿 stdout（有超时，失败就抛） */
function execFileText(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(String(stdout || ''))
    })
    child.on('error', reject)
  })
}

/** 最近 N 条 SSH 审计（一行一条 JSON） */
async function readSshAudit(limit = 8) {
  try {
    const raw = await readFile(join(PACKAGE_ROOT, 'data', 'ssh', 'audit.jsonl'), 'utf8')
    return raw.split('\n').filter(Boolean).slice(-limit).reverse()
      .map((line) => { try { return JSON.parse(line) } catch { return null } })
      .filter(Boolean)
  } catch {
    return []
  }
}

async function readProjects(root) {
  try {
    const entries = await readdir(root, { withFileTypes: true })
    const dirs = []
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue
      try {
        const st = await stat(join(root, e.name))
        dirs.push({ name: e.name, mtime: st.mtimeMs, dir: join(root, e.name) })
      } catch { /* 跳过读不到的 */ }
    }
    const top = dirs.sort((a, b) => b.mtime - a.mtime).slice(0, 12)
    // 并发取 git 状态（串行 12 次要 2 秒多）
    return await Promise.all(top.map(async (d) => {
      const { dir, ...rest } = d
      return { ...rest, ...(await readGit(dir)) }
    }))
  } catch {
    return []
  }
}

async function readRecent(root) {
  try {
    const entries = await readdir(root, { withFileTypes: true })
    const files = []
    for (const e of entries) {
      if (!e.isFile() || e.name.startsWith('.')) continue
      const st = await stat(join(root, e.name)).catch(() => null)
      if (st) files.push({ name: e.name, mtime: st.mtimeMs, size: st.size })
    }
    return files.sort((a, b) => b.mtime - a.mtime).slice(0, 8)
  } catch {
    return []
  }
}

/**
 * 读 DBX 桌面应用的连接清单。
 * 只取 id/name/type/host/port/database/ssl —— password 字段既不读也不返回。
 */
export async function readDbxConnections() {
  const dbPath = join(homedir(), 'Library', 'Application Support', 'com.dbx.app', 'dbx.db')
  let sqlite
  try {
    sqlite = await import('node:sqlite')
  } catch {
    return { ok: false, reason: 'node:sqlite 不可用', connections: [] }
  }
  try {
    const { DatabaseSync } = sqlite
    const db = new DatabaseSync(`file:${dbPath}?mode=ro`, { readOnly: true })
    const rows = db.prepare('select id, config_json from connections').all()
    // 连接 → 侧栏分组名；DBX 用「归档」这个组来收归档的连接
    const groupOf = new Map()
    const groupOrder = new Map()
    try {
      const layoutRow = db.prepare('select layout_json from sidebar_layout limit 1').get()
      const layout = JSON.parse(layoutRow?.layout_json || '{}')
      const groupNames = new Map((layout.groups || []).map((g) => [g.id, g.name]))
      let seq = 0
      const walk = (nodes, groupName) => {
        for (const n of nodes || []) {
          if (n.type === 'connection') {
            groupOf.set(n.id, groupName)
            if (!groupOrder.has(groupName)) groupOrder.set(groupName, seq++)
          } else if (n.type === 'group') walk(n.children, groupNames.get(n.id) || groupName)
          else walk(n.children, groupName)
        }
      }
      walk(layout.order, '')
    } catch { /* 读不到布局就当没有分组 */ }
    db.close()
    const connections = []
    for (const row of rows) {
      try {
        const cfg = JSON.parse(row.config_json)
        connections.push({
          id: row.id,
          name: cfg.name || '(未命名)',
          dbType: cfg.db_type || cfg.driver_profile || '',
          host: cfg.host || '',
          port: cfg.port || '',
          database: cfg.database || '',
          ssl: !!cfg.ssl,
          group: groupOf.get(row.id) || '',
          groupOrder: groupOrder.get(groupOf.get(row.id) || '') ?? 999,
          archived: (groupOf.get(row.id) || '') === '归档',
        })
      } catch { /* 单条解析失败就跳过 */ }
    }
    connections.sort((a, b) => a.name.localeCompare(b.name))
    return { ok: true, count: connections.length, connections }
  } catch (err) {
    return { ok: false, reason: err.message, connections: [] }
  }
}

async function sendFile(res, abs) {
  const body = await readFile(abs)
  res.writeHead(200, {
    'content-type': MIME[extname(abs)] || 'application/octet-stream',
    'cache-control': 'no-store',
  })
  res.end(body)
}

function sendJson(res, code, data) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(data))
}

function sendText(res, code, text) {
  res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' })
  res.end(text)
}


/** 表名索引（一次读进内存，197k 行），供搜索用。 */
let TABLE_INDEX = null

async function loadTableIndex() {
  if (TABLE_INDEX) return TABLE_INDEX
  try {
    const raw = await readFile(join(PACKAGE_ROOT, 'data', 'tables.idx.tsv'), 'utf8')
    TABLE_INDEX = raw.split('\n').filter(Boolean).map((line) => {
      const tab = line.indexOf('\t')
      return { connId: line.slice(0, tab), full: line.slice(tab + 1) }
    })
    return TABLE_INDEX
  } catch {
    TABLE_INDEX = []
    return TABLE_INDEX
  }
}

/** 字段文件很大（最大 25MB），解析一次留在内存里，别每次请求都读盘。 */
const COLUMN_CACHE = new Map()

async function loadColumns(connId) {
  if (COLUMN_CACHE.has(connId)) return COLUMN_CACHE.get(connId)
  const raw = await readFile(join(PACKAGE_ROOT, 'data', 'columns', `${connId}.json`), 'utf8')
  const data = JSON.parse(raw)
  const map = data?.columns || {}
  COLUMN_CACHE.set(connId, map)
  return map
}

/** 最近几轮对话，拼成一段给新会话当前情。 */
async function recentChat(limit = 10, connId = 'default') {
  const rows = await readChatLog(limit * 2, connId)
  if (!rows.length) return ''
  const lines = rows.map((r) => `${r.role === 'user' ? '我' : '乐遇'}：${String(r.text || '').replace(/\s+/g, ' ').slice(0, 160)}`)
  return ['（前情提要）', ...lines].join('\n')
}

/** 工作台自己的聊天记录（data/chat.jsonl）。 */
function chatFile(connId) {
  const key = String(connId || 'default').replace(/[^\w-]/g, '')
  return join(PACKAGE_ROOT, 'data', 'chat', `${key}.jsonl`)
}

async function readChatLog(limit = 60, connId = 'default') {
  try {
    const raw = await readFile(chatFile(connId), 'utf8')
    return raw.split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean)
      .slice(-limit)
  } catch {
    return []
  }
}

async function appendChat(entry) {
  try {
    const file = chatFile(entry.connId)
    await mkdir(join(PACKAGE_ROOT, 'data', 'chat'), { recursive: true })
    const prev = await readFile(file, 'utf8').catch(() => '')
    const lines = prev.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
    const last = lines[lines.length - 1]
    // 同角色同文本不重复记（轮询会反复读到同一条回复）
    if (last && last.role === entry.role && last.text === entry.text) return
    await appendFile(file, JSON.stringify(entry) + '\n', 'utf8')
  } catch { /* 记不上不影响主流程 */ }
}

/** 会话历史：最近若干条 user / assistant 消息。 */
function sessionHistory(sessionId) {
  try {
    const known = findRecBySession(sessionId)
    const rec = known ? sessionOf(known) : sessionById(sessionId)
    if (!rec) return { ok: false, sessionId, reason: '这条会话没打开', items: [] }
    const events = eventsOf(rec)
    const items = []
    for (const ev of events) {
      const type = String(ev?.type || ev?.kind || '')
      const isUser = type.includes('user') && type.includes('message')
      const isAssistant = type.includes('assistant')
      if (!isUser && !isAssistant) continue
      let text = eventText(ev)
      if (!text) continue
      // 跳过我们自己投递时的提示语噪音（提问后面挂的索引提示不算人说的话）
      if (isUser) {
        text = stripHint(text)
        if (isInjectedText(text)) continue
      }
      items.push({ role: isUser ? 'user' : 'assistant', text: text.slice(0, 2000) })
    }
    return { ok: true, sessionId, items: items.slice(-30) }
  } catch (err) {
    return { ok: false, sessionId, reason: err.message, items: [] }
  }
}

/** 从会话记录里捞最后一条助手消息的正文。 */
/** 从一条事件里抠出正文（结构可能是 data.content 或 data.message.content）。 */
function eventText(ev) {
  const cands = [ev?.data?.message, ev?.data, ev?.message, ev]
  for (const c of cands) {
    if (!c || typeof c !== 'object') continue
    const parts = c.content || c.parts
    if (!Array.isArray(parts)) continue
    const text = parts
      // 只留正文：thinking / reasoning / tool 一类全部丢掉
      .filter((x) => x && (x.type === 'text') && !x.thinking && !x.reasoning)
      .map((x) => String(x.text || ''))
      .join('')
      .trim()
    if (text) return text
  }
  return ''
}

/** 从会话对象里取出事件列表（log 的形状不确定，逐个试）。 */
function eventsOf(session) {
  if (!session || typeof session !== 'object') return []
  const log = session.log
  const tries = [
    () => log?.entries?.(),
    () => log?.events?.(),
    () => log?.records?.(),
    () => log?.toArray?.(),
    () => log?.entries,
    () => log?.events,
    () => log?.items,
    () => session.events,
    () => session.entries,
  ]
  for (const t of tries) {
    try {
      const v = t()
      if (Array.isArray(v)) return v
    } catch { /* 换下一个 */ }
  }
  // 最后一种：log 本身像数组（有 length 和 at）
  try {
    if (log && typeof log.length === 'number') {
      const out = []
      for (let i = 0; i < log.length; i++) out.push(typeof log.at === 'function' ? log.at(i) : log[i])
      return out
    }
  } catch { /* 放弃 */ }
  return []
}

function sessionOf(rec) {
  try {
    const h = rec?.handle
    const cands = [h?.session, h?.agent?.session, h?.agent?.session?.session]
    return cands.find((x) => x && typeof x === 'object') || null
  } catch { return null }
}

/** 按会话 id 反查它在会话表里的记录。 */
function findRecBySession(sessionId) {
  for (const rec of SESSIONS.values()) if (rec.sessionId === sessionId) return rec
  return null
}

function lastReply(sessionId) {
  try {
    const known = findRecBySession(sessionId)
    const rec = known ? sessionOf(known) : sessionById(sessionId)
    const events = eventsOf(rec)
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      const type = String(ev?.type || ev?.kind || '')
      if (!type.includes('assistant')) continue
      const text = eventText(ev)
      if (text) return { ok: true, sessionId, text: text.slice(0, 4000), seq: ev.seq ?? i }
    }
    // 没读到消息时，看看最后一轮是不是失败了——把原因带出去
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (String(ev?.type || '') !== 'turn/end') continue
      const err = ev?.data?.reason?.error?.message
      if (err) return { ok: false, sessionId, reason: `那一轮出错：${err}`, count: events.length }
      break
    }
    return { ok: false, sessionId, reason: '还没读到助手消息', count: events.length }
  } catch (err) {
    return { ok: false, sessionId, reason: err.message }
  }
}

// 固定会话：面板里所有提问都进这一条（id 可从 data/session-target.json 换）
let PINNED = { id: '', handle: null, lastSeq: -1 }
let PINNED_RESUME = null   // 正在跑的 resume：并发请求共用一次加载，别重复 resume 同一条会话

/** 目标会话 id：读 data/session-target.json；文件缺失或内容坏了就用 PARENT_SESSION。 */
async function pinnedSessionId() {
  try {
    const raw = await readFile(PINNED_TARGET_FILE, 'utf8')
    const id = String(JSON.parse(raw)?.sessionId || '').trim()
    if (/^session-[\w-]{8,64}$/.test(id)) return id
    WB_ERROR = `session-target.json 里的 sessionId 不合法：${id || '(空)'}`
  } catch (err) {
    // 文件不存在是正常情况（用默认值）；读坏或解析失败才记一笔
    if (err?.code !== 'ENOENT') WB_ERROR = `读 session-target.json 失败：${err.message}`
  }
  return PARENT_SESSION
}

/** 目标会话的状态槽：换了目标会话就重置 lastSeq，免得串到上一条的进度。 */
function pinnedState(id) {
  if (PINNED.id !== id) PINNED = { id, handle: null, lastSeq: -1 }
  return PINNED
}

/** 固定会话当前活着就给 agent（只查不加载）。 */
/** 读 data/session-target.json 里登记的固定会话 id（只读文件，不 resume） */
async function readPinnedId() {
  try {
    const raw = await readFile(PINNED_TARGET_FILE, 'utf8')
    return String(JSON.parse(raw)?.sessionId || '')
  } catch {
    return ''
  }
}

async function livePinned() {
  const id = await pinnedSessionId()
  const st = pinnedState(id)
  const agent = HOST.agents?.get?.(id)
  return agent ? { id, st, agent } : null
}

/**
 * 取固定会话的 agent：先看活没活，没活就 resume。
 * resume 出来的 handle 缓存在 PINNED 里（绝不 dispose）；下次仍先 get 确认还活着。
 * 失败时把原因记到 WB_ERROR 并返回 error，让调用方回退到旧逻辑。
 */
async function pinnedAgent() {
  const id = await pinnedSessionId()
  const st = pinnedState(id)
  const live = HOST.agents?.get?.(id)
  if (live) return { id, st, agent: live }
  if (typeof HOST.agents?.resume !== 'function') {
    WB_ERROR = 'agents.resume 不可用，固定会话没开起来'
    return { id, error: WB_ERROR }
  }
  try {
    PINNED_RESUME ??= HOST.agents.resume({ resumeSessionId: id })
    const handle = await PINNED_RESUME
    st.handle = handle
    WB_ERROR = ''
    return { id, st, agent: handle.agent, resumed: true }
  } catch (err) {
    WB_ERROR = `resume ${id} 失败：${err.message}`
    return { id, error: WB_ERROR }
  } finally {
    PINNED_RESUME = null
  }
}

/** 按 id 取会话对象：会话表优先；固定会话若还没进表，就从它缓存的 handle 上拿。 */
function sessionById(sessionId) {
  const live = HOST.sessions?.get?.(sessionId)
  if (live) return live
  if (PINNED.id === sessionId) return PINNED.handle?.agent?.session || null
  return null
}

/** 去掉提问后面附的索引提示，只留人说的话。 */
function stripHint(text) {
  if (!text.endsWith(QUERY_HINT)) return text
  return text.slice(0, -QUERY_HINT.length).trimEnd()
}

// 会话里的用户消息还混着宿主注入的提示，这些不是人说的话，面板里不显示
const INJECTED_PREFIXES = [
  'MNEMON RUNTIME MEMORY SNAPSHOT',
  '<system-reminder>',
  'Time sampled while preparing turn',
]

function isInjectedText(text) {
  return INJECTED_PREFIXES.some((prefix) => text.startsWith(prefix))
}

/** 投递日志：一行一条，方便事后对账。 */
async function logDelivery(entry) {
  try {
    const dir = join(PACKAGE_ROOT, 'data')
    await mkdir(dir, { recursive: true })
    await appendFile(join(dir, 'deliver.log'), JSON.stringify(entry) + '\n', 'utf8')
  } catch { /* 记日志失败不影响投递 */ }
}

/** 会话清单：id + 标题（拿不到标题就给短 id）。 */
function listSessions() {
  try {
    const raw = HOST.sessions?.list?.() || []
    return raw.map((s) => {
      const id = String(s?.id ?? s)
      let title = ''
      try {
        const rec = HOST.sessions.get?.(id)
        title = HOST.sessionTitle?.get?.(rec) || ''
      } catch { /* 没标题就算了 */ }
      return { id, title: title || id.slice(-8) }
    })
  } catch {
    return []
  }
}

/**
 * 工作台自己的常驻助手会话：插件启动时造一条，之后所有面板消息都进它。
 * 这样不依赖「用户点开某条会话」——那正是之前发不出去的原因。
 */
// 每条连接一个常驻会话；最多同时留 MAX_SESSIONS 个（超了关最旧的）
const SESSIONS = new Map()   // connId -> { handle, sessionId, lastSeq, fresh }
const MAX_SESSIONS = 3

/** 按连接取会话：第一次用到就造一条，之后一直用它；同时最多留 MAX_SESSIONS 条。 */
async function ensureSession(connId) {
  const key = String(connId || 'default')
  const hit = SESSIONS.get(key)
  if (hit) { hit.touched = Date.now(); return hit }
  try {
    const agents = HOST.agents
    if (!agents?.create) { WB_ERROR = 'agents.create 不可用'; return null }
    const sessionId = `session-wb-${key.slice(0, 8)}-${Date.now().toString(36)}`
    const ids = (HOST.sessions?.list?.() || []).map((x) => String(x?.id ?? x)).filter(Boolean)
    const handle = await agents.create({
      sessionId,
      meta: {
        cwd: rootDir(),
        parentSession: ids.includes(PARENT_SESSION) ? PARENT_SESSION : ids[ids.length - 1],
        origin: 'subagent',
        isSeeded: false,
        delegationDepth: 0,
      },
      seed: [],
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
    const rec = { handle, sessionId, lastSeq: -1, fresh: true, touched: Date.now(), connId: key }
    SESSIONS.set(key, rec)
    WB_ERROR = ''
    if (SESSIONS.size > MAX_SESSIONS) {
      let oldestKey = null, oldest = Infinity
      for (const [k, v] of SESSIONS) if (k !== key && v.touched < oldest) { oldest = v.touched; oldestKey = k }
      if (oldestKey) {
        const oldRec = SESSIONS.get(oldestKey)
        try { await oldRec.handle?.dispose?.() } catch { /* 关不掉就算了 */ }
        SESSIONS.delete(oldestKey)
      }
    }
    return rec
  } catch (err) {
    WB_ERROR = err.message
    return null
  }
}

let WB_ERROR = ''


/** 找一条活着的会话；给了 id 就用它，否则挑最新的一个。 */
function pickAgent(sessionId) {
  try {
    if (sessionId) {
      const a = HOST.agents?.get?.(String(sessionId))
      if (a) return { agent: a, id: String(sessionId) }
    }
    const ids = (HOST.sessions?.list?.() || []).map((s) => String(s?.id ?? s)).filter(Boolean)
    for (let i = ids.length - 1; i >= 0; i--) {
      const a = HOST.agents?.get?.(ids[i])
      if (a) return { agent: a, id: ids[i] }
    }
  } catch { /* 服务不在就当成没找到 */ }
  return null
}

/** 读请求体（限 64KB）。 */
async function readBody(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 65536) throw new Error('body too large')
  }
  try { return JSON.parse(raw || '{}') } catch { return {} }
}

/** 面板消息队列：一行一条 JSON，只追加。 */
async function appendInbox(text, refs) {
  const dir = join(PACKAGE_ROOT, 'data')
  const file = join(dir, 'inbox.jsonl')
  await mkdir(dir, { recursive: true })
  const existing = await readFile(file, 'utf8').catch(() => '')
  const id = existing.split('\n').filter(Boolean).length + 1
  const line = JSON.stringify({ id, at: new Date().toISOString(), text, refs: refs || null, done: false })
  await appendFile(file, line + '\n', 'utf8')
  return id
}

/** 读队列；done=false 只看未处理的。 */
async function readInbox(includeDone) {
  const file = join(PACKAGE_ROOT, 'data', 'inbox.jsonl')
  const raw = await readFile(file, 'utf8').catch(() => '')
  return raw.split('\n').filter(Boolean)
    .map((l) => { try { return JSON.parse(l) } catch { return null } })
    .filter(Boolean)
    .filter((x) => includeDone || !x.done)
}
