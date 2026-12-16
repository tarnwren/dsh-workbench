// 工作台对话/@ 相关的公共类型（AskDock / AtMenu / MentionChips 共用，避免循环引用）

export type AtItem = {
  kind: 'db' | 'schema' | 'table' | 'node' | 'asset';
  name: string;
  full: string;
  where?: string;
};

export type Mention = { kind: AtItem['kind']; full: string; name: string };

export const MentionLabel: Record<AtItem['kind'], string> = {
  db: '库',
  schema: 'schema',
  table: '表',
  node: '节点',
  asset: '机器',
};

export const LEVEL_NAME: Record<number, string> = { 0: '连接', 1: '库', 2: 'schema', 3: '表' };
