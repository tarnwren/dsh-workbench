// ssh-exec.mjs —— 通过堡垒机在指定资产上跑一条命令（乐遇自己的排障通道）。
//
// 用法：
//   node scripts/ssh-exec.mjs --node <节点名> --asset <资产名> --cmd "hostname; docker ps"
//   node scripts/ssh-exec.mjs --nodes                     # 列出所有节点
//   node scripts/ssh-exec.mjs --node <节点名> --assets   # 列出该节点资产
//
// 关键教训（2026-11-28 实测）：
//   1. 节点 ID / 资产 ID 是**会话内**编号，换个连接就变了——必须按名字现查，不能缓存 ID；
//   2. 登录后可能弹 `ID>` 让你选资产账号（dev/ops…），要自动选一个；
//   3. 工作台面板里那个 pty 是共享的，脚本操作会和人抢——所以排障另起独立连接。
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { Client } from 'ssh2'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const cfg = JSON.parse(await readFile(join(ROOT, 'data', 'ssh.json'), 'utf8'))

const args = process.argv.slice(2)
const get = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined }
const has = (f) => args.includes(f)
const nodeMatch = get('--node')
const assetMatch = get('--asset')
const cmd = get('--cmd')
const wantNodes = has('--nodes')
const wantAssets = has('--assets')

const conn = new Client()
let buf = ''
let stream

const clean = (s) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\r/g, '')

function waitFor(re, timeoutMs = 20000, label = String(re)) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const timer = setInterval(() => {
      if (re.test(clean(buf))) { clearInterval(timer); resolve(true); return }
      if (Date.now() - t0 > timeoutMs) {
        clearInterval(timer)
        reject(new Error(`等「${label}」超时。屏幕尾部：\n${clean(buf).slice(-500)}`))
      }
    }, 120)
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function send(text, re, timeoutMs, label) {
  buf = ''
  stream.write(text)
  if (re) await waitFor(re, timeoutMs, label)
}

/** 解析 `2.交付期(738)` 这类节点行 */
function parseNodes(text) {
  const out = []
  for (const line of clean(text).split('\n')) {
    const m = /^\s*[├└│─\s]*(\d+)\.(.+?)\((\d+)\)\s*$/.exec(line)
    if (m) out.push({ id: Number(m[1]), name: m[2].trim(), count: Number(m[3]) })
  }
  return out
}

/** 解析资产表行：`  4  | 名称 | IP | 平台 | 组织 | 备注` */
function parseAssets(text) {
  const out = []
  for (const line of clean(text).split('\n')) {
    const cells = line.split('|').map((c) => c.trim())
    if (cells.length < 3) continue
    if (!/^\d+$/.test(cells[0])) continue
    out.push({ id: Number(cells[0]), name: cells[1], ip: cells[2] })
  }
  return out
}

const pick = (list, needle) => {
  const n = String(needle || '').toLowerCase()
  return list.find((x) => x.name.toLowerCase().includes(n)) || list.find((x) => (x.ip || '').includes(needle))
}

try {
  const key = await readFile(cfg.privateKey)
  await new Promise((res, rej) => conn.on('ready', res).on('error', rej).connect({
    host: cfg.host, port: cfg.port, username: cfg.username, privateKey: key, readyTimeout: 20000,
  }))
  stream = await new Promise((res, rej) => conn.shell({ term: 'xterm-256color', cols: 200, rows: 60 }, (e, s) => (e ? rej(e) : res(s))))
  stream.on('data', (d) => { buf += d.toString('utf8') })

  await waitFor(/Opt>/, 25000, 'Opt 菜单')

  // 列节点
  // 节点树没有"总数量"行，靠结尾提示或菜单提示符判断
  await send('g\r', /输入 g\+节点ID|Opt>/, 15000, '节点树')
  const nodes = parseNodes(buf)
  if (wantNodes || !nodeMatch) {
    for (const n of nodes) console.log(`${n.id}\t${n.name}(${n.count})`)
    if (!nodeMatch) { stream.end(); conn.end(); process.exit(0) }
  }
  const node = pick(nodes, nodeMatch)
  if (!node) throw new Error(`没找到节点「${nodeMatch}」`)
  console.log(`# 节点：${node.name} (id=${node.id})`)

  // 列资产
  await send(`g${node.id}\r`, /总数量：\d+/, 20000, '资产表')
  const assets = parseAssets(buf)
  if (wantAssets || !assetMatch) {
    for (const a of assets) console.log(`${a.id}\t${a.name}\t${a.ip}`)
    if (!assetMatch) { stream.end(); conn.end(); process.exit(0) }
  }
  const asset = pick(assets, assetMatch)
  if (!asset) throw new Error(`节点「${node.name}」下没找到资产「${assetMatch}」`)
  console.log(`# 资产：${asset.name} (${asset.ip}, id=${asset.id})`)

  // 登录：可能弹 ID> 让你选账号；账号表里一般 1=dev 2=ops，优先 ops
  await send(`${asset.id}\r`, null, 0)
  await sleep(3000)
  let screen = clean(buf)
  if (/ID>\s*$/.test(screen)) {
    const accounts = screen.split('\n').map((l) => l.trim()).filter((l) => /^\d+\s*\|[^|]*\|/.test(l) || /^\d+\s+\|/.test(l))
    const opsRow = accounts.find((l) => /ops/.test(l))
    const acctId = opsRow ? (opsRow.match(/^(\d+)/) || [])[1] : '2'
    console.error(`# 需要选账号，选 ${acctId}${opsRow ? '（' + opsRow.split('|').map((x) => x.trim()).filter(Boolean).slice(0, 2).join('/') + '）' : ''}`)
    buf = ''
    stream.write(`${acctId}\r`)
    await sleep(2500)
  }
  // 用哨兵确认真的进了 shell（不用泛化的 $ 提示符，容易匹配到菜单里的字符）
  let ready = false
  for (let i = 0; i < 6 && !ready; i += 1) {
    buf = ''
    stream.write('echo __READY__\r')
    try { await waitFor(/__READY__/, 6000, 'shell 就绪'); ready = true } catch { await sleep(1200) }
  }
  if (!ready) throw new Error(`登录后没进 shell。屏幕尾部：\n${clean(buf).slice(-600)}`)

  if (cmd) {
    // 哨兵用 shell 现算的数字：输入的回显里是 __M$(date +%s%N)__，输出里是 __M<数字>__，两者不会混淆
    const line = `${cmd}; echo __M$(date +%s%N)__`
    buf = ''
    stream.write(`${line}\r`)
    await waitFor(/__M\d{10,}__/, 90000, '命令结束')
    const text = clean(buf)
    const idx = text.lastIndexOf(cmd)
    const body = idx >= 0 ? text.slice(idx + cmd.length) : text
    const out = body
      .replace(/__M\d{10,}__/g, '')
      .split('\n')
      .filter((l) => l.trim() && !l.trim().startsWith('ops@') && !l.trim().startsWith('root@'))
    console.log(out.join('\n').trim())
    stream.write('exit\r')
  }
} catch (err) {
  console.error('失败：', err.message)
  process.exitCode = 1
} finally {
  try { stream?.end() } catch {}
  conn.end()
}
