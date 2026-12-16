# lib/db · 数据库执行服务（host 半边）

只读 SQL 执行 + 连接清单。凭据不归我们管：所有请求转发给本机的 `dbx-mcp-server`（stdio + MCP 协议），
DBX 自己拿着连接配置。常驻一个子进程，进程死了下次调用自动重启一次。

```
lib/db/index.js   服务本体（约 460 行，含中文注释）
lib/db/README.md  这份说明
```

## 接线

`lib/index.js`（由你接线，我没动）：

```js
import { createDbService } from './db/index.js'

const db = createDbService({ root: PACKAGE_ROOT, log: (m) => ctx.logger?.info?.(m) })
ctx.effect(() => () => db.close())
```

`root` 现在用不上（DBX 读它自己的全局配置），保留是为了跟 `createSshService` 的签名一致。

## API

```js
const db = createDbService({ root, log })

await db.runQuery({ connectionId, connectionName, database, sql, maxRows })
// → { ok: true, columns: ['ok'], rows: [['1']], rowCount: 1, ms: 27, truncated: false }
// → { ok: false, reason: '写操作被拒绝：只允许 select/with/explain/show，收到的是 UPDATE', sql }
// → { ok: false, reason: 'dbx-mcp-server 启动失败：找不到入口脚本 …' }
// → { ok: false, reason: '查询失败：Error [CONNECTION_NOT_FOUND]: …', sql }

await db.listConnections()
// → { ok: true, connections: [{ id, name, groupPath, type, host, port, database, note }] }  // 本机实测 93 条
// → { ok: false, reason: '…' }

db.status()  // { running, pid, protocolVersion, server: 'dbx@0.4.144', spawnCount, pending, lastMs, lastError, script }
db.close()   // 杀子进程、拒绝在飞请求；之后调用返回「数据库服务已关闭」
```

`runQuery` 不抛异常：任何失败都变成 `{ ok: false, reason }`，宿主不会被拖垮。
`reason` 带上下文：哪一步失败（启动 / 查询）、服务端原文（`Error [CODE]: …`）。

- `maxRows` 默认 200、上限 500（服务端自身上限是 1000）。
- 单元格超过 200 字截断，同时 `truncated: true`；服务端自己 cap 行数或截单元格时也标 `truncated: true`。
- `ms` 优先用服务端报的耗时（`(N rows, Mms)` 那个 M），解析不到才用本地墙钟。

## MCP 握手（实测）

- 启动命令：`spawn(process.execPath, [SERVER_SCRIPT], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })`
  - 走 `process.execPath` + `ELECTRON_RUN_AS_NODE=1`：DSH 是 Electron 宿主，PATH 里不一定有 node；
    直接用 node 跑这个脚本也成立，同一行代码两边通用。
  - `SERVER_SCRIPT` 默认 `$HOME/.nvm/versions/node/v24.15.0/lib/node_modules/@dbx-app/mcp-server/bin/dbx-mcp-server.js`，
    可用环境变量 `DBX_MCP_SERVER_SCRIPT` 覆盖。
  - 那个 `.js` 只是个 launcher，真正的服务是 Rust 二进制（`@dbx-app/mcp-darwin-arm64/bin/dbx-mcp`），
    launcher 用 `stdio: inherit` 转发，所以直接跟它说话就行。
- 报文格式：newline-delimited JSON（一行一条 JSON-RPC 2.0），`Content-Length` 头那种是旧版 LSP 风格，这里不用。
- 三步：
  1. `initialize` → `{ protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'dsh-workbench', version: '0.1.0' } }`
     - 服务端原样回 `2024-11-05`，`serverInfo: { name: 'dbx', version: '0.4.144' }`。
     - 服务端认可的版本：`2024-11-05` / `2025-03-26` / `2025-06-18` / `2025-11-25`（请求别的会回它自己的最新版）。
     - 我们固定用 `2024-11-05`（响应字段最少、够用），握手后把服务端回报的版本记进 `status().protocolVersion`。
  2. `notifications/initialized`（无 id，不等回复）
  3. `tools/call` → `{ name: 'dbx_execute_query', arguments: { connection_id, connection_name, database, sql, max_rows } }`
