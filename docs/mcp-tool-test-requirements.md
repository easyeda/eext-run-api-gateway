# Run API Gateway MCP 工具验收测试需求：从 0 到 1 完成一块电源指示灯板

> **读者**：执行测试的外部 Agent。本文档独立自足，你**不需要、也无法**访问 Run API Gateway 的源码仓库；
> 所有需要的信息都在本文档、MCP 工具定义（`tools/list`）和运行时返回值里。
> 与本文件冲突时，以运行中的 MCP 服务器返回的工具 schema 与 `eda_api` 的文档为准，并在报告里记录差异。

## 0. 被测系统简介

Run API Gateway 是嘉立创EDA专业版（EasyEDA Pro）的扩展 + 本机桥接服务，把 EDA 通过 MCP 暴露给 Agent：

```
你（Agent） ⇄ MCP（HTTP: http://127.0.0.1:<port>/mcp 或 stdio 转发） ⇄ 本机桥接服务 ⇄ EDA 扩展
```

- 桥接只监听 `127.0.0.1`，端口 49800–49809；除健康检查与配对外都需要 Bearer 令牌。
- 扩展与桥接**不做审批、不做权限模式**：你有能力调用全部 EDA 接口，包括写操作。你是唯一的守门人。
- 共 13 个 MCP 工具：`eda_context`、`eda_project`、`eda_api`、`eda_library`、`eda_call`、`eda_script`、
  `eda_pcb`、`eda_schematic`、`eda_check`、`eda_export`、`eda_task`、`eda_view`、`eda_order`。
- 工具描述（`tools/list` 的 `description`）是行为约定的第一手资料，执行前先通读。

## 1. 测试方法：以工程交付驱动工具覆盖

**不要**按接口清单孤立地逐个调用——那样测不出工具在真实工程里是否可用。本测试的做法是：

> 以一个工程师的工作流，**从空工程开始，只用 MCP 工具**，完成一块可制造的 5V→3.3V 电源指示灯板：
> **建工程** → 选型建库 → 画原理图 → 原理图校验 → 转 PCB → 板框叠层 → 布局布线覆铜 → 设计校验 →
> 制造输出 → 下单 → 收尾。
> 每个阶段都必须真实推进工程，阶段之间产物要能对上（原理图 ↔ PCB ↔ 网表 ↔ BOM ↔ Gerber）。
> 工具是否正常，由**工程是否真的做出来并且自洽**来判定；同时要求 13 个工具、69 个 action 全部被真实用到
> （覆盖率见第 7 节）。

用户只负责：保持 EDA 与桥接连接。工程本身由你用 `eda_project create_project` 从零创建，不得让用户手工
建工程、画图、布线或补操作。若用户手动改了工程，报告里要注明并重新取快照确认。

## 2. 环境与前置条件

| 项 | 要求 | 自查方式 |
|---|---|---|
| EDA | 嘉立创EDA专业版桌面客户端优先；浏览器版作为第二组单独记录 | `eda_context` 的 `runtime` / `isClient` |
| 扩展 | Run API Gateway 已安装，「外部交互」已开启 | 由用户确认 |
| 桥接 | 本地服务运行中，MCP 端点可达 | 工具调用不返回 `EDA_NOT_CONNECTED` |
| 令牌 | MCP 客户端已配置 `Authorization: Bearer <token>` | `tools/list` 与工具调用正常 |
| 测试工程 | 不需要用户预先创建：由 Agent 用 `eda_project create_project` 从零创建（默认带一块 Board：原理图页 + PCB） | 创建返回的 `project.uuid` 与 `board.pageUuid` 非空 |
| 工作目录 | 调用者指定的可写目录，用于导出文件与报告；未指定用当前工作目录 | — |

**开工第一件事：调 `eda_context`**，把 `edaVersion`、`runtime`、`isWeb` / `isClient`、
`capabilities.systemApi` / `capabilities.saveFile`、画布选中信息写入报告。不要凭记忆填写。

开工前确认**只应有一个 EDA 运行时在线**：桥接会把任务分摊给所有在线运行时（按最近轮询时间轮转），
旧标签页里残留的旧版扩展会和新版交替执行，导致同一工具时好时坏。若用户开着多个 EDA 标签页，
请其关闭旧标签页或刷新页面后再开始；本测试不自行修改桥接配置。

`EDA_NOT_CONNECTED` 说明扩展没连上桥接。**停下并告知用户**按顺序检查：本地服务窗口是否打开 → 扩展
「外部交互」是否开启 → 是否点过菜单打开 Run API Gateway 面板（扩展只在用户点开面板后才连接）→
端口是否在 49800–49809。不要自行重装、改配置或重启服务。

## 3. 工程规格（交付什么）

| 项 | 规格 |
|---|---|
| 工程名 | `Gateway-Test-<年月日>`，由 `eda_project create_project` 创建（`withBoard` 保持默认 true） |
| 功能 | 5V 输入 → 3.3V LDO 输出，带 LED 电源指示 |
| 器件（最少） | U1 LDO（5 脚，SOT-23-5 / SOT-223 均可）、C1 10µF、C2 10µF、R1 1k、LED1 —— 共 ≥5 个 |
| 网络（最少） | `VIN`（5V 输入）、`3V3`（LDO 输出）、`GND`、`LED_A`（R1 与 LED 之间） |
| 板框 | 矩形 30×20 mm；允许中途重画为 32×22 mm 以验证替换板框 |
| 层数 | 2 层，板厚 1.6 mm |
| 覆铜 | GND 网络覆铜（pour）覆盖板框内缩区域 |
| 输出 | BOM、Gerber、坐标文件、STEP、PDF、网表，各 ≥1 个非空文件 |

**器件替代规则**（系统库器件成千上万，不要求完全一致）：

1. 优先选**带封装**的系统库器件，能直接放置；
2. 找不到目标型号时，允许用电气等效的替代器件（如其他 LDO、其他 0603 电阻），但必须在报告里写明替代关系；
3. 系统库里连封装都没有时，用 `eda_library` 的 `create_symbol` / `create_footprint` / `create_device`
   在**个人库**里建通用器件，再用 `bind_footprint` 绑定——这条路径本身也是被测试对象；
4. 禁止修改或删除系统库条目；个人库的新建条目测试结束后保留或按用户要求删除。

