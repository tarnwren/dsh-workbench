// 看板：四块「最近轨迹」，数据全部来自 host 现成接口，不再写死。
// 每行都能点回对应的地方干活：复制项目路径 / 复制机器地址 / 跳回那张表 / 回填 SQL。
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';

/** /api/board：projects 已按修改时间倒序（最多 12 条），只有 git 仓库才带 branch / dirty */
type Project = { name: string; mtime: number; branch?: string | null; dirty?: boolean };
type BoardInfo = { root: string; projects: Project[] };

/** SSH 审计：connect 带 host/port/user，send 带命令文本 */
type AuditItem = { at: string; kind: string; host?: string; port?: number; user?: string; text?: string };

/** /api/sql-log：工作台自己的小账本，最新在前 */
type SqlItem = { at: string; conn?: string; table?: string; sql: string };

/** DB 页写进 localStorage 的「最近查过的表」 */
type RecentTable = { connId: string; db?: string; schema?: string; table?: string; name?: string };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / 昨天 / MM-DD */
function ago(value: number | string): string {
  const at = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(at)) return '';
  const diff = Date.now() - at;
  if (diff < MINUTE) return '刚刚';
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} 分钟前`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时前`;
  const now = new Date();
  const then = new Date(at);
  // 用本地日期的 UTC 零点相减，跨月 / 夏令时都不会算歪
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const thatDay = Date.UTC(then.getFullYear(), then.getMonth(), then.getDate());
  if (Math.round((today - thatDay) / DAY) === 1) return '昨天';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(then.getMonth() + 1)}-${pad(then.getDate())}`;
}

/** SQL 压成一行，剩下交给 CSS 截断 */
const oneLine = (sql: string) => sql.replace(/\s+/g, ' ').trim();

type SessionStatus = {
  live?: boolean
  pinnedId?: string
  history?: { count: number; lastUser: string; lastAssistantAt: string | null }
  agent?: { connected?: boolean; currentAsset?: { name: string; ip: string } | null; tasks?: { id: string; status: string; cmd: string }[] }
}

export default function Board() {
  const [root, setRoot] = useState('');
  const [projects, setProjects] = useState<Project[]>([]);
  const [machines, setMachines] = useState<AuditItem[]>([]);
  const [tables, setTables] = useState<RecentTable[]>([]);
  const [session, setSession] = useState<SessionStatus | null>(null)
  const [sqls, setSqls] = useState<SqlItem[]>([]);
  // 刚复制的那一行：行尾短暂显示「已复制」
  const [copied, setCopied] = useState('');
  const copyTimer = useRef(0);

  const copy = (key: string, text: string) => {
    // 桌面 App 的 file:// 窗口里 clipboard 可能不可用，别让点击变成报错
    if (!navigator.clipboard) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopied(key);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(''), 1400);
    }).catch(() => { /* 剪贴板不可用时不给假反馈 */ });
  };
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  // 四个加载函数分开写：每块的「刷新」只重拉自己那份
  const loadProjects = () => {
    fetch(api('/api/board')).then((r) => r.json()).then((d: BoardInfo) => {
      setRoot(String(d.root || ''));
      setProjects(Array.isArray(d.projects) ? d.projects : []);
    }).catch(() => { /* 拉不到就保留上一次的列表 */ });
  };

  const loadMachines = () => {
    fetch(api('/api/ssh/audit?lines=8')).then((r) => r.json()).then((d: { items?: AuditItem[] }) => {
      // 只要「建立连接」的记录，最新在前，取 5 条
      setMachines((d.items || []).filter((it) => it.kind === 'connect').slice(0, 5));
    }).catch(() => { /* 保留上一次的列表 */ });
  };

  const loadTables = () => {
    try {
      const saved = JSON.parse(localStorage.getItem('wb.recentTables') || '[]');
      const list = Array.isArray(saved) ? saved as RecentTable[] : [];
      setTables(list.filter((t) => t && t.connId && t.table).slice(0, 5));
    } catch {
      setTables([]); // 坏数据就当没有
    }
  };

  const loadSqls = () => {
    fetch(api('/api/sql-log')).then((r) => r.json()).then((d: { items?: SqlItem[] }) => {
      setSqls((d.items || []).slice(0, 5));
    }).catch(() => { /* 保留上一次的列表 */ });
  };

  useEffect(() => {
    loadProjects();
    loadMachines();
    loadTables();
    loadSqls();
  }, []);

  // 项目行：复制绝对路径
  const copyProject = (p: Project) => copy(`p:${p.name}`, `${root}/${p.name}`);

  // 机器行：复制 host:port
  const copyMachine = (m: AuditItem) => copy(`m:${m.at}`, `${m.host || ''}${m.port ? `:${m.port}` : ''}`);

  // 表行：先让 DB 页选中那张表，再切过去
  const openTable = (t: RecentTable) => {
    window.dispatchEvent(new CustomEvent('wb-pick-table', {
      detail: { connId: t.connId, db: t.db, schema: t.schema, table: t.table },
    }));
    window.dispatchEvent(new CustomEvent('wb-tab', { detail: 'db' }));
  };

  // SQL 行：把 SQL 塞回 DB 页的 SQL 面板，再切过去
  const openSql = (sql: string) => {
    window.dispatchEvent(new CustomEvent('wb-sql', { detail: sql }));
    window.dispatchEvent(new CustomEvent('wb-tab', { detail: 'db' }));
  };

  useEffect(() => {
    let alive = true
    const pull = () => {
      fetch(api('/api/session/status')).then((r) => r.json()).then((d) => { if (alive) setSession(d) }).catch(() => {})
    }
    pull()
    const timer = window.setInterval(pull, 5000)
    return () => { alive = false; window.clearInterval(timer) }
  }, [])

  return (
    <section className="board">
      <article className="bd-card">
        <div className="bd-hd">
          <h3>最近动过的项目</h3>
          <button type="button" className="bd-refresh" onClick={loadProjects} title="重新读取项目列表">刷新</button>
        </div>
        <div className="bd-list">
          {projects.length === 0 && <div className="bd-empty">最近还没有动过的项目</div>}
          {projects.map((p) => (
            <button
              key={p.name}
              type="button"
              className="bd-row"
              title={`复制路径 ${root}/${p.name}`}
              onClick={() => copyProject(p)}
            >
              <span className="bd-nm">{p.name}</span>
              {p.branch && <span className="bd-branch" title={`分支 ${p.branch}`}>{p.branch}</span>}
              {p.dirty && <span className="bd-dirty"><i className="bd-dot" />未提交</span>}
              <span className={`bd-time${copied === `p:${p.name}` ? ' ok' : ''}`}>
                {copied === `p:${p.name}` ? '已复制' : ago(p.mtime)}
              </span>
            </button>
          ))}
        </div>
      </article>

      <article className="bd-card">
        <div className="bd-hd">
          <h3>最近连过的机器</h3>
          <button type="button" className="bd-refresh" onClick={loadMachines} title="重新读取 SSH 审计">刷新</button>
        </div>
        <div className="bd-list">
          {machines.length === 0 && <div className="bd-empty">最近还没有连过机器</div>}
          {machines.map((m) => (
            <button
              key={m.at}
              type="button"
              className="bd-row"
              title={`复制地址 ${m.host || ''}${m.port ? `:${m.port}` : ''}`}
              onClick={() => copyMachine(m)}
            >
              <span className="bd-addr">{m.user ? `${m.user}@` : ''}{m.host || '未知主机'}</span>
              <span className={`bd-time${copied === `m:${m.at}` ? ' ok' : ''}`}>
                {copied === `m:${m.at}` ? '已复制' : ago(m.at)}
              </span>
            </button>
          ))}
        </div>
      </article>

      <article className="bd-card">
        <div className="bd-hd">
          <h3>最近查过的表</h3>
          <button type="button" className="bd-refresh" onClick={loadTables} title="重新读取最近查过的表">刷新</button>
        </div>
        <div className="bd-list">
          {tables.length === 0 && <div className="bd-empty">最近还没有查过表</div>}
          {tables.map((t) => {
            const name = t.name || t.table || '';
            const where = [t.db, t.schema].filter(Boolean).join('.');
            const key = `${t.connId}:${t.db || ''}:${t.schema || ''}:${t.table || ''}`;
            return (
              <button
                key={key}
                type="button"
                className="bd-row"
                title={`打开 ${[t.db, t.schema, t.table].filter(Boolean).join('.')}（${t.connId}）`}
                onClick={() => openTable(t)}
              >
                <span className="bd-tname">{name}</span>
                <span className="bd-where">{where || '—'}</span>
              </button>
            );
          })}
        </div>
      </article>

      <article className="bd-card">
        <div className="bd-hd">
          <h3>最近跑过的 SQL</h3>
          <button type="button" className="bd-refresh" onClick={loadSqls} title="重新读取 SQL 记录">刷新</button>
        </div>
        <div className="bd-list">
          {sqls.length === 0 && <div className="bd-empty">最近还没有跑过 SQL</div>}
          {sqls.map((s, i) => (
            <button
              key={`${s.at}:${i}`}
              type="button"
              className="bd-row"
              title={s.sql}
              onClick={() => openSql(s.sql)}
            >
              <span className="bd-sql">{oneLine(s.sql)}</span>
            </button>
          ))}
        </div>
      </article>

      <article className="bd-card">
        <div className="bd-hd">
          <h3>会话与执行</h3>
          <button type="button" className="bd-refresh" onClick={() => window.dispatchEvent(new CustomEvent('wb-tab', { detail: 'ssh' }))} title="去服务器页看乐遇操作">去看</button>
        </div>
        <div className="bd-list">
          <div className="bd-row bd-static">
            <span className="bd-where">
              {session?.live ? '固定会话在线' : (session?.pinnedId ? '固定会话可恢复（面板里问一句就加载）' : '固定会话没登记')} · {session?.history?.count ?? 0} 条消息
            </span>
          </div>
          <div className="bd-row bd-static">
            <span className="bd-sql">最后活动：{session?.history?.lastAssistantAt ? new Date(session.history.lastAssistantAt).toLocaleString('zh-CN', { hour12: false }).slice(0, 16) : '—'}{session?.history?.lastUser ? ` · ${session.history.lastUser}` : ''}</span>
          </div>
          <div className="bd-row bd-static">
            <span className="bd-where">
              执行通道：{session?.agent?.connected ? `已连（${session.agent.currentAsset?.name || '未登录机器'}）` : '待用（第一次执行时连上）'}
            </span>
          </div>
          {(session?.agent?.tasks || []).slice(0, 3).map((t) => (
            <div key={t.id} className="bd-row bd-static">
              <span className="bd-sql">{t.status} · {t.cmd}</span>
            </div>
          ))}
          {!session && <div className="bd-empty">读取中…</div>}
        </div>
      </article>
    </section>
  );
}
