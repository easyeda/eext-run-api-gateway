---
name: easyeda-gateway
description: >-
  通过 Run API Gateway 的 MCP 服务操作嘉立创EDA专业版（EasyEDA Pro），读取和修改当前工程，
  保存或导出文件。13 个工具：eda_project / eda_library / eda_pcb / eda_schematic / eda_check /
  eda_export / eda_view / eda_order 等**语义工具内部已做版本探测与 v3.2 降级**，直接调用即可；
  只有兜底的 eda_call / eda_script 才要求先查 API。
  优先把 Run API Gateway 注册为客户端常驻 MCP 服务，让 eda_* 成为可直接调用的原生工具；
  如果客户端不支持 MCP，或 IT 禁止 Agent 安装/注册 MCP，则使用 CLI 模式
  （node <服务目录>/bridge.mjs status / tools / call），不要修改 MCP 配置。
  用于用户说「打开嘉立创EDA」「连接立创EDA」「打开EasyEDA」「桥接EDA」，或要求操作
  EasyEDA / 嘉立创EDA 的原理图、PCB、封装、工程时。
---

# Run API Gateway

> **开工前先读 1.1：API 与 EDA 版本强相关。语义工具内部处理了版本差异，不要绕过它们手动拼底层 API。**

用 MCP 或 CLI 模式操作嘉立创EDA专业版。先确认接入方式（MCP 工具或 CLI 命令）可用，再按「标准工作循环」执行。

## 0. 唤起与连接

用户说「打开嘉立创EDA」「连接立创EDA」「打开EasyEDA」「桥接EDA」，或要求操作 EasyEDA / 嘉立创EDA 的原理图、PCB、封装、工程时：

1. 调用 `eda_context`，确认 runtime（desktop / browser）、EDA 版本和连接状态。
   - 如果同时打开了多个 EDA 窗口且没传 `window`，`eda_context` 返回 `{ ambiguous: true, windows: [...] }`（窗口清单，不报错）；
     先按用户要操作的工程选窗口，之后**每次调用都带 `window`**（见 1.3 多窗口）。
2. 如果返回 `EDA_NOT_CONNECTED`（EDA 扩展未连到桥接服务）或连接失败：
   - 先确认接入方式可用（`eda_*` 已注册为 MCP 工具，或 CLI 模式可用）；
   - **先看扩展状态面板**：显示「已连接」时不要刷新页面、重启网关或让用户重连，
     按 4.2 检查手动 HTTP 调用是否混入了扩展通道头；
   - 只有面板确实显示未连接时，才让用户点顶部菜单 **Run API Gateway → 开启桥接...**
     （或「设置...」），并保持状态面板打开或最小化；
   - **配对码（重要）**：如果弹窗要求输入 6 位配对码（私有部署、公网自定义域名等非自动配对来源），
     不要让用户自己去翻服务窗口——用 `node "<服务目录>/bridge.mjs" status` 读取返回的
     `pairingCode` 字段（MCP / HTTP 模式可 `GET /v1/health` 取 `data.pairingCode`），
     **在对话里把配对码原样转述给用户**，让用户在 EDA 弹窗里输入；
     配对码 10 分钟轮换，过期后重新取一次；输入成功后连接会自动完成，无需其他操作；
   - 再重试。
3. 不要使用旧版 `easyeda-api` 技能的 WebSocket 桥接（49620-49629）或 `/execute`。
   如果用户同时安装了 `easyeda-api`，先询问是否移除或禁用。

## 1. 前置：接入方式（MCP 或 CLI）

`eda_*` 是 Run API Gateway 的工具。**优先写入客户端持久的 `mcpServers`**，让 `eda_*` 成为可直接调用的原生工具；
如果客户端不支持 MCP，或 IT 禁止 Agent 安装/注册 MCP，则使用下面的 **CLI 模式**，不要修改任何 MCP 配置。

`eda_context`、`eda_project`、`eda_api`、`eda_library`、`eda_call`、`eda_script`、
`eda_pcb`、`eda_schematic`、`eda_check`、`eda_export`、`eda_task`、`eda_view`、`eda_order`

### 工具速查（13 个）

