// refresh-columns.mjs —— 局部重抓「表字段」缓存，并同步语义列索引。
// 用法：node scripts/refresh-columns.mjs --conn <连接id> [--db <库名>] [--table <表名>]
//
// 行为：
//   1. 只查 information_schema.columns（MySQL 的 column_comment 内联取；PG 另查 pg_description）；
//   2. 把结果合并回 data/columns/<连接id>.json：指定范围外的表原样保留；
//   3. 按现有索引约定重建 data/semantic/columns.idx.tsv 中该连接的行（其余连接的行原样不动）；
//   4. 写字段缓存前先把旧文件备份成 <id>.json.bak；任何一步失败都不改原文件。
//
// 安全边界：所有 SQL 只读 information_schema / pg_catalog；日志只有连接 id / 库 / 表 /
// 行数 / 耗时，不打印 SQL 原文，也不打印任何连接口令（连接凭据由 dbx 自己管）。
//
// 索引约定（与仓库里现有的 136 万行 columns.idx.tsv 对齐）：
//   - 只收注释非空的列（语义索引是给「按中文注释找表」用的）；
//   - 注释里的空白字符全部去掉（换行、空格），保证一行一条、TSV 不被撑破；
//   - 行内顺序：连接 id（升序）→ 库.schema.表（升序）→ 字段（按缓存里的字段顺序）。

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { DshMcpClient } from './mcp-dbx-client.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_PATH = path.join(ROOT, 'data/schema/index.json');
const COLUMNS_DIR = path.join(ROOT, 'data/columns');
const IDX_PATH = path.join(ROOT, 'data/semantic/columns.idx.tsv');

const PAGE_SIZE = 1000; // dbx_execute_query 单次上限
const CELL_LIMIT = 4000; // 单格字符上限，base64 载荷要装得下
const QUERY_TIMEOUT_MS = 180_000;
const MAX_TEXT = 500; // 注释 / 默认值各截到 500 字（与 fetch-columns.mjs 一致）
const MAX_PAGES = 10_000;

const START = Date.now();

const USAGE = `用法：node scripts/refresh-columns.mjs --conn <连接id> [--db <库名>] [--table <表名>]

  --conn   必填，连接 id（见 data/schema/index.json）
  --db     可选，只重抓这个库；不传则整个连接
  --table  可选，只重抓这张表（按表名精确匹配）；不传则范围内的全部表

例：node scripts/refresh-columns.mjs --conn <connection-id> --db <db> --table <table>`;

class UsageError extends Error {}

// 结构化日志：一行一个 JSON，不拼 SQL、不拼口令
function log(event, fields = {}) {
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);
}

// dbx 的错误里可能带 SQL 原文，落日志前抹掉
const SQL_TEXT = /\b(select|with|insert|update|delete)\b[\s\S]{20,}/i;
function safeError(error) {
  const message = String(error?.message ?? error)
    .replace(/\s+/g, ' ')
    .trim();
  if (SQL_TEXT.test(message)) return `${error?.name ?? 'Error'}: 查询失败（SQL 原文已省略）`;
  return message.slice(0, 300);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--conn' || arg === '--db' || arg === '--table') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new UsageError(`${arg} 需要一个值`);
      opts[arg.slice(2)] = value;
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new UsageError(`未知参数：${arg}`);
    }
  }
  return opts;
}

// ---------- SQL（与 fetch-columns.mjs 同款，只多了表名过滤） ----------

const dialectOf = (dbType) => {
  if (dbType === 'postgres' || dbType === 'highgo') return 'pg';
  if (dbType === 'mysql') return 'mysql';
  return null;
};

// 字面量转义：PG 标准字符串里反斜杠就是反斜杠；MySQL 里反斜杠是转义符，要加倍
const literal = (value, dialect) => {
  const text = String(value);
  const escaped =
    dialect === 'mysql' ? text.replace(/\\/g, '\\\\').replace(/'/g, "''") : text.replace(/'/g, "''");
  return `'${escaped}'`;
};