## 4. 判定规则

| 结论 | 条件 |
|---|---|
| PASS | 阶段产物符合验收标准，返回结构正确，关键字段非空且语义正确 |
| SKIP | 返回 `UNSUPPORTED_IN_VERSION` / `API_UNAVAILABLE_IN_BROWSER`，且该能力确属版本/运行时门槛（记录门槛） |
| FAIL | 返回码与预期不符；或 `ok: true` 但关键字段为空/语义错误（伪成功，**最高优先级**）；或超时且 `eda_task` 查不到 |
| BLOCKED | 前置条件缺失（未连接、无法创建工程且用户也未提供），写明原因 |

判定看 `error.code`，不要按报错文本猜。常见码：

| 码 | 含义 | 处理 |
|---|---|---|
| `EDA_NOT_CONNECTED` | 扩展没连上桥接 | 停止，按第 2 节让用户检查 |
| `UNSUPPORTED_IN_VERSION` | 当前 EDA 版本没有该能力 | 记 SKIP，报告写版本门槛 |
| `API_UNAVAILABLE_IN_BROWSER` | 浏览器版没有系统级接口 | 记 SKIP（能力差异，不是安全限制） |
| `INVALID_PARAM` | 参数缺失/非法 | 先检查自己的参数；按本文档传参仍报错记 FAIL |
| `DOC_NOT_ACTIVE` / `DOC_TYPE_MISMATCH` | 激活文档类型不对 | 用 `eda_project open_page` 激活目标文档后重试一次 |
| `DESIGNATOR_NOT_FOUND` / `DESIGNATOR_AMBIGUOUS` | 位号不存在/重复 | 用快照里的 `primitiveId` 指定 |
| `CLASS_NOT_FOUND` / `METHOD_NOT_FOUND` | `eda_call` 的类/方法不存在 | 先用 `eda_api` 查证；查证后仍不存在即预期结果 |
| `SCRIPT_ERROR` | `eda_script` 抛错 | 检查 message 里的 `line N:M` 是否指向脚本行 |
| `TOOL_TIMEOUT` / `TASK_TIMEOUT` | 超时、结果未知（执行器会在桥接超时前约 2 秒放弃挂起的任务并回报 `TOOL_TIMEOUT`，之后工具仍可用） | 用 `eda_task` 按 `taskId` 查迟到结果，先确认编辑器状态再决定是否重试写操作，**不要盲目重试** |

`isError: true` 的结果带 `taskId`。成功结果可能带 `warnings`：不是失败，但必须记录。

## 5. 分阶段任务单

> 每个阶段都必须**真实改变工程**并把产物带到下一阶段；某一阶段失败时记录最小复现，然后评估能否继续
> （例如布线失败仍可继续导出，但报告里该阶段记 FAIL）。

### P0 开工：环境确认与建工程

**用到**：`eda_context`、`eda_project get_status / list_projects / create_project / open_project`、
`eda_call`（版本查询 + 负例）、`eda_script`（环境探测 + 抛错 + 返回 Blob/File）。

1. `eda_context` 记录环境。
2. `eda_project create_project`：`name: "Gateway-Test-<年月日>"`（可加 `projectName`、`description`、`teamUuid`），
   `withBoard` 用默认 true。**不要传 `fileFormat`**：在线模式与浏览器版的工程存云端，不支持选择工程文件格式；
   离线 / 半离线客户端才可按需传 `eprj3` / `eprj2`。断言返回的 `project.uuid` 非空，`board.schematicUuid` /
   `board.pcbUuid` / `board.pageUuid` 非空；**在线 / 浏览器版新建工程默认自带 Board + 原理图 + PCB + 面板，
   应返回 `createdBoard: false`，且 `documents` 里每类文档只有 1 个（不得重复建板子 / 原理图 / PCB）**；
   **私有部署（如 EDA 3.2）可能没有个人工程空间**：首次调用返回 `PROJECT_CREATE_FAILED` 且消息列出可用团队时，
   按提示用 `teamUuid` 在指定团队里再建一次（这是版本 / 环境门槛，不是工具缺陷，报告注明团队）；团队由测试自行选择
   专属测试团队，不要往用户的正式团队工程里写；
   等待接口（waitForReady 等）有 8s 上限：3.2 浏览器版可能等待超时并给出 warning，只要返回的 `project.uuid` / `board` 非空就不算失败；
   若返回 `PROJECT_CREATE_TIMEOUT`（60s 未返回），先 `list_projects` 确认工程是否已在服务端创建，再决定是否重试，不得盲目重复创建；
   若返回 `UNSUPPORTED_IN_VERSION`，记 SKIP 并请用户手工建空工程（报告注明人工介入）。
3. `eda_project get_status`：确认当前工程就是刚创建的工程（**不依赖活动文档**：即使刚建完工程没有活动文档，`project` 也必须非空，`documents` 用工程文件列表补全为 `active:false` 并带 warning；`ok:true` 且 `project:null`、`documents:[]`、`warnings:[]` 属伪成功，记 FAIL）；`list_projects` 能在列表里找到它；
   `open_project` 再打开一次（验证切换接口）。**深分页回归**：`list_projects` 用 `limit:50`、
   `offset:0/50/100/150` 连续翻页，每次后跟一次 `eda_context` 确认连接正常；返回应带 `hasMore` / `nextOffset`
   （截断时照 `nextOffset` 继续，不要重试同一页）；offset 150 也必须正常返回，出现 `TASK_UNKNOWN` /
   `EDA_NOT_CONNECTED` 记 FAIL（工程总数不足 150 时按实际 `total` 调页，不算失败）。
4. `eda_api` + `eda_call`：调 `sys_Environment.getEditorCurrentVersion`；再分别用不存在的类、存在类+不存在方法，
   确认返回 `CLASS_NOT_FOUND` / `METHOD_NOT_FOUND`。
5. `eda_script`：`return eda.sys_Environment.isClient()`；写一个 `throw new Error('boom')` 确认返回
   `SCRIPT_ERROR` 且带脚本行号；返回一个 Blob/File 确认得到摘要而非崩溃。

**验收**：环境信息齐全；工程由工具创建成功且带原理图页与 PCB；三类错误码符合预期。

### P1 选型与建库

