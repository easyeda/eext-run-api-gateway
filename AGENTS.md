# AGENTS.md

本文件给在本仓库工作的 AI Agent（Claude Code 等）看的：项目是什么、代码在哪、改动时必须遵守的约定。
面向用户的说明见 [README.md](README.md)，更新记录见 [CHANGELOG.md](CHANGELOG.md)。

## 项目概述

嘉立创EDA专业版（EasyEDA Pro）扩展「Run API Gateway」。把 EDA 通过 **MCP** 桥接给用户自己的
CLI / GUI Agent（Codex、Claude Code、Trae、WorkBuddy、Cursor、Claude Desktop 等），
由 Agent 在自己界面里对话并操作当前工程。

```
GUI Agent / CLI Agent  ⇄  MCP(Streamable HTTP / stdio 转发)  ⇄  bridge.mjs  ⇄  长轮询  ⇄  EDA 扩展入口
                                                                                              ▲
                                                                                   只读状态  │
                                                                          EDA 小面板（状态 + 设置）
```

三段职责：

| 段 | 位置 | 运行时 | 职责 |
|---|---|---|---|
| 扩展入口 | [src/index.ts](src/index.ts) | EDA 扩展运行时 | 启动后台 `BridgeRuntime`、菜单、状态小窗 / 设置页 |
| 后台运行时 + 设置 | [src/core/](src/core/)、[iframe/src/](iframe/src/) | 入口 / 面板 iframe | 连接、心跳、任务执行、结果规范化、设置与诊断 |
| 本地桥接服务 | [bridge/bridge.mjs](bridge/bridge.mjs) | 用户本机 Node ≥ 20 | 配对与令牌、任务队列、MCP 服务、导出、日志 |

**插件不托管 Agent、不保存模型密钥、没有对话面板、没有审批、没有权限模式。**
Agent 直接通过 MCP 调 `eda_*` 工具；是否允许写操作由 Agent 客户端自己控制。
桥接只负责执行并把结果回传。

## 目录结构

| 路径 | 内容 |
|---|---|
| [extension.json](extension.json) | 扩展清单：uuid、版本、菜单（`registerFn: openPanel`）、`entry: ./dist/index` |
| [src/index.ts](src/index.ts) | 扩展入口：`activate` 启动 `BridgeRuntime`、`openPanel`（380×90 状态小窗）、`openSettings`（440×640）、`selftest` |
| [src/core/runtime.ts](src/core/runtime.ts) | 后台运行时：发现服务、心跳、任务长轮询、执行、索引同步 |
| [src/core/control.ts](src/core/control.ts) | 设置页控制：配对、状态、MCP 配置、活动、导出、日志、诊断、索引 |
| [src/core/executor.ts](src/core/executor.ts) | 工具执行器：claim → 执行 → `toPlain` 规范化 → 回传；语义工具路由 |
| [src/core/tool-kit.ts](src/core/tool-kit.ts) | 语义工具共享层：结果包装（`ok` / `ToolError`）、运行时探测、动态调用、校验、轮询、commandGroup |
| [src/core/project.ts](src/core/project.ts) 等 | 语义工具实现：project / library / pcb / schematic / check / export / view / order，一个 action 一条链路（v4.1 主通道 + v3.2 降级见 `tmp/mcp-技术方案.md` §6 矩阵） |
| [src/core/protocol.ts](src/core/protocol.ts) | 协议常量与类型（无会话 / Agent / 策略类型） |
| [src/core/bridge-client.ts](src/core/bridge-client.ts) | HTTP 客户端（统一走 `eda.sys_ClientUrl.request`）、`BridgeError` |
| [src/core/connection.ts](src/core/connection.ts) | 服务发现、连接配置校验、浏览器版提示 |
| [src/core/context.ts](src/core/context.ts) | 采集 EDA 版本/模式、工程、文档、图页、选中对象；含 `capabilities` |
| [src/core/doc-service.ts](src/core/doc-service.ts) | 封装 `eda.sys_Help.help`，渐进式 API 文档 + 索引生成 |
| [src/core/docs-index.ts](src/core/docs-index.ts) | 扩展数据库里的 API 索引解析 / 描述 |
| [src/core/bundled-index.ts](src/core/bundled-index.ts) | 打包内置的 `api-index.json`（入口构建不引入服务包 zip） |
| [src/core/assets.ts](src/core/assets.ts) | 服务包 zip（只给设置面板用） |
| [src/core/host.ts](src/core/host.ts) | 宿主抽象（`iframe` / `entry` 两种）+ 极简 `Emitter` |
| [iframe/src/](iframe/src/) | 设置面板源码：`app.js`（无框架）、`style.css`、`icons.js`、`index.html` 模板 |
| [bridge/bridge.mjs](bridge/bridge.mjs) | 本地桥接服务，**单文件、零第三方依赖**（约 1500 行） |
| [bridge/](bridge/) 其余 | `config.json` 默认配置、唯一启动脚本 `start-gateway.bat` / `.sh`、`stop.bat` / `stop.sh`、`README.txt` / `README.en.txt`、给 Agent 自己接入用的 `AGENT-SETUP.md`、技能模板 `AGENT-SKILL.md` |
| [build/](build/) | `version.ts` 版本递增、`assets.ts` 资源生成、`packaged.ts` 打包；`dev.ts` / `update.ts` / `manifest.ts` / `utils.ts` 属 SDK 框架 |
| [config/](config/) | esbuild 配置（SDK 框架） |
| [tools/gen-api-index.mjs](tools/gen-api-index.mjs) | 通过编辑器 CLI 调用面板的 `DocService.buildIndex()` 生成 API 索引 |
| [locales/](locales/) | i18n 文案 |
| [.github/workflows/build.yml](.github/workflows/build.yml) | 手动触发构建并发布 Release；`build-branch.yml` 只构建分支产物 |

