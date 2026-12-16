import { useEffect, useRef, useState } from 'react';
import { scrollBehaviorPref, useBackToTop } from '../useBackToTop';
import { Sender, Bubble } from '@ant-design/x';
import { DatabaseOutlined, TableOutlined, CloudServerOutlined, AppstoreOutlined } from '@ant-design/icons';
import Markdown from './Markdown';
import { Spin } from 'antd';
import { api } from '../api';
import CommandPalette from './CommandPalette';
import AtMenu from './AtMenu';
import MentionChips from './MentionChips';
import { LEVEL_NAME, MentionLabel } from './wbTypes';
import type { AtItem, Mention } from './wbTypes';

type Props = { onAsk: (text: string) => void; tab: 'db' | 'ssh' | 'release' | 'board' | 'history' };
type SshCtx = { connected?: boolean; asset?: string | null; node?: string | null };
type Msg = { role: string; text: string };
type Ctx = { connName: string; db: string; schema: string; table: string; level: number; scopeName: string };
/** 最近查过的表（DB 页会写 localStorage）→ 直接作为 @ 候选，让「@ + 方向键」立刻有东西可选 */
function recentTablesAsAt(): AtItem[] {
  try {
    const raw = JSON.parse(localStorage.getItem('wb.recentTables') || '[]')
    if (!Array.isArray(raw)) return []
    return raw
      .filter((x: any) => x && x.table)
      .slice(0, 8)
      .map((x: any) => ({
        kind: 'table' as const,
        name: String(x.table),
        full: [x.db, x.schema, x.table].filter(Boolean).join('.'),
        where: '最近查过',
      }))
  } catch {
    return []
  }
}

type SshPick = { nodes: AtItem[]; assets: AtItem[] };
// @ 菜单最多露 8 条，↑↓ 就在这 8 条里循环
const AT_MENU_MAX = 8;

/** 最近查过的表：DB 半边记在 wb.recentTables 里，最多 5 条 */
type RecentTable = { connId: string; db?: string; schema?: string; table?: string; name?: string };

function readRecentTables(): RecentTable[] {
  try {
    const list = JSON.parse(localStorage.getItem('wb.recentTables') || '[]');
    return Array.isArray(list) ? list.filter((t) => Boolean(t && t.connId && t.table)) : [];
  } catch { /* 坏数据就当没有 */ return []; }
}

/** 本地拼好的 SQL 交给 SQL 区（DB 半边的 wb-sql 约定） */
const emitSql = (sql: string) => window.dispatchEvent(new CustomEvent('wb-sql', { detail: sql }));

