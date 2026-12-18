// dsh-workbench · agent 执行通道（host 半边）
//
// 为什么单独一条连接：面板里那个 pty 是「人在看、人在敲」的终端，
// 脚本/agent 在上面操作会和人抢、还会把人正在看的 shell 拽回菜单。
// 这里另开一条 ssh 会话专门给乐遇用，输出同时镜像到面板「乐遇操作」。
//
// 约定（爸 2026-11-28 定）：
//   1. 只读命令自动跑；写操作/重启/改配置必须人确认；
//   2. 每条命令和执行结果都留审计；
//   3. 面板必须能看见执行过程。
//
// 对外：createAgentExec({ root, log }) → { exec, approve, status, history, subscribe, close }
import { readFile, appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Client } from 'ssh2'

// 只读白名单：命令必须以这些开头（或包含），且不含危险符号
const READ_PATTERNS = [
  /^\s*hostname\b/, /^\s*whoami\b/, /^\s*id\s*$/,
  /^\s*docker\s+ps\b/, /^\s*(sudo\s+)?docker\s+ps\b/,
  /^\s*docker\s+logs\b/, /^\s*(sudo\s+)?docker\s+logs\b/,
  /^\s*docker\s+inspect\b/, /^\s*(sudo\s+)?docker\s+inspect\b/,
  /^\s*(sudo\s+)?docker\s+top\b/,
  /^\s*(sudo\s+)?ss\s+-/, /^\s*(sudo\s+)?netstat\s+-/,
  /^\s*ip\s+addr\b/, /^\s*(sudo\s+)?ip\s+addr\b/,
  /^\s*(sudo\s+)?tail\b/, /^\s*(sudo\s+)?head\b/, /^\s*(sudo\s+)?cat\b/,
  /^\s*(sudo\s+)?grep\b/, /^\s*(sudo\s+)?ls\b/, /^\s*(sudo\s+)?find\b/,
  /^\s*(sudo\s+)?df\b/, /^\s*(sudo\s+)?free\b/, /^\s*(sudo\s+)?top\b/,
  /^\s*(sudo\s+)?ps\b/, /^\s*(sudo\s+)?uptime\b/,
  /^\s*(sudo\s+)?jstack\b/, /^\s*(sudo\s+)?jcmd\b/, /^\s*(sudo\s+)?jstat\b/,
  /^\s*(sudo\s+)?journalctl\b/,
  /^\s*ping\s+-c\s*\d+\b/, /^\s*(sudo\s+)?du\b/,
  /^\s*(sudo\s+)?nvidia-smi\b/,
  // 常用只读系统命令（2026-11-28 追加：面板问"谁在用/什么时间"这类会被误判成高危）
  /^\s*(sudo\s+)?date\b/, /^\s*(sudo\s+)?who\b/, /^\s*(sudo\s+)?w\b/,
  /^\s*(sudo\s+)?last\b/, /^\s*(sudo\s+)?lastlog\b/, /^\s*(sudo\s+)?uname\b/,
  /^\s*(sudo\s+)?nproc\b/, /^\s*(sudo\s+)?lscpu\b/, /^\s*(sudo\s+)?lsblk\b/,
  /^\s*(sudo\s+)?hostnamectl\b/, /^\s*(sudo\s+)?mount\s*$/, /^\s*(sudo\s+)?vmstat\b/,
  /^\s*(sudo\s+)?iostat\b/, /^\s*(sudo\s+)?mpstat\b/, /^\s*(sudo\s+)?systemctl\s+status\b/,
  /^\s*(sudo\s+)?docker\s+stats\b/, /^\s*(sudo\s+)?docker\s+exec\s+\S+\s+(cat|tail|ls|head)\b/,
  /^\s*echo\b/, /^\s*printf\b/, /^\s*true\s*$/, /^\s*pwd\s*$/,
  // 2026-12-02 发版场景补充：查版本号/工具位置这类纯只读，之前被误判成高危
  /^\s*which\b/, /^\s*command\s+-v\b/, /^\s*type\s+/,
  /^\s*(sudo\s+)?docker\s+(version|info)\b/,
  /^\s*(sudo\s+)?docker\s+compose\s+(version|ps|config|images)\b/,
  /^\s*file\b/, /^\s*stat\b/, /^\s*readlink\b/, /^\s*realpath\b/, /^\s*basename\b/, /^\s*dirname\b/,
  /^\s*wc\b/, /^\s*sort\b/, /^\s*uniq\b/, /^\s*cut\b/,
]

