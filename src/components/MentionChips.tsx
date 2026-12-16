// 输入框上方的引用标签（库/schema/表/节点/机器 统一一套样式与格式）
import { MentionLabel } from './wbTypes';
import type { Mention } from './wbTypes';

type Props = { mentions: Mention[]; onRemove: (m: Mention) => void };

/** 表路径里 full 是「库.schema.表」，库和 schema 同名时会重复一段（data_center.data_center.xxx），显示时去掉 */
function tablePath(full: string) {
  const parts = full.split('.');
  return parts.filter((p, i) => p && p !== parts[i - 1]).join('.');
}

/**
 * chip 的显示名：表类用 full（自带 schema 前缀，但去掉库/schema 重名的重复段）；
 * 机器类的 full 是「名称(IP)」，标签要带 IP；schema 的 full 会带库前缀，用短名；
 * 库/节点的 full 就是 name。
 */
function chipName(m: Mention) {
  if (m.kind === 'table') return tablePath(m.full);
  if (m.kind === 'schema') return m.name;
  return m.full;
}

export default function MentionChips({ mentions, onRemove }: Props) {
  if (mentions.length === 0) return null;
  return (
    <div className="mentions">
      {mentions.map((m) => (
        <span className={`tag tag-${m.kind}`} key={`${m.kind}:${m.full}`} title={m.full}>
          <span className="kind">{MentionLabel[m.kind]}</span>
          <span className="nm">{chipName(m)}</span>
          <button className="x" onClick={() => onRemove(m)} title="去掉">×</button>
        </span>
      ))}
    </div>
  );
}
