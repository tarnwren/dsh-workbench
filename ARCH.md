# 个人工作台 · 架构（2026-12-15 更新）

> 模块与请求流见 README「架构与数据流」，这里补发版链路和前端约定。

## 一、形态

- 一个 **DSH bundle 插件**（`dsh-workbench`），装进 `desktop` profile（`link:` 到本仓库）。
- host（跑在 DSH 进程里）：`lib/`，用 `ctx.webServer.register` 挂 `/workbench` 前缀路由 + WebSocket upgrade；同时注册工具 `wb_ssh_exec` / `wb_ssh_task`。
- 前端（React 19 + antd 6 + xterm.js）：`src/`，Vite 构建到 `dist/`；host 静态服务 + `/workbench/api/*`。
- 页签（顺序固定）：服务器 / 发版 / 数据库 / 看板 / 历史。
- 数据在 `data/`（已 `.gitignore`）：运行时产物，不进仓库。

## 二、host 模块（lib/）

| 模块 | 职责 |
|---|---|
| `index.js` | 路由、WS upgrade、静态资源；注册 `wb_ssh_exec` / `wb_ssh_task`；挂 `/api/release/*` |
| `ssh/index.js` | 多会话 SSH：JMS 菜单、资产树、ticket 绑定 sessionId |
| `agent-exec/index.js` | 命令分级（read / risky / blocked）+ 执行 + 审计；`runInternal` 供发版服务内部调用（跳审批、留审计） |
| `db/index.js` | DBX 只读查询（SQL 闸 + 行数/单元格上限） |
| `release/` | 发版服务：`config.js`（配置/环境解析校验）、`store.js`（history.jsonl + logs）、`pipeline.js`（阶段一）、`remote.js` + `remote-scripts.js`（阶段二/预检/注释法）、`index.js`（任务、SSE、active、回滚） |

## 三、发版链路

### 配置

- `data/release/environments.json`：环境/机器清单 `{ "demo-web": { node, asset, host } }`。
- `data/release/config.json`：`defaults`（registry/platform/baseImage）+ `projects[]`；项目 `envs` 是 **map**（可多环境），每项 `"environment": "demo-web"` 引用 + 项目自己的 `composeFile / serviceName / url / buildCommand / baseImage / oneShot`；发版时拼接（env 自己写 node/asset/host 则覆盖）。
- 镜像 tag：`<registry>/<repo>:<tagPrefix || serviceName || project.id>.<version>`；`version = <baseVersion>-<YYYYMMDD>.release.<当天序号>`。

### 阶段一（`pipeline.js`）

- `builder`：`vite`（默认前端）/ `dockerfile`（Node 后端，直接 Dockerfile 构建）/ `maven-jib`（Java 8 容器 `mvn clean package -DskipTests` + Jib 推镜像；临时改 pom `<revision>`，构建后还原）。
- 检查：目录、git 分支/工作区改动、package.json（vite）、buildCommand 存在或原始命令、Docker 可用、Harbor 凭据、基础镜像。
- 构建：按 `packageManager`（pnpm/npm/yarn），`installMode`（skip/frozen/legacy，不用 npm ci）；`typecheck`/`lint` 开关（有 scripts 才跑）；`nodeVersion` 找 `~/.nvm/versions/node` 对应 bin 前置 PATH。
- `version.json` 线上格式：`{应用名称, 镜像版本, 构建信息:{VERSION, GIT_LAST_COMMIT, GIT_COMMIT_TIME}}`（VERSION=`origin/<分支>`，SHA=`git log -1 --format='%H %s'`，时间=`%ci`）。
- 推送：`docker buildx build --platform <platform> --push`；基础镜像：有 `ARG IMAGE_VERSION` 传 build-arg，没有用临时 Dockerfile 替换 nginx 的 FROM；`buildMode=dist` 只把 Dockerfile + dist 拷到临时上下文；`cleanupLocalImage` 推完 rmi；成功推镜像后创建本地 git tag `<version>`（`pushGitTag` 为真才推 origin，无权限只提示）。
- 阶段一后自动只读预检（`PREFLIGHT_PY`）：目标机 sudo/compose、compose 文件/服务块/唯一 image 行/卷遮蔽（只判本服务目录）/当前线上镜像，存到 `task.preflight` 与 awaiting 事件（`oldImage`）。