**用到**：`eda_library` 全部 17 个 action、`eda_api`。

1. `list_libraries` 取系统库与个人库 uuid；**私有部署（如 EDA 3.2）可能没有个人库**，列表里没有 personal 属正常。
2. `search_devices`：系统库搜 LDO（`scope:"system"`）、`scope:"personal"` 各一次；`batch_search_devices`
   多关键词（如 `["AMS1117","0603","0805"]`）一次查；`search_footprints` 搜 `0603` / `SOT-23-5`；
   `search_models3d` 搜一个器件。
   - 没有个人库时 `scope:"personal"` 必须返回 `LIBRARY_UNAVAILABLE`，**不得 `ok:true` 返回系统库器件**（伪成功记 FAIL）。
   - 用一个不存在的 `libraryUuid`（例如全 0 的 uuid）再查一次：必须返回 `LIBRARY_UNAVAILABLE`（库不存在或当前账号不可见）；
     `ok:true` + `count:0` 属伪成功，记 FAIL。
   - `batch_search_devices` 在接口不可用（3.2 私有部署实测 `offline mode is not supported yet`）时应逐词降级搜索并带 warning；
     返回 `SEARCH_FAILED` 记 FAIL。降级通道没有总数，`total: null` 属正常（`count` 是页大小），不得把页大小当总数。
3. 选型：确定 U1、C1、C2、R1、LED1 的库器件。对选中的器件 `get_source` 看源码；读回的 `DOCHEAD`
   uuid 必须与请求条目一致（不一致工具应报 `SOURCE_MISMATCH`，记录为通过）。
   3.x 浏览器版应在**发起任何 `getDocumentSource` 调用之前**直接报 `SOURCE_READ_FAILED`（打开编辑页和 `getDocumentSource`
   本身都会阻塞渲染线程并拖断桥接，工具已整体禁用）；返回应很快（秒级），若调用后挂起 / 连接掉线
   （`TASK_UNKNOWN` / `EDA_NOT_CONNECTED`）记 FAIL。
4. 把需要编辑的系统器件 `copy_entry` 到个人库（**浏览器版**返回 `UNSUPPORTED_IN_BROWSER`——
   `lib_*.copy` 会阻塞渲染器并拖断扩展连接，属运行时限制，记 SKIP；4.x 浏览器版改用 `create_symbol` /
   `create_footprint` / `create_device` 自建，3.x 浏览器版 `create_*` 只能建空骨架且 `get_source` / `update_source` 不可用，只能直接放置系统器件或到桌面客户端复制）；对副本 `modify_entry` 改描述（描述用顶层 `description`；其余属性键见工具 schema，工具会逐项回读，未落库报 `MODIFY_FAILED`）、`update_source` 回写相同内容
   （工具**无论接口返回什么都回读比对**：内容未变化返回 `ok` + `updated:false` + `unchanged:true` + warning，属正常，不要重试；
   改了内容但回读仍是旧值必须返回 `UPDATE_FAILED`，返回 `ok` 即记 FAIL）。
   3.x 浏览器版 `get_source` 报 `SOURCE_READ_FAILED`、`update_source` 直接报 `UNSUPPORTED_IN_BROWSER`（r13 实测 `updateDocumentSource` 对非法源码也返回 true 且无法回读校验），均为预期的平台限制（SKIP）；出现挂起 / 掉线记 FAIL。
5. 若需要自建器件：`create_symbol` / `create_footprint` / `create_device`，再用 `bind_footprint` 绑定；
   **3.x** 传工程库 `project` / 工程 uuid 的 `create_*` 直接返回 `UNSUPPORTED_IN_VERSION`（3.2 不支持直接创建工程库，改用个人库 / 团队库 uuid 或桌面客户端）；
   **3.x 浏览器版**带 `wizard` 的 `create_footprint` / `create_symbol` 直接返回 `UNSUPPORTED_IN_BROWSER`（r8 实测向导返回 false 仅建骨架，封装耗时 71s、符号约 2min），记录为平台限制（SKIP）；
   只能创建空骨架，几何在桌面客户端生成（r9 实测工程库 `"project"` 上 `lib_Footprint.create` / `lib_Symbol.create` 返回空，骨架建到个人库）；`get_source` / `update_source` 在 3.x 浏览器版均直接拒绝（见上）。
   用 `wizard` 生成封装后工具会先保存编辑页再关闭（返回 `saved`）；`saved:true` 时紧接着 `get_source`
   必须读得到源码（回归项：未保存过的封装只有打开编辑页才可读，曾导致 `SOURCE_READ_FAILED`）；
   `saved:false` 记 warning，需人工在 EDA 里打开该封装并保存一次；
   `create_*` 偶发抛空错误（库编辑器忙 / 重名）时工具报 `CREATE_FAILED` 并带名称与库 uuid；先 search 确认没建成
   再换名重试，不要连续盲目重试；
   有 3D 模型时 `bind_model3d`。最后 `render_entry` 出图确认外观（`kind` 可用 `footprint` / `symbol` / `device`；
   浏览器版渲染 `symbol` 会掉线，工具返回 `UNSUPPORTED_IN_BROWSER`——按通过记录，改用 `footprint` 或放置后截图）。
6. 用 `eda_api` 查所用库接口签名（`className` / `className+methodName` 各一次），确认参数与本文一致。

**验收**：至少 5 个可用器件（含封装），并给出选型表（位号、型号、库、uuid、封装）；个人库里能看到
复制或自建的条目；`render_entry` 有图。

### P2 原理图设计（工程 0→1 的第一步）

**用到**：`eda_project open_page`、`eda_schematic get_snapshot / place_component / move_components / add_wires /
add_net_label / add_net_flag / set_page_size / set_designator / delete_primitives`。

1. `open_page` 打开 `create_project` 返回的 `board.pageUuid`（按 name 或 uuid；名称以 `get_status` 的 pages 为准），
   `set_page_size` 设 A3 或 A4。若图页是 `createSchematicPage` 新建的（titleBlockData 为空），会返回
   `PAGE_TITLE_BLOCK_NOT_READY`——这是平台限制，记录后继续，不算失败。
   **`ready:false` + warning**：3.2 浏览器版 `waitForDocumentReady` 存在但可能永不 resolve，工具限时 8s 后返回 `ready:false`，
   此时用 `eda_context` / `get_status` 确认目标页已激活后继续，不算失败；若仍返回 `TASK_UNKNOWN` 或之后调用报 `EDA_NOT_CONNECTED`，记 FAIL。
