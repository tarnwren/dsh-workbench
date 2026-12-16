// mcp-dbx-client.mjs —— 极简 MCP stdio 客户端，只为实现「用 dbx MCP 批量取数」。
// 为什么不用 model 侧的 dbx_execute_query 工具：几百万行结果会直接灌进上下文，不现实。
// 这里直接和 DSH 配置里那个 dbx-mcp 可执行文件说 JSON-RPC，结果落磁盘、不进上下文。

import { spawn } from 'node:child_process';

const DBX_MCP_BIN =
  process.env.DBX_MCP_BIN ??
  `${process.env.HOME || ''}/.nvm/versions/node/v24.15.0/lib/node_modules/@dbx-app/mcp-server/node_modules/@dbx-app/mcp-darwin-arm64/bin/dbx-mcp`;

export class DshMcpClient {
  constructor({ bin = DBX_MCP_BIN, onStderr = () => {} } = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.closed = false;
    this.proc = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this.#onStdout(chunk));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => onStderr(chunk));
    this.exited = new Promise((resolve) => {
      this.proc.on('exit', (code, signal) => {
        this.closed = true;
        const err = new Error(`dbx-mcp exited (code=${code}, signal=${signal})`);
        for (const { reject, timer } of this.pending.values()) {
          clearTimeout(timer);
          reject(err);
        }
        this.pending.clear();
        resolve();
      });
    });
  }

  #onStdout(chunk) {
    this.buffer += chunk;
    let idx;
    // MCP stdio 传输：一行一条 JSON（Content-Length 头的老式 framing 这里不需要）
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // 非 JSON 行（日志）直接丢掉
      }
      if (msg.id === undefined || msg.id === null) continue; // notification
      const waiter = this.pending.get(msg.id);
      if (!waiter) continue;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) waiter.reject(new Error(`${msg.error.message ?? 'rpc error'} (code=${msg.error.code})`));
      else waiter.resolve(msg.result);
    }
  }

  request(method, params, { timeoutMs = 180_000 } = {}) {
    if (this.closed) return Promise.reject(new Error('dbx-mcp 已退出'));
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`rpc timeout after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(payload);
    });
  }

  notify(method, params) {
    if (this.closed) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'workbench-columns-fetcher', version: '1.0.0' },
    });
    this.notify('notifications/initialized', {});
    return result;
  }

  async callTool(name, args, opts) {
    const result = await this.request('tools/call', { name, arguments: args }, opts);
    if (result?.isError) {
      const text = (result.content ?? []).map((c) => c.text ?? '').join('\n');
      throw new Error(text || `tool ${name} failed`);
    }
    return result;
  }

  async close() {
    if (this.closed) return;
    try {
      this.proc.stdin.end();
    } catch {}
    this.proc.kill();
    await this.exited;
  }
}
