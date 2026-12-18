// 发版 v3：左侧环境栏 + 主区状态表 / 矩阵总览 + 底部多任务面板（任务 / 详情 / 发版记录）。
// 设计依据：prototype/release-v3.html（排版）+ release-matrix-redesign.md。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import './../release.css';
import './../release-v3.css';
import { GeneralEditor, ProjectEditor } from './ReleaseConfig';

/* ───────── 类型（接口返回结构，字段名同 lib/release/index.js） ───────── */
type EnvDef = { node: string; asset: string; host: string; group?: string };
type LastRelease = { id: string; status: string; at: string; imageRef: string; version: string; verified: boolean };
type EnvSlot = {
  name: string; environment: string; node: string; asset: string; composeFile: string;
  serviceName: string; url: string; buildCommand: string; imageRef: string;
  currentVersion: string; lastRelease: LastRelease | null;
};
type GitInfo = { ok: boolean; branch?: string; lastTag?: string; commitsSinceTag?: number | null; unreleased?: string[]; dirty?: boolean; dirtyCount?: number; reason?: string };
type ProjectItem = {
  id: string; name: string; path: string; packageManager: string; baseVersion: string;
  image: { registry?: string; repository?: string };
  builder?: string; tagPrefix?: string; appName?: string; nodeVersion?: string; buildMode?: string;
  dockerfilePath?: string; versionFilePath?: string; checks?: { installMode?: string; typecheck?: boolean; lint?: boolean };
  git: GitInfo; envs: EnvSlot[];
};
type ProjectsResp = { ok: boolean; defaults?: any; environments?: Record<string, EnvDef>; configErrors?: string[]; projects: ProjectItem[] };
type Task = {
  id: string; projectId: string; env: string; status: string; version: string; imageRef: string;
  error?: string; startedAt?: number; preflight?: any; lines: string[]; next: number;
  stageTimes?: Record<string, number> | null; endedAt?: number;
};
type Tab = { id: string; kind: 'task' | 'detail' | 'records'; projectId?: string; env?: string };

const isLive = (t?: Task | null) => Boolean(t && (t.status === 'running' || t.status === 'deploying'));
const TERMINAL = ['deployed', 'failed', 'rolled_back', 'abandoned'];

