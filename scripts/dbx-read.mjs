#!/usr/bin/env node
// dbx-read.mjs —— 只读探明 DBX 桌面应用的本地 SQLite（dbx.db）里存了什么。
// 用法：node scripts/dbx-read.mjs           （JSON 打到 stdout）
//      DBX_DB=/别的/路径/dbx.db node scripts/dbx-read.mjs
//
// 安全边界：
//   1. 只读打开（URI ?mode=ro + readOnly + PRAGMA query_only），不建表、不写、不 checkpoint；
//   2. 不会输出任何口令：connections 的 password 字段、connection_secrets 的值一律不碰；
//   3. 输出全部排序，可重复跑。
//
// 注意：只读连接会读到 WAL 里已提交的内容（不设 immutable=1，否则会忽略 WAL 导致看到旧数据）。

import { DatabaseSync } from 'node:sqlite';
import { existsSync, statSync } from 'node:fs';

const DB_PATH = process.env.DBX_DB ?? (process.env.HOME || '') + '/Library/Application Support/com.dbx.app/dbx.db';

// 表名/列名命中这些词的，视为「可能缓存了表结构」
const SCHEMA_HINT = /schema|table|column|metadata|ddl|struct|catalog/i;
// 名字命中这些的，值不输出，只报形态
const SECRET_HINT = /pass|secret|token|credential|private|apikey|auth/i;

// db_type → 方言家族。瀚高（highgo）是 PG 系。
const DIALECT_OF = {
  postgres: 'PostgreSQL',
  highgo: 'PostgreSQL',
  mysql: 'MySQL',
  tdengine: 'Other',
  mq: 'Other',
  mqtt: 'Other',
};

function openReadOnly(path) {
  const uri = `file:${encodeURI(path)}?mode=ro`;
  const db = new DatabaseSync(uri, { readOnly: true });
  db.exec('PRAGMA query_only = 1'); // 双保险：连接层也拒绝写
  return db;
}

function tableNames(db) {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .all()
    .map((r) => r.name);
}

