import { useEffect, useRef, useState } from 'react';
import { ConfigProvider, theme } from 'antd';
import { api } from './api';
import AskDock from './components/AskDock';
import Release from './views/Release';
import EnvBar from './components/EnvBar';
import TopTabs, { type TopTab } from './components/TopTabs';
import Board from './views/Board';
import DB, { type DbAsk } from './views/DB';
import History from './views/History';
import SSH, { type SshAsk } from './views/SSH';
import WorkbenchLayout from './components/WorkbenchLayout';
import RightRail from './components/RightRail';
import './components/wb3.css';

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

// 上次停在哪个页签：刷新/重进工作台时恢复（只认四个合法值，否则回数据库页）
const TAB_KEY = 'wb.tab';
const TABS = ['db', 'ssh', 'release', 'board', 'history'] as const;
function readTab(): TopTab {
  const saved = localStorage.getItem(TAB_KEY);
  return (TABS as readonly string[]).includes(saved || '') ? (saved as TopTab) : 'db';
}

// 顶部状态栏的日期：真实当天，不写死
function today() {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${WEEKDAYS[now.getDay()]}`;
}

/** 上下两块的分割：默认上面 3、下面 1（75% / 25%），拖中间那条线改。 */
function useSplit() {
  const [split, setSplit] = useState<number>(() => {
    const saved = Number(localStorage.getItem('wb.split'));
    return Number.isFinite(saved) && saved >= 20 && saved <= 90 ? saved : 75;
  });
  const rootRef = useRef<HTMLDivElement>(null);

  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const root = rootRef.current;
    if (!root) return;
    const rect = root.getBoundingClientRect();
    const move = (ev: PointerEvent) => {
      const pct = ((ev.clientY - rect.top) / rect.height) * 100;
      setSplit(Math.min(90, Math.max(20, pct)));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setSplit((v) => { localStorage.setItem('wb.split', String(Math.round(v))); return v; });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  return { split, setSplit, startDrag, rootRef };
}

export default function App() {
  const { rootRef } = useSplit();
  const [tab, setTab] = useState<TopTab>(readTab);
  // 执行通道里有没有在等爸确认的任务：不管当前在哪个页签都在顶部提示，点一下跳到服务器页
  const [opsAwaiting, setOpsAwaiting] = useState(0);
  const [releaseAwaiting, setReleaseAwaiting] = useState(0);
  // 执行通道忙（等确认或正在跑）：服务器页会临时降低同时在线连接数，避免抢 JMS 并发
  const [opsBusy, setOpsBusy] = useState(0);
  useEffect(() => {
    localStorage.setItem(TAB_KEY, tab);
  }, [tab]);
  useEffect(() => {
    let cancelled = false;
    const pull = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const r = await fetch(api('/api/agent/status'), { cache: 'no-store' });
        const d = await r.json();
        if (cancelled || !d?.ok) return;
        const tasks = (d.tasks || []) as { status?: string }[];
        setOpsAwaiting(tasks.filter((t) => t.status === 'awaiting').length);
        setOpsBusy(tasks.filter((t) => t.status === 'awaiting' || t.status === 'running').length);
      } catch { /* 下次再拉 */ }
      try {
        const rr = await fetch(api('/api/release/active'), { cache: 'no-store' });
        const rd = await rr.json();
        if (!cancelled && rd?.ok) {
          setReleaseAwaiting((rd.tasks || []).filter((t: any) => t.status === 'awaiting_deploy').length);
        }
      } catch { /* 下次再拉 */ }
    };
    void pull();
    const timer = window.setInterval(pull, 3000);
    const onVisible = () => { if (document.visibilityState === 'visible') void pull(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { cancelled = true; window.clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, []);
  const [dbAsk, setDbAsk] = useState<DbAsk | null>(null);
  const [sshAsk, setSshAsk] = useState<SshAsk | null>(null);
  const askSeq = useRef(0);

  // 看板里点一行会先派发 wb-tab，切到对应页再干活
  useEffect(() => {
    const onTab = (e: Event) => {
      const next = (e as CustomEvent<'db' | 'ssh' | 'board'>).detail;
      if (next === 'db' || next === 'ssh' || next === 'board') setTab(next);
    };
    window.addEventListener('wb-tab', onTab);
    return () => window.removeEventListener('wb-tab', onTab);
  }, []);

  // 解析悬浮框里的引用：@pg:连接.模式.表 / @ssh:服务器或分组
  const handleAsk = (text: string) => {
    const key = ++askSeq.current;

    const dbRef = text.match(/@pg:([^\s]+)/i);
    if (dbRef) {
      const parts = dbRef[1].split('.');
      // 支持三种写法：连接.库.schema.表 / 连接.schema.表 / schema.表
      const target: NonNullable<DbAsk['target']> | null =
        parts.length >= 4
          ? { connectionId: parts[0], db: parts[1], schema: parts[2], table: parts[3] }
          : parts.length === 3
            ? { connectionId: parts[0], schema: parts[1], table: parts[2] }
            : parts.length === 2
              ? { schema: parts[0], table: parts[1] }
              : null;

      setDbAsk({ key, text, target });
      setTab('db');
      return;
    }

    const sshRef = text.match(/@ssh:([^\s]+)/i);
    if (sshRef) {
      const path = sshRef[1];
      setSshAsk({ key, text, name: path.split('/').pop() ?? path });
      setTab('ssh');
      return;
    }

    // 没带引用：留在当前页，把问题当上下文记下来
    if (tab === 'db') setDbAsk({ key, text, target: null });
    else setSshAsk({ key, text, name: '' });
  };

  return (
    <ConfigProvider
      theme={{
        algorithm: theme.darkAlgorithm,
        token: {
          colorPrimary: '#c2763f',
          colorBgBase: '#242220',
          colorBgContainer: '#2a2724',
          colorBorder: '#403933',
          colorText: '#f6f1e6',
          colorTextSecondary: '#b6ad9f',
          borderRadius: 5,
          fontSize: 13,
          fontFamily: '"PingFang SC","Hiragino Sans GB",system-ui,sans-serif',
        },
      }}
    >
    <div className="app" ref={rootRef}>
      <header className="bar">
        <span className="brand">
          <span className="dot" />
          工作台
        </span>
        <span>
          工作区 <b>~/work</b>
        </span>
        <span className="right">
          <span>{today()}</span>
        </span>
      </header>

      <TopTabs
        active={tab}
        onChange={setTab}
        awaiting={opsAwaiting}
        onAwaitingClick={() => setTab('ssh')}
        releaseAwaiting={releaseAwaiting}
      />

      <EnvBar />

      <WorkbenchLayout
        isSsh={tab === 'ssh'}
        main={(
          <main className="page-wrap">
            <div className="view" hidden={tab !== 'db'}>
              <DB ask={dbAsk} />
            </div>
            <div className="view" hidden={tab !== 'ssh'}>
              <SSH ask={sshAsk} opsBusy={opsBusy} />
            </div>
            <div className="view" hidden={tab !== 'release'}>
              <Release />
            </div>
            <div className="view" hidden={tab !== 'board'}>
              <Board />
            </div>
            <div className="view" hidden={tab !== 'history'}>
              <History />
            </div>
          </main>
        )}
        right={(
          <RightRail>
            <AskDock onAsk={handleAsk} tab={tab} />
          </RightRail>
        )}
      />
    </div>
    </ConfigProvider>
  );
}