/** 毫秒 → 人看的小段：45s / 2分10秒 */
function shortDur(ms: number) {
  if (!ms || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}分${s % 60}秒`;
}

function ago(at?: string | number) {
  if (!at) return '';
  const ms = typeof at === 'number' ? at : Date.parse(at);
  if (!ms) return '';
  const d = Date.now() - ms;
  if (d < 60e3) return '刚刚';
  if (d < 3600e3) return `${Math.floor(d / 60e3)} 分钟前`;
  if (d < 86400e3) return `${Math.floor(d / 3600e3)} 小时前`;
  return `${Math.floor(d / 86400e3)} 天前`;
}
function clock(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
function vkey(v?: string) {
  const m = /(\d{8})\.release\.(\d+)/.exec(v || '');
  return m ? Number(m[1]) * 100 + Number(m[2]) : 0;
}

/** 镜像引用 → 显示名：repo:tag（去掉 registry/路径前缀）。线上版本统一用它，免得有的带前缀有的不带。 */
function shortImage(img?: string) {
  const t = String(img || '');
  const i = t.lastIndexOf('/');
  return i >= 0 ? t.slice(i + 1) : t;
}

const STAGES = [
  { k: 'check', t: '检查' }, { k: 'build', t: '构建' }, { k: 'push', t: '推送' }, { k: 'preflight', t: '预检' },
  { k: 'confirm', t: '确认', gate: true }, { k: 'deploy', t: '部署' }, { k: 'verify', t: '验证' },
];

/** 日志行前缀 → 阶段 key（和 pipeline/remote 里 onLog 的 [xxx] 对齐） */
function stageKeyOf(line: string): string {
  const m = /^\[([a-zA-Z0-9_-]+)\]/.exec(line);
  if (!m) return 'other';
  const k = m[1];
  if (k === 'dry-run') return 'check';
  if (['check', 'build', 'push', 'preflight', 'deploy', 'verify'].includes(k)) return k;
  if (k === 'rollback') return 'deploy';
  return 'other';
}

/** 把日志按阶段聚合，保留出现顺序 */
function groupLogs(lines: string[]) {
  const groups: { key: string; lines: string[] }[] = [];
  for (const line of lines) {
    const k = stageKeyOf(line);
    let g = groups.find((x) => x.key === k);
    if (!g) { g = { key: k, lines: [] }; groups.push(g); }
    g.lines.push(line);
  }
  return groups;
}

/* ───────── 组件 ───────── */
export default function Release() {
  const [data, setData] = useState<ProjectsResp | null>(null);
  const [hist, setHist] = useState<any[]>([]);
  const [err, setErr] = useState('');
  const [envKey, setEnvKey] = useState('');
  const [view, setView] = useState<'env' | 'matrix'>('env');
  const [filter, setFilter] = useState<'all' | 'up' | 'task' | 'bad'>('all');
  const [q, setQ] = useState('');
  const [envq, setEnvq] = useState('');
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [tasks, setTasks] = useState<Record<string, Task>>({});
  const [dockOpen, setDockOpen] = useState(true);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState<string | null>(null);
  const [rbArm, setRbArm] = useState<string | null>(null);
  const [toastText, setToastText] = useState('');
  const [stageOpen, setStageOpen] = useState<Record<string, boolean>>({});
  const [mxDiff, setMxDiff] = useState(false);
  const [online, setOnline] = useState<Record<string, { readAt: number; results: Record<string, { ok?: boolean; version?: string; image?: string; error?: string }> }>>({});
  const [reading, setReading] = useState<string | null>(null);
  const [onlineAt, setOnlineAt] = useState<Record<string, number>>({});
  const onlineReadAt = (k: string, pid: string) => onlineAt[`${k}:${pid}`] || online[k]?.readAt || 0;

  // 配置编辑（沿用 ReleaseConfig 里的组件 + 旧逻辑）
  const [rawCfg, setRawCfg] = useState<any>(null);
  const [edit, setEdit] = useState<any | null>(null);
  const [editIsNew, setEditIsNew] = useState(false);
  const [editEnv, setEditEnv] = useState('test');
  const [cfgMsg, setCfgMsg] = useState('');
  const [savingCfg, setSavingCfg] = useState(false);
  const [scanMatches, setScanMatches] = useState<any[]>([]);
  const [scanning, setScanning] = useState(false);
  const [generalOpen, setGeneralOpen] = useState(false);
  const [general, setGeneral] = useState<any | null>(null);
  const [savingGeneral, setSavingGeneral] = useState(false);

  const toastTimer = useRef<number | undefined>(undefined);
  const toast = (msg: string) => {
    setToastText(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastText(''), 2400);
  };
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  const load = useCallback(async () => {
    try {
      const [p, h, o] = await Promise.all([
        fetch(api('/api/release/projects'), { cache: 'no-store' }).then((x) => x.json()),
        fetch(api('/api/release/history'), { cache: 'no-store' }).then((x) => x.json()),
        fetch(api('/api/release/online'), { cache: 'no-store' }).then((x) => x.json()).catch(() => ({ ok: false })),
      ]);
      if (o?.ok && o.items) {
        const nOnline: typeof online = {};
        const nAt: Record<string, number> = {};
        for (const [key, v] of Object.entries(o.items as Record<string, any>)) {
          const i = key.indexOf(':');
          if (i < 0) continue;
          const ek = key.slice(0, i); const pid = key.slice(i + 1);
          if (!nOnline[ek]) nOnline[ek] = { readAt: v.readAt || 0, results: {} };
          nOnline[ek].results[pid] = { ok: v.ok, version: v.version, image: v.image, error: v.error };
          nAt[key] = v.readAt || 0;
          if ((v.readAt || 0) > nOnline[ek].readAt) nOnline[ek].readAt = v.readAt || 0;
        }
        setOnline(nOnline);
        setOnlineAt(nAt);
      }
      if (p.ok) {
        setData(p);
        setEnvKey((prev) => (prev && (p.environments || {})[prev] ? prev : Object.keys(p.environments || {})[0] || ''));
        setErr('');
      } else setErr(p.reason || '读取失败');
      if (h.ok) setHist(h.items || []);
    } catch (e: any) { setErr(String(e?.message || e)); }
  }, []);

  const addTab = useCallback((tab: Tab) => {
    setTabs((prev) => (prev.some((x) => x.id === tab.id) ? prev : [...prev, tab]));
  }, []);

  const loadActive = useCallback(async () => {
    try {
      const r = await fetch(api('/api/release/active'), { cache: 'no-store' }).then((x) => x.json());
      if (!r.ok) return;
      const list: any[] = r.tasks || [];
      if (!list.length) return;
      for (const t of list) {
        setTasks((prev) => ({
          ...prev,
          [t.id]: { ...(prev[t.id] || { lines: [], next: 0 }), ...t, lines: prev[t.id]?.lines || [], next: prev[t.id]?.next || 0 },
        }));
        addTab({ id: t.id, kind: 'task' });
      }
      setActiveTab((prev) => prev || (list.find((x) => x.status === 'awaiting_deploy') || list[0]).id);
    } catch { /* 下次轮询再说 */ }
  }, [addTab]);

  useEffect(() => { void load(); void loadActive(); }, [load, loadActive]);

  const tasksRef = useRef(tasks);
  useEffect(() => { tasksRef.current = tasks; }, [tasks]);

  // 轮询：状态 + 日志增量
  useEffect(() => {
    const timer = window.setInterval(async () => {
      const ids = Object.keys(tasksRef.current);
      if (!ids.length) return;
      for (const id of ids) {
        const t = tasksRef.current[id];
        if (!t) continue;
        try {
          if (!TERMINAL.includes(t.status)) {
            const st = await fetch(api(`/api/release/${encodeURIComponent(id)}`), { cache: 'no-store' }).then((x) => x.json());
            if (st.ok) {
              setTasks((prev) => (prev[id] ? { ...prev, [id]: { ...prev[id], status: st.status, error: st.error || '', preflight: st.preflight ?? prev[id].preflight } } : prev));
            }
          }
          const lg = await fetch(api(`/api/release/${encodeURIComponent(id)}/log?from=${t.next || 0}`), { cache: 'no-store' }).then((x) => x.json());
          if (lg.ok && lg.lines?.length) {
            setTasks((prev) => {
              const cur = prev[id];
              if (!cur) return prev;
              return { ...prev, [id]: { ...cur, lines: [...cur.lines, ...lg.lines].slice(-2000), next: lg.next } };
            });
          }
        } catch { /* 网络抖动，下个 tick 再试 */ }
      }
    }, 1200);
    return () => window.clearInterval(timer);
  }, []);

  // 有任务进终态 → 重新拉一次项目/历史
  const seenDone = useRef<Set<string>>(new Set());
  useEffect(() => {
    let hit = false;
    for (const t of Object.values(tasks)) {
      if (TERMINAL.includes(t.status) && !seenDone.current.has(`${t.id}:${t.status}`)) {
        seenDone.current.add(`${t.id}:${t.status}`);
        hit = true;
      }
    }
    if (hit) void load();
  }, [tasks, load]);

  const projects = data?.projects || [];
  const envDefs = data?.environments || {};
  const envKeys = Object.keys(envDefs);
  const envName = (k?: string) => (k ? envDefs[k]?.node || k : '');
  const slotOf = (p: ProjectItem, ek: string) => p.envs.find((e) => e.environment === ek) || null;
  const taskFor = (pid: string, slotName: string) => Object.values(tasks).filter((t) => t.projectId === pid && t.env === slotName).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0];
  const liveTaskFor = (pid: string, slotName: string) => { const t = taskFor(pid, slotName); return t && (isLive(t) || t.status === 'awaiting_deploy') ? t : null; };

  const envStat = (ek: string) => {
    let aw = 0, run = 0, bad = 0, up = 0, total = 0;
    for (const p of projects) {
      const s = slotOf(p, ek);
      if (!s) continue;
      total += 1;
      const t = taskFor(p.id, s.name);
      if (t?.status === 'awaiting_deploy') aw += 1;
      else if (isLive(t)) run += 1;
      if (s.lastRelease?.status === 'failed') bad += 1;
      if ((p.git.commitsSinceTag || 0) > 0) up += 1;
    }
    return { aw, run, bad, up, total };
  };

  /* ───────── 交互 ───────── */
  const openTab = (tab: Tab) => { addTab(tab); setActiveTab(tab.id); setDockOpen(true); };
  const closeTab = (id: string) => {
    setTabs((prev) => {
      const i = prev.findIndex((x) => x.id === id);
      const next = prev.filter((x) => x.id !== id);
      if (activeTab === id) setActiveTab(next[Math.max(0, i - 1)]?.id || null);
      return next;
    });
  };

  const doStart = async (p: ProjectItem, slot: EnvSlot) => {
    setBusy(true); setErr('');
    try {
      const r = await fetch(api('/api/release/start'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: p.id, env: slot.name }),
      }).then((x) => x.json());
      if (!r.ok) { setErr(r.reason || '启动失败'); return; }
      setTasks((prev) => ({ ...prev, [r.id]: { id: r.id, projectId: p.id, env: slot.name, status: 'running', version: r.version, imageRef: r.imageRef, lines: [], next: 0, startedAt: Date.now() } }));
      addTab({ id: r.id, kind: 'task' });
      setActiveTab(r.id); setDockOpen(true); setAsk(null);
    } catch (e: any) { setErr(String(e?.message || e)); } finally { setBusy(false); }
  };
  const askStart = (p: ProjectItem, slot: EnvSlot) => {
    if (p.git.ok && p.git.dirty) { setAsk(p.id); return; }
    void doStart(p, slot);
  };

  const confirmDeploy = async (id: string) => {
    setBusy(true);
    try {
      setTasks((prev) => (prev[id] ? { ...prev, [id]: { ...prev[id], status: 'deploying' } } : prev));
      const r = await fetch(api(`/api/release/${encodeURIComponent(id)}/confirm`), { method: 'POST' }).then((x) => x.json());
      if (!r.ok) setErr(r.reason || '部署失败');
    } catch (e: any) { setErr(String(e?.message || e)); } finally { setBusy(false); }
  };

  /** 只读刷新一个项目的线上版本（pid 必填；全量读取的老参数已不用） */
  const readOnlineNow = async (k: string, pid: string) => {
    const rk = `${k}:${pid}`;
    setReading(rk);
    try {
      const r = await fetch(api('/api/release/online'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ environment: k, projectId: pid }) }).then((x) => x.json());
      if (!r.ok) { setErr(r.reason || '读取线上版本失败'); return; }
      const at = r.readAt || Date.now();
      setOnline((prev) => ({ ...prev, [k]: { readAt: prev[k]?.readAt || at, results: { ...(prev[k]?.results || {}), ...(r.results || {}) } } }));
      setOnlineAt((prev) => ({ ...prev, [rk]: at }));
      toast(`已读取 ${pid} 的线上版本`);
    } catch (e: any) { setErr(String(e?.message || e)); } finally { setReading(null); }
  };

  const doAbandon = async (id: string) => {
    setBusy(true);
    try {
      const r = await fetch(api(`/api/release/${encodeURIComponent(id)}/abandon`), { method: 'POST' }).then((x) => x.json());
      if (!r.ok) { setErr(r.reason || '放弃失败'); return; }
      setTasks((prev) => (prev[id] ? { ...prev, [id]: { ...prev[id], status: 'abandoned' } } : prev));
      toast('已放弃，线上没动');
    } catch (e: any) { setErr(String(e?.message || e)); } finally { setBusy(false); }
  };

  const doRollback = async (h: any) => {
    if (!h?.oldImage) return;
    if (rbArm !== h.id) { setRbArm(h.id); return; }
    setRbArm(null); setBusy(true); setErr('');
    try {
      const r = await fetch(api(`/api/release/${encodeURIComponent(h.id)}/rollback`), { method: 'POST' }).then((x) => x.json());
      if (!r.ok) setErr(r.reason || '回滚失败');
      await load();
    } catch (e: any) { setErr(String(e?.message || e)); } finally { setBusy(false); }
  };

  /* ───────── 配置编辑（旧逻辑沿用） ───────── */
  const openConfig = async (p: ProjectItem | null) => {
    setCfgMsg(''); setScanMatches([]);
    try {
      const r = await fetch(api('/api/release/config'), { cache: 'no-store' }).then((x) => x.json());
      if (!r.ok) { setCfgMsg('读配置失败'); return; }
      setRawCfg(r);
      if (p) {
        const raw = (r.projects || []).find((x: any) => x.id === p.id);
        if (!raw) { setCfgMsg('读不到该项目的原始配置'); return; }
        const copy = JSON.parse(JSON.stringify(raw));
        setEdit(copy); setEditIsNew(false);
        setEditEnv(Object.keys(copy.envs || {})[0] || 'test');
      } else {
        const firstEnv = Object.keys(r.environments || {})[0] || '';
        setEdit({
          id: '', name: '', path: '', packageManager: 'pnpm', baseVersion: '1.0.0', builder: 'vite',
          checks: { installMode: 'skip', typecheck: false, lint: false },
          cleanupLocalImage: false, pushGitTag: false,
          image: { registry: '', repository: '' },
          envs: { test: { environment: firstEnv, serviceName: '', composeFile: '', url: '', buildCommand: 'build:up' } },
        });
        setEditIsNew(true); setEditEnv('test');
      }
      setGeneralOpen(false); setGeneral(null);
    } catch (e: any) { setCfgMsg(String(e?.message || e)); }
  };

  const openGeneral = async () => {
    try {
      const r = await fetch(api('/api/release/config'), { cache: 'no-store' }).then((x) => x.json());
      if (!r.ok) return;
      setRawCfg(r);
      setGeneral({ defaults: JSON.parse(JSON.stringify(r.defaults || {})), environments: JSON.parse(JSON.stringify(r.environments || {})) });
      setGeneralOpen(true); setEdit(null);
    } catch { /* ignore */ }
  };

  const probeProject = async () => {
    if (!edit?.path) { setCfgMsg('先填本地仓库路径'); return; }
    try {
      const r = await fetch(api('/api/release/inspect'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: edit.path }) }).then((x) => x.json());
      if (!r.ok) { setCfgMsg(r.reason || '探测失败'); return; }
      const next = { ...edit, packageManager: r.packageManager };
      if (!next.id) next.id = r.id || '';
      if (!next.name) next.name = r.id || '';
      if (r.suggestedBaseVersion) next.baseVersion = r.suggestedBaseVersion;
      if (r.suggestedBuildMode) next.buildMode = r.suggestedBuildMode;
      const envs = { ...(next.envs || {}) };
      const cur = envs[editEnv] || {};
      envs[editEnv] = { ...cur, buildCommand: cur.buildCommand || r.suggestedBuildCommand || '' };
      next.envs = envs;
      setEdit(next);
      setCfgMsg(`探测完成：包管理器 ${r.packageManager}，最近 tag ${r.latestTag || '无'}，建议 baseVersion ${r.suggestedBaseVersion}`);
    } catch (e: any) { setCfgMsg(String(e?.message || e)); }
  };

  const scanCompose = async () => {
    if (!edit) return;
    const env = edit.envs?.[editEnv] || {};
    if (!env.environment) { setCfgMsg('先在环境里选一个目标环境（机器）'); return; }
    if (!env.serviceName) { setCfgMsg('先填服务名再扫描'); return; }
    setScanning(true); setCfgMsg(''); setScanMatches([]);
    try {
      const r = await fetch(api('/api/release/scan-service'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ environment: env.environment, serviceName: env.serviceName }) }).then((x) => x.json());
      if (!r.ok) { setCfgMsg(r.reason || '扫描失败'); return; }
      setScanMatches(r.matches || []);
      if (!(r.matches || []).length) setCfgMsg('服务器上没扫到这个服务对应的 compose');
    } catch (e: any) { setCfgMsg(String(e?.message || e)); } finally { setScanning(false); }
  };

  const applyScanMatch = (m: any) => {
    if (!edit) return;
    const envs = { ...(edit.envs || {}) };
    const cur = envs[editEnv] || {};
    envs[editEnv] = { ...cur, composeFile: m.composeFile || cur.composeFile, serviceName: m.serviceName || cur.serviceName, url: cur.url || m.suggestedUrl || '' };
    const next = { ...edit, envs };
    if (m.repository) next.image = { ...(next.image || {}), registry: m.registry || '', repository: m.repository };
    if (m.suggestedBaseVersion) next.baseVersion = m.suggestedBaseVersion;
    setEdit(next);
    setCfgMsg(`已带入：compose ${m.composeFile} · service ${m.serviceName}${m.suggestedUrl ? ' · url ' + m.suggestedUrl : ''}`);
  };

  const saveProject = async () => {
    if (!edit) return;
    if (!edit.id) { setCfgMsg('项目 id 必填'); return; }
    setSavingCfg(true); setCfgMsg('');
    try {
      const r = await fetch(api(`/api/release/projects/${encodeURIComponent(edit.id)}`), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(edit) }).then((x) => x.json());
      if (!r.ok) { setCfgMsg(r.reason || '保存失败'); return; }
      setEdit(null); setEditIsNew(false); setCfgMsg('');
      await load();
    } catch (e: any) { setCfgMsg(String(e?.message || e)); } finally { setSavingCfg(false); }
  };

  const deleteProject = async (id: string) => {
    if (!id) return;
    setSavingCfg(true);
    try {
      const r = await fetch(api(`/api/release/projects/${encodeURIComponent(id)}`), { method: 'DELETE' }).then((x) => x.json());
      if (!r.ok) { setCfgMsg(r.reason || '删除失败'); return; }
      setEdit(null); setCfgMsg('');
      await load();
    } catch (e: any) { setCfgMsg(String(e?.message || e)); } finally { setSavingCfg(false); }
  };

  const saveGeneral = async () => {
    if (!general) return;
    setSavingGeneral(true); setCfgMsg('');
    try {
      const r = await fetch(api('/api/release/settings'), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ defaults: general.defaults, environments: general.environments }) }).then((x) => x.json());
      if (!r.ok) { setCfgMsg(r.reason || '保存失败'); return; }
      setGeneralOpen(false); setGeneral(null);
      await load();
    } catch (e: any) { setCfgMsg(String(e?.message || e)); } finally { setSavingGeneral(false); }
  };

  /* ───────── 渲染数据 ───────── */
  const curDef = envKey ? envDefs[envKey] : null;
  const curRows = useMemo(() => {
    if (!envKey) return [] as { p: ProjectItem; slot: EnvSlot; t?: Task }[];
    const rows = projects
      .map((p) => ({ p, slot: slotOf(p, envKey) }))
      .filter((r) => r.slot)
      .map((r) => ({ p: r.p, slot: r.slot as EnvSlot, t: liveTaskFor(r.p.id, (r.slot as EnvSlot).name) }));
    return rows;
  }, [projects, envKey, tasks]);

  const onlineVerOf = (pid: string, ek: string) => {
    const o = online[ek]?.results?.[pid];
    return o?.ok ? (o.version || '') : '';
  };
  const driftOf = (p: ProjectItem, slot: EnvSlot, ek: string) => {
    const ov = onlineVerOf(p.id, ek);
    return Boolean(ov && slot.lastRelease?.version && ov !== slot.lastRelease.version);
  };
  const filteredRows = useMemo(() => {
    const qq = q.trim();
    let rows = curRows.filter((r) => !qq || r.p.id.includes(qq));
    if (filter === 'up') rows = rows.filter((r) => (r.p.git.commitsSinceTag || 0) > 0);
    if (filter === 'task') rows = rows.filter((r) => Boolean(r.t));
    if (filter === 'bad') rows = rows.filter((r) => r.slot.lastRelease?.status === 'failed' || driftOf(r.p, r.slot, envKey));
    const rank = (r: any) => (r.t?.status === 'awaiting_deploy' ? 0 : r.t ? 1 : r.slot.lastRelease?.status === 'failed' ? 2 : (r.p.git.commitsSinceTag || 0) > 0 ? 3 : 4);
    return [...rows].sort((a, b) => rank(a) - rank(b));
  }, [curRows, q, filter, online, envKey]);

  const counts = useMemo(() => ({
    all: curRows.length,
    up: curRows.filter((r) => (r.p.git.commitsSinceTag || 0) > 0).length,
    task: curRows.filter((r) => Boolean(r.t)).length,
    bad: curRows.filter((r) => r.slot.lastRelease?.status === 'failed' || driftOf(r.p, r.slot, envKey)).length,
  }), [curRows, online, envKey]);

  /* ───────── 渲染：环境列表 ───────── */
  const envListDom = () => {
    const qq = envq.trim();
    const groups: [string, string][] = [['demo', '演示 / 测试'], ['prod', '正式 / 现场']];
    return groups.map(([g, label]) => {
      const list = envKeys.filter((k) => (envDefs[k].group || 'demo') === g && (!qq || envDefs[k].node.includes(qq) || envDefs[k].host.includes(qq) || (envDefs[k].asset || '').includes(qq)));
      if (!list.length) return null;
      return (
        <div key={g}>
          <div className="grp"><span>{label}</span><span>{list.length}</span></div>
          {list.map((k) => {
            const e = envDefs[k]; const s = envStat(k);
            return (
              <button key={k} type="button" className={`env${view === 'env' && envKey === k ? ' on' : ''}`} onClick={() => { setEnvKey(k); setView('env'); setFilter('all'); setAsk(null); }}>
                <span className="n">{e.node}{g === 'prod' && <span className="tag-prod" style={{ fontSize: 10 }}>正式</span>}</span>
                <span className="marks">
                  {s.aw > 0 && <span className="m-aw" title={`${s.aw} 个待确认`}>●{s.aw}</span>}
                  {s.run > 0 && <span className="m-run" title={`${s.run} 个进行中`}><span className="pulse" style={{ width: 6, height: 6, display: 'inline-block' }} /></span>}
                  {s.bad > 0 && <span className="m-bad" title={`${s.bad} 个异常`}>✕{s.bad}</span>}
                  {s.up > 0 && <span className="m-up" title={`${s.up} 个项目有未发布提交`}>↑{s.up}</span>}
                </span>
                <span className="s">{e.asset} · {e.host} · {s.total} 个</span>
              </button>
            );
          })}
        </div>
      );
    });
  };

  /* ───────── 渲染：主区（按环境） ───────── */
  const stageDom = () => {
    if (view === 'matrix') return matrixDom();
    if (!envKey) return <div className="empty">还没有环境配置（data/release/environments.json）</div>;
    const readTxt = <span style={{ color: 'var(--dim2)' }}>线上版本：点某一行的版本号，只刷新那一个项目（只读预检）</span>;
    return (
      <>
        <div className="phd">
          <div className="phd-row">
            <div>
              <h1>{envName(envKey)}{curDef?.group === 'prod' && <span className="tag-prod" style={{ fontSize: 11 }}>正式</span>}</h1>
              <div className="sub">{curDef?.asset} · {curDef?.host} · {curRows.length} 个项目</div>
            </div>
            <div className="read">
              {readTxt}
              <button type="button" className="btn sm" onClick={() => void openGeneral()}>通用配置</button>
              <button type="button" className="btn sm" onClick={() => void openConfig(null)}>新增项目</button>
              <button type="button" className="btn sm" onClick={() => void load()}>刷新列表</button>
            </div>
          </div>
          <div className="chips">
            {([['all', '全部'], ['up', '有新提交'], ['task', '进行中'], ['bad', '异常']] as const).map(([k, l]) => (
              <button key={k} type="button" className={`chip${filter === k ? ' on' : ''}`} onClick={() => setFilter(k)}>{l}<b>{(counts as any)[k]}</b></button>
            ))}
            <label className="search">⌕<input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索项目" /></label>
          </div>
        </div>
        {filteredRows.length ? (
          <table className="tbl">
            <thead><tr><th>项目</th><th>本地代码</th><th>线上版本</th><th>最近一次</th><th></th></tr></thead>
            <tbody>
              {filteredRows.map(({ p, slot, t }) => {
                const lr = slot.lastRelease;
                const ahead = p.git.commitsSinceTag || 0;
                const isSel = activeTab && (activeTab.startsWith('d-') ? activeTab === `d-${p.id}-${envKey}` : tasks[activeTab]?.projectId === p.id && tasks[activeTab]?.env === slot.name);
                const stInfo = t?.status === 'awaiting_deploy'
                  ? { c: 's-aw', g: '◆', t: '待确认部署' }
                  : t && isLive(t)
                    ? { c: 's-run', g: '', t: '进行中' }
                    : lr?.status === 'failed'
                      ? { c: 's-fail', g: '✕', t: '失败 · 已回退' }
                      : lr?.status === 'deployed'
                        ? (lr.verified ? { c: 's-ok', g: '✓', t: '已验证' } : { c: 's-dep', g: '✓', t: '已部署 · 未验证' })
                        : lr?.status === 'rolled_back'
                          ? { c: 's-dep', g: '↺', t: '已回滚' }
                          : { c: 's-none', g: '·', t: '未发过' };
                return (
                  <tr key={p.id} className={`r${isSel ? ' sel' : ''}`} onClick={() => openTab({ id: `d-${p.id}-${envKey}`, kind: 'detail', projectId: p.id, env: envKey })}>
                    <td>
                      <div className="pname">{p.id}{p.builder && p.builder !== 'vite' && <span className="bd">{p.builder}</span>}</div>
                    </td>
                    <td>
                      <span className="git">
                        <span className="br">{p.git.branch || '-'}</span>
                        {ahead > 0 ? <span className="up" title="上次发版后的新提交">↑{ahead} 未发布</span> : <span>已发布到最新</span>}
                        {p.git.dirty ? <span className="dirty" title="工作区有未提交改动，会进构建">●{p.git.dirtyCount || 1}</span> : null}
                      </span>
                    </td>
                    <td>
                      {(() => {
                        const ov = onlineVerOf(p.id, envKey);
                        const on = online[envKey]?.results?.[p.id];
                        const busyThis = reading === `${envKey}:${p.id}`;
                        const at = onlineReadAt(envKey, p.id);
                        const onlineImg = on?.image || '';
                        const shown = onlineImg ? shortImage(onlineImg) : (lr?.imageRef ? shortImage(lr.imageRef) : '');
                        const title = ov
                          ? `${on?.image || ''}\n读取于 ${ago(at)}；点一下重新读这个项目`
                          : '点一下读取这个项目的线上版本（只读预检）';
                        return (<>
                          <button type="button" className={`ver${ov ? '' : ' rec'}`} title={title} disabled={busyThis} onClick={(e) => { e.stopPropagation(); void readOnlineNow(envKey, p.id); }}>
                            {busyThis ? (
                              <span className="spin" style={{ color: 'var(--accent)' }} />
                            ) : (
                              <>
                                {shown || '读线上'}
                                {!ov && shown && <small>记录</small>}
                                <span aria-hidden="true" style={{ marginLeft: 4, fontSize: 10, color: 'var(--dim2)' }}>⟳</span>
                              </>
                            )}
                          </button>
                          {ov && lr?.version && ov !== lr.version && <span className="drift">⚠ 和发版记录（{lr.version}）不一致，可能有人手工改过</span>}
                        </>);
                      })()}
                    </td>
                    <td>
                      {t?.status === 'awaiting_deploy'
                        ? <span className="st s-aw"><i>◆</i>待确认部署 <span className="t">{ago(t.startedAt)}</span></span>
                        : t && isLive(t)
                          ? <span className="st s-run"><span className="pulse" />{t.status === 'running' ? '构建中' : '部署中'} <span className="t">{clock(Date.now() - (t.startedAt || Date.now()))}</span></span>
                          : lr
                            ? <span className={`st ${stInfo.c}`}><i>{stInfo.g}</i>{stInfo.t} <span className="t">{ago(lr.at)}</span></span>
                            : <span className="st s-none"><i>·</i>—</span>}
                    </td>
                    <td>
                      {ask === p.id ? (
                        <span className="dirtyask">有 {p.git.dirtyCount || 1} 处未提交改动，会打进镜像
                          <button type="button" className="btn sm" onClick={(e) => { e.stopPropagation(); void doStart(p, slot); }}>仍然发版</button>
                          <button type="button" className="btn ghost sm" onClick={(e) => { e.stopPropagation(); setAsk(null); }}>取消</button>
                        </span>
                      ) : t?.status === 'awaiting_deploy' ? (
                        <span className="act"><button type="button" className="btn warn sm" onClick={(e) => { e.stopPropagation(); openTab({ id: t.id, kind: 'task' }); }}>去确认</button></span>
                      ) : t && isLive(t) ? (
                        <span className="act"><button type="button" className="btn sm" onClick={(e) => { e.stopPropagation(); openTab({ id: t.id, kind: 'task' }); }}>查看</button></span>
                      ) : (
                        <span className="act"><button type="button" className="btn sm quiet" disabled={busy} onClick={(e) => { e.stopPropagation(); askStart(p, slot); }}>发版</button></span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <div className="empty">没有符合条件的项目。<button type="button" className="btn ghost sm" onClick={() => { setFilter('all'); setQ(''); }}>看全部</button></div>
        )}
      </>
    );
  };

  /* ───────── 渲染：矩阵总览 ───────── */
  const matrixDom = () => {
    const rows = projects.filter((p) => {
      if (!mxDiff) return true;
      const vs = envKeys.map((k) => slotOf(p, k)?.lastRelease?.version).filter(Boolean);
      return new Set(vs).size > 1;
    });
    return (
      <>
        <div className="phd">
          <div className="phd-row">
            <div><h1>矩阵总览</h1><div className="sub">{projects.length} 个项目 × {envKeys.length} 个环境 · 看哪个环境落后、哪里有异常</div></div>
            <div className="read">
              <button type="button" className={`chip${mxDiff ? ' on' : ''}`} onClick={() => setMxDiff(!mxDiff)}>只看各环境版本不一致的项目</button>
            </div>
          </div>
        </div>
        <div className="mx-wrap">
          <table className="mx">
            <thead>
              <tr>
                <th className="pc">项目</th>
                {envKeys.map((k) => (
                  <th key={k}><button type="button" onClick={() => { setEnvKey(k); setView('env'); }}>{envDefs[k].node}{envDefs[k].group === 'prod' && <span className="tag-prod">正式</span>}</button><span className="h2">{envDefs[k].host}</span></th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((p) => {
                const max = Math.max(0, ...envKeys.map((k) => vkey(slotOf(p, k)?.lastRelease?.version)));
                return (
                  <tr key={p.id}>
                    <td className="pc">
                      <div className="pname">{p.id}</div>
                      <div className="git"><span className="br">{p.git.branch}</span>{(p.git.commitsSinceTag || 0) > 0 && <span className="up">↑{p.git.commitsSinceTag}</span>}{p.git.dirty && <span className="dirty">●{p.git.dirtyCount || 1}</span>}</div>
                    </td>
                    {envKeys.map((k) => {
                      const slot = slotOf(p, k);
                      if (!slot) return <td key={k}><div className="cell na">·</div></td>;
                      const t = liveTaskFor(p.id, slot.name);
                      const v = onlineVerOf(p.id, k) || slot.lastRelease?.version || '';
                      const vImg = (onlineVerOf(p.id, k) ? online[k]?.results?.[p.id]?.image : '') || slot.lastRelease?.imageRef || '';
                      const behind = vkey(v) < max;
                      const mark = t?.status === 'awaiting_deploy' ? <span className="m-aw">◆</span> : isLive(t) ? <span className="pulse" style={{ width: 6, height: 6 }} /> : slot.lastRelease?.status === 'failed' ? <span className="m-bad">✕</span> : null;
                      return (
                        <td key={k}>
                          <button type="button" className={`cell${behind ? ' behind' : ''}`} title={slot.lastRelease?.at || ''} onClick={() => { setEnvKey(k); setView('env'); openTab({ id: `d-${p.id}-${k}`, kind: 'detail', projectId: p.id, env: k }); }}>
                            <span className="cv">{vImg ? shortImage(vImg) : (v || '—')}{mark}</span>
                            <span className="cm">{t?.status === 'awaiting_deploy' ? '待确认' : isLive(t) ? '进行中' : behind ? '落后' : ago(slot.lastRelease?.at)}</span>
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </>
    );
  };

  /* ───────── 渲染：任务（task tab） ───────── */
  const taskDom = (t: Task) => {
    const p = projects.find((x) => x.id === t.projectId);
    const slot = p?.envs.find((e) => e.name === t.env);
    const ek = slot?.environment || '';
    const eName = envName(ek);
    const groups = groupLogs(t.lines);
    const logsKeys = groups.map((g) => g.key);
    const lastLogKey = logsKeys[logsKeys.length - 1];
    // 当前阶段（步进条用）
    const lastSeen = (() => {
      for (let i = STAGES.length - 1; i >= 0; i -= 1) {
        if (groups.some((g) => g.key === STAGES[i].k)) return i;
      }
      return 0;
    })();
    const curStage = t.status === 'awaiting_deploy' ? 4 : (t.status === 'failed' ? lastSeen : Math.max(lastSeen, 0));
    // 每步耗时：从该阶段首次出现的时间到下一个阶段的时间；没有下一步 / 没有时间戳就不显示
    const stimes = t.stageTimes || {};
    const durOf = (k: string) => {
      const order = STAGES.map((x) => x.k);
      const i = order.indexOf(k);
      if (i < 0 || !stimes[k]) return '';
      for (let j = i + 1; j < order.length; j += 1) if (stimes[order[j]]) return shortDur(stimes[order[j]] - stimes[k]);
      if (t.endedAt) return shortDur(t.endedAt - stimes[k]);
      return '';
    };
    return (
      <>
        <div className="tk-hd">
          <span className="ttl">{t.projectId}<span className="arrow">→</span>{eName}{envDefs[ek]?.group === 'prod' && <span className="tag-prod">正式</span>}</span>
          <span className="meta">{t.version} · 已用 {clock(Date.now() - (t.startedAt || Date.now()))}</span>
          <span className="sp">
            {TERMINAL.includes(t.status) && p && slot && <button type="button" className="btn sm" onClick={() => askStart(p, slot)}>再发一次</button>}
          </span>
        </div>
        <div className="steps">
          {STAGES.map((s, i) => {
            let c = '';
            if (i < curStage) c = 'done';
            else if (i === curStage) c = t.status === 'awaiting_deploy' ? 'wait' : t.status === 'failed' ? 'fail' : t.status === 'deployed' ? 'done' : 'cur';
            return (
              <div key={s.k} className={`stp ${c}${s.gate ? ' gate' : ''}`}>
                <div className="bar2" /><div className="lb">{s.t}{durOf(s.k) && <span style={{ opacity: 0.55, marginLeft: 4, fontSize: 10 }}>{durOf(s.k)}</span>}</div>
              </div>
            );
          })}
        </div>
        <div className="tk-grid">
          <div className="logs">
            {groups.length === 0 && <div className="dk-empty">等待日志…</div>}
            {groups.map((g) => {
              const meta = STAGES.find((s) => s.k === g.key);
              const title = meta ? meta.t : (g.key === 'other' ? '状态' : g.key);
              const isCur = g.key === lastLogKey;
              const key = `${t.id}:${g.key}`;
              const open = stageOpen[key] ?? isCur;
              return (
                <div key={g.key} className="lg">
                  <button type="button" className="lg-hd" onClick={() => setStageOpen((prev) => ({ ...prev, [key]: !open }))}>
                    <span className="chev">{open ? '▾' : '▸'}</span>
                    {isCur ? (
                      t.status === 'failed' ? <span className="sg s-fail">✕</span>
                        : (t.status === 'awaiting_deploy' || isLive(t)) ? <span className="spin" style={{ color: 'var(--accent)' }} />
                          : <span className="sg s-ok">✓</span>
                    ) : <span className="sg s-ok">✓</span>}
                    <span style={{ color: 'var(--paper)' }}>{title}</span>
                    <span className="sum">{open ? '' : (g.lines[g.lines.length - 1] || '')}</span>
                  </button>
                  {open && <pre>{g.lines.join('\n')}</pre>}
                </div>
              );
            })}
          </div>
          <div className="side-col">
            {t.status === 'awaiting_deploy' && (
              <div className={`confirm${envDefs[ek]?.group === 'prod' ? ' prod' : ''}`}>
                <div className="ch">◆ 等你确认 · 部署到 {eName}{envDefs[ek]?.group === 'prod' ? '（正式环境）' : ''}</div>
                <div className="kv">
                  <span className="k">旧</span><span className="v">{(t.preflight?.activeImages || [])[0] ? shortImage((t.preflight.activeImages || [])[0]) : '—'}</span>
                  <span className="k">新</span><span className="v new">{t.imageRef ? shortImage(t.imageRef) : t.version}</span>
                </div>
                {p?.git.unreleased?.length ? (
                  <div className="sec">
                    <h4><span>本次包含 {p.git.unreleased.length} 个提交</span><span className="mono" style={{ letterSpacing: 0 }}>{p.git.branch}</span></h4>
                    <ul className="commits">{p.git.unreleased.slice(0, 12).map((c) => <li key={c}><code>{c.slice(0, 8)}</code>{c.slice(8)}</li>)}</ul>
                  </div>
                ) : (
                  <div className="sec"><h4><span>本次包含的提交</span></h4><div style={{ fontSize: 12, color: 'var(--dim2)' }}>上次发版后没有新提交（重新打包）</div></div>
                )}
                <div className="sec">
                  <h4><span>compose 改动预览（注释法）</span></h4>
                  <pre className="diff">{`  ${slot?.serviceName || ''}:\n-   image: ${(t.preflight?.activeImages || [])[0] || '旧镜像（未预检到）'}\n+   #image: ${(t.preflight?.activeImages || [])[0] || '旧镜像（未预检到）'}\n+   image: ${t.imageRef}`}</pre>
                </div>
                <div className="btns">
                  <button type="button" className={`btn ${envDefs[ek]?.group === 'prod' ? 'prod' : 'warn'}`} disabled={busy} onClick={() => void confirmDeploy(t.id)}>确认部署</button>
                  <button type="button" className="btn ghost" disabled={busy} onClick={() => void doAbandon(t.id)}>放弃</button>
                </div>
                <div className="note">确认后先备份 compose，再注释旧行、新增一行，然后 pull → up → 验证。验证不过会自动回退。镜像已在仓库里，放弃不影响线上。</div>
              </div>
            )}
            {t.status === 'deployed' && (
              <div className="result ok"><b>✓ 已部署并验证</b><span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)' }}>{t.version}</span></div>
            )}
            {t.status === 'failed' && <div className="result" style={{ background: 'var(--red-soft)' }}><b>✕ 失败</b><span style={{ color: 'var(--dim)' }}>{t.error || '看日志'}</span></div>}
            {t.status === 'rolled_back' && <div className="result"><b>↺ 已回滚</b></div>}
            {t.status === 'running' || t.status === 'deploying' ? (
              <div className="sec"><h4><span>镜像</span></h4><div className="kv"><span className="k">新</span><span className="v new">{t.version}</span></div></div>
            ) : null}
            {p && slot && (
              <div className="sec"><h4><span>部署位置</span></h4>
                <div className="cfg">
                  <span>服务 <b className="mono">{slot.serviceName}</b></span>
                  <span>机器 <b className="mono">{envDefs[ek]?.host}</b></span>
                  <span>地址 <b className="mono">{slot.url || '未配置'}</b></span>
                </div>
              </div>
            )}
            {t.error && t.status !== 'failed' && <div className="failbox">{t.error}</div>}
          </div>
        </div>
      </>
    );
  };

  /* ───────── 渲染：详情（detail tab） ───────── */
  const detailDom = (tb: Tab) => {
    const p = projects.find((x) => x.id === tb.projectId);
    const ek = tb.env || '';
    const slot = p ? slotOf(p, ek) : null;
    if (!p || !slot) return <div className="dk-empty">项目或环境配置找不到了</div>;
    const lr = slot.lastRelease;
    const onlineImg = online[ek]?.results?.[p.id]?.image || '';
    const shownVersion = onlineImg ? shortImage(onlineImg) : (lr?.imageRef ? shortImage(lr.imageRef) : '');
    const items = hist.filter((h) => h.projectId === p.id && h.env === slot.name).slice(0, 20);
    return (
      <>
        <div className="tk-hd">
          <span className="ttl">{p.id}<span className="arrow">→</span>{envName(ek)}{envDefs[ek]?.group === 'prod' && <span className="tag-prod">正式</span>}</span>
          <span className="sp"><button type="button" className="btn pri sm" onClick={() => askStart(p, slot)}>发版到这里</button></span>
        </div>
        <div className="dt">
          <div className="dt-grid">
            <div>
              <div className="sm">线上版本
                <button type="button" className="btn ghost sm" style={{ marginLeft: 6, height: 20, padding: '0 6px' }} disabled={reading === `${ek}:${p.id}`} onClick={() => void readOnlineNow(ek, p.id)}>
                  {reading === `${ek}:${p.id}` ? '读取中…' : '刷新线上版本'}
                </button>
              </div>
              <div className="big">{shownVersion || '—'}</div>
              <div className="sm">{onlineVerOf(p.id, ek) ? `读取于 ${ago(onlineReadAt(ek, p.id))}` : '按发版记录（未读线上）'}{driftOf(p, slot, ek) && <><br /><span style={{ color: 'var(--amber)' }}>⚠ 发版记录是 {lr?.version}</span></>}</div>
            </div>
            <div>
              <div className="sm">本地代码</div>
              <div className="big">{p.git.branch} {(p.git.commitsSinceTag || 0) > 0 && <span style={{ color: 'var(--accent)' }}>↑{p.git.commitsSinceTag}</span>}</div>
              <div className="sm">
                {(p.git.commitsSinceTag || 0) > 0 ? `上次发版后有 ${p.git.commitsSinceTag} 个新提交` : '上次发版后没有新提交'}
                {p.git.dirty && <><br /><span style={{ color: 'var(--amber)' }}>●{p.git.dirtyCount || 1} 处未提交改动</span></>}
              </div>
            </div>
            <div>
              <div className="sm">部署位置</div>
              <div className="big">{slot.serviceName}</div>
              <div className="sm"><span className="mono">{slot.composeFile}</span><br /><span className="mono">{slot.url || '未配置访问地址'}</span><br />{slot.asset} · {slot.node}</div>
            </div>
          </div>
          <div className="sec">
            <h4><span>构建设置</span><button type="button" className="btn ghost sm" onClick={() => void openConfig(p)}>编辑</button></h4>
            <div className="cfg">
              <span>构建 <b>{p.builder || 'vite'}</b></span>
              <span>命令 <b className="mono">{slot.buildCommand || '-'}</b></span>
              <span>依赖安装 <b>{p.checks?.installMode || '-'}</b></span>
              <span>类型检查 <b>{p.checks?.typecheck ? '开' : '关'}</b></span>
              <span>Lint <b>{p.checks?.lint ? '开' : '关'}</b></span>
              <span>镜像 <b className="mono">{p.image?.repository}</b></span>
            </div>
          </div>
          <div className="sec">
            <h4><span>在这个环境的发版记录</span></h4>
            {items.length === 0 ? <div style={{ fontSize: 12, color: 'var(--dim2)' }}>还没有记录</div> : (
              <table className="rt">
                <thead><tr><th>版本</th><th>结果</th><th>时间</th><th></th></tr></thead>
                <tbody>
                  {items.map((h) => (
                    <tr key={h.id} className={h.id === lr?.id ? 'cur' : ''}>
                      <td className="v">{h.version || '—'}</td>
                      <td className={h.status === 'failed' ? 's-fail' : 's-ok'}>{h.status === 'failed' ? '✕ 失败' : h.status === 'deployed' ? '✓ 已部署' : h.status === 'awaiting_deploy' ? '◆ 待确认' : h.status}</td>
                      <td>{ago(h.at)}</td>
                      <td>{h.oldImage && (h.status === 'deployed' || h.status === 'verified') && (
                        <button type="button" className="btn sm danger" disabled={busy} onClick={() => void doRollback(h)}>{rbArm === h.id ? '再点确认回滚' : '回滚到这个'}</button>
                      )}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </>
    );
  };

  /* ───────── 渲染：发版记录（records tab） ───────── */
  const recordsDom = () => (
    <div className="dt">
      <table className="rt">
        <thead><tr><th>时间</th><th>项目</th><th>环境</th><th>版本</th><th>结果</th><th></th></tr></thead>
        <tbody>
          {hist.slice(0, 40).map((h) => {
            const proj = projects.find((x) => x.id === h.projectId);
            const slot = proj?.envs.find((e) => e.name === h.env);
            return (
              <tr key={h.id}>
                <td>{ago(h.at)}</td>
                <td style={{ color: 'var(--paper)' }}>{h.projectId}</td>
                <td>{envName(slot?.environment || '') || h.env}</td>
                <td className="v">{h.version || '—'}</td>
                <td className={h.status === 'failed' ? 's-fail' : 's-ok'}>{h.status === 'failed' ? '✕ 失败' : h.status === 'deployed' ? '✓ 已部署' : h.status === 'awaiting_deploy' ? '◆ 待确认' : h.status}</td>
                <td>{slot && <button type="button" className="btn ghost sm" onClick={() => openTab({ id: `d-${h.projectId}-${slot.environment}`, kind: 'detail', projectId: h.projectId, env: slot.environment })}>详情</button>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  /* ───────── dock tabs ───────── */
  const tabDef = tabs.find((x) => x.id === activeTab);
  const awaitingCount = Object.values(tasks).filter((t) => t.status === 'awaiting_deploy').length;

  const tabLabel = (tb: Tab) => {
    if (tb.kind === 'records') return '发版记录';
    if (tb.kind === 'detail') {
      return `${tb.projectId} · ${envName(tb.env)}`;
    }
    const t = tasks[tb.id];
    if (!t) return tb.id;
    const name = (() => { const p = projects.find((x) => x.id === t.projectId); const s = p?.envs.find((e) => e.name === t.env); return envName(s?.environment); })();
    const el = t.status === 'awaiting_deploy' ? '待确认' : isLive(t) ? `${t.status === 'running' ? '构建' : '部署'} ${clock(Date.now() - (t.startedAt || Date.now()))}` : t.status === 'deployed' ? '完成' : t.status === 'failed' ? '失败' : t.status === 'rolled_back' ? '已回滚' : '';
    return `${t.projectId} · ${name} ${el}`;
  };
  const tabDot = (tb: Tab) => {
    if (tb.kind !== 'task') return 'idle';
    const t = tasks[tb.id];
    if (!t) return 'idle';
    return t.status === 'awaiting_deploy' ? 'aw' : isLive(t) ? 'run' : t.status === 'deployed' ? 'ok' : 'fail';
  };

  const dockBody = () => {
    if (!tabDef) {
      return <div className="dk-empty">点表格里的一行，在这里看它的线上版本、提交和发版记录。<br />开始发版后，进度和日志也在这里；有任务等你确认时，顶部「发版」会亮角标。</div>;
    }
    if (tabDef.kind === 'records') return recordsDom();
    if (tabDef.kind === 'detail') return detailDom(tabDef);
    const t = tasks[tabDef.id];
    if (!t) return <div className="dk-empty">这个任务不在了</div>;
    return taskDom(t);
  };

  /* ───────── 配置编辑器全屏模式 ───────── */
  if (edit || generalOpen) {
    return (
      <div className="rv3-root">
        <div style={{ height: '100%', overflow: 'auto', padding: 16 }}>
          {cfgMsg && <div style={{ marginBottom: 8, padding: '6px 12px', border: '1px solid var(--line2)', borderRadius: 6, fontSize: 12 }}>{cfgMsg}</div>}
          {generalOpen && general && (
            <GeneralEditor general={general} setGeneral={setGeneral} saving={savingGeneral} onSave={() => void saveGeneral()} onClose={() => { setGeneralOpen(false); setGeneral(null); }} />
          )}
          {edit && (
            <ProjectEditor
              edit={edit} setEdit={setEdit} isNew={editIsNew} editEnv={editEnv} setEditEnv={setEditEnv}
              environments={rawCfg?.environments || data?.environments || {}}
              saving={savingCfg} scanning={scanning} scanMatches={scanMatches}
              onSave={() => void saveProject()} onDelete={() => void deleteProject(edit.id)}
              onClose={() => { setEdit(null); setEditIsNew(false); setScanMatches([]); setCfgMsg(''); }}
              onProbe={() => void probeProject()} onScan={() => void scanCompose()} onApplyMatch={applyScanMatch}
            />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="rv3-root">
      <div className="app">
        <div className="wb">
          <aside className="left">
            <div className="left-hd">
              <div className="views">
                <button type="button" className={view === 'env' ? 'on' : ''} onClick={() => setView('env')}>按环境</button>
                <button type="button" className={view === 'matrix' ? 'on' : ''} onClick={() => setView('matrix')}>矩阵总览</button>
              </div>
              <label className="search">⌕<input value={envq} onChange={(e) => setEnvq(e.target.value)} placeholder="筛选环境" /></label>
            </div>
            <div className="envlist">{envListDom()}</div>
            <div className="left-ft"><span className="m-aw">●</span> 待确认 &nbsp;<span className="m-bad">✕</span> 异常 &nbsp;<span className="m-up">↑</span> 有新提交的项目数</div>
          </aside>
          <section className="main">
            <div className="stage">
              {err && <div style={{ margin: '12px 22px 0', padding: '8px 12px', border: '1px solid var(--red)', borderRadius: 6, color: 'var(--red)', fontSize: 12 }} role="status">{err}<button type="button" className="btn ghost sm" style={{ marginLeft: 8 }} onClick={() => setErr('')}>知道了</button></div>}
              {stageDom()}
            </div>
            <div className="hsplit" />
            <div className={`dock${dockOpen ? '' : ' closed'}`}>
              <div className="dk-hd">
                <div className="dk-tabs">
                  {tabs.map((tb) => (
                    <button key={tb.id} type="button" className={`dk-tab${activeTab === tb.id ? ' on' : ''}${tabDot(tb) === 'aw' ? ' aw' : ''}`} onClick={() => setActiveTab(tb.id)}>
                      <span className={`dot ${tabDot(tb)}`} />{tabLabel(tb)}
                      <span className="x" role="button" tabIndex={-1} title="关闭" onClick={(e) => { e.stopPropagation(); closeTab(tb.id); }}>×</span>
                    </button>
                  ))}
                </div>
                <div className="dk-tools">
                  {awaitingCount > 0 && <span style={{ color: 'var(--amber)', fontSize: 11 }}>◆ {awaitingCount} 个待确认</span>}
                  <button type="button" className="btn ghost sm" onClick={() => openTab({ id: 'records', kind: 'records' })}>发版记录</button>
                  <button type="button" className="btn ghost sm" title="收起/展开" onClick={() => setDockOpen(!dockOpen)}>{dockOpen ? '▾' : '▴'}</button>
                </div>
              </div>
              {dockOpen && <div className="dk-body">{dockBody()}</div>}
            </div>
          </section>
        </div>
      </div>
      {toastText && <div className="toast on" style={{ position: 'fixed', left: '50%', bottom: 24, transform: 'translateX(-50%)', zIndex: 50 }}>{toastText}</div>}
    </div>
  );
}