2. `place_component` 放置全部器件（A4 画布约 1170×825，单位 10mil，器件分散摆放）。工具会自动从库解析
   器件名并解析 projectId / schematicName / pageName；Source 分支失败会降级画布 create，返回值里保留 warning。
   **3.x 浏览器版**不尝试 Source 通道（`sch_SourcePrimitiveComponent.add` 会阻塞渲染线程），直接走画布 create 并带 warning——
   返回 `via:"canvas"` + warning 属正常；若挂起（30s 后 `TASK_UNKNOWN`）或之后调用报 `EDA_NOT_CONNECTED` 记 FAIL，
   并记录为该版本画布放置也不可用（平台限制）。
   **布局要求（强制，验收逐项核对）**：
   - **器件不能重叠**：任意两个器件（含位号文字）不得相互覆盖；按 `get_snapshot` 回读的坐标与引脚范围核对。
   - **导线不能重叠器件**：导线只能从引脚端点引出，沿器件外侧的通道水平 / 垂直走线，不得穿过或压在任何器件图形、位号或引脚文字上。
   - **网络标识符不能重叠器件**：`add_net_label` 标签与 `add_net_flag` 电源 / 地标志不得压在器件、位号、引脚或其它标签上，且应紧邻所属网络 / 引脚。
   - **合理、美观、可读**：按信号流向（如电源输入 → 稳压 → 输出 / 负载）从左到右或从上到下排列；器件对齐、间距均匀；
     导线以短直线为主、少绕行少交叉；同网络标签就近放置；位号文字不被导线或器件遮挡。
   - 放置 / 移动 / 连线后用 `get_snapshot` 回读坐标核对；发现重叠用 `move_components` 调整（不要靠删除重放），并重画受影响的导线 / 标签。
3. `move_components` 调整一次位置（验证移动接口）。
4. `add_wires` 连接：U1.VIN–C1、U1.VOUT–C2、U1.GND–C1/C2.GND、R1–LED1 等；水平/垂直走线，端点落在引脚上。
   优先走 Source 通道（`projectId` / `schematicName` / `pageName` 自动从活动图页反查）；返回 `via:"source"` 表示走 Source。
   **3.x 浏览器版**跳过 Source、走 `sch_PrimitiveWire.create`（`via:"canvas"` + warning）属正常；挂起或掉线记 FAIL。
   3.x 浏览器版单次 `add_wires` 最多 4 段（超出在写入前返回 `INVALID_PARAM` 并提示分批，属工具保护，记预期拦截）；超过 4 段请分批调用（每批 ≤4），每批后可用 `get_snapshot` 复核。
   同网络导线会并入已有 primitive，工具的图元计数回读可能不变：此时应带 warning、`verified:false`，**不得**报 `WIRE_FAILED`；
   用 `get_netlist` 复核是否真的连上（r4 曾把已写入的线误报为 `WIRE_FAILED`）。
   Source 不做吸附：返回 `net: null` + warning 表示这条线没连上网络，必须按 `get_snapshot` 的引脚坐标精确重画。
5. `add_net_label` 给网络命名（`VIN`、`3V3`、`LED_A`）；`add_net_flag` 放电源（VIN/3V3）与地（GND）标志。
   **3.x 浏览器版** `sch_PrimitiveAttribute.createNetLabel` 存在但 Promise 永不 resolve（3.2.217 实测白等 119s 到 `TOOL_TIMEOUT`），
   工具已直接返回 `UNSUPPORTED_IN_BROWSER`（记平台 SKIP），网络命名改用 `add_net_flag` 或桌面客户端。
   标签不吸附：只有落在导线 / 引脚端点上才并网，返回的 warning 会提示这一点；连续快速创建可能滞后，
   用 `get_netlist` 复核，缺网络就稍等后重画该标签（不要重复建整批标签）。
6. `set_designator` 确认/设置位号（U1、C1、C2、R1、LED1）；移动位号文字后回读坐标应与请求一致（3.x 浏览器版 modify 的 y 符号与回读相反，工具会自动按回读取反重写并带 warning；4.1 桌面版实测不反转）。
7. 故意画一条多余的线再 `delete_primitives` 删掉（验证删除）。
8. `get_snapshot` 复核器件与引脚。

**验收**：器件齐全、位号唯一、四个网络都有标签、所有引脚都有连接（或由同名网络标签连接）；
`get_snapshot` 无缺件；**器件互不重叠、导线不压器件、网络标识符不压器件 / 标签，布局合理可读**（按 `get_snapshot` 坐标核对）。

### P3 原理图校验

**用到**：`eda_check get_netlist / run_drc`。

1. `get_netlist`（格式 `Protel2`）：确认 `VIN` / `3V3` / `GND` / `LED_A` 都存在，且每个网络 ≥2 个引脚。
   空网表会返回 `ok:true` + `empty:true` + warning（只有 `PROTEL NETLIST 2.0` 这类格式头也算空，说明还没有引脚连上网络），按失败处理并回 P2 修正。
2. `run_drc`（`target:"schematic"`）：`errorCount` 必须为 0；warnings 逐条记录。
   **3.x 浏览器版**该动作直接返回 `UNSUPPORTED_IN_BROWSER`（`sch_Drc.check` 实测挂起 44s 并拖断 consumer），
   记录为平台限制（SKIP），不要重试；原理图 DRC 改在桌面客户端验证。

**验收**：网表与设计一致；原理图 DRC 0 错误。若网表缺网络，回 P2 修正后重跑（最多两轮）。

### P4 转 PCB、板框与叠层

**用到**：`eda_schematic import_changes`、`eda_pcb import_changes / get_snapshot / set_outline / get_stackup /
set_layers / set_stackup`。