// 高危：任何一项命中都要人确认
const RISKY_PATTERNS = [
  /\brm\s/, /\bmv\s/, /\bcp\s/, /\bchmod\b/, /\bchown\b/, /\btruncate\s+-s/,
  /\bdocker\s+(restart|stop|start|rm|kill|exec|run|pull|rmi)\b/,
  /\bsystemctl\s+(restart|stop|start|reload|disable|enable)\b/,
  /\b(kill|pkill|killall)\b/, /\bshutdown\b/, /\breboot\b/,
  /(?<!\d)>\s*\//, /(?<!\d)>\s*[A-Za-z_.~]/, /\btee\b/, /\bsed\s+-i\b/, /\biptables\b/,
  /\bkubectl\s+(delete|apply|scale|rollout)\b/,
]
// 直接拒绝（先斩后奏都不给）
const BLOCK_PATTERNS = [
  /\bmkfs\b/, /\bdd\s+if=/, /\bfdisk\b/, /\bparted\b/, /\bwipefs\b/,
  /\bdrop\s+(database|table)\b/i, /\btruncate\s+table\b/i, /\bdelete\s+from\b/i,
  /\brm\s+-rf\s+\/(\s|$)/, /\bchmod\s+-R\s+777\s+\//,
]

const MAX_OUT = 20000

/** POSIX 引号感知的顶层分段：只在引号外、未转义的位置按 ; && || | 拆命令 */
function splitTopLevel(text) {
  const out = []
  let buf = ''
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === "'") {
      // POSIX：单引号内一切字符（含反斜杠）都是字面量
      buf += ch
      if (ch === "'") quote = ''
      continue
    }
    if (quote === '"') {
      buf += ch
      if (ch === '\\' && i + 1 < text.length) { buf += text[i + 1]; i += 1; continue }
      if (ch === '"') quote = ''
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; buf += ch; continue }
    if (ch === '\\' && i + 1 < text.length) { buf += ch + text[i + 1]; i += 1; continue }
    if (ch === '&' && text[i + 1] === '&') { out.push(buf); buf = ''; i += 1; continue }
    if (ch === '|' && text[i + 1] === '|') { out.push(buf); buf = ''; i += 1; continue }
    if (ch === ';' || ch === '|') { out.push(buf); buf = ''; continue }
    buf += ch
  }
  out.push(buf)
  return out.map((x) => x.trim()).filter(Boolean)
}

/** POSIX 引号是否闭合 */
function quotesBalanced(text) {
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === "'") { if (ch === "'") quote = ''; continue }
    if (quote === '"') {
      if (ch === '\\') { i += 1; continue }
      if (ch === '"') quote = ''
      continue
    }
    if (ch === '\\') { i += 1; continue }
    if (ch === "'" || ch === '"') quote = ch
  }
  return quote === ''
}

/** 引号外出现的危险字符：命令替换/进程替换/重定向/括号/花括号一律要人确认 */
function hasUnsafeSyntax(text) {
  let quote = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === "'") { if (ch === "'") quote = ''; continue }
    if (quote === '"') {
      if (ch === '\\') { i += 1; continue }
      if (ch === '"') quote = ''
      continue
    }
    if (ch === '\\') { i += 1; continue }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '$' || ch === '`' || ch === '<' || ch === '>' || ch === '(' || ch === ')' || ch === '{' || ch === '}') return true
  }
  return false
}

/**
 * 精确只读模板：默认拒绝，只有匹配这些"命令 + 允许的参数形态"才自动执行。
 * 原则（2026-12-04 审查后重写）：不按命令名前缀放行，新命令/新选项默认 risky。
 */
/** find 的写/执行类动作：出现任何一项就要求人确认 */
const FIND_DANGEROUS = /(^|\s)-(delete|exec|execdir|ok|okdir|fprint|fprintf|fprint0|fls)\b/