## 关键机制（改动前先读懂）

**连接与配对**：设置面板扫描 `127.0.0.1:49800–49809`（记忆端口优先）
→ 免令牌 `GET /v1/health` 校验 `service === 'easyeda-gateway'`，并读取 `autoPair`
→ 默认 `autoPair: true`：用空配对码 `POST /v1/pair` 直接换令牌（存扩展数据库 `hub.token`）
→ 若 `autoPair: false`：才使用 6 位配对码
→ 校验 `PROTOCOL` → 心跳 10s、任务长轮询 20s。

**WebSocket 回退**：浏览器版（如 JLCONE 客户端内嵌的 EasyEDA Pro）里公网页面到 `127.0.0.1` 的 fetch/XHR 会被 Chromium 的 PNA/CORS 拦截；扩展会自动改用桥接服务的 `ws://127.0.0.1:<port>/ws` RPC 端点（同一套路由、Bearer 令牌、Host/Origin 校验与 autoPair，支持并发与长轮询）。Agent 侧仍是 MCP（`/mcp` 或 `--mcp-stdio`），不受影响；桌面客户端与普通浏览器仍优先走 HTTP。

**后台运行时**：不随扩展启动自动连接。用户点菜单（`openPanel` / `openSettings`）时才调用
`ensureRuntime()` 启动 [runtime.ts](src/core/runtime.ts)，使用 [host.ts](src/core/host.ts) 的
`createEntryHost(eda)`（入口作用域的 `eda` + `sys_Timer`）。
关闭状态面板后，`onWindowButton` / `onBeforeCloseCallFn` 调用 `stopRuntime()` 断开连接并提示
（`runtime.dispose()` 会 fire-and-forget 调用 `POST /v1/bridge/disconnect`，让桥接立即标记该窗口离线，避免幽灵窗口）；
关闭设置页不影响连接，最小化也不会断开。再次点菜单会重新创建运行时。
面板本身不消费任务。

> EDA 4.1.128+ 在 `with (sandbox)` 中执行扩展入口，`eda` 是入口作用域变量，不在 `globalThis` 上。
> `createEntryHost()` 必须传入入口里的 `eda`（`createEntryHost(eda)`）；只读 `globalThis.eda` 会报
> 「未找到 eda 运行时」，导致后台运行时不启动。

**任务执行**（[executor.ts](src/core/executor.ts)）：`claim` → 执行 → `toPlain` 规范化
（处理图元 `getState_*`、Blob、循环引用、200 项/256KB 截断）→ 回传。
超 256KB 的结果写入 `blobs/` 文件，工具返回绝对路径和 preview，Agent 直接读文件。
`sys_ClientUrl` 没有 abort，超时只丢弃迟到响应；**已认领的任务服务绝不重投**，未认领的会回队列，
所以丢响应不丢任务。

