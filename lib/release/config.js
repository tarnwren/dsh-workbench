// 发版配置：data/release/config.json 的读写与校验。
// 服务器只存 JMS 节点名 + 资产名（不重复维护服务器列表），执行时交给 lib/agent-exec。

import { readFile, writeFile, mkdir, rename, copyFile } from 'node:fs/promises';
import { join } from 'node:path';

export const CONFIG_REL = join('data', 'release', 'config.json');
export const ENVIRONMENTS_REL = join('data', 'release', 'environments.json');

export const EMPTY_CONFIG = {
  version: 1,
  defaults: { registry: '', platform: 'linux/amd64', baseImage: '' },
  projects: [],
};

export async function loadReleaseConfig(root) {
  try {
    const raw = await readFile(join(root, CONFIG_REL), 'utf8');
    const cfg = JSON.parse(raw);
    return { ...EMPTY_CONFIG, ...cfg, projects: Array.isArray(cfg.projects) ? cfg.projects : [] };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ...EMPTY_CONFIG, projects: [] };
    throw new Error(`读发版配置失败：${err.message}`);
  }
}

/** 读环境/机器清单（data/release/environments.json）；文件不存在 = 空。 */
export async function loadEnvironments(root) {
  try {
    const raw = await readFile(join(root, ENVIRONMENTS_REL), 'utf8');
    const envs = JSON.parse(raw);
    return envs && typeof envs === 'object' && !Array.isArray(envs) ? envs : {};
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    throw new Error(`读环境清单失败：${err.message}`);
  }
}

/**
 * 把项目 envs 里的 environment 引用展开成实际字段（node/asset/host 等）。
 * env 自己写的字段覆盖环境里的（向后兼容：不写 environment、直接写 node/asset 的老写法照常）。
 */
export function resolveReleaseConfig(cfg, environments = {}) {
  return {
    ...cfg,
    projects: (cfg && cfg.projects ? cfg.projects : []).map((p) => ({
      ...p,
      envs: Object.fromEntries(
        Object.entries(p.envs || {}).map(([name, env]) => {
          const base = env.environment ? environments[env.environment] : null;
          return [name, base ? { ...base, ...env } : { ...env }];
        }),
      ),
    })),
  };
}

/** 校验单个项目配置，返回错误字符串数组（空数组=通过）。 */
export function validateProject(project) {
  const errs = [];
  const p = project || {};
  if (!p.id) errs.push('缺少 id');
  if (!p.path) errs.push('缺少 path');
  if (!p.image || !p.image.repository) errs.push('缺少 image.repository');
  const envs = p.envs || {};
  if (!Object.keys(envs).length) errs.push('缺少环境配置 envs');
  for (const [name, env] of Object.entries(envs)) {
    const at = `${p.id || '?'}/${name}`;
    if (!env.node) errs.push(`${at}: 缺少 JMS 节点 node`);
    if (!env.asset) errs.push(`${at}: 缺少 JMS 资产 asset`);
    if (!env.composeFile) errs.push(`${at}: 缺少 composeFile`);
    if (!env.serviceName) errs.push(`${at}: 缺少 serviceName`);
  }
  return errs;
}

/** 校验整份配置，返回 { ok, errors }。 */
export function validateReleaseConfig(cfg, environments = null) {
  const errors = [];
  for (const p of (cfg && cfg.projects) || []) {
    if (environments) {
      for (const [name, env] of Object.entries(p.envs || {})) {
        if (env.environment && !environments[env.environment]) {
          errors.push(`${p.id || '?'}/${name}: 引用的环境不存在（可能环境被删了或没选）`);
        }
      }
    }
    errors.push(...validateProject(p));
  }
  return { ok: errors.length === 0, errors };
}

export function imageRefOf(project, env, defaults = {}) {
  const registry = env?.registry || project?.image?.registry || defaults.registry || '';
  const repository = project?.image?.repository || '';
  if (!repository) return '';
  return registry ? `${registry.replace(/\/+$/, '')}/${repository}` : repository;
}


/** 原子写配置（写 tmp 再 rename）；写前自动备份一份带时间戳的 .bak */
export async function saveReleaseConfig(root, cfg) {
  const dir = join(root, 'data', 'release');
  await mkdir(dir, { recursive: true });
  const file = join(root, CONFIG_REL);
  try { await copyFile(file, join(dir, `config.json.bak-${Date.now()}`)); } catch { /* 首次保存没有原文件 */ }
  await writeFile(`${file}.tmp`, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  await rename(`${file}.tmp`, file);
}

export async function saveEnvironments(root, environments) {
  const dir = join(root, 'data', 'release');
  await mkdir(dir, { recursive: true });
  const file = join(root, ENVIRONMENTS_REL);
  try { await copyFile(file, join(dir, `environments.json.bak-${Date.now()}`)); } catch { /* 首次保存 */ }
  await writeFile(`${file}.tmp`, `${JSON.stringify(environments, null, 2)}\n`, 'utf8');
  await rename(`${file}.tmp`, file);
}

/** 校验环境清单：每项至少 node + asset */
export function validateEnvironments(environments) {
  const errors = [];
  if (!environments || typeof environments !== 'object' || Array.isArray(environments)) {
    return { ok: false, errors: ['environments.json 必须是 {名称: {node, asset, host}} 的对象'] };
  }
  let i = 0;
  for (const [name, env] of Object.entries(environments)) {
    i += 1;
    if (!name) errors.push('环境标识不能为空');
    if (!env || !env.node) errors.push(`环境第 ${i} 项：缺少 node（JMS 节点名）`);
    if (!env || !env.asset) errors.push(`环境第 ${i} 项：缺少 asset（JMS 资产名）`);
  }
  return { ok: errors.length === 0, errors };
}
