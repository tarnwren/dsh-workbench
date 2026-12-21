// 发版「阶段一」：检查 → 构建 → 推 Harbor。按 project.builder 分派：vite（默认）/ dockerfile / maven-jib。
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir, rm, readdir, cp } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runStream } from './local.js';

const PACKAGE_MANAGERS = new Set(['pnpm', 'npm', 'yarn']);

function pmOf(project) {
  return PACKAGE_MANAGERS.has(project?.packageManager) ? project.packageManager : 'pnpm';
}

async function gitOutput(cwd, args, opts = {}) {
  const out = await runStream('git', ['-C', cwd, ...args], { ...opts, onLog: () => {} });
  return out.join('\n').trim();
}

async function readPackageScripts(cwd) {
  const pkg = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'));
  return pkg.scripts || {};
}

/** 按包管理器 + installMode 生成安装参数（不用 npm ci，避免每次清空重装） */
function installArgs(pm, installMode) {
  if (installMode === 'skip') return null;
  if (pm === 'pnpm') return installMode === 'frozen' ? ['install', '--frozen-lockfile'] : ['install'];
  if (pm === 'npm') return ['install', '--no-audit', '--no-fund'];
  return ['install'];
}

async function readGitInfo(cwd, onLog) {
  const branch = (await gitOutput(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, onLog })) || 'HEAD';
  const commitLine = (await gitOutput(cwd, ['log', '-1', '--format=%H %s'], { cwd, onLog })) || '';
  const commitTime = (await gitOutput(cwd, ['log', '-1', '--format=%ci'], { cwd, onLog })) || '';
  const commit = commitLine.split(' ')[0] || '';
  let lastTag = '';
  try { lastTag = await gitOutput(cwd, ['describe', '--tags', '--abbrev=0'], { cwd, onLog }); } catch { /* 无 tag */ }
  const dirty = (await gitOutput(cwd, ['status', '--porcelain'], { cwd, onLog })) || '';
  return { branch, commit, commitLine, commitTime, lastTag, dirty };
}

/** 按配置的 Node 版本找 ~/.nvm/versions/node 下的 bin 目录；找不到返回空 */
async function resolveNodeBin(version) {
  const v = String(version || '').trim();
  if (!v) return '';
  const base = join(process.env.HOME || '', '.nvm', 'versions', 'node');
  let dirs = [];
  try { dirs = await readdir(base); } catch { return ''; }
  const want = v.startsWith('v') ? v : `v${v}`;
  const hit = dirs.find((d) => d === want) || dirs.find((d) => d.startsWith(`${want}.`) || d.startsWith(`${want}-`)) || dirs.find((d) => d.startsWith(want));
  return hit ? join(base, hit, 'bin') : '';
}

/** 创建本地 git tag（按 cat-station 口径）；pushGitTag 为真时推到 origin（无权限只提示，不阻塞） */
async function createLocalTag({ cwd, version, commit, project, onLog, signal }) {
  const silent = () => {};
  try {
    const existing = (await runStream('git', ['-C', cwd, 'tag', '--list', version], { cwd, onLog: silent })).join('\n').trim();
    if (existing) { onLog(`[tag] 本地已存在同名 tag ${version}，跳过创建`); return; }
    await runStream('git', ['-C', cwd, 'tag', version, commit], { cwd, onLog: silent, signal });
    onLog(`[tag] 已创建本地 tag ${version}`);
  } catch (err) {
    onLog(`[tag] 创建本地 tag 失败（不影响发版）：${String(err.message || err).slice(0, 150)}`);
    return;
  }
  if (!project.pushGitTag) return;
  try {
    await runStream('git', ['-C', cwd, 'push', 'origin', `refs/tags/${version}`], { cwd, onLog: silent, signal });
    onLog(`[tag] 已推送 tag ${version} 到 origin`);
  } catch (err) {
    const msg = String(err.message || err);
    if (/permission denied|403|forbidden|administrators|只允许管理员/i.test(msg)) onLog(`[tag] 无权推送远端 tag，已保留本地 tag ${version}`);
    else onLog(`[tag] 推送 tag 失败（不影响发版）：${msg.slice(0, 150)}`);
  }
}

/** 单架构推送后清理本地镜像（可选） */
async function cleanupLocalImage(ctx, imageRef, onLog) {
  if (!ctx.project.cleanupLocalImage) return;
  onLog(`[push] 清理本地镜像 ${imageRef}`);
  try { await runStream('docker', ['rmi', imageRef], { cwd: ctx.cwd, onLog: () => {} }); } catch { onLog('[push] 本地没有该镜像（跳过清理）'); }
}

/** 等一次 buildx build；失败抛错 */
async function buildxBuild({ cwd, platform, imageRef, onLog, signal, env }) {
  const multi = String(platform).includes(',');
  const args = ['buildx', 'build', '--platform', platform, '--push', '-t', imageRef, ...(multi ? ['--builder', 'webBuilder'] : []), ...(env && env.length ? env : []), '.'];
  await runStream('docker', args, { cwd, onLog, signal });
}

