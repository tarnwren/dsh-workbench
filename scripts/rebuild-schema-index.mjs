// rebuild-schema-index.mjs —— 用「DBX 连接清单 + data/schema/<id>.json 缓存」重建 data/schema/index.json。
// 用法：node scripts/rebuild-schema-index.mjs [host:port]
// 背景：老索引是 11-23 一把抓的，连接增减后就不准了；这个脚本每次都从当前事实重建。
import { readFile, writeFile, readdir } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SCHEMA_DIR = join(ROOT, 'data', 'schema')
const HOST = process.argv[2] || '127.0.0.1:55953'

const dbx = await fetch(`http://${HOST}/workbench/api/db`).then((r) => r.json())
const conns = dbx.connections || []

let files = []
try { files = (await readdir(SCHEMA_DIR)).filter((f) => f.endsWith('.json') && f !== 'index.json') } catch { files = [] }
const cached = new Map()
for (const f of files) {
  try {
    const d = JSON.parse(await readFile(join(SCHEMA_DIR, f), 'utf8'))
    cached.set(f.replace('.json', ''), d)
  } catch { /* 坏文件跳过 */ }
}

const connections = conns.map((c) => {
  const detail = cached.get(c.id)
  const databases = (detail?.databases || []).map((db) => ({
    name: db.name,
    tableCount: (db.schemas || []).reduce((n, sc) => n + (sc.tables || []).length, 0),
  }))
  const entry = {
    id: c.id,
    name: c.name,
    dbType: c.dbType,
    host: c.host,
    port: c.port,
    database: c.database,
    group: c.group,
    archived: c.archived,
    ok: databases.length > 0,
    databases,
  }
  if (!databases.length) entry.error = detail?.liveError || '还没抓到（展开这条连接时会现取）'
  return entry
})

await writeFile(join(SCHEMA_DIR, 'index.json'), JSON.stringify({ version: 2, at: new Date().toISOString(), connections }, null, 1))
const ok = connections.filter((c) => c.ok).length
console.log(`索引重建完成：连接 ${connections.length} 条，其中 ${ok} 条有库清单（${connections.length - ok} 条待抓/连不上）`)
