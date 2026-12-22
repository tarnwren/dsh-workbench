# dsh-workbench

> 仓库：https://github.com/tarnwren/dsh-workbench

DSH（DeepSeek Harness）的本地工作台面板：**看板 + 数据库只读查询 + 服务器终端**放在一屏，agent 可从同一输入框接手；另含一条带审计的服务器执行通道。

- host（跑在 DSH 进程里）：`lib/`
- 面板 UI（React 19 + antd 6 + xterm.js）：`src/`，构建产物 `dist/`
- 插件形态：DSH bundle，`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`

## 功能

- **五个页签**：服务器 / 发版 / 数据库 / 看板 / 历史；顺序固定，记住上次页签（`localStorage`）。
- **服务器**：JMS 堡垒机 → 资产树 → 多会话终端。
  - 最多同时 5 个连接（执行通道忙时临时降为 3，避免抢 JMS 并发）；`⌘1`–`⌘5` 切换；tab 可拖拽重排并持久化。
  - 非激活终端保留布局（`visibility` 隐藏），切 tab/切页不触发 xterm 重排；WebSocket 重连先 reset 再回放。
  - 资产树支持 `⌘F` 搜索、`⌘G` 定位；树读取走独立 `menu` 会话，空闲 5 分钟断开，不占用户终端。
  - 顶部「我的快捷」：收藏资源树节点（`＋`/`－`），点击切到服务器页并展开定位；收藏存 `localStorage`。
- **数据库**：DBX 连接只读查询；列信息缓存、SQL 历史、快速 SQL 模板；`@` 引用当前选中的库/表作为上下文。
- **看板**：事项/线索面板与交接摘要。
- **历史**：命令审计记录 + 故障台账。
- **乐遇操作**：agent 执行通道（`wb_ssh_exec` / `wb_ssh_task`）的队列视图；高危命令等待人在面板确认，执行中每秒增量推送输出；审计写 `data/agent/exec.jsonl`。
- **发版（v3）**：左侧环境栏 + 状态表 / 矩阵总览 + 底部多任务面板（按阶段折叠日志、确认卡带提交列表和 compose diff、放弃、回滚）。阶段一（检查/构建/推 Harbor，builder: vite / dockerfile / maven-jib）→ 人工确认 → 阶段二（注释法改 compose/pull/up/验证，失败回退）。「线上版本」点哪个项目的版本号就只刷新哪个（只读预检），和发版记录不一致标黄；待确认任务在「发版」页签亮角标。配置在 `data/release/config.json` + `data/release/environments.json`。
- **回到顶部 / 全局滚动条 / 动效 token**：`--dur-fast` 等 token 统一，`prefers-reduced-motion` 时关闭动效。

## 架构与数据流

```
浏览器（面板 UI）
   │ HTTP + WebSocket
   ▼
lib/index.js（host：路由 / WS / 静态资源）
   ├── lib/ssh/index.js        多会话 SSH（ticket 绑 sessionId；JMS 资产树 + 登录流程）
   ├── lib/agent-exec/index.js 命令分级 + 执行 + 审计（read 自动 / risky 等确认 / blocked 拒绝）
   ├── lib/db/index.js         DBX 只读查询（SQL 闸 + 行数/单元格上限）
   └── lib/release/            发版：配置/历史/日志、阶段一构建推送、阶段二部署验证回滚（远程脚本从 cat-station 移植）
```

运行时数据统一落 `data/`（已 `.gitignore`，勿提交）：

| 路径 | 内容 |
|---|---|
| `data/ssh.json` | 堡垒机 / 资产配置（含凭据引用） |
| `data/agent/exec.jsonl` | 执行通道审计 |
| `data/release/environments.json` | 发版环境/机器清单（node/asset/host），项目 envs 用 `environment` 引用 |
| `data/release/config.json` | 发版项目配置（builder、镜像、各环境的 composeFile/serviceName/url/buildCommand 等） |
| `data/release/history.jsonl` | 发版历史（JSONL 事件，按 id 折叠） |
| `data/release/logs/<id>.log` | 每次发版的完整日志（SSE/轮询回放） |
| `data/chat*.jsonl`、`data/columns/` | 面板会话草稿、列信息缓存 |