// 超长文本截断，仍标出截断
const clampExpr = (expr) =>
  `case when length(${expr}) > ${MAX_TEXT} then left(${expr}, ${MAX_TEXT}) || '…' else ${expr} end`;

const payloadExpr = (dialect, cols) =>
  dialect === 'mysql'
    ? `to_base64(cast(json_array(${cols.join(', ')}) as char)) as p`
    : `encode(convert_to(json_build_array(${cols.join(', ')})::text, 'UTF8'), 'base64') as p`;

const pgSchemaFilter = (alias, column) => [
  `${alias}.${column} not in ('pg_catalog','information_schema')`,
  `${alias}.${column} not like '\\_timescaledb%'`,
  `${alias}.${column} not like 'pg\\_%'`,
];

// 键集分页：显式三段比较，MySQL / PG 都能用
const keyset = (schemaCol, tableCol, ordCol, cursor, dialect) => {
  if (!cursor) return null;
  const [schema, table, ordinal] = cursor;
  const S = literal(schema, dialect);
  const T = literal(table, dialect);
  return `(${schemaCol} > ${S} or (${schemaCol} = ${S} and ${tableCol} > ${T}) or (${schemaCol} = ${S} and ${tableCol} = ${T} and ${ordCol} > ${ordinal}))`;
};

function columnsSql(dialect, { database, table, cursor }) {
  const cols = [
    'c.table_schema',
    'c.table_name',
    'c.column_name',
    'c.data_type',
    'c.is_nullable',
    clampExpr(dialect === 'mysql' ? 'c.column_default' : 'c.column_default::text'),
    dialect === 'mysql' ? clampExpr('c.column_comment') : 'null::text',
    'c.ordinal_position',
  ];

  const where = [];
  if (dialect === 'mysql') {
    where.push(`c.table_schema = ${literal(database, dialect)}`);
  } else {
    where.push(...pgSchemaFilter('c', 'table_schema'));
  }
  if (table) where.push(`c.table_name = ${literal(table, dialect)}`);
  const cursorPredicate = keyset('c.table_schema', 'c.table_name', 'c.ordinal_position', cursor, dialect);
  if (cursorPredicate) where.push(cursorPredicate);

  return `select ${payloadExpr(dialect, cols)}
from information_schema.columns c
where ${where.join('\n  and ')}
order by c.table_schema, c.table_name, c.ordinal_position
limit ${PAGE_SIZE}`;
}

// PG 的字段注释只在 pg_catalog 里；有注释的字段通常很少，单独一趟比每页都做连接便宜
function pgCommentSql({ table, cursor }) {
  const where = ['d.objsubid > 0', ...pgSchemaFilter('n', 'nspname')];
  if (table) where.push(`cl.relname = ${literal(table, 'pg')}`);
  const cursorPredicate = keyset('n.nspname', 'cl.relname', 'a.attnum', cursor, 'pg');
  if (cursorPredicate) where.push(cursorPredicate);
  const cols = ['n.nspname', 'cl.relname', 'a.attname', clampExpr('d.description'), 'a.attnum'];
  return `select ${payloadExpr('pg', cols)}
from pg_catalog.pg_description d
join pg_catalog.pg_class cl on cl.oid = d.objoid
join pg_catalog.pg_namespace n on n.oid = cl.relnamespace
join pg_catalog.pg_attribute a on a.attrelid = cl.oid and a.attnum = d.objsubid
where ${where.join('\n  and ')}
order by n.nspname, cl.relname, a.attnum
limit ${PAGE_SIZE}`;
}

// ---------- 取数 ----------

