// 顶部「我的快捷」条（2026-12-03 改成 B 方案：只显示自己收藏的节点，不再自动生成环境列表）
// 收藏：资源树节点右侧「＋」；删除：顶部项「−」；点击：切服务器页并展开定位。
import { useEffect, useRef, useState } from 'react';
import { gotoShortcut, readShortcuts, removeShortcut, type Shortcut } from '../shortcuts';
import './envbar.css';

const UNDO_MS = 4000;

export default function EnvBar() {
  const [list, setList] = useState<Shortcut[]>(readShortcuts);
  // 刚移除的那条：4 秒内可撤销
  const [removed, setRemoved] = useState<Shortcut | null>(null);
  // 点了失效快捷的提示
  const [staleId, setStaleId] = useState<number | null>(null);
  const undoTimer = useRef<number | null>(null);

  useEffect(() => {
    const onChange = () => setList(readShortcuts());
    window.addEventListener('wb-shortcuts', onChange);
    return () => {
      window.removeEventListener('wb-shortcuts', onChange);
      if (undoTimer.current !== null) window.clearTimeout(undoTimer.current);
    };
  }, []);

  const onRemove = (item: Shortcut) => {
    removeShortcut(item.id);
    setRemoved(item);
    if (undoTimer.current !== null) window.clearTimeout(undoTimer.current);
    undoTimer.current = window.setTimeout(() => setRemoved(null), UNDO_MS);
  };

  const onUndo = () => {
    if (!removed) return;
    // 撤销：放回原来的位置（按 id 找不到就追加到末尾）
    const cur = readShortcuts();
    if (!cur.some((s) => s.id === removed.id)) {
      try {
        localStorage.setItem('wb.shortcuts', JSON.stringify([...cur, removed]));
      } catch { /* 隐私模式忽略 */ }
      window.dispatchEvent(new CustomEvent('wb-shortcuts'));
    }
    setRemoved(null);
    if (undoTimer.current !== null) window.clearTimeout(undoTimer.current);
  };

  const onGoto = async (item: Shortcut) => {
    const ok = await gotoShortcut(item);
    if (!ok) setStaleId(item.id);
    else setStaleId((prev) => (prev === item.id ? null : prev));
  };

  return (
    <div className="quickbar">
      <span className="quickbar-label">快捷</span>
      {list.length === 0 ? (
        <span className="quickbar-empty">在左侧资源树里点节点右侧的 ＋ 收藏，会出现在这里</span>
      ) : (
        <div className="quickbar-scroll">
          {list.map((item) => (
            <span className={`quickbar-chip${staleId === item.id ? ' stale' : ''}`} key={item.id}>
              <button
                type="button"
                className="quickbar-main"
                title={staleId === item.id ? `${item.name}：节点不存在，可能已变更` : `跳到 ${item.name}`}
                aria-label={staleId === item.id ? `快捷 ${item.name}（节点不存在，可能已变更）` : `跳到 ${item.name}`}
                onClick={() => onGoto(item)}
              >
                {item.name}
              </button>
              <button
                type="button"
                className="quickbar-del"
                title="从快捷里移除"
                aria-label={`移除快捷 ${item.name}`}
                onClick={() => onRemove(item)}
              >
                −
              </button>
            </span>
          ))}
        </div>
      )}
      {removed && (
        <span className="quickbar-toast" role="status">
          已移除「{removed.name}」
          <button type="button" className="quickbar-undo" onClick={onUndo}>撤销</button>
        </span>
      )}
    </div>
  );
}