**多窗口指定操作**：每个 EDA 窗口各跑一个 `BridgeRuntime`（独立 `clientId`），桥接 `clients` Map 按 `clientId` 记录心跳上下文。
除 `eda_task` 外所有 MCP 工具统一接受可选参数 `window`（clientId / 工程 UUID / 工程名，忽略大小写），
`callTool` 在派发前取出并删除它（扩展 handler 看不到），作为 `target` 传给 `enqueueTask`：
- 带 `window` → `resolveWindowTarget()` 解析并绑定 `task.clientId`（`pinned`），`pump` 永不改投其他窗口；目标忙时排队等它，
  排队期间目标离线/断开 → `WINDOW_DISCONNECTED`；在线但不轮询超过 30s（`WINDOW_QUEUE_GRACE_MS`）→ `WINDOW_NOT_RESPONDING`；
  解析失败返回结构化工具错误：`WINDOW_REQUIRED` / `WINDOW_NOT_FOUND` / `WINDOW_AMBIGUOUS` / `WINDOW_OFFLINE`（`HttpError.extra` 带 `windows` 清单）。
- 不带 `window` → 候选窗口（`isOnline && isConsumer`）0 个 `EDA_NOT_CONNECTED`、1 个走原逻辑、≥2 个 `WINDOW_REQUIRED`；
  `eda_context` 例外：多窗口且无 `window` 时桥接直接返回 `{ ambiguous: true, windows, hint }`（不进队列），成功结果额外带 `window` / `windows`。
- `statusPayload()` 新增 `windows: windowList()`（`clients` / `consumer` 旧字段形状不变）；`/v1/bridge/clients` 返回富化清单；
  `POST /v1/bridge/disconnect`（需 Bearer，只断开请求头 `X-Client-Id` 自己）用于关闭面板时立即离线；`sweepTasks` 清理离线超过 10 分钟的 client。
- CLI：`status` 输出 `windows` 与多窗口 `hint`；`call` 支持 `--window <target>` 与 `EASYEDA_GATEWAY_WINDOW`；stdio 转发按 `EASYEDA_GATEWAY_WINDOW` 注入 `arguments.window`（显式值不覆盖）。
- 设置页「运行信息」优先显示本窗口 `control.context`，并列出 `status.windows` 在线窗口（按工程 uuid 标出「本窗口」）。

**没有审批 / 没有权限模式**：桥接和扩展都不判断 read / write / dangerous，不弹确认框，
不提供「只读 / 全自动」。`eda_call`、`eda_script`、`eda_export` 及全部语义工具直接执行。
是否允许写操作由 Agent 客户端自己控制。**不要重新引入 `policy.ts` / `methodRisk` / `awaiting_approval`**，
除非需求明确要求恢复审批。

**`sys_*` 完全放开**：不保留类级黑名单。桌面客户端可以调用任何 `sys_*` 接口。

**浏览器版能力声明**：在线浏览器版没有桌面客户端的系统级接口。`eda_context` 返回顶层
`runtime`（`desktop` / `browser`），以及 `eda.isWeb` / `eda.isClient` / `eda.privateEdition`
与 `eda.capabilities.systemApi` / `capabilities.saveFile`（运行时探测）。私有化部署可能是
专属客户端（`runtime=desktop`，仅在线模式）或浏览器版（`runtime=browser`）。
执行器在浏览器版调用不可用的 `sys_*` 时返回 `API_UNAVAILABLE_IN_BROWSER`；
需要 EDA 产出的文件时，`eda_export` 直接返回 base64（超 256KB 走 blobs 文件），由 Agent 自己写盘。
这不是权限限制，是运行时能力差异。

**MCP 工具**（`bridge.mjs` 的 `MCP_TOOLS`，共 13 个，端点 `POST /mcp`）：
`eda_context`、`eda_project`、`eda_api`、`eda_library`、`eda_call`、`eda_script`、
`eda_pcb`、`eda_schematic`、`eda_check`、`eda_export`、`eda_task`、`eda_view`、`eda_order`。
action 命名统一 `动词_名词`（如 `get_snapshot` / `add_pour` / `route_tracks` / `export_bom` / `order_pcb`）。
`initialize` 返回 `instructions`，工具定义带 `annotations`（读写提示）。