| 工具 | 用途 |
|---|---|
| `eda_context` | 运行环境：runtime（desktop/browser）、EDA 版本、能力、画布选中（所有任务第一个调用） |
| `eda_project` | 工程域：get_status 当前工程 / 文档 / 图页 / Board；list_projects（`limit` 默认 200、单次上限 200，更多用 `offset` 分页并看返回的 `hasMore` / `nextOffset`——只读本页工程的属性，深 offset 不再从头扫描；浏览器版一次读几百个会拖垮心跳，工具按 15s 预算截断并给出 `nextOffset`，照它继续翻页即可；`total` 是范围内的工程总数；单个工程读取失败只告警不中断）/ create_project（从 0 建工程；**私有部署（如 EDA 3.2）可能没有个人工程空间，此时必须传 `teamUuid`**，否则 createProject 返回空 uuid，工具报 `PROJECT_CREATE_FAILED` 并在消息里列出可用团队；创建后先读文档列表，复用自带的 Board / 原理图 / PCB / 面板，没有文档时才建 Board）/ open_project（3.2 浏览器版打开大工程可能阻塞渲染器超过桥接超时，先 `eda_task` 查迟到结果再决定是否重试）/ open_page（优先按 `uuid` 匹配，再按名称；返回 tabId；就绪等待限时 8s，3.2 浏览器版超时返回 `ready:false` + warning 而页面仍会打开，用 `eda_context` / `get_status` 确认后再操作）/ save_document / close_document（**3.x 浏览器版 `closeDocument` 挂起 31s+ 并拖断连接，`close_document` 在调用前直接报 `UNSUPPORTED_IN_BROWSER`，改在 EDA 界面关页**）；get_status 不依赖活动文档（无活动文档时 `documents` 用工程文件列表补全为 `active:false` 并带 warning） |
| `eda_api` | 查 API 文档：`query` 关键字检索（桥接侧直答）；className / methodName 渐进查签名（只有兜底调用前需要）。`className` 用文档类型名（`LIB_Device` / `PCB_PrimitivePad`），运行时属性名（`lib_Device`）会尽力按大小写不敏感解析并回 `resolvedClassName` |
| `eda_library` | 库：list_libraries / search_devices（scope: system/personal/all-user/library/project，system 支持 lcsc；**请求的库不存在时（3.2 私有部署常没有个人库；显式传入的 `libraryUuid` 不在 `lib_LibrariesList` 回报的库列表里同样算不存在）报 `LIBRARY_UNAVAILABLE`，不会静默改搜系统库或返回空结果伪成功**；命中条目的归属库全部与请求库不符时报 `SEARCH_SCOPE_MISMATCH`；单次搜索回退通道只返回一页且没有总数，此时 `total` 为 `null`、`count` 是页大小）/ batch_search_devices（多关键词一次查，v4.1.103+，分组带 total / offset 分页；**接口缺失或失败时自动逐词降级搜索并告警**）/ search_footprints / search_models3d / bind_footprint / bind_model3d / copy_entry（复制到工程库 / 可写库；**4.1.128 浏览器版也可正常调用 `lib_*.copy`**；3.x 浏览器版 `create_*` 只能建空骨架且 `get_source` / `update_source` 不可用，几何到桌面客户端做；4.1.128 工程库上 `lib_Device.copy` 抛错时工具自动降级为 `create_device` 复刻关联并带 warning；`copy` 忽略 `newName` 时返回 `actualName` 并告警，用 `modify_entry` 改名）/ create_device / create_footprint / create_symbol（骨架 + 向导或文档源码几何；**3.x 浏览器版向导路径直接报 `UNSUPPORTED_IN_BROWSER`**——openInEditor 阻塞渲染线程，r8 实测封装 / 符号向导都返回 false 仅建骨架；浏览器版只能建空骨架，几何到桌面客户端做；r9 实测工程库 `libraryUuid: "project"` 上 `lib_Footprint.create` / `lib_Symbol.create` 返回空，骨架建到个人库）/ get_source / update_source（3.0 efoo 源码，类方法直读写、浏览器版可用；**无论接口返回什么都回读比对**：内容未变化返回 `ok` + `updated:false` + `unchanged:true`（no-op，不要重试），落库内容与提交内容不一致一律报 `UPDATE_FAILED`（不会把 `updated:true` 的伪成功当通过）；读到的 DOCHEAD 与请求条目 uuid 不一致时报 `SOURCE_MISMATCH`，不要改写；**3.x 浏览器版打开条目编辑页和 `getDocumentSource` 本身都会阻塞渲染线程并拖断连接，`get_source` 在调用前就直接报 `SOURCE_READ_FAILED` 并提示改读几何**；`update_source` 在 3.x 浏览器版调用前直接报 `UNSUPPORTED_IN_BROWSER`（3.2.217 实测：`updateDocumentSource` 对非法源码也返回 true，而 `getDocumentSource` 阻塞渲染线程无法回读校验，写坏无法发现），几何修改请到桌面客户端；桌面端回读不一致时会自动打开并激活条目编辑页重写、保存后再校验（4.1.128 实测符号需要编辑页打开才落库），编辑页保存重排源码时按几何图元计数 + 属性值做语义校验）/ modify_entry（设备属性按 ILIB_DeviceModifyProperty 结构组装：designator / addIntoBom / addIntoPcb / manufacturer 等走顶层，其余键进 property.otherProperty，`Description` / `Name` 自动映射到 description / name；**每个提交的键都回读比对**，没落库报 `MODIFY_FAILED`，不再伪成功）/ render_entry（kind: symbol / footprint / device（按关联解析，符号优先、缺符号退回封装），**不含放置**；4.1.128 浏览器版渲染 symbol / footprint 均可用，返回 base64 / blobs）。器件结果字段：libraryUuid / uuid / name / description / supplierId / symbol / footprint / model3D；空结果返回 `devices: []` |
| `eda_call` | 单次底层调用（兜底，先查 API） |
| `eda_script` | 异步函数体兜底（120s 超时；File/Blob 返回摘要，内容转 base64；抛错返回 `SCRIPT_ERROR` 并带脚本行号 `line N:M`） |
| `eda_pcb` | PCB：**3.x 浏览器版图元写操作可用**（set_outline / move_components / route_tracks / add_vias / place_component / set_designator / delete_primitives / add_pour / add_fill 都直接执行，底层跳过 commandGroup 并返回 `grouped:false`，覆铜重建跳过并带 warning）；**仍会阻塞渲染线程、调用前直接报 `UNSUPPORTED_IN_BROWSER` 的**：commit_command_group、get_stackup / set_layers / set_stackup；get_snapshot（**PCB 必须是当前激活文档，否则 `DOC_NOT_ACTIVE`**，先用 open_page 激活；组件带 primitiveId，含 outlineIds 与 `activeDocument`；激活后仍全空的快照会带 warning——3.2 浏览器版 PCB 打开但不是当前显示标签页时会静默返回空，先 `open_page` 激活 PCB 再判定「被清空」）/ set_outline（**坐标单位 mil，1 mm = 39.37 mil，30×20 mm = 1181.1×787.4 mil，不要直接传毫米数值**；板框可为闭合 polyline 或板框层独立 line，两种形态都会被识别 / 删除 / 回读；polyline 回读不到时自动改画独立 line，`createdAs` 返回 `polyline` 或 `lines`；replaceExisting 清理全部 layer 11 板框，返回 createdAs / deletedIds / outlineIds，没有新板框报 OUTLINE_FAILED；replaceExisting 在 3.x 浏览器版也可用（r11 实测：重画 32×22 mm 返回 deletedIds 与新 outlineId，旧板框已被删除））/ add_pour / add_fill / get_stackup / set_layers / set_stackup（必须传 `get_stackup` 读回的**整份**非空 layers 数组再改条目，单独传 thickness 报 `INVALID_PARAM`；回读未变化带 warning；**3.x 浏览器版这三个层接口都会阻塞渲染线程（get_stackup 实测挂起约 9.4 分钟），直接报 `UNSUPPORTED_IN_BROWSER`，改在桌面客户端操作**）/ place_component（放置库器件）/ move_components（桌面版自动重建覆铜；3.x 浏览器版跳过重建并带 warning）/ route_tracks / start_auto_route（默认 optimization 1，返回 trackCount / viaCount / unroutedCount；**按版本双实现：4.1+ 走 `startAutoRouting` 作业模型；3.x 走 `pcb_Document.autoRouting`（3.2 浏览器版实测可用，后台布线，工具轮询导线 / 过孔数稳定后返回；optimization 2 / engineConfig 仅 4.1+，3.x 降级并带 warning；clearFirst 在 3.x 直接删导线 / 过孔）**）/ add_vias / set_designator（位号文字位置旋转）/ delete_primitives（桌面版自动重建覆铜；3.x 浏览器版跳过重建并带 warning）/ import_changes（原理图→PCB，重复位号告警；导入读的是**已保存**的工程源数据，导入前先 `save_document` 保存原理图，未保存的画布改动不会被导入（3.2 r4 实测）；导入后轮询回读器件列表，**仍为空直接报 `IMPORT_EMPTY`（不再返回 applied:true 的伪成功）**——最常见原因是原理图有未保存改动（导入器读已持久化的工程源数据）：先 `save_document` 保存原理图再导；仍为空不要重导，先 `eda_schematic get_snapshot` 核对原理图；**3.x 浏览器版忽略 force，必弹导入确认对话框、需要用户介入**：调用限时 5s（超时按等待用户确认处理），回读位号集合仍无变化时立即返回 `applied:false` + `pendingConfirmation:true`——请用户在 EDA 里点确认，再用 `get_snapshot` 复核，对话框未关前不要重跑 import_changes）/ commit_command_group（提交遗留命令组；**3.x 浏览器版直接报 `UNSUPPORTED_IN_BROWSER`**） |
| `eda_schematic` | 原理图：get_snapshot（含引脚；无位号的电源标志 / 端口单列在 `otherPrimitives`，不再混入 `components`）/ place_component（Source add：自动解析 projectId / schematicName / pageName 并从库解析器件名，可传 name / rotation / mirror / subPartName；Source 失败自动降级画布 create；**3.x 浏览器版 Source 通道会阻塞渲染线程，直接走画布 `sch_PrimitiveComponent.create` 并带 warning**）/ move_components / add_wires（Source add，自动解析上下文；**3.x 浏览器版跳过 Source、直接走 `sch_PrimitiveWire.create` 并带 warning**；**3.x 浏览器版单次最多 4 段**——17 段单批会阻塞渲染器并掉线约 50s 且部分落盘，超过 4 段在写入前直接报 INVALID_PARAM，请分批（每批 ≤4）调用；Source **不做吸附**，端点不落在引脚端点上就是悬空线，返回带 warning）/ add_net_label（v4+；**3.x 浏览器版 createNetLabel 永不 resolve，直接报 `UNSUPPORTED_IN_BROWSER`，改用 add_net_flag**）/ add_net_flag / set_page_size（API 新建图页无明细表，会报 PAGE_TITLE_BLOCK_NOT_READY）/ set_designator（改名 + 位号文字位置旋转；移动后回读校验，3.x 浏览器版 modify 的 y 与回读符号相反时自动取反重写一次并带 warning，4.1 桌面版实测一致直接通过）/ delete_primitives / import_changes（**PCB→原理图全量重导**，会替换原理图侧内容；把原理图改动同步到 PCB 请用 `eda_pcb import_changes`。返回 netsBefore / netsAfter / wiresBefore / wiresAfter，丢线时附 warning；componentCount 只算真实器件；**3.x 浏览器版 `sch_Document.importChanges` 弹出确认框后一直不返回（force 被忽略，3.2.217 实测挂起 >120s），调用前直接报 `UNSUPPORTED_IN_BROWSER`**，改用 `eda_pcb import_changes` 或桌面客户端） |
| `eda_check` | 验证（只读）：get_netlist（空网表返回 `empty:true` + warning：只有 `PROTEL NETLIST 2.0` 这类格式头也算空，说明还没有任何引脚连上网络）/ run_drc（schematic / pcb；旧版 / 分组结果里除 warn 外一律计 error，`state:"failed"` 之类不会被算通过；**3.x 浏览器版 `sch_Drc.check` / `pcb_Drc.check` 会阻塞渲染线程，直接报 `UNSUPPORTED_IN_BROWSER`，DRC 请用桌面客户端**）/ get_unrouted（v4.1.93+ 分页读 `getRatlines`，只在飞线计算 inactive 时启动一次计算，返回 `unroutedCount` / `truncated`；**3.x 浏览器版直接报 `UNSUPPORTED_IN_BROWSER`**——3.2.217 实测飞线计算接口挂死 runtime 约 5 分钟） |
| `eda_export` | 文件落盘：export_bom / export_gerber / export_pick_place / export_step / export_pdf / export_netlist（`format` 是网表类型，作为 `getNetlistFile` 的**第二个**参数）预设；BOM / 坐标的 `format` 只能是 `csv`（默认）或 `xlsx`，传网表类型（如 `JLCEDA`）返回 `INVALID_PARAM`——浏览器版非法 fileType 会拖断连接；另加 save_file 任意接口兜底（类名大小写不敏感，`PCB_ManufactureData` 与 `pcb_ManufactureData` 等价） |
| `eda_task` | 按 taskId 查任务状态；响应丢失 / TASK_TIMEOUT 后取回迟到结果 |
| `eda_view` | take_screenshot（2D）/ take_screenshot_3d（3D 预览，v4.1.112+；**3.x 浏览器版直接报 `UNSUPPORTED_IN_BROWSER`**——3.2.217 实测 3D 预览会把 runtime 打挂，改用 take_screenshot 2D）/ render_page（原理图渲染图 png / svg，v4.1.83+；renderRegion 与区域自动拟合都读「当前激活图页」，工具会先打开目标页再渲染，仍报未激活时再重试一次；**3.x 浏览器版直接报 `UNSUPPORTED_IN_BROWSER`**——3.2.217 实测 renderRegion 会把 runtime 打挂）/ zoom_* |
| `eda_order` | 下单：order_pcb / order_smt / order_components / order_layout；默认只回 URL，不自动打开不自动提交；`open` / `confirm` 在任何 EDA 调用前校验（`open:"yes"` 返回 `INVALID_PARAM`）；**3.x 浏览器版制造数据 URL 接口挂死，直接报 `UNSUPPORTED_IN_BROWSER`，请在 EDA 菜单或桌面客户端下单** |