前端 `localStorage` 键：`wb.tab`、`wb.ssh.tabs`、`wb.shortcuts`、`wb3.railCollapsed` 等。

## 开发

要求 Node.js ≥ 20；包管理器 pnpm。

```bash
pnpm install
pnpm build          # tsc --noEmit + vite build → dist/
pnpm build:plugin   # 单独构建插件产物 → dist-plugin/
pnpm test           # node:test，当前覆盖命令分级（test/classify.test.js）
bash scripts/preflight.sh   # 构建 / 文件 / 尺寸等自检，四项全过才算可交付
```

本地挂载：在 DSH profile（如 `~/.dsh/profiles/desktop/package.json`）里以 `link:` 指向本目录，例如 `"dsh-workbench": "link:/path/to/workbench"`。改动 host 代码可用 `dsh-unlag` 原地刷新（详见工作区 `AGENTS.md`）。

## 发版（阶段一/二）

- **配置**：`environments.json` 存机器（node/asset/host），`config.json` 项目 envs 里 `"environment": "demo-web"` 引用；**环境 key 只在配置里由我管理，界面不显示/不改**（通用配置里只编辑 node/asset/host，新增环境自动生成 key；项目里的目标环境下拉显示「节点 / 资产」）； + 项目自己的 composeFile/serviceName/url/buildCommand；发版时拼接（env 里直写 node/asset/host 仍覆盖，兼容旧写法）。
- **builder**（`project.builder`）：`vite`（默认前端）/ `dockerfile`（无构建的 Node 后端，直接 Dockerfile 构建）/ `maven-jib`（Java 8 容器 mvn clean package + Jib 推镜像；改 pom `<revision>` 目标版本，构建后还原；版本号用点号 `baseVersion.YYYYMMDD.N`，如 `4.1.130.86-changji.20261217.1`）。
- **angular85dp**（`project.builder`）：85dp 前端专用——Node 14 + `NG_CLI_ANALYTICS=false`；安装时把 package-lock.json 的 taobao 死链临时重写成 npmmirror 再还原；version.json 写 85dp 的 `CLIENT_VERSION / PROCESS_VERSION / TOOLS_VERSION / GIT_LAST_COMMIT / GIT_COMMIT_TIME` 字段。
- **angular85dp-middle**（`project.builder`）：85dp 中间层 `server/`——Node14 编译（build_server_dist.sh）→ 写 `dist/version.json` → build_and_push_middle.sh（容器内装 production 依赖、保留原版 koa-body-parsers）；部署验证走健康检查 url；推完查 node/pm2 版本、/app/version.json、BaseRequest HMAC 签名与模块加载。
- **四校验**（阶段一）：构建前 `package.json` 声明的直接依赖 vs `node_modules` 实际版本（精确 pin / ^ / ~ 不一致就停，先重装再发）；推完镜像后校验 架构（buildx imagetools）→ 镜像内 `nginx -v` → 镜像内 version.json 的「镜像版本」== imageRef → bundle 里关键依赖版本（vue / vue-router / ant-design-vue / echarts / @angular/core / react — 查不到只提示）。前 3 项不过阶段一即失败（`[verify-image]` 日志）；非 vite builder 只查架构。
- **双架构**：`defaults.platform` = `linux/amd64,linux/arm64`（环境级 `env.platform` 可覆盖）。buildx 的 docker driver 不支持多平台，需要 docker-container builder：`docker buildx create --name webBuilder --driver docker-container --use`（本机已建并设为当前）。
- **镜像 tag 后缀（tagSuffix）**：带园区独立分支的项目，env 里填 `tagSuffix`（如 `main-changji` → `changji`、`mstar-ximeng` → `ximeng`），imageRef 末尾拼 `.<版本>.<tagSuffix>`；`versionFromImage` 也认带后缀的 tag。
- **buildCommand**：填 package.json 脚本名（`<pm> run <name>`）；不是脚本名则按原始命令用 `<pm> exec`/`npx` 执行（如 `vite build --mode up`）。
- **tag 前缀**：`project.tagPrefix || env.serviceName || project.id`。
- **oneShot**（env 级）：一次性拷贝容器（跑完即退出）；up 后等退出码 0 算成功，失败回退。
- **extraServices**（env 级）：同一个镜像的额外服务（`[{ serviceName, oneShot?, url? }]`）——如 ldar 的 `ldar-ui` + `app-ldar-ui` 要同时换：预检每个服务 → 备份一次 → 逐个注释法改 compose → 一起 pull/up → 一次性容器等退出码 → 每个 URL 都验证 → 失败整组回退。
- **可选项**：`checks.installMode`（skip/frozen/legacy）、`checks.typecheck`、`checks.lint`（有 scripts.lint 才跑）、`nodeVersion`（~/.nvm/versions/node 下找对应 bin 前置 PATH）、`buildMode`（默认 full=整仓上下文；dist=只拷 Dockerfile+dist 到临时上下文）、`dockerfilePath`、`versionFilePath`、`verifyViaSsh`（后端：验证时在目标机上 `curl healthUrl` 而不是本机 fetch，内网后端用）、`healthUrl`（后端健康检查地址，默认用 url）、`cleanupLocalImage`（单架构推完删本地镜像）、`pushGitTag`（推送成功后创建本地 git tag `<version>`，为真时推 origin，无权限只提示）、`skipVerify`（跳过线上 HTTP 验证）。
- **页面（v3）**：左侧环境栏（演示/测试、正式/现场分组，带待确认/异常/有新提交标记 + 筛选）；主区状态表（项目 / 本地代码 branch ↑未提交 ●脏 / 线上版本 / 最近一次）和「矩阵总览」（项目 × 环境）两种视图，筛全部/有新提交/进行中/异常 + 搜索；底部可拖任务面板（任务 tab、详情 tab、全局发版记录 tab）——日志按阶段折叠、确认卡（旧→新、提交列表、compose 注释法 diff 预览、确认/放弃）、详情里「构建设置」的编辑进可编辑表单、回滚。配置编辑沿用「项目配置」（探测/扫描 Compose/保存删除）和「通用配置」（defaults + environments/新增项目）。
- **样式**：v3 页面用 `src/release-v3.css`（排版依据设计稿，整体作用域 `.rv3-root`，用工作台色板变量）；`src/release.css` 只给 ReleaseConfig 的配置编辑器提供 Tailwind utilities + `@theme` 色板（不引 preflight）。
- **线上版本**：`POST /api/release/online`（body `{environment, projectId}`）只读 preflight——**点状态表里哪一行的版本号，就只刷新那一个项目**；返回 readAt；与发版记录不一致标黄。不带 projectId 时读整个环境（兼容旧调用）。读数存 `data/release/online.json`，`GET /api/release/online` 取回——刷新页面/切走再回来还在。
- **多任务**：前端按 task id 存 map，`/api/release/active` 返回的全部同时跟踪；「发版」页签角标 = 待确认任务数；确认卡可「放弃」（`POST /api/release/:id/abandon` → abandoned）。
- **接口**：`GET /api/release/projects`、`GET /api/release/active`、`GET /api/release/history`、`GET /api/release/:id`、`GET /api/release/:id/log?from=N`、`GET /api/release/:id/stream`、`GET /api/release/:id/status`、`POST /api/release/start`、`POST /api/release/:id/confirm`、`POST /api/release/:id/rollback`、`POST /api/release/:id/abandon`、`POST /api/release/online`、`GET /api/release/config`、`PUT /api/release/projects/:id`、`DELETE /api/release/projects/:id`、`PUT /api/release/settings`、`POST /api/release/inspect`、`POST /api/release/scan-service`。
- **按 commit 构建**：`POST /api/release/start` 的 body 可带 `commit`（短 sha / 完整 sha）；阶段一在临时 git worktree 里检出该 commit 构建（node_modules 软链原目录），完了删掉，不动当前分支和工作区。
- **状态恢复**：`history.jsonl` 的 awaiting_deploy 事件带 `oldImage` 与预检快照；`/api/release/active` 从 history 折叠恢复；`confirmDeploy` 内存无任务时按 id 从 history 恢复（可继续确认）。
- **阶段一**：`lib/release/pipeline.js`
  - 检查：目录、git 分支/工作区改动、buildCommand 在 package.json 里、Docker 可用、Harbor 凭据、基础镜像；不通过就停。
  - 构建：按 `packageManager` 执行（pnpm/npm/yarn）；`installMode` 保持语义（skip 跳过 / frozen 按 lock / legacy 增量），**不用 npm ci**（不会清空重装）。
  - `version.json` 按线上格式写：`{应用名称, 镜像版本, 构建信息:{VERSION, GIT_LAST_COMMIT, GIT_COMMIT_TIME}}`，只改「镜像版本」；VERSION=`origin/<分支>`，GIT_LAST_COMMIT=`git log -1 --format='%H %s'`，GIT_COMMIT_TIME=`git log -1 --format=%ci`。
  - 基础镜像：`defaults.baseImage` = `registry.example.com:8088/open_source/nginx:1.31.10`；Dockerfile 有 `ARG IMAGE_VERSION` 就传 `--build-arg IMAGE_VERSION`，没有就用临时 Dockerfile 把 nginx 的 FROM 行换掉（不改项目文件，构建后清理）。
  - 推送：`docker buildx build --platform <platform> --push -t <image>`（当前单架构 `linux/amd64`；Docker driver 不支持多平台）。