1. 先用 `eda_pcb import_changes` 把原理图变更同步到 PCB（原理图 → PCB 的方向）。`eda_schematic import_changes`
   是**反向**（PCB → 原理图）的**全量重导**，会替换原理图侧导线 / 标签：只在确需从 PCB 拉回变更时使用，
   调用后检查返回的 `netsBefore / netsAfter / wiresBefore / wiresAfter` 与 warning，再用 `get_netlist` 复核。
   **3.x 浏览器版**（r13 实测）：`sch_Document.importChanges` 弹出确认框后 Promise 一直不返回（挂起 >120s），
   工具在调用前直接返回 `UNSUPPORTED_IN_BROWSER`，记录为平台限制（SKIP），原理图改动同步到 PCB 用 `eda_pcb import_changes`。
   导入前先 `save_document` 保存原理图：导入器读已保存的工程源数据，未保存的画布改动不会导入（r4 实测新放的 U2 未同步）。
   确认 PCB 出现全部位号。工具导入后会自动轮询回读；若仍为 0 个器件，现在会直接报 `IMPORT_EMPTY`
   （不再返回 `applied:true` 的伪成功），**不要重导**：先 `get_snapshot` 确认 PCB 确实为空，再用 `eda_schematic get_snapshot`
   核对原理图内容。导入器读的是**已持久化**的工程源数据：3.x 浏览器版的画布改动必须先 `save_document` 保存原理图，
   否则新器件不会导入（3.2 r4 实测：保存后 5 个画布器件成功导入，未保存的 U2 未导入）。这是流程约束，不是平台限制。
   注意 3.2 r6 在保存原理图后重导仍只得到 5 个位号（缺 U2）：原因是 3.x 浏览器版忽略 `force`、必弹导入确认对话框，
   必须用户点确认才真正导入。`importChanges` 的返回时机不稳定：r6 在用户点确认前就返回（用户点确认后 U2 已出现在 PCB，共 6 个位号）；
   之后实测调用本身可能一直挂到用户点确认（参照 `sch_Document.importChanges` 挂起 >120s），所以工具对这次调用限时 5s，
   超时按「等待用户确认」处理；回读位号集合仍无变化（含 400ms 后复读）则立即返回 `applied:false` + `pendingConfirmation:true` 与提示——
   此时请用户在 EDA 里点确认，再用 `get_snapshot` 复核（确认后应出现全部位号）；对话框未关前不要重跑 import_changes。
   若确认后仍缺件，再按部分导入记录。任务应在约 5s 内返回 `pendingConfirmation:true`，不挂到 600s 任务超时。
2. `get_snapshot`：核对器件数与原理图一致，记录 `outlineIds`、`counts`、`activeDocument`。
   当前激活文档不是 PCB 时返回 `DOC_NOT_ACTIVE`——这是正常拒绝（所有 pcb 写操作同样如此），用 `open_page` 激活 PCB 后重试；
   激活了 PCB 仍返回全空时，才看 warnings：3.2 浏览器版 PCB 打开但未显示时快照可能全空，
   不要据此判定 PCB 被清空。
3. `set_outline` 画 30×20 mm 矩形（PCB 坐标单位是 mil，**必须换算**：1 mm = 39.37 mil，30×20 mm = 宽 1181.1 × 高 787.4 mil；不要直接传 30×20，那只有 0.76×0.51 mm，板框会小到几乎看不见）；
   再以 `replaceExisting: true` 重画 32×22 mm（1259.8×866.1 mil，验证 `deletedIds` 与 `outlineIds`）。
   **3.x 浏览器版**（r11 实测）`replaceExisting: true` 可用：直接删除旧板框并返回 `deletedIds` 与新的 `outlineIds`（底层跳过 commandGroup）。
   板框两种形态都合法：`createdAs:"polyline"`（闭合折线）或 `createdAs:"lines"`（板框层独立直线）；
   调用后 `outlineIds` 必须非空，否则工具应报 `OUTLINE_FAILED`。
4. `get_stackup` 读层叠；`set_layers` 设 2 层；`set_stackup` 设板厚 1.6 mm：必须把 `get_stackup` 返回的整份 layers 数组
   改掉对应条目的厚度后再提交；只传 `thickness` 会返回 `INVALID_PARAM`（属预期，记通过）。回读与写前一致时工具带 warning，
   要如实记录是否真的改成 1.6 mm（若签名不同按 `eda_api` 结果调用）。
   **3.x 浏览器版**三个层接口都直接返回 `UNSUPPORTED_IN_BROWSER`（`get_stackup` 实测挂起 ~9.4 分钟），记录为平台限制（SKIP）。

**验收**：PCB 器件与原理图一一对应；板框唯一且尺寸正确；2 层；`set_outline` 返回的 `deletedIds`
与替换前 `outlineIds` 一致。

### P5 布局、布线、覆铜

**用到**：`eda_pcb place_component / move_components / route_tracks / start_auto_route / add_vias / add_pour /
add_fill / set_designator / delete_primitives / commit_command_group`、`eda_api`、`eda_call`。

> **3.x 浏览器版（r11/r12 实测）**：图元写操作可用——`set_outline`（含 replaceExisting）、`move_components`、`route_tracks`、
> `add_vias`、`place_component`、`set_designator`、`delete_primitives`、`add_fill`、`add_pour` 都正常执行（底层跳过 commandGroup，
> 返回 `grouped:false`；覆铜重建跳过并带 warning，需在 EDA 界面手动重建）。`start_auto_route` 在 3.x 自动改用
> `pcb_Document.autoRouting`（后台布线，工具轮询导线 / 过孔数稳定后返回，`jobId:null`，`engineUsed:1`）；
> 仅 `commit_command_group` 仍调用前拒绝 `UNSUPPORTED_IN_BROWSER`，记录为平台 SKIP，**不要绕过门禁用 eda_call 直接调底层接口**。

1. `move_components` 把器件摆到合理位置（电源输入在左、输出在右，LED 在板边）。
2. `place_component` 放一个测试点/额外无源器件作为探测点（不需要时可在本阶段末尾删除，顺便验证删除）。
3. 手动布线：先用 `eda_api` 查 PCB 焊盘/网络接口，用 `eda_call` 读焊盘坐标，再用 `route_tracks`
   显式连一条网络（如 R1→LED1）。拿不到焊盘坐标时跳过手动布线，全部交给自动布线，并把 `route_tracks`
   记为 SKIP 并说明原因。
4. `start_auto_route`（不传 optimization）：必须返回 `engineUsed=1`；`trackCount` 应 >0；若为 0 必须带
   `AUTO_ROUTE_NO_TRACKS`，此时调整布局/板框后重试一次。
