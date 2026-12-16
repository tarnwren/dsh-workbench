// 历史页：翻 / 搜「乐遇执行过的命令」和「故障台账」。
// 数据全部来自 host 现成接口，页面只负责列表 + 详情渲染：
//   GET /api/agent/audit?limit=200&q=   命令执行审计（时间倒序）
//   GET /api/faults                     故障台账目录（work/知识/故障/*.md 扫出来的线索）
//   GET /api/faults/one?file=           md 原文
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useBackToTop } from '../useBackToTop';
import { api } from '../api';
import Markdown from '../components/Markdown';
import './history.css';

/** 一条命令执行记录（/api/agent/audit） */
type AuditLevel = 'read' | 'risky' | 'blocked';

type AuditTarget = { name?: string; ip?: string };

type AuditItem = {
  at: string;
  id: string;
  cmd: string;
  level: AuditLevel;
  ok: boolean;
  ms: number | null;
  target: AuditTarget | null;
  approved?: boolean;
  error?: string;
  outputTail?: string;
};

/** 一条故障台账（/api/faults，host 扫文件名 + 首行生成摘要） */
type FaultItem = {
  file: string;
  title: string;
  at: string;
  env?: string;
  service?: string;
  summary: string;
};

type Mode = 'cmd' | 'fault';

type ListState<T> = { loading: boolean; items: T[]; error: string };

type FaultDetail = { item: FaultItem; loading: boolean; text: string; error: string };

const EMPTY_AUDIT: ListState<AuditItem> = { loading: true, items: [], error: '' };
const EMPTY_FAULTS: ListState<FaultItem> = { loading: true, items: [], error: '' };

const LEVEL_TAG: Record<AuditLevel, { text: string; cls: string }> = {
  read: { text: '只读', cls: 'read' },
  risky: { text: '高危', cls: 'risky' },
  blocked: { text: '高危', cls: 'blocked' },
};

const EMPTY_TEXT: Record<Mode, string> = {
  cmd: '还没有命令记录：乐遇在工作台执行过的命令都会记在这里',
  fault: '还没有故障台账：把排查记录写成 md 放进 work/知识/故障/ 就会出现在这里',
};

const pad = (value: number) => String(value).padStart(2, '0');

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** GET JSON；网络断、HTTP 非 2xx、ok:false 都折成一句人话 */
async function readJson<T extends { ok?: boolean }>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(api(path), { cache: 'no-store' });
  } catch (error) {
    const detail = error instanceof TypeError ? '网络断开' : errorText(error);
    throw new Error(`连不上工作台服务（${detail}）`);
  }
  const data = (await res.json().catch(() => null)) as (T & { reason?: string }) | null;
  if (!res.ok) throw new Error(`HTTP ${res.status}${data?.reason ? `（${data.reason}）` : ''}`);
  if (!data) throw new Error('接口返回不是 JSON');
  if (data.ok === false) throw new Error(data.reason || '接口返回 ok=false');
  return data;
}

/** 列表里的短时间：日期串保持日期（台账的 at 可能只有年月日），ISO 转本地 MM-DD HH:mm:ss */
function shortTime(value: string) {
  const text = String(value || '').trim();
  if (!text) return '—';
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) return `${dateOnly[2]}-${dateOnly[3]}`;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return text;
  const d = new Date(at);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 详情里的完整本地时间 */
