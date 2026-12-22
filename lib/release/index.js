// 发版服务（阶段 1）：项目列表与只读状态。构建/推送/部署在后续阶段接入。
// 服务器操作统一交给 agent-exec 的堡垒机会话（它已实现 JMS 菜单 + 独立会话）。

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { readFile, writeFile, mkdir, rm, symlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadReleaseConfig, loadEnvironments, resolveReleaseConfig, validateReleaseConfig, imageRefOf, saveReleaseConfig, saveEnvironments, validateEnvironments } from './config.js';
import { createReleaseStore } from './store.js';
import { runStageOne } from './pipeline.js';
import { runStageTwo, preflight } from './remote.js';
import { SCAN_SERVICE_PY } from './remote-scripts.js';

const exec = promisify(execFile);

async function git(path, args, timeout = 8000) {
  try {
    const { stdout } = await exec('git', ['-C', path, ...args], { timeout, maxBuffer: 2 * 1024 * 1024 });
    return stdout.trim();
  } catch {
    return null;
  }
}

/** 从镜像名解析 registry / repository / 建议项目 id / 建议基础版本（照 cat-station 口径） */
function parseImageRef(image, fallbackServiceName) {
  if (!image) return { registry: null, repository: null, suggestedProjectId: fallbackServiceName || null, suggestedBaseVersion: null };
  const noDigest = String(image).split('@')[0];
  const lastColon = noDigest.lastIndexOf(':');
  const lastSlash = noDigest.lastIndexOf('/');
  const hasTag = lastColon > lastSlash;
  const withoutTag = hasTag ? noDigest.slice(0, lastColon) : noDigest;
  const tag = hasTag ? noDigest.slice(lastColon + 1) : '';
  let registry = null;
  let repository = withoutTag;
  const firstSlash = withoutTag.indexOf('/');
  if (firstSlash >= 0) {
    const firstPart = withoutTag.slice(0, firstSlash);
    if (firstPart.includes('.') || firstPart.includes(':') || firstPart === 'localhost') {
      registry = firstPart;
      repository = withoutTag.slice(firstSlash + 1);
    }
  }
  let suggestedProjectId = null;
  let suggestedBaseVersion = null;
  if (tag) {
    const m = tag.match(/^([A-Za-z0-9_-]+)\.(\d+(?:\.\d+)+)(?:[-.].*)?$/);
    if (m) { suggestedProjectId = m[1]; suggestedBaseVersion = m[2]; }
    else { const v = tag.match(/(\d+(?:\.\d+)+)/); if (v) suggestedBaseVersion = v[1]; }
  }
  if (!suggestedProjectId) suggestedProjectId = fallbackServiceName || (repository ? repository.split('/').pop() : null);
  return { registry, repository, suggestedProjectId, suggestedBaseVersion };
}

/** 本地 git 只读信息：分支、最近 tag、未发布提交数、工作区是否干净。 */
export async function readGitState(path) {
  if (!existsSync(path)) return { ok: false, reason: '项目目录不存在' };
  // 不要求 .git 就在 path 下：子目录（如 repo/subdir）的仓库根在父目录，git -C 自己会往上找
  if (!(await git(path, ['rev-parse', '--is-inside-work-tree']))) return { ok: false, reason: '不是 git 仓库' };
  const branch = (await git(path, ['rev-parse', '--abbrev-ref', 'HEAD'])) || '';
  const tag = (await git(path, ['describe', '--tags', '--abbrev=0'])) || '';
  let ahead = null;
  if (tag) {
    const n = await git(path, ['rev-list', '--count', `${tag}..HEAD`]);
    ahead = n === null ? null : Number(n);
  }
  const dirty = (await git(path, ['status', '--porcelain'])) || '';
  let unreleased = [];
  if (tag) {
    const log = await git(path, ['log', '--format=%h %s', `${tag}..HEAD`]);
    unreleased = log ? log.split('\n').filter(Boolean).slice(0, 20) : [];
  }
  return {
    ok: true,
    branch,
    lastTag: tag,
    commitsSinceTag: ahead,
    unreleased,
    dirty: dirty.length > 0,
    dirtyCount: dirty ? dirty.split('\n').filter(Boolean).length : 0,
  };
}


