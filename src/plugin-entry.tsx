// 工作台 · DSH 客户端组件入口
//
// 这个文件会被打成单文件（React 一起打进去），由 DSH 的 __ModuleLoader__ 加载。
// 面板不再是 iframe：它直接长在会话里，才能拿到当前会话与工作区。
import { createRoot } from 'react-dom/client';
import { createElement, useEffect, useRef } from 'react';
import App from './App';
// 组件模式下没有 HTML 去引 CSS，把样式当字符串打进来，挂载时注入
import cssText from './styles.css?inline';

type PanelProps = {
  sessionId?: string;
  workspace?: string;
  cwd?: string;
};

// 把当前会话信息塞进全局，App 里读它判断「是不是 work 工作区」
function readContext(props: PanelProps) {
  const candidates = [
    props?.workspace,
    props?.cwd,
    (props as any)?.session?.workspace,
    (props as any)?.session?.cwd,
  ].filter(Boolean) as string[];
  return { sessionId: props?.sessionId ?? '', workspace: candidates[0] ?? '' };
}

function WorkbenchPanel(props: PanelProps) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // 第一次挂载时把 props 的键打出来：确认这个插槽有没有会话/工作区/发送函数
    try {
      // eslint-disable-next-line no-console
      console.log('[workbench] panel props keys:', Object.keys(props ?? {}));
      // eslint-disable-next-line no-console
      console.log('[workbench] context:', readContext(props));
    } catch {
      /* 打日志失败不影响渲染 */
    }

    const el = host.current;
    if (!el) return;
    // 注入样式（只注入一次）
    if (!document.getElementById('wb-styles')) {
      const style = document.createElement('style');
      style.id = 'wb-styles';
      style.textContent = cssText;
      document.head.appendChild(style);
    }
    const root = createRoot(el);
    (window as any).__WB_CONTEXT__ = readContext(props);
    root.render(createElement(App));
    return () => root.unmount();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return createElement('div', {
    ref: host,
    style: { width: '100%', height: '100%', overflow: 'hidden', background: '#0c100f' },
  });
}

function WorkbenchIcon({ size = 16 }: { size?: number } = {}) {
  return createElement(
    'svg',
    {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round', strokeLinecap: 'round',
      'aria-hidden': 'true',
    },
    createElement('rect', { x: 3.5, y: 4.5, width: 17, height: 15, rx: 1.5 }),
    createElement('path', { d: 'M3.5 9h17' }),
    createElement('path', { d: 'M9 9v10.5' }),
  );
}

declare global {
  interface Window {
    __ModuleLoader__: {
      load: (mod: { id: string; factory: (require: (m: string) => any) => any }) => void;
    };
  }
}

window.__ModuleLoader__.load({
  id: 'dsh-workbench',
  factory: () => {
    function apply(ctx: any) {
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          { name: 'sidebar.panellist', id: 'workbench', order: 33, label: '工作台' },
          WorkbenchIcon,
        ),
      );
      ctx.slots.inject('main', () =>
        ctx.slots.register(
          { name: 'main', key: 'workbench', inject: () => ({}) },
          WorkbenchPanel,
        ),
      );
    }
    return { apply, inject: ['slots'] };
  },
});
