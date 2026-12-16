// 顶部「我的快捷」：收藏资源树节点（项目目录/环境节点都行），存 localStorage。
// 资源树点节点的「＋」加、顶部点「−」删、点快捷项跳到服务器页并展开该节点。

export type Shortcut = { id: number; name: string };

const KEY = 'wb.shortcuts';

export function readShortcuts(): Shortcut[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '[]') as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((s): s is Shortcut => Boolean(s) && typeof (s as Shortcut).name === 'string' && Number.isFinite((s as Shortcut).id))
      .slice(0, 40);
  } catch {
    return [];
  }
}

function writeShortcuts(list: Shortcut[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch { /* 隐私模式忽略 */ }
  // 通知顶部条和资源树刷新（收藏态/星标）
  window.dispatchEvent(new CustomEvent('wb-shortcuts'));
}

/** 加收藏：已存在返回 false（不重复加） */
export function addShortcut(item: Shortcut): boolean {
  const list = readShortcuts();
  if (list.some((s) => s.id === item.id)) return false;
  writeShortcuts([...list, item]);
  return true;
}

/** 切换收藏：已收藏则移除并返回 false，未收藏则加入并返回 true */
export function toggleShortcut(item: Shortcut): boolean {
  const list = readShortcuts();
  if (list.some((s) => s.id === item.id)) {
    writeShortcuts(list.filter((s) => s.id !== item.id));
    return false;
  }
  writeShortcuts([...list, item]);
  return true;
}

export function removeShortcut(id: number) {
  writeShortcuts(readShortcuts().filter((s) => s.id !== id));
}

/** 点快捷项：切到服务器页并让 SSH 页展开定位该节点；返回是否找到了该节点（异步） */
export function gotoShortcut(item: Shortcut): Promise<boolean> {
  window.dispatchEvent(new CustomEvent('wb-tab', { detail: 'ssh' }));
  return new Promise((resolve) => {
    const onResult = (e: Event) => {
      window.removeEventListener('wb-goto-node-result', onResult);
      resolve(Boolean((e as CustomEvent).detail?.ok));
    };
    window.addEventListener('wb-goto-node-result', onResult);
    window.dispatchEvent(new CustomEvent('wb-goto-node', { detail: { ...item, reply: true } }));
    // 资源树没加载出来时可能迟迟不回，给个兜底
    window.setTimeout(() => {
      window.removeEventListener('wb-goto-node-result', onResult);
      resolve(false);
    }, 8000);
  });
}

/** 滚动到可视区：统一处理「减少动态效果」偏好 */
export function scrollIntoViewPref(el: HTMLElement | null, block: ScrollLogicalPosition = 'center') {
  if (!el) return;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ block, behavior: reduce ? 'auto' : 'smooth' });
}