服务目录：`<把这里改成你所在 Agent 工具的默认 MCP / 服务目录>`

**stdio**（客户端支持 command/args 时优先）：

```text
command: node
args:    ["<服务目录>/bridge.mjs", "--mcp-stdio"]
cwd:     <服务目录>
```

`--mcp-stdio` 会先找现有服务，找不到会自动在后台拉起一个。

**HTTP**（客户端支持 URL/headers 时）：

```text
在后台运行：node "<服务目录>/bridge.mjs"
URL:        http://127.0.0.1:<port>/mcp
Header:     Authorization: Bearer <token>
```

- 端口范围 49800–49809；实际端口看 `%LOCALAPPDATA%\easyeda-gateway\endpoint.json`
  （macOS / Linux：`~/.config/easyeda-gateway/endpoint.json`）。
- 令牌是 `tokens.json` 的 `agent` 字段。
- 写入配置后重载 / 重启客户端，确认工具列表出现 `eda_context` 等工具。
- 客户端支持工具白名单 / 自动批准时，把 `eda_*` 加入；**eda_order 是外部动作，务必让它走你客户端的写确认**。
- 客户端不能持久保存 MCP 配置：告诉用户如何添加，不要每次任务临时拼调用。

**CLI 模式（客户端不支持 MCP 或 IT 禁止注册 MCP 时使用）**

不安装、不注册 MCP server，也不修改 MCP 配置；用本地命令调用同一套工具：

```text
node "<服务目录>/bridge.mjs" status
node "<服务目录>/bridge.mjs" tools
node "<服务目录>/bridge.mjs" call eda_context '{}'
node "<服务目录>/bridge.mjs" call eda_project --args-file tmp/args.json
```

- 服务未运行时，`tools` / `call` 会自动在后台拉起桥接服务（`--no-start` 可关闭自动拉起）；`status` 不会自动启动。
- 多窗口：`status` 输出的 `windows` 列出所有已连接窗口（`clientId` / 工程 / 图页 / EDA 版本）；`call` 用
  `--window <clientId 或工程名>` 指定窗口，也可设环境变量 `EASYEDA_GATEWAY_WINDOW`（`--window` 优先于参数 JSON 里的 `window`）。
- 参数 JSON 较长时写入临时文件用 `--args-file`，避免 Windows / PowerShell 引号转义问题；也可用 `--args -` 从 stdin 读取。
- 每次调用自动生成唯一 `idempotencyKey`；需要重试同一操作时用 `--idempotency-key <key>` 复用。
- 默认等待长任务 620s，可用 `--timeout <ms>` 调整；退出码 `0` 成功、`1` 工具返回错误、`2` 连接/参数错误。
- `call` 的 stdout 直接是工具结果 JSON；把本技能中的 `eda_*` 调用映射为 `call <tool> --args-file <json>` 即可。
- 如果用户还没打开 EDA 面板，提醒用户点顶部菜单 **Run API Gateway → 开启桥接...**（或「设置...」），并保持面板打开或最小化。
- 只有连 CLI 都无法执行（例如 Agent 不能运行本地命令）时，才用下面的手动 HTTP 调用。

