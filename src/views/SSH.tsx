import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useMemo,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import './ssh-layout.css';
import { api } from '../api';
import AgentOps from '../components/AgentOps';
import SshTerm, { type SshPhase, type SshTermStatus } from './SshTerm';
import { readShortcuts, scrollIntoViewPref, toggleShortcut } from '../shortcuts';

// 悬浮框提交的 SSH 上下文
export type SshAsk = {
  key: number;
  text: string;
  name: string;
};

// 「乐遇操作」在终端下方：折叠状态记 localStorage，展开时高度占中栏的百分比
const OPS_COLLAPSED_KEY = 'wb.ops.collapsed';
const SIDE_COLLAPSED_KEY = 'wb3.sshSide';
const OPS_PCT_MIN = 15;
const OPS_PCT_MAX = 70;
const OPS_PCT_KEY = 'wb.ops.pct';

const PHASE_TEXT: Record<SshPhase, string> = {
  connecting: '连接中…',
  connected: '已连接',
  reconnecting: '正在重连…',
};

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

// 资产树：host 侧把 JMS 菜单文本解析好的结构
type SshNode = { id: number; name: string; count: number; depth: number; parentId: number | null };
type SshAsset = { id: number; name: string; address: string; platform: string; org: string; note: string };

/** 给扁平节点列表算「树导线」：每个节点是不是本层最后一个、祖先链上每层是否还有后续兄弟 */
function buildGuides(nodes: SshNode[]) {
  const isLast = nodes.map((n, i) => {
    for (let j = i + 1; j < nodes.length; j += 1) {
      if (nodes[j].depth < n.depth) return true
      if (nodes[j].depth === n.depth) return false
    }
    return true
  })
  const ancestors: number[][] = []
  const stack: number[] = []
  nodes.forEach((n) => {
    stack.length = Math.max(0, n.depth - 1)
    ancestors.push([...stack])
    stack.push(ancestors.length - 1)
  })
  return nodes.map((_, i) => ({
    isLast: isLast[i],
    ancestorHasNext: ancestors[i].map((a) => !isLast[a]),
  }))
}

type TreeAnswer = {
  ok?: boolean;
  nodes?: SshNode[];
  raw?: string;
  reason?: string;
  timeout?: boolean;
};

type AssetAnswer = {
  ok?: boolean;
  total?: number;
  rows?: SshAsset[];
  page?: number | null;
  pages?: number | null;
  raw?: string;
  reason?: string;
  timeout?: boolean;
};

type TreeState = { loading: boolean; nodes: SshNode[]; raw: string; error: string };

type AssetListState = {
  loading: boolean;
  nodeId: number | null;
  rows: SshAsset[];
  total: number;
  page: number;
  pages: number;
  raw: string;
  error: string;
};

const EMPTY_TREE: TreeState = { loading: false, nodes: [], raw: '', error: '' };

const EMPTY_ASSETS: AssetListState = {
  loading: false,
  nodeId: null,
  rows: [],
  total: 0,
  page: 1,
  pages: 1,
  raw: '',
  error: '',
};

// GET 接口；HTTP 不正常时把 host 给的 reason 带出来
async function readJson<T>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(api(path), { cache: 'no-store' });
  } catch (error) {
    const detail = error instanceof TypeError ? '网络断开' : errorText(error);
    throw new Error(`连不上工作台服务（${detail}）`);
  }
  const data = (await res.json().catch(() => null)) as T | null;
  if (!res.ok) {
    const reason = (data as { reason?: string } | null)?.reason;
    throw new Error(`HTTP ${res.status}${reason ? `（${reason}）` : ''}`);
  }
  if (!data) throw new Error('接口返回不是 JSON');
  return data;
}

// 解析失败时把原文前 40 行交出去，别只报「失败」
function rawPreview(text: string) {
  return text.split('\n').slice(0, 40).join('\n');
}

