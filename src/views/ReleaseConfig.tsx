// 发版页的两个编辑器组件（项目配置表单 + 通用配置）；从 Release.tsx 拆出来，v3 页面按需挂载。
import { useState } from 'react';
import { api } from '../api';

const R_INPUT = 'h-8 w-full rounded border border-line2 bg-ink px-2 text-[12px] text-paper outline-none focus:border-accent';
const R_LABEL = 'block text-[11px] text-dim2 mb-1';
const R_BOX = 'rounded-lg border border-line bg-ink2 p-4';
const R_BTN = 'h-8 rounded-lg border border-line2 px-3 text-[11px] text-paper hover:bg-bg3 disabled:cursor-not-allowed disabled:opacity-50';
const R_BTN_PRIMARY = 'h-8 rounded-lg bg-accent px-3 text-[11px] font-medium text-paper hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50';

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center gap-2 text-[11px] text-paper">
      <input
        type="checkbox"
        checked={Boolean(checked)}
        onChange={(e) => onChange(e.target.checked)}
        className="h-3.5 w-3.5 rounded border-line2 bg-ink"
        style={{ accentColor: 'var(--accent)' }}
      />
      {label}
    </label>
  );
}

export function GeneralEditor({ general, setGeneral, saving, onSave, onClose }: {
  general: any; setGeneral: (g: any) => void; saving: boolean; onSave: () => void; onClose: () => void;
}) {
  const envs = general.environments || {};
  const setDefaults = (patch: any) => setGeneral({ ...general, defaults: { ...(general.defaults || {}), ...patch } });
  const setEnvs = (next: any) => setGeneral({ ...general, environments: next });
  const [delArm, setDelArm] = useState<string | null>(null);
  const addEnv = () => {
    let i = 1;
    while (envs[`env-${i}`]) i += 1;
    setEnvs({ ...envs, [`env-${i}`]: { node: '', asset: '', host: '' } });
  };
  return (
    <section className="overflow-hidden rounded-xl border border-accent/60 bg-ink2">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-5 py-3">
        <span className="text-sm font-medium text-paper">通用配置</span>
        <span className="text-[11px] text-dim2">所有项目共享的镜像默认值与环境/机器清单</span>
        <div className="ml-auto flex items-center gap-2">
          <button type="button" className={R_BTN_PRIMARY} disabled={saving} onClick={onSave}>{saving ? '保存中…' : '保存通用配置'}</button>
          <button type="button" className={R_BTN} onClick={onClose}>关闭</button>
        </div>
      </div>
      <div className="space-y-4 px-5 py-4 text-xs">
        <div className={R_BOX}>
          <div className="mb-3 text-[12px] font-medium text-paper">镜像与构建默认值</div>
          <div className="grid gap-3 md:grid-cols-3">
            <label><span className={R_LABEL}>共享镜像仓库（Registry）</span>
              <input className={R_INPUT} value={general.defaults?.registry || ''} onChange={(e) => setDefaults({ registry: e.target.value })} placeholder="registry.example.com:8088" />
            </label>
            <label><span className={R_LABEL}>默认目标架构</span>
              <input className={R_INPUT} value={general.defaults?.platform || ''} onChange={(e) => setDefaults({ platform: e.target.value })} placeholder="linux/amd64" />
            </label>
            <label><span className={R_LABEL}>默认基础镜像</span>
              <input className={R_INPUT} value={general.defaults?.baseImage || ''} onChange={(e) => setDefaults({ baseImage: e.target.value })} placeholder="registry.example.com:8088/open_source/nginx:1.31.10" />
            </label>
          </div>
        </div>
        <div className={R_BOX}>
          <div className="mb-3 flex items-center justify-between">
            <span className="text-[12px] font-medium text-paper">环境 / 机器清单（共 {Object.keys(envs).length} 个）<span className="ml-2 text-[10px] text-dim2">环境内部标识由系统管理，只填节点名 / 资产名 / IP</span></span>
            <button type="button" className={R_BTN} onClick={addEnv}>新增环境</button>
          </div>
          <div className="space-y-2">
            {Object.entries(envs).map(([name, e]: any) => (
              <div key={name} className="grid items-center gap-2 rounded border border-line bg-ink3 p-2 md:grid-cols-[1fr_1fr_1fr_auto]">
                <input className={R_INPUT} value={e.node || ''} placeholder="JMS 节点名" onChange={(ev) => setEnvs({ ...envs, [name]: { ...e, node: ev.target.value } })} />
                <input className={R_INPUT} value={e.asset || ''} placeholder="JMS 资产名" onChange={(ev) => setEnvs({ ...envs, [name]: { ...e, asset: ev.target.value } })} />
                <input className={R_INPUT} value={e.host || ''} placeholder="机器 IP（host）" onChange={(ev) => setEnvs({ ...envs, [name]: { ...e, host: ev.target.value } })} />
                <button
                  type="button"
                  className="h-8 rounded-lg border border-red px-2 text-[11px] text-red hover:bg-bg3"
                  onClick={() => {
                    if (delArm !== name) { setDelArm(name); return; }
                    const next = { ...envs };
                    delete next[name];
                    setDelArm(null);
                    setEnvs(next);
                  }}
                >
                  {delArm === name ? '再点确认删除' : '删除'}
                </button>
              </div>
            ))}
            {Object.keys(envs).length === 0 && <div className="text-[11px] text-dim2">还没有环境，点「新增环境」</div>}
          </div>
        </div>
      </div>
    </section>
  );
}