**兜底：手动 HTTP 调用（非首选）**

只有客户端确实无法注册 MCP 工具、也无法运行 CLI 命令时才用：

1. 从 `endpoint.json` 取端口，从 `tokens.json` 取 `agent` 令牌。
2. `POST http://127.0.0.1:<port>/mcp`，Header 只带：
   - `Authorization: Bearer <agent token>`
   - `Content-Type: application/json`
   - `Accept: application/json, text/event-stream`
   **不要带 `X-Client-Id` / `X-Lease-Id`**（见 4.1）。
3. 长 JSON 写入临时文件（如 `tmp/mcp-call.json`），用 `curl --data @tmp/mcp-call.json`
   避免 shell 转义；每次 `tools/call` 的 `_meta.idempotencyKey` 用唯一值。
4. 遇到 `EDA_NOT_CONNECTED` 先核对扩展面板状态，不要急着让用户刷新页面或重启网关（见 4.2）。

**连接条件**

- EDA 扩展需要用户点菜单打开 Run API Gateway 面板后才会连接；服务进程在跑不等于 EDA 已连接。
- 只有你无法启动时（找不到 node、没有空闲端口、没有进程/写目录权限），才让用户运行
  `<服务目录>/start-gateway.bat`（macOS / Linux：`sh start-gateway.sh`），并保持窗口打开。

### 1.1 版本与 API 索引

不同 EDA 版本可用 API 差别很大。**语义工具内部按本表探测与降级**；只有手写 `eda_script` 兜底时才需要你自己按表判断。

开工顺序：

1. `eda_context` 读 `eda.version`、`runtime`、`privateEdition`。
2. 直接用语义工具；失败按 `error.code` 处理（见 3.1）。
3. 只有兜底调用（eda_call / eda_script）前，才用 `eda_api({ className, methodName })` 确认签名与枚举。

**版本可用性速查**

| 能力 / API | v3.2.x | v4.1.x | v3.2 替代 |
|---|---|---|---|
| `dmt_*` 工程 / 文档 / 图页 / Board | ✅ | ✅ | — |
| `sch_Primitive*` / `pcb_Primitive*` 画布（含 `getAllPinsByPrimitiveId`） | ✅ | ✅ | — |
| `sch_PrimitiveAttribute` / `pcb_PrimitiveAttribute`（位号文字 x/y/rotation，beta） | ⚠️ 现场查 | ✅ 4.1.128 实测 | 位号值改名 ✅；文字位置可能不可用 |
| `lib_Device.search` / `getByLcscIds` | ✅ | ✅ | — |
| `lib_Device.batchSearchDevices` | ⚠️ 索引存在，3.2.217 实测报 offline mode is not supported | 4.1.103+ | `lib_Device.search(key, libraryUuid)`（batch_search_devices 自动逐词回退） |
| `lib_Device/Footprint/Symbol.create` / `copy` / `modify`（beta） | ⚠️ 现场查 | ✅ 4.1.128 实测 | 探测失败返回 UNSUPPORTED_IN_VERSION |
| `generateFootprintByWizard` / `generateSymbolByWizard` | ❌ | 4.1.109+ | `get_source` + `update_source` 改写文档源码 |
| `getDocumentSource` / `updateDocumentSource` / `getRenderImage`（beta） | ⚠️ 现场查；3.x 浏览器版 `getDocumentSource` 会阻塞渲染线程，`get_source` 直接拒绝（4.1.128 浏览器版可读） | ✅ 4.1.128 实测 | render 不可用时 place + 截图；4.1.128 浏览器版 `getRenderImage` 渲染 symbol / footprint 均可用（实测 symbol 返回 PNG Blob）；`getDocumentSource` 的 DOCHEAD 里 uuid 与请求条目不一致时报 SOURCE_MISMATCH |
| `sch_Netlist.getNetlist` | ✅ | ✅ | 枚举值仍要现场查 |
| `sch_Drc.check` | ✅ | ✅ | — |
| `pcb_Drc.checkDetailed` | ❌ | 4.1.93+ | 回退 `pcb_Drc.check`（工具自动做） |
| `pcb_Layer.getStackup` | ⚠️ 索引存在，3.2.217 浏览器版调用挂起约 9.4 分钟 | 4.1.93+ | 无（3.x 浏览器版直接报 UNSUPPORTED_IN_BROWSER；桌面客户端可用） |
| `pcb_Document.importChanges` | ✅ | ✅ | — |
| `pcb_Document.beginCommandGroup` 等（命令组） | ⚠️ 索引存在，现场查 | 4.1.93+ | 探测失败时顺序执行 + `partial: true`（工具自动做） |
| `pcb_Document.startAutoRouting` / `getAutoJobStatus` / `cancelAutoJob` / `getAutoJobLog` / `clearRouting` / `getRatlines` | ❌ `startAutoRouting` 是 v4.1.79+ 作业模型，3.2.217 调用挂死；`clearRouting` / `getRatlines` 在 3.2 浏览器版也阻塞 | ✅ 4.1.128 实测 | 3.x 自动布线走 `pcb_Document.autoRouting`（v3.2.150+，工具按版本双实现；3.x 上 `clearFirst` 直接删导线 / 过孔）；`get_unrouted` 在 3.x 浏览器版拒绝 |
| `sch_Document.waitForAllDocsConsistent` | ❌ | 4.1.118+ | 读 DRC / 网表重试（工具自动做） |
| `sch_SourcePrimitiveComponent` 等 Source 系列 | ⚠️ 索引存在，现场查；**写通道在 3.x 浏览器版会阻塞渲染线程** | 4.1.83+ | 3.x 浏览器版不尝试 Source，直接走 `sch_Primitive*` 画布（工具自动降级，带 warning） |
| `dmt_Project.waitForReady` / `dmt_EditorControl.waitForDocumentReady` | ⚠️ 索引存在但实测可能永不 resolve | 4.1.79+ | 工具对就绪等待限时 8s，超时给 warning / `ready:false` 后按回读或 `eda_context` 确认 |
| `sch_SourceDocument.waitForPersistReady` | ❌ | 4.1.106+ | 跳过等待（eda_project close 自动处理） |
| `sch_PrimitiveAttribute.createNetLabel`（add_net_label 动作） | ❌ | v4+ | `add_net_flag`（Power / Ground） |
| `sch_ManufactureData.getNetlistFile` | ⚠️ 现场查 | ✅ 4.1.128 实测 | `sch_Netlist.getNetlist` |
| 下单 URL 五接口（`getPcbOrderUrl` 等） | ⚠️ 索引存在，现场查 | 4.1.115+ | 探测失败回退 `place*Order`（EDA 内弹窗，需 `confirm: true`） |
| `sch_ManufactureData.getComponentsOrderUrl` / `getSmtComponentsOrderUrl` | ⚠️ 现场查 | ✅ 4.1.128 实测 | 走 PCB 侧 |
| `dmt_EditorControl.getCurrentRenderedAreaImage` / `zoom*`（beta） | ⚠️ 现场查 | ✅ 4.1.128 实测 | 截图不可用时靠返回值判断 |

