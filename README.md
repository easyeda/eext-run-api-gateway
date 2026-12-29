# Run API Gateway

中文描述 | [English Readme](https://github.com/easyeda/eext-run-api-gateway/blob/main/README.en.md)

让嘉立创EDA专业版（EasyEDA Pro）和你自己的 AI 工具连起来。你在 Trae、WorkBuddy、Codex、Claude Code 等 AI 里说人话，它就能读取和修改当前 EDA 工程。

> [!IMPORTANT]
> 如果使用的是嘉立创EDA客户端，建议使用最新版本客户端本地 CLI/MCP 方式桥接 Agent，避免使用本扩展；本地 CLI 桥接速度更快、更稳定，也更省 token。教程地址：https://prodocs.lceda.cn/cn/api/guide/cli.html

此版本 V2 是 V1 的重大破坏性更新，运行的脚本和 SKILL 不兼容旧版，请重新按下面的教程安装和桥接。

**V2.x 和 V1.x 版本的区别**：

1. V2 是重写的版本：Agent 侧统一使用 MCP（HTTP 或 stdio 转发）；扩展与桥接默认 HTTP，内嵌浏览器（如 嘉立创下单小助手）无法访问本地 HTTP 时自动回退 WebSocket；V1 的 Agent 侧直接走 WebSocket。
2. V2 解决了 V1 容易连接不上的问题。
3. V2 自带 SKILL，无需单独安装 “easyeda-api” SKILL
4. V2 支持 MCP（HTTP / stdio）和 CLI 两种接入方式；桥接服务可由 Agent 自动在后台拉起，停止时运行 `stop.bat` / `stop.sh`（或关闭 `start-gateway.bat` 窗口）。

> 普通用户看前半部分即可；原理、手动配置和开发说明在后半部分。

> **最快路径**：装好扩展 → 导出并解压服务包到任意目录（记住路径）→ 在 **设置... → 接入 Agent**
> 点「让 Agent 自己安装」，把提示词（服务目录就是解压目录）发给 AI。
> 后续安装服务、创建技能、启动服务和写 MCP 配置都由 Agent 自动完成。

|连接|Agent|
|---|---|
|![连接](images/settings-connection-zh.jpg)|![接入 Agent](images/settings-agent-zh.jpg)|

---

# 一、普通用户：3 步用起来

## 它能做什么

- 在你的 AI 工具里说：“把这两个电阻挪开一点”“检查一下 DRC”“导出 BOM”。
- AI 通过 Run API Gateway 操作 EDA；你不需要在 EDA 里再开一个聊天框。
- 插件不保存你的模型账号；AI 的登录由 AI 工具自己管理。
- 插件这边不弹审批。是否允许写操作，请在你使用的 AI 工具里设置。

## 你需要准备

1. 嘉立创EDA专业版（桌面客户端或浏览器版）。
2. 本扩展 `run-api-gateway_v<版本>.eext`。
3. 一个支持 MCP 的 AI 工具，例如 Trae、WorkBuddy、Codex、Claude Code、Cursor、Claude Desktop。

## 第 1 步：安装扩展

1. EDA 顶部菜单 **高级 → 扩展管理 → 导入**，选择 `.eext` 文件。
2. 找到「Run API Gateway」，打开 **外部交互** 开关。
3. 顶部菜单会出现 **Run API Gateway → 开启桥接...** 和 **设置...**。

## 第 2 步：导出并解压服务包

这是唯一需要手动做的事：

1. 点顶部菜单 **Run API Gateway → 设置...**（首次使用点「开启桥接...」只会打开状态小窗，
   状态小窗里的设置按钮同样能进入设置页）。
2. 在「连接」里点 **导出服务包**，保存 `easyeda-gateway.zip`。
3. 把 zip 解压到任意目录，例如 `D:\tools\easyeda-gateway`，并记住路径。
   下一步把该路径交给 Agent；Agent 会读取目录里的 `AGENT-SETUP.md`，把服务复制到它自己的默认
   MCP 目录，之后原解压目录可以删除。

> 不需要手动启动服务、不需要手动运行 bat，也不需要手动准备 Node。
> Agent 会根据这个解压目录自动完成后面的配置。

## 第 3 步：把提示词发给 Agent

解压完成后，复制下面这句话（把路径换成第 2 步的解压目录），发给你的 AI 即可：

```text
请阅读 "<服务包目录>/AGENT-SETUP.md"，并按里面的步骤把 Run API Gateway 接入你自己。
```

设置页 **接入 Agent → 让 Agent 自己安装** 会自动生成并填好这段提示词。

Agent 会按 `AGENT-SETUP.md` 完成：复制服务、安装 `easyeda-gateway` 技能、注册 MCP 工具并启动服务。
最后让它调用 `eda_project get_status` 验证，能返回当前工程就成功了。

如果 AI 不能改自己的配置，它会给你一段配置和步骤，按它说的粘贴即可。

### 无法安装 MCP 的 Agent（CLI 模式）

如果客户端不支持 MCP，或公司 IT 禁止 Agent 安装/注册 MCP，可以让 Agent 用 CLI 模式：**不注册 MCP、不修改 MCP 配置**，只通过本地命令调用同一套 `eda_*` 工具。

1. 在设置页 **接入 Agent** 的「CLI 模式（无法安装 MCP）」卡片里复制提示词发给 Agent；或直接让它读取 `<服务目录>/AGENT-SETUP.md`。
2. Agent 只安装 `easyeda-gateway` 技能，不改任何 MCP 配置。
3. 服务未运行时，`tools` / `call` 命令会自动在后台拉起桥接服务；也可以手动运行 `start-gateway.bat` / `sh start-gateway.sh`。
4. 在嘉立创EDA 菜单打开 **Run API Gateway → 开启桥接...**，保持面板打开或最小化。
5. 验证命令：

```shell
node "<服务目录>/bridge.mjs" status
node "<服务目录>/bridge.mjs" tools
node "<服务目录>/bridge.mjs" call eda_context '{}'
```

- 参数 JSON 较长时写入临时文件：`node "<服务目录>/bridge.mjs" call eda_project --args-file tmp/args.json`。
- 多个 EDA 窗口同时打开时：`status` 的 `windows` 列出所有已连接窗口，`call` 加 `--window <clientId 或工程名>` 指定目标窗口（也可设环境变量 `EASYEDA_GATEWAY_WINDOW`），详见下方「多窗口」。
- 需要本机能运行 Node；Windows 没有 Node 时先运行一次 `start-gateway.bat`（会自动下载便携版 Node）。
- 如果 Agent 连本地命令也不能执行，只能在 Agent 客户端允许时手动 HTTP 调用 `/mcp`，或更换支持 MCP 的客户端。

### 多窗口

可以同时打开多个嘉立创EDA 窗口（不同工程 / 不同图页），每个窗口各点一次菜单打开 Run API Gateway 面板即各自连接：

- 只开一个窗口时和以前完全一样，不需要任何额外参数。
- 开多个窗口时，MCP 工具统一用可选参数 `window` 指定窗口：`clientId`、工程 UUID 或工程名（忽略大小写）。
  Agent 第一次调用 `eda_context` 不带 `window` 会拿到所有窗口的清单（`ambiguous: true` + `windows`），
  不带 `window` 调用其他工具会得到 `WINDOW_REQUIRED` 和清单，不会落到错误的工程。
- 指定的窗口正在执行长任务时，新任务会排队等它完成，不会改投别的窗口；可同时对不同窗口发起调用。
- CLI 用 `--window`（或环境变量 `EASYEDA_GATEWAY_WINDOW`），stdio 转发同样支持 `EASYEDA_GATEWAY_WINDOW`
  把该客户端固定到某个窗口；设置页「运行信息」会列出已连接窗口并标出本窗口。

### 只有 Agent 无法自动完成时

再让用户手动介入：

| 情况 | 怎么做 |
|---|---|
| 需要 HTTP 接入 | 双击解压目录里的 `start-gateway.bat`（macOS / Linux：`sh start-gateway.sh`），保持窗口打开 |
| Agent 找不到 Node / 启动失败 | 运行同一个脚本；Windows 会自动下载便携版 Node，macOS / Linux 需先安装 Node.js 20+ |
| `autoPair: false` | 手动启动服务后，在设置 → 连接里输入窗口显示的配对码 |
| 想看日志 | 手动运行脚本，窗口里会显示 MCP 地址、令牌和错误信息 |

手动启动后，服务窗口要保持打开；关掉窗口服务就停。
无论用哪种接入方式，EDA 扩展都要先点菜单打开 Run API Gateway 面板才会连接。

## 从旧版升级（原来用过 easyeda-api 技能）

旧版 Run API Gateway 通过 `easyeda-api` 技能 + WebSocket 桥接（端口 49620–49629）工作；
本版本改为 MCP（端口 49800–49809），对应技能是 `easyeda-gateway`。两者用途重叠，
同时启用时 Agent 可能走错通道。升级时：

1. 用新的 `.eext` 覆盖安装扩展。
2. 让 Agent 安装 `easyeda-gateway`。它会检查旧技能，并询问是否移除或禁用 `easyeda-api`；
   确认后再操作，不要直接删。
3. 如果还要用 `easyeda-api` 查 API 文档或做扩展开发，可以保留，但不要再用它的 WebSocket
   桥接和 `/execute`；EDA 操作统一走 `eda_*` 工具。
4. 旧端口 49620–49629 不再使用；服务标识和配置目录也改为 `easyeda-gateway`
   （Windows `%LOCALAPPDATA%\easyeda-gateway`，macOS / Linux `~/.config/easyeda-gateway`），
   首次启动会重新生成令牌，旧目录不会自动迁移。
5. `easyeda-api` 后续更新会移除旧版 Run API Gateway 的描述和脚本，并引导用户使用本版本。

## 常见问题

| 现象 | 怎么办 |
|---|---|
| 设置页说「未检测到本地服务」 | 服务窗口没开；扩展没开「外部交互」；或端口不在 49800–49809。JLCONE 等内嵌浏览器会自动尝试 WebSocket 回退；仍失败时查看面板/控制台里的 `[easyeda-gateway]` 日志 |
| 之前装过 easyeda-api / 旧版扩展 | 移除或禁用旧版 `easyeda-api` 技能，避免它继续走 49620–49629 的 WebSocket 桥接 |
| 配对码总是错 | 站点未被信任或已关闭自动配对时需要配对码。每 10 分钟更新一次，请用服务窗口中的最新配对码。 |
| AI 说 `EDA_NOT_CONNECTED` | **EDA 扩展未连接桥接服务**；本地服务没运行、面板被关闭或连接断开，点菜单重新打开桥接 |
| AI 说 `WINDOW_REQUIRED` / 不知道操作哪个窗口 | 同时开了多个 EDA 窗口：让 AI 用 `window` 参数（clientId 或工程名）指定，或先只保留目标窗口的面板再操作；见「多窗口」 |
| AI 说接口不存在 | 先让 AI 调 `eda_context` 读版本；语义工具失败按 `error.code` 处理（`UNSUPPORTED_IN_VERSION` = 该版本没有该能力） |
| 移动 Agent 安装服务的目录后 AI 连不上 | 停止并重新启动服务，把 Agent 的 MCP 配置里的 `bridge.mjs` 路径改成新位置 |
| WorkBuddy 用 stdio 还要先开 bat 吗 | 不需要；`--mcp-stdio` 会自动拉起后台服务（`autoPair: true`）。HTTP 接入仍需要服务先运行 |
| 保存文件失败 | 浏览器版没有 `sys_FileSystem`；`eda_export` 会直接返回 base64，让 AI 写盘即可 |
| 客户端不支持 MCP / IT 禁止 Agent 安装 MCP | 用设置页「CLI 模式（无法安装 MCP）」的提示词；Agent 不改 MCP 配置，改用 `node "<服务目录>/bridge.mjs" call ...`，服务未运行会自动后台拉起 |
| CLI 提示找不到 `node` | Windows 先运行一次 `start-gateway.bat` 下载便携版 Node，再用 `%LOCALAPPDATA%\easyeda-gateway\node\v26.14.0\node.exe` 的绝对路径；macOS / Linux 安装 Node 20+ |
| 不知道 AI 支不支持 MCP | 在 AI 的设置里找「MCP / MCP Servers / 连接器」；找不到就用 CLI 模式 |

---

# 二、专业用户：原理、手动配置与开发

## 它是怎么工作的

```
GUI Agent（Trae / WorkBuddy / Codex GUI …）      CLI Agent（Codex CLI / Claude Code …）
                    │                                      │
                    │        MCP Streamable HTTP            │  HTTP 或 stdio 转发
                    └──────────────┬───────────────────────┘
                                   ▼
                         bridge.mjs（本机后台服务）
                    配对 / 任务队列 / MCP / 文件 / 日志
                                   │ 长轮询取任务、回传结果
                                   ▼
                    EDA 扩展入口（点菜单后运行，执行 eda_* 调用）
                                   ▲
                                   │ 只读状态
                    EDA 小面板（连接状态 + 信息 + 设置）
```

- 桥接不做审批、不做权限模式；拿到 MCP 令牌的 Agent 可以调用全部 EDA 接口。
- 只有点菜单打开状态面板或设置页后才开始连接；关闭状态面板会断开连接，关闭设置页不影响，最小化也不会断开。
- 插件不保存模型密钥。

## 手动接入方式

**CLI 模式**（不注册 MCP 的 Agent，推荐）：

```shell
node "<服务目录>/bridge.mjs" status
node "<服务目录>/bridge.mjs" tools
node "<服务目录>/bridge.mjs" call eda_context '{}'
node "<服务目录>/bridge.mjs" call eda_project --args-file tmp/args.json
```

- 不需要在 Agent 客户端里配置 `mcpServers`；`tools` / `call` 会自动在后台拉起服务，`--no-start` 可关闭自动拉起。
- 退出码：`0` 成功、`1` 工具返回错误、`2` 连接/参数错误；`--raw` 输出完整 JSON-RPC 响应。
- 令牌和端口由 CLI 自动读取（`%LOCALAPPDATA%\easyeda-gateway` 或 `~/.config/easyeda-gateway`）。

**HTTP MCP**（Trae、Codex、Cursor、VS Code 等）：

```text
URL:    http://127.0.0.1:<port>/mcp
Header: Authorization: Bearer <token>
```

**stdio 转发**（Claude Desktop、只支持 stdio 的客户端）：

```text
command: node
args:    ["<服务包目录>/bridge.mjs", "--mcp-stdio"]
cwd:     <服务包目录>
```

stdio 会先找正在运行的本地服务；找不到时自动在后台拉起一个，不会重复启动已有服务。
如果客户端找不到 `node`，把 `command` 改成便携版的绝对路径：
`%LOCALAPPDATA%\easyeda-gateway\node\v26.14.0\node.exe`（先运行过一次 bat 才会存在）。
设置页「接入 Agent」会生成可直接复制的 JSON。

## 客户端判断

| 客户端支持 | 用哪种 |
|---|---|
| `command` / `args`（stdio） | stdio，兼容性最好 |
| `url` / `headers`（HTTP） | HTTP |
| 两者都支持 | 优先 HTTP，失败再换 stdio |
| 都没有 | 不是 MCP 客户端，接不了 |

## MCP 工具

| 工具 | 说明 |
|---|---|
| `eda_context` | 运行环境：runtime（desktop/browser）、EDA 版本、能力、画布选中（所有任务第一个调用） |
| `eda_project` | 工程域：`get_status` / `list_projects` / `create_project`（从 0 建工程；创建后先读文档列表，复用自带的 Board / 原理图 / PCB / 面板，没有文档时才建 Board）/ `open_project` / `open_page`（返回 tabId）/ `save_document` / `close_document` |
| `eda_api` | 查 API 文档：`query` 关键字检索；`className` / `methodName` 渐进查签名（兜底调用前使用） |
| `eda_library` | 库：`list_libraries` / `search_devices`（支持 lcsc；结果带 supplierId / symbol / footprint）/ `batch_search_devices`（多关键词一次查，v4.1.103+）/ `search_footprints` / `search_models3d` / `bind_footprint` / `bind_model3d` / `copy_entry` / `create_device` / `create_footprint` / `create_symbol`（含向导几何）/ `get_source` / `update_source` / `modify_entry` / `render_entry` |
| `eda_call` | 单次底层调用（兜底，先查 API） |
| `eda_script` | 异步函数体兜底（120s 超时） |
| `eda_pcb` | PCB：`get_snapshot`（组件带 primitiveId，含 outlineIds）/ `set_outline` / `add_pour` / `add_fill` / `get_stackup` / `set_layers` / `place_component` / `move_components`（自动重建覆铜）/ `route_tracks` / `start_auto_route`（默认 optimization 1，返回导线 / 过孔 / 未布通计数）/ `add_vias` / `set_designator`（位号文字）/ `delete_primitives` / `import_changes`（原理图→PCB）/ `commit_command_group`（提交遗留命令组） |
| `eda_schematic` | 原理图：`get_snapshot` / `place_component` / `move_components` / `add_wires` / `add_net_label` / `add_net_flag` / `set_page_size` / `set_designator`（改名 + 位号文字）/ `delete_primitives` / `import_changes`（PCB→原理图） |
| `eda_check` | 验证：`get_netlist` / `run_drc` / `get_unrouted` |
| `eda_export` | 文件落盘：`export_bom` / `export_gerber` / `export_pick_place` / `export_step` / `export_pdf` / `export_netlist` 预设 + `save_file` 任意接口兜底 |
| `eda_task` | 按 taskId 查任务状态（超时 / 响应丢失后取回迟到结果） |
| `eda_view` | `take_screenshot` / `take_screenshot_3d` / `render_page`（原理图渲染图 png / svg）/ `zoom_to_all` / `zoom_to_region` / `zoom_to_selected` |
| `eda_order` | 下单：`order_pcb` / `order_smt` / `order_components` / `order_layout`；默认只回 URL，不自动打开不自动提交 |

除 `eda_task` 外，所有工具都接受可选参数 `window`（多窗口时指定目标窗口：clientId / 工程 UUID / 工程名）。

兜底调用（`eda_call` / `eda_script`）的类参数名为 `className`，且必须先用 `eda_api` 确认签名；
语义工具（`eda_pcb` 等）内部已做版本探测与 v3.2 降级，直接调用，失败按 `error.code` 处理。

API 索引通常不需要手动维护：运行时启动后会比较当前 EDA 版本与已有索引，版本不一致（包括 EDA 降级）
就在后台自动重建并上传，不使用比当前 EDA 更新的索引；设置页的「更新 API 索引」只用于强制刷新。

## 文件保存

是否写文件、写到哪个目录，由 Agent 根据用户设置的工作区决定；优先写用户工作区。

- **EDA 产出的文件统一走 `eda_export`**：预设 `export_bom` / `export_gerber` / `export_pick_place` /
  `export_step` / `export_pdf` / `export_netlist`（按当前激活文档自动选 PCB 或原理图接口）；
  `save_file` 动作兜底任意返回文件的接口。桌面版传 `path` 直写（不覆盖，`overwrite: true` 先删），
  不传弹保存对话框；**浏览器版直接返回 base64**，由 Agent 自己写盘。
- BOM / 坐标文件是 UTF-16 LE + TSV（带 BOM），按 UTF-8 / 逗号解析会乱码。
- Agent 自己生成的内容（报告、CSV、脚本）：直接用 Agent 自己的文件系统写，不走 MCP。

单个工具结果超过 256KB 时，桥接会把完整 JSON 写入 `blobs/` 目录，返回 `path` 和 preview，Agent 直接读取该文件。

## 在线浏览器版

浏览器版没有桌面客户端的系统级接口：

- `eda_context.eda.capabilities.systemApi` 为 `false`；
- 不可用接口返回 `API_UNAVAILABLE_IN_BROWSER`；
- 需要文件时 `eda_export` 直接返回 base64（超 256KB 走 blobs 文件），由 Agent 自己写盘。
- 浏览器版（包括 JLCONE 客户端内嵌的 EasyEDA Pro）若页面到 `127.0.0.1` 的 HTTP 请求被 Chromium 本地网络策略拦截，扩展会自动回退到桥接服务的 `ws://127.0.0.1:<端口>/ws`（同一套鉴权与配对）；Agent 的 MCP 配置无需改动，桌面客户端和普通浏览器仍优先 HTTP。
- EDA 3.x 浏览器版有平台限制：DRC、未布线、层叠读写、3D 预览、`render_page`、下单、关闭文档、`commit_command_group` 等返回 `UNSUPPORTED_IN_BROWSER`；`add_wires` 单次最多 4 段；不支持直接创建工程库条目（返回 `UNSUPPORTED_IN_VERSION`）；请改用桌面客户端或 4.x。

## 安全边界

- 服务只监听 `127.0.0.1`；除健康检查和配对外都需要 Bearer 令牌。
- 桥接不做审批，拿到令牌的 Agent 可以执行全部 EDA 接口，包括 `sys_*`。
- 请在 Agent 客户端里开启写操作确认，并在重要工程上先备份。
- `eda_export`（含 `save_file` 动作）可以按 Agent 指定的绝对路径写入本机文件；请确认工作区路径。
- 浏览器版跨域：公有云接受嘉立创EDA / EasyEDA 官方域名；本地 / 内网私有部署自动允许；
  其他站点首次连接需输入配对码。可在「设置 → 连接 → 可信 EDA 地址」填写完整来源，导出并启动新服务包后，该站点允许 WebSocket 握手并可自动配对。仅信任所填协议、主机名和端口，不包含子域。服务关闭自动配对时仍需输入配对码。

## 开发与目录

```shell
npm install
npm run build     # 使用 extension.json 正式版本打包，不修改版本文件
npm run build:dev # 临时版本 <version>-<MMDDHHmm>，只写入构建产物，不改本地文件
npm run debug     # 联调，不递增版本
npm run lint
npm run index:generate   # 生成内置 API 索引（需运行中的客户端；--cli 免面板模式）
```

| 路径 | 内容 |
|---|---|
| `src/index.ts` | 扩展入口：后台运行时、菜单、状态小窗 / 设置页 |
| `src/core/runtime.ts` | 后台运行时：连接、心跳、任务轮询、执行 |
| `src/core/control.ts` | 设置页控制：配对、状态、MCP 配置、日志、诊断 |
| `src/core/executor.ts` | 任务执行与结果规范化；语义工具路由 |
| `src/core/tool-kit.ts` | 语义工具共享层：结果包装、运行时探测、校验、轮询 |
| `src/core/project.ts` 等 | 语义工具实现：project / library / pcb / schematic / check / export / view / order |
| `iframe/src/` | 设置面板源码（无框架） |
| `bridge/bridge.mjs` | 本地桥接服务（单文件、零依赖） |
| `bridge/AGENT-SETUP.md` | 给 Agent 看的自助接入指引 |
| `build/` | 版本、资源、打包 |

## 卸载

1. EDA **高级 → 扩展管理**，卸载 Run API Gateway。
2. 删除解压出来的服务文件夹。
3. 如需清理令牌和日志，删除 `%LOCALAPPDATA%\easyeda-gateway`
   （macOS / Linux：`~/.config/easyeda-gateway`）。
4. 不需要便携 Node.js 时，删除 `%LOCALAPPDATA%\easyeda-gateway\node`。
