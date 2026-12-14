# dsh-mini-board

<div align="center">

[English](./README.md) | **简体中文**

</div>

> 面向 **DS Bot / DSH** 的**类 Jira 轻量级项目管理与多 Agent 协作看板**。
> 三态看板 + 角色分工 + 一键建群 + 状态回写闭环，把「谁做什么、做到哪、结论是什么」
> 从群聊消息里搬到一块可视化看板上。

DSH bundle 插件：**同源寄生挂载**在 `/plugins/dsh-mini-board/`（不另起端口、不改宿主路由表）。
看板任务可派发给 Bot、可一键建群并写入群公告，Bot 通过 host 工具
`mini_board_list` / `mini_board_update` 自行查单与回写状态，形成
「建单 → 派发 → 认领 → 回写 → 归档」的开发协作闭环。

---

## 目录

- [核心特性](#核心特性)
- [看板与状态流转](#看板与状态流转)
- [任务分配与多 Agent 协作机制](#任务分配与多-agent-协作机制)
- [Host 工具](#host-工具)
- [HTTP API](#http-api)
- [配置项](#配置项)
- [安装](#安装)
- [目录结构](#目录结构)
- [使用示例](#使用示例)
- [安全模型](#安全模型)
- [维护巡检（自动归档）](#维护巡检自动归档)
- [开发与测试](#开发与测试)
- [多语言](#多语言)

---

## 核心特性

| 特性 | 说明 |
| --- | --- |
| 三态看板 | `todo` / `doing` / `done` 三列 + 每列计数 badge，卡片可直接下拉改状态 |
| 角色分工 | 每个任务可配置 **Owner 负责人 / RD 开发负责人 / QA 测试负责人**（均可多选） |
| 一键建群 | 依据任务与角色分工创建 DS Bot 群聊，自动写入**群公告**并发送**首条目标消息** |
| 状态回写闭环 | Bot 用 host 工具回写 `doing` / `done` + 结论文本，下次刷新可见 |
| 派发与建群三层回退 | 宿主 API → CLI 命令模板 → 兜底状态（`queued` / `ready_spec`），任何一层缺失都不阻断流程 |
| Bot 名册自动解析 | 人员下拉与建群成员取**宿主真实注册名**，杜绝「找不到 Bot：chief」类大小写事故 |
| 群解散自动归档 | 巡检到任务关联的群已解散，自动置 `done` 并写入归档结论 |
| 超期完成自动清理 | `done` 超过 7 天自动清理，避免看板无限膨胀 |
| 同源零端口 | 全部路由挂在 DSH 宿主 webServer 的 `/plugins/dsh-mini-board` 前缀下 |
| 侧栏入口 | 在 DS Bot 网页侧栏注入「待办」入口（可点）与「安全重启」按钮 |
| 无构建前端 | 零依赖 classic script，页面由服务端渲染 + 原生 JS 交互 |
| 故障可降级 | webServer / tools / dsh 任一宿主服务缺失，只降级对应功能，不崩宿主、不阻塞插件加载 |

---

## 看板与状态流转

看板页面路径：`/plugins/dsh-mini-board/`（与 DSH 同源）。

```
┌──────────── TODO ────────────┬──────────── DOING ────────────┬──────────── DONE ────────────┐
│  t_xxxx  标题                │  t_yyyy  标题                  │  t_zzzz  标题                │
│  来源: ui                    │  Owner: Chief  RD: minimax     │  完成于 2026-12-14T...       │
│  Owner: Chief                │  结论: ...                     │  QA: codex                  │
│  [状态▾] [详情/配置人员] [删] │  [状态▾] [详情/配置人员] [删]   │  [状态▾] [详情/配置人员] [删] │
└──────────────────────────────┴───────────────────────────────┴──────────────────────────────┘
```

### 状态机

```
   创建任务
      │
      ▼
  ┌──────┐  开始处理   ┌───────┐  验收通过   ┌──────┐
  │ todo │ ─────────► │ doing │ ──────────► │ done │
  └──────┘            └───────┘             └──────┘
      ▲                   │                     │
      └───── 打回重做 ────┘                     │ doneAt 自动盖戳
                                                 │ 超过 7 天自动清理
```

### 关键状态不变量

- 首次进入 `done` 时自动盖上 `doneAt` 时间戳；维持 `done` 只改备注时**不覆盖**已有时间戳。
- 从 `done` 改回 `todo` / `doing` 时**必须清空** `doneAt`，避免被 7 天清理窗口误删。
- 群解散自动归档写入一次性标记 `groupArchived`：用户手动拖回 `doing` 后，后续巡检不再把它弹回 `done`；
  改绑新群时该标记重置，新群重新纳入解散监测。

---

## 任务分配与多 Agent 协作机制

### 1. 建单

两种入口：

- **网页**：看板顶部「新增任务」表单 —— 标题（必填）、描述、负责人 Bot。
- **HTTP API**：`POST /plugins/dsh-mini-board/api/tasks`，可携带 `roles`（owner / rd / qa）与
  `autoDispatch` / `autoCreateGroup` 开关。

任务 ID 形如 `t_1a2b3c4d`（`t_` + 8 位十六进制）。

### 2. 角色分工

任务的 `roles` 字段承载类 Jira 的角色模型：

| 角色 | 键名 | 语义 |
| --- | --- | --- |
| Owner 负责人 | `roles.owner` | 牵头拆解、验收、决定任务是否收口 |
| RD 开发负责人 | `roles.rd` | 编码实现 |
| QA 测试负责人 | `roles.qa` | 独立验证与回归 |

三个角色都支持**多选**；任务成员（`assignee` + 三角色）去重后即为建群候选成员。

### 3. 一键建群

在任务详情弹窗点「创建任务群并发送目标」，插件会按以下顺序完成（每一步失败都会在界面上显式报错，不静默吞错）：

1. **建群** → 调用宿主 `create-room`，群名格式 `任务 <id> · <标题>`；
2. **落盘群 ID** → 群 ID 持久化失败时**不发送消息**，原标签页可安全重试；
3. **写入群公告** → 宿主 `create-room` 不接收 notice，故建群后由插件服务端补调
   `update-room` 写入固定四行公告（任务 ID / 标题 / 任务详情 / 协作要求）；
4. **发送首条目标消息** → 内容含任务 ID、目标、角色分工与**状态回写约定**，群里任一 Bot 都知道该回写哪条看板任务；
5. **跳转群聊** → 打开新群会话页。

### 4. 派发（可选）

派发支持三层渐进式回退，任何一层不可用都不会让流程「假绿」：

| 层级 | 机制 | 落库状态 |
| --- | --- | --- |
| 1 | 宿主 API `dsh.dispatch` | `dispatchStatus = dispatched`，状态自动推进到 `doing` |
| 2 | `dispatchCommand` CLI 模板（detached spawn） | `dispatchStatus = dispatched` |
| 3 | 兜底 | `dispatchStatus = queued`（待人工/脚本接手） |

建群同理，三层分别是宿主 `dsh.createGroup` → `createGroupCommand` CLI 模板 → `ready_spec`
（仅生成建群规格文本，**不假装建群成功**，界面显式标注）。

### CLI 命令模板

两种可选回退都使用 `spawn(file, args, { shell: false })`。插件先按引号和反斜杠
拆分模板，再在每个参数内替换占位符。带空格的任务值仍留在同一个参数内。可执行文件
由管理员在模板中固定。遇到未知占位符或进程启动失败时会明确报错。

插件不做 shell 展开。请选用把任务字段当作数据处理的可信程序，按该程序的参数规则使用
`--title={{title}}` 或支持时使用 `--` 分隔符。避免使用会把参数当作代码执行的解释器
或包装脚本。原先依赖 shell 特性的模板需要改写。

### 5. 状态回写闭环

派发给 Bot 的提示词里内置了明确的回写契约：

> 开始处理时把状态更新为 `doing`，完成后更新为 `done` 并在 `result` 字段写入简短处理结论；
> 优先调用 host 工具 `mini_board_update`（进程内、无需 HTTP 鉴权）。

Bot 回写后，看板卡片在下次刷新时显示「完成于 <时间>」与结论文本，Owner / QA 可据此收口。

---

## Host 工具

插件在 `tools` 服务上注册两个进程内工具（Bot 可直接调用，**无需 HTTP 鉴权**）：

### `mini_board_list`

查询看板任务，可按负责人与状态过滤。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `assignee` | string | 按负责人 Bot 名过滤；省略则返回全部 |
| `status` | string | 按状态过滤：`todo` / `doing` / `done` |

返回：JSON 字符串，`{ "tasks": [...] }`。

### `mini_board_update`

更新任务状态与结论。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `id` | string | 是 | 任务 ID，例如 `t_1a2b3c4d` |
| `status` | string | 否 | 新状态：`todo` / `doing` / `done` |
| `result` | string | 否 | 写入任务的简短结论 / 回执 |

返回：JSON 字符串，`{ "task": {...} }`；任务不存在时返回 `{ "error": "task not found: <id>" }`。

> `assignee` 过滤与 `status` 过滤均按**忽略大小写**匹配，存量任务里的小写 `chief`
> 仍能被筛出（只读兼容，不改历史数据）。

---

## HTTP API

统一前缀：`/plugins/dsh-mini-board`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/` | 看板页面（HTML） |
| GET | `/api/meta` | 返回 `{ bots, statuses, basePath }` |
| GET | `/api/tasks?status=&assignee=` | 任务列表，支持两个可选过滤参数 |
| POST | `/api/tasks` | 创建任务（可选 `autoDispatch` / `autoCreateGroup`） |
| PATCH | `/api/tasks/:id` | 更新任务（status / result / roles / group / groupId / title / description / assignee 等） |
| DELETE | `/api/tasks/:id` | 删除任务 |
| POST | `/api/tasks/:id/dispatch` | 派发给 assignee |
| POST | `/api/tasks/:id/create-group` | 按[建群分支](#create-group-的三种结果)处理任务 |
| POST | `/api/tasks/:id/notice` | 写入群公告（body：`{ "groupId": "..." }`），[检查写入回执](#notice-写入失败也可能返回-200) |

### 状态码约定

- `201` 表示建单成功，`200` 返回更新、派发、建群或写公告的处理结果。
- `400` 表示输入无效或操作出错，`404` 表示任务不存在。

### `/create-group` 的三种结果

检查响应中的 `group.status`：

| 状态 | 条件 | 结果 |
| --- | --- | --- |
| `created` | 宿主 `dsh.createGroup` 调用成功 | 宿主调用已完成，群元数据已记录到任务。 |
| `dispatched_cli` | 宿主接口不可用，且 `createGroupCommand` 已启动 | 命令进程已启动。实际是否建群以命令自身结果为准。 |
| `ready_spec` | 宿主接口与 CLI 均不可用 | 仅生成建群规格，未实际建群。 |

浏览器的一键建群通过宿主 `/api/bot` 创建群聊并发送首条目标消息。服务端可选 CLI
遵循 [CLI 命令模板](#cli-命令模板)。

### `/notice` 写入失败也可能返回 200

即使 HTTP 返回 `200`，也要检查 `written`。宿主写入失败时响应含
`written: false`、`error` 和 `status`，任务同时将失败原因保存到 `group.noticeError`。

### 请求体示例

```jsonc
// POST /api/tasks
{
  "title": "miniboard 推送 github",
  "description": "把插件复制到独立仓库并补充 README",
  "assignee": "minimax",
  "roles": { "owner": ["antigravity"], "rd": ["minimax"], "qa": ["codex"] },
  "autoCreateGroup": true
}
```

```jsonc
// PATCH /api/tasks/t_1a2b3c4d
{ "status": "done", "result": "已推送并完成脱敏自查" }
```

---

## 配置项

全部字段走 `src/index.mjs` 里 `Config`（schemastery）的默认值，需要覆盖时在 profile 的
`cordis.patch.yml` 里给本条目加 `config` 段。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `basePath` | `/plugins/dsh-mini-board` | 寄生在 DSH 宿主路由下的统一前缀（尾部斜杠自动去除） |
| `dataFile` | 插件目录 `data/tasks.json` | JSON 持久化文件路径（目录/文件缺失时自动创建） |
| `dshHomeUrl` | `/` | 看板右上角「返回 DSH 首页」的链接地址 |
| `bots` | `Chief` / `antigravity` / `codex` / `minimax-pro` / `minimax` | 宿主名册不可读时的兜底名单 |
| `dispatchCommand` | 空 | 单 Bot 派发 CLI 参数模板（占位符 `{{id}}` `{{bot}}` `{{title}}` `{{prompt}}`） |
| `createGroupCommand` | 空 | 建群并设置群目标的 CLI 参数模板（占位符 `{{id}}` `{{name}}` `{{members}}` `{{owner}}` `{{rd}}` `{{qa}}` `{{goal}}`） |

### Bot 名册解析（人员选项的真源）

看板的人员下拉与建群成员必须使用**宿主真实注册名**（如 `Chief` 而非 `chief`），
否则建群会报「找不到 Bot：chief」。名册按以下顺序解析：

1. 宿主注入的 `dsh.listBots()`（若宿主提供）；
2. 宿主 `<DSH_HOME>/bot/state.json` 的 `bots` 字典（与宿主 `list_bots` 同源，**只读**）；
3. 配置项 `bots` 兜底名单。

名字匹配与宿主 `findBot` 同口径（trim + 忽略大小写）：唯一命中即归一到宿主真实名后落盘；
命中 0 个或多个时**显式报错**，绝不静默吞掉真正不存在的 Bot。存量任务里的旧写法
（如小写 `chief`）按只读兼容处理——不改写历史数据，只在选人与过滤时按真实名对齐。

---

## 安装

### 方式一：DSH CLI（推荐）

```sh
dsh plugin --profile web add "link:$(pwd)"
```

在克隆后的插件目录中执行，命令会添加本地链接。同时需要 `dsh.profile.bundles` 中包含 `dsh-mini-board` 条目。

### 方式二：pnpm

```sh
plugin_dir="$(pwd)"
(cd "${DSH_HOME:-$HOME/.dsh}/profiles/web" && pnpm add "link:$plugin_dir")
```

同样在插件目录执行这组命令。安装后重启 DSH，看板地址为 `/plugins/dsh-mini-board/`。

### 依赖

- Node.js `>= 22`
- DSH `>= 0.2.3-alpha.4 < 0.3.0-0`
- `@deepseek-ai/schemastery` 为**可选** peer dependency：解析失败时 `Config` 降级为
  `undefined`，插件其余能力不受影响。

---

## 目录结构

```
dsh-mini-board/
├── package.json          # 插件 manifest（bundle 声明、client 注入、engines）
├── cordis.patch.yml      # 挂载入口（insert dsh-mini-board）
├── .gitignore            # 排除 data/、node_modules/、密钥、日志、临时文件
├── README.md             # 英文主文档
├── README.zh-CN.md       # 本文档（简体中文）
├── LICENSE
├── src/
│   ├── index.mjs         # 插件入口：路由注册、派发/建群、维护巡检、host 工具注册
│   ├── store.mjs         # TaskStore：JSON 原子持久化、角色归一、doneAt 不变量、群对账与超期清理
│   ├── command-args.mjs  # CLI 模板分词与逐参数替换
│   ├── host-state.mjs    # 宿主 state.json 只读解析（bots 名册 / rooms 字典，fail-safe 返回 null）
│   ├── ui.mjs        # 看板 HTML 渲染 + 内联交互脚本 + 协议白名单守卫 safeUrl
│   └── ui/
│       └── client.js     # 网页侧栏「待办」入口与「安全重启」按钮注入
└── test/
    ├── regression.test.mjs           # 回归：safeUrl、建群回退、Cordis 严格 Proxy、内联脚本语法锁
    ├── bot-name-resolution.test.mjs  # Bot 名册解析与大小写归一
    ├── maintenance.test.mjs          # 群解散对账、done 超期清理、doneAt 不变量
    ├── notice-and-fix.test.mjs       # 群公告写入与 Host/cookie 原样转发
    ├── command-injection.test.mjs  # CLI 参数边界与启动错误
    └── one-click-notice.e2e.test.mjs # 一键建群全链路端到端
```

运行态数据落在 `data/tasks.json`（插件目录内，已 `.gitignore`，**不入仓**）。

---

## 使用示例

### 例 1：网页建单 → 建群 → 回写

1. 打开 `/plugins/dsh-mini-board/`，填标题与描述，选负责人，点「新增任务」；
2. 点卡片标题打开详情，配置 Owner / RD / QA 三类角色；
3. 点「创建任务群并发送目标」——群创建、群公告写入、首条目标消息发送、跳转群聊一气呵成；
4. Bot 在群里用 `mini_board_update` 回写 `doing` → `done` + 结论；
5. 看板卡片显示「完成于 <时间>」与结论文本。

### 例 2：命令行建单（脚本 / 定时任务）

```sh
curl -sS -X POST "http://127.0.0.1:${DSH_PORT:?Set DSH_PORT}/plugins/dsh-mini-board/api/tasks" \
  -H 'content-type: application/json' \
  -b "${DSH_COOKIE:?Set DSH_COOKIE}" \
  -d '{
    "title": "补充 README 的功能介绍",
    "description": "严格依据实际源码撰写",
    "assignee": "minimax",
    "roles": {"owner": ["antigravity"], "rd": ["minimax"], "qa": ["codex"]},
    "autoCreateGroup": true
  }'
```

将 `DSH_PORT` 设为本机 DSH 端口，将 `DSH_COOKIE` 设为已登录会话的 Cookie。
`autoCreateGroup` 走服务端[建群分支](#create-group-的三种结果)。

### 例 3：Bot 侧查单与回写

```
# 查我名下的任务
mini_board_list { "assignee": "minimax" }

# 开始处理
mini_board_update { "id": "t_1a2b3c4d", "status": "doing" }

# 完成后写结论
mini_board_update {
  "id": "t_1a2b3c4d",
  "status": "done",
  "result": "README 已补充功能介绍；脱敏自查 0 命中"
}
```

---

## 安全模型

- **全路由恒定 `required`**：一律继承 DSH `dsh-webui-auth` 登录态，**无匿名放行**。
  早期版本存在「回环 Host → anonymous」豁免，在裸 TCP 隧道（frp）下实测可被伪造
  `Host: 127.0.0.1` 绕过——公网入口即可匿名全量 CRUD。Host 头客户端可控、隧道流量的
  socket peer 恒为本机拨号，两层都没有可靠的回环信号，故鉴权统一由宿主层强制。
- **本机 Bot 回写请用进程内工具** `mini_board_list` / `mini_board_update`（无需 HTTP 鉴权）；
  浏览器访问看板页面 / HTTP API 需已登录 DSH web。
- **协议白名单守卫 `safeUrl`**：仅放行 `http(s)://` 绝对地址与单斜杠开头的站内相对路径；
  拦截 `file://`、`javascript:`、`data:` 与协议相对 `//evil.com`。
- **只读宿主文件**：`src/host-state.mjs` 绝不写宿主 `state.json`；文件缺失 / 坏 JSON /
  结构异常一律返回 `null`（**绝不返回空对象**——空对象会被读成「所有群都没了」，
  从而把全部任务误置 done）。
- **请求体大小上限 1 MB**，超出即拒绝并断开。

---

## 维护巡检（自动归档）

插件启动时立即跑一次，之后每 **5 分钟**跑一次；读接口兜底触发（最短间隔 3 秒，避免高频读打爆磁盘）。

1. **群解散对账**：只读宿主 `state.json` 的 `rooms` 字典——群记录被删除即代表群已解散。
   误判防护：未观测到过该群存在时，要求「距建群已超 5 分钟宽限期」且「连续 2 次探测缺失」
   才判解散，避免群刚建、宿主尚未落盘的竞态。
2. **done 超期清理**：清理超过 **7 天**的 `done` 任务。基准时间 `doneAt` 优先，
   存量无 `doneAt` 的旧任务按 `updatedAt` 兜底、再退 `createdAt`；
   全部不可解析则**跳过并在日志中回报**，绝不盲删。

任一步失败都不影响看板可用性（异常被捕获并记入插件日志）。

---

## 开发与测试

```sh
# 依赖
pnpm install

# 跑全部测试
node --test test/

# 语法自检
node --check src/index.mjs
node --check src/store.mjs
node --check src/ui.mjs
```

测试全部落在 `os.tmpdir()` 的 `mkdtemp` 目录，**绝不写生产 `data/tasks.json`**。

> `test/regression.test.mjs` 会尝试加载宿主 profile 里的真实 `@deepseek-ai/schemastery`
> 以验证 `Config` 是真实可调用 Schema；找不到时降级为纯内存可调用 stub。
> 可用环境变量 `SCHEMASTERY_PKG_DIR` 指定包目录，或设置 `DSH_HOME` 让脚本按默认路径推导。

---

## 多语言

本仓库提供两份本地化 README，彼此同步并与源码保持一致：

- **English** — [`README.md`](./README.md)（英文主文档）
- **简体中文** — [`README.zh-CN.md`](./README.zh-CN.md)（本文档）

---

## License

MIT
