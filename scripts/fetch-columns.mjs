// fetch-columns.mjs —— 给工作台补「表字段」缓存。
// 用法：node scripts/fetch-columns.mjs
//
// 边界（都是硬约束）：
//   1. 只读：所有 SQL 都以 select 开头，只查 information_schema / pg_catalog，不碰业务表；
//   2. 不打印口令、不打印 SQL 原文：日志只有连接 id / 库名 / 页数 / 行数 / 耗时；
//   3. 单个连接（或单个库）失败不中断，最后写失败清单；
//   4. 库名、schema 名、表名、字段名里的 \r\n 一律去掉（上次的坑）；
//   5. 总预算 18 分钟（可用 COLUMNS_BUDGET_MS 覆盖），超时就把没做完的标失败。
//
// 载荷布局（base64 后的 JSON 数组）：
//   主查询  [schema, table, column, type, nullable, default, comment, ordinal]
//   注释趟  [schema, table, column, comment, attnum]

import fs from 'node:fs';
import path from 'node:path';
import { DshMcpClient } from './mcp-dbx-client.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const INDEX_PATH = path.join(ROOT, 'data/schema/index.json');
const OUT_DIR = path.join(ROOT, 'data/columns');
const REPORT_PATH = path.join(ROOT, 'data/columns-report.json');
const LOG_PATH = path.join(ROOT, 'data/columns-fetch.log');

const PAGE_SIZE = 1000; // dbx_execute_query 单次上限
const CELL_LIMIT = 4000; // 单格字符上限，base64 载荷要装得下
const CONNECTION_CONCURRENCY = Number(process.env.COLUMNS_CONCURRENCY ?? 8);
const QUERY_TIMEOUT_MS = 180_000;
const BUDGET_MS = Number(process.env.COLUMNS_BUDGET_MS ?? 18 * 60 * 1000);
const MAX_TEXT = 500; // 默认值 / 注释各截到 500 字

const START = Date.now();
const DEADLINE = START + BUDGET_MS;

fs.mkdirSync(OUT_DIR, { recursive: true });
const logStream = fs.createWriteStream(LOG_PATH, { flags: 'w' });
function log(event, fields = {}) {
  logStream.write(`${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`);
}

class BudgetExceeded extends Error {}

// ---------- SQL ----------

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

function columnsSql(dialect, { database, cursor }) {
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
    where.push("c.table_schema not in ('mysql','information_schema','performance_schema','sys')");
    where.push(`c.table_schema = ${literal(database, dialect)}`);
  } else {
    where.push(...pgSchemaFilter('c', 'table_schema'));
  }
  const cursorPredicate = keyset('c.table_schema', 'c.table_name', 'c.ordinal_position', cursor, dialect);
  if (cursorPredicate) where.push(cursorPredicate);

  return `select ${payloadExpr(dialect, cols)}
from information_schema.columns c
where ${where.join('\n  and ')}
order by c.table_schema, c.table_name, c.ordinal_position
limit ${PAGE_SIZE}`;
}

