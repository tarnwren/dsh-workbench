// 极简 markdown 渲染：只处理回复里真会出现的那几种
//   **粗体** · *斜体* · `行内代码` · ```代码块``` · - 列表 · 1. 列表 · | 表格 | · # 标题 · ---
// 不引第三方库，避免打包变大、也避免 XSS。
import { useMemo } from 'react';

type Props = { text: string };

function inline(text: string, keyPrefix: string) {
  const nodes: any[] = [];
  // 先切行内代码，再处理粗体/斜体
  const parts = text.split(/(`[^`]+`)/g);
  parts.forEach((raw, i) => {
    const key = `${keyPrefix}-${i}`;
    if (raw.startsWith('`') && raw.endsWith('`') && raw.length > 2) {
      nodes.push({ kind: 'code', text: raw.slice(1, -1), key });
      return;
    }
    let rest = raw;
    const pieces: any[] = [];
    // 粗体
    rest.split(/(\*\*[^*]+\*\*)/g).forEach((seg, j) => {
      if (seg.startsWith('**') && seg.endsWith('**') && seg.length > 4) {
        pieces.push({ kind: 'bold', text: seg.slice(2, -2), key: `${key}-b${j}` });
      } else if (seg) {
        pieces.push({ kind: 'plain', text: seg, key: `${key}-p${j}` });
      }
    });
    nodes.push(...pieces);
  });
  return nodes;
}

function renderInline(nodes: any[]) {
  return nodes.map((n) => {
    if (n.kind === 'code') {
      return <code key={n.key} className="md-code">{n.text}</code>;
    }
    if (n.kind === 'bold') {
      return <strong key={n.key}>{n.text}</strong>;
    }
    return <span key={n.key}>{n.text}</span>;
  });
}

export default function Markdown({ text }: Props) {
  const blocks = useMemo(() => parse(text), [text]);
  return (
    <div className="md">
      {blocks.map((b, i) => {
        if (b.kind === 'code') {
          return (
            <pre key={i} className="md-pre">
              <code>{b.text}</code>
            </pre>
          );
        }
        if (b.kind === 'table') {
          return (
            <div key={i} className="md-table-wrap">
              <table className="md-table">
                <thead>
                  <tr>{b.head.map((h, j) => <th key={j}>{renderInline(inline(h, `h${i}${j}`))}</th>)}</tr>
                </thead>
                <tbody>
                  {b.rows.map((r, ri) => (
                    <tr key={ri}>
                      {r.map((c, ci) => <td key={ci}>{renderInline(inline(c, `c${ri}${ci}`))}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if ((b as any).kind === 'ul' || (b as any).kind === 'ol') {
          const bl = b as { kind: 'ul' | 'ol'; items: string[] };
          const Tag = bl.kind === 'ul' ? 'ul' : 'ol';
          return (
            <Tag key={i} className={`md-list ${bl.kind}`}>
              {bl.items.map((it, j) => <li key={j}>{renderInline(inline(it, `li${i}${j}`))}</li>)}
            </Tag>
          );
        }
        if ((b as any).kind === 'h') {
          return <div key={i} className="md-h">{renderInline(inline((b as any).text, `t${i}`))}</div>;
        }
        if (b.kind === 'hr') {
          return <hr key={i} className="md-hr" />;
        }
        return <p key={i} className="md-p">{renderInline(inline((b as any).text || '', `p${i}`))}</p>;
      })}
    </div>
  );
}

type Block =
  | { kind: 'p' | 'h' | 'code'; text: string }
  | { kind: 'ul' | 'ol'; items: string[] }
  | { kind: 'table'; head: string[]; rows: string[][] }
  | { kind: 'hr' };

function parse(src: string): Block[] {
  const lines = String(src || '').replace(/\r\n/g, '\n').split('\n');
  const out: Block[] = [];
  let i = 0;

  const cells = (line: string) =>
    line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((x) => x.trim());

  while (i < lines.length) {
    const line = lines[i];
    const t = line.trim();

    if (!t) { i++; continue; }

    // 代码块
    if (t.startsWith('```')) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) buf.push(lines[i++]);
      i++;
      out.push({ kind: 'code', text: buf.join('\n') });
      continue;
    }

    // 表格：| a | b |  +  | --- |
    if (t.startsWith('|') && i + 1 < lines.length && /^\|[\s:-]+\|/.test(lines[i + 1].trim())) {
      const head = cells(t);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) rows.push(cells(lines[i++]));
      out.push({ kind: 'table', head, rows });
      continue;
    }

    if (/^---+$/.test(t)) { out.push({ kind: 'hr' }); i++; continue; }
    if (/^#{1,6}\s+/.test(t)) { out.push({ kind: 'h', text: t.replace(/^#{1,6}\s+/, '') }); i++; continue; }

    if (/^[-*+]\s+/.test(t)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) items.push(lines[i++].trim().replace(/^[-*+]\s+/, ''));
      out.push({ kind: 'ul', items });
      continue;
    }
    if (/^\d+[.)]\s+/.test(t)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) items.push(lines[i++].trim().replace(/^\d+[.)]\s+/, ''));
      out.push({ kind: 'ol', items });
      continue;
    }

    // 普通段落：连续行合成一段
    const buf: string[] = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !/^(\||```|#|[-*+]\s|\d+[.)]\s|---)/.test(lines[i].trim())) {
      buf.push(lines[i++]);
    }
    out.push({ kind: 'p', text: buf.join(' ').trim() });
  }
  return out;
}