✅ = 基线可用（具体方法仍以运行时探测为准）；❌ = 早期实测未通过 / 没有；⚠️ = 索引存在或不要假设，现场查（3.2 上传索引比早期更全，含 Source / 命令组 / renderRegion / 制造与下单接口，是否真正可用以运行时探测与调用结果为准，不能只凭索引判断）。

**3.2 浏览器版挂死清单（3.2.217 实测，调用即阻塞渲染线程、桥接 30s 后判离线、页面刷新前不恢复；超时护栏救不了，工具已直接拒绝）**：
`lib_*.getDocumentSource` 与打开库条目编辑页、`lib_*.updateDocumentSource`（3.2.217 实测对非法源码也返回 true 且无法回读校验，工具直接拒绝）、`sch_SourcePrimitiveComponent.add`、`sch_SourcePrimitiveWire.add`、
`sch_PrimitiveAttribute.createNetLabel`（存在但 Promise 永不 resolve，实测白等 119s）、
`sch_Drc.check` / `pcb_Drc.check`、`pcb_Layer.getStackup` / `setTheNumberOfCopperLayers` /
`overwriteCurrentPhysicalStackingConfiguration`、`pcb_Document.beginCommandGroup` / `commitCommandGroup`、
`pcb_PrimitivePour.rebuildAllCopperRegions`、`pcb_Document.startAutoRouting`（v4.1.79+ 作业模型，3.2 上没有可用实现）、
`pcb_Document.clearRouting`、`pcb_ManufactureData.get*OrderUrl`、`dmt_EditorControl.closeDocument`、
`dmt_EditorControl.openPcb3DPreview` / 3D 预览截图、`sch_Document.renderRegion`（r7 实测 `take_screenshot_3d` 与 `render_page` 都返回 `TASK_UNKNOWN`，之后 runtime 不再认领任务）、
`pcb_Document.getCalculatingRatlineStatus` / `startCalculatingRatline` / `getRatlines`（r8 实测 `get_unrouted` 挂死约 5 分钟后自行恢复）、
`sch_Document.importChanges`（弹出确认框后 Promise 一直不返回，force 被忽略，r13 实测挂起 >120s；工具直接拒绝，原理图改动请用 `eda_pcb import_changes`）。
画布 `sch_PrimitiveComponent.create` / `sch_PrimitiveWire.create` 可用，但**导线必须用线段格式**
`create([[x1,y1,x2,y2], [x2,y2,x3,y3], …], net)`（点对数组会抛 `create failed!`），工具已按版本自动转换；
画布写入异步生效，回读要等约 0.5s。
**PCB 图元写操作在 3.2 浏览器版可用**（r11 实测：set_outline 含 replaceExisting、move_components、route_tracks、add_vias、
place_component、set_designator、delete_primitives、add_fill、add_pour 各约 0.7–2.4s）：工具在 3.x 浏览器版跳过 commandGroup
（`grouped:false`）与覆铜重建（warning，需在 EDA 界面手动重建）；仍直接拒绝的只有 `commit_command_group` 与层接口
`get_stackup` / `set_layers` / `set_stackup`。自动布线 `start_auto_route` 在 3.x 上自动改用 `pcb_Document.autoRouting`（r12 实测可用）。

### 1.2 硬性门禁（只约束兜底调用）

**语义工具（eda_project / eda_library / eda_pcb / eda_schematic / eda_check / eda_export / eda_view / eda_order）不需要先查 API**：内部已做版本探测、参数校验与 v3.2 降级。
禁止「语义工具已有动作却先拼底层 API 手动实现」。

第一次使用 `eda_call` / `eda_script` 前必须完成：

- [ ] `eda_context` 读取 `eda.version`
- [ ] 每个用到的类调用 `eda_api({ className })` 且返回成功
- [ ] 每个用到的方法调用 `eda_api({ className, methodName })`，确认参数、是否异步、返回值
- [ ] 每个枚举参数用 `eda_api` 查成员，禁止凭记忆写数字或字符串
- [ ] 确认没有在 v3.2 上调用 Source / wait 系列

没查就调用属于违规，必须先停下来查。

### 1.3 多窗口（同时打开多个 EDA 窗口）

每个 EDA 窗口（不同工程 / 不同图页）各自连接桥接，是一个独立窗口（`clientId`）。**只开一个窗口时无需任何额外参数**；
同时连接多个窗口时：

1. 先调 `eda_context`（不带 `window`）：多窗口时返回 `{ ambiguous: true, windows: [ { clientId, project, document, page, edaVersion, busy, ... } ], hint }`。
   也可以 `node "<服务目录>/bridge.mjs" status` 看 `windows`。
2. 按用户要操作的**工程名 / 图页**选窗口；用户没说清或匹配不到时**先问用户**，不要猜。
   - 窗口参数名统一是 `window`，取值按优先级：`clientId`（最精确）> 工程 UUID > 工程名（忽略大小写）。
   - 选定后，本次任务内**每次工具调用都带同一个 `window`**（CLI 用 `--window <target>` 或 `EASYEDA_GATEWAY_WINDOW`）。
   - stdio 客户端可用环境变量 `EASYEDA_GATEWAY_WINDOW` 把该客户端固定到某个窗口（参数里已写 `window` 时不覆盖）。
3. 多窗口且不带 `window` 调用其他工具时，桥接返回结构化错误，不会静默落到某个窗口：
   - `WINDOW_REQUIRED`（带 `windows` 清单）→ 补上 `window` 重试；
   - `WINDOW_AMBIGUOUS`（同一工程开在两个窗口 / 名称重复）→ 改用 `clientId`；
   - `WINDOW_OFFLINE` → 该窗口的面板已关或扩展离线：让用户在对应窗口点菜单 **Run API Gateway → 开启桥接...**，或换一个窗口；
   - `WINDOW_DISCONNECTED` → 排队等待期间目标窗口断开：重新取 `windows` 后按新窗口重试；
   - `WINDOW_NOT_FOUND` → target 写错或窗口已重开（关闭面板重开会换 `clientId`）：重新读 `windows`。
4. 目标窗口忙（有长任务在执行）时，指定它的任务会**排队等它完成**（不会改投别的窗口），可等结果；并行处理两个工程时可同时对不同窗口发起调用。
5. `eda_context`（带 `window` 或单窗口）返回里额外有 `window`（实际应答的窗口）和 `windows`（当前窗口清单）；
   `eda_api({ query })` 与 `eda_task` 由桥接本地应答，忽略 `window`。

## 2. 标准工作循环

