// 一条 SSH 会话的终端：自己一个 xterm 实例 + 一条 WebSocket。
// 多 tab 时每个 tab 渲染一个本组件，非激活的隐藏但不销毁——连接和滚动缓冲都留着。
import { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { api, wsUrl } from '../api';

export type SshPhase = 'connecting' | 'connected' | 'reconnecting';
export type SshTermStatus = {
  phase: SshPhase;
  error: string;
  cols: number;
  rows: number;
  connectedAt: number | null;
};

type Props = {
  sessionId: string;
  active: boolean;
  onStatus: (sessionId: string, patch: Partial<SshTermStatus>) => void;
};

// 断开后多久重新取票重连（毫秒）
const RETRY_MS = 3000;
// 终端列/行的极端上下限（正常随中栏宽度自适应，不限制用户拉宽）
const MIN_COLS = 40;
const MIN_ROWS = 10;
const MAX_COLS = 240;
const MAX_ROWS = 80;

type Ticket = { token: string; ws?: string };

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function fetchTicket(sessionId: string): Promise<Ticket> {
  let res: Response;
  try {
    res = await fetch(api(`/api/ssh/ticket?session=${encodeURIComponent(sessionId)}`), { cache: 'no-store' });
  } catch (error) {
    const detail = error instanceof TypeError ? '网络断开' : errorText(error);
    throw new Error(`取票失败：连不上工作台服务（${detail}）`);
  }
  const data = (await res.json().catch(() => null)) as
    | { ok?: boolean; token?: string; reason?: string; ws?: string }
    | null;
  if (!res.ok) {
    const hint = res.status === 404 ? '；host 侧可能还没加载 SSH 路由' : '';
    throw new Error(`取票失败：HTTP ${res.status}${data?.reason ? `（${data.reason}）` : hint}`);
  }
  if (!data?.ok || !data.token) throw new Error(`取票失败：${data?.reason || '返回里没有 token'}`);
  return { token: data.token, ws: data.ws };
}

// WebSocket 只接管已有 pty 的输入输出，不会主动建 SSH 会话；
// 这里借一次读屏接口让 host 那边执行 ensure()，失败原因原样带回来。
async function requestEnsure(sessionId: string): Promise<{ ok: boolean; reason?: string }> {
  let res: Response;
  try {
    res = await fetch(api(`/api/ssh/screen?lines=1&session=${encodeURIComponent(sessionId)}`), { cache: 'no-store' });
  } catch (error) {
    const detail = error instanceof TypeError ? '网络断开' : errorText(error);
    return { ok: false, reason: `连不上堡垒机会话（${detail}）` };
  }
  const data = (await res.json().catch(() => null)) as { ok?: boolean; reason?: string } | null;
  if (!res.ok) return { ok: false, reason: `堡垒机会话：HTTP ${res.status}` };
  if (!data?.ok) return { ok: false, reason: data?.reason || '堡垒机会话没能建立' };
  return { ok: true };
}

export default function SshTerm({ sessionId, active, onStatus }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const statusRef = useRef(onStatus);
  statusRef.current = onStatus;

  const report = (patch: Partial<SshTermStatus>) => statusRef.current(sessionId, patch);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      cols: 120,
      rows: 30,
      fontFamily: '"SF Mono", "JetBrains Mono", ui-monospace, Menlo, monospace',
      fontSize: 12.5,
      cursorBlink: true,
      scrollback: 5000,
      theme: {
        background: '#242220',
        foreground: '#f6f1e6',
        cursor: '#c2763f',
        cursorAccent: '#242220',
        selectionBackground: 'rgba(194, 118, 63, 0.30)',
        selectionInactiveBackground: 'rgba(194, 118, 63, 0.16)',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    report({ phase: 'connecting', error: '' });

    let disposed = false;
    let socket: WebSocket | null = null;
    let lastUrl = '';
    let retryTimer: number | null = null;
    let resizeTimer: number | null = null;
    let sentCols = 0;
    let sentRows = 0;
    let kicked = false;

    const send = (message: unknown) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    };

    // 贴合容器尺寸；tab 被隐藏时容器是 0，跳过，切回来 ResizeObserver 会再叫一次
    const fitNow = () => {
      if (disposed || host.clientWidth < 40 || host.clientHeight < 40) return;
      try {
        fit.fit();
      } catch {
        return;
      }
      const cols = Math.max(MIN_COLS, Math.min(MAX_COLS, term.cols));
      const rows = Math.max(MIN_ROWS, Math.min(MAX_ROWS, term.rows));
      if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
      report({ cols, rows });
      if (cols !== sentCols || rows !== sentRows) {
        sentCols = cols;
        sentRows = rows;
        // 拖动窗口时 resize 来得很密，防抖 150ms 再通知 pty
        if (resizeTimer !== null) window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
          resizeTimer = null;
          send({ t: 'resize', cols, rows });
        }, 150);
      }
    };

    fitRef.current = fitNow;
    const observer = new ResizeObserver(() => fitNow());
    observer.observe(host);
    fitNow();

    const dropSocket = () => {
      const old = socket;
      socket = null;
      if (!old) return;
      old.onclose = null;
      old.onmessage = null;
      try { old.close(); } catch { /* 已经关了 */ }
    };

    const scheduleRetry = () => {
      if (disposed) return;
      report({ phase: 'reconnecting' });
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      retryTimer = window.setTimeout(() => { retryTimer = null; void connect(); }, RETRY_MS);
    };

    const ensureSession = async () => {
      const result = await requestEnsure(sessionId);
      if (disposed) return;
      if (!result.ok) {
        report({ error: result.reason ?? '堡垒机会话没能建立', connectedAt: null });
        dropSocket();
        scheduleRetry();
      }
    };

    const connect = async () => {
      if (disposed) return;
      let ticket: Ticket;
      try {
        ticket = await fetchTicket(sessionId);
      } catch (fetchError) {
        if (disposed) return;
        report({ error: errorText(fetchError) });
        scheduleRetry();
        return;
      }
      if (disposed) return;

      const fallback = wsUrl('/ssh/stream');
      const base = ticket.ws || fallback;
      const url = `${base}?t=${encodeURIComponent(ticket.token)}&session=${encodeURIComponent(sessionId)}`;
      lastUrl = url;
      const ws = new WebSocket(url);
      socket = ws;
      kicked = false;
      let opened = false;

      ws.onopen = () => {
        opened = true;
        sentCols = 0;
        sentRows = 0;
        // 重连后 host 会回放屏幕，先清掉本地旧的，避免重复粘贴一段
        try { term.reset(); } catch { /* 终端还没准备好 */ }
        fitNow();
      };

      ws.onmessage = (event) => {
        let message: unknown;
        try { message = JSON.parse(String(event.data)); } catch { return; }
        if (!message || typeof message !== 'object') return;
        const data = message as { t?: string; d?: unknown; connected?: unknown; reason?: unknown; lastError?: unknown };
        if (data.t === 'out' && typeof data.d === 'string') { term.write(data.d); return; }
        if (data.t !== 'status') return;
        if (data.connected === true) {
          kicked = false;
          report({ phase: 'connected', error: '', connectedAt: Date.now() });
          return;
        }
        report({ phase: 'reconnecting', connectedAt: null });
        const reason = typeof data.reason === 'string' && data.reason
          ? data.reason
          : typeof data.lastError === 'string' && data.lastError ? data.lastError : '';
        if (reason) report({ error: reason });
        if (!kicked) { kicked = true; void ensureSession(); }
      };

      ws.onclose = () => {
        if (disposed || socket !== ws) return;
        socket = null;
        report({ phase: 'reconnecting', connectedAt: null, error: opened ? '终端流已断开，正在重连' : `连不上终端流：${lastUrl.replace(/\?t=[^&]*/, '?t=…')}` });
        scheduleRetry();
      };
      ws.onerror = () => { /* 浏览器不暴露握手失败的原因，统一交给 onclose 收尾 */ };
    };

    term.onData((data) => send({ t: 'in', d: data }));
    void connect();

    return () => {
      disposed = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      observer.disconnect();
      fitRef.current = null;
      dropSocket();
      term.dispose();
      termRef.current = null;
    };
  }, [sessionId]);

  // 切到这个 tab / 页面重新可见时：补一次 fit 并聚焦（容器尺寸从 0 变回来时 ResizeObserver 不一定触发）
  useEffect(() => {
    if (!active) return;
    const term = termRef.current;
    if (!term) return;
    const frame = window.requestAnimationFrame(() => {
      try { fitRef.current?.(); } catch { /* 尺寸还没准备好 */ }
      try { term.focus(); } catch { /* 还没准备好 */ }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active]);

  return <div className={`ssh-term-session${active ? ' is-active' : ''}`} ref={hostRef} />;
}
