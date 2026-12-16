// 右侧对话栏容器（B2）：顶部标题条 + 对话主体 + 贴底输入条。
// 只负责给对话一个竖排的空间和「会话现在是什么状态」的提示，不改变 AskDock 的功能。
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../api';
import './rail.css';

/** /api/session/status 里本栏用到的字段（其余字段不关心） */
type SessionStatus = {
  live?: boolean;
  pinnedId?: string | null;
  history?: { count: number; lastAssistantAt: string | null };
};

const POLL_MS = 15000;

/** 最后活动时间压成「刚刚 / 12 分钟前 / 昨天」这种一眼能懂的说法 */
function ago(iso: string | null | undefined) {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return '';
  const diff = Date.now() - at;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  const d = new Date(at);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export default function RightRail({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionStatus | null>(null);

  useEffect(() => {
    let alive = true;
    const pull = () => {
      fetch(api('/api/session/status'))
        .then((r) => r.json())
        .then((data) => { if (alive) setStatus(data); })
        .catch(() => { /* 状态只是提示：这轮失败就等下一轮，不打扰对话本身 */ });
    };
    pull();
    const timer = window.setInterval(pull, POLL_MS);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);

  const live = Boolean(status?.live);
  const lastAt = status?.history?.lastAssistantAt;
  const since = ago(lastAt);
  // 会话有三种状态：在线 / 登记过但还没唤醒（面板里问一句就加载）/ 没登记
  const stateText = status ? (live ? '固定会话' : status.pinnedId ? '固定会话 · 未唤醒' : '临时会话') : '读取中';
  const detail = [
    live ? '固定会话在线' : '固定会话未唤醒',
    status?.history ? `共 ${status.history.count} 条消息` : '',
    lastAt ? `最后活动 ${new Date(lastAt).toLocaleString('zh-CN', { hour12: false })}` : '',
  ].filter(Boolean).join(' · ');

  return (
    <aside className="wb3-rail">
      <header className="wb3-rail-hd">
        <span className="title">对话</span>
        <span className="state" title={detail}>
          <i className={`dot${live ? ' on' : ''}`} aria-hidden="true" />
          <span className="txt">{stateText}{since ? ` · ${since}` : ''}</span>
        </span>
      </header>
      <div className="wb3-rail-body">{children}</div>
    </aside>
  );
}
