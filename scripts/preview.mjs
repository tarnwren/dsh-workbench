// 本地预览：把 dist 和 data 里的真实缓存一起端出来，给浏览器验页面用。
// 端口固定 8982 —— 这个项目的所有本地调试都走这一个端口，别再另起。
// 已在跑就直接用（preflight 会先探一下），不要重复启动。
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { join, extname, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createReleaseService } from '../lib/release/index.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DIST = join(ROOT, 'dist')
const DATA = join(ROOT, 'data')
// 调试对话态时可以塞一份假历史，不必再开第二个端口：WB_HISTORY=/tmp/h.json node scripts/preview.mjs
const HISTORY = process.env.WB_HISTORY || ''

const PORT = 8982
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }

const json = (res, obj) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}
const readJson = (path, fallback) => readFile(path, 'utf8').then(JSON.parse).catch(() => fallback)


let __previewRelease = null
function getPreviewRelease() {
  if (!__previewRelease) __previewRelease = createReleaseService({ root: ROOT })
  return __previewRelease
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const path = url.pathname.replace(/^\/workbench/, '') || '/'

  // 发版页预览用的只读接口（start/confirm/rollback 等写接口不在 preview 里接，防止本地预览误触发发版）
  if (path.startsWith('/api/release/')) {
    try {
      const release = getPreviewRelease()
      if (path === '/api/release/projects') return json(res, await release.projects())
      if (path === '/api/release/history') return json(res, { ok: true, items: await release.history(url.searchParams.get('projectId') || '', url.searchParams.get('env') || '') })
      if (path === '/api/release/active') return json(res, { ok: true, tasks: await release.active() })
      if (path === '/api/release/config') return json(res, await release.getConfig())
      const lm = path.match(/^\/api\/release\/([^/]+)\/log$/)
      if (lm) return json(res, await release.logOf(decodeURIComponent(lm[1]), Number(url.searchParams.get('from') || 0)))
      const gm = path.match(/^\/api\/release\/([^/]+)$/)
      if (gm) return json(res, await release.getRelease(decodeURIComponent(gm[1])))
    } catch (e) {
      return json(res, { ok: false, reason: String(e?.message || e) })
    }
    return json(res, { ok: false, reason: 'preview 只读：这个发版接口不在预览里' })
  }
  if (path === '/api/db') return json(res, await readJson(join(DATA, 'db-fallback.json'), { connections: [] }))
  if (path === '/api/schema') return json(res, await readJson(join(DATA, 'schema/index.json'), { connections: [] }))
  if (path === '/api/schema/one') {
    const id = url.searchParams.get('id')
    return json(res, await readJson(join(DATA, 'schema', `${id}.json`), { databases: [] }))
  }
  if (path === '/api/columns') {
    const id = url.searchParams.get('id')
    const key = url.searchParams.get('key')
    const d = await readJson(join(DATA, 'columns', `${id}.json`), null)
    if (!d) return json(res, { ok: false, columns: [], reason: '没有缓存' })
    return json(res, { ok: true, columns: (d.columns && d.columns[key]) || [] })
  }
  if (path === '/api/search') {
    const q = (url.searchParams.get('q') || '').toLowerCase()
    const prefix = (url.searchParams.get('prefix') || '').toLowerCase()
    if (!q && !prefix) return json(res, { ok: true, items: [] })
    const raw = await readFile(join(DATA, 'tables.idx.tsv'), 'utf8').catch(() => '')
    const items = []
    for (const line of raw.split('\n')) {
      if (!line) continue
      const tab = line.indexOf('\t')
      const connId = line.slice(0, tab)
      const full = line.slice(tab + 1)
      if (prefix && !full.toLowerCase().startsWith(prefix)) continue
      if (q && !full.toLowerCase().includes(q)) continue
      items.push({ connId, full })
      if (items.length >= 40) break
    }
    return json(res, { ok: true, items })
  }
  if (path === '/api/history') {
    const canned = HISTORY ? await readJson(HISTORY, null) : null
    return json(res, canned || { ok: true, items: [] })
  }
  if (path === '/api/reply') return json(res, { ok: false, reason: '自检' })
  if (path === '/api/ask') return json(res, { ok: true })

  // 原型页也一起端出来：/prototype/xxx.html
  if (path.startsWith('/prototype/')) {
    const file = join(ROOT, 'prototype', path.slice('/prototype/'.length))
    try {
      const body = await readFile(file)
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'text/html; charset=utf-8' })
      return res.end(body)
    } catch {
      res.writeHead(404)
      return res.end('nf')
    }
  }

  const file = path === '/' ? '/index.html' : path
  try {
    const body = await readFile(join(DIST, file))
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' })
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end('nf')
  }
})

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用：多半是上一次的预览还在跑。直接用它，或先关掉再启动。`)
    process.exit(0)
  }
  throw err
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`preview: http://127.0.0.1:${PORT}/workbench/${HISTORY ? `（历史取自 ${HISTORY}）` : ''}`)
})
