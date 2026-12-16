// 左中右三栏骨架：左 = 环境/树，中 = 工作区，右 = 对话。
// 两条分隔条可拖（宽度记 localStorage，双击恢复默认）；右栏可手动收起，
// 容器窄于 1100px 时自动收起；服务器页中栏自适应变宽（终端跟着长）。
import { useEffect, useRef, useState, type ReactNode } from 'react';

const MIN_LEFT = 200;
const MIN_RIGHT = 320;
const MAX_LEFT = 420;
const MAX_RIGHT = 720;
const DEFAULT_LEFT = 240;
const DEFAULT_RIGHT = 400;
const COLLAPSE_AT = 1100;
const RAIL_BAR = 34;

const readNum = (key: string, fallback: number) => {
  const raw = Number(localStorage.getItem(key));
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
};

export default function WorkbenchLayout({ left, main, right, isSsh = false }: {
  left?: ReactNode;
  main: ReactNode;
  right: ReactNode;
  /** 服务器页：中栏自适应宽度，终端跟中栏一起变 */
  isSsh?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [leftW, setLeftW] = useState(() => readNum('wb3.left', DEFAULT_LEFT));
  const [rightW, setRightW] = useState(() => readNum('wb3.right', DEFAULT_RIGHT));
  const [hostW, setHostW] = useState(0);
  // 手动收起（用户点按钮）和自动收起（窗口窄）分开记：窗口变宽时手动收起的仍然收着
  const [manualCollapsed, setManualCollapsed] = useState(() => localStorage.getItem('wb3.railCollapsed') === '1');
  const [autoCollapsed, setAutoCollapsed] = useState(false);
  const [drag, setDrag] = useState<{ which: 'left' | 'right'; x: number; y: number; w: number } | null>(null);
  const dragRef = useRef<'left' | 'right' | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHostW(el.getBoundingClientRect().width));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (hostW) setAutoCollapsed(hostW < COLLAPSE_AT);
  }, [hostW]);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const host = hostRef.current;
      if (!dragRef.current || !host) return;
      const rect = host.getBoundingClientRect();
      let w: number;
      if (dragRef.current === 'left') {
        w = Math.round(Math.min(MAX_LEFT, Math.max(MIN_LEFT, e.clientX - rect.left)));
        setLeftW(w);
        localStorage.setItem('wb3.left', String(w));
      } else {
        w = Math.round(Math.min(MAX_RIGHT, Math.max(MIN_RIGHT, rect.right - e.clientX)));
        setRightW(w);
        localStorage.setItem('wb3.right', String(w));
      }
      setDrag({ which: dragRef.current, x: e.clientX, y: e.clientY, w });
    };
    const onUp = () => {
      dragRef.current = null;
      setDrag(null);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, []);

  const startDrag = (which: 'left' | 'right') => (e: React.PointerEvent) => {
    e.preventDefault();
    dragRef.current = which;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  // 双击分隔条：恢复默认宽度
  const resetWidth = (which: 'left' | 'right') => () => {
    if (which === 'left') {
      setLeftW(DEFAULT_LEFT);
      localStorage.setItem('wb3.left', String(DEFAULT_LEFT));
    } else {
      setRightW(DEFAULT_RIGHT);
      localStorage.setItem('wb3.right', String(DEFAULT_RIGHT));
    }
  };

  const setRailCollapsed = (next: boolean) => {
    setManualCollapsed(next);
    localStorage.setItem('wb3.railCollapsed', next ? '1' : '0');
  };

  const collapsed = manualCollapsed || autoCollapsed;
  const railW = collapsed ? RAIL_BAR : rightW;

  return (
    <div className={`wb3${isSsh ? ' is-ssh' : ''}`} ref={hostRef}>
      {left && <div className="wb3-slot" style={{ width: leftW }}>{left}</div>}
      {left && (
        <div
          className={`wb3-split${drag?.which === 'left' ? ' dragging' : ''}`}
          onPointerDown={startDrag('left')}
          onDoubleClick={resetWidth('left')}
          role="separator"
          aria-orientation="vertical"
          title="拖动调宽，双击恢复默认"
        />
      )}
      <div className={`wb3-main${isSsh ? ' is-ssh' : ''}`}>{main}</div>
      <div
        className={`wb3-split${drag?.which === 'right' ? ' dragging' : ''}`}
        onPointerDown={startDrag('right')}
        onDoubleClick={resetWidth('right')}
        role="separator"
        aria-orientation="vertical"
        title="拖动调宽，双击恢复默认"
      />
      <div className="wb3-slot wb3-rail-slot" style={{ width: railW }}>
        {collapsed ? (
          <button type="button" className="wb3-rail-bar" onClick={() => { setManualCollapsed(false); localStorage.setItem('wb3.railCollapsed', '0'); }} title="展开对话">
            对<br />话
          </button>
        ) : (
          <div className="wb3-rail-wrap">
            <button type="button" className="wb3-rail-collapse" onClick={() => setRailCollapsed(true)} title="收起对话栏">
              收起对话 »
            </button>
            <div className="wb3-rail-fill">{right}</div>
          </div>
        )}
      </div>
      {drag && (
        <div className="wb3-drag-hint" style={{ left: drag.x + 12, top: drag.y + 12 }}>
          {drag.w}px
        </div>
      )}
    </div>
  );
}