export function ProjectEditor(props: {
  edit: any; setEdit: (e: any) => void; isNew: boolean; editEnv: string; setEditEnv: (s: string) => void;
  environments: any; saving: boolean; scanning: boolean; scanMatches: any[];
  onSave: () => void; onDelete: () => void; onClose: () => void; onProbe: () => void; onScan: () => void; onApplyMatch: (m: any) => void;
}) {
  const { edit, setEdit, isNew, editEnv, setEditEnv, environments, saving, scanning, scanMatches, onSave, onDelete, onClose, onProbe, onScan, onApplyMatch } = props;
  const envKeys = Object.keys(edit.envs || {});
  const env = edit.envs?.[editEnv] || {};
  const setTop = (patch: any) => setEdit({ ...edit, ...patch });
  const setImg = (patch: any) => setEdit({ ...edit, image: { ...(edit.image || {}), ...patch } });
  const setChecks = (patch: any) => setEdit({ ...edit, checks: { ...(edit.checks || {}), ...patch } });
  const setEnv = (patch: any) => setEdit({ ...edit, envs: { ...(edit.envs || {}), [editEnv]: { ...env, ...patch } } });
  const [newEnvName, setNewEnvName] = useState('');
  const [delArmed, setDelArmed] = useState(false);
  const [pickingDir, setPickingDir] = useState(false);
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagnostics, setDiagnostics] = useState<any[] | null>(null);
  const [diagErr, setDiagErr] = useState('');
  const pickDirectory = async () => {
    setPickingDir(true);
    try {
      const r = await fetch(api('/api/release/pick-directory'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ defaultPath: edit.path || '' }) }).then((x) => x.json());
      if (r?.path) setTop({ path: r.path });
    } catch (e: any) { setDiagErr(String(e?.message || e)); } finally { setPickingDir(false); }
  };
  const runDiagnose = async () => {
    if (isNew) return;
    setDiagnosing(true); setDiagErr(''); setDiagnostics(null);
    try {
      const r = await fetch(api('/api/release/diagnostics'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: edit.id, env: editEnv }) }).then((x) => x.json());
      if (r?.items) setDiagnostics(r.items); else setDiagErr(String(r?.reason || '诊断没有返回结果'));
    } catch (e: any) { setDiagErr(String(e?.message || e)); } finally { setDiagnosing(false); }
  };
  const addEnv = () => {
    const name = newEnvName.trim();
    if (!name) return;
    if (edit.envs?.[name]) { setEditEnv(name); setNewEnvName(''); return; }
    setEdit({
      ...edit,
      envs: {
        ...(edit.envs || {}),
        [name]: { environment: Object.keys(environments)[0] || '', serviceName: edit.envs?.[editEnv]?.serviceName || '', composeFile: '', url: '', buildCommand: edit.envs?.[editEnv]?.buildCommand || '' },
      },
    });
    setEditEnv(name);
    setNewEnvName('');
  };
  const envMeta = environments?.[env.environment] || {};
  return (
    <section className="overflow-hidden rounded-xl border border-accent bg-ink2">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-5 py-3">
        <span className="text-sm font-medium text-paper">{isNew ? '新增项目' : `${edit.id} · 项目配置`}</span>
        {isNew && <span className="rounded bg-bg3 px-1.5 py-0.5 text-[10px] text-dim">新项目</span>}
        <div className="ml-auto flex items-center gap-2">
          {!isNew && <button type="button" className="h-8 rounded-lg border border-red px-3 text-[11px] text-red hover:bg-bg3 disabled:opacity-50" disabled={saving} onClick={() => { if (!delArmed) { setDelArmed(true); return; } onDelete(); }}>{delArmed ? '再点确认删除' : '删除项目'}</button>}
          <button type="button" className={R_BTN_PRIMARY} disabled={saving} onClick={onSave}>{saving ? '保存中…' : '保存配置'}</button>
          <button type="button" className={R_BTN} onClick={onClose}>关闭</button>
        </div>
      </div>

      <div className="space-y-4 px-5 py-4 text-xs">
        <div className={R_BOX}>
          <div className="mb-3 text-[12px] font-medium text-paper">本地仓库与构建检查</div>
          <div className="grid gap-3 md:grid-cols-2">
            <label><span className={R_LABEL}>本地仓库目录</span>
              <div className="flex gap-2">
                <input className={R_INPUT} value={edit.path || ''} onChange={(e) => setTop({ path: e.target.value })} placeholder="/path/to/xxx-ui" />
                <button type="button" className={R_BTN} disabled={pickingDir} onClick={() => void pickDirectory()}>{pickingDir ? '选目录…' : '选择目录'}</button>
                <button type="button" className={R_BTN} onClick={onProbe}>探测</button>
              </div>
            </label>
            <label><span className={R_LABEL}>包管理器</span>
              <select className={R_INPUT} value={edit.packageManager || 'pnpm'} onChange={(e) => setTop({ packageManager: e.target.value })}>
                <option value="pnpm">pnpm</option><option value="npm">npm</option><option value="yarn">yarn</option>
              </select>
            </label>
            <label><span className={R_LABEL}>打包模式</span>
              <select className={R_INPUT} value={edit.buildMode || 'full'} onChange={(e) => setTop({ buildMode: e.target.value })}>
                <option value="full">全量上下文（整个仓库）</option>
                <option value="dist">前端产物目录（只拷 Dockerfile + dist）</option>
              </select>
            </label>
            <label><span className={R_LABEL}>依赖安装策略</span>
              <select className={R_INPUT} value={edit.checks?.installMode || 'skip'} onChange={(e) => setChecks({ installMode: e.target.value })}>
                <option value="skip">跳过安装（用现有 node_modules）</option>
                <option value="frozen">严格锁定 lockfile（frozen）</option>
                <option value="legacy">普通 install（legacy）</option>
              </select>
            </label>
            <label><span className={R_LABEL}>version.json 路径（可选，相对构建目录）</span>
              <input className={R_INPUT} value={edit.versionFilePath || ''} onChange={(e) => setTop({ versionFilePath: e.target.value })} placeholder="默认: dist/version.json" />
            </label>
            <label><span className={R_LABEL}>Node 版本覆盖（可选，如 16 / 20）</span>
              <input className={R_INPUT} value={edit.nodeVersion || ''} onChange={(e) => setTop({ nodeVersion: e.target.value })} placeholder="留空用系统默认（找 ~/.nvm/versions/node）" />
            </label>
            <label><span className={R_LABEL}>自定义 Dockerfile 路径（可选）</span>
              <input className={R_INPUT} value={edit.dockerfilePath || ''} onChange={(e) => setTop({ dockerfilePath: e.target.value })} placeholder="留空用仓库根目录 Dockerfile" />
            </label>
            <label><span className={R_LABEL}>builder</span>
              <select className={R_INPUT} value={edit.builder || 'vite'} onChange={(e) => setTop({ builder: e.target.value })}>
                <option value="vite">vite（前端）</option>
                <option value="dockerfile">dockerfile（无构建的 Node 后端）</option>
                <option value="maven-jib">maven-jib（Java 8 Maven + Jib）</option>
                <option value="angular85dp">angular85dp（85dp 前端）</option>
                <option value="angular85dp-middle">angular85dp-middle（85dp 中间层 server）</option>
              </select>
            </label>
            {(edit.builder === 'maven-jib') && (
              <label><span className={R_LABEL}>Maven 模块（-pl，如 isdc-syncdata）</span>
                <input className={R_INPUT} value={edit.module || ''} onChange={(e) => setTop({ module: e.target.value })} placeholder="留空=全量" />
              </label>
            )}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2">
            <Check label="启用 typecheck 检查" checked={Boolean(edit.checks?.typecheck)} onChange={(v) => setChecks({ typecheck: v })} />
            <Check label="启用 lint 检查" checked={Boolean(edit.checks?.lint)} onChange={(v) => setChecks({ lint: v })} />
            <Check label="单架构推送后清理本地镜像" checked={Boolean(edit.cleanupLocalImage)} onChange={(v) => setTop({ cleanupLocalImage: v })} />
            <Check label="推送 Git Tag 到远端（需管理员权限）" checked={Boolean(edit.pushGitTag)} onChange={(v) => setTop({ pushGitTag: v })} />
          </div>
        </div>

        <div className={R_BOX}>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <span className="text-[12px] font-medium text-paper">连接诊断</span>
            <span className="text-[10px] text-dim2">本地 Docker / Harbor / 目标服务器 / Compose 预检（当前环境 {editEnv}）</span>
            <button type="button" className={R_BTN} disabled={diagnosing || isNew} onClick={() => void runDiagnose()}>{diagnosing ? '诊断中…' : '运行诊断'}</button>
          </div>
          {diagErr && <div className="text-[11px] text-red">{diagErr}</div>}
          {diagnostics && diagnostics.map((it: any) => (
            <div key={it.key} className="flex gap-2 py-1 text-[11px]">
              <span style={{ color: it.status === 'ok' ? 'var(--accent)' : it.status === 'error' ? 'var(--red)' : 'var(--dim)' }}>{it.status === 'ok' ? '✓' : it.status === 'error' ? '✕' : '…'}</span>
              <span className="w-44 shrink-0 text-paper">{it.label}</span>
              <span className="text-dim break-all">{it.message}</span>
            </div>
          ))}
        </div>

        <div className={R_BOX}>
          <div className="mb-3 text-[12px] font-medium text-paper">项目信息</div>
          <div className="grid gap-3 md:grid-cols-2">
            <label><span className={R_LABEL}>项目 ID（唯一标识）</span>
              <input className={R_INPUT} value={edit.id || ''} disabled={!isNew} onChange={(e) => setTop({ id: e.target.value })} placeholder="如 my-app" />
            </label>
            <label><span className={R_LABEL}>名称</span>
              <input className={R_INPUT} value={edit.name || ''} onChange={(e) => setTop({ name: e.target.value })} placeholder="同项目 id 即可" />
            </label>
            <label><span className={R_LABEL}>产品版本前缀（baseVersion）</span>
              <input className={R_INPUT} value={edit.baseVersion || ''} onChange={(e) => setTop({ baseVersion: e.target.value })} placeholder="如 3.8.1" />
            </label>
            <label><span className={R_LABEL}>version.json 应用名称（appName，留空=服务名）</span>
              <input className={R_INPUT} value={edit.appName || ''} onChange={(e) => setTop({ appName: e.target.value })} placeholder="留空取服务名" />
            </label>
            <label><span className={R_LABEL}>镜像 tag 前缀（tagPrefix，留空=服务名）</span>
              <input className={R_INPUT} value={edit.tagPrefix || ''} onChange={(e) => setTop({ tagPrefix: e.target.value })} placeholder="如 my-tag-prefix" />
            </label>
            <label><span className={R_LABEL}>镜像仓库名称（Repository）</span>
              <input className={R_INPUT} value={edit.image?.repository || ''} onChange={(e) => setImg({ repository: e.target.value })} placeholder="如 team/app-ui" />
            </label>
            <label><span className={R_LABEL}>镜像仓库覆盖（Registry，留空用通用配置）</span>
              <input className={R_INPUT} value={edit.image?.registry || ''} onChange={(e) => setImg({ registry: e.target.value })} placeholder="默认: registry.example.com:8088" />
            </label>
          </div>
        </div>

        <div className={R_BOX}>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <span className="text-[12px] font-medium text-paper">部署环境</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {envKeys.map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`rounded px-2 py-0.5 text-[11px] ${k === editEnv ? 'bg-accent text-paper' : 'bg-bg3 text-dim hover:text-paper'}`}
                  onClick={() => setEditEnv(k)}
                >
                  {k}
                </button>
              ))}
              <input
                className="h-6 w-24 rounded border border-line2 bg-ink px-1.5 text-[11px] text-paper"
                placeholder="新环境名"
                value={newEnvName}
                onChange={(e) => setNewEnvName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') addEnv(); }}
              />
              <button type="button" className="rounded border border-line2 px-2 py-0.5 text-[11px] text-dim hover:bg-bg3" onClick={addEnv}>+ 添加环境</button>
            </div>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <label><span className={R_LABEL}>目标环境（来自环境清单）</span>
              <select className={R_INPUT} value={env.environment || ''} onChange={(e) => setEnv({ environment: e.target.value })}>
                <option value="">（未选）</option>
                {Object.keys(environments || {}).map((k) => <option key={k} value={k}>{`${environments[k]?.node || '?'} / ${environments[k]?.asset || '?'}${environments[k]?.host ? ' · ' + environments[k].host : ''}`}</option>)}
              </select>
              {env.environment && (
                <span className="mt-1 block text-[10px] text-dim2">
                  {envMeta.node || '?'} / {envMeta.asset || '?'} {envMeta.host ? `(${envMeta.host})` : ''}
                </span>
              )}
            </label>
            <label><span className={R_LABEL}>服务名（serviceName）</span>
              <div className="flex gap-2">
                <input className={R_INPUT} value={env.serviceName || ''} onChange={(e) => setEnv({ serviceName: e.target.value })} placeholder="如 my-app" />
                <button type="button" className={R_BTN} disabled={scanning} onClick={onScan}>{scanning ? '扫描中…' : '扫描服务器 Compose'}</button>
              </div>
            </label>
            <label><span className={R_LABEL}>Compose 文件路径</span>
              <input className={R_INPUT} value={env.composeFile || ''} onChange={(e) => setEnv({ composeFile: e.target.value })} placeholder="/srv/apps/team/docker-compose.yml" />
            </label>
            <label><span className={R_LABEL}>访问验证地址（URL）</span>
              <input className={R_INPUT} value={env.url || ''} onChange={(e) => setEnv({ url: e.target.value })} placeholder="如 http://192.0.2.10:19765" />
            </label>
            <label><span className={R_LABEL}>默认构建命令</span>
              <input className={R_INPUT} value={env.buildCommand || ''} onChange={(e) => setEnv({ buildCommand: e.target.value })} placeholder="如 build:up 或 vite build --mode up" />
            </label>
            <label><span className={R_LABEL}>架构覆盖（可选，留空用通用配置）</span>
              <input className={R_INPUT} value={env.platform || ''} onChange={(e) => setEnv({ platform: e.target.value })} placeholder="默认: linux/amd64" />
            </label>
            <label><span className={R_LABEL}>基础镜像覆盖（可选）</span>
              <input className={R_INPUT} value={env.baseImage || ''} onChange={(e) => setEnv({ baseImage: e.target.value })} placeholder="留空用通用配置" />
            </label>
            <label><span className={R_LABEL}>健康检查地址（后端，可选）</span>
              <input className={R_INPUT} value={env.healthUrl || ''} onChange={(e) => setEnv({ healthUrl: e.target.value })} placeholder="留空用访问地址" />
            </label>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2">
            <Check label="跳过第 5 步线上 HTTP 验证（skipVerify）" checked={Boolean(env.skipVerify)} onChange={(v) => setEnv({ skipVerify: v })} />
            <Check label="一次性拷贝容器（oneShot，up 后跑完即退）" checked={Boolean(env.oneShot)} onChange={(v) => setEnv({ oneShot: v })} />
          </div>
          {scanMatches.length > 0 && (
            <div className="mt-3 rounded border border-line bg-ink3 p-2">
              <div className="mb-1 text-[11px] text-dim2">扫描结果（点击带入到当前环境）</div>
              <div className="space-y-1">
                {scanMatches.map((m, i) => (
                  <button
                    key={`${m.composeFile}-${m.serviceName}-${i}`}
                    type="button"
                    className="block w-full rounded px-2 py-1 text-left text-[11px] text-paper hover:bg-bg3"
                    onClick={() => onApplyMatch(m)}
                  >
                    <span className="font-medium">{m.serviceName}</span>
                    <span className="text-dim2"> · {m.composeFile}</span>
                    {m.currentImage && <span className="ml-1 text-dim2">{m.currentImage}</span>}
                    {m.suggestedUrl && <span className="ml-1 text-dim2">{m.suggestedUrl}</span>}
                    <span className="ml-1 text-dim2">（{m.source}{m.exact ? '' : ' · 非精确'}）</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