**Agent 接入**：桥接不启动 Agent。三种方式：
- HTTP MCP：`http://127.0.0.1:<port>/mcp` + `Authorization: Bearer <agentToken>`；
- stdio 转发：`node bridge.mjs --mcp-stdio`，读取 `endpoint.json` 的真实端口，把 JSON-RPC 转发给主服务；
- CLI 模式（客户端不支持 MCP / IT 禁止 Agent 安装或注册 MCP 时）：`node bridge.mjs status` / `tools` / `call <tool> [--args '<json>' | --args-file <path>] [--window <target>]`，内部同样调用本地 `/mcp`，不修改 MCP 配置；`tools` / `call` 通过 `ensureService()` 自动在后台拉起服务（`--no-start` 关闭），退出码 `0` 成功 / `1` 工具错误 / `2` 连接或参数错误。设置页「接入 Agent」提供 CLI 模式提示词与命令示例。
客户端名称取 User-Agent 已知产品名 > MCP `initialize` 的 `clientInfo.name` > `X-Bridge-Client` 头（stdio 转发器会把 clientInfo.name 回填到该头），
只用于日志，不参与权限判断，也不在状态面板展示；已知产品名名单在 `config.json` 的 `agentNames`（小写子串匹配，用户配置整表替换默认值）。
`GET /v1/mcp/config` 给设置面板返回 URL / token / stdio 命令。

服务包里附带 `AGENT-SETUP.md` 和 `AGENT-SKILL.md`。
设置页会生成一段「让 Agent 自己安装」的提示词：只告诉 Agent 解压目录并让它读取 `AGENT-SETUP.md`；
Agent 再把服务复制到自己的默认 MCP / 服务目录、安装技能、选择 stdio / HTTP 启动；只有启动失败时才让用户运行 bat。
改客户端接入方式时，这些文件、设置页提示词、README 要一起更新。

安装流程还要处理旧版兼容：旧版 Run API Gateway 依赖 `easyeda-api` 技能和 WebSocket（49620–49629）。
`AGENT-SETUP`、设置页提示词、README 都要提醒 Agent 检查旧技能，询问用户是否移除或禁用，不要直接删除；
仅做扩展开发时保留 `easyeda-api`，但禁止再走它的 WebSocket 桥接。

**文件产出**：
- **EDA 产出的文件统一走 `eda_export`**：预设 `export_bom` / `export_gerber` / `export_pick_place` /
  `export_step` / `export_pdf` / `export_netlist`（按当前激活文档自动选 PCB / 原理图接口）；
  `save_file` 动作兜底任意返回文件的接口：返回值是 File / Blob / 字符串 / 字节数组时，传 `path` 用
  `sys_FileSystem.saveFileToFileSystem` 直接写入该绝对路径（不覆盖，`overwrite: true` 先删）；
  不传 `path` 则 `host.saveFile` 弹系统保存对话框。
- **浏览器版**：`eda_export` 直接返回 base64（超 256KB 由执行器走 blobs 文件），由 Agent 自己写盘，
  不再返回 `UNSUPPORTED_IN_BROWSER`。
- Agent 自己生成的内容（报告、CSV、脚本）直接用自己的文件系统写，不经过桥接。

**API 索引三级来源**：扩展数据库里用户生成的（设置 → 诊断 → 更新 API 索引）
> 本地服务上版本一致的快照 > 打包内置的 `api-index.json`。
运行时连接后由 `syncDocs()` 决定是否上传；面板自己也可以生成并上传。
运行时启动时还会调用 `autoUpdateDocsIndex()`：当前 EDA 版本与已保存索引（没有则以内置索引为准）不一致时
（包括低版本 EDA 降级），后台用 `sys_Help` 重建索引、写入数据库并上传，不阻塞启动；
不使用、也不保留比当前 EDA 更新的索引。

