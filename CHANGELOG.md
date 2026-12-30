# 2.1.1 - 2026.12.29

## 中文

1. 连接失败后使用内嵌文本检查外部交互权限，避免请求企业首页触发单点登录。
2. 在非 lceda.cn 站点支持设置可信 EDA 地址。导出并启动新服务包后，指定站点可自动配对。
3. 合并 PR #12：状态小窗与设置页不再拦截画布 ESC（`Alt + N` 测量 / 布线可按 ESC 退出，标题栏按 ESC 不再误关小窗）。
4. 未开启「外部交互」权限时，桥接小弹窗状态显示「未允许外部交互」而非「未连接」。

## English

1. Check external interaction permission with inline data after connection failure to avoid redirecting to enterprise sign-in.
2. Allow a trusted EDA origin outside lceda.cn to pair automatically after exporting and starting the updated service package.
3. Merged PR #12: the status panel and settings page no longer intercept the canvas ESC key (`Alt + N` measure / routing can exit with ESC; ESC on the title bar no longer closes the panel by mistake).
4. When External Interaction is not enabled, the bridge status panel shows "External Interaction off" instead of "Disconnected".

# 2.1.0 - 2026.12.26

## 中文

1. 新增多窗口指定操作：同时打开多个 EDA 窗口时，所有 MCP 工具统一支持可选参数 `window`（`clientId` / 工程 UUID / 工程名，忽略大小写）把调用指定到对应窗口；只开一个窗口时行为不变，无需传参
2. 多窗口且未指定 `window` 时不再静默落到某个窗口：`eda_context` 返回窗口清单（`ambiguous: true` + `windows`），其他工具返回 `WINDOW_REQUIRED` 并附清单；错误码 `WINDOW_REQUIRED` / `WINDOW_NOT_FOUND` / `WINDOW_AMBIGUOUS` / `WINDOW_OFFLINE` / `WINDOW_DISCONNECTED` / `WINDOW_NOT_RESPONDING` 均为结构化工具错误并说明下一步
3. 任务绑定：指定窗口的任务只投给该窗口，窗口忙时排队等它完成、不会改投其他窗口；排队期间目标窗口断开立即报 `WINDOW_DISCONNECTED`；不同窗口可并行执行
4. 关闭状态面板时主动通知桥接（`POST /v1/bridge/disconnect`），该窗口立即从 `windows` 消失，避免 20–30 秒的幽灵窗口
5. `status` / `/v1/status` / `/v1/bridge/clients` 新增窗口清单 `windows`（工程 / 图页 / EDA 版本 / 是否忙碌）；CLI `call` 支持 `--window <target>` 与环境变量 `EASYEDA_GATEWAY_WINDOW`，stdio 转发按 `EASYEDA_GATEWAY_WINDOW` 注入 `window`
6. 设置页「运行信息」优先显示本窗口工程 / 图页，并列出已连接窗口、标出「本窗口」；`AGENT-SKILL.md`、`AGENT-SETUP.md`、README 补充多窗口说明

## English

1. Added multi-window targeting: when several EDA windows are open, every MCP tool accepts an optional `window` argument (`clientId` / project UUID / project name, case-insensitive) to send the call to that window; with a single window nothing changes and no argument is needed.
2. With several windows and no `window`, a call never silently lands in an arbitrary window: `eda_context` returns the window list (`ambiguous: true` + `windows`) and other tools return `WINDOW_REQUIRED` plus the list; `WINDOW_REQUIRED` / `WINDOW_NOT_FOUND` / `WINDOW_AMBIGUOUS` / `WINDOW_OFFLINE` / `WINDOW_DISCONNECTED` / `WINDOW_NOT_RESPONDING` are structured tool errors that explain the next step.
3. Pinned dispatch: a call with `window` is bound to that window — when it is busy the task queues until it finishes and is never reassigned to another window; if the target drops while queued the call fails with `WINDOW_DISCONNECTED`; different windows run tasks in parallel.
4. Closing the status panel now notifies the bridge (`POST /v1/bridge/disconnect`), so the window disappears from `windows` immediately instead of lingering for 20–30 seconds.
5. `status` / `/v1/status` / `/v1/bridge/clients` expose a `windows` list (project / page / EDA version / busy); CLI `call` supports `--window <target>` and the `EASYEDA_GATEWAY_WINDOW` env var, and the stdio relay injects `window` from `EASYEDA_GATEWAY_WINDOW`.
6. The settings page's Runtime info prefers the local window's project / page and lists connected windows with a "This window" marker; `AGENT-SKILL.md`, `AGENT-SETUP.md`, and the READMEs document multi-window usage.

# 2.0.4 - 2026.12.23

## 中文

1. 合并 PR #11：stdio MCP 转发（`--mcp-stdio`）在桥接服务重启后自动恢复——转发遇到连接被拒（ECONNREFUSED）时重新发现或拉起后台服务并重试一次；收到 `EDA_NOT_CONNECTED` 时轮询 `/v1/status` 最多 8 秒待 EDA 上线后重试一次
2. 审查收窄：EDA_NOT_CONNECTED 等待重试只针对 `tools/call`（initialize 的 instructions 文本同样含该字样，避免客户端在 EDA 未连接时每次启动多等 8 秒）；网络错误重试仅限 ECONNREFUSED，ECONNRESET 等中途断开不重试以免写任务双重执行；等待失败后 30 秒内跳过等待，EDA 离线期间不再每个调用阻塞 8 秒