- **阶段二**：`lib/release/remote.js`
  - 预检：目标机 sudo / compose 命令 + compose 文件/服务块/唯一 image 行/无卷挂载遮蔽，读出当前线上镜像；任何一项不过就停。
  - 备份 → **注释旧行 + 新增镜像行**（保留历史注释行，`remote-scripts.js`）→ `docker compose pull` → `up -d --no-deps` → 验证三件套（HTTP 200 / `version.json` 的「镜像版本」= 新镜像 / 首页 assets 指纹）。
  - 失败/回退用**注释法**：把当前行 `#` 掉、把旧镜像的注释行放开，再 up（`ROLLBACK_PY`）；备份文件只留作保险，不靠整文件覆盖回滚。
- **镜像 tag**：`<registry>/<repo>:<service>.<version>`（如 `my-app.3.8.1-20261214.release.3`）；`version` 为 `<baseVersion>-<YYYYMMDD>.release.<当天序号>`。
- **确认点**：阶段一结束停在「待确认部署」，卡片显示当前线上镜像（阶段一后预检）→ 人点「确认部署」才改生产；回滚同样要确认。
- **日志**：`data/release/logs/<id>.log` 逐行落盘，前端轮询增量读取（不依赖 EventSource）。

## 关键实现备忘

- **JMS 登录流程**：`/api/ssh/login` 先 `g` 回节点树 → `g<节点>` 拉资产列表 → 按地址/名称匹配出行号 → 才登录；匹配不到直接报错，**不盲选行号**（盲选会登错机器）。
- **多会话**：host 用 Map 保存会话，前端每个 tab 独立 xterm；WS ticket 一次性且绑定 sessionId。
- **执行通道分级**：`read` 自动执行、`risky` 进 `awaiting` 等面板确认、`blocked` 直接拒绝。只读白名单是精确模板（`lib/agent-exec/index.js`）：`sudo docker ps/logs/inspect/exec cat\|grep`、`grep`（含 `-A/-B` 数字参数）、`sed -n '<范围>p'`、只读 `curl` 探活（无 -X/-d/-F/-T/-o 文件）、`find` 只读（危险动作拦）等；多行命令**逐行判定**（全部只读才自动执行）；精确只读模板优先于 RISKY 规则。`wb_ssh_exec` 支持 `wait` / `timeout`（一次调用等结果，超时返回任务号）；`wb_ssh_task` 查任务。`runInternal` 供发版服务内部执行（跳审批、留审计）。
- **DBX 只读**：只放行 `select/with/explain/show`；行数上限、单元格截断；SQLite 只读模式打开。

## 文档

- `ARCH.md`：架构、发版链路与前端约定。