### 阶段二（`remote.js` + `remote-scripts.js`）

- 人工确认（发版页「确认部署」）→ 目标机基础预检（sudo -n / docker compose）→ compose 预检 → 备份（`.bak-<时间>`）→ **注释旧行 + 新增镜像行**（保留历史注释，`REWRITE_COMPOSE_PY`）→ `pull` → `up -d --no-deps` → 验证：HTTP 200、`version.json` 的「镜像版本」= 新镜像、首页 assets 指纹（后端 builder 用 healthUrl/url 状态 < 500；`skipVerify` 直接跳过）。
- `oneShot`（一次性拷贝容器，up 后退出）：SWITCH 脚本改为 `docker wait` 等退出码 0；失败按注释法回退。
- `extraServices`（env.extraServices: [{serviceName, oneShot?, url?}]）：同一镜像一次发多个服务（如 ldar-ui + app-ldar-ui）。预检每个服务 → 备份一次 → 逐个注释法改 → 一起 pull/up → 一次性容器 wait → 逐个 url 验证 → 失败 cp 备份回滚并 up 全部服务。
- 失败/回退：`ROLLBACK_PY` 注释当前行、放开旧镜像的注释行，再 up（备份只留保险，不靠整文件覆盖）。

### 状态与日志

- `history.jsonl`：事件追加，按 id 折叠取最后状态；`/api/release/active` 从 history 恢复进行中/待确认（每项目+环境取最新一条）；`confirmDeploy`/`rollback` 内存无任务时按 id 恢复。
- 日志：`logs/<id>.log` 逐行落盘；前端轮询 `/api/release/:id/log?from=N` 增量读取并回放；另有 SSE `/api/release/:id/stream` 备用。
- 回滚：`rollbackTo(id)` 用记录的 `oldImage`，SWITCH 注释法切回并 preflight 确认当前镜像一致。

## 四、前端发版页（`src/views/Release.tsx`，v3）

- 左侧环境栏（`environments.json` 的 `group`: demo=演示/测试、prod=正式/现场）；主区「按环境」状态表（项目 / 本地代码 ↑未提交 ●脏 / 线上版本 / 最近一次 / 操作）与「矩阵总览」；筛全部/有新提交/进行中/异常 + 搜索。
- 底部可拖任务面板：任务 tab（按 task id 多任务并存）、详情 tab、全局发版记录 tab；日志按阶段折叠，确认卡（旧→新镜像、提交列表、compose 注释法 diff、确认/放弃）；详情里「编辑」进 ProjectEditor，发版记录可回滚。
- 从 `/api/release/active` 恢复活动任务并回放日志；「发版」页签角标显示待确认数（App 轮询 /api/release/active）；「读取线上版本」调 `POST /api/release/online`（逐项 preflight，readAt，drift 标黄）。
- 配置编辑（`src/views/ReleaseConfig.tsx`）：项目配置可编辑（探测仓库、扫描服务器 Compose、保存/删除、多环境标签、全字段）；通用配置编辑 defaults + environments；新增项目。
- 样式：`src/release-v3.css`（.rv3-root 作用域，工作台色板）；`src/release.css` 仅供配置编辑器的 Tailwind utilities。
- 样式：Tailwind v4 **只用于发版页**（`src/release.css` 只 `@import "tailwindcss" layer(utilities)`，不引 preflight）；`@theme` 把颜色映射到工作台色板（`--ink/--ink2/--ink3/--bg3/--line/--line2/--paper/--dim/--dim2/--accent/--amber/--red`），**不套外部工具的配色**。按钮 `cursor: pointer`，禁用 not-allowed（作用域 `.release-root`）。

## 五、执行通道（agent-exec）

- read 自动执行；risky 进 awaiting 等人在面板「乐遇操作」确认；blocked 直接拒绝。
- 只读模板（精确）：`sudo docker ps/logs/inspect/exec cat|grep`、`grep`（含 -A/-B 数字）、`sed -n '<范围>p'`、只读 `curl` 探活、`find` 只读等；多行命令逐行判定（全只读才自动）；精确只读模板优先于 RISKY 规则。
- `wb_ssh_exec` 支持 `wait` / `timeout`（一次调用等结果）；`wb_ssh_task` 查任务。
- `runInternal`：发版服务内部执行（跳审批，保留审计）；人工确认由发版页确认卡片承担。
