#!/usr/bin/env node
// 查 EdgeEver 知识库（笔记本「环境档案」「知识库」等）——不用开浏览器，走它的 HTTP MCP。
// 用法：node scripts/eev-search.mjs <关键词> [条数]
// 环境变量：EDGEEVER_URL（默认 http://127.0.0.1:8787）、EDGEEVER_TOKEN
const BASE = process.env.EDGEEVER_URL || 'http://127.0.0.1:8787'

// token 不进仓库：优先环境变量，其次读本地未跟踪的 data/edgeever-token
const tokenFromEnv = process.env.EDGEEVER_TOKEN || ''
let TOKEN = tokenFromEnv
if (!TOKEN) {
  try {
    TOKEN = (await import('node:fs')).readFileSync(new URL('../data/edgeever-token', import.meta.url), 'utf8').trim()
  } catch {
    console.error('缺少 EdgeEver token：设置 EDGEEVER_TOKEN，或把 token 写到 data/edgeever-token（该文件已被 .gitignore 忽略）')
    process.exit(1)
  }
}
const q = process.argv[2]
const limit = Number(process.argv[3]) || 5

if (!q) {
  console.error('用法：node scripts/eev-search.mjs <关键词> [条数]')
  process.exit(1)
}

const rpc = async (method, params) => {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const data = await res.json()
  if (data.error) throw new Error(data.error.message || 'EdgeEver MCP 调用失败')
  return data.result
}

const call = async (name, args) => {
  const result = await rpc('tools/call', { name, arguments: args })
  const text = result?.content?.[0]?.text || '{}'
  return JSON.parse(text)
}

const main = async () => {
  const found = await call('search_memos', { query: q, limit })
  const memos = found.memos || []
  if (!memos.length) {
    console.log(`没有命中「${q}」`)
    return
  }
  for (const m of memos) {
    console.log(`\n## ${m.title}`)
    console.log(`  id: ${m.id}  notebook: ${m.notebookId}`)
    const detail = await call('get_memo', { memoId: m.id })
    const body = detail?.memo?.contentMarkdown || detail?.memo?.excerpt || ''
    console.log(String(body).slice(0, 1200))
  }
}

main().catch((err) => {
  console.error(`查询失败：${err.message}`)
  process.exit(1)
})
