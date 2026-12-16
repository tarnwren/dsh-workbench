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
export async function verifyDeploy({ env, project, version, imageRef, onLog }) {
  if (env.skipVerify) {
    onLog('[verify] 已配置 skipVerify：跳过线上 HTTP 验证（请人工确认）');
    return { ok: true, skipped: true };
  }
  const base = String(env.url || '').replace(/\/+$/, '');
  if (!base) return { ok: false, reason: '环境没有配置访问地址 url' };
  const builder = project?.builder || 'vite';
  if (builder === 'dockerfile' || builder === 'maven-jib') {
    // 后端：只验健康入口（有 healthUrl 用它，否则用 url；状态码 < 500 视为服务在线）
    const health = String(env.healthUrl || base).replace(/\/+$/, '');
    let status = 0;
    for (let i = 0; i < 10; i += 1) {
      try { const r = await fetch(health, { cache: 'no-store' }); status = r.status; if (status < 500) break; } catch { /* 还没起来 */ }
      await sleep(6000);
    }
    if (!status || status >= 500) return { ok: false, reason: `后端健康检查 ${health} 状态 ${status || '无响应'}` };
    onLog(`[verify] 后端健康检查 ${health} 状态 ${status} ✓`);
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
  const envOut = await run(`echo "WHOAMI=$(whoami)"; echo "HOST=$(hostname)"; echo "SUDO=$(sudo -n true 2>/dev/null && echo OK || echo NO)"; (sudo -n docker compose version >/dev/null 2>&1 && echo COMPOSE=docker-compose-v2) || (sudo -n docker-compose --version >/dev/null 2>&1 && echo COMPOSE=docker-compose-v1) || echo COMPOSE=NONE`);
  for (const line of String(envOut).split(/\r?\n/)) if (line.trim()) onLog(`[preflight] ${line.trim()}`);
  if (!/SUDO=OK/.test(envOut)) throw new Error('目标机账号没有免密 sudo（sudo -n 失败）');
  if (/COMPOSE=NONE/.test(envOut)) throw new Error('目标机上找不到 docker compose');
  onLog('[deploy] 预检 compose 与服务块 ...');
  const { info, raw } = await preflight(env, run);
  if (!info || info.error) {
    throw new Error(`预检失败：${info?.error || '输出里没有 JSON'}\n${String(raw).split('\n').slice(-5).join('\n')}`);
  }
  if (!info.found) throw new Error(`compose 里没找到服务 ${env.serviceName}`);
  const active = info.activeImages || [];
  if (active.length !== 1) throw new Error(`服务 ${env.serviceName} 有 ${active.length} 条 image 行，拒绝自动改`);
  if ((info.volumeShadows || []).length) throw new Error(`服务有卷挂载遮蔽 dist：${info.volumeShadows.join(',')}`);
  const oldImage = active[0];
  onLog(`[deploy] 预检通过；当前镜像 ${oldImage}`);

  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const backupFile = `${env.composeFile}.bak-${ts}`;
  onLog(`[deploy] 备份 → ${backupFile}；注释旧行 + 新增镜像行`);
  const swOut = await run(`echo ${b64(SWITCH_IMAGE_BASH)} | base64 -d | bash -s -- ${sh(env.composeFile)} ${sh(env.serviceName)} ${sh(imageRef)} ${sh(oldImage)} ${sh(backupFile)} ${b64(REWRITE_COMPOSE_PY)} ${b64(ROLLBACK_PY)} ${env.oneShot ? '1' : '0'}`);
  const diff = extractDiff(swOut);
  if (diff) onLog(`[deploy] compose diff：\n${diff}`);
  onLog('[deploy] 容器已重建，开始验证 ...');

  const verify = await verifyDeploy({ env, project, version, imageRef, onLog });
  if (!verify.ok) {
    onLog(`[deploy] 验证失败（${verify.reason}），自动回退 ...`);
    await rollback({ env, backupFile, run, onLog });
    const back = await verifyDeploy({ env, project, version: null, onLog });
    throw new Error(`部署验证失败：${verify.reason}；已回退到备份${back.ok ? '，旧版本验证通过' : '，但旧版本验证也未通过，需人工检查'}`);
  }
  return { oldImage, backupFile, diff, verified: true };
}
