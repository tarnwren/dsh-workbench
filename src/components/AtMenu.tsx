// @ 候选菜单：纯展示 + 回调，状态（高亮项/键位）留在 AskDock 里。
import { MentionLabel } from './wbTypes';
import type { AtItem } from './wbTypes';
import './atmenu.css';

type Props = {
  items: AtItem[];
  index: number;
  max: number;
  tab: string;
  /** 菜单右上角的提示文案（由 AskDock 根据上下文算好） */
  title: string;
  onHover: (i: number) => void;
  onPick: (it: AtItem) => void;
};

export default function AtMenu({ items, index, max, tab, title, onHover, onPick }: Props) {
  if (items.length === 0) return null;
  return (
    <div className="atmenu">
      <div className="hd">
        <span className="ttl">{title}（{items.length}）</span>
        {/* tab 只影响标题，保留参数以便样式按页签微调 */}
        <span className="atmenu-tab" hidden>{tab}</span>
      </div>
      {items.slice(0, max).map((it, i) => (
        <div
          key={`${it.kind}:${it.full}`}
          className={`row${i === index ? ' on' : ''}`}
          onMouseEnter={() => onHover(i)}
          onMouseDown={(e) => { e.preventDefault(); onPick(it); }}
        >
          <span className={`kind kind-${it.kind}`}>{MentionLabel[it.kind]}</span>
          <span className="full">{it.name}</span>
          {it.where ? <span className="where">{it.where}</span> : null}
        </div>
      ))}
      <div className="ft">↑↓ 移动 · Tab / Enter 选 · Esc 关</div>
    </div>
  );
}