function fullTime(value: string) {
  const text = String(value || '').trim();
  if (!text) return '—';
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return text;
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 耗时：不到一秒给毫秒，其它给秒 */
function duration(ms: number | null | undefined) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** 成功 / 失败 / 被拒：被 host 拦下或人没批准都算被拒 */
function verdictOf(item: AuditItem) {
  if (item.ok) return { text: '成功', cls: 'ok' };
  if (item.level === 'blocked' || item.approved === false) return { text: '被拒', cls: 'deny' };
  return { text: '失败', cls: 'fail' };
}

/** 目标机器：名称 + IP，都没有就是 null */
function targetText(target: AuditTarget | null) {
  if (!target) return '';
  return [target.name, target.ip].filter(Boolean).join(' · ');
}

/** 命令记录的两行：上面时间/标签/结果，下面等宽命令 + 目标 */
function CmdRow({ item, on, onClick }: { item: AuditItem; on: boolean; onClick: () => void }) {
  const tag = LEVEL_TAG[item.level] ?? LEVEL_TAG.risky;
  const verdict = verdictOf(item);
  return (
    <button type="button" className={`hist-row${on ? ' on' : ''}`} title={item.cmd} onClick={onClick}>
      <span className="hist-row-top">
        <span className="hist-time">{shortTime(item.at)}</span>
        <span className={`hist-tag ${tag.cls}`}>{tag.text}</span>
        <span className="hist-grow" />
        <span className={`hist-res ${verdict.cls}`}>{verdict.text}</span>
        <span className="hist-ms">{duration(item.ms)}</span>
      </span>
      <span className="hist-cmd">{item.cmd}</span>
      {item.target && <span className="hist-target">{targetText(item.target)}</span>}
    </button>
  );
}

/** 故障台账行：时间 + 标题，环境/服务能解析出来才显示，最后一行摘要 */
function FaultRow({ item, on, onClick }: { item: FaultItem; on: boolean; onClick: () => void }) {
  return (
    <button type="button" className={`hist-row${on ? ' on' : ''}`} title={item.title} onClick={onClick}>
      <span className="hist-row-top">
        <span className="hist-time">{shortTime(item.at)}</span>
        <span className="hist-title">{item.title}</span>
      </span>
      {(item.env || item.service) && (
        <span className="hist-tags">
          {item.env && <span className="hist-tag env">{item.env}</span>}
          {item.service && <span className="hist-tag svc">{item.service}</span>}
        </span>
      )}
      {item.summary && <span className="hist-summary">{item.summary}</span>}
    </button>
  );
}

type NoteProps = {
  loading: boolean;
  error: string;
  hasItems: boolean;
  shown: number;
  query: string;
  empty: string;
};

/** 列表空态 / 错误提示：接口没上线时显示灰色说明，别给一片白 */
function ListNote({ loading, error, hasItems, shown, query, empty }: NoteProps) {
  if (loading && !hasItems) return <div className="hist-note">读取中…</div>;
  if (error) {
    return (
      <div className="hist-note err">
        读取失败：{error}
        <span className="hist-note-sub">
          {hasItems ? '列表里还是上一次读到的记录' : 'host 侧接口还没上线时也会这样，稍后点「刷新」重试'}
        </span>
      </div>
    );
  }
  if (shown === 0) {
    return <div className="hist-note">{query ? `没有匹配「${query}」的记录` : empty}</div>;
  }
  return null;
}

/** 右侧详情：命令记录（数据都在列表里，不用再请求） */
function CmdDetail({ item }: { item: AuditItem }) {
  const tag = LEVEL_TAG[item.level] ?? LEVEL_TAG.risky;
  const verdict = verdictOf(item);
  const target = targetText(item.target);
  return (
    <div className="hist-detail-in">
      <div className="hist-dhead">
        <span className={`hist-tag ${tag.cls}`}>{tag.text}</span>
        <span className={`hist-res ${verdict.cls}`}>{verdict.text}</span>
        <span className="hist-grow" />
        <span className="hist-dhead-time">{fullTime(item.at)}</span>
      </div>

      <pre className="hist-cmd-full">{item.cmd}</pre>

      <div className="hist-meta">
        <span className="k">目标机器</span>
        <span className="v">{target || '—（没指定目标）'}</span>
        <span className="k">耗时</span>
        <span className="v">{duration(item.ms)}</span>
        <span className="k">批准状态</span>
        <span className="v">
          {item.level === 'read' ? '只读，免批准' : item.approved === true ? '已批准' : item.approved === false ? '未批准（被拒）' : '—'}
        </span>
        <span className="k">任务 id</span>
        <span className="v">{item.id || '—'}</span>
      </div>

      {item.error && (
        <section className="hist-sec">
          <h3>错误</h3>
          <pre className="hist-pre err">{item.error}</pre>
        </section>
      )}

      <section className="hist-sec">
        <h3>输出末尾</h3>
        {item.outputTail ? <pre className="hist-pre">{item.outputTail}</pre> : <div className="hist-none">没有输出</div>}
      </section>
    </div>
  );
}

export default function History() {
  const [mode, setMode] = useState<Mode>('cmd');
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [audit, setAudit] = useState<ListState<AuditItem>>(EMPTY_AUDIT);
  const [faults, setFaults] = useState<ListState<FaultItem>>(EMPTY_FAULTS);
  const [pickedCmd, setPickedCmd] = useState<AuditItem | null>(null);
  // 历史列表回到顶部（切模式/搜索时回到顶部并收起按钮）
  const histListRef = useRef<HTMLElement | null>(null);
  const listTop = useBackToTop(histListRef, [mode, query]);
  const [faultDetail, setFaultDetail] = useState<FaultDetail | null>(null);
  // 连点两条台账时只认最后一次请求，别让先回来的旧 md 盖掉新的
  const faultSeq = useRef(0);

  const loadAudit = useCallback(async (q: string) => {
    setAudit((prev) => ({ ...prev, loading: true, error: '' }));
    try {
      const data = await readJson<{ ok: true; items: AuditItem[] }>(`/api/agent/audit?limit=200&q=${encodeURIComponent(q)}`);
      setAudit({ loading: false, items: Array.isArray(data.items) ? data.items : [], error: '' });
    } catch (error) {
      setAudit((prev) => ({ ...prev, loading: false, error: errorText(error) }));
    }
  }, []);

  const loadFaults = useCallback(async () => {
    setFaults((prev) => ({ ...prev, loading: true, error: '' }));
    try {
      const data = await readJson<{ ok: true; items: FaultItem[] }>('/api/faults');
      setFaults({ loading: false, items: Array.isArray(data.items) ? data.items : [], error: '' });
    } catch (error) {
      setFaults((prev) => ({ ...prev, loading: false, error: errorText(error) }));
    }
  }, []);

  // 两个列表一起拉：数据量很小，切 tab 不用再等
  useEffect(() => {
    void loadAudit('');
    void loadFaults();
  }, [loadAudit, loadFaults]);

  const openFault = useCallback(async (item: FaultItem) => {
    const seq = ++faultSeq.current;
    setFaultDetail({ item, loading: true, text: '', error: '' });
    try {
      const data = await readJson<{ ok: true; text: string }>(`/api/faults/one?file=${encodeURIComponent(item.file)}`);
      if (seq !== faultSeq.current) return;
      setFaultDetail({ item, loading: false, text: String(data.text || ''), error: '' });
    } catch (error) {
      if (seq !== faultSeq.current) return;
      setFaultDetail({ item, loading: false, text: '', error: errorText(error) });
    }
  }, []);

  /** 回车才真正搜：命令记录把 q 交给服务端，故障台账没有 q 参数，本地筛 */
  const submitSearch = () => {
    const q = draft.trim();
    setQuery(q);
    if (mode === 'cmd') void loadAudit(q);
  };

  const refresh = () => {
    if (mode === 'cmd') void loadAudit(query);
    else void loadFaults();
  };

  // 服务端已按 q 过滤；本地再过一遍，老 host 不带 q 也不会显示错
  const shownAudit = useMemo(() => {
    const q = query.toLowerCase();
    if (!q) return audit.items;
    return audit.items.filter((item) =>
      `${item.cmd} ${item.target?.name || ''} ${item.error || ''}`.toLowerCase().includes(q),
    );
  }, [audit.items, query]);

  const shownFaults = useMemo(() => {
    const q = query.toLowerCase();
    if (!q) return faults.items;
    return faults.items.filter((item) =>
      `${item.title} ${item.summary} ${item.env || ''} ${item.service || ''} ${item.file}`.toLowerCase().includes(q),
    );
  }, [faults.items, query]);

  const isCmd = mode === 'cmd';
  const list = isCmd ? audit : faults;
  const shown = isCmd ? shownAudit : shownFaults;
  const loading = list.loading;
  const pickedKey = pickedCmd ? `${pickedCmd.at}|${pickedCmd.id}` : '';

  return (
    <section className="page history">
      <div className="hist-head">
        <div className="hist-switch" role="tablist" aria-label="历史类型">
          <button
            type="button"
            role="tab"
            aria-selected={isCmd}
            className={`hist-tab${isCmd ? ' on' : ''}`}
            onClick={() => setMode('cmd')}
          >
            命令记录<span className="cnt">{audit.items.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={!isCmd}
            className={`hist-tab${!isCmd ? ' on' : ''}`}
            onClick={() => setMode('fault')}
          >
            故障台账<span className="cnt">{faults.items.length}</span>
          </button>
        </div>

        <input
          className="hist-search"
          value={draft}
          spellCheck={false}
          aria-label="搜索记录"
          placeholder={isCmd ? '搜命令 / 机器 / 错误，回车' : '搜标题 / 环境 / 服务，回车'}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submitSearch();
          }}
        />

        <button type="button" className="hist-refresh" onClick={refresh} disabled={loading}>
          {loading ? '读取中…' : '刷新'}
        </button>
      </div>

      <div className="hist-body">
        <aside
          className="hist-list"
          aria-label="记录列表"
          ref={histListRef}
          onScroll={listTop.onScroll}
        >
          <ListNote
            loading={loading}
            error={list.error}
            hasItems={list.items.length > 0}
            shown={shown.length}
            query={query}
            empty={EMPTY_TEXT[mode]}
          />

          {isCmd
            ? shownAudit.map((item) => (
                <CmdRow
                  key={`${item.at}|${item.id}`}
                  item={item}
                  on={pickedKey === `${item.at}|${item.id}`}
                  onClick={() => setPickedCmd(item)}
                />
              ))
            : shownFaults.map((item) => (
                <FaultRow
                  key={item.file}
                  item={item}
                  on={faultDetail?.item.file === item.file}
                  onClick={() => void openFault(item)}
                />
              ))}
          {listTop.showTop && (
            <button
              type="button"
              className="back-to-top hist-list-top"
              title="列表回到顶部"
              aria-label="记录列表回到顶部"
              onClick={listTop.scrollToTop}
            >
              ↑
            </button>
          )}
        </aside>

        <div className="hist-detail">
          {isCmd ? (
            pickedCmd ? (
              <CmdDetail item={pickedCmd} />
            ) : (
              <div className="hist-blank">左边点一条命令记录，这里看完整命令、输出末尾和批准状态</div>
            )
          ) : faultDetail ? (
            <div className="hist-detail-in">
              <div className="hist-dhead">
                <span className="hist-time">{faultDetail.item.at ? shortTime(faultDetail.item.at) : '—'}</span>
                {faultDetail.item.env && <span className="hist-tag env">{faultDetail.item.env}</span>}
                {faultDetail.item.service && <span className="hist-tag svc">{faultDetail.item.service}</span>}
                <span className="hist-grow" />
                <span className="hist-file" title={faultDetail.item.file}>{faultDetail.item.file}</span>
              </div>

              {faultDetail.loading && <div className="hist-note">读取 md…</div>}
              {faultDetail.error !== '' && <div className="hist-note err">读取失败：{faultDetail.error}</div>}
              {!faultDetail.loading && faultDetail.error === '' && (
                <div className="hist-md">
                  <Markdown text={faultDetail.text} />
                </div>
              )}
            </div>
          ) : (
            <div className="hist-blank">左边点一条故障台账，这里渲染 md 排查记录</div>
          )}
        </div>
      </div>
    </section>
  );
}