- 按自增 id 配对响应；单请求超时 15 秒。服务端主动通知（id 缺失）直接忽略。
- 子进程 `exit`/`error` 时把所有在飞请求 reject 成 transport 错误；下一次调用重新 spawn + 重新握手。
  - 换进程的瞬间旧进程的 `exit` 还会来一趟，事件里用 `state.child !== child` 挡掉，否则会把新进程标记成死的。

## 只读闸

1. 先用 `stripNoise()` 去掉 `--` 行注释、`/* */` 块注释、`'…'` 字符串、`"…"`/`` `…` `` 引号标识符（保留其他字符与结构）。
2. 骨架必须以 `select` / `with` / `explain` / `show` 开头（大小写不敏感，词边界）。
3. 整条骨架里不许出现 `insert|update|delete|drop|alter|create|truncate|grant|copy|merge|into`（同样词边界）。
   - 这一步不是多余：`WITH x AS (INSERT …) SELECT`、`EXPLAIN ANALYZE DELETE FROM t` 都是开头合法的写操作。
   - `into` 只为了 `SELECT … INTO 新表`（会建表）；副作用是列名就叫 `into` 时必须加引号。
   - 字符串里的 `'drop table t'` 不会误伤，因为字符串在第一步已经被替换掉了。
4. 拒绝时 `reason` 写清楚是哪一种：`收到的是 UPDATE` / `SQL 里出现了 INSERT（写操作）`。

DBX 自己还有一道「High-risk SQL is disabled in DBX MCP settings」的闸（实测 `update` 到不了库就被它挡），
我们这道闸的意义是把拒绝理由和时机提前到本地，别把风险压在服务端。

## 结果解析（重要限制）

`dbx_execute_query` 返回的不是结构化数据，而是一张 markdown 表格（MCP text content）：

```
| ok |
|---|
| 1 |
(1 rows, 504ms)
```

所以 `columns` / `rows` 是从表格里还原的，已知限制：

- **值里带竖线**：dbx 不转义 `|`。`a|b` 能正确还原（先按 `" | "` 切，按列数对齐）；
  但值本身形如 `p | q`（竖线两侧带空格）时会被切成多格，**列会错位**——这是数据源的信息丢失，解析层无法还原。
- **`NULL` 与字符串 `'NULL'` 分不开**：两者都渲染成 `NULL`，统一按字符串 `"NULL"` 返回。
- **值里有换行**：会占多行，解析时并回上一条记录（按「只有以 `|` 开头的行才是新记录」判断）。
- 服务端 cap 行数时会插一行 `... (showing N rows; …)`，单元格被截时会带 `[chars 0..200; next cell_char_offset=200]`，
  这两种都会置 `truncated: true`。

## 拿不准 / 已知取舍

- **超时行为**：15 秒到了只丢掉这条请求，不杀子进程（可能还有别的查询在跑）。代价是那条 SQL 仍会在服务端跑完，
  响应回来时找不到 pending 就被丢弃。实测 `select pg_sleep(20)`：15.0 秒返回超时，之后子进程照常能查。
- **重启只重试一次**：传输层失败 → `stopChild()` → 重新 spawn → 再发一次同一个请求。不重试服务端返回的业务错误
  （连接不存在、表不存在之类重试也没用）。
- **没有做连接池 / 并发上限**：多条查询共用同一个 stdio 管道，靠 id 配对，天然支持并发；DBX 内部会自己排队。
- **`close()` 之后不能复活**：需要就重新 `createDbService()`。宿主退出不调 `close()` 也不会留孤儿进程
  （stdin 一断，launcher 和 Rust 子进程都自己退）。
- **protocolVersion 只是"服务端接受"**：我们没用 2024-11-05 之后的新特性（结构化 `structuredContent`、
  分页 cursor），也没测 2025-xx 下的差异；换版本不影响当前用到的 `initialize` / `tools/call`。
