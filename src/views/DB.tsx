import { useEffect, useMemo, useRef, useState } from 'react';
import { Tree, Table, Input, Empty, Checkbox } from 'antd';
import { api } from '../api';

export type DbAsk = {
  key: number;
  text: string;
  target: { connectionId?: string; db?: string; schema?: string; table?: string } | null;
};

type RealConn = { id: string; name: string; dbType: string; host: string; port: number | string; database: string; group?: string; groupOrder?: number; archived?: boolean };
type SchemaNode = { name: string; tableCount?: number; tables?: string[] };
type DbNode = { name: string; tableCount?: number; schemas?: SchemaNode[] };
type IndexConn = RealConn & { ok?: boolean; error?: string | null; databases?: { name: string; tableCount: number }[] };
type ConnDetail = { id: string; databases: DbNode[] };
type Column = { name: string; type: string; nullable?: boolean; comment?: string };

/** 选中可以停在任意一层：连接 / 库 / schema / 表 */
type SearchHit = { connId: string; db: string; schema: string; table: string; full: string }

/** /api/search 里表命中是 {kind,name,sub,goto}，老接口是 {connId,full}——两种都收成统一形状 */
function normalizeHits(raw: unknown): SearchHit[] {
  const list = Array.isArray(raw) ? raw : []
  return list
    .filter((x: any) => x && (x.kind === 'table' || x.full || x.table))
    .map((x: any) => {
      const g = x.goto || {}
      const connId = String(g.connId || x.connId || '')
      const db = String(g.db || x.db || '')
      const schema = String(g.schema || x.schema || '')
      const table = String(g.table || x.table || x.name || '')
      return { connId, db, schema, table, full: x.full || [db, schema, table].filter(Boolean).join('.') }
    })
    .filter((h) => h.table)
}

type Pick = { connId: string; db?: string; schema?: string; table?: string };
const LEVEL = { conn: 0, db: 1, schema: 2, table: 3 } as const;
const levelOf = (p: Pick | null) => (!p ? -1 : p.table ? LEVEL.table : p.schema ? LEVEL.schema : p.db ? LEVEL.db : LEVEL.conn);

type Props = { ask: DbAsk | null };