/** curl 只读探活：必须有 http(s) URL，且不含写/上传/请求体类选项；-o 只允许 /dev/null */
function isReadOnlyCurl(t) {
  if (!/https?:\/\/\S+/.test(t)) return false
  if (/(^|\s)(-X|--request|-d|--data[a-zA-Z-]*|-F|--form|-T|--upload-file|-O|--remote-name|-K|--config)\b/.test(t)) return false
  const out = /(^|\s)(-o|--output)\s+(\S+)/.exec(t)
  if (out && out[3] !== '/dev/null') return false
  return /^curl(\s+[^<>`$()|;&]+)+$/.test(t)
}

/** sed 只读：只允许 `sed -n '<数字/逗号/$>p' <文件>`（w/W/e 等写命令自然不匹配） */
function isReadOnlySed(t) {
  return /^sed\s+-n\s+['"]?[\d,$]+p['"]?\s+\S+$/.test(t)
}

/**
 * 只读模板：默认拒绝，只有匹配这些"命令 + 允许的参数形态"才自动执行。
 * 2026-12-14：补回 sudo 变体与排查常用只读命令——只读排查不该要人确认。
 */
const READ_TEMPLATES = [
  /^hostname(\s+-[a-zA-Z])?$/, /^hostname\s+-I$/, /^whoami$/, /^id$/, /^pwd$/, /^uptime$/,
  /^date(\s+\+[^;|&<>`$()]*)?$/, /^uname(\s+-[a-zA-Z]+)*$/, /^nproc$/, /^lscpu$/, /^lsblk$/,
  /^free(\s+-[a-zA-Z]+)?$/, /^df(\s+-[a-zA-Z]+)?$/, /^vmstat$/, /^iostat(\s+-[a-zA-Z]+)?$/, /^mpstat$/,
  /^last$/, /^lastlog$/, /^w$/, /^ps(\s+-[a-zA-Z]+)?$/, /^top\s+-b\s+-n\s+1$/,
  /^(sudo\s+)?ss\s+-[a-zA-Z]+$/, /^(sudo\s+)?netstat\s+-[a-zA-Z]+$/,
  /^ip\s+addr(\s+show)?$/, /^ip\s+route(\s+show)?$/,
  /^systemctl\s+status\s+\S+$/, /^journalctl(\s+-u\s+\S+)?(\s+-n\s+\d+)?(\s+--no-pager)?$/,
  /^which\s+\S+$/, /^command\s+-v\s+\S+$/, /^type\s+\S+$/,
  /^(sudo\s+)?docker\s+ps(\s+(-a|--all|-q|--quiet|-n\s+\d+|--format\s+\S+|-f\s+\S+|--filter\s+\S+))*$/,
  /^(sudo\s+)?docker\s+logs(\s+--tail\s+\d+)?(\s+-f)?\s+\S+$/,
  /^(sudo\s+)?docker\s+inspect\s+\S+$/,
  /^(sudo\s+)?docker\s+top\s+\S+$/, /^(sudo\s+)?docker\s+stats(\s+--no-stream)?$/,
  /^docker\s+version$/, /^docker\s+info$/, /^docker\s+compose\s+(version|ps|config|images)$/,
  /^(sudo\s+)?docker\s+exec\s+\S+\s+(cat|tail|ls|head|grep)\b[^<>`$()|;&]*$/,
  /^cat\s+\S+$/, /^head(\s+(-n\s+)?-?\d+)?\s+\S+$/, /^tail(\s+(-n\s+)?-?\d+)?(\s+-f)?\s+\S+$/,
  /^grep(\s+[^<>`$()|&]+)*$/,
  /^ls(\s+-[a-zA-Z]+)*(\s+\S+)?$/,
  /^wc\s+-l\s+\S+$/, /^wc\s+-c\s+\S+$/, /^uniq$/, /^cut\s+-[a-zA-Z]+\s+\S+$/, /^sort$/,
  /^du(\s+-sh?)?\s+\S+$/, /^stat\s+\S+$/, /^file\s+\S+$/, /^readlink\s+\S+$/, /^realpath\s+\S+$/,
  /^basename\s+\S+$/, /^dirname\s+\S+$/, /^echo\b/, /^printf\b/, /^true$/,
  /^(sudo\s+)?find\s+[^<>`$()|;&]+$/,
]

/** 单段是否只读 */
function isReadOnlySegment(seg) {
  const t = seg.trim()
  if (!t) return true
  if (/^(sudo\s+)?find\b/.test(t)) return !FIND_DANGEROUS.test(t)
  if (/^curl\b/.test(t)) return isReadOnlyCurl(t)
  if (/^sed\b/.test(t)) return isReadOnlySed(t)
  return READ_TEMPLATES.some((re) => re.test(t))
}

/** 单行判定：read / risky / blocked */
function classifyLine(c) {
  if (!quotesBalanced(c)) return { level: 'risky', reason: '引号未闭合，需要你确认' }
  if (hasUnsafeSyntax(c)) return { level: 'risky', reason: '含命令替换/进程替换/重定向等语法，需要你确认' }
  if (BLOCK_PATTERNS.some((re) => re.test(c))) return { level: 'blocked', reason: '破坏性命令，工作台不执行' }
  // 精确只读模板优先于 RISKY：像 `docker exec c cat 文件` 这类只读子命令要能自动执行；
  // `docker exec c bash`、`docker pull` 等不匹配模板，仍会被下面的 RISKY 拦下。
  const segments = splitTopLevel(c)
  if (segments.length > 0 && segments.every(isReadOnlySegment)) return { level: 'read', reason: '' }
  if (RISKY_PATTERNS.some((re) => re.test(c))) return { level: 'risky', reason: '写操作/重启类，需要你确认' }
  return { level: 'risky', reason: '不在只读白名单里，需要你确认' }
}

/**
 * 命令分级：read=自动执行 / risky=需要人确认 / blocked=直接拒绝。
 * 多行命令按行逐行判定（全部只读才自动执行）——排查时可以把多条只读命令合成一条，一次跑完。
 */
export function classifyCommand(cmd) {
  const c = String(cmd || '').trim().replace(/\d?>\s*\/dev\/null/g, ' ').trim()
  if (!c) return { level: 'blocked', reason: '空命令' }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(c)) {
    return { level: 'blocked', reason: '命令里含控制字符，工作台不执行' }
  }
  const lines = c.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  if (!lines.length) return { level: 'blocked', reason: '空命令' }
  let level = 'read'
  let reason = ''
  for (const line of lines) {
    const r = classifyLine(line)
    if (r.level === 'blocked') return r
    if (r.level === 'risky') { level = 'risky'; reason = reason || r.reason }
  }
  return { level, reason: level === 'read' ? '' : reason }
}

const clean = (s) => String(s || '')
  .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
  .replace(/\x1b\][^\x07]*\x07/g, '')
  .replace(/\r/g, '')

/** 解析节点树行 */
function parseNodes(text) {
  const out = []
  for (const line of clean(text).split('\n')) {
    const m = /^\s*[├└│─\s]*(\d+)\.(.+?)\((\d+)\)\s*$/.exec(line)
    if (m) out.push({ id: Number(m[1]), name: m[2].trim(), count: Number(m[3]) })
  }
  return out
}

/** 解析资产表行 */
function parseAssets(text) {
  const out = []
  for (const line of clean(text).split('\n')) {
    const cells = line.split('|').map((c) => c.trim())
    if (cells.length >= 3 && /^\d+$/.test(cells[0])) out.push({ id: Number(cells[0]), name: cells[1], ip: cells[2] })
  }
  return out
}

export function createAgentExec({ root, log = () => {} }) {
  const state = {
    conn: null,
    stream: null,
    buffer: '',
    currentAsset: null, // { name, ip }
    queue: Promise.resolve(),
    tasks: new Map(),
    history: [],
    subscribers: new Set(),
    closed: false,
  }
  let seq = 0
  const note = (m) => { try { log(m) } catch { /* 日志坏了不影响执行 */ } }

  const emit = (event) => {
    for (const fn of state.subscribers) { try { fn(event) } catch { /* 订阅方已断 */ } }
  }

  async function readConfig() {
    const raw = JSON.parse(await readFile(join(root, 'data', 'ssh.json'), 'utf8'))
    return raw
  }

  function waitFor(re, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      const t0 = Date.now()
      const timer = setInterval(() => {
        if (re.test(clean(state.buffer))) { clearInterval(timer); resolve(true); return }
        if (Date.now() - t0 > timeoutMs) {
          clearInterval(timer)
          reject(new Error(`等「${label}」超时；屏幕尾部：${clean(state.buffer).slice(-300)}`))
        }
      }, 120)
    })
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  async function connect() {
    if (state.conn && state.stream) return
    if (state.closed) throw new Error('执行通道已关闭')
    const cfg = await readConfig()
    const key = await readFile(cfg.privateKey)
    const conn = new Client()
    await new Promise((res, rej) => {
      conn.on('ready', res).on('error', rej).connect({
        host: cfg.host, port: cfg.port, username: cfg.username, privateKey: key, readyTimeout: 20000,
      })
    })
    const stream = await new Promise((res, rej) => conn.shell({ term: 'xterm-256color', cols: 200, rows: 60 }, (e, s) => (e ? rej(e) : res(s))))
    state.conn = conn
    state.stream = stream
    state.buffer = ''
    stream.on('data', (d) => { state.buffer += d.toString('utf8'); if (state.buffer.length > 400000) state.buffer = state.buffer.slice(-200000) })
    conn.on('close', () => { state.conn = null; state.stream = null; state.currentAsset = null })
    await waitFor(/Opt>|\[Host\]>/, 25000, '堡垒机菜单')
    note('agent-exec: 已连上堡垒机（独立会话）')
  }

  /** 当前终端是否停在堡垒机菜单上 */
  const atMenu = () => /(Opt>|\[Host\]>)\s*$/.test(clean(state.buffer).slice(-400))
  /** 当前终端是否停在某台机器的 shell 里 */
  const atShell = () => /[$#]\s*$/.test(clean(state.buffer).slice(-160))

  /** 重开这条独立会话（卡住/半登录时最稳的恢复方式） */
  async function reconnect() {
    try { state.stream?.end(); state.conn?.end() } catch { /* 关不掉就算了 */ }
    state.conn = null
    state.stream = null
    state.buffer = ''
    state.currentAsset = null
    await connect()
  }

  /** 从 shell 退回堡垒机菜单；退不回去返回 false（调用方会重连） */
  async function backToMenu() {
    for (let i = 0; i < 3; i += 1) {
      if (atMenu()) return true
      state.buffer = ''
      state.stream.write('exit\r')
      await sleep(900)
    }
    return atMenu()
  }

  /**
   * 登录进 shell 后自动提权到 root：之后只读查询不用每条都带 sudo，也就不会每条都要人确认。
   * 用 sudo -n（非交互）：这台机器 ops 没有免密 sudo 时立刻失败，不会卡在密码提示；失败就按原样跑。
   */
  async function becomeRoot() {
    state.buffer = ''
    state.stream.write('sudo -n su -\r')
    await sleep(900)
    state.buffer = ''
    state.stream.write('id -u\r')
    try {
      await waitFor(/\b0\b/, 8000, 'root')
      await sleep(300)
      note('agent-exec: 已 sudo su - 成 root')
      return true
    } catch {
      return false
    }
  }

  /** 确保登录到目标资产（node/asset 用名字/片段匹配） */
  async function ensureAsset({ node, asset, ip }) {
    await connect()
    const targetKey = `${asset || ''}|${ip || ''}`

    // 已经在对的机器上、还停在 shell：直接复用，不再折腾菜单
    // 注意 runRaw 是等到 __M…__ 结束哨兵就返回的，提示符可能晚几毫秒才到——先等一小会，别误判成「不在 shell」去重连
    if (state.currentAsset && state.currentAsset.key === targetKey) {
      for (let i = 0; i < 20 && !(atShell() && !atMenu()); i += 1) await sleep(100)
      if (atShell() && !atMenu()) return state.currentAsset
    }

    // 历史 bug（2026-11-30）：会话停在上一台机器的 shell 里时，旧代码对着 shell 敲 g，
    // 变成 `g: command not found`，任务直接报错。先退菜单，退不干净就重连。
    if (atShell() && !atMenu()) {
      const ok = await backToMenu()
      if (!ok) await reconnect()
    }
    // 既不在菜单也不在 shell（半登录/卡住）：重开独立会话，比猜状态稳
    if (!atMenu()) await reconnect()

    // 在菜单里：b 回上一级，直到根菜单
    for (let i = 0; i < 5; i += 1) {
      if (atMenu()) break
      state.buffer = ''
      state.stream.write('b\r')
      await sleep(600)
    }

    if (node) {
      state.buffer = ''
      state.stream.write('g\r')
      await waitFor(/输入 g\+节点ID|Opt>/, 15000, '节点树')
      const nodes = parseNodes(state.buffer)
      const hitNode =
        nodes.find((n) => n.name.includes(node)) ||
        nodes.find((n) => String(n.id) === String(node))
      if (!hitNode) {
        const options = nodes.slice(0, 20).map((n) => `${n.name}#${n.id}`).join('、')
        throw new Error(`没找到节点「${node}」；可选节点：${options}`)
      }
      state.buffer = ''
      state.stream.write(`g${hitNode.id}\r`)
      await waitFor(/总数量：\d+/, 20000, '资产表')
      // 「总数量：」先到，资产表格行可能晚几百毫秒才刷出来——轮询等到有行，最多 5 秒
      for (let i = 0; i < 25 && !parseAssets(state.buffer).length; i += 1) await sleep(200)
    }

    // 用 /IP 搜索定位资产（比序号稳），没给 IP 就按名字从当前表里找
    let targetIp = ip || ''
    if (!targetIp) {
      const list = parseAssets(state.buffer)
      const key = String(asset || '').trim()
      const hit = key
        ? list.find((a) => a.name.includes(key)) ||
          list.find((a) => String(a.ip || '').includes(key)) ||
          list.find((a) => String(a.id) === key)
        : null
      if (!hit) {
        const options = list.slice(0, 20).map((a) => `${a.name}(${a.ip})`).join('、')
        throw new Error(`资产表里没找到「${asset}」；当前节点下的资产有：${options || '（空）'}`)
      }
      targetIp = hit.ip
    }
    state.buffer = ''
    state.stream.write(`/${targetIp}\r`)
    await waitFor(/总数量：|搜索：/, 20000, '资产搜索')
    // 搜索标题先到、结果行可能晚几百毫秒才刷出来——轮询等到有行，最多 5 秒
    for (let i = 0; i < 25 && !parseAssets(state.buffer).length; i += 1) await sleep(200)
    const filtered = parseAssets(state.buffer)
    const hitAsset = filtered.find((a) => a.ip === targetIp) || filtered[0]
    if (!hitAsset) throw new Error(`搜索 ${targetIp} 没命中资产`)
    state.buffer = ''
    state.stream.write(`${hitAsset.id}\r`)
    await waitFor(/[$#] $|ID>\s*$/, 25000, 'shell 或账号选择')
    await sleep(600)
    if (/ID>\s*$/.test(clean(state.buffer))) {
      const rows = [...clean(state.buffer).matchAll(/^\s*(\d+)\s*\|\s*(\S+)\s*\|/gm)].map((m) => ({ id: m[1], name: m[2] }))
      const want = rows.find((r) => /^root$/i.test(r.name)) || rows.find((r) => /^ops$/i.test(r.name)) || rows[0]
      state.buffer = ''
      state.stream.write(`${want ? want.id : 2}\r`)
      await sleep(2500)
    }
    // 用哨兵确认真的在 shell
    let ready = false
    for (let i = 0; i < 5 && !ready; i += 1) {
      state.buffer = ''
      state.stream.write('echo __AGENT_READY__\r')
      try { await waitFor(/__AGENT_READY__/, 6000, 'shell 就绪'); ready = true } catch { await sleep(1000) }
    }
    if (!ready) throw new Error('登录后没进 shell')
    await becomeRoot()
    state.currentAsset = { key: targetKey, name: hitAsset.name, ip: hitAsset.ip }
    note(`agent-exec: 登录到 ${hitAsset.name}(${hitAsset.ip})`)
    return state.currentAsset
  }

  /** 在已登录的机器上跑一条命令，返回输出；onProgress 用来把执行中的增量推给面板 */
  async function runRaw(cmd, onProgress) {
    state.buffer = ''
    state.stream.write(`${cmd}; echo __M$(date +%s%N)__\r`)
    const progress = onProgress
      ? setInterval(() => {
          try {
            const partial = clean(state.buffer)
            if (partial.trim()) onProgress(partial)
          } catch { /* 推不动不影响执行 */ }
        }, 1000)
      : null
    try {
      await waitFor(/__M\d{10,}__/, 120000, '命令结束')
    } finally {
      if (progress) clearInterval(progress)
    }
    const text = clean(state.buffer)
    const idx = text.lastIndexOf(cmd)
    let body = idx >= 0 ? text.slice(idx + cmd.length) : text
    // 去掉命令回显尾巴（`; echo __M$(date +%s%N)__`）和末尾提示符
    body = body.replace(/^\s*;\s*echo __M\$\(date \+%s%N\)__\s*\n?/, '')
    return body
      .replace(/__M\d{10,}__/g, '')
      .split('\n')
      .filter((l) => l.trim() && !/^__AGENT_READY__$/.test(l.trim()))
      // 去掉末尾 shell 提示符（ops@host:~$ / root@host:~#）
      .filter((l, i, arr) => !(i === arr.length - 1 && /^[\w.-]+@[\w.-]+:[^$#]*[$#]\s*$/.test(l.trim())))
      .join('\n')
      .slice(-MAX_OUT)
  }

  async function audit(entry) {
    try {
      await mkdir(join(root, 'data', 'agent'), { recursive: true })
      await appendFile(join(root, 'data', 'agent', 'exec.jsonl'), JSON.stringify(entry) + '\n', 'utf8')
    } catch { /* 审计写不进去不影响执行，但下面会记日志 */ }
  }

  function waitApproval(task) {
    return new Promise((resolve) => {
      task.resolveApproval = resolve
      task.timer = setTimeout(() => {
        if (task.status === 'awaiting') {
          task.status = 'expired'
          emit({ t: 'task', id: task.id, status: 'expired' })
          resolve(false)
        }
      }, 5 * 60 * 1000)
    })
  }

  /** 执行一条命令：只读直接跑完返回；高危立即返回 awaiting（不阻塞调用方），等人在面板确认后再跑 */
  async function exec(opts = {}) {
    const id = `t${++seq}`
    const cmd = String(opts.cmd || '').trim()
    const level = classifyCommand(cmd)
    const task = {
      id, cmd, level: level.level, reason: level.reason,
      node: opts.node || '', asset: opts.asset || '', ip: opts.ip || '',
      status: level.level === 'blocked' ? 'blocked' : level.level === 'risky' ? 'awaiting' : 'running',
      output: '', startedAt: Date.now(), endedAt: null,
    }
    state.tasks.set(id, task)
    emit({ t: 'task', ...task })

    if (level.level === 'blocked') {
      await audit({ at: new Date().toISOString(), id, cmd, level: 'blocked', reason: level.reason, ok: false })
      return snapshot(task)
    }

    // 后台跑：高危先等确认（不阻塞调用方），只读直接执行
    const run = (async () => {
      if (task.level === 'risky') {
        const ok = await waitApproval(task)
        if (!ok) {
          if (task.status === 'awaiting') task.status = 'denied'
          emit({ t: 'task', id, status: task.status })
          await audit({ at: new Date().toISOString(), id, cmd, level: 'risky', approved: false, ok: false })
          return
        }
        task.status = 'running'
        emit({ t: 'task', ...task })
      }
      state.queue = state.queue.then(async () => {
        try {
          await ensureAsset({ node: task.node, asset: task.asset, ip: task.ip })
          const out = await runRaw(cmd, (partial) => {
            // 执行中把已收到的输出增量发给面板（截尾，避免消息太大）
            task.output = partial.slice(-2000)
            emit({ t: 'out', id, text: task.output })
            emit({ t: 'task', id, status: 'running' })
          })
          task.output = out
          task.status = 'done'
          task.endedAt = Date.now()
          emit({ t: 'out', id, text: out })
          emit({ t: 'task', id, status: 'done', ms: task.endedAt - task.startedAt })
          await audit({ at: new Date().toISOString(), id, cmd, level: task.level, target: state.currentAsset, ok: true, ms: task.endedAt - task.startedAt, outputTail: out.slice(-800) })
        } catch (err) {
          task.status = 'error'
          task.error = String(err.message || err).slice(0, 400)
          task.endedAt = Date.now()
          emit({ t: 'task', id, status: 'error', error: task.error })
          await audit({ at: new Date().toISOString(), id, cmd, level: task.level, ok: false, error: task.error })
        }
      })
      await state.queue
      state.history.push({ id, cmd, level: task.level, status: task.status, at: task.startedAt, asset: task.asset || task.ip })
      if (state.history.length > 100) state.history.shift()
    })()

    // 只读：等它跑完再返回（调用方拿到输出）；高危：立刻返回 awaiting，后续用 wb_ssh_task 查
    if (task.level === 'read') {
      await run
      return snapshot(task)
    }
    const waitMs = Number(opts.waitMs || 0)
    if (waitMs > 0) await Promise.race([run, sleep(waitMs)])
    return snapshot(task)
  }

  function snapshot(task) {
    return {
      id: task.id, level: task.level, status: task.status,
      output: task.output || '', error: task.error || '',
    }
  }

  function approve(id, ok) {
    const task = state.tasks.get(id)
    if (!task) return { ok: false, reason: '没有这个任务' }
    if (task.status !== 'awaiting') return { ok: false, reason: `任务状态是 ${task.status}` }
    clearTimeout(task.timer)
    task.status = ok ? 'running' : 'denied'
    emit({ t: 'task', id, status: task.status, approved: ok })
    task.resolveApproval?.(Boolean(ok))
    return { ok: true, status: task.status }
  }

  function status() {
    return {
      connected: Boolean(state.stream),
      currentAsset: state.currentAsset,
      tasks: [...state.tasks.values()].slice(-30).map(({ id, cmd, level, status, asset, ip, error, output }) => ({ id, cmd, level, status, asset, ip, error, output: String(output || '').slice(-4000) })),
      history: state.history.slice(-30),
    }
  }

  function subscribe(fn) { state.subscribers.add(fn); return () => state.subscribers.delete(fn) }

  function close() {
    state.closed = true
    try { state.stream?.end() } catch { /* 已断 */ }
    try { state.conn?.end() } catch { /* 已断 */ }
    state.conn = null
    state.stream = null
  }

  /**
   * 内部执行（工作台自己的发版流程用）：跳过审批、直接跑，但保留审计。
   * 调用方负责自己的"人工确认"（如发版 tab 的确认卡片），这里不再二次拦截。
   */
  async function runInternal(cmd, opts = {}) {
    const id = `t${++seq}`
    const text = String(cmd || '')
    const task = {
      id, cmd: text, level: 'internal', reason: '工作台内部执行',
      node: opts.node || '', asset: opts.asset || '', ip: opts.ip || '',
      status: 'running', output: '', startedAt: Date.now(), endedAt: null,
    }
    state.tasks.set(id, task)
    emit({ t: 'task', id, status: 'running', level: 'internal', cmd: text })
    try {
      await ensureAsset({ node: task.node, asset: task.asset, ip: task.ip })
      const out = await runRaw(text, (partial) => {
        task.output = partial.slice(-4000)
        emit({ t: 'out', id, text: task.output })
      })
      task.output = out
      task.status = 'done'
      task.endedAt = Date.now()
      emit({ t: 'task', id, status: 'done', ms: task.endedAt - task.startedAt })
      await audit({ at: new Date().toISOString(), id, cmd: text, level: 'internal', source: 'release', target: state.currentAsset, ok: true, ms: task.endedAt - task.startedAt, outputTail: out.slice(-800) })
      return out
    } catch (err) {
      task.status = 'error'
      task.error = String(err?.message || err).slice(0, 400)
      task.endedAt = Date.now()
      emit({ t: 'task', id, status: 'error', error: task.error })
      await audit({ at: new Date().toISOString(), id, cmd: text, level: 'internal', source: 'release', ok: false, error: task.error })
      throw err
    } finally {
      state.history.push({ id, cmd: text, level: 'internal', status: task.status, at: task.startedAt, asset: task.asset || task.ip })
      if (state.history.length > 100) state.history.shift()
    }
  }

  return { exec, runInternal, approve, status, subscribe, close }
}