function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_info("${table}")`).all();
}

function countRows(db, table) {
  return db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n;
}

// 只描述值的结构，不回显值本身：字符串只说长度，密文/口令一律不落地。
const MAX_SHAPE_DEPTH = 3;

function shapeOf(value, depth = 0) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return `string(${value.length})`;
  if (Array.isArray(value)) {
    return {
      type: 'array',
      length: value.length,
      item: value.length && depth < MAX_SHAPE_DEPTH ? shapeOf(value[0], depth + 1) : 'unknown',
    };
  }
  const keys = Object.keys(value).sort();
  if (depth >= MAX_SHAPE_DEPTH) return { type: 'object', keys };
  return {
    type: 'object',
    keys: keys.map((k) => ({
      key: k,
      value: SECRET_HINT.test(k) ? '<redacted>' : shapeOf(value[k], depth + 1),
    })),
  };
}

// *_json / payload 列是塞了 JSON 的字符串：解析后只报形状，不报内容
function shapeOfJsonColumn(value) {
  if (typeof value !== 'string') return shapeOf(value);
  try {
    const parsed = JSON.parse(value);
    return { type: 'json-string', length: value.length, shape: shapeOf(parsed, 1) };
  } catch {
    return `string(${value.length})`;
  }
}

function shapeOfRow(row) {
  return Object.fromEntries(
    Object.keys(row)
      .sort()
      .map((k) => {
        if (SECRET_HINT.test(k)) return [k, '<redacted>'];
        if (/_json$|^payload$/.test(k)) return [k, shapeOfJsonColumn(row[k])];
        return [k, shapeOf(row[k])];
      }),
  );
}

// 顶层键出现次数：判断 config_json 里到底有哪些字段（只报键，不报值）
function keyFrequency(rows, pick) {
  const freq = {};
  for (const row of rows) {
    let parsed;
    try {
      parsed = pick(row);
    } catch {
      freq['<parse-error>'] = (freq['<parse-error>'] ?? 0) + 1;
      continue;
    }
    for (const k of Object.keys(parsed ?? {})) freq[k] = (freq[k] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(freq).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
}

// 判断口令形态：只看长度/字符集/熵，绝不回显
function entropyPerChar(text) {
  const freq = {};
  for (const ch of text) freq[ch] = (freq[ch] ?? 0) + 1;
  let h = 0;
  for (const n of Object.values(freq)) {
    const p = n / text.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function connectionRows(rawRows) {
  return rawRows
    .map((row) => {
      const cfg = JSON.parse(row.config_json);
      return {
        id: row.id,
        name: cfg.name ?? null,
        db_type: cfg.db_type ?? null,
        host: cfg.host ?? null,
        port: cfg.port ?? null,
        database: cfg.database ?? null,
        ssl: cfg.ssl ?? null,
        // 方言判定证据（不涉及口令）
        dialect: DIALECT_OF[cfg.db_type] ?? 'Other',
        dialectEvidence: {
          db_type: cfg.db_type ?? null,
          driver_profile: cfg.driver_profile ?? null,
          productName: cfg.database_info?.productName ?? null,
        },
        hasPasswordField: Object.hasOwn(cfg, 'password'),
        passwordEmpty: cfg.password === '',
      };
    })
    .sort((a, b) => `${a.name}\u0000${a.id}`.localeCompare(`${b.name}\u0000${b.id}`));
}

// 口令/密钥表：只统计形态
function secretsReport(db, tables) {
  if (!tables.includes('connection_secrets')) return { exists: false };
  const rows = db.prepare('SELECT connection_id, key, secret, secret_enc FROM connection_secrets').all();
  const byKeyGroup = {};
  for (const r of rows) {
    // transport_layers.<uuid>.ssh_password → transport_layers.*.ssh_password
    const group = r.key.replace(/transport_layers\.[0-9a-f-]{36}\./i, 'transport_layers.*.');
    byKeyGroup[group] = (byKeyGroup[group] ?? 0) + 1;
  }
  const encs = rows.map((r) => r.secret_enc).filter((v) => typeof v === 'string' && v !== '');
  const plainCols = rows.map((r) => r.secret).filter((v) => typeof v === 'string' && v !== '');
  const segLengths = {};
  for (const e of encs) {
    const sig = e.split('.').map((p) => p.length).join('+');
    segLengths[sig] = (segLengths[sig] ?? 0) + 1;
  }
  const entropies = encs.map(entropyPerChar).sort((a, b) => a - b);
  return {
    exists: true,
    rows: rows.length,
    byKeyGroup: Object.fromEntries(Object.entries(byKeyGroup).sort((a, b) => b[1] - a[1])),
    // secret 列（旧版明文字段）是否还装着值
    plaintextColumnPopulated: plainCols.length,
    // secret_enc 列（当前使用）占用行数
    encryptedColumnPopulated: encs.length,
    encryptedShape: {
      separatorParts: encs.length ? encs[0].split('.').length : 0,
      segmentLengths: Object.fromEntries(Object.entries(segLengths).sort((a, b) => b[1] - a[1])),
      medianEntropyBitsPerChar: entropies.length ? Number(entropies[Math.floor(entropies.length / 2)].toFixed(2)) : null,
    },
  };
}

// schema_cache 摘要：只报种类和「有没有列定义」，不贴 DDL 原文
function schemaCacheDigest(db) {
  const rows = db.prepare('SELECT cache_key, payload_json, byte_size FROM schema_cache ORDER BY cache_key').all();
  const byKind = {};
  const conns = new Set();
  let ddlEntries = 0;
  let ddlWithColumns = 0;
  let treeWithTableNames = 0;

  for (const row of rows) {
    let kind = 'other';
    if (row.cache_key.startsWith('dbx:quick-open-metadata')) kind = 'quick-open-metadata';
    else if (row.cache_key.startsWith('object-ddl:')) kind = 'object-ddl';
    else if (/objects-grouped|objects-v9/.test(row.cache_key)) kind = 'objects-grouped';
    else if (/schemas-v3/.test(row.cache_key)) kind = 'schemas';
    else if (/databases-v3/.test(row.cache_key)) kind = 'databases';
    byKind[kind] = (byKind[kind] ?? 0) + 1;

    const conn = row.cache_key.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (conn) conns.add(conn[0]);

    let payload = null;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    if (kind === 'object-ddl') {
      ddlEntries += 1;
      // 有 "列名" 类型 的形式 = 真的缓存了字段定义
      if (typeof payload?.ddl === 'string' && /^\s*"[^"]+"\s+[a-z]/m.test(payload.ddl)) ddlWithColumns += 1;
    }
    if (Array.isArray(payload?.children) && payload.children.some((c) => c?.label || c?.tableName)) {
      treeWithTableNames += 1;
    }
  }

  return {
    rows: rows.length,
    byKind: Object.fromEntries(Object.entries(byKind).sort((a, b) => b[1] - a[1])),
    distinctConnections: conns.size,
    objectDdlEntries: ddlEntries,
    ddlContainsColumnDefinitions: ddlWithColumns > 0,
    ddlEntriesWithColumns: ddlWithColumns,
    objectTreesWithTableNames: treeWithTableNames,
    totalBytes: rows.reduce((s, r) => s + (r.byte_size ?? 0), 0),
  };
}

function main() {
  if (!existsSync(DB_PATH)) throw new Error(`找不到数据库文件：${DB_PATH}`);
  const before = ['', '-wal', '-shm']
    .map((s) => DB_PATH + s)
    .filter(existsSync)
    .map((p) => ({ path: p.slice(DB_PATH.length) || 'dbx.db', size: statSync(p).size, mtimeMs: statSync(p).mtimeMs }));

  const db = openReadOnly(DB_PATH);
  const tables = tableNames(db);

  const fileInfo = {
    path: DB_PATH,
    bytes: statSync(DB_PATH).size,
    journalMode: db.prepare('PRAGMA journal_mode').get().journal_mode,
    schemaVersion: db.prepare('PRAGMA user_version').get().user_version,
    walPresent: existsSync(`${DB_PATH}-wal`),
    openMode: 'file:...?mode=ro + readOnly:true + PRAGMA query_only=1',
  };

  const allTables = tables.map((name) => ({
    name,
    rows: countRows(db, name),
    columns: columnsOf(db, name).map((c) => c.name),
  }));

  // 候选：表名或列名命中 schema/table/column/metadata/ddl/struct
  const candidates = allTables
    .filter((t) => SCHEMA_HINT.test(t.name) || t.columns.some((c) => SCHEMA_HINT.test(c)))
    .map((t) => t.name);

  const samples = {};
  for (const table of candidates) {
    const rows = db.prepare(`SELECT * FROM "${table}" LIMIT 2`).all();
    samples[table] = rows.map(shapeOfRow);
  }

  const rawConnections = db.prepare('SELECT id, config_json FROM connections').all();
  const connections = connectionRows(rawConnections);
  const dialectCounts = {};
  for (const c of connections) dialectCounts[c.dialect] = (dialectCounts[c.dialect] ?? 0) + 1;

  const byType = {};
  for (const c of connections) byType[c.db_type] = (byType[c.db_type] ?? 0) + 1;

  const result = {
    file: fileInfo,
    tables: allTables,
    connections,
    connectionConfigKeys: keyFrequency(rawConnections, (r) => JSON.parse(r.config_json)),
    secrets: secretsReport(db, tables),
    schemaStorage: {
      candidates,
      samples,
      schemaCache: tables.includes('schema_cache') ? schemaCacheDigest(db) : { exists: false },
      // 空表也要点出来：这些名字看着像缓存，但当前一行都没有
      emptyCandidates: candidates.filter((t) => countRows(db, t) === 0),
    },
    dialects: {
      rule: 'db_type: postgres/highgo → PostgreSQL, mysql → MySQL, 其余(mq/mqtt/tdengine) → Other',
      counts: Object.fromEntries(Object.entries(dialectCounts).sort((a, b) => b[1] - a[1])),
      countsByDbType: Object.fromEntries(Object.entries(byType).sort((a, b) => b[1] - a[1])),
    },
  };

  db.close();

  const after = ['', '-wal', '-shm']
    .map((s) => DB_PATH + s)
    .filter(existsSync)
    .map((p) => ({ path: p.slice(DB_PATH.length) || 'dbx.db', size: statSync(p).size, mtimeMs: statSync(p).mtimeMs }));
  result.file.noWriteVerified = JSON.stringify(before) === JSON.stringify(after);

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main();
