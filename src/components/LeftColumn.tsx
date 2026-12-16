// [已停用 2026-11-30] 爸的要求：左侧这一列（环境/机器/库）整体不要了——
// 顶部环境条 + 各页自己的连接树/资产树已经够用，这列是重复导航。
// 文件保留着，哪天想把「环境→机器快捷跳转」加回来，从这里捡。
// 左栏：环境列表 + 选中环境后的「机器 / 库」两个折叠分区。
// 数据：GET /api/envs → { items: [{ name, machines, status, conn }] }
//       GET /api/envs/one?name=<环境> → { machines: [{ name, ip, role }] }
// 事件：wb-ssh-focus（服务器页展开对应节点 / 登录机器）、wb-tab（切到数据库页）
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import './leftcol.css';

type EnvItem = { name: string; machines: number; status: string; conn?: string };
type Machine = { name: string; ip: string; role?: string };

// 选中的环境，刷新后还在
const ENV_KEY = 'wb.env';
// 两个分区的折叠状态：'1' = 展开，'0' = 折叠
const MACHINES_KEY = 'wb.left.machines';
const LIBS_KEY = 'wb.left.libs';

export default function LeftColumn() {
  const [listState, setListState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [selected, setSelected] = useState(() => localStorage.getItem(ENV_KEY) || '');
  const [machines, setMachines] = useState<Machine[]>([]);
  const [detailState, setDetailState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  // 默认机器展开、库折叠
  const [machinesOpen, setMachinesOpen] = useState(() => localStorage.getItem(MACHINES_KEY) !== '0');
  const [libsOpen, setLibsOpen] = useState(() => localStorage.getItem(LIBS_KEY) === '1');
  const readyTimer = useRef<number | null>(null);

  // 当前环境由顶部环境条决定（localStorage 'wb.env' + wb-env 事件），这里只补它的信息（连接名/机器数）
  const [envInfo, setEnvInfo] = useState<EnvItem | null>(null);
  useEffect(() => {
    let alive = true;
    setListState('loading');
    fetch(api('/api/envs'), { cache: 'no-store' })
      .then((res) => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.json(); })
      .then((data) => {
        if (!alive) return;
        const items: EnvItem[] = Array.isArray(data?.items) ? data.items : [];
        setEnvInfo(items.find((item) => item.name === selected) || null);
        setListState('ready');
      })
      .catch(() => { if (alive) setListState('error'); });
    return () => { alive = false; };
  }, [selected]);

  // 顶部环境条点选 / 其它面板定位环境时同步
  useEffect(() => {
    const onEnv = (e: Event) => {
      const name = String((e as CustomEvent).detail || '');
      if (name) setSelected(name);
    };
    const onFocus = (e: Event) => {
      const env = String((e as CustomEvent).detail?.env || '');
      if (env) setSelected(env);
    };
    window.addEventListener('wb-env', onEnv);
    window.addEventListener('wb-ssh-focus', onFocus);
    return () => {
      window.removeEventListener('wb-env', onEnv);
      window.removeEventListener('wb-ssh-focus', onFocus);
    };
  }, []);

  // 选中环境的机器清单
  useEffect(() => {
    if (!selected) {
      setMachines([]);
      setDetailState('idle');
      return;
    }
    let alive = true;
    setDetailState('loading');
    fetch(api(`/api/envs/one?name=${encodeURIComponent(selected)}`), { cache: 'no-store' })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((data) => {
        if (!alive) return;
        setMachines(Array.isArray(data?.machines) ? data.machines : []);
        setDetailState('ready');
      })
      .catch(() => {
        if (!alive) return;
        setMachines([]);
        setDetailState('error');
      });
    return () => {
      alive = false;
    };
  }, [selected]);

  const selectedEnv = envInfo;

  // 点机器：服务器页展开节点并登录这台，然后切过去。
  // 冷启动时服务器页的资产树还没读（它要等页面露出来才读），先切过去、等树渲染好再发定位事件；
  // 否则那边会拿着空树匹配，节点展不开。
  const focusMachine = (machine: Machine) => {
    if (readyTimer.current !== null) window.clearInterval(readyTimer.current);
    const detail = { env: selected, asset: machine.name, ip: machine.ip };
    const fire = () => window.dispatchEvent(new CustomEvent('wb-ssh-focus', { detail }));

    if (document.querySelector('.ssh-node')) {
      readyTimer.current = null;
      fire();
      window.dispatchEvent(new CustomEvent('wb-tab', { detail: 'ssh' }));
      return;
    }

    window.dispatchEvent(new CustomEvent('wb-tab', { detail: 'ssh' }));
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      if (!document.querySelector('.ssh-node') && Date.now() - startedAt < 10000) return;
      window.clearInterval(timer);
      readyTimer.current = null;
      fire();
    }, 120);
    readyTimer.current = timer;
  };

  const openDb = () => window.dispatchEvent(new CustomEvent('wb-tab', { detail: 'db' }));

  const toggleMachines = () => {
    const next = !machinesOpen;
    setMachinesOpen(next);
    localStorage.setItem(MACHINES_KEY, next ? '1' : '0');
  };

  const toggleLibs = () => {
    const next = !libsOpen;
    setLibsOpen(next);
    localStorage.setItem(LIBS_KEY, next ? '1' : '0');
  };

  return (
    <aside className="wb3-left">
      <div className="wb3-left-hd">
        环境{selected ? <span className="lc-env"> · {selected}</span> : null}
      </div>
      {!selected && <div className="wb3-left-note">点上方环境条选一个环境</div>}
      {selected && listState === 'loading' && <div className="wb3-left-note">读取中…</div>}
      {selected && listState === 'error' && <div className="wb3-left-note lc-err">环境信息读取失败</div>}

      {selected && (
        <div className="lc-secs">
          <section className="lc-sec">
            <button type="button" className="lc-sec-hd" onClick={toggleMachines} aria-expanded={machinesOpen}>
              <span className="lc-caret">{machinesOpen ? '▾' : '▸'}</span>
              <span className="lc-sec-name">机器</span>
              <span className="lc-sec-cnt">
                {detailState === 'ready' ? machines.length : selectedEnv?.machines ?? ''}
              </span>
            </button>
            {machinesOpen && (
              <div className="lc-sec-body">
                {detailState === 'loading' && <div className="lc-note">读取机器…</div>}
                {detailState === 'error' && <div className="lc-note lc-err">机器列表读取失败</div>}
                {detailState === 'ready' && machines.length === 0 && (
                  <div className="lc-note">这个环境还没有机器清单</div>
                )}
                {machines.map((machine) => (
                  <button
                    key={`${machine.name}-${machine.ip}`}
                    type="button"
                    className="lc-machine"
                    title={`${machine.name} · ${machine.ip}${machine.role ? ` · ${machine.role.replace(/\*\*/g, '')}` : ''}`}
                    onClick={() => focusMachine(machine)}
                  >
                    <span className="nm">{machine.name}</span>
                    <span className="ip">{machine.ip}</span>
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="lc-sec">
            <button type="button" className="lc-sec-hd" onClick={toggleLibs} aria-expanded={libsOpen}>
              <span className="lc-caret">{libsOpen ? '▾' : '▸'}</span>
              <span className="lc-sec-name">库</span>
            </button>
            {libsOpen && (
              <div className="lc-sec-body">
                <button type="button" className="lc-lib" onClick={openDb} title="切换到数据库页">
                  <span className={`conn${selectedEnv?.conn ? '' : ' empty'}`}>
                    {selectedEnv?.conn || '未登记 DBX 连接'}
                  </span>
                  <span className="hint">去数据库页打开 →</span>
                </button>
              </div>
            )}
          </section>
        </div>
      )}
    </aside>
  );
}