5. `add_vias`：在电源网络上放 ≥1 个过孔。
6. `add_pour`：GND 网络覆铜，多边形取板框内缩 0.5 mm。
7. `add_fill`：放一块静态铜（可放在板边测试区）。
8. `set_designator`：调整位号文字位置，避免遮挡。
9. `delete_primitives`：删除步骤 2 的测试器件或一条多余线（用 `primitiveId`）。
10. `commit_command_group`：若任一写操作返回 `recoveredGroup`，用它显式提交一次；没有遗留组时调用一次，
    确认返回明确错误而不是伪成功（记录为预期行为）。

**验收**：所有器件已布局；`start_auto_route` 完成且 `trackCount>0`；GND 覆铜存在；无遗留命令组（后续写操作不报
`CONFLICT`）。

### P6 设计校验与可视化

**用到**：`eda_check run_drc / get_unrouted`、`eda_pcb get_snapshot`、`eda_view take_screenshot /
take_screenshot_3d / render_page / zoom_to_all / zoom_to_region / zoom_to_selected`。

1. `get_snapshot`：每个组件 `primitiveId` 非空（无位号的电源标志 / 端口在 `otherPrimitives` 里，不算器件）；
   `outlineIds` 唯一；`counts` 含铺铜/导线/过孔。
2. `run_drc`（`target:"pcb"`）：`passed` 要求 `state:"passed"` 且 `totalCount:0`；**3.x 浏览器版**直接返回
   `UNSUPPORTED_IN_BROWSER`（与原理图 DRC 同族，实测挂起），记录为平台限制（SKIP）；`errorCount` 等于 `totalCount`；
   若返回 `incomplete:true`（`failedItems>0` / `state` 为 incomplete/checking/notChecked），视为「未完成」，不能记通过，重跑一次。
3. `get_unrouted`：`unroutedCount` 必须为 0；不为 0 则回 P5 补线（最多两轮）。工具分页读全飞线，
   只在飞线计算处于 `inactive` 时启动一次计算；返回带「刚启动计算」warning 时等画布稳定后重跑一次再判定。
   **3.x 浏览器版**直接返回 `UNSUPPORTED_IN_BROWSER`（r8 实测飞线计算接口挂死 runtime 约 5 分钟后自行恢复），记录为平台限制（SKIP）。
4. `take_screenshot`（2D）、`take_screenshot_3d`（PCB 激活）、`render_page`（原理图；传目标页的 uuid，
   工具会先打开该图页再渲染，返回带「已打开」warning 属正常）。
   **3.x 浏览器版**：`take_screenshot_3d` 与 `render_page` 都直接返回 `UNSUPPORTED_IN_BROWSER`（r7 实测 3D 预览与 `sch_Document.renderRegion` 都让 runtime 返回 `TASK_UNKNOWN` 并停止认领任务，刷新页面才恢复），记录为平台限制（SKIP），用 2D 截图替代。
5. `zoom_to_all`、`zoom_to_region`（显式区域）、`zoom_to_selected`（先选中一个对象；没有选中时记录实际返回）。

**验收**：PCB DRC 0 错误、未布线 0；三张图落盘（浏览器版为 base64，保存到输出目录）。

### P7 制造输出

**用到**：`eda_export export_bom / export_gerber / export_pick_place / export_step / export_pdf / export_netlist / save_file`。

1. 依次导出 BOM、Gerber、坐标文件、STEP、PDF、网表到输出目录，**逐个确认文件存在且大小 >0**。
   BOM / 坐标的 `format` 只能是 `csv`（默认）或 `xlsx`，网表类型（`JLCEDA` 等）只属于 `export_netlist`；
   给 `export_bom` 传 `format:"JLCEDA"` 应返回 `INVALID_PARAM`（浏览器版非法 fileType 会拖断连接，属预期拦截）。
   浏览器版 `export_pdf` 预期返回 `EXPORT_PDF_UNSUPPORTED_BROWSER`（PDF 接口会阻塞并导致扩展掉线），
   记录为已知限制，改用 `eda_view take_screenshot` 2D 出图（3.x 浏览器版 `render_page` 同样不可用；4.x 浏览器版可用 `render_page`）；桌面版再验证 PDF。
   `export_netlist` 的类型走 `format`（如 `Protel2`），它是 `getNetlistFile` 的第二个参数——文件名与类型分开传。
   浏览器版返回的文件名可能没有扩展名（r13 实测：`export_step` 为 `3D_File`、`export_pick_place` 为 `Pick_Place`），
   工具会附 warning 提示按 `.step` / `.csv` 后缀保存，属预期。
2. `save_file`：用 `className` / `method` 再调一次返回文件的接口（如 PCB 制造数据接口）落盘，验证通用兜底；
   类名大小写不敏感（`PCB_ManufactureData` 与 `pcb_ManufactureData` 等价）。
3. 交叉核对：BOM 位号集合 = PCB 快照位号集合；坐标文件位号数一致；Gerber 至少含顶层/底层/丝印/钻孔。

**验收**：6 类文件齐全非空；BOM 与 PCB 位号一致；坐标文件可读。

### P8 下单与任务回查

**用到**：`eda_order` 全部 4 个 action、`eda_task`。

1. `order_pcb`、`order_smt`、`order_components`、`order_layout`：取回 URL 即可；
   **不得自动打开浏览器、不得提交订单**。缺少必要参数时确认返回 `INVALID_PARAM`；
   `open` / `confirm` 必须是布尔值，传 `"yes"` 这类字符串应返回 `INVALID_PARAM` 且**不得打开任何页面**（此项可直接验证）。
2. `eda_task`：用 P0 中某个失败调用返回的 `taskId` 查一次；再用不存在的 id 查一次，确认返回
   `state:'unknown'` 而不抛异常。
   **3.x 浏览器版**的 4 个下单 action 在参数校验后返回 `UNSUPPORTED_IN_BROWSER`（制造数据 URL 接口实测挂起），
   记录为平台限制（SKIP）；`open:"yes"` 仍必须先返回 `INVALID_PARAM` 且不调用任何 EDA 接口——若它变成掉线即记 FAIL。

