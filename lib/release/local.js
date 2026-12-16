// 本机构建/推送相关的命令封装（逐行输出 → onLog）。只在本机执行，不发生产。
import { spawn } from 'node:child_process';

/**
 * 运行一条命令，逐行回调输出；失败抛错（带退出码和最后输出）。
 * @param {string} cmd 可执行文件
 * @param {string[]} args 参数
 * @param {{cwd?:string, env?:Record<string,string>, onLog?:(line:string)=>void, signal?:AbortSignal}} opts
 */
export function runStream(cmd, args, opts = {}) {
  const { cwd, env, onLog = () => {}, signal } = opts;
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...(env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let tail = [];
    let settled = false;
    const output = [];
    const emit = (chunk) => {
      const text = String(chunk || '');
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        tail.push(line);
        if (tail.length > 200) tail.shift();
        output.push(line);
        try { onLog(line); } catch { /* 日志回调坏了不影响构建 */ }
      }
    };
    child.stdout?.on('data', emit);
    child.stderr?.on('data', emit);
    const done = (err) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(output);
    };
    const onAbort = () => { try { child.kill('SIGTERM'); } catch { /* 已退出 */ } done(new Error('已取消')); };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', (err) => done(new Error(`${cmd} 启动失败：${err.message}`)));
    child.on('close', (code) => {
      if (code === 0) return done();
      done(new Error(`${cmd} ${args.join(' ')} 退出码 ${code}；最后输出：\n${tail.slice(-8).join('\n')}`));
    });
  });
}
