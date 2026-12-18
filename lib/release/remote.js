// 发版「阶段二」：预检 → 备份 → 注释法改 compose → pull → up → 验证三件套；失败自动回退。
// 服务器操作通过 agent-exec 的内部执行通道（跳过 agent 审批，人工确认由发版 tab 承担），保留审计。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PREFLIGHT_PY, REWRITE_COMPOSE_PY, SWITCH_IMAGE_BASH, ROLLBACK_PY } from './remote-scripts.js';

const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const sh = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

/** 从混合输出里解析最后一个 JSON 对象 */
function parseLastJson(text) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.startsWith('{') && !line.startsWith('[')) continue;
    try { return JSON.parse(line); } catch { /* 继续往前找 */ }
  }
  return null;
}

function extractDiff(text) {
  const s = String(text || '');
  const a = s.indexOf('CS_DIFF_BEGIN');
  const b = s.indexOf('CS_DIFF_END');
  if (a < 0 || b < 0 || b <= a) return '';
  return s.slice(a + 'CS_DIFF_BEGIN'.length, b).trim();
}

/** 预检：确认 compose 文件、服务块、唯一 image 行、无卷挂载遮蔽。返回 { found, activeImages, ... } */
export async function preflight(env, run) {
  const out = await run(`echo ${b64(PREFLIGHT_PY)} | base64 -d | sudo -n python3 - ${sh(env.composeFile)} ${sh(env.serviceName)}`);
  return { info: parseLastJson(out), raw: out };
}

/** 验证三件套：HTTP 200、version.json、首页 assets 指纹 */
export async function verifyDeploy({ env, project, version, imageRef, onLog, run }) {
  if (env.skipVerify) {
    onLog('[verify] 已配置 skipVerify：跳过线上 HTTP 验证（请人工确认）');
    return { ok: true, skipped: true };
  }
  const base = String(env.url || '').replace(/\/+$/, '');
  if (!base) return { ok: false, reason: '环境没有配置访问地址 url' };
  const builder = project?.builder || 'vite';
  if (builder === 'dockerfile' || builder === 'maven-jib' || builder === 'angular85dp-middle') {
    // 后端：只验健康入口（有 healthUrl 用它，否则用 url；状态码 < 500 视为服务在线）
    const health = String(env.healthUrl || base).replace(/\/+$/, '');
    let status = 0;
    for (let i = 0; i < 10; i += 1) {
      if (env.verifyViaSsh) {
        // 内网后端从本机 fetch 不到：让 run 在目标机上 curl 127.0.0.1（只读探活）
        if (run) {
          try {
            const out = await run(`curl -s -o /dev/null -w '%{http_code}' --max-time 5 ${sh(health)}`);
            const m = String(out).trim().match(/(\d{3})\s*$/);
            status = m ? Number(m[1]) : 0;
          } catch { status = 0; }
        }
      } else {
        try { const r = await fetch(health, { cache: 'no-store' }); status = r.status; } catch { /* 还没起来 */ }
      }
      if (status && status < 500) break;
      await sleep(6000);
    }
    if (!status || status >= 500) return { ok: false, reason: `后端健康检查 ${health} 状态 ${status || '无响应'}` };
    onLog(`[verify] 后端健康检查 ${health} 状态 ${status} ✓${env.verifyViaSsh ? '（经目标机 curl）' : ''}`);
    return { ok: true };
  }
  // 1) 首页 HTTP 200（容器刚重建，给它一点时间；最多 60 秒）
  let status = 0;
  for (let i = 0; i < 10; i += 1) {
    try {
      const r = await fetch(`${base}/`, { cache: 'no-store' });
      status = r.status;
      if (r.ok) break;
    } catch { /* 还没起来 */ }
    await sleep(6000);
  }
  if (status !== 200) return { ok: false, reason: `首页 HTTP ${status || '无响应'}` };
  onLog(`[verify] 首页 HTTP 200`);
  // 2) version.json（线上格式：{应用名称, 镜像版本, 构建信息}）
  if (version) {
    try {
      const j = await fetch(`${base}/version.json`, { cache: 'no-store' }).then((r) => r.json());
      const got = j['镜像版本'] ?? j.version ?? '';
      if (imageRef && got !== imageRef) return { ok: false, reason: `version.json 的镜像版本=${got || '(空)'}，期望 ${imageRef}` };
      if (!imageRef && j.version && j.version !== version) return { ok: false, reason: `version.json=${j.version}，期望 ${version}` };
      onLog(`[verify] version.json 镜像版本 = ${got} ✓`);
    } catch (e) {
      return { ok: false, reason: `version.json 读不到：${String(e?.message || e).slice(0, 120)}` };
    }
  }
  // 3) 首页 assets 指纹：本地 dist/index.html 与线上首页的 js 资源名一致（回滚模式 version=null 时跳过）
  if (!version) return { ok: true };
  try {
    const localHtml = await readFile(join(project.path, 'dist', 'index.html'), 'utf8');
    const pick = (html) => [...html.matchAll(/assets\/[A-Za-z0-9_.-]+\.js/g)].map((m) => m[0]).sort();
    const local = pick(localHtml);
    const online = pick(await fetch(`${base}/`, { cache: 'no-store' }).then((r) => r.text()));
    if (local.length && online.length && (local.length !== online.length || local.some((x, i) => x !== online[i]))) {
      return { ok: false, reason: `首页 assets 与本地构建不一致（本地 ${local[0] || '-'} / 线上 ${online[0] || '-'}）` };
    }
    onLog('[verify] 首页 assets 指纹一致 ✓');
  } catch (e) {
    onLog(`[verify] assets 比对跳过（${String(e?.message || e).slice(0, 80)}）`);
  }
  return { ok: true };
}

