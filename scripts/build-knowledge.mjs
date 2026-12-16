// build-knowledge.mjs —— 扫工作区下的项目目录，生成「项目索引」骨架。
// 用法：node scripts/build-knowledge.mjs
//
// 输出（都在 work/知识/ 下）：
//   projects.json      机器读：每个目录的事实（文档、技术栈、配置文件、git、mtime）
//   projects.generated.md  人读的骨架（用途/核心表/入口这些要人工补，脚本只留空位）
//
// 只读扫描：不改任何项目文件，也不进 node_modules / .git。
import { readdir, readFile, stat, writeFile, mkdir } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { join } from 'node:path'

const ROOT = process.env.DSH_WORKBENCH_ROOT || process.env.HOME + '/work'
const OUT_DIR = join(ROOT, '知识')
const SKIP = new Set(['node_modules', 'dist', 'dist-plugin', '知识', '.git'])

/** 跑一个命令拿 stdout（失败返回空串，不抛） */
function sh(cmd, args, cwd) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: 2000, maxBuffer: 1 << 20 }, (err, stdout) => {
      resolve(err ? '' : String(stdout || ''))
    })
  })
}

async function exists(p) {
  try { await stat(p); return true } catch { return false }
}

/** package.json 里的框架线索 */
function stackOf(pkg) {
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) }
  const names = Object.keys(deps)
  const hit = []
  const add = (label, test) => { if (names.some(test)) hit.push(label) }
  add('Vue', (n) => n === 'vue')
  add('React', (n) => n === 'react')
  add('Spring Boot', (n) => n.startsWith('spring-boot'))
  add('Express', (n) => n === 'express')
  add('Nest', (n) => n.startsWith('@nestjs/'))
  add('Vite', (n) => n === 'vite')
  add('antd', (n) => n === 'antd')
  add('xterm', (n) => n.startsWith('@xterm/'))
  if (pkg?.engines?.node) hit.push(`node>=${pkg.engines.node}`)
  return hit
}

async function scanDir(name) {
  const dir = join(ROOT, name)
  let st
  try { st = await stat(dir) } catch { return null }
  if (!st.isDirectory() || SKIP.has(name) || name.startsWith('.')) return null

  const [agents, claude, readme, composed, composedAlt, pkgRaw] = await Promise.all([
    exists(join(dir, 'AGENTS.md')),
    exists(join(dir, 'CLAUDE.md')),
    readdir(dir).then((xs) => xs.find((x) => /^readme(\.md|\.txt)?$/i.test(x)) || null).catch(() => null),
    exists(join(dir, 'docker-compose.yml')),
    exists(join(dir, 'docker-compose.yaml')),
    readFile(join(dir, 'package.json'), 'utf8').catch(() => null),
  ])

  let pkg = null
  try { pkg = pkgRaw ? JSON.parse(pkgRaw) : null } catch { pkg = null }

  const files = await readdir(dir).catch(() => [])
  const envSample = files.find((x) => /^\.env\.(example|sample|template)$/.test(x)) || null
  const isGit = await exists(join(dir, '.git'))
  const git = isGit
    ? {
        branch: (await sh('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], dir)).trim() || null,
        dirty: (await sh('git', ['-C', dir, 'status', '--porcelain'], dir)).trim().length > 0,
        last: (await sh('git', ['-C', dir, 'log', '-1', '--format=%cs %s'], dir)).trim() || null,
      }
    : null

  return {
    name,
    mtime: st.mtimeMs,
    docs: { agents, claude, readme: readme || null },
    stack: stackOf(pkg),
    scripts: pkg?.scripts ? Object.keys(pkg.scripts).slice(0, 8) : [],
    compose: composed ? 'docker-compose.yml' : composedAlt ? 'docker-compose.yaml' : null,
    envSample,
    git,
  }
}

function relTime(ms) {
  const d = Date.now() - ms
  const min = Math.round(d / 60000)
  if (min < 60) return `${Math.max(1, min)} 分钟前`
  const h = Math.round(min / 60)
  if (h < 24) return `${h} 小时前`
  const day = Math.round(h / 24)
  if (day === 1) return '昨天'
  if (day < 30) return `${day} 天前`
  return new Date(ms).toISOString().slice(0, 10)
}

function renderMd(projects) {
  const head = [
    '# 项目索引（自动生成的骨架）',
    '',
    '> 由 `scripts/build-knowledge.mjs` 扫出来，**事实部分是机器填的**；',
    '> 「用途 / 核心表 / 入口 / 部署」四栏留空，由乐遇读 AGENTS.md / README 后补。',
    `> 扫描时间：${new Date().toISOString().slice(0, 16).replace('T', ' ')}，共 ${projects.length} 个目录。`,
    '',
    '| 目录 | 改动 | 文档 | 技术栈 | compose | git |',
    '|---|---|---|---|---|---|',
  ]
  for (const p of projects) {
    const docs = [p.docs.agents && 'AGENTS', p.docs.claude && 'CLAUDE', p.docs.readme && 'README'].filter(Boolean).join(' ') || '—'
    const git = p.git ? `${p.git.branch}${p.git.dirty ? ' ●' : ''}` : '—'
    head.push(`| \`${p.name}\` | ${relTime(p.mtime)} | ${docs} | ${p.stack.join(' / ') || '—'} | ${p.compose || '—'} | ${git} |`)
  }
  head.push('', '## 待补（每个有 AGENTS.md 的项目一行）', '')
  head.push('格式：`目录` — 用途 / 核心表 / 入口 / 部署环境', '')
  for (const p of projects.filter((x) => x.docs.agents)) {
    head.push(`- \`${p.name}\` — （用途）/（核心表）/（入口）/（部署环境）`)
  }
  head.push('')
  return head.join('\n')
}

async function main() {
  const entries = await readdir(ROOT, { withFileTypes: true })
  const jobs = entries.map((e) => scanDir(e.name))
  const projects = (await Promise.all(jobs)).filter(Boolean)
  projects.sort((a, b) => b.mtime - a.mtime)

  await mkdir(OUT_DIR, { recursive: true })
  await writeFile(join(OUT_DIR, 'projects.json'), JSON.stringify({ scannedAt: new Date().toISOString(), root: ROOT, projects }, null, 2))
  await writeFile(join(OUT_DIR, 'projects.generated.md'), renderMd(projects))

  const withAgents = projects.filter((p) => p.docs.agents).length
  const withGit = projects.filter((p) => p.git).length
  console.log(`扫到 ${projects.length} 个目录；有 AGENTS.md ${withAgents} 个；git 仓库 ${withGit} 个`)
  console.log(`写出：${join(OUT_DIR, 'projects.json')} / ${join(OUT_DIR, 'projects.generated.md')}`)
}

main().catch((err) => { console.error('扫描失败：', err.message); process.exit(1) })