// DBX 的结果是 markdown 表，单元格按 ~60 字符折行。
// 载荷统一 base64（无换行、无竖线、无空格），折行后「去空白再拼」即可无损还原。
function parsePayloadRows(text) {
  const rows = [];
  let buffer = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('|')) {
      if (buffer !== null) rows.push(buffer);
      buffer = line;
    } else if (buffer !== null) {
      if (line.startsWith('(')) {
        rows.push(buffer);
        buffer = null;
        break;
      }
      buffer += line;
    }
  }
  if (buffer !== null) rows.push(buffer);

  const parsed = [];
  for (const row of rows.slice(2)) {
    const inner = row.slice(1, row.lastIndexOf('|')).replace(/\s+/g, '');
    if (!inner) continue;
    parsed.push(JSON.parse(Buffer.from(inner, 'base64').toString('utf8')));
  }
  return parsed;
}

const stripLineBreaks = (value) =>
  typeof value === 'string' ? value.replace(/[\r\n]+/g, '') : value;

async function runQuery(client, connectionId, database, sql) {
  if (!/^\s*select\b/i.test(sql)) throw new Error('拒绝执行非 select 语句');
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const result = await client.callTool(
        'dbx_execute_query',
        { connection_id: connectionId, database, sql, max_rows: PAGE_SIZE, cell_char_limit: CELL_LIMIT },
        { timeoutMs: QUERY_TIMEOUT_MS },
      );
      return parsePayloadRows((result.content ?? []).map((item) => item.text ?? '').join(''));
    } catch (error) {
      lastError = error;
      log('query_retry', { connectionId, database, attempt, error: safeError(error) });
      if (attempt === 2) break;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }
  throw lastError;
}

// 翻页取全：游标取自上一页最后一行
async function fetchAllPages(client, connectionId, database, buildSql, cursorOf) {
  const rows = [];
  let cursor = null;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const pageRows = await runQuery(client, connectionId, database, buildSql(cursor));
    rows.push(...pageRows);
    if (pageRows.length < PAGE_SIZE) return rows;
    const next = cursorOf(pageRows[pageRows.length - 1]);
    if (!next) return rows;
    cursor = next;
  }
  throw new Error(`分页超过 ${MAX_PAGES} 页，已中止`);
}

const commentKey = (schema, table, column) => `${schema}\u0000${table}\u0000${column}`;

// 一个库：字段 + （PG）注释，返回 { 表键: 字段数组 }
async function fetchDatabase(client, connectionId, dialect, database, table) {
  const rows = await fetchAllPages(
    client,
    connectionId,
    database,
    (cursor) => columnsSql(dialect, { database, table, cursor }),
    (last) => [last[0], last[1], last[7]],
  );

  let comments = null;
  if (dialect === 'pg') {
    const commentRows = await fetchAllPages(
      client,
      connectionId,
      database,
      (cursor) => pgCommentSql({ table, cursor }),
      (last) => [last[0], last[1], last[4]],
    );
    if (commentRows.length) {
      comments = new Map();
      for (const [schema, tableName, column, text] of commentRows) {
        if (typeof text === 'string' && text !== '') comments.set(commentKey(schema, tableName, column), text);
      }
    }
  }

  const tables = new Map();
  for (const [schemaRaw, tableRaw, columnRaw, dataType, isNullable, columnDefault, inlineComment] of rows) {
    const schema = stripLineBreaks(schemaRaw);
    const tableName = stripLineBreaks(tableRaw);
    const column = stripLineBreaks(columnRaw);
    const key = `${database}.${schema}.${tableName}`;
    const fromCatalog = comments?.get(commentKey(schemaRaw, tableRaw, columnRaw)) ?? null;
    const comment = fromCatalog ?? (typeof inlineComment === 'string' && inlineComment !== '' ? inlineComment : null);
    if (!tables.has(key)) tables.set(key, []);
    tables.get(key).push({
      name: column,
      type: dataType,
      nullable: String(isNullable).toUpperCase() === 'YES',
      default: columnDefault ?? null,
      comment: comment || null,
    });
  }

  return { tables, rowCount: rows.length };
}

// ---------- 合并 ----------

