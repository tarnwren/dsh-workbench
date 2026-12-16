// verify-columns.mjs —— 校验 data/columns/*.json。
// 做两件事：
//   1. 每个文件 JSON 合法 + 结构对（id / generatedAt / columns，每条字段五个键类型对）；
//   2. 抽查 3 张表：缓存里的字段数 vs 库里 information_schema 的实际条数，必须相等（顺带比字段名集合）。
// 只读：抽查语句也都是 select。

import fs from 'node:fs';
import path from 'node:path';
import { DshMcpClient } from './mcp-dbx-client.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const OUT_DIR = path.join(ROOT, 'data/columns');
const INDEX_PATH = path.join(ROOT, 'data/schema/index.json');

const REPORT_PATH = path.join(ROOT, 'data/columns-verify.json');

const literal = (value, dialect) => {
  const text = String(value);
  return `'${dialect === 'mysql' ? text.replace(/\\/g, '\\\\').replace(/'/g, "''") : text.replace(/'/g, "''")}'`;
};

const dialectOf = (dbType) => {
  if (dbType === 'postgres' || dbType === 'highgo') return 'pg';
  if (dbType === 'mysql') return 'mysql';
  return null;
};

// 键是 "库.schema.表"，表名里可能有小数点，所以从头切两刀
function splitKey(key) {
  const first = key.indexOf('.');
  const second = key.indexOf('.', first + 1);
  return [key.slice(0, first), key.slice(first + 1, second), key.slice(second + 1)];
}

function countFromText(text) {
  const match = text.match(/\|\s*(\d+)\s*\|/);
  return match ? Number(match[1]) : null;
}

function namesFromText(text) {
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
      buffer += line; // 单元格折行的续行
    }
  }
  if (buffer !== null) rows.push(buffer);
  // 头两行是表头 + 分隔线
  return rows.slice(2).map((row) => row.slice(1, row.lastIndexOf('|')).trim());
}

async function main() {
  const files = fs
    .readdirSync(OUT_DIR)
    .filter((name) => name.endsWith('.json') && !name.startsWith('_'))
    .sort();

  const index = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8'));
  const byId = new Map(index.connections.map((conn) => [conn.id, conn]));

  const problems = [];
  const fileStats = [];
  let totalColumns = 0;

  for (const file of files) {
    const fullPath = path.join(OUT_DIR, file);
    const raw = fs.readFileSync(fullPath, 'utf8');
    let data;
    try {
      data = JSON.parse(raw);
    } catch (error) {
      problems.push({ file, stage: 'parse', error: error.message });
      continue;
    }
    const expectedId = file.replace(/\.json$/, '');
    if (data.id !== expectedId) problems.push({ file, stage: 'id', detail: `${data.id} != ${expectedId}` });
    if (typeof data.generatedAt !== 'string' || Number.isNaN(Date.parse(data.generatedAt))) {
      problems.push({ file, stage: 'generatedAt', detail: String(data.generatedAt) });
    }
    if (!data.columns || typeof data.columns !== 'object' || Array.isArray(data.columns)) {
      problems.push({ file, stage: 'columns', detail: 'columns 不是对象' });
      continue;
    }
    let columns = 0;
    const tables = Object.keys(data.columns);
    for (const tableKey of tables) {
      const records = data.columns[tableKey];
      if (!Array.isArray(records) || records.length === 0) {
        problems.push({ file, stage: 'table', detail: `${tableKey} 不是非空数组` });
        continue;
      }
      for (const record of records) {
        columns += 1;
        const bad =
          typeof record.name !== 'string' ||
          record.name === '' ||
          typeof record.type !== 'string' ||
          typeof record.nullable !== 'boolean' ||
          !('default' in record) ||
          !('comment' in record) ||
          (record.default !== null && typeof record.default !== 'string') ||
          (record.comment !== null && typeof record.comment !== 'string') ||
          Object.keys(record).length !== 5 ||
          /[\r\n]/.test(record.name) ||
          /[\r\n]/.test(tableKey);
        if (bad) {
          problems.push({ file, stage: 'record', detail: `${tableKey}: ${JSON.stringify(record).slice(0, 160)}` });
          break;
        }
      }
    }
    totalColumns += columns;
    fileStats.push({ file, bytes: fs.statSync(fullPath).size, tables: tables.length, columns });
  }

  // ---- 抽查 3 张表 ----
  const candidates = [];
  for (const stat of fileStats) {
    const data = JSON.parse(fs.readFileSync(path.join(OUT_DIR, stat.file), 'utf8'));
    const keys = Object.keys(data.columns);
    if (!keys.length) continue;
    // 每个文件取中间那张表，避免总挑到小表
    candidates.push({ id: data.id, key: keys[Math.floor(keys.length / 2)] });
  }
  const step = Math.max(1, Math.floor(candidates.length / 3));
  const samples = [candidates[0], candidates[step], candidates[step * 2]]
    .filter(Boolean)
    .filter((sample, position, list) => list.findIndex((s) => s.id === sample.id) === position)
    .slice(0, 3);

  const client = new DshMcpClient();
  await client.initialize();

  const checks = [];
  for (const sample of samples) {
    const conn = byId.get(sample.id);
    const dialect = dialectOf(conn?.dbType);
    const [database, schema, table] = splitKey(sample.key);
    const cached = JSON.parse(fs.readFileSync(path.join(OUT_DIR, `${sample.id}.json`), 'utf8')).columns[sample.key];
    const where = `table_schema = ${literal(schema, dialect)} and table_name = ${literal(table, dialect)}`;
    const databaseArg = dialect === 'mysql' ? schema : database;

    const countResult = await client.callTool('dbx_execute_query', {
      connection_id: sample.id,
      database: databaseArg,
      max_rows: 10,
      sql: `select count(*) as n from information_schema.columns where ${where}`,
    });
    const actual = countFromText((countResult.content ?? []).map((item) => item.text ?? '').join(''));

    const nameResult = await client.callTool('dbx_execute_query', {
      connection_id: sample.id,
      database: databaseArg,
      max_rows: 1000,
      sql: `select column_name as n from information_schema.columns where ${where} order by ordinal_position`,
    });
    const actualNames = namesFromText((nameResult.content ?? []).map((item) => item.text ?? '').join(''));
    const cachedNames = cached.map((record) => record.name).sort();
    const namesMatch =
      actualNames.length === cachedNames.length && actualNames.sort().every((name, i) => name === cachedNames[i]);

    checks.push({
      connectionId: sample.id,
      connectionName: conn?.name ?? null,
      table: sample.key,
      cachedCount: cached.length,
      databaseCount: actual,
      countMatch: cached.length === actual,
      namesMatch,
    });
  }
  await client.close();

  const report = {
    generatedAt: new Date().toISOString(),
    files: fileStats.length,
    totalColumns,
    bytes: fileStats.reduce((sum, stat) => sum + stat.bytes, 0),
    largestFile: fileStats.reduce((max, stat) => (stat.bytes > (max?.bytes ?? 0) ? stat : max), null),
    problems,
    spotChecks: checks,
    spotChecksPassed: checks.every((check) => check.countMatch && check.namesMatch),
  };
  fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`verify failed: ${error.message}\n`);
  process.exit(1);
});