**桥接服务配置目录**：Windows `%LOCALAPPDATA%\easyeda-gateway`，
macOS/Linux `~/.config/easyeda-gateway`（可用 `EASYEDA_GATEWAY_HOME` 覆盖），
内含 `config.json`、`tokens.json`、`blobs/`、`docs/`、`logs/`、`endpoint.json`。
`bridge.mjs` 里的 `VERSION`（`1.0.0`）与扩展版本号相互独立，只有 `PROTOCOL` 需要两端一致。

## 常用命令

```shell
npm install
npm run build           # 使用 extension.json 的正式版本打包，不修改版本文件
npm run build:dev       # 临时版本 <version>-<MMDDHHmm> 只写入构建产物，本地版本文件不改
npm run debug           # 联调：本地 ws://localhost:59394 推送 eext；不递增版本
npm run lint            # eslint（antfu 配置）；npm run fix 自动修复
npm run index:generate  # 重新生成 src/assets/api-index.json（需桌面客户端运行、扩展已装并开启外部交互）
npm run assets          # 只生成服务包 zip、iframe/index.html
npm run update:check    # 检查 SDK 框架文件是否有更新
```

`npm run build`：`assets` → `compile` → `packaged`。
`npm run build:dev`：`version:bump`（临时版本只记录到 `tmp/build-version.txt`）→ `assets` → `compile` → `packaged` → `dev:repack`（把临时版本写进 .eext 内的 extension.json 并重命名产物）。

构建脚本用 `ts-node` 启动，但 `.ts` 的 ESM 加载依赖 Node 内置类型剥离；CI 的 Node 版本固定为 **24**。
Node 20 下 `ts-node ./build/version.ts` 会报 `ERR_UNKNOWN_FILE_EXTENSION`。

## 生成物与不要手改的文件

| 文件 | 由谁生成 |
|---|---|
| [iframe/index.html](iframe/index.html) / `iframe/settings.html` / `iframe/permission.html` | `build/assets.ts`：把 `style.css`、`icons.js`、`src/core` 打包出的 `AgentBridgeCore`、`app.js` 内联成单文件；三份内容相同，靠 `window.__BRIDGE_VIEW__` 区分主面板 / 设置页 / 权限提示 |
| `build/assets/easyeda-gateway.zip` | `build/assets.ts` |
| [src/assets/api-index.json](src/assets/api-index.json) | `tools/gen-api-index.mjs`（提交进仓库，打包时内联） |
| `bridge/endpoint.json` | 桥接服务运行时写入 |
| `dist/index.js`、`build/dist/*.eext` | `npm run compile` / `npm run packaged` |
| [.sdk-manifest.json](.sdk-manifest.json) | `build/manifest.ts`；记录 SDK 框架文件哈希 |

以上除 `src/assets/api-index.json` 外都在 `.gitignore` 里。

`build/dev.ts`、`build/packaged.ts`、`build/update.ts`、`build/utils.ts`、`config/esbuild.common.ts`、`config/esbuild.prod.ts`
是 SDK 框架文件（哈希记录在 `.sdk-manifest.json`），只通过 `npm run update` 更新，不要手改。
`build/version.ts`、`build/assets.ts` 是本项目自己的脚本，可以改。

## 代码风格与约定

- ESLint 用 `@antfu/eslint-config`：**tab 缩进、单引号、分号**；`pre-commit` 钩子跑 `lint-staged`。
- 注释、提交说明、文档一律用中文。
- `tsconfig` 全量 `strict`；EDA 全局对象没有完整类型，宿主侧统一用 `host.eda: any`。
- 核心逻辑（`src/core`）不直接依赖 DOM 或具体定时器，一律通过 `Host` 接口；视图层只通过方法与核心交互。
- 面板视图（[iframe/src/app.js](iframe/src/app.js)）是无框架 IIFE，只依赖全局 `ICONS` 与 `window.AgentBridgeCore`；
  核心实例挂在 `window.__bridge`。
- 扩展存储 key 统一 `hub.*` 前缀，走 `eda.sys_Storage.getExtensionUserConfig` / `setExtensionUserConfig`。
- **`bridge/bridge.mjs` 必须保持单文件、零第三方依赖**（服务包要离线可用）；新增逻辑只用 Node 内置模块。
- 服务包里的 **bat 必须纯 ASCII**（`build/assets.ts` 的 `checkBat()` 会校验）；仓库里存 LF，打包时转 CRLF。
  `start-gateway.bat` 的占位符 `__NODE_VER__` / `__NODE_SHA256__` / `__BRIDGE_VER__` / `__BRIDGE_URL__` / `__BRIDGE_SHA256__`
  必须全部被替换。
