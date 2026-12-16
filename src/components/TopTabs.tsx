export type TopTab = 'db' | 'ssh' | 'release' | 'board' | 'history';

const TABS: { id: TopTab; label: string }[] = [
  { id: 'ssh', label: '服务器' },
  { id: 'release', label: '发版' },
  { id: 'db', label: '数据库' },
  { id: 'board', label: '看板' },
  { id: 'history', label: '历史' },
];

type Props = {
  active: TopTab;
  onChange: (tab: TopTab) => void;
  /** 执行通道里有多少条命令在等确认（>0 时顶部亮一个角标） */
  awaiting?: number;
  onAwaitingClick?: () => void;
  /** 发版页里有多少个任务在等确认（挂在「发版」页签上的角标） */
  releaseAwaiting?: number;
};

export default function TopTabs({ active, onChange, awaiting = 0, onAwaitingClick, releaseAwaiting = 0 }: Props) {
  return (
    <nav className="topnav" role="tablist" aria-label="一级导航">
      {TABS.map((tab) => (
        <button
          key={tab.id}
          type="button"
          role="tab"
          aria-selected={active === tab.id}
          className={`tnav${active === tab.id ? ' on' : ''}`}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
          {tab.id === 'release' && releaseAwaiting > 0 && (
            <span className="release-badge" title={`${releaseAwaiting} 个发版等你确认`}>{releaseAwaiting}</span>
          )}
        </button>
      ))}
      {awaiting > 0 && (
        <button
          type="button"
          className="tnav-awaiting"
          title="有命令在等你确认，点一下去服务器页的「乐遇操作」"
          onClick={onAwaitingClick}
        >
          乐遇有 {awaiting} 条待确认
        </button>
      )}
    </nav>
  );
}