**验收**：4 个 URL；任务状态可查；没有任何外部下单动作。

### P9 收尾

**用到**：`eda_project save_document / close_document`、`eda_pcb get_snapshot`（终检）。

1. `save_document` 分别用原理图 / PCB 的 `uuid` 保存（返回的 `target` 必须与请求文档一致）；保存后再取一次快照确认内容仍在。
2. `close_document` 用 `uuid` 关闭测试中打开的临时文档（返回的 `uuid` 必须与请求一致，保留工程本身，按用户要求处理）。
   **3.x 浏览器版**直接返回 `UNSUPPORTED_IN_BROWSER`（`closeDocument` 实测挂起 31s+ 并拖断 consumer），
   记录为平台限制（SKIP），并提示用户在 EDA 界面关页；出现挂起 / 掉线记 FAIL。
3. 生成报告（第 8 节），清理输出目录中的过程文件（报告与最终交付物保留）。

**验收**：工程保存成功；报告齐全。

## 6. 工程级验收标准（缺一不可）

| # | 标准 | 证据 |
|---|---|---|
| A1 | 网表含 `VIN` / `3V3` / `GND` / `LED_A`，每个网络 ≥2 引脚 | `get_netlist` 片段 |
| A2 | 原理图 DRC `errorCount=0` | `run_drc` 摘要 |
| A3 | PCB 位号集合与原理图一致，无重复/幽灵器件 | 两次 `get_snapshot` 对照 |
| A4 | PCB `unroutedCount=0` 且 `trackCount>0` | `get_unrouted` / 自动布线返回 |
| A5 | PCB DRC `errorCount=0` | `run_drc` 摘要 |
| A6 | GND 覆铜存在 | 快照 `counts.pours` |
| A7 | BOM / Gerber / 坐标 / STEP / PDF / 网表 六类文件非空 | 文件清单与字节数 |
| A8 | 2D 截图、3D 截图、原理图渲染图各 ≥1 张 | 文件清单 |
| A9 | 5 个下单 URL 返回，未自动打开/提交 | 返回值 |

## 7. 覆盖率要求（13 工具 / 69 action）

所有 action 都必须在上面阶段里被**真实用于推进工程**，不允许为了凑覆盖调用无意义参数。执行时逐项打勾：

| 工具 | action | 阶段 |
|---|---|---|
| eda_context | — | P0 |
| eda_project | create_project | P0 |
| eda_project | get_status / list_projects / open_project | P0 |
| eda_project | open_page | P2 |
| eda_project | save_document / close_document | P9 |
| eda_api | query / className / className+methodName / 负例 | P1、P5 |
| eda_library | list_libraries、search_devices（system / personal）、batch_search_devices、search_footprints、search_models3d | P1 |
| eda_library | create_symbol、create_footprint、create_device、bind_footprint、bind_model3d | P1 |
| eda_library | copy_entry、get_source、update_source、modify_entry、render_entry | P1 |
| eda_call | 版本查询、焊盘坐标读取、两个负例 | P0、P5 |
| eda_script | 环境探测、抛错（行号）、返回 Blob/File | P0 |
| eda_pcb | get_snapshot | P4、P6 |
| eda_pcb | import_changes、set_outline（含 replaceExisting）、get_stackup、set_layers、set_stackup | P4 |
| eda_pcb | place_component、move_components、route_tracks、start_auto_route、add_vias、add_pour、add_fill、set_designator、delete_primitives、commit_command_group | P5 |
| eda_schematic | get_snapshot、place_component、move_components、add_wires、add_net_label、add_net_flag、set_page_size、set_designator、delete_primitives、import_changes | P2、P4 |
| eda_check | get_netlist / run_drc（schematic） | P3 |
| eda_check | run_drc（pcb）/ get_unrouted | P6 |
| eda_export | export_bom / export_gerber / export_pick_place / export_step / export_pdf / export_netlist / save_file | P7 |
| eda_task | 已知 taskId / 不存在 id | P8 |
| eda_view | take_screenshot / take_screenshot_3d / render_page / zoom_to_all / zoom_to_region / zoom_to_selected | P6 |
| eda_order | order_pcb / order_smt / order_components / order_layout | P8 |

若某个 action 因版本或运行时无法执行，在报告里记 SKIP + 门槛；覆盖率不得用「调用一次空参数」来补齐。

## 8. 报告要求（必须产出）

### 8.1 输出

- 文件：`<调用者指定目录>/tool-test-report-<YYYYMMDD-HHmm>.md`，结构照抄 8.3。
- 未完成的项目不要删除，标 BLOCKED/SKIP 并写明原因。
- 失败项必须附最小复现：工具名 + 参数 JSON + 实际返回片段（≤500 字符）。

### 8.2 必填内容

1. 环境（EDA 版本、runtime、扩展版本、桥接版本与端口）；
2. **工程交付摘要**：板框尺寸、层数、器件表、网络表、DRC/未布线结果、输出文件清单；
3. 阶段结果 P0–P9：PASS/FAIL + 一句话证据；
4. 覆盖率矩阵：69 个 action 的使用情况与阶段；
5. 失败明细与 8 条重点断言（第 9 节）；
6. 版本门槛清单；
7. 结论：工具是否可交付、阻塞项、建议。

### 8.3 报告模板（照抄填写）