## English

1. Merged PR #11: the stdio MCP relay (`--mcp-stdio`) recovers automatically after the bridge service restarts — on connection refused (ECONNREFUSED) it re-discovers or restarts the background service and retries once; on `EDA_NOT_CONNECTED` it polls `/v1/status` for up to 8 seconds until the EDA extension is online, then retries once.
2. Review tightening: the EDA_NOT_CONNECTED wait/retry now applies only to `tools/call` (the initialize instructions text contains the same phrase, which would stall every client start by 8 seconds while EDA is disconnected); the network-error retry is limited to ECONNREFUSED — mid-connection failures such as ECONNRESET are not retried to avoid double-executing a write task; after a failed wait, subsequent calls skip the wait for 30 seconds instead of blocking 8 seconds each.

# 2.0.3 - 2026.12.23

## 中文

1. Agent 自动转述配对码：私有部署 / 公网自定义域名等非自动配对来源连接时，`/v1/health`（本机请求）与 `bridge.mjs status` 返回 `pairingCode`，Agent 在对话里把配对码转述给用户输入，解决用户不知道该输入什么配对码的问题（配对码 10 分钟轮换）

## English

1. Agent relays the pairing code: when connecting from non-auto-pair origins (private deployments / public custom domains), `/v1/health` (loopback requests) and `bridge.mjs status` return `pairingCode`; the agent relays it to the user in its reply, fixing the case where the user did not know which pairing code to enter (the code rotates every 10 minutes).

# 2.0.2 - 2026.12.22

## 中文

1. 新增 CLI 模式（不注册 MCP）：`node bridge.mjs status / tools / call <tool>`，适用于客户端不支持 MCP 或 IT 禁止 Agent 安装/注册 MCP 的场景；不修改 MCP 配置，`tools` / `call` 会自动在后台拉起桥接服务，支持 `--args-file`、`--timeout`、`--idempotency-key`、`--no-start`、`--raw`
2. 设置页「接入 Agent」新增 CLI 模式卡片（提示词与命令示例）；AGENT-SETUP、AGENT-SKILL、README 补充 CLI 模式说明
3. 移除浏览器版错误限制：`export_pdf` 正常导出（base64 / blobs），`copy_entry` 正常复制，`render_entry` 支持符号渲染（device 渲染符号优先、缺符号退回封装）

## English

1. Added CLI mode (no MCP registration): `node bridge.mjs status / tools / call <tool>` for clients that do not support MCP or when IT forbids installing/registering MCP servers; MCP config is untouched, `tools` / `call` start the bridge in the background automatically, with `--args-file`, `--timeout`, `--idempotency-key`, `--no-start`, and `--raw`
2. Added a CLI mode card (prompt and example commands) to the settings page's Agent section; documented CLI mode in AGENT-SETUP, AGENT-SKILL, and the READMEs
3. Removed incorrect browser-edition gates: `export_pdf` now exports normally (base64 / blobs), `copy_entry` works normally, and `render_entry` supports symbol rendering (devices prefer the symbol and fall back to the footprint when there is no symbol)

# 2.0.1 - 2026.12.21

## 中文

1. 新增 WebSocket 回退通道：在 JLCONE 等内嵌 Chromium 中网页版无法用 fetch/XHR 访问 127.0.0.1 时，扩展自动改走桥接服务的 ws://127.0.0.1:<port>/ws；Agent 侧 MCP 配置不变

## English

1. Added a WebSocket fallback transport: when the browser edition inside embedded Chromium (such as JLCONE) cannot reach 127.0.0.1 via fetch/XHR, the extension automatically switches to the bridge's ws://127.0.0.1:<port>/ws RPC endpoint; the agent-side MCP setup is unchanged.


# 2.0.0 - 2026.12.15

## 中文

此版本为 Run API Gateway 重大破坏性版本更新。请安装后根据教程步骤使用 agent 重新安装连接。

1. 移除websocket通讯方式，改为mcp/http，增强连接稳定性
2. 支持提示词让AI自动安装mcp
3. 手动启动和关闭桥接
4. 完整覆盖旧版功能，提供 13 个mcp工具
5. 自带SKILL，agent安装时自动安装，无需旧版大量skill文档，agent按需查询api
6. 增加弹窗界面和设置


## English

This is a major break release of Run API Gateway. After installing it, reinstall and reconnect the
agent by following the guide.

1. Removed the WebSocket transport and switched to MCP/HTTP for more reliable connections.
2. The agent can install the MCP service from a prompt.
3. The bridge is started and stopped manually.
4. Full feature coverage of the previous version. Provide 13 mcp tools.
5. Bundled skill; the agent installs it automatically and queries the API on demand, so the large
   legacy skill docs are no longer needed.
6. Added the settings window and UI.



# 1.0.X 旧版本记录 / Legacy releases

https://github.com/easyeda/eext-run-api-gateway/blob/v1.0.9-ws-latest/CHANGELOG.md

V1.x 版代码分支 / V1.x code branch: https://github.com/easyeda/eext-run-api-gateway/tree/v1.0.9-ws-latest