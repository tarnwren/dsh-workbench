// export-edgeever.mjs —— 把 EdgeEver「知识库」笔记本导出成 Markdown 落到 work/知识/导出/<日期>/。
// 用法：node scripts/export-edgeever.mjs
// 为什么：真源在 EdgeEver（2026-11-28 定），文件只是备份；每天导一份，EdgeEver 出事知识不丢。
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const KNOWLEDGE = join(ROOT, '..', '知识')
const OUT_ROOT = join(KNOWLEDGE, '导出')

/** 从 知识/ 旁边的配置文件或环境变量取实例地址与 token */
async function readConfig() {
  const url = process.env.EDGEEVER_URL || 'http://127.0.0.1:8787'
  let token = process.env.EDGEEVER_TOKEN || ''
  if (!token) {
    // 从 MCP 配置里读（唯一存放 token 的地方，不再复制一份）
    const raw = await readFile(join(ROOT, '..', '.dsh', 'mcp.json'), 'utf8').catch(() => '{}')
    const cfg = JSON.parse(raw)
    const auth = cfg?.edgeever?.headers?.Authorization || ''
    token = String(auth).replace(/^Bearer\s+/i, '')
  }
  if (!token) throw new Error('找不到 EdgeEver token：设置 EDGEEVER_TOKEN 或在 .dsh/mcp.json 里配 edgeever')
  return { url, token }
}

const safeName = (s) => String(s || 'untitled').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120)

async function api(base, token, path) {
  const res = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) throw new Error(`${path} → HTTP ${res.status}`)
  return res.json()
}

const { url, token } = await readConfig()
const { notebooks } = await api(url, token, '/api/v1/notebooks')
const target = (notebooks || []).find((nb) => nb.name === '知识库')
if (!target) throw new Error('EdgeEver 里没有名为「知识库」的笔记本')

const { memos } = await api(url, token, `/api/v1/memos?notebookId=${encodeURIComponent(target.id)}&limit=100`)
const day = new Date().toISOString().slice(0, 10)
const outDir = join(OUT_ROOT, day)
await mkdir(outDir, { recursive: true })

let written = 0
for (const item of memos || []) {
  const { memo } = await api(url, token, `/api/v1/memos/${encodeURIComponent(item.id)}`)
  const md = memo?.contentMarkdown ?? ''
  await writeFile(join(outDir, `${safeName(memo?.title || item.id)}.md`), md)
  written += 1
}
console.log(`导出完成：${written} 篇 → ${outDir}`)