/** 回退：恢复 compose 备份并重建旧容器 */
async function rollback({ env, backupFile, run, onLog }) {
  const dir = env.composeFile.replace(/\/[^/]+$/, '');
  onLog('[rollback] 恢复 compose 备份并重建旧容器 ...');
  await run(`sudo -n cp -p ${sh(backupFile)} ${sh(env.composeFile)} && cd ${sh(dir)} && (sudo -n docker compose --progress plain -f ${sh(env.composeFile)} up -d --no-deps ${sh(env.serviceName)} 2>/dev/null || sudo -n docker-compose -f ${sh(env.composeFile)} up -d --no-deps ${sh(env.serviceName)})`);
}

/**
 * 阶段二：部署。调用前必须已经有人工确认（由发版 tab 的确认卡片保证）。
 * @returns {{ oldImage:string, backupFile:string, diff:string, verified:true }}
 */
export async function runStageTwo({ project, env, imageRef, version, onLog, agentExec }) {
  const run = (cmd) => agentExec.runInternal(cmd, { node: env.node, asset: env.asset });
  onLog('[preflight] 检查目标机：sudo / compose ...');
  const probeCmd = `echo "WHOAMI=$(whoami)"; echo "HOST=$(hostname)"; echo "SUDO=$(sudo -n true 2>/dev/null && echo OK || echo NO)"; (sudo -n docker compose version >/dev/null 2>&1 && echo COMPOSE=docker-compose-v2) || (sudo -n docker-compose --version >/dev/null 2>&1 && echo COMPOSE=docker-compose-v1) || echo COMPOSE=NONE`;
  let envOut = '';
  // agent-exec 偶尔会把这条探测命令的输出吞掉（返回空串）；重试两次，别误判成没有免密 sudo
  for (let attempt = 0; attempt < 3; attempt += 1) {
    envOut = await run(probeCmd);
    if (/SUDO=OK/.test(envOut)) break;
    if (attempt < 2) { onLog(`[preflight] 目标机探测没拿到结果（第 ${attempt + 1} 次），重试 ...`); await sleep(800); }
  }
  for (const line of String(envOut).split(/\r?\n/)) if (line.trim()) onLog(`[preflight] ${line.trim()}`);
  if (!/SUDO=OK/.test(envOut)) throw new Error('目标机账号没有免密 sudo（sudo -n 失败）');
  if (/COMPOSE=NONE/.test(envOut)) throw new Error('目标机上找不到 docker compose');
  onLog('[deploy] 预检 compose 与服务块 ...');
  // 一次构建、同一镜像发多个服务（如 ldar 的 ldar-ui + app-ldar-ui 要同时换）
  const extras = (Array.isArray(env.extraServices) ? env.extraServices : []).filter((x) => x && x.serviceName);
  const targets = [
    { serviceName: env.serviceName, oneShot: Boolean(env.oneShot), url: env.url || '', skipVerify: Boolean(env.skipVerify) },
    ...extras.map((x) => ({
      serviceName: String(x.serviceName),
      oneShot: Boolean(x.oneShot),
      url: x.url || env.url || '',
      skipVerify: x.skipVerify === undefined ? Boolean(env.skipVerify) : Boolean(x.skipVerify),
    })),
  ];
  const oldImages = {};
  for (const t of targets) {
    const { info, raw } = await preflight({ ...env, serviceName: t.serviceName }, run);
    if (!info || info.error) {
      throw new Error(`预检失败：${info?.error || '输出里没有 JSON'}\n${String(raw).split('\n').slice(-5).join('\n')}`);
    }
    if (!info.found) throw new Error(`compose 里没找到服务 ${t.serviceName}`);
    const active = info.activeImages || [];
    if (active.length !== 1) throw new Error(`服务 ${t.serviceName} 有 ${active.length} 条 image 行，拒绝自动改`);
    if ((info.volumeShadows || []).length) throw new Error(`服务 ${t.serviceName} 有卷挂载遮蔽 dist：${info.volumeShadows.join(',')}`);
    oldImages[t.serviceName] = active[0];
    onLog(`[deploy] 预检通过（${t.serviceName}）；当前镜像 ${active[0]}`);
  }
  const oldImage = oldImages[env.serviceName];
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const backupFile = `${env.composeFile}.bak-${ts}`;

  if (targets.length > 1) {
    // ── 多服务：同一镜像，逐个改 compose，一起 pull/up，一起验证 ──
    const dir = env.composeFile.replace(/\/[^/]+$/, '');
    const svcArgs = targets.map((t) => sh(t.serviceName)).join(' ');
    onLog(`[deploy] 多服务部署：${targets.map((t) => t.serviceName).join(' + ')}（同一镜像）；备份 → ${backupFile}`);
    await run(`sudo -n cp -p ${sh(env.composeFile)} ${sh(backupFile)}`);
    try {
      for (const t of targets) {
        await run(`echo ${b64(REWRITE_COMPOSE_PY)} | base64 -d | sudo -n python3 - ${sh(env.composeFile)} ${sh(t.serviceName)} ${sh(imageRef)}`);
        onLog(`[deploy] 已注释旧行并新增镜像行：${t.serviceName}`);
      }
      const diffOut = await run(`diff -u ${sh(backupFile)} ${sh(env.composeFile)} || true`);
      onLog(`[deploy] compose diff：\n${String(diffOut).trim()}`);
      await run(`cd ${sh(dir)} && sudo -n docker compose --progress plain -f ${sh(env.composeFile)} pull ${svcArgs}`);
      await run(`cd ${sh(dir)} && sudo -n docker compose --progress plain -f ${sh(env.composeFile)} up -d --no-deps ${svcArgs}`);
      for (const t of targets) {
        if (t.oneShot) {
          const cidOut = await run(`cd ${sh(dir)} && sudo -n docker compose --progress plain -f ${sh(env.composeFile)} ps -q --all ${sh(t.serviceName)} | head -1`);
          const cid = String(cidOut).trim().split('\n').pop() || '';
          if (!cid) throw new Error(`找不到一次性容器 ${t.serviceName}`);
          const codeOut = await run(`timeout 90 sudo -n docker wait ${sh(cid)}`);
          const code = String(codeOut).trim().split('\n').pop();
          onLog(`[deploy] 一次性容器 ${t.serviceName} 退出码 ${code || 'unknown'}`);
          if (code !== '0') throw new Error(`一次性容器 ${t.serviceName} 退出码 ${code}`);
        } else {
          let ready = false;
          for (let i = 0; i < 30; i += 1) {
            const psOut = await run(`cd ${sh(dir)} && sudo -n docker compose --progress plain -f ${sh(env.composeFile)} ps ${sh(t.serviceName)}`).catch(() => '');
            if (/running|\bup\b/i.test(String(psOut))) { ready = true; onLog(`[deploy] ${t.serviceName} 已运行`); break; }
            await sleep(2000);
          }
          if (!ready) throw new Error(`服务 ${t.serviceName} 60 秒内未进入 running`);
        }
      }
      onLog('[deploy] 容器已重建，开始验证 ...');
      for (const t of targets) {
        onLog(`[verify] —— ${t.serviceName}${t.url ? `（${t.url}）` : ''}`);
        const v = await verifyDeploy({ env: { ...env, url: t.url, skipVerify: t.skipVerify }, project, version, imageRef, onLog, run });
        if (!v.ok) throw new Error(`验证失败（${t.serviceName}）：${v.reason}`);
      }
      return { oldImage, backupFile, diff: String(diffOut).trim(), verified: true, services: targets.map((t) => t.serviceName) };
    } catch (err) {
      const reason = String(err?.message || err).slice(0, 300);
      onLog(`[deploy] 部署失败（${reason}），自动回退 ...`);
      try {
        await run(`sudo -n cp -p ${sh(backupFile)} ${sh(env.composeFile)}`);
        await run(`cd ${sh(dir)} && sudo -n docker compose --progress plain -f ${sh(env.composeFile)} up -d --no-deps ${svcArgs}`);
        onLog('[rollback] 已恢复备份并重建全部服务');
      } catch (e2) {
        onLog(`[rollback] 回退失败：${String(e2?.message || e2).slice(0, 200)}`);
      }
      throw new Error(`多服务部署失败：${reason}；已回退到备份`);
    }
  }

  // ── 单服务（原路径）──
  const active = [oldImage];
  onLog(`[deploy] 备份 → ${backupFile}；注释旧行 + 新增镜像行`);
  const swOut = await run(`echo ${b64(SWITCH_IMAGE_BASH)} | base64 -d | bash -s -- ${sh(env.composeFile)} ${sh(env.serviceName)} ${sh(imageRef)} ${sh(oldImage)} ${sh(backupFile)} ${b64(REWRITE_COMPOSE_PY)} ${b64(ROLLBACK_PY)} ${env.oneShot ? '1' : '0'}`);
  const diff = extractDiff(swOut);
  if (diff) onLog(`[deploy] compose diff：\n${diff}`);
  onLog('[deploy] 容器已重建，开始验证 ...');

  const verify = await verifyDeploy({ env, project, version, imageRef, onLog, run });
  if (!verify.ok) {
    onLog(`[deploy] 验证失败（${verify.reason}），自动回退 ...`);
    await rollback({ env, backupFile, run, onLog });
    const back = await verifyDeploy({ env, project, version: null, onLog, run });
    throw new Error(`部署验证失败：${verify.reason}；已回退到备份${back.ok ? '，旧版本验证通过' : '，但旧版本验证也未通过，需人工检查'}`);
  }
  return { oldImage, backupFile, diff, verified: true };
}