1. `eda_context`：确认 runtime 与版本。
2. `eda_project status`：当前工程 / 文档 / Board；需要时 `eda_project open_page` 打开目标图页（返回 tabId）。
3. 语义工具执行：布局走线 `eda_pcb`、原理图编辑 `eda_schematic`、库与绑定 `eda_library`。
4. `eda_check` 验证：改连接跑 `get_netlist`，布局走线跑 `run_drc`，完成度跑 `get_unrouted`。
5. `eda_view` 截图目检（可选）。
6. `eda_export` 交付文件到用户工作区。
7. `eda_order` 下单（仅用户明确要求；默认只回 URL）。

## 3. API 用法与规范

### 3.1 语义工具优先与错误码

- 语义工具失败按 `error.code` 处理：
  - `DOC_NOT_ACTIVE` → 先 `eda_project open_page` 打开并激活目标文档
  - `DOC_TYPE_MISMATCH` → 切到正确文档类型（如 gerber 需要 PCB）
  - `UNSUPPORTED_IN_VERSION` → 该版本没有该能力；按 1.1 版本表换替代路径，不要重复调用
  - `DESIGNATOR_NOT_FOUND` / `PAGE_NOT_FOUND` → 用 get_snapshot / status 返回的列表核对
- 不要降级去拼底层 API 手动实现语义工具已有的动作；`eda_script` 只做 3.9 边界表之外的兜底。
- `ok:true` 只代表执行成功，不代表结果正确：写线后必须 `eda_check get_netlist`，布局后 `eda_check run_drc`。

### 3.2 工程与文档

- 查工程、开图页统一用 `eda_project`（`list_projects` / `open_project` / `open_page`）；当前状态用 `eda_project get_status`。
- 底层原理（手写 `eda_script` 时仍适用）：
  - `openDocument` 传**图页 UUID**，不是文档 UUID；返回 tabId，`activateDocument` 传 tabId
  - 查工程：`dmt_Team.getAllTeamsInfo()` → 每个 `team.uuid` 调 `getAllProjectsUuid(team.uuid)` → `getProjectInfo(uuid)`；
    `getAllProjectsUuid()` 无参拿不到数据，`team.uuid` 是团队路径不是哈希
  - 等待屏障（v4.1+）：`waitForDocumentReady(tabId)` 开文档后、`waitForReady()` 工程树变更后、
    `waitForPersistReady` 读盘 / 关工程前（云端返回 `notApplicable` 视为成功）、
    `waitForAllDocsConsistent` 原理图 DRC / 网表 / 截图前（仅原理图激活时可用；PCB 激活时返回 ok:false 不是超时）
  - v3.2 索引里也有等待屏障，但 3.2 浏览器版实测 `waitForDocumentReady` / `waitForReady` 可能永不 resolve：工具对它们限时 8s，超时按失败处理（`ready:false` 或 warning），直接回读结果，滞后就重试一次
- 浏览器 `waitForDocumentReady` 超时（`ready:false` + warning，3.2 浏览器版常态）后用 `eda_context` / `eda_project get_status` 确认文档是否已激活，不要连续重试或重启网关。
- 单个任务在桥接超时前约 2 秒仍无结果会被执行器放弃并回报 `TOOL_TIMEOUT`（EDA 接口挂起时），之后任务循环继续可用；放弃的任务是否产生副作用未知，重试写操作前先查状态或 `eda_task`。

### 3.3 原理图

**操作类**：优先 `eda_schematic`（place_component / move / wire / add_net_label / add_net_flag / set_page_size / set_designator / delete / import_changes）；新建库条目用 `eda_library create_device / create_footprint / create_symbol`。以下规则在语义工具内部已应用，手写 `eda_script` 兜底时必须自己遵守：

- **连线**：线段只能水平 / 垂直；只有引脚是端点才连接；交叉不算连接；不同网络端点重合会串网
  （实测 VCC_5V 与 USB1_VBUS 短接）。写线后 `eda_check get_netlist` 逐引脚核对。
- **引脚几何**：v4.1.91+ `SCH_SourcePin.getGeometry`；更早用 `sch_PrimitiveComponent.getAllPinsByPrimitiveId(id)`。
- **放置器件**：`eda_schematic place_component`（v4.1.83+ 走 Source add：先 `lib_Device.get` 解析器件名，再解析
  projectId / schematicName / pageName；Source 报错时自动降级画布 `sch_PrimitiveComponent.create`，两条路都失败才报
  PLACE_FAILED）。**3.x 浏览器版不尝试 Source 通道**（`sch_SourcePrimitiveComponent.add` 会阻塞渲染线程、拖断连接，
  3.2.217 实测），直接从画布 create 开始，返回里的 warning 会说明；不要硬编码 `libraryUuid` / 器件名，先用 `eda_library search`。
- **连线不吸附**：`sch_SourcePrimitiveWire.add` 不做端点吸附，两端必须**精确**落在引脚端点上；工具对没连上网络的线
  返回 `net: null` 并带 warning，这种线不会出现在 `get_netlist` 里，必须按 `get_snapshot` 的引脚坐标重新画。
- **位号**：改名用 `set_designator` 的 `to`（整批唯一性校验）；**位号文字**的位置 / 旋转用同动作的
  `x / y / rotation`（底层是 Designator 属性图元，`sch_PrimitiveAttribute.modify`，beta）。
  改完值用 `eda_pcb import_changes` 同步 PCB。
- **刷新时序**：Source、网表、DRC 异步刷新，约 1 秒后再读；批量写入后统一等待一次。

### 3.4 PCB

**操作类**：优先 `eda_pcb`。语义工具内部已应用以下规则，手写 `eda_script` 时自行遵守：

- **导入变更**：`import_changes` 自动建 Board（`dmt_Board.createBoard`，参数是原理图**实体** UUID 不是图页 UUID）、
  自动激活目标 PCB、回读位号 / 网表。器件必须有封装才能导入。**3.x 浏览器版忽略 `force`，必弹导入确认对话框，
  需要用户介入**：`importChanges` 调用可能一直等到用户点确认才返回，工具对这次调用限时 5s（超时按「等待用户确认」处理），
  回读位号集合仍无变化时立即返回 `applied:false` + `pendingConfirmation:true`——请用户在 EDA 里点确认，
  再用 `get_snapshot` 复核；对话框未关前不要重跑 `import_changes`（会再弹一个）。
- **板框坐标**：矩形 `(x, y)` 是**左上角**，Y 向上，下边是 `y - height`；从板框源数组读真实范围，不要硬编码边界。板框有两种合法形态：板框层（11）的闭合 polyline，或板框层上的独立直线；只按 `getAll('', 11)` 过滤在浏览器版会漏，先 `getAll()` 再按 `getState_Layer() === 11` 过滤。
- **覆铜**：`add_pour` 动态铜 / `add_fill` 静态铜，显式点集；`add_pour`、`move_components`、`delete_primitives`
  内部自动 `rebuildAllCopperRegions()`（**3.x 浏览器版该接口阻塞渲染线程，跳过重建并带 warning，需在 EDA 界面手动重建覆铜**）。手写 `eda_script` 做 move / delete 之后跑 DRC 前必须自己重建覆铜，
  否则上百项假违规（实测 140 项）。