// 已连时长：不到一小时只显示分:秒
function formatUptime(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const pad = (value: number) => String(value).padStart(2, '0');
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// 一个 tab = 一条服务器会话（id 由 host 生成；name/address 用于标题）
type SshTab = {
  id: string;
  name: string;
  address: string;
  assetId: number | null;
};

const TABS_KEY = 'wb.ssh.tabs';
const ACTIVE_KEY = 'wb.ssh.active';
const MAX_TABS = 5;

type Props = {
  ask: SshAsk | null;
  /** 执行通道里正在等确认/执行的任务数：>0 时临时把同时在线连接上限降到 3，避免抢 JMS 并发 */
  opsBusy?: number;
};

export default function SSH({ ask, opsBusy = 0 }: Props) {
  // 多会话（2026-12-02）：每个 tab 一条 host 侧会话；前端只维护 tab 列表和各自状态
  const [tabs, setTabs] = useState<SshTab[]>([]);
  const [activeId, setActiveId] = useState('');
  const [statusMap, setStatusMap] = useState<Record<string, SshTermStatus>>({});
  const activeStatus = statusMap[activeId];
  const hasSession = tabs.length > 0;
  const phase: SshPhase = activeStatus?.phase ?? 'connecting';
  const statusLabel = hasSession ? PHASE_TEXT[phase] : '未连接';
  const statusOn = hasSession && phase === 'connected';
  const error = activeStatus?.error ?? '';
  const connectedAt = activeStatus?.connectedAt ?? null;
  const size = { cols: activeStatus?.cols ?? 0, rows: activeStatus?.rows ?? 0 };
  const [now, setNow] = useState(() => Date.now());
  // 资产树搜索（⌘F 找节点 / ⌘G 定位到下一个）——节点 159 个，翻不动
  const [findOpen, setFindOpen] = useState(false);
  const [findQ, setFindQ] = useState('');
  const [findIdx, setFindIdx] = useState(0);

  const sideRef = useRef<HTMLElement>(null);
  // 点资产时往 pty 写数据；还没连上就返回 false，退回 host 写接口

  const [tree, setTree] = useState<TreeState>(EMPTY_TREE);
  const [openId, setOpenId] = useState<number | null>(null);
  const [assetList, setAssetList] = useState<AssetListState>(EMPTY_ASSETS);
  // 「乐遇操作」挪到终端下方：默认展开占 30%，折叠后只剩 30px 标题条
  const [opsCollapsed, setOpsCollapsed] = useState(() => localStorage.getItem(OPS_COLLAPSED_KEY) === '1');
  // 默认压到 10%：给终端留出 45 行的高度（80×45 是爸要的默认尺寸），需要更多空间可拖大
  const [opsPct, setOpsPct] = useState(() => {
    const saved = Number(localStorage.getItem(OPS_PCT_KEY));
    return Number.isFinite(saved) && saved >= OPS_PCT_MIN && saved <= OPS_PCT_MAX ? saved : 35;
  });
  const stackRef = useRef<HTMLDivElement>(null);
  const [lastAsset, setLastAsset] = useState<string>('');
  // 资产树收起（只收起，不拖动）
  const [sideCollapsed, setSideCollapsed] = useState(() => localStorage.getItem(SIDE_COLLAPSED_KEY) === '1');
  // 顶部快捷收藏：节点右侧「＋」加收藏，已收藏的显示 ★
  const [favIds, setFavIds] = useState<Set<number>>(() => new Set(readShortcuts().map((x) => x.id)));
  // 执行通道忙时临时降到 3 个「新开」上限（爸发版时聊天和终端别抢并发）；已在线的连接不动
  const tabLimit = opsBusy > 0 ? 3 : MAX_TABS;

  // 把「服务器页现在在干什么」发布出去：输入框按页面取上下文（A+ 方案）
  // 给输入框的 @ 菜单：节点（全部）+ 当前展开节点下的机器
  useEffect(() => {
    const nodes = tree.nodes.map((n) => ({
      kind: 'node' as const,
      name: n.name,
      full: n.name,
      where: `${n.count} 台`,
    }));
    const assets = assetList.rows.map((a) => ({
      kind: 'asset' as const,
      name: a.name,
      full: `${a.name}(${a.address})`,
      where: a.address,
    }));
    (window as any).__WB_SSH_PICK__ = { nodes, assets };
  }, [tree.nodes, assetList.rows]);

  useEffect(() => {
    const nodeName = tree.nodes.find((n) => n.id === openId)?.name || '';
    (window as any).__WB_SSH_CTX__ = {
      connected: phase === 'connected',
      asset: lastAsset || null,
      node: nodeName || null,
    };
  }, [phase, lastAsset, openId, tree.nodes]);

  // 读节点树：host 先往 pty 发 g，再把菜单文本解析回来
  const loadTree = useCallback(async () => {
    setTree((prev) => ({ ...prev, loading: true, error: '' }));
    try {
      const data = await readJson<TreeAnswer>('/api/ssh/tree');
      const nodes = Array.isArray(data.nodes) ? data.nodes : [];
      const error = data.ok
        ? data.timeout
          ? '菜单输出超时，节点树可能不全'
          : ''
        : data.reason || '没解析到节点';
      setTree({ loading: false, nodes, raw: data.raw || '', error });
    } catch (err) {
      setTree((prev) => ({ ...prev, loading: false, error: errorText(err) }));
    }
  }, []);

  // 读某个节点的资产；翻页时才传 page=b / n
  const loadAssets = useCallback(async (nodeId: number, page?: 'b' | 'n') => {
    setAssetList((prev) =>
      page
        ? { ...prev, loading: true, error: '' }
        : { loading: true, nodeId, rows: [], total: 0, page: 1, pages: 1, raw: '', error: '' },
    );
    try {
      const suffix = page ? `&page=${page}` : '';
      const data = await readJson<AssetAnswer>(`/api/ssh/assets?node=${nodeId}${suffix}`);
      const rows = Array.isArray(data.rows) ? data.rows : [];
      const error = data.ok
        ? data.timeout
          ? '菜单输出超时，资产表可能不全'
          : ''
        : data.reason || '没解析到资产表';
      ;(window as any).__WB_LAST_ASSETS__ = rows
      setAssetList({
        loading: false,
        nodeId,
        rows,
        total: Number(data.total) || rows.length,
        page: Number(data.page) || (page === 'n' ? 2 : 1),
        pages: Number(data.pages) || 1,
        raw: data.raw || '',
        error,
      });
    } catch (err) {
      setAssetList((prev) => ({ ...prev, loading: false, error: errorText(err) }));
    }
  }, []);

  const refreshAssets = async () => {
    await loadTree();
    if (openId !== null) void loadAssets(openId);
  };

  // ⌘F 搜节点：按名字或节点号过滤（记忆化，避免每次渲染都重装键盘监听）
  const findHits = useMemo(() => {
    const q = findQ.trim().toLowerCase();
    if (!q) return [] as SshNode[];
    return tree.nodes.filter((n) => n.name.toLowerCase().includes(q) || String(n.id) === q);
  }, [tree.nodes, findQ]);

  /** 定位到第 idx 个命中：展开节点、滚到它、闪一下；命中行上会显示 g<id> */
  const jumpToHit = (idx: number) => {
    if (findHits.length === 0) return;
    const i = ((idx % findHits.length) + findHits.length) % findHits.length;
    const hit = findHits[i];
    setFindIdx(i);
    if (openId !== hit.id) {
      setOpenId(hit.id);
      void loadAssets(hit.id);
    }
    window.requestAnimationFrame(() => {
      const el = document.querySelector(`.ssh-node[data-node-id="${hit.id}"]`) as HTMLElement | null;
      if (!el) return;
      scrollIntoViewPref(el);
      el.classList.add('find-flash');
      window.setTimeout(() => el.classList.remove('find-flash'), 1200);
    });
  };

  // 键盘：⌘/Ctrl+F 开搜索，⌘/Ctrl+G 下一个，Esc 关（只在服务器页可见时接管，其余页面不抢浏览器）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const view = sideRef.current?.closest('.view') as HTMLElement | null;
      if (!view || view.hidden) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        e.stopPropagation();
        setFindOpen(true);
        window.requestAnimationFrame(() => {
          const input = document.querySelector('.ssh-find input') as HTMLInputElement | null;
          input?.focus();
          input?.select();
        });
        return;
      }
      if (mod && (e.key === 'g' || e.key === 'G')) {
        if (!findOpen || findHits.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        jumpToHit(e.shiftKey ? findIdx - 1 : findIdx + 1);
        return;
      }
      if (e.key === 'Escape' && findOpen) {
        e.preventDefault();
        e.stopPropagation();
        setFindOpen(false);
        setFindQ('');
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [findOpen, findHits, findIdx, openId, loadAssets]);

  const toggleNode = (node: SshNode) => {
    if (openId === node.id) {
      setOpenId(null);
      return;
    }
    setOpenId(node.id);
    void loadAssets(node.id);
  };

  // 收藏变化：刷新树上的 ★/＋
  useEffect(() => {
    const onChange = () => setFavIds(new Set(readShortcuts().map((x) => x.id)));
    window.addEventListener('wb-shortcuts', onChange);
    return () => window.removeEventListener('wb-shortcuts', onChange);
  }, []);

  // 顶部快捷点击：切到服务器页后展开并定位该节点；找不到就回话，让顶部标成失效
  useEffect(() => {
    const onGoto = (e: Event) => {
      const d = (e as CustomEvent).detail as { id?: number; name?: string; reply?: boolean } | undefined;
      const reply = (ok: boolean) => {
        if (d?.reply) window.dispatchEvent(new CustomEvent('wb-goto-node-result', { detail: { ok } }));
      };
      const pick = () => {
        const node = tree.nodes.find((n) => String(n.id) === String(d?.id)) || (d?.name ? tree.nodes.find((n) => n.name === d.name) : undefined);
        if (!node) { reply(false); return; }
        setOpenId(node.id);
        void loadAssets(node.id);
        window.setTimeout(() => {
          const el = document.querySelector(`.ssh-node[data-node-id="${node.id}"]`) as HTMLElement | null;
          scrollIntoViewPref(el);
          el?.classList.add('find-flash');
          window.setTimeout(() => el?.classList.remove('find-flash'), 1200);
        }, 250);
        reply(true);
      };
      if (tree.nodes.length === 0) { void loadTree().then(pick).catch(() => reply(false)); } else { pick(); }
    };
    window.addEventListener('wb-goto-node', onGoto);
    return () => window.removeEventListener('wb-goto-node', onGoto);
  }, [tree.nodes, loadAssets, loadTree]);

  // 全局搜索（Ctrl+K）跳到某台机器：按名字匹配节点 → 展开 → 找到资产 → 直接登录
  useEffect(() => {
    const onFocus = (e: Event) => {
      const d = (e as CustomEvent).detail || {}
      const env = String(d.env || '')
      const assetName = String(d.asset || '')
      const pick = () => {
        const node = tree.nodes.find((n) => n.name === env) || tree.nodes.find((n) => env && n.name.includes(env))
        if (!node) return
        setOpenId(node.id)
        void loadAssets(node.id).then(() => {
          // assetList 是异步 state，这里直接从刚拿到的屏幕数据里找不到，退回 300ms 后再匹配
          window.setTimeout(() => {
            const hit = (window as any).__WB_LAST_ASSETS__ as SshAsset[] | undefined
            const target = (hit || []).find((a) => a.name.includes(assetName)) || (hit || []).find((a) => String(d.ip) && a.address === d.ip)
            if (target) void loginAsset(target)
          }, 300)
        })
      }
      if (tree.nodes.length === 0) { void loadTree().then(pick) } else pick()
    }
    window.addEventListener('wb-ssh-focus', onFocus)
    return () => window.removeEventListener('wb-ssh-focus', onFocus)
  }, [tree.nodes, loadAssets, loadTree])

  // SSH 页常驻挂载（只是 hidden），藏起来时宽度是 0；第一次露出来再读树，别在后台动 pty
  useEffect(() => {
    const side = sideRef.current;
    if (!side) return;
    let started = false;
    const start = () => {
      if (started || side.clientWidth < 40) return;
      started = true;
      void loadTree();
    };
    start();
    const observer = new ResizeObserver(start);
    observer.observe(side);
    return () => observer.disconnect();
  }, [loadTree]);

  // 已连时长每秒走一格
  useEffect(() => {
    if (connectedAt === null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [connectedAt]);

  // 悬浮框带 @ssh 过来时，焦点由当前 tab 的终端自己接（SshTerm 里处理）
  useEffect(() => {
    if (ask) setNow(Date.now());
  }, [ask]);

  // ── 多会话：恢复上次的 tab、开新 tab、关 tab、⌘1~⌘5 切换 ──
  const persistTabs = (next: SshTab[], active: string) => {
    try {
      localStorage.setItem(TABS_KEY, JSON.stringify(next.map((t) => ({ id: t.id, name: t.name, address: t.address, assetId: t.assetId }))));
      localStorage.setItem(ACTIVE_KEY, active);
    } catch { /* 存不下不影响使用 */ }
  };

  const reportStatus = useCallback((sessionId: string, patch: Partial<SshTermStatus>) => {
    setStatusMap((prev) => {
      const base = prev[sessionId] ?? { phase: 'connecting' as SshPhase, error: '', cols: 0, rows: 0, connectedAt: null };
      const next = { ...base, ...patch };
      // connectedAt 只在「已连接」且还没记时写，断线后保留到下一次连接
      if (patch.phase === 'connected') next.connectedAt = base.connectedAt ?? Date.now();
      return { ...prev, [sessionId]: next };
    });
  }, []);

  const dragTabRef = useRef<string | null>(null);
  // 正在拖的 tab / 拖到的目标 tab：用来画指示
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const clearDrag = () => { dragTabRef.current = null; setDragId(null); setDragOverId(null); };
  const moveTab = useCallback((fromId: string, toId: string) => {
    setTabs((prev) => {
      const from = prev.findIndex((t) => t.id === fromId);
      const to = prev.findIndex((t) => t.id === toId);
      if (from < 0 || to < 0 || from === to) return prev;
      const next = prev.slice();
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      persistTabs(next, activeId);
      return next;
    });
  }, [activeId]);

  const closeTab = useCallback(async (sessionId: string) => {
    try {
      await fetch(api('/api/ssh/sessions/close'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
    } catch { /* host 关不掉就算了，前端先摘掉 */ }
    setTabs((prev) => {
      const next = prev.filter((t) => t.id !== sessionId);
      setActiveId((cur) => {
        if (cur !== sessionId) return cur;
        const fallback = next[next.length - 1]?.id || '';
        persistTabs(next, fallback);
        return fallback;
      });
      return next;
    });
    setStatusMap((prev) => {
      const { [sessionId]: _drop, ...rest } = prev;
      return rest;
    });
  }, []);

  const activateTab = useCallback((sessionId: string) => {
    setActiveId(sessionId);
    setTabs((prev) => {
      persistTabs(prev, sessionId);
      return prev;
    });
  }, []);

  // 打开一台服务器的会话：已开过就直接切过去，没开过就新建（最多 5 个）
  const loginAsset = useCallback(async (asset: SshAsset) => {
    setLastAsset(`${asset.name} · ${asset.address}`);
    const existing = tabs.find((t) => t.assetId === asset.id);
    if (existing) {
      activateTab(existing.id);
      return;
    }
    if (tabs.length >= tabLimit) {
      setAssetList((prev) => ({ ...prev, error: opsBusy > 0 ? `执行通道忙，新开连接上限临时降为 ${tabLimit} 个（已开的 ${tabs.length} 个不受影响），先关一个再开` : `最多同时开 ${tabLimit} 个连接，先关一个再开` }));
      return;
    }
    try {
      const res = await fetch(api('/api/ssh/sessions'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: asset.name, address: asset.address, assetId: asset.id }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; id?: string; reason?: string } | null;
      if (!res.ok || !data?.ok || !data.id) throw new Error(data?.reason || `HTTP ${res.status}`);
      const tab: SshTab = { id: data.id, name: asset.name, address: asset.address, assetId: asset.id };
      setTabs((prev) => {
        const next = [...prev, tab];
        persistTabs(next, tab.id);
        return next;
      });
      setActiveId(tab.id);
      // 新会话连上堡垒机菜单后：host 会把菜单带回节点树、拉资产列表、按地址匹配出行号再登录
      const loginRes = await fetch(api('/api/ssh/login'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: tab.id,
          nodeId: openId,
          assetId: asset.id,
          name: asset.name,
          address: asset.address,
        }),
      });
      const loginData = (await loginRes.json().catch(() => null)) as { ok?: boolean; reason?: string } | null;
      if (!loginRes.ok || !loginData?.ok) {
        setAssetList((prev) => ({ ...prev, error: loginData?.reason || `登录资产失败：HTTP ${loginRes.status}` }));
      }
    } catch (err) {
      setAssetList((prev) => ({ ...prev, error: `开新连接失败：${errorText(err)}` }));
    }
  }, [tabs, activateTab, openId, tabLimit, opsBusy]);

  // 页面加载：接回 host 里还活着的会话（切去聊天/刷新回来不丢）
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(api('/api/ssh/sessions'), { cache: 'no-store' });
        const data = (await res.json().catch(() => null)) as { ok?: boolean; sessions?: Array<{ id: string }> } | null;
        if (cancelled) return;
        const alive = new Set((data?.sessions || []).map((x) => x.id));
        let saved: SshTab[] = [];
        try {
          const raw = JSON.parse(localStorage.getItem(TABS_KEY) || '[]') as SshTab[];
          saved = Array.isArray(raw) ? raw.filter((t) => t && typeof t.id === 'string' && alive.has(t.id)) : [];
        } catch { saved = []; }
        if (saved.length) {
          setTabs(saved);
          const wanted = localStorage.getItem(ACTIVE_KEY) || '';
          setActiveId(saved.some((t) => t.id === wanted) ? wanted : saved[0].id);
        }
      } catch { /* 拿不到列表就当没有旧会话 */ }
    })();
    return () => { cancelled = true; };
  }, []);

  // ⌘1~⌘5 切 tab
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const view = sideRef.current?.closest('.view') as HTMLElement | null;
      if (!view || view.hidden) return;
      if (!(e.metaKey || e.ctrlKey)) return;
      const n = Number(e.key);
      // 切换按已存在的 tab 算（最多到 MAX_TABS），不受 busy 时的新开上限影响
      if (!Number.isInteger(n) || n < 1 || n > MAX_TABS) return;
      const tab = tabs[n - 1];
      if (!tab) return;
      e.preventDefault();
      activateTab(tab.id);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [tabs, activateTab, openId]);

  const setSideCollapsedStored = (next: boolean) => {
    setSideCollapsed(next);
    localStorage.setItem(SIDE_COLLAPSED_KEY, next ? '1' : '0');
  };

  const setOpsCollapsedStored = (next: boolean) => {
    setOpsCollapsed(next);
    localStorage.setItem(OPS_COLLAPSED_KEY, next ? '1' : '0');
  };

  // 5px 横向拖动条：往上拖抬高「乐遇操作」，同时给终端留住 30%
  const startOpsDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const stack = stackRef.current;
    if (!stack) return;
    const rect = stack.getBoundingClientRect();
    const previousCursor = document.body.style.cursor;
    const previousSelect = document.body.style.userSelect;
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    const move = (ev: PointerEvent) => {
      const pct = ((rect.bottom - ev.clientY) / rect.height) * 100;
      setOpsPct((() => {
        const next = Math.min(OPS_PCT_MAX, Math.max(OPS_PCT_MIN, pct));
        localStorage.setItem(OPS_PCT_KEY, String(Math.round(next)));
        return next;
      })());
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousSelect;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // AgentOps 右列时代的「—」是折叠成 28px 竖条；底部布局里改成折叠成标题条：
  // 捕获阶段拦下它自己的 onClick，别让它把自己渲染成竖条
  const onOpsClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    const icon = (event.target as HTMLElement).closest('.ops-icon');
    if (!icon || icon.getAttribute('aria-label') !== '折叠成竖条') return;
    event.preventDefault();
    event.stopPropagation();
    setOpsCollapsedStored(true);
  };

  const uptime = connectedAt === null ? '—' : formatUptime(now - connectedAt);

  return (
    <section className="page">
      <aside className={`ssh-side${sideCollapsed ? ' is-collapsed' : ''}`} ref={sideRef}>
        {sideCollapsed ? (
          <button type="button" className="ssh-side-bar" onClick={() => setSideCollapsedStored(false)} title="展开资产树">
            资产树
          </button>
        ) : (
          <>
        <div className="ssh-side-hd">
          <h2>连接状态</h2>
          <button type="button" className="ssh-side-collapse" onClick={() => setSideCollapsedStored(true)} title="收起资产树">
            ⏴
          </button>
        </div>
        <div className={`ssh-status ${statusOn ? 'on' : 'wait'}`}>
          <span className="ssh-dot" />
          <span>{statusLabel}</span>
        </div>
        {phase === 'reconnecting' && <div className="ssh-note" role="status">每 3 秒重新取票重连</div>}
        {opsBusy > 0 && (
          <div className="ssh-note warn" role="status">
            执行通道忙（{opsBusy} 个任务），新开连接上限临时降为 {tabLimit} 个
          </div>
        )}

        <div className="ssh-rows">
          <div className="ssh-row">
            <span className="k">最后错误</span>
            <span className={`v${error ? ' err' : ''}`} title={error || undefined}>
              {error || '—'}
            </span>
          </div>
          <div className="ssh-row">
            <span className="k">已连时长</span>
            <span className="v">{uptime}</span>
          </div>
          <div className="ssh-row">
            <span className="k">终端尺寸</span>
            <span className="v">
              {size.cols} × {size.rows}
            </span>
          </div>
        </div>

        <div className="ssh-tree">
          <div className="ssh-tree-hd">
            <span>资产树</span>
            <button type="button" className="ssh-ops-toggle" onClick={() => setOpsCollapsedStored(!opsCollapsed)}>
              乐遇操作
            </button>
            <button
              type="button"
              className="ssh-tree-refresh"
              onClick={() => void refreshAssets()}
              disabled={tree.loading}
            >
              {tree.loading ? '读取中…' : '刷新资产'}
            </button>
          </div>

          {findOpen && (
            <div className="ssh-find">
              <div className="ssh-find-row">
                <input
                  type="text"
                  value={findQ}
                  placeholder="搜节点名或节点号"
                  onChange={(e) => { setFindQ(e.target.value); setFindIdx(0); }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') { e.preventDefault(); jumpToHit(e.shiftKey ? findIdx - 1 : findIdx + 1); }
                    if (e.key === 'Escape') { e.preventDefault(); setFindOpen(false); setFindQ(''); }
                  }}
                  autoFocus
                />
                <button type="button" onClick={() => { setFindOpen(false); setFindQ(''); }} title="Esc">关</button>
              </div>
              <div className="ssh-find-foot">
                <span className="ssh-find-meta">
                  {findQ.trim() === ''
                    ? '⌘F 搜索 · ⌘G 定位'
                    : findHits.length === 0
                      ? '没有匹配'
                      : `${findIdx + 1}/${findHits.length} · g${findHits[(findIdx + findHits.length) % findHits.length]?.id ?? ''} ${findHits[(findIdx + findHits.length) % findHits.length]?.name ?? ''}`}
                </span>
                <button type="button" onClick={() => jumpToHit(findIdx + 1)} disabled={findHits.length === 0} title="⌘G">下一个 ⌘G</button>
              </div>
            </div>
          )}

          {tree.nodes.length === 0 && (
            <div className={`ssh-tree-note${tree.error ? ' err' : ''}`}>
              {tree.loading ? '正在读节点树…' : tree.error || '还没读到节点，点「刷新资产」重试'}
            </div>
          )}
          {tree.nodes.length === 0 && !tree.loading && tree.error !== '' && (
            <pre className="ssh-raw">{rawPreview(tree.raw)}</pre>
          )}
          {tree.nodes.length > 0 && tree.error !== '' && <div className="ssh-tree-note warn">{tree.error}</div>}

          {(() => {
            const guides = buildGuides(tree.nodes)
            // 当前展开节点的祖先链：用来把这条分支的导线画实
            const activePath = new Set<number>()
            if (openId != null) {
              let cur = tree.nodes.find((n) => n.id === openId)
              while (cur) {
                activePath.add(cur.id)
                cur = cur.parentId != null ? tree.nodes.find((n) => n.id === cur!.parentId) : undefined
              }
            }
            return tree.nodes.map((node, i) => {
              const open = openId === node.id
              const g = guides[i]
              const onPath = activePath.has(node.id)
              return (
                <div key={node.id} className="ssh-node-wrap">
                  <button
                    type="button"
                    className={`ssh-node${open ? ' on' : ''}${onPath ? ' path' : ''}`}
                    data-node-id={node.id}
                    title={`${node.name}（${node.count} 台） · g${node.id}`}
                    onClick={() => toggleNode(node)}
                  >
                    {g.ancestorHasNext.map((has, level) => (
                      <span key={`g${level}`} className={`ssh-gl${onPath ? ' strong' : ''}`}>{has ? '│' : ' '}</span>
                    ))}
                    <span className={`ssh-gl${onPath ? ' strong' : ''}`}>{g.isLast ? '└─' : '├─'}</span>
                    <span className="ssh-chev">{open ? '▾' : '▸'}</span>
                    <span className="nm">{node.name}</span>
                    <span className="ct">({node.count})</span>
                  </button>
                  <button
                    type="button"
                    className={`ssh-node-add${favIds.has(node.id) ? ' on' : ''}`}
                    title={favIds.has(node.id) ? '已收藏到顶部快捷（点击取消）' : '收藏到顶部快捷'}
                    aria-label={favIds.has(node.id) ? `取消收藏节点 ${node.name}` : `收藏节点 ${node.name} 到顶部快捷`}
                    aria-pressed={favIds.has(node.id)}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleShortcut({ id: node.id, name: node.name });
                    }}
                  >
                    <span aria-hidden="true">{favIds.has(node.id) ? '★' : '＋'}</span>
                  </button>

                  {open && (
                    <div className="ssh-assets">
                      {assetList.loading && <div className="ssh-assets-note">读取资产…</div>}
                      {!assetList.loading && assetList.error !== '' && (
                        <div className="ssh-assets-note err">{assetList.error}</div>
                      )}
                      {!assetList.loading && assetList.error === '' && assetList.rows.length === 0 && (
                        <div className="ssh-assets-note">这个节点下没有资产</div>
                      )}
                      {assetList.rows.map((asset, k) => {
                        const lastAsset = k === assetList.rows.length - 1
                        return (
                          <button
                            key={asset.id}
                            type="button"
                            className="ssh-asset"
                            title={`${asset.name}${asset.address && asset.address !== asset.name ? ` · ${asset.address}` : ''}`}
                            onClick={() => void loginAsset(asset)}
                          >
                            {g.ancestorHasNext.map((has, level) => (
                              <span key={`ag${level}`} className="ssh-gl strong">{has ? '│' : ' '}</span>
                            ))}
                            <span className="ssh-gl strong">{g.isLast ? '  ' : '│ '}</span>
                            <span className="ssh-gl strong">{lastAsset ? '└─' : '├─'}</span>
                            <span className="ssh-bul">·</span>
                            <span className="nm">{asset.name}</span>
                            {asset.address && asset.address !== asset.name && (
                              <span className="ad"> · {asset.address}</span>
                            )}
                          </button>
                        )
                      })}
{!assetList.loading && assetList.error === '' && assetList.pages > 1 && (
                      <div className="ssh-pager">
                        <button
                          type="button"
                          disabled={assetList.page <= 1}
                          onClick={() => void loadAssets(node.id, 'b')}
                        >
                          上一页
                        </button>
                        <span>
                          {assetList.page}/{assetList.pages} · 共 {assetList.total}
                        </span>
                        <button
                          type="button"
                          disabled={assetList.page >= assetList.pages}
                          onClick={() => void loadAssets(node.id, 'n')}
                        >
                          下一页
                        </button>
                      </div>
                    )}
                    {!assetList.loading && assetList.error !== '' && assetList.rows.length === 0 && (
                      <pre className="ssh-raw">{rawPreview(assetList.raw)}</pre>
                    )}
                    </div>
                  )}
                </div>
              )
            })
          })()}
        </div>

        <div className="ssh-hints">
          <p className="ssh-hint">
            <kbd>g</kbd> 看节点树 · <kbd>g&lt;ID&gt;</kbd> 看主机
          </p>
          <p className="ssh-hint">点节点看主机，点主机直接登录</p>
        </div>
          </>
        )}
      </aside>

      <div className="ssh-main">
        <div className="ssh-stack" ref={stackRef}>
          {tabs.length > 0 && (
            <div className="ssh-tabs" role="tablist" aria-label="服务器会话">
              {tabs.map((tab, index) => {
                const st = statusMap[tab.id];
                const on = tab.id === activeId;
                return (
                  <div
                    key={tab.id}
                    data-tab-id={tab.id}
                    className={`ssh-tab${on ? ' on' : ''}${dragId === tab.id ? ' dragging' : ''}${dragOverId === tab.id && dragId !== tab.id ? ' drop-target' : ''}`}
                    draggable
                    onDragStart={(e) => {
                      dragTabRef.current = tab.id;
                      setDragId(tab.id);
                      e.dataTransfer.effectAllowed = 'move';
                      // Firefox 不 setData 不触发拖拽
                      e.dataTransfer.setData('text/plain', tab.id);
                    }}
                    onDragOver={(e) => { e.preventDefault(); if (dragOverId !== tab.id) setDragOverId(tab.id); }}
                    onDragLeave={() => { if (dragOverId === tab.id) setDragOverId(null); }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (dragTabRef.current) moveTab(dragTabRef.current, tab.id);
                      clearDrag();
                    }}
                    onDragEnd={clearDrag}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={on}
                      className="ssh-tab-main"
                      title={`${tab.name}${tab.address ? ` · ${tab.address}` : ''}（⌘${index + 1}）`}
                      onClick={() => activateTab(tab.id)}
                      onKeyDown={(e) => {
                        // 键盘重排：Alt/Option + ←/→ 左右移动（拖拽的替代入口）
                        if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
                        const target = tabs[index + (e.key === 'ArrowLeft' ? -1 : 1)];
                        if (!target) return;
                        e.preventDefault();
                        moveTab(tab.id, target.id);
                        // 焦点留在被移动的那个 tab 上（下一帧元素已换位）
                        window.requestAnimationFrame(() => {
                          document.querySelector<HTMLElement>(`.ssh-tab[data-tab-id="${tab.id}"] .ssh-tab-main`)?.focus();
                        });
                      }}
                    >
                      <span className={`ssh-tab-dot ${st?.phase === 'connected' ? 'on' : st?.phase === 'reconnecting' ? 'wait' : ''}`} />
                      <span className="nm">{tab.name}</span>
                    </button>
                    <button type="button" className="ssh-tab-close" title="关闭这个连接" onClick={() => void closeTab(tab.id)}>
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="ssh-terms">
            {tabs.length === 0 && (
              <div className="ssh-empty">
                <p>还没有服务器连接。</p>
                <p>在左边资产树里点一台服务器，就会在这里开一个连接；最多同时开 {tabLimit} 个{opsBusy > 0 ? '（执行通道忙，临时上限）' : ''}。</p>
              </div>
            )}
            {tabs.map((tab) => (
              <SshTerm
                key={tab.id}
                sessionId={tab.id}
                active={tab.id === activeId}
                onStatus={reportStatus}
              />
            ))}
          </div>

          {!opsCollapsed && (
            <div
              className="ssh-ops-resize"
              role="separator"
              aria-orientation="horizontal"
              title={`拖动调整乐遇操作高度（${OPS_PCT_MIN}%–${OPS_PCT_MAX}%）`}
              onPointerDown={startOpsDrag}
            />
          )}

          <div
            className={`ssh-ops-slot${opsCollapsed ? ' is-collapsed' : ''}`}
            style={opsCollapsed ? undefined : { height: `${opsPct}%` }}
            onClickCapture={onOpsClickCapture}
          >
            {opsCollapsed && (
              <button
                type="button"
                className="ssh-ops-bar"
                title="展开乐遇操作"
                onClick={() => setOpsCollapsedStored(false)}
              >
                <span className="lc-caret">▸</span>
                <span>乐遇操作</span>
              </button>
            )}
            <div className="ssh-ops-fit" hidden={opsCollapsed}>
              <AgentOps onClose={() => setOpsCollapsedStored(true)} />
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