```markdown
# MCP 工具验收报告：电源指示灯板从 0 到 1

## 0. 基本信息

| 项 | 值 |
|---|---|
| 执行人（Agent / 模型） | |
| 执行时间 | |
| 扩展版本 | |
| 桥接版本 / 端口 | |
| EDA 版本（eda_context.edaVersion） | |
| 运行环境（desktop / browser） | |
| 测试工程 | Gateway-Test-PSU |
| 报告结论 | 通过 / 有条件通过 / 不通过 |

## 1. 工程交付摘要

| 项 | 结果 |
|---|---|
| 板框 | 32×22 mm（由 30×20 重画） |
| 层数 / 板厚 | 2 层 / 1.6 mm |
| 器件数 | |
| 网络 | VIN / 3V3 / GND / LED_A |
| 原理图 DRC | errorCount= / warningCount= |
| PCB DRC | errorCount= / warningCount= |
| 未布线 | unroutedCount= |
| 覆铜 | pours= |
| 导出文件 | BOM / Gerber / 坐标 / STEP / PDF / 网表（附路径与字节数） |
| 截图 | 2D / 3D / 原理图渲染（附路径） |

### 器件表

| 位号 | 型号 | 来源（系统库/个人库/自建） | uuid | 封装 |
|---|---|---|---|---|
| | | | | |

### 网络表

| 网络 | 引脚数 | 关键连接 |
|---|---|---|
| | | |

## 2. 阶段结果

| 阶段 | 结论 | 证据 |
|---|---|---|
| P0 环境确认 | | |
| P1 选型建库 | | |
| P2 原理图设计 | | |
| P3 原理图校验 | | |
| P4 转 PCB / 板框 / 叠层 | | |
| P5 布局布线覆铜 | | |
| P6 设计校验与可视化 | | |
| P7 制造输出 | | |
| P8 下单与任务回查 | | |
| P9 收尾 | | |

## 3. 覆盖率矩阵（69 action）

| 工具 | action | 阶段 | 结论 | 证据 |
|---|---|---|---|---|
| eda_pcb | start_auto_route | P5 | | trackCount= |

> 逐行填满；SKIP 必须写门槛，FAIL 必须指向第 4 节编号。

## 4. 失败明细

### F-01 <工具 / 动作>

- 期望：
- 实际：
- 复现调用：
  ```json
  { "tool": "eda_pcb", "args": { } }
  ```
- 初步定位：
- 严重级别：P0 / P1 / P2

## 5. 重点断言（第 9 节）

| # | 断言 | 结论 | 证据 |
|---|---|---|---|
| 1 | 系统库 search_devices 返回真实器件 | | |
| 2 | personal / footprints 结构一致 | | |
| 3 | start_auto_route 默认 optimization 1，0 导线有告警 | | |
| 4 | 命令组无遗留，恢复返回 recoveredGroup | | |
| 5 | set_outline 返回 deletedIds | | |
| 6 | 组件带 primitiveId | | |
| 7 | import_changes 重复位号告警 | | |
| 8 | eda_script 报错带行号 | | |
| 9 | 原理图布局：器件互不重叠、导线不压器件、网络标识符不压器件 / 标签、整体可读 | | |

## 6. 版本门槛清单

| 工具 / 动作 | 要求版本或运行时 | 实际环境 | 结论 |
|---|---|---|---|
| | | | |

## 7. 清理确认

- [ ] 工程已保存
- [ ] 临时文档已关闭
- [ ] 过程文件已清理（报告与交付物保留）
- [ ] 个人库测试条目已按用户要求处理

## 8. 结论与建议

- 工具是否可交付：
- 阻塞项：
- 建议修复顺序：
```

## 9. 重点断言（必须单独成组记录）

1. `search_devices(query:"BZ", scope:"system", limit:10)` 返回 ≥1 条，`uuid` / `name` / `supplierId` 非空。
2. `search_devices(scope:"personal")` 与 `search_footprints(scope:"system", query:"0603")` 结构一致。
3. `start_auto_route` 不传参数时按 `optimization 1` 执行；0 导线必须带 `AUTO_ROUTE_NO_TRACKS`，不得静默成功。
4. 连续两次 PCB 写操作不得出现 `CONFLICT ... apigroup`；若出现遗留命令组，下一次写操作应返回 `recoveredGroup`。
5. `set_outline(replaceExisting:true)` 的 `deletedIds` 与替换前的 `outlineIds` 一致。
6. `get_snapshot.components[*].primitiveId` 非空，且能直接用于 `delete_primitives`。
7. `import_changes` 遇到重复/幽灵位号时给出告警。
8. `eda_script` 抛错返回 `SCRIPT_ERROR` 且带脚本行号。
9. 原理图布局（P2）：器件之间不重叠，导线不压器件，网络标识符不压器件 / 标签，整体按信号流向对齐、美观可读。

## 10. 只用手工界面才能完成的操作

如果遇到工具确实做不到的步骤（例如创建工程本身、放置 EDA 内置的特殊对象），按以下方式处理：

1. 优先寻找工具内的替代做法（库器件、`eda_script` 兜底）；
2. 仍做不到时，记录为工具的**能力缺口**（FAIL 或 SKIP 并在报告里写明需要什么接口），
   再请用户手工补这一步，并注明「人工介入」；
3. 不得因为人工介入就把相关工具标成 PASS。

## 11. 清理

1. 保存并关闭测试文档；
2. 测试工程默认保留供用户复查；用户要求删除时再删；
3. 删除过程文件与中间截图（报告与最终交付物保留）。

## 12. 禁止事项

- 禁止在用户正式工程上做写操作；当前不是测试工程就先问用户。
- 禁止修改/删除系统库条目。
- 禁止自动提交下单（`eda_order` 只取 URL）。
- 写操作失败或超时后禁止盲目重试：先 `eda_task` 查任务状态，避免重复导入、重复铺铜。
- 禁止把 `ok:true` 当通过——必须校验字段与工程产物。
- 禁止修改扩展、桥接服务的文件或配置，禁止自行重启/重装服务。

## 附录 A：连接自查

1. `tools/list` 能看到 13 个 `eda_*` 工具；看不到说明 MCP 没接上，找用户。
2. 调 `eda_context`：返回版本与 runtime → 已连通；`EDA_NOT_CONNECTED` → 按第 2 节让用户检查。
3. stdio 接入时桥接进程可能由 MCP 客户端自动拉起；`EDA_NOT_CONNECTED` 只说明 **EDA 扩展**没连上，
   与 MCP 进程是否运行是两件事。

## 附录 B：术语

| 术语 | 含义 |
|---|---|
| runtime=desktop | 桌面客户端，可用 `sys_*` 系统接口（文件读写等） |
| runtime=browser | 浏览器版，无系统级接口；文件以 base64 / blobs 返回，由 Agent 自己写盘 |
| `tabId` | 编辑器文档页标识，`eda_project open_page` / `get_status` 返回 |
| `primitiveId` | 图元唯一 id，删除/移动时用来精确定位 |
| blobs | 结果超过 256KB 时桥接把完整 JSON 写入本地文件，工具返回 `path` 供读取 |
| command group | PCB 批量写操作的命令组；未提交的组会阻塞后续写入，可用 `commit_command_group` 处理 |