- **布线**：`route_tracks` 显式坐标（底层 `pcb_PrimitiveLine`，直线 / 圆弧均为导线，3.x 浏览器版可用）；
  `start_auto_route`（**按版本双实现：4.1+ 用 `startAutoRouting` 作业模型；3.x 用 `pcb_Document.autoRouting`，3.2 浏览器版实测可用——布线在后台完成，工具轮询导线 / 过孔数稳定后返回，`jobId` 为 null，`optimization 2` / `engineConfig` 仅 4.1+**）默认 `optimization: 1` 且**保留既有布线**——清线必须显式 `clearFirst: true`，
  移除冲突图元必须显式 `existingPrimitiveMode`；超时会主动 `cancelAutoJob`。
  实测部分版本 `optimization: 2`（ULTRA_FAST）会静默产出 0 条导线，工具在 completed 且 0 导线时会自动用
  optimization 1 重试一次；返回值恒带 `trackCount` / `viaCount` / `unroutedCount` / `engineUsed`，0 导线会带
  `AUTO_ROUTE_NO_TRACKS` 警告——不要只看 `completed: true`。
  `engineConfig`：`layers` 是带数字 id 的数组（`[{ id: 1, dir: 'V' }]`）、`rules` 单位 mil
  （先读 `pcb_Drc.getCurrentRuleConfiguration()`）、`pours` 会自动生成 GND 覆铜边框（外扩 20mil，别再手铺）。
- **命令组**：写操作批处理会开命令组；若上一次批处理异常退出留下未提交的命令组，后续所有写操作会被
  `CONFLICT` 阻断。语义工具检测到冲突会自动提交遗留组并重试一次（保留已完成编辑）；也可显式调用
  `commit_command_group`（传报错里的 `apigroup-…`）。不要盲目 rollback，那会撤销已完成的移动 / 板框。
- **位号文字**：`set_designator` 的 x / y / rotation（底层 `pcb_PrimitiveAttribute.modify`，beta）；
  位号值不要在 PCB 单独改。
- **修改前先 get_snapshot** 读当前状态，不要假设空板。

### 3.5 坐标与单位

原理图和 PCB 单位不同，混用会放错位置（语义工具与本章一致）：

- 原理图：单位 10mil，原点在图页左下，Y 向上，A4 为 1170×825
- PCB：单位 mil；`layerId` 1 是顶层，11 是板框；旋转逆时针为正
- 库几何（wizard 向导）：毫米

### 3.6 文件与导出

**EDA 产出的文件统一 `eda_export`**：预设 `export_bom` / `export_gerber` / `export_pick_place` / `export_step` / `export_pdf` / `export_netlist`
按当前激活文档自动选接口；`save_file` 兜底任意返回文件的接口。桌面版传 `path` 直写（不覆盖，
`overwrite: true` 先删），不传弹保存对话框；**浏览器版直接返回 base64**（超 256KB 走 blobs 文件），用你自己的文件系统写盘。
浏览器版 `export_pdf` 同样可用（4.1.128 实测 `pcb_ManufactureData.getPdfFile` / `sch_ManufactureData.getExportDocumentFile` 返回 PDF，按 base64 / blobs 返回，由 Agent 写盘）。
Agent 自己生成的内容（报告 / CSV / 脚本）直接自己写，不走 MCP。

- BOM / 坐标文件是 **UTF-16 LE + TSV（带 BOM）**，按 UTF-8 / 逗号解析会乱码
- `export_netlist` 的 `format` 是网表类型（Allegro / PADS / Protel2 / JLCEDA_PRO / EASYEDA_PRO / DISA），
  作为 `getNetlistFile(fileName?, netlistType?)` 的第二个参数传给接口；`fileName` 单独传
- `save_file` 的 `className` 大小写不敏感（`PCB_ManufactureData` = `pcb_ManufactureData`）
- Gerber 默认一键 zip（mm、4:5、板内实际使用层 + 钻孔层）
- 大结果（>256KB）返回 `{ __largeResult: true, path, bytes, preview }`，直接读该文件

**浏览器版**：`runtime === "browser"`，`capabilities.systemApi=false`。`eda_export` / `eda_view` 会自动返回 base64；
不要再调用 `sys_FileSystem`，也不要用 `eda_script` 手工转 base64（预设动作已内置）。

### 3.7 批量、验证与下单

- 大批量优先用语义动作的数组参数（items / tracks / vias / wires）；语义动作覆盖不到的顺序批量用 `eda_script`（PCB 原子化：脚本内 try / catch + begin / commit / rollbackCommandGroup，v4.1.93+）
- 写线 / 改连接后 `eda_check get_netlist`；布局 / 走线后 `eda_check run_drc`；未布线 `eda_check get_unrouted`
- 长操作前告诉用户；完成后 `eda_project save` 保存并确认导出文件存在
- **下单（eda_order）是外部动作**：用户明确要求后才能调用；默认只返回 URL；
  `open: true`（必须是真布尔值，传 `"yes"` / `"1"` 这类字符串返回 `INVALID_PARAM`）才打开页面（浏览器版返回 UNSUPPORTED_IN_BROWSER 并把 URL 放进 message）；
  旧版回退（`confirm: true`）只在 EDA 内打开下单弹窗，由用户在弹窗内完成——不要声称已下单成功

### 3.8 常用类（仅兜底用）

| 类别 | 常用类 |
|---|---|
| 工程 / 文档 | `DMT_Project`、`DMT_EditorControl`、`DMT_Schematic`、`DMT_Pcb`、`DMT_Board` |
| 器件库 | `LIB_LibrariesList`、`LIB_Device`、`LIB_Footprint`、`LIB_Symbol` |
| 原理图 Source（v4.1.83+） | `SCH_SourcePrimitiveComponent`、`SCH_SourcePrimitiveWire`、`SCH_SourcePin`、`SCH_SourceDocument` |
| 原理图画布 / 检查 | `SCH_PrimitiveComponent`、`SCH_PrimitiveWire`、`SCH_PrimitiveAttribute`、`SCH_Document`、`SCH_Drc` |
| PCB | `PCB_Document`、`PCB_PrimitiveLine`（走线）、`PCB_PrimitiveVia`、`PCB_PrimitivePolyline`、`PCB_PrimitivePour`、`PCB_PrimitiveFill`、`PCB_PrimitiveComponent`、`PCB_PrimitiveAttribute`、`PCB_Drc`、`PCB_Layer` |
| 生产资料 | `PCB_ManufactureData`、`SCH_ManufactureData` |
| 文件 / 环境 | `SYS_FileSystem`、`SYS_Environment`、`SYS_FileManager` |

注意：**没有 `PCB_PrimitiveTrack`**——直线与圆弧走线都是 `PCB_PrimitiveLine`。表内方法签名仍要 `eda_api` 确认。

### 3.9 语义工具边界表

