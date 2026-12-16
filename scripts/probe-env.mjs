// probe-env.mjs —— 一次性摸清一个环境的机器事实（只读），给环境档案用。
// 用法：node scripts/probe-env.mjs --node <节点名>
// 输出：/tmp/env-probe/<节点名>.json + 屏幕摘要
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { Client } from 'ssh2'

const cfg = JSON.parse(await readFile(new URL('../data/ssh.json', import.meta.url), 'utf8'))
const key = await readFile(cfg.privateKey)
const args = process.argv.slice(2)
const get = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : '' }
const wantNode = get('--node')

const clean = (s) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\r/g, '')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const conn = new Client()
let buf = ''
let stream
function waitFor(re, ms = 20000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const t = setInterval(() => {
      if (re.test(clean(buf))) { clearInterval(t); resolve(true); return }
      if (Date.now() - t0 > ms) { clearInterval(t); reject(new Error(`等 ${re} 超时：${clean(buf).slice(-300)}`)) }
    }, 120)
  })
}
async function send(text, re, ms, label) { buf = ''; stream.write(text); if (re) await waitFor(re, ms, label) }

/** 确保回到菜单根（Opt> 或 [Host]>），不在 shell 里瞎发 */
async function backToMenu() {
  for (let i = 0; i < 6; i += 1) {
    const screen = clean(buf)
    if (/Opt>\s*$/.test(screen) || /\[Host\]>\s*$/.test(screen)) return true
    buf = ''
    stream.write('b\r')
    await sleep(700)
  }
  return false
}

const CMD = [
  'hostname',
  'whoami',
  "sudo docker ps --format '{{.Names}}' 2>/dev/null | tr '\\n' ' '",
  "ss -ltnp 2>/dev/null | grep -oE ':(80|443|8080|8898|18898|8848|8389|1883|3306|5432|15432|6379|9092|9000|8012|9004|7000|18687|6000)\\b' | sort -u | tr '\\n' ' '",
  'ls /data/backend/apps 2>/dev/null | tr "\\n" " "; ls /data/frontend/apps 2>/dev/null | tr "\\n" " "',
].join('; ')

try {
  await new Promise((res, rej) => conn.on('ready', res).on('error', rej).connect({
    host: cfg.host, port: cfg.port, username: cfg.username, privateKey: key, readyTimeout: 20000,
  }))
  stream = await new Promise((res, rej) => conn.shell({ term: 'xterm-256color', cols: 200, rows: 60 }, (e, s) => (e ? rej(e) : res(s))))
  stream.on('data', (d) => { buf += d.toString('utf8') })
  await waitFor(/Opt>/, 25000)

  await send('g\r', /输入 g\+节点ID|Opt>/, 15000)
  const nodes = []
  for (const line of clean(buf).split('\n')) {
    const m = /^\s*[├└│─\s]*(\d+)\.(.+?)\((\d+)\)\s*$/.exec(line)
    if (m) nodes.push({ id: Number(m[1]), name: m[2].trim(), count: Number(m[3]) })
  }
  const node = nodes.find((n) => n.name.includes(wantNode))
  if (!node) throw new Error(`没找到节点 ${wantNode}`)
  console.log(`节点: ${node.name}(${node.count})`)

  await send(`g${node.id}\r`, /总数量：\d+/, 20000)
  const assets = []
  for (const line of clean(buf).split('\n')) {
    const cells = line.split('|').map((c) => c.trim())
    if (cells.length >= 3 && /^\d+$/.test(cells[0])) assets.push({ id: Number(cells[0]), name: cells[1], ip: cells[2] })
  }
  console.log(`资产: ${assets.length} 台`)

  const results = []
  for (const asset of assets) {
    const one = { ...asset, ok: false, raw: '' }
    // 公网入口/网关类资产不进容器探测（不在内网、跑不了 docker）
    if (/^\d+\.\d+\.\d+\.\d+$/.test(asset.ip) && !/^\d+\.\d+\.\d+\.\d+$/.test(asset.ip)) { /* noop */ }
    try {
      if (!(await backToMenu())) throw new Error('回不到菜单')
      buf = ''
      stream.write(`g${node.id}\r`)
      await waitFor(/总数量：\d+/, 20000, '节点资产表')
      await sleep(500)
      // 用 /IP 搜索：菜单会过滤出一行，再输那一行的 ID 登录
      await send(`/${asset.ip}\r`, /总数量：|搜索：/, 20000)
      await sleep(800)
      const filtered = []
      for (const line of clean(buf).split('\n')) {
        const cells = line.split('|').map((c) => c.trim())
        if (cells.length >= 3 && /^\d+$/.test(cells[0])) filtered.push({ id: Number(cells[0]), name: cells[1], ip: cells[2] })
      }
      const hit = filtered.find((a) => a.ip === asset.ip) || filtered[0]
      if (!hit) throw new Error('搜索没命中资产')
      buf = ''
      stream.write(`${hit.id}\r`)
      await waitFor(/[$#] $|ID>\s*$/, 25000, 'shell 或账号选择')
      await sleep(800)
      if (/ID>\s*$/.test(clean(buf))) {
        const rows = [...clean(buf).matchAll(/^\s*(\d+)\s*\|\s*(\S+)\s*\|/gm)].map((m) => ({ id: m[1], name: m[2] }))
        const want = rows.find((r) => /^root$/i.test(r.name)) || rows.find((r) => /^ops$/i.test(r.name)) || rows[0]
        buf = ''
        stream.write(`${want ? want.id : 2}\r`)
        await sleep(2500)
      }
      let ready = false
      for (let i = 0; i < 5 && !ready; i += 1) {
        buf = ''
        stream.write('echo __READY__\r')
        try { await waitFor(/__READY__/, 5000); ready = true } catch { await sleep(1000) }
      }
      if (!ready) throw new Error('没进 shell')
      buf = ''
      stream.write(`${CMD}; echo __M$(date +%s%N)__\r`)
      await waitFor(/__M\d{10,}__/, 60000)
      one.ok = true
      one.raw = clean(buf).replace(/__M\d{10,}__/g, '').split('\n').filter((l) => l.trim() && !/^__READY__$/.test(l.trim())).join('\n').slice(-1500)
      console.log(`  ✓ ${asset.name} (${asset.ip})`)
      stream.write('exit\r')
      await sleep(800)
    } catch (err) {
      one.error = String(err.message || err).slice(0, 200)
      console.log(`  ✗ ${asset.name} (${asset.ip}) — ${one.error}`)
      try { stream.write('b\r') } catch {}
      await sleep(800)
    }
    results.push(one)
  }

  await mkdir('/tmp/env-probe', { recursive: true })
  const out = { env: node.name, nodeId: node.id, at: new Date().toISOString(), node: { ...node, assets, results } }
  await writeFile(`/tmp/env-probe/${node.name.replace(/[\/\\]/g, '_')}.json`, JSON.stringify(out, null, 1))
  console.log(`写出 /tmp/env-probe/${node.name}.json`)
} catch (err) {
  console.error('probe 失败:', err.message)
  process.exitCode = 1
} finally {
  try { stream?.end() } catch {}
  conn.end()
}
