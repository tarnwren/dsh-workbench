// scan-projects.mjs —— 扫工作区下所有项目，抽出「代码侧基础事实」。
// 用法：node scripts/scan-projects.mjs
//
// 产物：
//   work/知识/projects.json   （升级版：原有事实 + 服务名/端口/数据源/中间件/入口类）
//   work/知识/服务事实表.md    （人读：一个项目一行）
//
// 只读扫描，不进 node_modules / .git / dist，不改任何项目文件。
import { readdir, readFile, stat, writeFile, mkdir } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { join } from 'node:path'

const ROOT = process.env.DSH_WORKBENCH_ROOT || process.env.HOME + '/work'
const OUT_DIR = join(ROOT, '知识')
const SKIP = new Set(['node_modules', 'dist', 'dist-plugin', 'target', 'build', '.git', '知识', '记忆'])

function sh(cmd, args, cwd) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: 3000, maxBuffer: 4 << 20 }, (err, stdout) => resolve(err ? '' : String(stdout || '')))
  })
}

const exists = async (p) => { try { await stat(p); return true } catch { return false } }

/** 递归找某类文件（限深度、跳过忽略目录），返回绝对路径数组 */
async function findFiles(dir, match, depth = 4, out = []) {
  if (depth < 0) return out
  let entries = []
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue
    const p = join(dir, e.name)
    if (e.isDirectory()) await findFiles(p, match, depth - 1, out)
    else if (match(e.name)) out.push(p)
  }
  return out
}

const readMaybe = async (p) => { try { return await readFile(p, 'utf8') } catch { return '' } }

/** 从文本里抽 key: value / key=value 的值（yml、properties 通用） */
function grab(text, key) {
  const re = new RegExp(`^\\s*${key.replace(/\./g, '\\.')}\\s*[:=]\\s*(.+)$`, 'm')
  const m = text.match(re)
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : null
}