| 需求 | 用 | 不要用 |
|---|---|---|
| 看环境 / 版本 / 选中 | `eda_context` | 不要用它查工程状态 |
| 查工程 / 开图页 / 保存 | `eda_project` | 不要用 `eda_context` 代替 |
| 放置库里的器件到画布 | `eda_schematic / eda_pcb place_component` | 新建库条目用 `eda_library create_device / create_footprint / create_symbol`；移动已有器件用 `move_components` |
| 移动 / 连线 / 改已有器件 | `eda_schematic` / `eda_pcb`（不含 place_component） | `place_component` 只放新器件 |
| 位号改名 | `eda_schematic set_designator` 的 `to` | 不要在 PCB 单独改位号值 |
| 位号文字移动 / 旋转 | `eda_schematic / eda_pcb set_designator` 的 `x / y / rotation` | 不要用 `move_components`（那是器件本体） |
| 网表核对 | `eda_check get_netlist` | `eda_export export_netlist` 只落盘不比对 |
| EDA 产出文件落盘 | `eda_export` | 不要 `eda_script` 手工转 base64（预设已内置） |
| 系统库改属性 / 绑定 | 先 `copy_entry` 到工程库 / 可写库（4.1.128 浏览器版也可用），再 `modify_entry` / `bind_*`；也可用 `create_device / create_footprint / create_symbol` 新建（3.x 浏览器版 `get_source` / `update_source` 直接拒绝，几何创建到桌面客户端做） | 不要直接 modify 系统库 |
| 标准封装几何 | `create_footprint` + `wizard` 参数（3.x 浏览器版直接 `UNSUPPORTED_IN_BROWSER`，到桌面客户端做）；3.2 不支持直接创建到工程库（传 `project` / 工程 uuid 调用前返回 `UNSUPPORTED_IN_VERSION`，改用个人库 / 团队库 uuid） | 不要手拼焊盘坐标数组 |
| 结果未知 / 超时 | `eda_task` | 不要盲目重试写操作 |
| 下单 | `eda_order` | 不要用 `eda_call` 调 place*Order |

### 3.10 库条目几何创建（贴图工作流）

用户把数据手册的**引脚图 / 封装尺寸图**贴给你时：

1. 读图提取尺寸（封装向导单位毫米）。
2. `eda_library create_device / create_footprint / create_symbol` 创建骨架（`libraryUuid: "project"` → 当前工程库；系统库直接拒绝）。
3. 标准封装（Chip / SOP / QFN / BGA / SOT / DIP 等 15+ 型）传 `wizard` 参数（字段用 `eda_api` 查 `ILIB_FootprintWizard*Params`）。
   注意：向导会**先清空画布图元**再生成（只用于刚建的空骨架）；返回 `false` 表示「本次同步未完成」，要 render / getGeometry 回读确认。
   生成成功后工具会先保存编辑页再关闭（关闭会丢弃未保存内容，未保存的封装连 `get_source` 都读不到），返回里的
   `saved` 为 `true` 才算落库；`saved:false` 时需在 EDA 里打开该封装手动保存一次。
4. 异形封装：`get_source` 读刚建条目的文档源码 → 按显式坐标改写 → `update_source` 写回（先读后改，不从零拼接）。
   `get_source` 对 4.x 上没有持久化源码的封装会自动打开编辑页读取（带 warning），仍读不到才报 `SOURCE_READ_FAILED`；
   **3.x 浏览器版打开编辑页、以及调用 `getDocumentSource` 本身都会阻塞渲染线程并拖断桥接，整个 get_source 在调用前就报错**；
   `update_source` 同样在调用前直接拒绝（`updateDocumentSource` 对非法源码也返回 true 且无法回读校验），
   请改用 `getGeometry` / `render_entry` 或桌面客户端。
5. **验证闭环**：`getGeometry` 回读比对 → `render_entry` 拿渲染图目检 →（可选）`place_component` 到画布 + `eda_view take_screenshot` →
   提示用户确认后再批量使用。库几何没有 `eda_check` 级自动验证，用户确认是必要环节。

## 4. 连接与排错

### 4.1 连续调用返回同一结果

- 手动拼 MCP `tools/call` 时，给 `params._meta['claudecode/toolUseId']` 或 `_meta.idempotencyKey` 一个唯一值
- 原生工具调用由客户端自动带；手动 HTTP / 脚本调用建议也带，避免命中旧任务缓存
- 当前桥接在缺少幂等键时不再复用旧结果；仍看到重复结果时先检查这个键
- 手动调 `/mcp` 只带 `Authorization`、`Content-Type`、`Accept`，**不要带 `X-Client-Id` / `X-Lease-Id`**

### 4.2 连接与异常恢复

`EDA_NOT_CONNECTED` 表示**扩展与桥接服务断开**。先看扩展状态面板和 `/v1/health`，再决定恢复方式：

| 现象 | 判断 | 处理 |
|---|---|---|
| 面板显示未连接、`/v1/health` 不通、服务窗口已退出 | 网关进程异常 | 重新运行 `node bridge.mjs` 或 `start-gateway.bat`，再让扩展重新连接 |
| 面板仍显示「已连接」、health 正常，但工具 `TASK_TIMEOUT` / `EDA_NOT_CONNECTED`，或报 `undefined.forEach` 等扩展内部错误 | 扩展内部异常（如 `SCH_SelectControlUtil`） | 浏览器版刷新页面（F5）；桌面客户端重开 EDA 窗口 / 重启客户端。重启网关无效 |
| 面板已连接，只有手动 HTTP 调用报 `EDA_NOT_CONNECTED` | 多半是手动调用混入了扩展通道头 | 去掉 `X-Client-Id` / `X-Lease-Id`，见 4.1 |
| 内嵌浏览器（JLCONE 等）里页面 fetch 127.0.0.1 报 PNA/CORS，面板未连接 | 公网页面到本机 HTTP 被拦截 | 确认本地服务已启动并保持状态面板打开；扩展会自动回退到 `ws://127.0.0.1:<端口>/ws`，Agent 的 MCP 配置不变 |

**新错误码处置**：

- `DOC_NOT_ACTIVE` → 用 `eda_project open_page` 打开并激活目标文档后再调
- `DOC_TYPE_MISMATCH` → 当前激活文档类型不对（如 gerber 需要 PCB）
- `TASK_TIMEOUT` / 结果未知 → 长动作（start_auto_route / import_changes / take_screenshot_3d）超时预算 600s；
  超时后任务在桥接侧仍会完成，**先 `eda_task(taskId)` 取回迟到结果**再决定下一步，
  写操作盲目重试会双重导入 / 重复铺铜
- `UNSUPPORTED_IN_VERSION` → 该版本没有该能力，按 1.1 版本表走替代路径，不要反复重试
- `WINDOW_REQUIRED` / `WINDOW_AMBIGUOUS` / `WINDOW_OFFLINE` / `WINDOW_DISCONNECTED` / `WINDOW_NOT_FOUND` → 多窗口指定问题，见 1.3

- **长任务前**：先确认连接（`/v1/health` 或 `eda_context`）；会话中断可能导致后台进程退出
- **私有化浏览器版**：内网 / 私有 origin 自动允许；公网自定义域名首次需输入 6 位配对码——
  从 `bridge.mjs status`（`pairingCode` 字段）或 `GET /v1/health`（`data.pairingCode`）读取，
  **在对话里把配对码转述给用户**输入，不要让用户自己找服务窗口；之后保存令牌
- **私有化专属客户端**：`runtime=desktop`、`privateEdition=true`、仅在线模式；系统接口正常