async function inspectManifest(imageRef, onLog, signal, cwd) {
  onLog('[push] 校验远端 manifest ...');
  await runStream('docker', ['buildx', 'imagetools', 'inspect', imageRef], { cwd, onLog, signal });
}

/**
 * 阶段一：检查/构建/推送。成功返回 imageRef 和版本信息；失败抛错。
 * builder: 'vite'（默认，前端）| 'dockerfile'（无构建的 Node 后端）| 'maven-jib'（Java 8 Maven 多模块）
 */
/** 版本号三段比较（忽略预发布后缀） */
function parseVerParts(v) {
  const m = String(v || '').trim().replace(/^v/, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
}
function cmpVer(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
/** 判断已装版本是否满足 package.json 的声明；不认识的写法返回 null（跳过） */
function satisfiesDeclared(installed, declared) {
  const spec = String(declared || '').trim();
  if (!spec) return null;
  if (/^\d/.test(spec)) return String(installed).trim() === spec; // 精确 pin：必须一模一样
  if (spec.startsWith('^') || spec.startsWith('~')) {
    const iv = parseVerParts(installed); const bv = parseVerParts(spec.slice(1));
    if (!iv || !bv) return null;
    if (cmpVer(iv, bv) < 0) return false;
    if (spec.startsWith('~')) return iv[0] === bv[0] && iv[1] === bv[1];
    const upper = bv[0] > 0 ? [bv[0] + 1, 0, 0] : bv[1] > 0 ? [0, bv[1] + 1, 0] : [0, 0, bv[2] + 1];
    return cmpVer(iv, upper) < 0;
  }
  return null; // >=1.0.0 / 1.x / latest 这类不判
}

/**
 * 构建前依赖版本对照：package.json 直接依赖的声明 vs node_modules 里实际装的版本。
 * 精确 pin 不一致必须停（2026-12-11 的教训：tag/version.json 全对但 bundle 里是错版本）。
 */
/** 85dp 的 package-lock.json 里有大量 registry.npm.taobao.org 死链，原样临时改成 npmmirror（装完还原） */
export function rewriteTaobaoLock(lock) {
  let count = 0;
  const fix = (deps) => {
    if (!deps || typeof deps !== 'object') return;
    for (const info of Object.values(deps)) {
      if (!info || typeof info !== 'object') continue;
      if (typeof info.resolved === 'string' && info.resolved.includes('registry.npm.taobao.org')) {
        const clean = info.resolved.split('?')[0];
        const m = clean.match(/^https?:\/\/registry\.npm\.taobao\.org\/(.+?)\/download\/(.+)$/);
        if (m) {
          const pkgPath = m[1];
          let tarball = m[2];
          if (tarball.includes('/')) tarball = tarball.split('/').pop();
          info.resolved = `https://registry.npmmirror.com/${pkgPath}/-/${tarball}`;
          count += 1;
        }
      }
      if (info.dependencies) fix(info.dependencies);
    }
  };
  fix(lock.dependencies);
  fix(lock.packages);
  return count;
}

export async function checkDependencyVersions(cwd, onLog) {
  let pkg;
  try { pkg = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')); } catch { return { checked: 0, problems: [] }; }
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  for (const n of Object.keys(pkg.optionalDependencies || {})) delete deps[n];
  const problems = [];
  let checked = 0;
  for (const [name, declared] of Object.entries(deps)) {
    const spec = String(declared || '').trim();
    if (!spec || /^(workspace|file|link|git|https?|npm):/.test(spec) || spec === '*') continue;
    let installed = '';
    try { installed = JSON.parse(await readFile(join(cwd, 'node_modules', ...name.split('/'), 'package.json'), 'utf8')).version || ''; } catch { /* 没装 */ }
    if (!installed) { problems.push(`${name}: 声明 ${spec}，node_modules 里没有`); continue; }
    const ok = satisfiesDeclared(installed, spec);
    if (ok === null) continue;
    checked += 1;
    if (!ok) problems.push(`${name}: 声明 ${spec}，实际装的是 ${installed}`);
  }
  if (problems.length) {
    onLog(`[check-deps] ✗ 有 ${problems.length} 个依赖和 package.json 对不上：`);
    for (const x of problems.slice(0, 30)) onLog(`[check-deps]   - ${x}`);
    throw new Error(`构建前依赖版本校验没通过（${problems.length} 项）——先重装依赖（或修 lock）再发`);
  }
  onLog(`[check-deps] 依赖版本与 package.json 一致（比了 ${checked} 个）✓`);
  return { checked, problems };
}

const KEY_BUNDLE_DEPS = ['vue', 'vue-router', 'ant-design-vue', 'echarts', '@angular/core', 'react', 'react-dom'];

/**
 * 推完镜像的「四校验」：架构 / nginx 版本 / 镜像内 version.json（镜像版本==imageRef）/ bundle 关键依赖版本。
 * 前三项不过就抛错（阶段一失败，不停在待确认）；bundle 反查是补充证据，不命中只提示。
 * 非 vite builder 只查架构。
 */
export async function postPushChecks({ project, env, imageRef, platform, builder = 'vite', onLog, signal, cwd }) {
  const cap = { cwd, signal, onLog: () => {} };
  onLog('[verify-image] 开始镜像校验（架构 / nginx / version.json / bundle 依赖）...');

  let platforms = [];
  try {
    const out = await runStream('docker', ['buildx', 'imagetools', 'inspect', '--format', '{{json .Image}}', imageRef], cap);
    const j = JSON.parse(out.join('\n'));
    platforms = j && j.architecture ? [`${j.os}/${j.architecture}`] : (j && typeof j === 'object' ? Object.keys(j) : []);
  } catch (e) {
    onLog(`[verify-image] 架构读取失败：${String(e?.message || e).slice(0, 160)}`);
  }
  const want = String(platform || '').split(',').map((x) => x.trim()).filter(Boolean);
  const missing = want.filter((w) => !platforms.includes(w));
  if (platforms.length) {
    onLog(`[verify-image] 架构：${platforms.join(', ')}${missing.length ? ` ✗ 缺 ${missing.join(', ')}` : ' ✓'}`);
    if (missing.length) throw new Error(`镜像架构不全：要 ${want.join('+')}，实际 ${platforms.join(',')}`);
  } else onLog('[verify-image] 架构：没读出来（跳过判断）');

  if (builder === 'angular85dp-middle') {
    // 中间层四校验（skill Step M5）：node/pm2 版本、/app/version.json 的镜像版本==imageRef、运行时 require + HMAC 签名
    const rp = want[0] || platforms[0] || 'linux/amd64';
    const drun = async (extra, tail) => (await runStream('docker', ['run', '--rm', '--platform', rp, ...extra, imageRef, ...tail], cap)).join('\n').trim();
    let nv = ''; let pm2 = '';
    try { nv = await drun(['--entrypoint', 'node'], ['-v']); } catch { /* 记录在日志里 */ }
    try { pm2 = await drun(['--entrypoint', 'sh'], ['-c', 'pm2 -v | tail -1']); } catch { /* 同上 */ }
    onLog(`[verify-image] node ${nv || '?'} · pm2 ${pm2 || '?'}`);
    let verGot = '';
    try { verGot = await drun(['--entrypoint', 'node'], ['-e', "console.log(require('/app/version.json')['镜像版本'])"]);
    } catch (e) { throw new Error(`读 /app/version.json 失败：${String(e?.message || e).slice(0, 160)}`); }
    if (verGot !== imageRef) throw new Error(`中间层 /app/version.json 的镜像版本不是 ${imageRef}（拿到 ${verGot.slice(0, 80)}）`);
    onLog('[verify-image] /app/version.json 的镜像版本 == imageRef ✓');
    let runtime = '';
    try {
      runtime = await drun(['-e', 'SERVER_HMAC_MASTER_KEY=verify-key', '--entrypoint', 'node'], ['-e',
        "const br=require('/app/services/BaseRequest'); const sig=br.signGatewayHeaders({url:'/test',method:'POST',data:{a:1},authorization:'Bearer tok'}); require('/app/node_modules/koa-body-parsers'); require('/app/node_modules/koa-better-body'); console.log('LOAD_OK', Object.keys(sig).join(','));"]);
    } catch (e) { throw new Error(`中间层运行时校验失败：${String(e?.message || e).slice(0, 200)}`); }
    if (!/^LOAD_OK\b/m.test(runtime)) throw new Error(`中间层运行时校验没输出 LOAD_OK：${runtime.slice(0, 200)}`);
    onLog('[verify-image] BaseRequest HMAC 签名 + koa-body-parsers/koa-better-body 加载 ✓');
    onLog('[verify-image] 四校验完成');
    return;
  }
  if (builder !== 'vite' && builder !== 'angular85dp') { onLog('[verify-image] 非前端 builder，跳过 nginx/version.json/bundle 校验'); return; }

  const runPlatform = want[0] || platforms[0] || 'linux/amd64';
  const run = async (extraArgs, cmd) => {
    const args = ['run', '--rm', '--platform', runPlatform, ...extraArgs, imageRef, ...(cmd || [])];
    return (await runStream('docker', args, cap)).join('\n');
  };

  // nginx 版本
  let nginxLine = '';
  try {
    const nginxOut = await run(['--entrypoint', 'nginx'], ['-v']);
    nginxLine = nginxOut.split('\n').map((x) => x.trim()).find((x) => /nginx version/i.test(x)) || '';
  } catch (e) { onLog(`[verify-image] nginx -v 失败：${String(e?.message || e).slice(0, 120)}`); }
  if (nginxLine) onLog(`[verify-image] nginx: ${nginxLine} ✓`);
  else throw new Error('镜像里读不到 nginx 版本');

  // 镜像内 version.json：镜像版本必须等于 imageRef
  let vjText = '';
  try {
    vjText = await run(['--entrypoint', 'sh'], ['-c', 'for f in $(find / -xdev -name version.json 2>/dev/null); do echo "===VERFILE $f"; cat $f; echo; done']);
  } catch (e) { onLog(`[verify-image] 读镜像内 version.json 失败：${String(e?.message || e).slice(0, 120)}`); }
  const chunks = vjText.split('===VERFILE ').slice(1);
  let foundVer = '';
  for (const ch of chunks) {
    const nl = ch.indexOf('\n');
    const path = ch.slice(0, nl).trim();
    const body = ch.slice(nl + 1);
    try {
      const j = JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1));
      if (j['镜像版本'] === imageRef) { foundVer = path; break; }
    } catch { /* 不是 JSON 就看下一个 */ }
  }
  if (foundVer) onLog(`[verify-image] version.json 的镜像版本 == imageRef ✓（${foundVer}）`);
  else throw new Error(`镜像内没找到 镜像版本 == ${imageRef} 的 version.json（找到 ${chunks.length} 个）`);

  // bundle 内关键依赖版本（补充证据）
  let pkg = {};
  try { pkg = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')); } catch { /* 无 package.json */ }
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const checks = [];
  for (const n of KEY_BUNDLE_DEPS) {
    if (!deps[n]) continue;
    let v = '';
    try { v = JSON.parse(await readFile(join(cwd, 'node_modules', ...n.split('/'), 'package.json'), 'utf8')).version || ''; } catch { /* 没装 */ }
    if (v) checks.push([n, v]);
  }
  if (checks.length) {
    const script = checks.map(([n, v]) => `echo "===BUNDLE ${n}@${v}"; grep -rlF --include='*.js' '${v}' /usr/share/nginx/html /html-ui 2>/dev/null | head -1`).join('\n');
    let bout = '';
    try { bout = await run(['--entrypoint', 'sh'], ['-c', script]); } catch { /* 忽略 */ }
    const seen = new Set();
    for (const line of bout.split('\n')) if (line.startsWith('===BUNDLE ')) seen.add(line.slice(10));
    for (const [n, v] of checks) onLog(`[verify-image] bundle 依赖 ${n}@${v}：${seen.has(`${n}@${v}`) ? '命中 ✓' : '未命中（可能被压缩/树摇，不判失败）'}`);
  } else onLog('[verify-image] 无关键 bundle 依赖可查');
  onLog('[verify-image] 四校验完成');
}

export async function runStageOne(ctx) {
  const { project, env, defaults, version, imageRef, onLog, signal, dryRun = false } = ctx;
  const cwd = ctx.workdir || project.path; // 按 commit 构建时是临时 worktree 里的同名子目录
  const platform = env.platform || defaults.platform || 'linux/amd64';
  const builder = project.builder || 'vite';
  const checks = project.checks || {};

  // ── 通用检查 ──
  onLog(`[check] 项目 ${project.id} · 目录 ${cwd} · builder=${builder}`);
  if (!existsSync(cwd)) throw new Error(`项目目录不存在：${cwd}`);
  // path 可能是仓库的子目录（如 repo/subdir）：用 git rev-parse 判断，别只看 .git 在不在
  let isGitRepo = '';
  try { isGitRepo = await gitOutput(cwd, ['rev-parse', '--is-inside-work-tree']); } catch { /* 不是 git 仓库 */ }
  if (isGitRepo !== 'true') throw new Error(`不是 git 仓库：${cwd}`);

  const git = await readGitInfo(cwd, onLog);
  onLog(`[check] 分支 ${git.branch} · commit ${git.commit.slice(0, 7)}${git.lastTag ? ` · 最近 tag ${git.lastTag}` : ''}${git.dirty ? ` · 工作区有 ${git.dirty.split('\n').length} 处改动（会进入构建）` : ''}`);

  const dockerInfo = async () => {
    await runStream('docker', ['info', '--format', '{{.ServerVersion}}'], { cwd, onLog: (l) => onLog(`[check] Docker：${l}`), signal });
  };
  const harborCheck = async (ref) => {
    const registry = ref.split('/')[0];
    try {
      const dockerConfig = JSON.parse(await readFile(join(process.env.HOME || '', '.docker', 'config.json'), 'utf8'));
      const hasAuth = Boolean(dockerConfig?.auths?.[registry] || dockerConfig?.auths?.[`https://${registry}`]);
      onLog(`[check] Harbor 凭据（${registry}）：${hasAuth ? '已登记' : '未在 docker config 里找到（push 时可能会要求登录）'}`);
    } catch {
      onLog('[check] Harbor 凭据检查跳过（读不到 ~/.docker/config.json）');
    }
  };

  // ── 分支：dockerfile（Node 后端，无构建步骤，直接 Dockerfile 构建）──
  if (builder === 'dockerfile') {
    const dockerfilePath = join(cwd, project.dockerfilePath || 'Dockerfile');
    if (!existsSync(dockerfilePath)) throw new Error(`找不到 Dockerfile：${dockerfilePath}`);
    // 基础镜像覆盖：只在 env.baseImage 明确配置时（如自带 pm2 的 node 基础镜像）；不套 defaults（那是前端的 nginx）
    const baseImage = env.baseImage || project.image?.baseImage || '';
    onLog(`[check] 构建命令：docker buildx · 平台 ${platform} · 镜像 ${imageRef}${baseImage ? ` · 基础镜像覆盖 ${baseImage}` : ''}`);
    await dockerInfo();
    await harborCheck(imageRef);
    if (dryRun) {
      onLog('[dry-run] 检查通过，跳过构建与推送');
      return { ...git, version, imageRef, platform, builder, dryRun: true };
    }
    let tmpDockerfile = '';
    if (baseImage) {
      const dfText = await readFile(dockerfilePath, 'utf8');
      const replaced = dfText.replace(/^FROM\s+.+$/m, `FROM ${baseImage}`);
      if (replaced === dfText) onLog('[check] 警告：Dockerfile 没有 FROM 行，基础镜像覆盖未生效');
      else {
        const tmpDir = join(process.cwd(), 'data', 'release', 'tmp');
        await mkdir(tmpDir, { recursive: true });
        tmpDockerfile = join(tmpDir, `Dockerfile.${project.id}.${Date.now()}`);
        await writeFile(tmpDockerfile, replaced, 'utf8');
        onLog(`[check] 临时 Dockerfile：FROM 换成 ${baseImage}（构建后清理）`);
      }
    }
    try {
      onLog(`[push] docker buildx build --platform ${platform} --push -t ${imageRef} ...`);
      await buildxBuild({ cwd, platform, imageRef, onLog, signal, env: tmpDockerfile ? ['-f', tmpDockerfile] : undefined });
    } finally {
      if (tmpDockerfile) { try { await rm(tmpDockerfile, { force: true }); } catch { /* 清理失败不影响 */ } }
    }
    await inspectManifest(imageRef, onLog, signal, cwd);
    await postPushChecks({ project, env, imageRef, platform, builder, onLog, signal, cwd });
    await cleanupLocalImage({ project, cwd }, imageRef, onLog);
    await createLocalTag({ cwd, version, commit: git.commit, project, onLog, signal });
    onLog(`[push] 完成：${imageRef}`);
    return { ...git, version, imageRef, platform, builder };
  }

  // ── 分支：maven-jib（Java 8 多模块，容器 mvn + Jib）──
  if (builder === 'maven-jib') {
    const pomPath = join(cwd, 'pom.xml');
    if (!existsSync(pomPath)) throw new Error(`找不到 pom.xml：${pomPath}`);
    const pomText = await readFile(pomPath, 'utf8');
    const revMatch = pomText.match(/<revision>([^<]+)<\/revision>/);
    const oldRevision = revMatch ? revMatch[1].trim() : '';
    onLog(`[check] Maven 项目 · 当前 revision=${oldRevision || '(无)'} · 目标版本 ${version}`);
    onLog(`[check] 构建：docker run maven:3.8.8-eclipse-temurin-8 mvn clean package -DskipTests${project.module ? ` -pl ${project.module} -am` : ''}`);
    await dockerInfo();
    await harborCheck(imageRef);
    if (dryRun) {
      onLog('[dry-run] 检查通过，跳过构建与推送');
      return { ...git, version, imageRef, platform, builder, dryRun: true, revision: oldRevision };
    }
    // 改 <revision> 为目标版本（只改一行；构建后还原）
    let backupPath = '';
    let changed = false;
    if (oldRevision && oldRevision !== version) {
      backupPath = join(cwd, `.pom.xml.bak-${Date.now()}`);
      await writeFile(backupPath, pomText, 'utf8');
      await writeFile(pomPath, pomText.replace(/<revision>[^<]+<\/revision>/, `<revision>${version}</revision>`), 'utf8');
      changed = true;
      onLog(`[build] 已把 pom.xml 的 revision ${oldRevision} → ${version}（构建后还原）`);
    }
    const m2 = join(process.env.HOME || '', '.m2');
    const args = ['run', '--rm',
      '-v', `${cwd}:/usr/src/mymaven`,
      '-v', `${join(m2, 'settings-docker.xml')}:/usr/share/maven/ref/settings.xml`,
      '-v', `${join(m2, 'repository')}:/usr/share/maven/ref/repository`,
      '-w', '/usr/src/mymaven',
      'maven:3.8.8-eclipse-temurin-8',
      'mvn', 'clean', 'package', '-DskipTests'];
    if (project.module) args.push('-pl', project.module, '-am');
    try {
      onLog(`[build] mvn clean package -DskipTests${project.module ? ` -pl ${project.module} -am` : ''} ...`);
      await runStream('docker', args, { cwd, onLog, signal });
    } finally {
      if (changed) {
        try { await writeFile(pomPath, pomText, 'utf8'); await rm(backupPath, { force: true }); onLog('[build] pom.xml revision 已还原'); } catch { /* 还原失败提醒 */ }
      }
    }
    await inspectManifest(imageRef, onLog, signal, cwd);
    await postPushChecks({ project, env, imageRef, platform, builder, onLog, signal, cwd });
    await createLocalTag({ cwd, version, commit: git.commit, project, onLog, signal });
    onLog(`[push] 完成：${imageRef}`);
    return { ...git, version, imageRef, platform, builder, revision: version };
  }

  // ── 分支：angular85dp-middle（85dp 中间层 server：Node14 Babel 编译 → 容器内装生产依赖 → buildx push）──
  if (builder === 'angular85dp-middle') {
    const skillDir = process.env.WB_85DP_SKILL_DIR || join(process.env.HOME || '', '.workbuddy', 'skills', 'tarn-habor-85dp');
    const baseImage = env.baseImage || project.baseImage || 'zykj.habor.hgyq365.cn:8088/zcpt/app-middle:gd-app-middle.3.8.1-20261209.release.7';
    if (!existsSync(join(cwd, 'package.json'))) throw new Error(`没有 package.json：${cwd}`);
    if (!existsSync(join(skillDir, 'scripts', 'build_and_push_middle.sh'))) throw new Error(`找不到 85dp skill 脚本：${skillDir}`);
    onLog(`[check] 构建命令：85dp server（build_server_dist.sh → build_and_push_middle.sh）· 平台 ${platform} · 镜像 ${imageRef}`);
    onLog(`[check] 底座镜像：${baseImage}`);
    await dockerInfo();
    await harborCheck(imageRef);

    if (dryRun) {
      onLog('[dry-run] 检查通过，跳过构建与推送');
      return { ...git, version, imageRef, platform, builder, dryRun: true };
    }

    // 1) Node14 Babel 6 编译 server → dist（skill 脚本：锁文件死链/GitHub 依赖重写、npm run build、node --check）
    onLog('[build] 85dp server 编译（build_server_dist.sh）...');
    await runStream('bash', [join(skillDir, 'scripts', 'build_server_dist.sh'), cwd], { cwd, onLog, signal });

    // 2) version.json（gd-app-middle 格式：应用名称 / 镜像版本 / 构建信息 VERSION+GIT_LAST_COMMIT+GIT_COMMIT_TIME）
    const vPath = join(cwd, project.versionFilePath || 'dist/version.json');
    const vPayload = {
      '应用名称': project.appName || 'gd-app-middle',
      '镜像版本': imageRef,
      '构建信息': {
        'VERSION': git.branch === 'HEAD' ? '' : `origin/${git.branch}`,
        'GIT_LAST_COMMIT': git.commitLine,
        'GIT_COMMIT_TIME': git.commitTime,
      },
    };
    await writeFile(vPath, `${JSON.stringify(vPayload, null, 4)}\n`, 'utf8');
    onLog(`[build] 已写入 ${vPath}（镜像版本=${imageRef}）`);

    // 3) 容器内重装 production 依赖（保留原版 koa-body-parsers）并 buildx 推送
    onLog('[push] 85dp server 镜像构建（build_and_push_middle.sh）...');
    await runStream('bash', [join(skillDir, 'scripts', 'build_and_push_middle.sh')], { cwd, onLog, signal, env: {
      ...(String(platform).includes(',') ? { BUILDX_BUILDER: 'webBuilder' } : {}),
      SERVER_DIR: cwd, TAG: imageRef, PLATFORM: platform,
      MIDDLE_VERSION: `origin/${git.branch === 'HEAD' ? '' : git.branch}`,
      GIT_REVISION: git.commit, IMAGE_VERSION_LABEL: version,
      PM2_IMAGE: baseImage, PUSH: 'true',
    } });

    await inspectManifest(imageRef, onLog, signal, cwd);
    await postPushChecks({ project, env, imageRef, platform, builder, onLog, signal, cwd });
    await createLocalTag({ cwd, version, commit: git.commit, project, onLog, signal });
    onLog(`[push] 完成：${imageRef}`);
    return { ...git, version, imageRef, platform, builder };
  }

  // ── 分支：vite（默认，前端） / angular85dp（85dp 前端，复用 vite 的推送逻辑）──
  const isAngular85 = builder === 'angular85dp';
  const pm = pmOf(project);
  const buildCommand = env.buildCommand || 'build';
  if (!existsSync(join(cwd, 'package.json'))) throw new Error(`没有 package.json：${cwd}`);
  const scripts = await readPackageScripts(cwd);
  // buildCommand 可以是 package.json 脚本名，也可以是原始命令（如 "vite build --mode up"）
  const isScript = Boolean(scripts[buildCommand]);
  const isRawCommand = !isScript && (/\s/.test(buildCommand) || /^(npx|pnpm|npm|yarn|vite|node)\b/.test(buildCommand));
  if (!isScript && !isRawCommand) throw new Error(`package.json 里没有构建脚本 "${buildCommand}"（也不是可执行的命令）`);

  onLog(`[check] 包管理器 ${pm} · 构建命令 ${isScript ? `${pm} run ${buildCommand}` : buildCommand} · 平台 ${platform} · 镜像 ${imageRef}`);

  const baseImage = env.baseImage || project.image?.baseImage || defaults.baseImage || '';
  const dockerfileRel = project.dockerfilePath || 'Dockerfile';
  const dockerfilePath = join(cwd, dockerfileRel);
  if (!existsSync(dockerfilePath)) throw new Error(`找不到 Dockerfile：${dockerfilePath}`);
  if (baseImage) onLog(`[check] 基础镜像：${baseImage}`);
  await dockerInfo();
  await harborCheck(baseImage || imageRef);

  if (dryRun) {
    onLog('[dry-run] 检查通过，跳过构建与推送');
    return { ...git, version, imageRef, platform, baseImage, builder, dryRun: true };
  }

  // Node 版本覆盖（可选）：把对应 ~/.nvm/versions/node/<v>/bin 放到 PATH 前面
  let nodeBin = '';
  if (project.nodeVersion) {
    nodeBin = await resolveNodeBin(project.nodeVersion);
    if (!nodeBin) throw new Error(`配置了 nodeVersion=${project.nodeVersion}，但 ~/.nvm/versions/node 下找不到对应版本`);
    onLog(`[check] Node 版本覆盖：${project.nodeVersion}（${nodeBin}）`);
  }
  const runEnv = (extra = {}) => ({ ...(nodeBin ? { PATH: `${nodeBin}:${process.env.PATH || ''}` } : {}), ...extra });

  // 构建
  const install = installArgs(pm, checks.installMode);
  if (isAngular85) {
    // 85dp：Node 14 + NG_CLI_ANALYTICS=false；lockfile 死链临时重写成 npmmirror，装完还原
    const lockPath = join(cwd, 'package-lock.json');
    if (install) {
      onLog('[build] 85dp 依赖安装（lockfile 死链重写 → npm install）...');
      const original = await readFile(lockPath, 'utf8');
      try {
        const lock = JSON.parse(original);
        const n = rewriteTaobaoLock(lock);
        await writeFile(lockPath, JSON.stringify(lock, null, 2), 'utf8');
        onLog(`[build] lockfile 死链重写：${n} 条 taobao → npmmirror`);
        await runStream('npm', ['install', '--no-audit', '--no-fund'], { cwd, onLog, signal, env: runEnv({ NG_CLI_ANALYTICS: 'false' }) });
      } finally {
        await writeFile(lockPath, original, 'utf8');
        onLog('[build] package-lock.json 已还原');
      }
    } else onLog('[build] 跳过依赖安装（installMode=skip）');
  } else if (install) {
    onLog(`[build] ${pm} ${install.join(' ')} ...`);
    await runStream(pm, install, { cwd, onLog, signal, env: runEnv() });
  } else {
    onLog('[build] 跳过依赖安装（installMode=skip）');
  }
  if (checks.typecheck) {
    if (scripts.typecheck) {
      onLog('[build] 类型检查 ...');
      await runStream(pm, ['run', 'typecheck'], { cwd, onLog, signal, env: runEnv() });
    } else onLog('[build] 跳过 typecheck（package.json 中无 typecheck 脚本）');
  }
  if (checks.lint) {
    if (scripts.lint) {
      onLog('[build] lint ...');
      await runStream(pm, ['run', 'lint'], { cwd, onLog, signal, env: runEnv() });
    } else onLog('[build] 跳过 lint（package.json 中无 lint 脚本）');
  }
  await checkDependencyVersions(cwd, onLog);
  const buildEnv = { VERSION: version, ...(isAngular85 ? { NG_CLI_ANALYTICS: 'false' } : {}) };
  if (isScript) {
    onLog(`[build] ${pm} run ${buildCommand} ...`);
    await runStream(pm, ['run', buildCommand], { cwd, onLog, signal, env: runEnv(buildEnv) });
  } else {
    const parts = buildCommand.split(/\s+/).filter(Boolean);
    onLog(`[build] ${buildCommand} ...`);
    const runner = pm === 'pnpm' ? ['pnpm', ['exec', ...parts]] : pm === 'yarn' ? ['yarn', parts] : ['npx', parts];
    await runStream(runner[0], runner[1], { cwd, onLog, signal, env: runEnv({ VERSION: version }) });
  }

  // version.json（线上格式：应用名称 / 镜像版本 / 构建信息）
  const versionPath = join(cwd, project.versionFilePath || 'dist/version.json');
  let versionPayload;
  if (isAngular85) {
    // 85dp 的构建信息是 CLIENT_VERSION / PROCESS_VERSION / TOOLS_VERSION / GIT_LAST_COMMIT / GIT_COMMIT_TIME
    let prev = {};
    try { prev = JSON.parse(await readFile(versionPath, 'utf8')); } catch { /* 新构建可能还没有 */ }
    const prevInfo = prev['构建信息'] || {};
    versionPayload = {
      '应用名称': prev['应用名称'] || project.appName || env.serviceName || project.id,
      '镜像版本': imageRef,
      '构建信息': {
        'CLIENT_VERSION': `origin/${git.branch === 'HEAD' ? '' : git.branch}`,
        'PROCESS_VERSION': prevInfo.PROCESS_VERSION || project.processVersion || 'origin/main',
        'TOOLS_VERSION': prevInfo.TOOLS_VERSION || project.toolsVersion || 'origin/main',
        'GIT_LAST_COMMIT': git.commitLine,
        'GIT_COMMIT_TIME': git.commitTime,
      },
    };
  } else {
    versionPayload = {
      '应用名称': project.appName || env.serviceName || project.id,
      '镜像版本': imageRef,
      '构建信息': {
        'VERSION': git.branch === 'HEAD' ? '' : `origin/${git.branch}`,
        'GIT_LAST_COMMIT': git.commitLine,
        'GIT_COMMIT_TIME': git.commitTime,
      },
    };
  }
  await mkdir(dirname(versionPath), { recursive: true });
  await writeFile(versionPath, `${JSON.stringify(versionPayload, null, 2)}\n`, 'utf8');
  onLog(`[build] 已写入 ${versionPath}（镜像版本=${imageRef}）`);

  // 推送（基础镜像：有 ARG 传 build-arg；没有 ARG 用临时 Dockerfile 替换 nginx 的 FROM）
  // buildMode=dist：只把 Dockerfile + dist 拷到临时上下文；默认 full=整个项目目录
  const buildxArgs = ['buildx', 'build', '--platform', platform, '--push', '-t', imageRef];
  if (String(platform).includes(',')) buildxArgs.push('--builder', 'webBuilder');
  const dfText = await readFile(dockerfilePath, 'utf8');
  let dockerfileToUse = '';
  if (baseImage) {
    if (/^\s*ARG\s+IMAGE_VERSION\b/m.test(dfText)) {
      buildxArgs.push('--build-arg', `IMAGE_VERSION=${baseImage}`);
      onLog(`[push] 通过 --build-arg IMAGE_VERSION=${baseImage} 指定基础镜像`);
    } else {
      const replaced = dfText.split('\n').map((line) => (/^\s*FROM\s+.*nginx/i.test(line) ? `FROM ${baseImage}` : line)).join('\n');
      if (replaced === dfText) onLog('[push] 警告：Dockerfile 没有 nginx 基础镜像的 FROM 行，基础镜像设置未生效');
      else {
        dockerfileToUse = replaced;
        onLog(`[push] Dockerfile 无 ARG IMAGE_VERSION，临时把 FROM 换成 ${baseImage}`);
      }
    }
  }
  let contextDir = cwd;
  let tmpPath = '';
  if (project.buildMode === 'dist') {
    tmpPath = join(process.cwd(), 'data', 'release', 'tmp', `ctx-${project.id}-${Date.now()}`);
    await mkdir(tmpPath, { recursive: true });
    await cp(join(cwd, 'dist'), join(tmpPath, 'dist'), { recursive: true });
    await writeFile(join(tmpPath, 'Dockerfile'), dockerfileToUse || dfText, 'utf8');
    contextDir = tmpPath;
    onLog('[push] buildMode=dist：只把 Dockerfile + dist 拷到临时上下文');
  } else if (dockerfileToUse) {
    tmpPath = join(process.cwd(), 'data', 'release', 'tmp', `Dockerfile.${project.id}.${Date.now()}`);
    await mkdir(dirname(tmpPath), { recursive: true });
    await writeFile(tmpPath, dockerfileToUse, 'utf8');
    buildxArgs.push('-f', tmpPath);
  }
  buildxArgs.push(contextDir);
  try {
    onLog(`[push] docker buildx build --platform ${platform} --push -t ${imageRef} ...`);
    await runStream('docker', buildxArgs, { cwd, onLog, signal, env: { VERSION: version } });
  } catch (err) {
    throw new Error(`镜像构建/推送失败：${err.message}`);
  } finally {
    if (tmpPath) { try { await rm(tmpPath, { recursive: true, force: true }); } catch { /* 清理失败不影响结果 */ } }
  }
  await inspectManifest(imageRef, onLog, signal, cwd);
  await postPushChecks({ project, env, imageRef, platform, builder, onLog, signal, cwd });
  await cleanupLocalImage({ project, cwd }, imageRef, onLog);
  await createLocalTag({ cwd, version, commit: git.commit, project, onLog, signal });
  onLog(`[push] 完成：${imageRef}`);
  return { ...git, version, imageRef, platform, baseImage, builder };
}