/** 抽一个项目的事实 */
async function scanProject(name) {
  const dir = join(ROOT, name)
  const dirStat = await stat(dir).catch(() => null)
  if (!dirStat?.isDirectory() || SKIP.has(name) || name.startsWith('.')) return null

  const facts = { name, mtime: dirStat.mtimeMs }

  // 构建体系
  const pom = await readMaybe(join(dir, 'pom.xml'))
  const pkgRaw = await readMaybe(join(dir, 'package.json'))
  const gomod = await readMaybe(join(dir, 'go.mod'))
  if (pom) facts.build = 'maven'
  else if (pkgRaw) facts.build = 'npm'
  else if (gomod) facts.build = 'go'
  else if (await exists(join(dir, 'requirements.txt'))) facts.build = 'python'

  if (pom) {
    facts.artifactId = (pom.match(/<artifactId>([^<]+)<\/artifactId>/) || [])[1] || null
    const parent = (pom.match(/<parent>[\s\S]*?<artifactId>([^<]+)<\/artifactId>/) || [])[1]
    if (parent) facts.parentArtifact = parent
    facts.javaVersion = (pom.match(/<java\.version>([^<]+)</) || [])[1] || (pom.match(/<maven\.compiler\.source>([^<]+)</) || [])[1] || null
  }
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw)
      facts.packageName = pkg.name || null
      facts.framework = []
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
      if (deps.vue) facts.framework.push('vue')
      if (deps.react) facts.framework.push('react')
      if (deps.angular || deps['@angular/core']) facts.framework.push('angular')
      if (deps.express) facts.framework.push('express')
      if (deps.koa) facts.framework.push('koa')
      if (deps.antd) facts.framework.push('antd')
      facts.scripts = Object.keys(pkg.scripts || {}).slice(0, 10)
    } catch { facts.packageName = null }
  }
  if (gomod) facts.goModule = (gomod.match(/^module\s+(\S+)/m) || [])[1] || null

  // Spring 配置：服务名 / 端口 / 数据源 / 中间件
  const ymls = (await findFiles(dir, (f) => /^(bootstrap|application)[^/]*\.(ya?ml|properties)$/.test(f), 4)).slice(0, 6)
  const configs = await Promise.all(ymls.map(readMaybe))
  const allCfg = configs.join('\n')
  if (allCfg) {
    facts.springAppName = grab(allCfg, 'spring.application.name') || grab(allCfg, 'name')
    const port = grab(allCfg, 'server.port')
    facts.serverPort = port && /^\d+$/.test(port) ? Number(port) : null
    const urls = [...allCfg.matchAll(/jdbc:[a-z0-9]+:\/\/[^\s"'\\]+/gi)].map((m) => m[0])
    const schemas = [...allCfg.matchAll(/currentSchema=([\w,]+)/gi)].flatMap((m) => m[1].split(','))
    const dbs = urls.map((u) => (u.split('://')[1] || '').split('/')[1]?.split('?')[0]).filter(Boolean)
    if (dbs.length) facts.databases = [...new Set(dbs)]
    if (schemas.length) facts.schemas = [...new Set(schemas)]
    facts.middleware = []
    if (/redis/i.test(allCfg)) facts.middleware.push('redis')
    if (/kafka/i.test(allCfg)) facts.middleware.push('kafka')
    if (/nacos/i.test(allCfg)) facts.middleware.push('nacos')
    if (/mqtt/i.test(allCfg)) facts.middleware.push('mqtt')
    if (/tdengine/i.test(allCfg)) facts.middleware.push('tdengine')
    if (/minio|oss/i.test(allCfg)) facts.middleware.push('oss')
    if (!facts.middleware.length) delete facts.middleware
  }

  // 入口类 / main
  const javaMain = await findFiles(dir, (f) => f.endsWith('Application.java'), 6)
  if (javaMain.length) facts.mainClass = javaMain[0].split('/').pop().replace('.java', '')
  const docker = await exists(join(dir, 'Dockerfile'))
  if (docker) facts.docker = true

  // 文档与 git
  facts.docs = {
    agents: await exists(join(dir, 'AGENTS.md')),
    claude: await exists(join(dir, 'CLAUDE.md')),
    readme: await exists(join(dir, 'README.md')),
  }
  const isGit = await exists(join(dir, '.git'))
  if (isGit) {
    const [remote, branch, last] = await Promise.all([
      sh('git', ['-C', dir, 'remote', 'get-url', 'origin'], dir),
      sh('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], dir),
      sh('git', ['-C', dir, 'log', '-1', '--format=%cs'], dir),
    ])
    facts.git = { remote: remote.trim(), branch: branch.trim(), last: last.trim() }
  }
  return facts
}

const relTime = (ms) => {
  const d = Date.now() - ms
  const min = Math.round(d / 60000)
  if (min < 60) return `${Math.max(1, min)} 分钟`
  const h = Math.round(min / 60)
  if (h < 24) return `${h} 小时`
  const day = Math.round(h / 24)
  return day === 1 ? '昨天' : `${day} 天`
}

function renderMd(projects) {
  const lines = [
    '# 服务事实表（扫代码得来）',
    '',
    '> 由 `workbench/scripts/scan-projects.mjs` 静态扫描生成：每个项目能抽出来的「服务名 / 端口 / 库 / schema / 中间件 / 入口类 / 仓库」。',
    '> 比 README 可信，比 AGENTS.md 新（AGENTS 是某次通读时写的，代码在这之后可能变了）。',
    `> 扫描时间：${new Date().toISOString().slice(0, 16).replace('T', ' ')}，共 ${projects.length} 个目录。`,
    '',
    '| 目录 | 服务名 | 端口 | 库/schema | 中间件 | 技术栈 | 仓库 | 最近提交 |',
    '|---|---|---|---|---|---|---|---|',
  ]
  for (const p of projects) {
    const db = [ (p.databases || []).join(','), (p.schemas || []).join(',') ].filter(Boolean).join(' / ') || '—'
    const stack = [p.build, ...(p.framework || []), p.javaVersion && `java${p.javaVersion}`].filter(Boolean).join(' ')
    const remote = p.git?.remote ? p.git.remote.replace(/^https?:\/\//, '').replace(/\.git$/, '') : '—'
    lines.push(`| \`${p.name}\` | ${p.springAppName || p.artifactId || p.packageName || p.goModule || '—'} | ${p.serverPort || '—'} | ${db} | ${(p.middleware || []).join(',') || '—'} | ${stack || '—'} | ${remote} | ${p.git?.last || '—'} |`)
  }
  lines.push('')
  return lines.join('\n')
}

async function main() {
  const entries = await readdir(ROOT, { withFileTypes: true })
  const projects = (await Promise.all(entries.map((e) => scanProject(e.name)))).filter(Boolean)
  projects.sort((a, b) => b.mtime - a.mtime)

  await mkdir(OUT_DIR, { recursive: true })
  await writeFile(join(OUT_DIR, 'projects.json'), JSON.stringify({ scannedAt: new Date().toISOString(), root: ROOT, count: projects.length, projects }, null, 1))
  await writeFile(join(OUT_DIR, '服务事实表.md'), renderMd(projects))

  const withName = projects.filter((p) => p.springAppName || p.artifactId || p.packageName || p.goModule).length
  const withDb = projects.filter((p) => (p.databases || []).length || (p.schemas || []).length).length
  console.log(`扫到 ${projects.length} 个目录；能抽出服务名 ${withName}；有数据源线索 ${withDb}`)
  console.log('写出 知识/projects.json 和 知识/服务事实表.md')
}

main().catch((err) => { console.error('扫描失败：', err.message); process.exit(1) })
