// 发版历史与日志：data/release/history.jsonl（事件追加）+ data/release/logs/<id>.log。
// 状态用「事件」表达：开始时写 running，结束时追加终态；读时按 id 折叠取最后一条。
// 不用 SQLite：单用户、本地、量小，文本可 grep 可回放。

import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export function createReleaseStore(root) {
  const baseDir = join(root, 'data', 'release');
  const historyPath = join(baseDir, 'history.jsonl');
  const logsDir = join(baseDir, 'logs');

  async function ensureDirs() {
    await mkdir(logsDir, { recursive: true });
  }

  async function appendEvent(evt) {
    await ensureDirs();
    await appendFile(historyPath, JSON.stringify({ at: new Date().toISOString(), ...evt }) + '\n', 'utf8');
  }

  async function readEvents() {
    try {
      const raw = await readFile(historyPath, 'utf8');
      return raw
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try { return JSON.parse(line); } catch { return null; }
        })
        .filter(Boolean);
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
  }

  /** 按 id 折叠事件：后来的字段覆盖先前的，状态取最后一条。 */
  async function list() {
    const events = await readEvents();
    const map = new Map();
    for (const evt of events) {
      if (!evt || !evt.id) continue;
      const prev = map.get(evt.id) || { id: evt.id };
      map.set(evt.id, { ...prev, ...evt });
    }
    return [...map.values()].sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  }

  async function get(id) {
    const all = await list();
    return all.find((r) => r.id === id) || null;
  }

  function logFile(id) {
    return join(logsDir, `${id}.log`);
  }

  async function appendLog(id, line) {
    await ensureDirs();
    await appendFile(logFile(id), String(line).replace(/\r/g, '') + '\n', 'utf8');
  }

  async function readLog(id, tailLines = 0) {
    try {
      const raw = await readFile(logFile(id), 'utf8');
      if (!tailLines || tailLines <= 0) return raw;
      const lines = raw.split('\n');
      return lines.slice(-tailLines).join('\n');
    } catch (err) {
      if (err && err.code === 'ENOENT') return '';
      throw err;
    }
  }

  async function listLogIds() {
    try {
      const files = await readdir(logsDir);
      return files.filter((f) => f.endsWith('.log')).map((f) => f.slice(0, -4));
    } catch {
      return [];
    }
  }

  return { baseDir, historyPath, logsDir, appendEvent, list, get, appendLog, readLog, listLogIds };
}