// PG 的字段注释只在 pg_catalog 里；有注释的字段通常很少，单独一趟比每页都做连接便宜
function pgCommentSql({ cursor }) {
  const where = ['d.objsubid > 0', ...pgSchemaFilter('n', 'nspname')];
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
    if (Date.now() > DEADLINE) throw new BudgetExceeded('总预算用尽');
    try {
      const result = await client.callTool(
        'dbx_execute_query',
        { connection_id: connectionId, database, sql, max_rows: PAGE_SIZE, cell_char_limit: CELL_LIMIT },
        { timeoutMs: QUERY_TIMEOUT_MS },
      );
      return parsePayloadRows((result.content ?? []).map((item) => item.text ?? '').join(''));
    } catch (error) {
      lastError = error;
      if (error instanceof BudgetExceeded) throw error;
      log('query_retry', { connectionId, database, attempt, error: error.message.slice(0, 200) });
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
  for (let page = 1; page <= 10_000; page += 1) {
    const pageRows = await runQuery(client, connectionId, database, buildSql(cursor));
    rows.push(...pageRows);
    if (pageRows.length < PAGE_SIZE) return { rows, pages: page };
    const next = cursorOf(pageRows[pageRows.length - 1]);
    if (!next) return { rows, pages: page };
    cursor = next;
  }
  return { rows, pages: -1 };
}

const commentKey = (schema, table, column) => `${schema}\u0000${table}\u0000${column}`;

// 一个库：字段 + （PG）注释，返回 { 表键: 字段数组 }
async function fetchDatabase(client, connectionId, dialect, database) {
  const { rows, pages } = await fetchAllPages(
    client,
    connectionId,
    database,
    (cursor) => columnsSql(dialect, { database, cursor }),
    (last) => [last[0], last[1], last[7]],
  );

  let comments = null;
  if (dialect === 'pg') {
    const result = await fetchAllPages(
      client,
      connectionId,
      database,
      (cursor) => pgCommentSql({ cursor }),
      (last) => [last[0], last[1], last[4]],
    );
    if (result.rows.length) {
      comments = new Map();
      for (const [schema, table, column, text] of result.rows) {
        if (typeof text === 'string' && text !== '') {
          comments.set(commentKey(schema, table, column), text);
        }
      }
    }
  }

  const tables = new Map();
  for (const [schemaRaw, tableRaw, columnRaw, dataType, isNullable, columnDefault, inlineComment] of rows) {
    const schema = stripLineBreaks(schemaRaw);
    const table = stripLineBreaks(tableRaw);
    const column = stripLineBreaks(columnRaw);
    const key = `${database}.${schema}.${table}`;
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

  return { tables, rowCount: rows.length, pages };
}

async function fetchConnection(client, conn) {
  const dialect = dialectOf(conn.dbType);
  if (!dialect) throw new Error(`不支持的方言：${conn.dbType}`);

  const databases = (conn.databases ?? []).map((entry) => entry.name);
  if (!databases.length) throw new Error('连接没有可用库');

  const columns = {};
  const databaseErrors = [];
  let tableCount = 0;
  let columnCount = 0;

  for (const database of databases) {
    if (Date.now() > DEADLINE) throw new BudgetExceeded('总预算用尽');
    const startedAt = Date.now();
    try {
      const { tables, rowCount, pages } = await fetchDatabase(client, conn.id, dialect, database);
      for (const [key, records] of tables) {
        columns[key] = records;
        tableCount += 1;
        columnCount += records.length;
      }
      log('database_done', {
        connectionId: conn.id,
        database,
        pages,
        rows: rowCount,
        tables: tables.size,
        ms: Date.now() - startedAt,
      });
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      databaseErrors.push({ database, error: error.message.slice(0, 300) });
      log('database_failed', { connectionId: conn.id, database, error: error.message.slice(0, 200) });
    }
  }

  if (!tableCount) throw new Error(`所有库都失败：${databaseErrors.map((e) => e.database).join(',')}`);

  const payload = {
    id: conn.id,
    generatedAt: new Date().toISOString(),
    columns,
  };
  const filePath = path.join(OUT_DIR, `${conn.id}.json`);
  fs.writeFileSync(filePath, `${JSON.stringify(payload)}\n`);

  return {
    tables: tableCount,
    columns: columnCount,
    bytes: fs.statSync(filePath).size,
    databaseErrors,
  };
}

// ---------- 主流程 ----------

async function main() {
  const index = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8'));
  // COLUMNS_ONLY 用来先拿一两个连接试跑，正式跑不设
  const only = process.env.COLUMNS_ONLY ? new Set(process.env.COLUMNS_ONLY.split(',').filter(Boolean)) : null;
  const targets = index.connections.filter(
    (conn) => conn.ok === true && (!only || only.has(conn.id)),
  );
  log('start', { targets: targets.length, concurrency: CONNECTION_CONCURRENCY });

  const client = new DshMcpClient({ onStderr: (chunk) => log('mcp_stderr', { text: chunk.slice(0, 300) }) });
  await client.initialize();

  const results = [];
  let cursor = 0;

  const worker = async () => {
    while (cursor < targets.length) {
      const conn = targets[cursor++];
      const startedAt = Date.now();
      try {
        const summary = await fetchConnection(client, conn);
        results.push({ id: conn.id, name: conn.name, dbType: conn.dbType, ok: true, ...summary });
        log('connection_done', { connectionId: conn.id, ms: Date.now() - startedAt, ...summary });
      } catch (error) {
        const reason = error instanceof BudgetExceeded ? '超出 30 分钟总预算，未完成' : error.message.slice(0, 300);
        results.push({ id: conn.id, name: conn.name, dbType: conn.dbType, ok: false, error: reason });
        log('connection_failed', { connectionId: conn.id, ms: Date.now() - startedAt, error: reason });
      }
    }
  };

  await Promise.all(Array.from({ length: CONNECTION_CONCURRENCY }, worker));
  await client.close();

  const ok = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  const report = {
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - START,
    connections: { total: targets.length, ok: ok.length, failed: failed.length },
    tables: ok.reduce((sum, r) => sum + r.tables, 0),
    columns: ok.reduce((sum, r) => sum + r.columns, 0),
    failures: failed,
    partial: ok.filter((r) => r.databaseErrors?.length).map((r) => ({
      id: r.id,
      name: r.name,
      databaseErrors: r.databaseErrors,
    })),
    outputBytes: ok.reduce((sum, r) => sum + r.bytes, 0),
  };
  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  log('finish', { ok: ok.length, failed: failed.length, columns: report.columns, elapsedMs: report.elapsedMs });
  logStream.end();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error) => {
  log('fatal', { error: error.message });
  logStream.end();
  process.stderr.write(`fatal: ${error.message}\n`);
  process.exit(1);
});