/** 按 commit 构建：在临时 git worktree 里检出指定 commit，不动当前工作区/分支 */
export async function createCommitWorktree(project, commit) {
  const top = await git(project.path, ['rev-parse', '--show-toplevel']);
  if (!top) throw new Error('项目目录不是 git 仓库，不能按 commit 构建');
  const prefix = (await git(project.path, ['rev-parse', '--show-prefix'])) || '';
  const sha = await git(top, ['rev-parse', '--verify', `${commit}^{commit}`]);
  if (!sha) throw new Error(`找不到 commit：${commit}`);
  const wt = join(tmpdir(), `wb-commit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const out = await git(top, ['worktree', 'add', '--detach', wt, sha]);
  if (out === null) throw new Error(`git worktree add 失败（commit ${commit}）`);
  const workdir = prefix ? join(wt, prefix) : wt;
  // 原目录的 node_modules 软链过来（installMode=skip 时可直接构建）
  const origNm = join(project.path, 'node_modules');
  if (existsSync(origNm) && !existsSync(join(workdir, 'node_modules'))) {
    try { await symlink(origNm, join(workdir, 'node_modules'), 'dir'); } catch { /* 建不了就交给 install */ }
  }
  return { top, wt, workdir, sha };
}
export async function removeCommitWorktree(info) {
  if (!info) return;
  try { await rm(info.wt, { recursive: true, force: true }); } catch { /* 清理失败不阻塞 */ }
  try { await git(info.top, ['worktree', 'prune']); } catch { /* 同上 */ }
}

const STAGE_TIMES_KEYS = new Set(['check', 'build', 'push', 'preflight', 'deploy', 'verify']);
/** 日志行前缀 → 阶段 key（和前端 STAGES 对齐）；返回空串表示不算阶段 */
function stageKeyOfLog(text) {
  const m = /^\[([a-zA-Z0-9_-]+)\]/.exec(String(text));
  if (!m) return '';
  let k = m[1];
  if (k === 'dry-run') k = 'check';
  if (k === 'rollback') k = 'deploy';
  return STAGE_TIMES_KEYS.has(k) ? k : '';
}

export function createReleaseService({ root, ssh, agentExec, log = () => {} } = {}) {
  const store = createReleaseStore(root);

  async function load() {
    const [rawCfg, environments] = await Promise.all([loadReleaseConfig(root), loadEnvironments(root)]);
    const cfg = resolveReleaseConfig(rawCfg, environments);
    const check = validateReleaseConfig(cfg, environments);
    return { cfg, check, environments };
  }

  async function projects() {
    const { cfg, check, environments } = await load();
    const history = await store.list();
    const items = [];
    for (const project of cfg.projects) {
      const gitState = await readGitState(project.path);
      const envs = Object.entries(project.envs || {}).map(([name, env]) => {
        const recent = history.find((r) => r.projectId === project.id && r.env === name) || null;
        return {
          name,
          environment: env.environment || '',
          node: env.node,
          asset: env.asset,
          composeFile: env.composeFile,
          serviceName: env.serviceName,
          url: env.url || '',
          buildCommand: env.buildCommand || '',
          imageRef: imageRefOf(project, env, cfg.defaults),
          currentVersion: recent?.status === 'deployed' || recent?.status === 'verified' ? recent.imageRef || '' : '',
          lastRelease: recent
            ? { id: recent.id, status: recent.status, at: recent.at, imageRef: recent.imageRef || '', version: recent.version || '', verified: Boolean(recent.verified) }
            : null,
        };
      });
      items.push({
        id: project.id,
        name: project.name || project.id,
        path: project.path,
        packageManager: project.packageManager || 'pnpm',
        baseVersion: project.baseVersion || '',
        image: project.image || {},
        builder: project.builder || 'vite',
        tagPrefix: project.tagPrefix || '',
        appName: project.appName || '',
        nodeVersion: project.nodeVersion || '',
        buildMode: project.buildMode || 'full',
        dockerfilePath: project.dockerfilePath || '',
        versionFilePath: project.versionFilePath || '',
        checks: project.checks || {},
        git: gitState,
        envs,
      });
    }
    return { ok: true, defaults: cfg.defaults, environments: environments || {}, configErrors: check.errors, projects: items };
  }

  async function status(projectId, envName) {
    const { cfg, check } = await load();
    const project = cfg.projects.find((p) => p.id === projectId);
    if (!project) return { ok: false, reason: `没有项目 ${projectId}` };
    const env = (project.envs || {})[envName];
    if (!env) return { ok: false, reason: `项目 ${projectId} 没有环境 ${envName}` };
    const gitState = await readGitState(project.path);
    const history = (await store.list()).filter((r) => r.projectId === projectId && r.env === envName);
    return {
      ok: true,
      project: { id: project.id, name: project.name || project.id, path: project.path },
      env: {
        name: envName,
        node: env.node,
        asset: env.asset,
        composeFile: env.composeFile,
        serviceName: env.serviceName,
        url: env.url || '',
        imageRef: imageRefOf(project, env, cfg.defaults),
      },
      git: gitState,
      history,
      configErrors: check.errors,
    };
  }

  /** 内存里的进行中任务：id -> { status, subscribers, ... } */
  const tasks = new Map()

  /** 日志串行落盘 + 推送给订阅者（SSE/轮询都从这里读） */
  function makeLogger(task) {
    let chain = Promise.resolve()
    const log = (line) => {
      const text = String(line)
      const sk = stageKeyOfLog(text)
      if (sk) { if (!task.stageTimes) task.stageTimes = {}; if (!task.stageTimes[sk]) task.stageTimes[sk] = Date.now() }
      chain = chain.then(async () => {
        try { await store.appendLog(task.id, text) } catch { /* 日志坏了不影响流程 */ }
        for (const fn of task.subscribers) { try { fn(text) } catch { /* 订阅方已断 */ } }
      })
      return chain
    }
    return log
  }

  /** 生成版本号：<baseVersion>-<YYYYMMDD>.release.<当天序号> */
  async function nextVersion(project, envName) {
    const dayKey = new Date().toISOString().slice(0, 10)
    const today = dayKey.replace(/-/g, '')
    const history = await store.list()
    const n = history.filter((r) => r.projectId === project.id && r.env === envName && String(r.at || '').slice(0, 10) === dayKey).length + 1
    // Java 项目（maven-jib）的版本号习惯是点号：baseVersion.YYYYMMDD.N（如 4.1.130.86-changji.20261217.1）
    if (project.builder === 'maven-jib') return `${project.baseVersion || '0.0.0'}.${today}.${n}`
    return `${project.baseVersion || '0.0.0'}-${today}.release.${n}`
  }

  /**
   * 开始阶段一（检查→构建→推送）。异步跑，立即返回 releaseId；日志按行写盘并推给 SSE 订阅者。
   * @returns {Promise<{ok:boolean, id?:string, version?:string, imageRef?:string, reason?:string}>}
   */
  async function startRelease(projectId, envName, opts = {}) {
    const { cfg, check } = await load()
    const project = cfg.projects.find((x) => x.id === projectId)
    if (!project) return { ok: false, reason: `没有项目 ${projectId}` }
    const env = (project.envs || {})[envName]
    if (!env) return { ok: false, reason: `项目 ${projectId} 没有环境 ${envName}` }
    if (!check.ok) return { ok: false, reason: `配置有误：${check.errors.join('；')}` }
    if (tasks.get(projectId + ':' + envName)?.status === 'running') {
      return { ok: false, reason: `项目 ${projectId}/${envName} 已有发版在进行中` }
    }
    const commit = opts.commit ? String(opts.commit).trim() : ''
    let worktree = null
    if (commit && !opts.dryRun) {
      try { worktree = await createCommitWorktree(project, commit) } catch (err) { return { ok: false, reason: String(err?.message || err) } }
    }
    const version = await nextVersion(project, envName)
    // 带独立园区分支的项目：镜像 tag 末尾跟分支尾缀（如 main-changji → .changji、mstar-ximeng → .ximeng）
    const tagSuffix = String(env.tagSuffix || '').trim().replace(/^\.+/, '')
    const imageRef = `${imageRefOf(project, env, cfg.defaults)}:${project.tagPrefix || env.serviceName || project.id}.${version}${tagSuffix ? `.${tagSuffix}` : ''}`
    if (opts.dryRun) {
      const lines = []
      const result = await runStageOne({
        project, env, defaults: cfg.defaults, version, imageRef, dryRun: true,
        onLog: (line) => { lines.push(String(line)) },
      })
      return { ok: true, dryRun: true, version, imageRef, lines, result }
    }
    const id = `${project.id}-${envName}-${Date.now()}`
    const task = {
      id, projectId: project.id, env: envName, status: 'running', version, imageRef,
      startedAt: Date.now(), error: '', subscribers: new Set(), result: null, stageTimes: {}, endedAt: 0,
    }
    tasks.set(id, task)
    tasks.set(projectId + ':' + envName, task)
    const log = makeLogger(task)
    if (worktree) log(`[check] 按 commit 构建：${worktree.sha}（临时 worktree ${worktree.wt}；不动当前分支/工作区）`)
    await store.appendEvent({ id, projectId: project.id, env: envName, status: 'running', version, imageRef, ...(worktree ? { commit: worktree.sha } : {}) })
    void (async () => {
      try {
        const result = await runStageOne({ project, env, defaults: cfg.defaults, version, imageRef, onLog: log, ...(worktree ? { workdir: worktree.workdir } : {}) })
        task.result = result
        log(`[完成] 阶段一完成，镜像已推送：${imageRef}`)
        // 阶段二预检（只读）：把当前线上镜像、服务块、卷遮蔽先亮给确认卡片
        if (agentExec) {
          try {
            log('[preflight] 阶段二预检（只读）...')
            const { info } = await preflight(env, (cmd) => agentExec.runInternal(cmd, { node: env.node, asset: env.asset }))
            task.preflight = info || null
            if (info?.found) {
              log(`[preflight] 服务 ${env.serviceName} 当前镜像：${(info.activeImages || [])[0] || '未知'}`)
              if ((info.volumeShadows || []).length) log(`[preflight] 注意：卷挂载遮蔽 ${info.volumeShadows.join(',')}`)
              if ((info.subMounts || []).length) log(`[preflight] 提示：子路径挂载（不影响整包，只是部分文件走挂载） ${info.subMounts.join(',')}`)
            } else if (info?.error) {
              log(`[preflight] 预检异常：${info.error}`)
            }
          } catch (e) {
            log(`[preflight] 预检失败（不阻止，部署时会再查）：${String(e?.message || e).slice(0, 200)}`)
          }
        }
        // 预检做完才置 awaiting_deploy：不然外面轮询一看到就去确认，会和预检抢，确认失败后这里又把状态写回 awaiting
        if (task.status !== 'running') return
        task.status = 'awaiting_deploy'
        log('[等待] 待确认部署（阶段二）')
        await store.appendEvent({ id, projectId: project.id, env: envName, status: 'awaiting_deploy', version, imageRef, oldImage: task.preflight?.activeImages?.[0] || '', preflight: task.preflight || null, stageTimes: task.stageTimes })
      } catch (err) {
        task.status = 'failed'
        task.error = String(err?.message || err)
        log(`[失败] ${task.error}`)
        task.endedAt = Date.now()
        await store.appendEvent({ id, projectId: project.id, env: envName, status: 'failed', version, imageRef, error: task.error, stageTimes: task.stageTimes, endedAt: task.endedAt })
      } finally {
        if (worktree) await removeCommitWorktree(worktree)
      }
    })()
    return { ok: true, id, version, imageRef, projectId: project.id, env: envName }
  }

  function publicTask(t) {
    return {
      id: t.id, projectId: t.projectId, env: t.env, status: t.status,
      version: t.version, imageRef: t.imageRef, error: t.error || '',
      startedAt: t.startedAt || 0, preflight: t.preflight || null,
      stageTimes: t.stageTimes || null, endedAt: t.endedAt || 0,
    }
  }

  /** 从 history 折叠记录里找回/构造内存任务（刷新、热载后还能继续确认） */
  async function ensureTask(id) {
    const existing = tasks.get(id)
    if (existing) return existing
    const rec = await store.get(id)
    if (!rec) return null
    if (!['running', 'awaiting_deploy', 'deploying'].includes(rec.status)) return null
    const task = {
      id: rec.id, projectId: rec.projectId, env: rec.env, status: rec.status,
      version: rec.version || '', imageRef: rec.imageRef || '',
      startedAt: rec.startedAt || Date.parse(rec.at || '') || Date.now(),
      error: rec.error || '', subscribers: new Set(), result: null,
      preflight: rec.preflight || null, restored: true,
      stageTimes: rec.stageTimes || {}, endedAt: 0,
    }
    tasks.set(id, task)
    return task
  }

  /** 当前进行中/待确认的任务（每个项目+环境只取最新一条；已完成的旧记录不算） */
  async function active() {
    const all = await store.list()
    const latestByKey = new Map()
    for (const rec of all) {
      const key = `${rec.projectId}:${rec.env}`
      const prev = latestByKey.get(key)
      if (!prev || String(rec.at || '') > String(prev.at || '')) latestByKey.set(key, rec)
    }
    const out = []
    const seen = new Set()
    for (const rec of latestByKey.values()) {
      if (!['running', 'awaiting_deploy', 'deploying'].includes(rec.status)) continue
      const mem = tasks.get(rec.id)
      out.push(mem ? publicTask(mem) : { ...publicTask(rec), startedAt: Date.parse(rec.at || '') || 0, restored: true })
      seen.add(rec.id)
    }
    for (const t of tasks.values()) {
      if (!seen.has(t.id) && ['running', 'awaiting_deploy', 'deploying'].includes(t.status)) out.push(publicTask(t))
    }
    return out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
  }

  /** 人工确认后的阶段二：部署 + 验证 + 失败自动回退 */
  async function confirmDeploy(id) {
    const task = await ensureTask(id)
    if (!task) return { ok: false, reason: `没有进行中的发版 ${id}（找不到可恢复的记录）` }
    if (task.status !== 'awaiting_deploy') return { ok: false, reason: `当前状态是 ${task.status}，不能部署` }
    if (!agentExec) return { ok: false, reason: '执行通道未就绪' }
    const { cfg } = await load()
    const project = cfg.projects.find((p) => p.id === task.projectId)
    const env = project?.envs?.[task.env]
    if (!project || !env) return { ok: false, reason: '项目/环境配置丢失' }
    const log = makeLogger(task)
    if (!task.stageTimes) task.stageTimes = {}
    if (!task.stageTimes.confirm) task.stageTimes.confirm = Date.now()
    task.status = 'deploying'
    log('[deploy] 开始阶段二：预检 → 备份 → 注释法改 compose → pull → up → 验证（人工已确认）')
    try {
      const r = await runStageTwo({ project, env, imageRef: task.imageRef, version: task.version, onLog: log, agentExec })
      task.status = 'deployed'
      task.result = { ...(task.result || {}), ...r }
      log(`[完成] 已部署并验证通过；旧镜像 ${r.oldImage}；备份 ${r.backupFile}`)
      task.endedAt = Date.now()
      await store.appendEvent({ id, projectId: project.id, env: task.env, status: 'deployed', version: task.version, imageRef: task.imageRef, oldImage: r.oldImage, backupFile: r.backupFile, verified: true, stageTimes: task.stageTimes, endedAt: task.endedAt })
      return { ok: true, status: 'deployed' }
    } catch (err) {
      task.status = 'failed'
      task.error = String(err?.message || err)
      log(`[失败] ${task.error}`)
      task.endedAt = Date.now()
      await store.appendEvent({ id, projectId: project.id, env: task.env, status: 'failed', version: task.version, imageRef: task.imageRef, error: task.error, stageTimes: task.stageTimes, endedAt: task.endedAt })
      return { ok: false, reason: task.error }
    }
  }

  /** 从镜像 tag 里取出版本号（3.8.1-20261215.release.1） */
  function versionFromImage(image) {
    const tag = String(image || '').split(':').pop() || '';
    const m = tag.match(/(\d+(?:\.\d+)+-\d{8}\.release\.\d+)(?:\.[A-Za-z0-9_-]+)?$/);
    return m ? m[1] : tag;
  }

  // 线上版本读数的持久化：data/release/online.json，按 `${environment}:${projectId}` 存
  // 刷新页面/切走再回来还能看到上次读到的线上版本（没读过的还是「读线上」）
  const onlineFile = () => join(root, 'data', 'release', 'online.json');
  async function loadOnlineReadings() {
    try { return JSON.parse(await readFile(onlineFile(), 'utf8')) || {}; } catch { return {}; }
  }
  async function saveOnlineReadings(data) {
    try { await mkdir(join(root, 'data', 'release'), { recursive: true }); await writeFile(onlineFile(), JSON.stringify(data, null, 2), 'utf8'); } catch { /* 写不了也不影响这次读取 */ }
  }
  async function onlineReadings() { return { ok: true, items: await loadOnlineReadings() }; }

  /**
   * 手动读线上版本：只读 preflight（走 JMS）。
   * 传 projectId 就只读这一个项目（「点哪个项目的版本号刷新哪个」）；不传就读整个环境（兼容旧调用）。
   */
  async function readOnline(environmentKey, projectId = '') {
    if (!agentExec) return { ok: false, reason: '执行通道未就绪' };
    const { cfg, environments } = await load();
    const envDef = environments[environmentKey];
    if (!envDef) return { ok: false, reason: `没有这个环境：${environmentKey}` };
    const wanted = String(projectId || '').trim();
    const results = {};
    let matched = 0;
    for (const project of cfg.projects) {
      if (wanted && project.id !== wanted) continue;
      const slotName = Object.keys(project.envs || {}).find((n) => (project.envs[n].environment || '') === environmentKey);
      if (!slotName) continue;
      matched += 1;
      const env = project.envs[slotName];
      try {
        const { info } = await preflight(env, (cmd) => agentExec.runInternal(cmd, { node: env.node, asset: env.asset }));
        const image = (info?.activeImages || [])[0] || '';
        results[project.id] = { ok: Boolean(image), image, version: versionFromImage(image), found: Boolean(info?.found) };
      } catch (err) {
        results[project.id] = { ok: false, error: String(err?.message || err) };
      }
    }
    if (wanted && !matched) return { ok: false, reason: `项目 ${wanted} 在环境 ${environmentKey} 下没有配置` };
    const readAt = Date.now();
    // 持久化：下次进页面/刷新还能看到上次读到的线上版本
    const stored = await loadOnlineReadings();
    for (const [pid, r] of Object.entries(results)) stored[`${environmentKey}:${pid}`] = { readAt, ...r };
    await saveOnlineReadings(stored);
    return { ok: true, readAt, environment: environmentKey, projectId: wanted || undefined, results };
  }

  /** 放弃一个「待确认部署」任务：镜像留在 Harbor，线上不动 */
  async function abandon(id) {
    const task = await ensureTask(id);
    if (!task) return { ok: false, reason: `没有这个待确认任务：${id}` };
    if (task.status !== 'awaiting_deploy') return { ok: false, reason: `当前状态是 ${task.status}，不能放弃` };
    task.status = 'abandoned';
    const log = makeLogger(task);
    log('[放弃] 人工放弃部署；线上未动');
    await store.appendEvent({ id, projectId: task.projectId, env: task.env, status: 'abandoned', version: task.version, imageRef: task.imageRef });
    return { ok: true };
  }

  /** 读原始配置（供编辑表单） */
  async function getConfig() {
    const [rawCfg, environments] = await Promise.all([loadReleaseConfig(root), loadEnvironments(root)]);
    return { ok: true, defaults: rawCfg.defaults || {}, environments, projects: rawCfg.projects || [] };
  }

  /** 保存/新增项目（先校验再原子写；写前自动备份 .bak） */
  async function saveProject(id, data) {
    const [rawCfg, environments] = await Promise.all([loadReleaseConfig(root), loadEnvironments(root)]);
    const pid = String(id || data?.id || '').trim();
    if (!pid) return { ok: false, reason: '项目 id 必填' };
    const project = JSON.parse(JSON.stringify(data || {}));
    project.id = pid;
    delete project.git; delete project.pathOk;
    const idx = rawCfg.projects.findIndex((p) => p.id === pid);
    if (idx >= 0) rawCfg.projects[idx] = project; else rawCfg.projects.push(project);
    const check = validateReleaseConfig(resolveReleaseConfig(rawCfg, environments), environments);
    if (!check.ok) return { ok: false, reason: check.errors.join('；') };
    await saveReleaseConfig(root, rawCfg);
    return { ok: true, project };
  }

  async function deleteProject(id) {
    const rawCfg = await loadReleaseConfig(root);
    const before = rawCfg.projects.length;
    rawCfg.projects = rawCfg.projects.filter((p) => p.id !== id);
    if (rawCfg.projects.length === before) return { ok: false, reason: '项目不存在' };
    await saveReleaseConfig(root, rawCfg);
    return { ok: true };
  }

  /** 通用配置：defaults 与 environments（可只传其中一个） */
  async function saveGeneral(data = {}) {
    const rawCfg = await loadReleaseConfig(root);
    const environments = await loadEnvironments(root);
    let nextEnvs = environments;
    if (data.environments !== undefined) {
      const v = validateEnvironments(data.environments);
      if (!v.ok) return { ok: false, reason: v.errors.join('；') };
      nextEnvs = data.environments;
    }
    if (data.defaults !== undefined) {
      if (!data.defaults || typeof data.defaults !== 'object') return { ok: false, reason: 'defaults 必须是对象' };
      rawCfg.defaults = { ...rawCfg.defaults, ...data.defaults };
    }
    const check = validateReleaseConfig(resolveReleaseConfig(rawCfg, nextEnvs), nextEnvs);
    if (!check.ok) return { ok: false, reason: check.errors.join('；') };
    if (data.environments !== undefined) await saveEnvironments(root, nextEnvs);
    if (data.defaults !== undefined) await saveReleaseConfig(root, rawCfg);
    return { ok: true };
  }

  /** 探测本地仓库：包管理器 / build 脚本 / 建议 baseVersion / buildMode / buildCommand */
  async function inspectProject(path) {
    const repoPath = String(path || '').trim();
    if (!repoPath || !existsSync(repoPath)) return { ok: false, reason: `目录不存在：${repoPath || '(空)'}` };
    let name = basename(repoPath);
    let scripts = {};
    try {
      const pkg = JSON.parse(await readFile(join(repoPath, 'package.json'), 'utf8'));
      if (pkg.name) name = String(pkg.name).replace(/^@[^/]+\//, '');
      scripts = pkg.scripts || {};
    } catch { /* 没有或解析不了 package.json */ }
    let packageManager = 'pnpm';
    if (existsSync(join(repoPath, 'pnpm-lock.yaml'))) packageManager = 'pnpm';
    else if (existsSync(join(repoPath, 'yarn.lock'))) packageManager = 'yarn';
    else if (existsSync(join(repoPath, 'package-lock.json'))) packageManager = 'npm';
    const latestTag = (await git(repoPath, ['describe', '--tags', '--abbrev=0'])) || '';
    const m = latestTag.match(/^([^-]+)-\d{8}\.release\.\d+$/);
    const suggestedBaseVersion = (m && m[1]) || '1.0.0';
    const buildKeys = Object.keys(scripts).filter((k) => k === 'build' || k.startsWith('build:'));
    const suggestedBuildMode = buildKeys.length ? 'dist' : 'full';
    const suggestedBuildCommand = !buildKeys.length ? '' : (scripts['build:up'] ? 'build:up' : scripts['build:prod'] ? 'build:prod' : scripts['build:production'] ? 'build:production' : scripts.build ? 'build' : buildKeys[0]);
    return { ok: true, id: name, path: repoPath, packageManager, scripts, latestTag: latestTag || null, suggestedBaseVersion, suggestedBuildMode, suggestedBuildCommand };
  }

  /** 扫描目标服务器上某服务对应的 compose 文件（照 cat-station 的 scan-service） */
  async function scanService({ environment, serviceName, searchRoot = '' } = {}) {
    if (!agentExec) return { ok: false, reason: '执行通道未就绪' };
    const svc = String(serviceName || '').trim();
    if (!svc) return { ok: false, reason: '请先填服务名再扫描' };
    const environments = await loadEnvironments(root);
    const env = environments[String(environment || '')];
    if (!env) return { ok: false, reason: `没有这个环境：${environment || '(未选)'}` };
    const b64 = (x) => Buffer.from(String(x), 'utf8').toString('base64');
    const q = (x) => `'${String(x).replace(/'/g, "'\\''")}'`;
    const cmd = `echo ${b64(SCAN_SERVICE_PY)} | base64 -d | sudo -n python3 - ${q(svc)} ${q(searchRoot || '')}`;
    const out = await agentExec.runInternal(cmd, { node: env.node, asset: env.asset });
    const lines = String(out || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let parsed = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].startsWith('{')) { try { parsed = JSON.parse(lines[i]); break; } catch { /* try previous */ } }
    }
    if (!parsed) return { ok: false, reason: '扫描输出里没有 JSON', raw: String(out).slice(-600) };
    const matches = (parsed.matches || []).map((m) => {
      const info = parseImageRef(m.currentImage, m.serviceName);
      const port = m.hostPort || '';
      return { ...m, ...info, suggestedUrl: port && env.host ? `http://${env.host}:${port}` : '' };
    });
    return { ok: true, matches };
  }

  /** 连接诊断（照 cat-station 的 /api/diagnostics）：本地 Docker / Harbor / 进目标机 / compose 预检 */
  async function diagnose(projectId, envName) {
    const { cfg } = await load()
    const project = cfg.projects.find((p) => p.id === projectId)
    const env = project?.envs?.[envName]
    const items = []
    // 1) 本地 Docker
    try {
      const { stdout } = await exec('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 8000 })
      items.push({ key: 'docker', label: '本地 Docker', status: 'ok', message: `运行正常（Docker Engine ${String(stdout).trim()}）` })
    } catch (err) { items.push({ key: 'docker', label: '本地 Docker', status: 'error', message: String(err?.message || err).slice(0, 200) }) }
    // 2) Harbor 凭据
    try {
      const reg = (env?.imageRef || '').split('/')[0] || cfg.defaults?.registry || ''
      const dc = JSON.parse(await readFile(join(process.env.HOME || '', '.docker', 'config.json'), 'utf8'))
      const has = Boolean(reg && (dc?.auths?.[reg] || dc?.auths?.[`https://${reg}`]))
      items.push({ key: 'harbor', label: 'Harbor 仓库访问', status: has ? 'ok' : 'error', message: has ? `已登记凭据（${reg}）` : `~/.docker/config.json 里没找到 ${reg || 'registry'} 的凭据` })
    } catch (err) { items.push({ key: 'harbor', label: 'Harbor 仓库访问', status: 'error', message: `读 docker config 失败：${String(err?.message || err).slice(0, 120)}` }) }
    // 3) 堡垒机登录 + 进入目标服务器（agent-exec 一起做）
    if (!project || !env) {
      items.push({ key: 'server', label: '进入目标服务器', status: 'pending', message: '没选项目/环境' })
      items.push({ key: 'preflight', label: 'Compose 只读预检', status: 'pending', message: '没选项目/环境' })
      return { ok: true, timestamp: new Date().toISOString(), items }
    }
    let reached = false
    try {
      const out = await agentExec.runInternal('hostname', { node: env.node, asset: env.asset })
      reached = true
      items.push({ key: 'server', label: `进入目标服务器（${env.asset}）`, status: 'ok', message: `hostname: ${String(out).trim().split(/\r?\n/).pop() || ''}` })
    } catch (err) { items.push({ key: 'server', label: `进入目标服务器（${env.asset}）`, status: 'error', message: String(err?.message || err).slice(0, 200) }) }
    // 4) Compose 只读预检
    if (!reached) items.push({ key: 'preflight', label: `Compose 只读预检（${env.serviceName}）`, status: 'pending', message: '没进到服务器，跳过' })
    else {
      try {
        const { info } = await preflight(env, (cmd) => agentExec.runInternal(cmd, { node: env.node, asset: env.asset }))
        if (info?.found) items.push({ key: 'preflight', label: `Compose 只读预检（${env.serviceName}）`, status: 'ok', message: `服务块找到，当前镜像 ${(info.activeImages || [])[0] || '未知'}` })
        else items.push({ key: 'preflight', label: `Compose 只读预检（${env.serviceName}）`, status: 'error', message: info?.error || 'compose 里没找到这个服务' })
      } catch (err) { items.push({ key: 'preflight', label: `Compose 只读预检（${env.serviceName}）`, status: 'error', message: String(err?.message || err).slice(0, 200) }) }
    }
    return { ok: true, timestamp: new Date().toISOString(), items }
  }

  /** 本地目录选择：macOS 用 osascript 弹 choose folder（照 cat-station 的 /api/local/pick-directory） */
  async function pickDirectory(defaultPath = '') {
    if (process.platform !== 'darwin') return { ok: false, cancelled: true, reason: '目前只支持 macOS 弹窗，请直接粘贴路径' }
    const startDir = defaultPath && existsSync(defaultPath) ? defaultPath : ''
    const script = startDir
      ? `POSIX path of (choose folder with prompt "选择本地项目仓库目录" default location (POSIX file "${String(startDir).replace(/"/g, '\\"')}"))`
      : 'POSIX path of (choose folder with prompt "选择本地项目仓库目录")'
    try {
      const { stdout } = await exec('osascript', ['-e', script], { timeout: 120000 })
      return { ok: true, cancelled: false, path: String(stdout).trim().replace(/\/+$/, '') }
    } catch { return { ok: false, cancelled: true } }
  }

  /** 发版历史（按项目/环境过滤，最近在前） */
  async function history(projectId = '', envName = '') {
    const all = await store.list()
    return all
      .filter((r) => (!projectId || r.projectId === projectId) && (!envName || r.env === envName))
      .slice(0, 100)
  }

  /** 一键回滚：切回该记录部署前的镜像（也要人工确认后调用） */
  async function rollbackTo(id) {
    const record = await store.get(id)
    if (!record) return { ok: false, reason: `没有发版记录 ${id}` }
    if (!agentExec) return { ok: false, reason: '执行通道未就绪' }
    const { cfg } = await load()
    const project = cfg.projects.find((p) => p.id === record.projectId)
    const env = project?.envs?.[record.env]
    if (!project || !env) return { ok: false, reason: '项目/环境配置丢失' }
    const targetImage = record.oldImage
    if (!targetImage) return { ok: false, reason: '这条记录没有部署前的旧镜像，无法自动回滚' }
    const rollbackId = `${record.id}-rollback-${Date.now()}`
    const task = { id: rollbackId, projectId: record.projectId, env: record.env, status: 'deploying', version: record.version, imageRef: targetImage, startedAt: Date.now(), error: '', subscribers: new Set(), result: null }
    tasks.set(rollbackId, task)
    const log = makeLogger(task)
    log(`[rollback] 开始回滚 ${record.id} → ${targetImage}（人工已确认）`)
    try {
      const r = await runStageTwo({ project, env, imageRef: targetImage, version: null, onLog: log, agentExec })
      task.status = 'rolled_back'
      // 回滚后确认 compose 当前行确实是目标镜像
      const { info } = await preflight(env, (cmd) => agentExec.runInternal(cmd, { node: env.node, asset: env.asset }))
      const nowImage = (info?.activeImages || [])[0] || ''
      if (nowImage !== targetImage) throw new Error(`回滚后 compose 当前镜像是 ${nowImage || '未知'}，与目标不一致`)
      log(`[完成] 已回滚到 ${targetImage}；回滚前的镜像备份在 ${r.backupFile}`)
      await store.appendEvent({ id: record.id, projectId: record.projectId, env: record.env, status: 'rolled_back', version: record.version, imageRef: targetImage, rolledBackFrom: record.imageRef })
      return { ok: true, status: 'rolled_back', imageRef: targetImage }
    } catch (err) {
      task.status = 'failed'
      task.error = String(err?.message || err)
      log(`[失败] ${task.error}`)
      await store.appendEvent({ id: record.id, projectId: record.projectId, env: record.env, status: 'failed', version: record.version, imageRef: targetImage, error: task.error })
      return { ok: false, reason: task.error }
    }
  }

  /** SSE：先回放已落盘日志，再订阅后续行；任务结束（或不存在）时发 done 并收尾 */
  async function stream(id, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    const sendLine = (line) => { try { res.write(`event: log\ndata: ${JSON.stringify(line)}\n\n`) } catch { /* 已断开 */ } }
    const sendDone = (status) => { try { res.write(`event: done\ndata: ${JSON.stringify({ status })}\n\n`) } catch { /* 已断开 */ } }
    const existing = await store.readLog(id)
    for (const line of existing.split('\n')) if (line) sendLine(line)
    const task = tasks.get(id)
    if (!task || (task.status !== 'running' && task.status !== 'awaiting_deploy')) {
      sendDone(task?.status || 'unknown')
      return res.end()
    }
    task.subscribers.add(sendLine)
    const ping = setInterval(() => { try { res.write(': ping\n\n') } catch { /* 已断开 */ } }, 15000)
    const cleanup = () => { clearInterval(ping); task.subscribers.delete(sendLine) }
    res.on('close', cleanup)
    res.on('finish', cleanup)
    // 阶段一结束就告诉前端（不关流：前端可以继续等待后续阶段，目前先发 done）
    const waiter = setInterval(() => {
      if (task.status !== 'running') {
        sendDone(task.status)
        clearInterval(waiter)
        // 收尾由 res.close 触发（前端收到 done 后会关连接）
      }
    }, 1000)
    res.on('close', () => clearInterval(waiter))
  }

  /** 增量日志：从第 from 行开始返回（前端轮询用，不依赖 EventSource） */
  async function logOf(id, from = 0) {
    const raw = await store.readLog(id)
    const lines = raw.split('\n').filter(Boolean)
    const start = Math.max(0, Number(from) || 0)
    return { ok: true, lines: lines.slice(start), next: lines.length }
  }

  async function getRelease(id) {
    const task = tasks.get(id)
    if (task) {
      return {
        ok: true, id: task.id, projectId: task.projectId, env: task.env, status: task.status,
        version: task.version, imageRef: task.imageRef, error: task.error, startedAt: task.startedAt,
        preflight: task.preflight || null, stageTimes: task.stageTimes || null, endedAt: task.endedAt || 0,
      }
    }
    const h = await store.get(id)
    if (!h) return { ok: false, reason: `没有发版记录 ${id}` }
    const END = ['deployed', 'failed', 'rolled_back', 'abandoned']
    return { ok: true, ...h, endedAt: h.endedAt || (END.includes(h.status) ? Date.parse(h.at || '') || 0 : 0) }
  }

  return { projects, status, startRelease, confirmDeploy, history, rollbackTo, active, stream, getRelease, logOf, store, load, getConfig, saveProject, deleteProject, saveGeneral, inspectProject, scanService, readOnline, onlineReadings, abandon, diagnose, pickDirectory };
}
