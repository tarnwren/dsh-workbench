// 把 cat-station 的 projects 配置迁移成工作台「发版」tab 的配置。
//
// 用法：
//   node scripts/migrate-cat-station-config.mjs                      # dry-run，只打印映射表
//   node scripts/migrate-cat-station-config.mjs --write               # 写入 data/release/config.json
//   node scripts/migrate-cat-station-config.mjs --path my-app=/abs/path
//   node scripts/migrate-cat-station-config.mjs --server <server-ip>=节点名/资产名
//
// 项目路径默认按 basename 映射到 <workspace>/<basename>；本机不存在的会标出来，不猜。

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const WORKSPACE = process.env.DSH_WORKBENCH_ROOT || resolve(ROOT, '..');
const SRC = process.env.CAT_STATION_CONFIG || join(ROOT, 'Archive 2', 'data', 'config.json');
const OUT = join(ROOT, 'data', 'release', 'config.json');

const argv = process.argv.slice(2);
const write = argv.includes('--write');
const pathMap = new Map();
const serverMap = new Map();
const skip = new Set();
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  const next = () => argv[i + 1];
  if (a === '--path' && next()) { const [k, v] = String(next()).split('='); pathMap.set(k, v); i += 1; }
  if (a === '--server' && next()) { const [k, v] = String(next()).split('='); serverMap.set(k, v); i += 1; }
  if (a === '--skip' && next()) { skip.add(String(next())); i += 1; }
}

function pickBuildCommand(project) {
  const sc = project?.scripts || {};
  // cat-station 的 envs.buildCommand 是脚本名（如 build:up），这里透传，不猜
  const envs = Object.values(project?.envs || {});
  return envs[0]?.buildCommand || (sc['build:up'] ? 'build:up' : 'build');
}

async function main() {
  const raw = JSON.parse(await readFile(SRC, 'utf8'));
  const defaults = {
    registry: raw?.defaults?.registry || '',
    platform: raw?.defaults?.platform || 'linux/amd64',
    baseImage: raw?.defaults?.baseImage || '',
  };
  const servers = new Map((raw.servers || []).map((s) => [String(s.host), s]));

  const projects = [];
  const problems = [];
  for (const p of raw.projects || []) {
    const id = String(p.id || '');
    if (skip.has(id)) { console.log(`(跳过 ${id})`); continue; }
    const srcPath = String(p.path || '');
    const localPath = pathMap.get(id) || join(WORKSPACE, basename(srcPath));
    const pathOk = existsSync(localPath);
    if (!pathOk) problems.push(`${id}: 本机没有目录 ${localPath}（可用 --path ${id}=<绝对路径> 覆盖）`);

    const envs = {};
    for (const [envName, env] of Object.entries(p.envs || {})) {
      const host = String(env.server || '');
      const srv = servers.get(host);
      const mapped = serverMap.get(host); // "节点名/资产名"
      const [node, asset] = mapped ? String(mapped).split('/') : ['', ''];
      if (!mapped) problems.push(`${id}/${envName}: 服务器 ${host}${srv ? `（${srv.name}）` : ''} 还没映射到 JMS 节点/资产（用 --server ${host}=<节点名>/<资产名>）`);
      envs[envName] = {
        node: node || '',
        asset: asset || '',
        host,
        composeFile: env.composeFile || '',
        serviceName: env.serviceName || '',
        url: env.url || '',
        buildCommand: env.buildCommand || pickBuildCommand(p),
        platform: env.platform || '',
        baseImage: env.baseImage || '',
        skipVerify: Boolean(env.skipVerify),
      };
    }

    projects.push({
      id,
      name: id,
      path: localPath,
      pathOk,
      packageManager: p.packageManager || 'pnpm',
      baseVersion: p.baseVersion || '',
      versionFilePath: p.versionFilePath || '',
      checks: p.checks || { installMode: 'frozen', typecheck: true, lint: true },
      pushGitTag: Boolean(p.pushGitTag),
      image: {
        registry: p?.image?.registry || '',
        repository: p?.image?.repository || '',
      },
      envs,
    });
  }

  console.log(`源: ${SRC}`);
  console.log(`工作区: ${WORKSPACE}`);
  console.log(`项目 ${projects.length} 个\n`);
  console.log('| 项目 | 本机路径 | 存在 | 环境 | 服务器(host) | JMS 节点/资产 | compose 服务 | 镜像仓库 | 访问地址 |');
  console.log('|---|---|---|---|---|---|---|---|---|');
  for (const p of projects) {
    for (const [envName, env] of Object.entries(p.envs)) {
      const srv = servers.get(env.host);
      console.log(
        `| ${p.id} | ${p.path} | ${p.pathOk ? '✓' : '✗'} | ${envName} | ${env.host}${srv ? ` (${srv.name})` : ''} | ${env.node ? `${env.node}/${env.asset}` : '未映射'} | ${env.serviceName} | ${p.image.registry || defaults.registry}/${p.image.repository} | ${env.url || '-'} |`,
      );
    }
  }

  const unresolved = projects.filter((p) => !p.pathOk || Object.values(p.envs).some((e) => !e.node || !e.asset));
  if (problems.length) {
    console.log(`\n需要确认 ${problems.length} 项:`);
    for (const x of problems) console.log(`  - ${x}`);
  }

  const out = {
    version: 1,
    defaults,
    projects: projects.map(({ pathOk, ...rest }) => rest),
  };
  if (!write) {
    console.log('\n(dry-run，未写文件。确认后加 --write)');
    return;
  }
  if (unresolved.length) {
    console.error(`\n还有 ${unresolved.length} 个项目未映射完，拒绝写入。先补 --path / --server。`);
    process.exitCode = 2;
    return;
  }
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(`\n已写入 ${OUT}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