export default function DB({ ask }: Props) {
  const [conns, setConns] = useState<RealConn[]>([]);
  const [index, setIndex] = useState<Record<string, IndexConn>>({});
  const [detail, setDetail] = useState<Record<string, ConnDetail>>({});
  const [filter, setFilter] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [pick, setPick] = useState<Pick | null>(null);
  const [columns, setColumns] = useState<Column[]>([]);
  const [colNote, setColNote] = useState('');
  const [colsLoading, setColsLoading] = useState(false);
  const [tableY, setTableY] = useState(320);
  const colsRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  // 用 ref 存游标：连按方向键时 state 会读到旧值，键盘会「走一步就不动了」
  const cursorRef = useRef(0);
  const treeBoxRef = useRef<HTMLDivElement>(null);

  /** 树里能按上下键走、回车进去、左右展开收起（antd 自带的键盘导航在我们这套受控树里没生效） */
  const onTreeKey = (e: React.KeyboardEvent) => {
    const box = treeBoxRef.current;
    if (!box) return;
    const nodes = [...box.querySelectorAll('.ant-tree-treenode')] as HTMLElement[];
    if (!nodes.length) return;
    const move = (delta: number) => {
      const next = Math.max(0, Math.min(nodes.length - 1, cursorRef.current + delta));
      cursorRef.current = next;
      nodes.forEach((n, i) => n.classList.toggle('kb-cursor', i === next));
      nodes[next].scrollIntoView({ block: 'nearest' });
    };
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      (nodes[cursorRef.current]?.querySelector('.ant-tree-node-content-wrapper') as HTMLElement | null)?.click();
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const sw = nodes[cursorRef.current]?.querySelector('.ant-tree-switcher') as HTMLElement | null;
      const opened = nodes[cursorRef.current]?.classList.contains('ant-tree-treenode-switcher-open');
      if (e.key === 'ArrowRight' && !opened) sw?.click();
      if (e.key === 'ArrowLeft' && opened) sw?.click();
    }
  };
  const loading = useRef<Set<string>>(new Set());

  const level = levelOf(pick);
  const conn = conns.find((c) => c.id === pick?.connId) || null;
  const connName = conn?.name || '';

  useEffect(() => {
    fetch(api('/api/db')).then((r) => r.json()).then((d) => setConns(d.connections ?? [])).catch(() => {});
    fetch(api('/api/schema')).then((r) => r.json()).then((d) => {
      const map: Record<string, IndexConn> = {};
      for (const c of d.connections ?? []) map[c.id] = c;
      setIndex(map);
    }).catch(() => {});
  }, []);

  // 从对话里带回来的引用：能带到哪层就停在哪层
  useEffect(() => {
    const t = ask?.target;
    if (!t?.connectionId) return;
    // 没有库名时停在 schema 层，免得拿 undefined 当库名去查字段
    setPick({
      connId: t.connectionId,
      db: t.db || undefined,
      schema: t.schema || undefined,
      table: t.db && t.table ? t.table : undefined,
    });
  }, [ask]);

  // 离开时记住「上次在哪儿」；下次打开先把它恢复出来
  useEffect(() => {
    if (!pick) return;
    localStorage.setItem('wb.lastPath', JSON.stringify(pick));
  }, [pick]);

  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current || conns.length === 0) return;
    restoredRef.current = true;
    let saved: Pick | null = null;
    try { saved = JSON.parse(localStorage.getItem('wb.lastPath') || 'null'); } catch { /* 坏数据就当没有 */ }
    if (!saved?.connId) return;
    const hit = conns.find((c) => c.id === saved!.connId);
    if (!hit) return;
    setPick(saved);
    fetch(api(`/api/schema/one?id=${encodeURIComponent(saved.connId)}`))
      .then((r) => r.json())
      .then((d) => {
        setDetail((prev) => ({ ...prev, [saved!.connId]: d }));
        setExpanded(expandKeysFor(saved!, hit.group));
      })
      .catch(() => {});
  }, [conns]);

  // 把树展开到选中那层的父链
  const expandKeysFor = (p: Pick, group?: string) => {
    const keys: string[] = [`c:${p.connId}`];
    if (p.db) keys.push(`d:${p.connId}:${p.db}`);
    if (p.db && p.schema) keys.push(`s:${p.connId}:${p.db}:${p.schema}`);
    if (group) keys.unshift(`g:${group}`);
    return keys;
  };

  // 选中变化：同步给对话框的上下文，并按层决定要不要拉字段
  useEffect(() => {
    (window as any).__WB_CONN__ = pick?.connId || '';
    const scopeName = pick ? (pick.table || pick.schema || pick.db || connName) : '';
    (window as any).__WB_CTX__ = pick
      ? { connName, db: pick.db || '', schema: pick.schema || '', table: pick.table || '', level, scopeName }
      : null;
    (window as any).__WB_SELECTED__ = pick
      ? `${[pick.db, pick.schema, pick.table].filter(Boolean).join('.')}${connName ? `（${connName}）` : ''}`
      : '';

    if (!pick || level !== LEVEL.table) { setColumns([]); setColNote(''); setColsLoading(false); return; }
    setColumns([]); setColNote(''); setColsLoading(true);
    const key = `${pick.db}.${pick.schema}.${pick.table}`;
    fetch(api(`/api/columns?id=${encodeURIComponent(pick.connId)}&key=${encodeURIComponent(key)}`))
      .then((r) => r.json())
      .then((d) => { setColumns(d.columns || []); setColNote(d.ok ? '' : (d.reason || '没读到字段')); })
      .catch(() => setColNote('没读到字段（请求失败）'))
      .finally(() => setColsLoading(false));
  }, [pick, connName, level]);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return conns.filter((c) => {
      if (c.archived && !showArchived) return false;
      if (!q) return true;
      return c.name.toLowerCase().includes(q) || c.host.includes(q) || c.dbType.includes(q);
    });
  }, [conns, filter, showArchived]);

  // 表级检索：关键字直接搜「库 / schema / 表」，命中扁平列在树上面
  const kw = filter.trim();
  const [hits, setHits] = useState<SearchHit[]>([]);
  useEffect(() => {
    if (!kw) { setHits([]); return; }
    const timer = window.setTimeout(() => {
      fetch(api(`/api/search?q=${encodeURIComponent(kw)}`))
        .then((r) => r.json())
        .then((d) => setHits(normalizeHits(d?.items)))
        .catch(() => setHits([]));
    }, 200);
    return () => window.clearTimeout(timer);
  }, [kw]);

  // 最近查过的表：给对话框的空态用（最多 5 条，去重）
  const pushRecent = (p: Pick) => {
    if (!p.table || !p.db || !p.schema) return;
    try {
      const prev: any[] = JSON.parse(localStorage.getItem('wb.recentTables') || '[]');
      const item = { connId: p.connId, db: p.db, schema: p.schema, table: p.table, name: p.table };
      const rest = Array.isArray(prev)
        ? prev.filter((x) => !(x && x.connId === item.connId && x.db === item.db && x.schema === item.schema && x.table === item.table))
        : [];
      localStorage.setItem('wb.recentTables', JSON.stringify([item, ...rest].slice(0, 5)));
    } catch { /* 坏数据就当没有 */ }
  };

  // 选中某一层（同时展开它的父链）
  const select = (next: Pick, opts?: { fromSearch?: boolean }) => {
    setPick(next);
    if (next.table) pushRecent(next);
    const c = conns.find((x) => x.id === next.connId);
    setExpanded((prev) => [...new Set([...prev, ...expandKeysFor(next, c?.group)])]);
    if (opts?.fromSearch) setFilter('');
  };

  // 对话框空态里点「最近查过的表」会派发这个事件
  useEffect(() => {
    const onPick = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (!d?.connId || !d.table) return;
      select({ connId: d.connId, db: d.db, schema: d.schema, table: d.table });
    };
    window.addEventListener('wb-pick-table', onPick);
    return () => window.removeEventListener('wb-pick-table', onPick);
  }, [conns]);

  const pickTable = (connId: string, db: string, schema: string, table: string) =>
    select({ connId, db, schema, table }, { fromSearch: true });

  // 懒加载：连接 → 库 → schema → 表
  const loadData = (node: any): Promise<void> => {
    const key: string = node.key;
    if (loading.current.has(key)) return Promise.resolve();
    loading.current.add(key);

    if (key.startsWith('c:')) {
      const connId = key.slice(2);
      if (detail[connId]?.databases?.length) { loading.current.delete(key); return Promise.resolve(); }
      return fetch(api(`/api/schema/one?id=${encodeURIComponent(connId)}`))
        .then((r) => r.json())
        .then((d) => setDetail((prev) => ({ ...prev, [connId]: d })))
        .catch(() => {})
        .finally(() => loading.current.delete(key));
    }
    // 展开「库」时按需取这个库的表（host 会现场向 DBX 取并写缓存）
    if (key.startsWith('d:')) {
      const [, connId, dbName] = key.split(':');
      if (!connId || !dbName) { loading.current.delete(key); return Promise.resolve(); }
      const hasTables = (detail[connId]?.databases || [])
        .find((d) => d.name === dbName)?.schemas?.some((sc) => (sc.tables || []).length);
      if (hasTables) { loading.current.delete(key); return Promise.resolve(); }
      return fetch(api(`/api/schema/one?id=${encodeURIComponent(connId)}&db=${encodeURIComponent(dbName)}`))
        .then((r) => r.json())
        .then((d) => setDetail((prev) => {
          const cur = prev[connId] || { id: connId, databases: [] };
          const fresh = (d.databases || []).find((x: any) => x.name === dbName);
          if (!fresh) return prev;
          const others = (cur.databases || []).filter((x) => x.name !== dbName);
          return { ...prev, [connId]: { ...cur, databases: [...others, fresh] } };
        }))
        .catch(() => {})
        .finally(() => loading.current.delete(key));
    }
    loading.current.delete(key);
    return Promise.resolve();
  };

  const treeData = useMemo(() => {
    // 先按 DBX 的分组归类
    const groups = new Map<string, { order: number; items: RealConn[] }>();
    for (const c of shown) {
      const name = c.group || '未分组';
      const rec = groups.get(name) || { order: c.groupOrder ?? 999, items: [] };
      rec.items.push(c);
      groups.set(name, rec);
    }
    const groupNodes = [...groups.entries()]
      .sort((a, b) => a[1].order - b[1].order || a[0].localeCompare(b[0]))
      .map(([name, rec]) => ({
        key: `g:${name}`,
        title: (
          <span className="tnode group" title={name}>
            <span className="nm">{name}</span>
            <span className="tag">{rec.items.length}</span>
          </span>
        ),
        isLeaf: false,
        selectable: false,
        children: rec.items.map((c) => connNode(c, index, detail)),
      }));
    if (groupNodes.length === 1) return groupNodes[0].children as any[];
    return groupNodes as any[];
  }, [shown, index, detail]);

  // 树里的节点键 ↔ 选中的层，一一对应（选中状态不再说谎）
  const selectedKey = useMemo(() => {
    if (!pick) return [];
    if (pick.table) return [`t:${pick.connId}:${pick.db}:${pick.schema}:${pick.table}`];
    if (pick.schema) return [`s:${pick.connId}:${pick.db}:${pick.schema}`];
    if (pick.db) return [`d:${pick.connId}:${pick.db}`];
    return [`c:${pick.connId}`];
  }, [pick]);

  const onSelect = (keys: React.Key[]) => {
    const k = String(keys[0] || '');
    const [, connId, db, schema, table] = k.split(':');
    if (!connId) return;
    if (k.startsWith('t:')) select({ connId, db, schema, table });
    else if (k.startsWith('s:')) select({ connId, db, schema });
    else if (k.startsWith('d:')) select({ connId, db });
    else if (k.startsWith('c:')) select({ connId });
  };

  // 表格高度 = 容器高度 - 实测表头高度（原来的 -62 是猜的，表头一变就多出空带）
  useEffect(() => {
    const el = colsRef.current;
    if (!el) return;
    const measure = () => {
      const h = el.getBoundingClientRect().height;
      const thead = el.querySelector('.ant-table-thead') as HTMLElement | null;
      if (h < 80 || !thead) return;
      setTableY(Math.max(80, Math.round(h - thead.getBoundingClientRect().height - 1)));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [pick, level, columns.length]);

  // 常用 SQL 模板：本地拼，不问模型
  const buildSql = (kind: 'count' | 'top20' | 'recent') => {
    if (level !== LEVEL.table || !pick) return;
    const t = `${pick.schema}.${pick.table}`;
    const timeCol = columns.find((c) => /update_time|updated_at|update_date/.test(c.name.toLowerCase()))?.name
      || columns.find((c) => /create_time|created_at|create_date/.test(c.name.toLowerCase()))?.name;
    let sql = '';
    if (kind === 'count') sql = `select count(*) as cnt from ${t};`;
    else if (kind === 'top20') sql = `select * from ${t} limit 20;`;
    else if (kind === 'recent') {
      sql = timeCol
        ? `select * from ${t} order by ${timeCol} desc limit 20;`
        : `-- 这张表没有明显的时间列，可自行指定排序字段\nselect * from ${t} limit 20;`;
    }
    window.dispatchEvent(new CustomEvent('wb-sql', { detail: sql }));
  };

  const colColumns = [
    {
      title: () => <span className="th-label">字段<span className="cnt">{columns.length}</span></span>,
      dataIndex: 'name',
      width: 220,
      ellipsis: true,
      render: (v: string) => <span className="mono name">{v}</span>,
    },
    {
      title: '类型',
      dataIndex: 'type',
      width: 240,
      ellipsis: true,
      render: (v: string) => <span className="mono type" title={v}>{v}</span>,
    },
    {
      title: '可空',
      dataIndex: 'nullable',
      width: 56,
      render: (v?: boolean) => <span className="mono null">{v ? 'Y' : '—'}</span>,
    },
    { title: '注释', dataIndex: 'comment', ellipsis: true, render: (v?: string) => (v ? <span className="cmt">{v}</span> : <span className="cmt empty">—</span>) },
  ];

  // 选到库/schema 时，右侧列出下一层的对象，点一行就往下钻
  const dbs = pick ? (detail[pick.connId]?.databases ?? []) : [];
  const dbNode = dbs.find((d) => d.name === pick?.db);
  const schemas = dbNode?.schemas ?? [];
  const schemaNode = schemas.find((s) => s.name === pick?.schema);
  const tables = schemaNode?.tables ?? [];

  const objList = () => {
    if (level === LEVEL.conn) {
      if (!detail[pick!.connId]) {
        loadData({ key: `c:${pick!.connId}` });
        return <div className="objlist"><div className="empty">正在读库清单…</div></div>;
      }
      return (
        <div className="objlist">
          <div className="hd">库 <span className="cnt">{dbs.length}</span></div>
          {dbs.length === 0 && <div className="empty">这条连接里没读到库</div>}
          {dbs.map((d) => (
            <button key={d.name} className="row" onClick={() => select({ connId: pick!.connId, db: d.name })}>
              <span className="nm">{d.name}</span>
              {/* 还没抓过表的库显示 0 会误导，干脆不显示计数 */}
              {(() => {
                const n = d.tableCount ?? (d.schemas ?? []).reduce((sum, s) => sum + (s.tables?.length ?? 0), 0);
                return n > 0 ? <span className="cnt">{n} 表</span> : null;
              })()}
            </button>
          ))}
        </div>
      );
    }
    if (level === LEVEL.db) {
      return (
        <div className="objlist">
          <div className="hd">schema <span className="cnt">{schemas.length}</span></div>
          {schemas.length === 0 && <div className="empty">这个库里没读到 schema</div>}
          {schemas.map((s) => (
            <button key={s.name} className="row" onClick={() => select({ connId: pick!.connId, db: pick!.db, schema: s.name })}>
              <span className="nm">{s.name}</span>
              <span className="cnt">{s.tables?.length ?? 0} 表</span>
            </button>
          ))}
        </div>
      );
    }
    return (
      <div className="objlist">
        <div className="hd">表 <span className="cnt">{tables.length}</span></div>
        {tables.length === 0 && <div className="empty">这个 schema 里没读到表</div>}
        {tables.map((t) => (
          <button
            key={t}
            className="row table"
            onClick={() => select({ connId: pick!.connId, db: pick!.db, schema: pick!.schema, table: t })}
          >
            <span className="nm">{t}</span>
          </button>
        ))}
      </div>
    );
  };

  // @ 的候选 = 当前选中的下一层（客户端数据，不打接口）
  const suggest = useMemo(() => {
    if (!pick) return null;
    if (level === LEVEL.conn) {
      return { kind: 'db' as const, items: dbs.map((d) => ({ kind: 'db' as const, name: d.name, full: d.name, where: `${d.tableCount ?? (d.schemas ?? []).reduce((n, x) => n + (x.tables?.length ?? 0), 0)} 表` })) };
    }
    if (level === LEVEL.db) {
      return { kind: 'schema' as const, items: schemas.map((x) => ({ kind: 'schema' as const, name: x.name, full: `${pick.db}.${x.name}`, where: `${x.tables?.length ?? 0} 表` })) };
    }
    const rest = tables.filter((t) => t !== pick.table);
    return { kind: 'table' as const, items: rest.map((t) => ({ kind: 'table' as const, name: t, full: `${pick.db}.${pick.schema}.${t}`, where: '' })) };
  }, [pick, level, dbs, schemas, tables]);

  useEffect(() => { (window as any).__WB_SUGGEST__ = suggest; }, [suggest]);

  const pathText = pick
    ? [connName, pick.db, pick.schema, pick.table].filter(Boolean).join(' · ')
    : '左边的树往下点：连接 → 库 → schema → 表';
  const headText = pick ? (pick.table || pick.schema || pick.db || connName) : '选一个连接';

  return (
    <section className="page">
      <aside className="side">
        <div className="side-top">
          <Input
            allowClear
            size="small"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="搜连接 / 库 / 表"
          />
          <Checkbox
            className="archived-toggle"
            checked={showArchived}
            onChange={(e) => setShowArchived(e.target.checked)}
          >显示归档</Checkbox>
        </div>
        {kw && (
          <div className="side-hits">
            <div className="hd">
              表命中 <span className="cnt">{hits.length >= 40 ? '40+' : hits.length}</span>
            </div>
            {hits.length === 0 && <div className="none">没有匹配的表</div>}
            {hits.map((h) => {
              const name = conns.find((c) => c.id === h.connId)?.name || '';
              const matched = pick?.connId === h.connId && pick?.table === h.table && pick?.schema === h.schema;
              return (
                <button
                  key={`${h.connId}:${h.full}`}
                  className={`row${matched ? ' on' : ''}`}
                  title={`${name} · ${h.full}`}
                  onClick={() => pickTable(h.connId, h.db, h.schema, h.table)}
                >
                  <span className="t">{h.table}</span>
                  <span className="where">{name} · {[h.db, h.schema].filter(Boolean).join('.')}</span>
                </button>
              );
            })}
          </div>
        )}
        <div
          className="side-tree"
          ref={treeBoxRef}
          tabIndex={0}
          onKeyDown={onTreeKey}
          onFocus={() => { cursorRef.current = 0; }}
        >
          <Tree
            treeData={treeData as any}
            loadData={loadData}
            onSelect={onSelect}
            selectedKeys={selectedKey}
            onExpand={(keys) => setExpanded(keys as string[])}
            expandedKeys={expanded}
            blockNode
            showLine={false}
          />
        </div>
      </aside>

      <div className="main">
        <div className="mhead">
          <b>{headText}</b>
          <span className="path" title={pathText}>{pathText}</span>
        </div>

        <div className="sqlwrap">
          {!pick && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选一张表，在下方问一句" />}

          {pick && level !== LEVEL.table && objList()}

          {pick && level === LEVEL.table && (
            <>
              <div className="sqltools">
                <button onClick={() => buildSql('count')}>行数</button>
                <button onClick={() => buildSql('top20')}>前 20 行</button>
                <button onClick={() => buildSql('recent')}>按时间倒序</button>
                <span className="hint">本地拼，不问模型</span>
              </div>

              <div className="cols" ref={colsRef}>
                <Table
                  size="small"
                  loading={colsLoading}
                  locale={{ emptyText: colNote || '选一张表' }}
                  columns={colColumns as any}
                  dataSource={columns.map((c, i) => ({ ...c, key: `${c.name}-${i}` }))}
                  pagination={false}
                  scroll={{ y: tableY }}
                />
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

function connNode(
  c: RealConn,
  index: Record<string, IndexConn>,
  detail: Record<string, ConnDetail>,
) {
  const idx = index[c.id];
  const d = detail[c.id];
  const children = (d?.databases ?? []).map((db) => ({
    key: `d:${c.id}:${db.name}`,
    title: (
      <span className="tnode lv-db" title={db.name}>
        <span className="nm">{db.name}</span>
        {typeof db.tableCount === 'number' && <span className="tag">{db.tableCount} 表</span>}
      </span>
    ),
    isLeaf: false,
    children: (db.schemas ?? []).map((sn) => ({
      key: `s:${c.id}:${db.name}:${sn.name}`,
      title: (
        <span className="tnode lv-schema" title={sn.name}>
          <span className="nm">{sn.name}</span>
          {sn.tables && <span className="tag">{sn.tables.length} 表</span>}
        </span>
      ),
      isLeaf: false,
      children: (sn.tables ?? []).map((t) => ({
        key: `t:${c.id}:${db.name}:${sn.name}:${t}`,
        title: (
          <span className="tnode lv-table" title={t}>
            <span className="nm">{t}</span>
          </span>
        ),
        isLeaf: true,
      })),
    })),
  }));
  return {
    key: `c:${c.id}`,
    title: (
      <span className={`tnode conn${idx?.ok === false ? ' dead' : ''}`} title={c.name}>
        <span className="nm">{c.name}</span>
        <span className="tag">{idx?.databases?.length ? `${idx.databases.length} 库` : c.dbType}</span>
      </span>
    ),
    isLeaf: false,
    children: d ? children : undefined,
  };
}