- 启动脚本只有 `start-gateway.bat` / `.sh` 两个，**不再安装 / 检测 / 选择 Agent**；
  只准备 Node + 启动桥接。
- 临时脚本、调试 dump 一律放项目根目录的 `tmp/`（已在 `.gitignore`），不要散落在根目录。

## 版本号与发布

- EDA 清单不支持 4 段版本（如 `2.0.0.12141103`），会报「扩展必须拥有 name、version 和
  entry 字段并符合其约定格式」；开发构建使用 3 段正式版本加 `-MMDDHHmm` 后缀。
- `npm run build` 直接使用 `extension.json` 的正式版本打包，不修改任何版本文件。
- `npm run build:dev` 的临时版本 `<extension.json 的 version>-<MMDDHHmm>` 只出现在构建产物里
  （.eext 内的 extension.json、iframe 内嵌服务包 bat 的 `__BRIDGE_VER__` 占位符）；
  本地 `extension.json`、`package.json`、`package-lock.json` 全程不改、无需还原，仓库版本保持
  维护者填写的正式版本。`version:bump` 曾会改写这三个文件，现仅保留 `restoreVersion()` 兼容
  清理旧流程残留。
- 发布工作流使用 `npm run build`，Release tag 为 `v<正式版本>`，与清单一致；分支构建工作流使用
  `npm run build:dev` 生成带时间后缀的测试包。发布由 GitHub Actions 手动触发。
- 开发、提交、推送都在 `main` 分支，不建功能分支。
- 本仓库远程是 GitHub（`git@github.com:easyeda/eext-agent-bridge.git`），提交信息不套用嘉立创 GitLab 的问题 ID 规范。

## 打包范围

`.eext` 内容由 [.edaignore](.edaignore) 决定：打包的是 `dist/`、`iframe/index.html`、`extension.json`、`images/`、`locales/` 等；
`src/`、`bridge/`、`iframe/src/`、`build/`、`config/`、各类配置文件**不进包**。

## 安全边界（不要破坏）

- 桥接服务只监听 `127.0.0.1`；非本机监听必须在 `config.json` 显式 `allowRemote: true`。
- 除 `GET /v1/health`、`POST /v1/pair` 外所有接口都要 Bearer 令牌；校验 `Host` 头防 DNS 重绑定。
- 配对码 6 位、10 分钟轮换、失败限流；默认 `autoPair: true` 时不使用配对码，任何本机客户端都可以用 `name: easyeda-gateway` 自动换取 panel token。需要更严格的本地隔离时，把 `config.json` 的 `autoPair` 设为 `false`。
- 浏览器版跨域：公有云只接受 `lceda.cn`、`easyeda.com`、`oshwhub.com` 及其 https 子域；
  localhost、内网 IP、单标签主机名和内网域名后缀（私有化部署）自动允许。公网自定义域名的
  私有化部署不自动配对，首次必须输入服务窗口的配对码。
- 插件与桥接服务都不保存模型密钥。
- **桥接不做审批、不做权限模式、不保留 `sys_*` 黑名单**：拿到 MCP 令牌的 Agent 可以执行全部 EDA 接口。
  这是产品决定；文档和设置页必须明确提示用户在 Agent 客户端里开启写操作确认。
- 浏览器版缺少系统接口是能力差异，不是安全边界；必须通过 `eda_context` / MCP instructions / 明确错误告诉 Agent，
  文件类需求由 `eda_export` 的 base64 / blobs 机制兜底。

## 联调提示

- 设置页「未检测到本地服务」：服务窗口没开 / 扩展没开「外部交互」权限 / 端口不在 49800–49809 / 浏览器版没允许本地网络访问。
- `npm run debug` 需要编辑器进入扩展调试模式；`npm run index:generate` 需要桌面客户端 + 已安装本扩展 + 已开外部交互。
- 协议不兼容时设置页会报 `VERSION_MISMATCH`：两端 `PROTOCOL` 必须一致，改协议要同时改
  `src/core/protocol.ts` 与 `bridge/bridge.mjs` 并重新打包服务包。