/** 回复里带的 dsh-ui 围栏在工作台里没用，直接去掉。 */
function stripUiFence(text: string) {
  return String(text || '')
    .replace(/```dsh-ui[\s\S]*?```/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export default function AskDock({ onAsk, tab }: Props) {
  const [value, setValue] = useState('');
  const [history, setHistory] = useState<Msg[]>([]);
  const [busy, setBusy] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [note, setNote] = useState('');
  const [ctx, setCtx] = useState<Ctx | null>(null);
  const [sshCtx, setSshCtx] = useState<SshCtx>({});
  const [suggest, setSuggest] = useState<{ kind: AtItem['kind']; items: AtItem[] } | null>(null);
  // @ 提示：可用对象（表）候选
  const [atOpen, setAtOpen] = useState(false);
  const [atWord, setAtWord] = useState('');
  const [atItems, setAtItems] = useState<AtItem[]>([]);
  const [atIndex, setAtIndex] = useState(0);
  const [mentions, setMentions] = useState<Mention[]>([]);
  const [sqlBox, setSqlBox] = useState('');
  const [copied, setCopied] = useState(false);
  const [sqlOpen, setSqlOpen] = useState(false);
  const sqlRef = useRef<HTMLDivElement>(null);
  const [savedTip, setSavedTip] = useState('');
  const [querying, setQuerying] = useState(false);
  const [queryOut, setQueryOut] = useState<{ columns: string[]; rows: string[][]; rowCount: number; ms: number; truncated?: boolean } | null>(null);
  const [queryErr, setQueryErr] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [sqlHistory, setSqlHistory] = useState<{ at: string; conn: string; table: string; sql: string }[]>([]);
  // 完成判定用 seq：记下「发送前」最后一条助手消息的序号，只有 seq 变大才算新回复。
  // （旧逻辑拿「最后一条助手文本 != 空串」判，上一条回复会被误当成新回复）
  const baselineSeqRef = useRef(-1);
  const pendingConnRef = useRef('');
  // busy 是 state，连点两下时回调里可能还是旧值 → 用 ref 同步挡第二次投递
  const busyRef = useRef(false);
  // 卸载后 /api/ask 的 .then 仍可能回来，用它挡住「卸载后又起 timer」
  const aliveRef = useRef(true);
  // 等回复的两个计时器：2s 轮询 + 1s 秒表；必须四个时机统一清（回复/超时/重发/卸载），
  // 否则旧 timer 会活到下一轮，把秒数改成上一轮的累计值（2026-12-03「112s」bug）
  const replyPollRef = useRef<number | null>(null);
  const elapsedTickRef = useRef<number | null>(null);
  const waitStartRef = useRef(0);
  const clearWaitTimers = () => {
    if (replyPollRef.current !== null) { window.clearInterval(replyPollRef.current); replyPollRef.current = null; }
    if (elapsedTickRef.current !== null) { window.clearInterval(elapsedTickRef.current); elapsedTickRef.current = null; }
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const backTop = useBackToTop(scrollRef);
  const senderRef = useRef<any>(null);

  // 只负责刷新历史列表；「是否答完」由 send() 里的回复轮询按 seq 判定
  const pull = async () => {
    try {
      const conn = (window as any).__WB_CONN__ || 'default';
      const r = await fetch(api(`/api/history?conn=${encodeURIComponent(conn)}`)).then((x) => x.json());
      const items = (r?.items || []).filter((m: any) => m && m.text);
      if (items.length) setHistory(items);
    } catch { /* 下一轮再试 */ }
  };

  // 跟着左侧选择走：显示「当前在看哪条连接的哪个库」
  useEffect(() => {
    const timer = window.setInterval(() => {
      const c = (window as any).__WB_CTX__ || null;
      setCtx((prev) => (JSON.stringify(prev) === JSON.stringify(c) ? prev : c));
      const s = (window as any).__WB_SUGGEST__ || null;
      setSuggest((prev) => (JSON.stringify(prev) === JSON.stringify(s) ? prev : s));
    }, 500);
  

  return () => window.clearInterval(timer);
  }, []);

  // 卸载时清掉等回复的计时器，并标记已卸载（挡住 .then 里再起 timer）
  useEffect(() => () => { aliveRef.current = false; clearWaitTimers(); }, []);

  // 打开面板先拉一次；之后每 3 秒看有没有新回复
  useEffect(() => {
    pull();
    const timer = window.setInterval(() => {
      pull();
      const conn = (window as any).__WB_CONN__ || 'default';
      fetch(api(`/api/reply?conn=${encodeURIComponent(conn)}`)).catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, []);

  // 贴着底部：回答里的 markdown 表格是渲染完才撑高的，先挂一帧、再挂 ResizeObserver 补一次，
  // 不然大段回答会落在可视区外面（看起来就像「没回复」）。
  const stickRef = useRef(true);
  const scrollBehavior = scrollBehaviorPref;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const stick = () => { if (stickRef.current) el.scrollTo({ top: el.scrollHeight, behavior: scrollBehavior() }); };
    stick();
    const raf = requestAnimationFrame(stick);
    const later = window.setTimeout(stick, 300);
    const ro = new ResizeObserver(stick);
    ro.observe(el);
    if (el.lastElementChild) ro.observe(el.lastElementChild);
    // SQL 面板是在回答之后才插进来的，得盯着子节点变化再贴一次底
    const mo = new MutationObserver(() => {
      stick();
      if (el.lastElementChild) ro.observe(el.lastElementChild);
    });
    mo.observe(el, { childList: true });
    return () => { cancelAnimationFrame(raf); window.clearTimeout(later); ro.disconnect(); mo.disconnect(); };
  }, [history.length, busy]);

  // 输入 @ 时，去找可用的表
  const handleChange = (next: string) => {
    setValue(next);
    const m = /@([^\s@]*)$/.exec(next);
    if (m) {
      setAtOpen(true);
      setAtWord(m[1]);
    } else {
      setAtOpen(false);
    }
  };

  // 高亮项自动滚到可视区（下半区矮时菜单只露几条，↑↓ 走到看不见的行会失去方向感）
  useEffect(() => {
    if (!atOpen) return;
    const rows = document.querySelectorAll('.atmenu .row');
    (rows[atIndex] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
  }, [atIndex, atOpen]); // atRowIntoView

  // @ 候选改成「搜索式」：输入什么就搜什么（全库表名 / 服务器页的机器+节点），
  // 不再要求"先走到那一层"——这正是不动"当前在看"的关键。
  const [atPool, setAtPool] = useState<AtItem[]>([]);
  useEffect(() => {
    if (!atOpen) { setAtItems([]); setAtPool([]); return; }
    const q = atWord.trim();
    if (tab === 'ssh') {
      const pick = sshPickPool();
      const low = q.toLowerCase();
      setAtPool(pick.filter((it) => !low || it.name.toLowerCase().includes(low)).slice(0, 60));
      return;
    }
    if (!q) {
      // 空查询 = 老行为兜底：列当前那层的下一层，保证「@一按、方向键就能选」；
      // 没有上下文时再补最近查过的表。
      const layerPool = (suggest?.items || []) as AtItem[];
      const recent = recentTablesAsAt();
      const merged: AtItem[] = [];
      const seen = new Set<string>();
      for (const it of [...layerPool, ...recent]) {
        const k = `${it.kind}:${it.full}`;
        if (seen.has(k)) continue;
        seen.add(k);
        merged.push(it);
      }
      setAtPool(merged);
      return;
    }
    let alive = true;
    const timer = window.setTimeout(() => {
      fetch(api(`/api/search?q=${encodeURIComponent(q)}`))
        .then((r) => r.json())
        .then((d) => {
          if (!alive) return;
          const items: AtItem[] = (d?.items || [])
            .filter((x: any) => x.kind === 'table')
            .map((x: any) => ({
              kind: 'table' as const,
              name: x.name,
              full: `${x.sub ? `${x.sub}.` : ''}${x.name}`,
              where: x.sub || '',
            }));
          setAtPool(items.slice(0, 60));
        })
        .catch(() => { if (alive) setAtPool([]); });
    }, 160);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [atWord, atOpen, tab]);

  useEffect(() => {
    if (!atOpen) { setAtItems([]); return; }
    const low = atWord.trim().toLowerCase();
    setAtItems(atPool.filter((it) => !low || it.name.toLowerCase().includes(low) || it.full.toLowerCase().includes(low)).slice(0, 40));
    setAtIndex(0);
  }, [atPool, atWord, atOpen]);

  /** 服务器页的 @ 池：先列机器（当前节点下），再列节点；全部来自 SSH 页发布的数据，不打接口 */
  const sshPickPool = (): AtItem[] => {
    const pick = ((window as any).__WB_SSH_PICK__ || { nodes: [], assets: [] }) as SshPick;
    return [...(pick.assets || []), ...(pick.nodes || [])];
  };

  // 把选中的表塞进输入框
  const insertAt = (it: AtItem) => {
    setMentions((list) => (list.some((m) => m.kind === it.kind && m.full === it.full) ? list : [...list, { kind: it.kind, full: it.full, name: it.name }]));
    setValue((v) => v.replace(/@([^\s@]*)$/, ''));
    setAtOpen(false);
    // 选完把焦点还给输入框、光标放到末尾，能接着打字
    window.requestAnimationFrame(() => senderRef.current?.focus({ cursor: 'end' }));
  };

  useEffect(() => {
    if (tab !== 'ssh') return;
    const tick = () => setSshCtx(((window as any).__WB_SSH_CTX__ || {}) as SshCtx);
    tick();
    const timer = window.setInterval(tick, 2000);
    return () => window.clearInterval(timer);
  }, [tab]);

  /** 服务器页发布的上下文（连没连上、当前点过哪台资产、在哪个节点下） */
  const readSshCtx = (): SshCtx => ((window as any).__WB_SSH_CTX__ || {}) as SshCtx;

  /** 按当前页决定这次问的是谁：数据库页带表，服务器页带机器，看板只说明在看板 */
  const contextLine = () => {
    if (tab === 'ssh') {
      const s = readSshCtx();
      const what = s.asset ? `机器 ${s.asset}` : s.connected ? '已连接的堡垒机会话' : '还没连上堡垒机';
      const node = s.node ? `，节点 ${s.node}` : '';
      return `（当前在看：服务器 · ${what}${node}）`;
    }
    if (tab === 'board') return '（当前在看：看板）';
    if (tab === 'history') return '（当前在看：历史记录）';
    const c = (window as any).__WB_CTX__ as Ctx | null;
    return c ? `（当前在看：${LEVEL_NAME[c.level] || '对象'} ${c.scopeName || c.connName}，连接 ${c.connName}）` : '';
  };

  const withContext = (text: string) => {
    const where = contextLine();
    const refs = mentions.length
      ? mentions.map((m) => `（${MentionLabel[m.kind]}：${m.full}）`).join('')
      : '';
    return [text, where, refs].filter(Boolean).join('\n\n');
  };

  // 左侧的 SQL 模板按钮发过来就填进 SQL 区
  useEffect(() => {
    const onSql = (e: Event) => {
      const sql = String((e as CustomEvent).detail || '');
      if (sql) {
        setSqlBox(sql);
        window.setTimeout(() => sqlRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 60);
      }
    };
    window.addEventListener('wb-sql', onSql);
    return () => window.removeEventListener('wb-sql', onSql);
  }, []);

  const loadSqlHistory = () => {
    fetch(api('/api/sql-log')).then((r) => r.json())
      .then((d) => setSqlHistory(d.items || [])).catch(() => {});
  };

  const saveSql = () => {
    if (!sqlBox) return;
    const c = (window as any).__WB_CTX__;
    fetch(api('/api/sql-log'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sql: sqlBox, conn: c?.connName || '', table: c?.table || '' }),
    }).then(() => { setSavedTip('已存'); setTimeout(() => setSavedTip(''), 1200); loadSqlHistory(); }).catch(() => {});
  };

  // 执行 SQL：只走 host 的只读闸（select/with/explain/show），结果在下面出表
  const runSql = async () => {
    const sql = sqlBox.trim();
    if (!sql || querying) return;
    const c = (window as any).__WB_CTX__ || null;
    const connId = (window as any).__WB_CONN__ || '';
    setQuerying(true); setQueryErr(''); setQueryOut(null);
    try {
      const r = await fetch(api('/api/db/query'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ connectionId: connId, database: c?.db || '', sql, maxRows: 200 }),
      }).then((x) => x.json());
      if (!r?.ok) { setQueryErr(r?.reason || '执行失败'); return; }
      setQueryOut({ columns: r.columns || [], rows: r.rows || [], rowCount: r.rowCount ?? (r.rows || []).length, ms: r.ms ?? 0, truncated: !!r.truncated });
      // 结果在消息流底部，出结果后滚过去，免得「点了执行没反应」
      window.setTimeout(() => {
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }, 60);
    } catch (err: any) {
      setQueryErr(`执行失败：${String(err?.message || err)}`);
    } finally {
      setQuerying(false);
    }
  };

  const send = async (text: string) => {
    // 候选还开着、回车是「选」不是「发」；过滤到 0 条时菜单其实没露出来，照常发
    if (atOpen && atItems.length > 0) return;
    setAtOpen(false);
    const t = String(text || '').trim();
    if (!t || busy || busyRef.current) return;
    busyRef.current = true;
    onAsk(t);
    setValue('');
    setBusy(true);
    setElapsed(0);
    clearWaitTimers();
    // 连接在发送时固定下来：等回复期间用户可能切到别的连接，不能跟着变
    const connId = (window as any).__WB_CONN__ || 'default';
    pendingConnRef.current = connId;
    const replyUrl = api(`/api/reply?conn=${encodeURIComponent(connId)}`);
    // 先记「发送前」的 seq 作基线
    const baseline = await fetch(replyUrl).then((x) => x.json()).catch(() => null);
    if (!aliveRef.current) return;
    baselineSeqRef.current = typeof baseline?.seq === 'number' ? baseline.seq : -1;
    fetch(api('/api/ask'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: withContext(t), connectionId: connId }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (!aliveRef.current) return;
        if (!d?.ok) {
          clearWaitTimers();
          setNote(`没发出去：${d?.reason || '未知'}`);
          busyRef.current = false;
          setBusy(false);
          return;
        }
        clearWaitTimers();
        waitStartRef.current = Date.now();
        setElapsed(0);
        // 秒表 1 秒一跳（显示顺）
        elapsedTickRef.current = window.setInterval(() => {
          setElapsed(Math.floor((Date.now() - waitStartRef.current) / 1000));
        }, 1000);
        // 轮询回复 2 秒一次：只有 seq 超过基线才算新回复
        replyPollRef.current = window.setInterval(async () => {
          const r = await fetch(replyUrl).then((x) => x.json()).catch(() => null);
          if (!aliveRef.current) return;
          if (r?.ok && typeof r.seq === 'number' && r.seq > baselineSeqRef.current) {
            await pull();
            clearWaitTimers();
            busyRef.current = false;
            setElapsed(0);
            setBusy(false);
            return;
          }
          if (Date.now() - waitStartRef.current > 300_000) {
            clearWaitTimers();
            busyRef.current = false;
            setBusy(false);
            setNote('还没回（等了 5 分钟），可能还在跑；有回会自动出现在这里');
          }
        }, 2000);
      })
      .catch((e) => {
        if (!aliveRef.current) return;
        clearWaitTimers();
        setNote(`投递失败：${String(e.message || e)}`);
        busyRef.current = false;
        setBusy(false);
      });
  };

  // 空态里的常用 SQL：照 DB 半边的模板本地拼，点完走 wb-sql
  const runQuickSql = (kind: 'count' | 'top20' | 'recent') => {
    const c = (window as any).__WB_CTX__ as Ctx | null;
    if (!c || c.level !== 3 || !c.table) return;
    const t = c.schema ? `${c.schema}.${c.table}` : c.table;
    if (kind === 'count') { emitSql(`select count(*) as cnt from ${t};`); return; }
    if (kind === 'top20') { emitSql(`select * from ${t} limit 20;`); return; }
    // 倒序要列名：读 DB 半边攒下的字段缓存；拿不到时间列就按 create_date 猜，并在 SQL 里说明
    const guess = `-- 没读到时间列，create_date 是猜的，按实际字段改\nselect * from ${t} order by create_date desc limit 20;`;
    const connId = (window as any).__WB_CONN__ || '';
    const key = `${c.db}.${c.schema}.${c.table}`;
    fetch(api(`/api/columns?id=${encodeURIComponent(connId)}&key=${encodeURIComponent(key)}`))
      .then((r) => r.json())
      .then((d) => {
        const cols: { name: string }[] = d?.columns || [];
        const col = cols.find((x) => /update_time|updated_at|update_date/i.test(x.name))?.name
          || cols.find((x) => /create_time|created_at|create_date/i.test(x.name))?.name;
        emitSql(col ? `select * from ${t} order by ${col} desc limit 20;` : guess);
      })
      .catch(() => emitSql(guess));
  };

  const items = history.map((m, i) => ({
    key: String(i),
    role: m.role === 'user' ? 'user' : 'assistant',
    content:
      m.role === 'user'
        ? m.text
        : <Markdown text={stripUiFence(m.text)} />,
    placement: m.role === 'user' ? 'end' : 'start',
    variant: m.role === 'user' ? 'filled' : 'outlined',
  }));

  // 空态只在「没有消息 + 没有 SQL 面板 + 没开 @ 菜单」时露出来：菜单一开就让它占地方
  const emptyState = history.length === 0 && !sqlBox && !atOpen && !busy;
  const recentTables = emptyState ? readRecentTables() : [];
  const canQuickSql = tab === 'db' && ctx?.level === 3 && Boolean(ctx.table);

  // @ 菜单的键盘：直接挂原生 keydown（capture），不依赖 Sender 的 onKeyDown（实测不生效）。
  // ↑↓ 走、Tab/Enter 选、Esc 关并清掉半截 @词；只在高亮项存在时拦截，避免抢正常输入。
  const dockRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!atOpen) return;
    const host = dockRef.current?.querySelector('textarea');
    if (!host) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return; // 输入法选词时别抢
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        setAtOpen(false);
        setValue((v) => v.replace(/@[^\s@]*$/, ''));
        return;
      }
      const count = Math.min(AT_MENU_MAX, atItems.length);
      if (!count) return;
      if (e.key === 'Tab') {
        e.preventDefault(); e.stopPropagation();
        if (atItems[atIndex]) insertAt(atItems[atIndex]);
      } else if (e.key === 'ArrowDown') {
        e.preventDefault(); e.stopPropagation();
        setAtIndex((i) => (i + 1) % count);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault(); e.stopPropagation();
        setAtIndex((i) => (i - 1 + count) % count);
      } else if (e.key === 'Enter') {
        e.preventDefault(); e.stopPropagation();
        if (atItems[atIndex]) insertAt(atItems[atIndex]);
      }
    };
    host.addEventListener('keydown', onKey, true);
    return () => host.removeEventListener('keydown', onKey, true);
  }, [atOpen, atItems, atIndex]);

  return (
    <section className="composer" ref={dockRef}>
      <div
        className={`stream${items.length || busy || note || sqlBox ? ' has-items' : ''}`}
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          backTop.onScroll(e);
        }}
      >
        {note && <div className="stream-note" role="status">{note}</div>}
        <Bubble.List items={items as any} />
        {busy && (
          <div className="thinking">
            <Spin size="small" />
            <span>正在查…{elapsed > 2 ? ` ${elapsed}s` : ''}</span>
          </div>
        )}
        {sqlBox && (
          <div className={`sqlpanel${sqlOpen ? " expanded" : ""}`} ref={sqlRef}>
            <div className="hd">
              <span>SQL</span>
              <span className="acts">
                <button className="copy run" onClick={runSql} disabled={querying}>{querying ? '执行中…' : '执行'}</button>
                <button className="copy" aria-live="polite" onClick={() => {
                  navigator.clipboard?.writeText(sqlBox).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1200);
                  }).catch(() => {});
                }}>{copied ? '已复制' : '复制'}</button>
                <button className="copy" onClick={saveSql} aria-live="polite">{savedTip || '存一条'}</button>
                <button className="copy" onClick={() => setSqlOpen((v) => !v)}>{sqlOpen ? '收起' : '展开'}</button>
                <button className="copy" onClick={() => { loadSqlHistory(); setShowHistory((v) => !v); }}>
                  {showHistory ? '收起' : '历史'}
                </button>
              </span>
            </div>
            <pre>{sqlBox.split('\n').map((line, i) => (
              <div className="ln" key={i}><span className="no">{i + 1}</span><span>{line || ' '}</span></div>
            ))}</pre>
            {showHistory && (
              <div className="sqlhist">
                {sqlHistory.length === 0 && <div className="empty">还没有存过</div>}
                {sqlHistory.map((h, i) => (
                  <button key={i} className="row" onClick={() => { setSqlBox(h.sql); setShowHistory(false); }}>
                    <span className="meta">{h.table || '—'} · {h.at.slice(5, 16).replace('T', ' ')}</span>
                    <span className="txt">{h.sql.replace(/\s+/g, ' ').slice(0, 80)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {(queryOut || queryErr) && (
          <div className="queryout">
            <div className="hd" role="status">
              {queryErr ? '执行失败' : `结果 · ${queryOut!.rowCount} 行 · ${queryOut!.ms}ms${queryOut!.truncated ? ' · 已截断' : ''}`}
            </div>
            {queryErr && <div className="err">{queryErr}</div>}
            {queryOut && queryOut.rows.length === 0 && <div className="err">0 行</div>}
            {queryOut && queryOut.rows.length > 0 && (
              <div className="tbl">
                <table>
                  <thead>
                    <tr>{queryOut.columns.map((c, i) => <th key={i}>{c}</th>)}</tr>
                  </thead>
                  <tbody>
                    {queryOut.rows.map((row, i) => (
                      <tr key={i}>{queryOut.columns.map((_, j) => <td key={j} title={String(row[j] ?? '')}>{String(row[j] ?? '')}</td>)}</tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      {backTop.showTop && (
        <button
          type="button"
          className="back-to-top"
          title="回到顶部"
          aria-label="回到顶部"
          onClick={backTop.scrollToTop}
        >
          ↑
        </button>
      )}

      <CommandPalette />
      <div className="cbar">
        <div className="ctxbar">
          {tab === 'db' ? (
            <>
              <span className="item">
                <DatabaseOutlined />
                {ctx?.connName || '未选连接'}
              </span>
              {ctx?.db && (
                <>
                  <span className="sep">·</span>
                  <span className="item">{ctx.schema ? `${ctx.db}.${ctx.schema}` : ctx.db}</span>
                </>
              )}
              {ctx?.table && (
                <>
                  <span className="sep">·</span>
                  <span className="item table"><TableOutlined />{ctx.table}</span>
                </>
              )}
            </>
          ) : tab === 'ssh' ? (
            <span className="item">
              <CloudServerOutlined />
              {sshCtx.asset || (sshCtx.connected ? '堡垒机 · 已连接' : '堡垒机 · 未连接')}
            </span>
          ) : (
            <span className="item"><AppstoreOutlined />看板</span>
          )}
        </div>
        <MentionChips
          mentions={mentions}
          onRemove={(m) => setMentions((list) => list.filter((x) => !(x.kind === m.kind && x.full === m.full)))}
        />
        {emptyState && (
          <div className="askempty">
            {recentTables.length > 0 && (
              <div className="row">
                <span className="hd">最近查过</span>
                <div className="tags">
                  {recentTables.slice(0, 3).map((t) => {
                    const path = [t.db, t.schema, t.table].filter(Boolean).join('.');
                    return (
                      <button
                        key={`${t.connId}:${path}`}
                        className="tag"
                        title={`${path}（${t.connId}）`}
                        onClick={() => window.dispatchEvent(new CustomEvent('wb-pick-table', {
                          detail: { connId: t.connId, db: t.db, schema: t.schema, table: t.table },
                        }))}
                      >
                        <TableOutlined /><span className="nm">{t.name || path}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div className="row">
              <span className="hd">常用 SQL</span>
              <div className="tags">
                <button className="tag" disabled={!canQuickSql} onClick={() => runQuickSql('count')}>行数</button>
                <button className="tag" disabled={!canQuickSql} onClick={() => runQuickSql('top20')}>前 20 行</button>
                <button className="tag" disabled={!canQuickSql} onClick={() => runQuickSql('recent')}>按时间倒序</button>
              </div>
              {!canQuickSql && <span className="hint">先选一张表</span>}
            </div>
          </div>
        )}
        <AtMenu
          items={atOpen ? atItems : []}
          index={atIndex}
          max={AT_MENU_MAX}
          tab={tab}
          title={tab === 'ssh'
            ? '机器 · 节点'
            : suggest
              ? `下一层 · ${LEVEL_NAME[suggest.kind === 'db' ? 1 : suggest.kind === 'schema' ? 2 : 3]}`
              : '可用对象'}
          onHover={setAtIndex}
          onPick={insertAt}
        />

        <Sender
          ref={senderRef}
          value={value}
          onChange={(v) => handleChange(String(v))}
          onSubmit={(v) => send(v as string)}
          placeholder="问一句；输入 @ 可以挑表"
          loading={busy}
          autoSize={{ minRows: 1, maxRows: 5 }}
        />
      </div>
    </section>
  );
}