// --db / --table 决定「哪些老表会被新数据替换」，范围外原样保留
function scopeMatcher({ db, table }) {
  return (key) => {
    if (db && key.split('.')[0] !== db) return false;
    if (table && key.split('.').pop() !== table) return false;
    return true;
  };
}

function mergeColumns(oldColumns, fetched, scope) {
  const merged = {};
  for (const [key, columns] of Object.entries(oldColumns)) {
    if (!scope(key)) merged[key] = columns;
  }
  for (const [key, columns] of fetched) merged[key] = columns;
  // 固定顺序，保证输出稳定、和旧缓存可比对
  return Object.fromEntries(Object.entries(merged).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// 按仓库现有约定生成该连接的全部索引行
function buildIndexRows(connId, columns) {
  const rows = [];
  for (const [table, fields] of Object.entries(columns)) {
    for (const field of fields) {
      const comment = typeof field.comment === 'string' ? field.comment.replace(/\s+/g, '') : '';
      if (!comment) continue;
      rows.push([connId, table, field.name, field.type, comment].join('\t'));
    }
  }
  return rows;
}

// 把新行块写进索引临时文件：其它连接的行原样照抄，位置按连接 id 排序插入
async function writeIndexTemp(connId, rows, tmpPath) {
  const text = rows.length ? `${rows.join('\n')}\n` : '';
  const output = fs.createWriteStream(tmpPath);
  const input = readline.createInterface({
    input: fs.createReadStream(IDX_PATH, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  let inserted = false;
  let replaced = 0;
  try {
    for await (const line of input) {
      const tab = line.indexOf('\t');
      const lineConn = tab === -1 ? line : line.slice(0, tab);
      if (lineConn === connId) {
        if (!inserted) {
          if (!output.write(text)) await once(output, 'drain');
          inserted = true;
        }
        replaced += 1;
        continue;
      }
      if (!inserted && lineConn > connId) {
        if (!output.write(text)) await once(output, 'drain');
        inserted = true;
      }
      if (!output.write(`${line}\n`)) await once(output, 'drain');
    }
    if (!inserted) {
      if (!output.write(text)) await once(output, 'drain');
    }
    output.end();
    await finished(output);
  } catch (error) {
    input.close();
    output.destroy();
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
  return replaced;
}

// ---------- 主流程 ----------

function resolveDatabases(conn, oldPayload, dbOption) {
  if (dbOption) return [dbOption];
  const fromIndex = (conn.databases ?? []).map((entry) => entry?.name).filter(Boolean);
  if (fromIndex.length) return [...new Set(fromIndex)];
  const fromCache = oldPayload
    ? [...new Set(Object.keys(oldPayload.columns ?? {}).map((key) => key.split('.')[0]))]
    : [];
  if (fromCache.length) return fromCache;
  throw new Error('连接没有可用库，请用 --db 指定');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (!opts.conn) throw new UsageError('缺少 --conn');

  const index = readJson(INDEX_PATH);
  const conn = (index.connections ?? []).find((item) => item.id === opts.conn);
  if (!conn) throw new Error(`连接不存在（data/schema/index.json）：${opts.conn}`);
  const dialect = dialectOf(conn.dbType);
  if (!dialect) throw new Error(`不支持的数据库类型：${conn.dbType}（目前支持 postgres/highgo/mysql）`);

  fs.mkdirSync(COLUMNS_DIR, { recursive: true });
  if (!fs.existsSync(IDX_PATH)) throw new Error(`列索引不存在：${IDX_PATH}`);

  const columnsPath = path.join(COLUMNS_DIR, `${conn.id}.json`);
  const backupPath = `${columnsPath}.bak`;
  const oldPayload = fs.existsSync(columnsPath) ? readJson(columnsPath) : null;
  if (oldPayload && oldPayload.id !== conn.id) throw new Error(`字段缓存 id 与连接不一致：${columnsPath}`);
  const oldColumns = oldPayload?.columns ?? {};

  const databases = resolveDatabases(conn, oldPayload, opts.db);
  const scope = scopeMatcher({ db: opts.db, table: opts.table });
  log('start', {
    connId: conn.id,
    name: conn.name,
    dbType: conn.dbType,
    databases,
    table: opts.table ?? null,
    cachedTables: Object.keys(oldColumns).length,
  });

  const client = new DshMcpClient({ onStderr: (chunk) => log('mcp_stderr', { text: chunk.slice(0, 200) }) });
  const fetched = new Map();
  let fetchedRows = 0;
  try {
    await client.initialize();
    for (const database of databases) {
      const startedAt = Date.now();
      const result = await fetchDatabase(client, conn.id, dialect, database, opts.table);
      for (const [key, columns] of result.tables) fetched.set(key, columns);
      fetchedRows += result.rowCount;
      log('database_done', {
        connId: conn.id,
        database,
        tables: result.tables.size,
        columns: result.rowCount,
        ms: Date.now() - startedAt,
      });
    }
  } finally {
    await client.close();
  }

  if (!fetched.size) {
    throw new Error(
      `没有抓到任何字段（--db=${opts.db ?? '*'} / --table=${opts.table ?? '*'}），请检查范围；原文件未改动`,
    );
  }

  const merged = mergeColumns(oldColumns, fetched, scope);
  const removedTables = Object.keys(oldColumns).filter((key) => scope(key) && !fetched.has(key));
  const addedTables = [...fetched.keys()].filter((key) => !(key in oldColumns));
  const indexRows = buildIndexRows(conn.id, merged);

  const idxTmp = `${IDX_PATH}.tmp`;
  const jsonTmp = `${columnsPath}.tmp`;
  let replacedIndexRows = 0;
  try {
    // 1) 先把索引写到临时文件（原索引不动）——这一步失败时两个原文件都还是旧的
    replacedIndexRows = await writeIndexTemp(conn.id, indexRows, idxTmp);

    // 2) 写字段缓存：先备份旧文件，再落临时文件、原子替换
    fs.writeFileSync(jsonTmp, `${JSON.stringify({ id: conn.id, generatedAt: new Date().toISOString(), columns: merged })}\n`);
    if (oldPayload) fs.copyFileSync(columnsPath, backupPath);
    fs.renameSync(jsonTmp, columnsPath);
    log('columns_written', {
      path: path.relative(ROOT, columnsPath),
      backup: oldPayload ? path.relative(ROOT, backupPath) : null,
      tables: Object.keys(merged).length,
    });

    // 3) 提交索引；万一失败，把字段缓存回滚到备份，保持两个文件一致
    try {
      fs.renameSync(idxTmp, IDX_PATH);
    } catch (error) {
      if (oldPayload) {
        try {
          fs.copyFileSync(backupPath, columnsPath);
        } catch {
          // 回滚失败已无计可施，交给上面的错误处理报告
        }
      }
      throw error;
    }
  } catch (error) {
    fs.rmSync(jsonTmp, { force: true });
    fs.rmSync(idxTmp, { force: true });
    throw error;
  }

  log('done', {
    connId: conn.id,
    db: opts.db ?? null,
    table: opts.table ?? null,
    fetchedTables: fetched.size,
    fetchedColumns: [...fetched.values()].reduce((sum, fields) => sum + fields.length, 0),
    fetchedRows,
    mergedTables: Object.keys(merged).length,
    addedTables: addedTables.length,
    removedTables: removedTables.length,
    indexRows: indexRows.length,
    indexRowsReplaced: replacedIndexRows,
    backup: oldPayload ? path.relative(ROOT, backupPath) : null,
    ms: Date.now() - START,
  });
}

main().catch((error) => {
  log('failed', { error: safeError(error), ms: Date.now() - START });
  if (error instanceof UsageError) process.stdout.write(`${USAGE}\n`);
  process.exitCode = 1;
});
