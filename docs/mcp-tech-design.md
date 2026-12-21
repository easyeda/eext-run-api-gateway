# Run API Gateway MCP 技术方案

> 本文描述 Run API Gateway 的 MCP 工具技术方案：当前实现的事实文档（工具、入参出参、内部 API 组合、v3.2 降级路径、回归清单）。
> 作为后续开发的指导依据；修改工具行为前先更新本文，实现与本文冲突时以本文为准。

## 1. 工具总览

共 13 个工具：

| 工具 | 功能点 |
|---|---|
| `eda_context` | 一次返回：`runtime`（desktop/browser）、EDA 版本、`isClient`/`isWeb`、`privateEdition`/`edition`、`mode`、`capabilities`（systemApi/saveFile）、画布 `selection`、环境 `note`；无参数 |
| `eda_project` | `get_status`（当前工程 / 已打开文档与激活 tabId / 图页列表 / Board 关联）、`list_projects`（多团队工程列表，`limit` 默认 200、单次上限 200，更多用 `offset` 分页，返回 `offset` / `limit` / `total` / `hasMore` / `nextOffset`；只读本页工程属性、深 offset 不扫前缀，15s 预算截断后照 `nextOffset` 继续；每 10 项让出一次事件循环；单工程读取失败只告警继续）、`create_project`（从 0 建工程，创建后先读文档列表，复用自带的 Board / 原理图 / PCB / 面板，没有文档时才建 Board；**无个人工程空间的私有部署需传 `teamUuid`**）、`open_project`（按名称 / UUID）、`open_page`（优先按 `uuid`，再按名称开图页）、`save_document` / `close_document`（可按 `uuid` 指定文档，内置 persist 等待） |
| `eda_api` | `query` 关键字检索（桥接侧应答）、命名空间总览、类方法列表、方法签名 / 参数 / 枚举 / 示例 |
| `eda_library` | `list_libraries`（可用库列表）、`search_devices`（器件，scope：system / personal / all-user / library / project，支持 lcsc）、`batch_search_devices`（多关键词一次查，按词分组返回 total / offset 分页，v4.1.103+）、`search_footprints`（封装搜索）、`search_models3d`（3D 模型搜索）、`bind_footprint`、`bind_model3d`（器件 / 封装）、`copy_entry`（复制到工程库等可写库；浏览器版 `lib_*.copy` 阻塞渲染器并拖断连接，直接返回 `UNSUPPORTED_IN_BROWSER`，`allowUnstable: true` 可强行尝试；3.x 浏览器版 `create_*` 仅建空骨架且 `get_source` / `update_source` 不可用，只能直接放置系统器件或到桌面客户端复制）、`create_device / create_footprint / create_symbol`（骨架 + 符号 / 封装几何：标准封装走向导、异形走文档源码，贴图工作流；3.x 浏览器版向导路径在创建骨架前直接 `UNSUPPORTED_IN_BROWSER`——r8 实测 openInEditor 阻塞渲染线程、向导返回 false 仅建骨架，r9 发现门禁若在 create 之后会留下空骨架，故前移；工程库上 `lib_*.create` 返回空，骨架用个人库）、`get_source / update_source`（读回 / 写回库条目文档源码；3.x 浏览器版两者均在调用前直接拒绝——`getDocumentSource` / `updateDocumentSource` 阻塞渲染线程，且后者对非法源码也返回 true 无法回读校验）、`modify_entry`（名称 / 描述 / 参数等属性级）、`render_entry`（符号 / 封装渲染图，`getRenderImage`） |
| `eda_call` | 单次 `eda.<className>.<method>(...args)`；`intent` 审计；`toPlain` 规范化；超 256KB 走 blobs 文件 |
| `eda_script` | 异步函数体兜底（注入 `eda`）；多步编排 / 条件分支 / 几何计算；`__blob` 摘要；超时 120s；抛错返回 `SCRIPT_ERROR` 并带脚本行号 |
| `eda_pcb` | `get_snapshot`（组件平铺 `getState_*`，带 `primitiveId` / `outlineIds` / `counts`）、`set_outline`（板框支持闭合 polyline 与板框层独立 line 两种形态；返回 `createdAs` / `deletedIds` / `outlineIds`，无新板框时报 `OUTLINE_FAILED`）、`add_pour`（动态铜）、`add_fill`（静态铜）、`get_stackup`、`set_layers`、`set_stackup`、`place_component`（放置库器件，pcb）、`move_components`（自动重建覆铜）、`route_tracks`（逐段 `pcb_PrimitiveLine.create`，返回 `primitiveIds`）、`start_auto_route`（默认 `optimization: 1`；0 导线自动重试一次）、`add_vias`、`set_designator`（位号文字位置 / 旋转）、`delete_primitives`（按图元所属类删除并回读校验，返回 `notFound`，自动重建覆铜）、`import_changes`（原理图 → PCB，重复位号告警）、`commit_command_group`（提交遗留命令组） |
| `eda_schematic` | `get_snapshot`（含引脚）、`place_component`（放置库器件：Source add 自动解析 projectId / schematicName / pageName 并从库解析器件名，可传 `name` / `rotation` / `mirror` / `subPartName`；Source 失败降级画布 `sch_PrimitiveComponent.create`；3.x 浏览器版跳过 Source、直接画布放置并带 warning）、`move_components`、`add_wires`（Source add，端点不吸附，未连上网络的线返回 `net: null` + warning；3.x 浏览器版跳过 Source、走画布 `sch_PrimitiveWire.create`，单次最多 4 段——超出在写入前报 INVALID_PARAM，17 段单批实测阻塞渲染器掉线约 50s 且部分落盘）、`add_net_label`、`add_net_flag`、`set_page_size`（A3 / A4）、`set_designator`（改名 + 位号文字 x / y / rotation；移动后回读校验，3.x 浏览器版 modify 的 y 与回读符号相反时自动取反重写并带 warning，4.1.128 桌面版实测不反转）、`delete_primitives`、`import_changes`（PCB → 原理图；3.x 浏览器版 `sch_Document.importChanges` 弹出确认框后不返回，调用前直接 `UNSUPPORTED_IN_BROWSER`） |
| `eda_check` | `get_netlist`（原始网表；`expect` 原样回传由 Agent 核对）、`run_drc`（schematic / pcb，结构化 violations）、`get_unrouted`（`getRatlines` 分页读全，`unroutedCount` / `truncated`；3.x 浏览器版直接 `UNSUPPORTED_IN_BROWSER`——r8 实测飞线计算接口挂死 runtime 约 5 分钟） |
| `eda_export` | 预设 `export_bom` / `export_gerber` / `export_pick_place` / `export_step` / `export_pdf` / `export_netlist`（`export_bom` / `export_pick_place` 的 `format` 只能是 csv / xlsx；`export_netlist` 的 `format` = 网表类型，作 `getNetlistFile` 第二参数；非法 format 直接 `INVALID_PARAM`，浏览器版会拖断连接）+ `save_file`（任意返回文件接口落盘，类名大小写不敏感）；`overwrite`；浏览器版返回 base64 / blobs path |
| `eda_task` | `taskId` 查任务状态（queued / dispatched / claimed / running / ok / error / rejected / timeout / unknown / expired）；响应丢失 / `TASK_TIMEOUT` 后取回迟到结果 |
| `eda_view` | `take_screenshot`（2D）、`take_screenshot_3d`（v4.1.112+；3.x 浏览器版直接 `UNSUPPORTED_IN_BROWSER`——3.2.217 实测 3D 预览把 runtime 打挂）、`render_page`（原理图渲染图 png / svg，v4.1.83+；renderRegion 与区域自动拟合都读当前激活图页，工具先打开目标页再渲染，仍报未激活时再重试一次；3.x 浏览器版直接 `UNSUPPORTED_IN_BROWSER`——r7 实测 renderRegion 把 runtime 打挂）、`zoom_to_all`、`zoom_to_region`（x1→left、x2→right、y1→top、y2→bottom，tabId 最后，3.2 与 4.1 签名一致；归一化为 left<right、top>bottom，PCB Y 轴向上，3.2.217 实测 top<bottom 不生效）、`zoom_to_selected` |
| `eda_order` | `order_pcb` / `order_smt` / `order_components` / `order_layout`（原理图经 Board 关联）下单 URL；默认只回 URL 不打开；`open` / `confirm` |

表格顺序即 §3 章节顺序：环境入口 → 工程域 → API 查询 → 库 → 底层三件套 → PCB / 原理图 → 检查 / 导出 → 任务状态 → 视图 → 下单。

## 2. 通用约定

### 2.1 版本

- 所有新工具先读 `eda_context.eda.version`。
- 执行前用 `eda_api` 确认当前版本存在对应类 / 方法。
- 不存在时返回 `UNSUPPORTED_IN_VERSION`，不要静默降级成另一个行为。
- `v3.2.x` 与 `v4.1.x` 差异见 `AGENT-SKILL.md` 版本表；**每个工具 / action 的主通道 API 与 v3.2 降级路径见 §6 矩阵**，实现按矩阵编码，运行时探测优先于版本号判断。

### 2.2 坐标与单位

- PCB：mil，Y 向上，旋转逆时针为正，层 `1` 顶层、`11` 板框。
- 原理图：10mil，原点图页左下，Y 向上。
- 手工布局 / 走线：坐标必须由 Agent 显式传入，工具不猜、不做自动布局。
- 自动布线：4.1+ 调用 `startAutoRouting` 作业模型，3.x 调用 `autoRouting`（按编辑器主版本双实现，见 §2.8 / §3.7），默认 `optimization: 1`；部分版本 `ULTRA_FAST`（`optimization: 2`）会静默产出 0 条导线，工具在 completed 且 0 导线时自动用 1 重试一次（见 §3.7）。

### 2.3 返回格式

统一结构（顶层平铺，不包 `data`；各工具 action 专属字段直接放顶层）：

```json
{
  "ok": true,
  "action": "...",
  "warnings": []
}
```

失败：

```json
{
  "ok": false,
  "action": "...",
  "error": { "code": "...", "message": "..." }
}
```

- 各章节示例从简可能省略 `action` / `warnings`，实现统一返回；`error` 仅 `ok:false` 时存在。
- 失败时可附条件性字段：`applied` / `partial` / `rolledBack`（仅批量部分应用或回滚时出现，语义见 §2.4）。

`ok` 语义：

- `ok:false` 只表示**工具执行失败**（参数非法、API 不存在、超时、目标文档未激活等），必须带 `error`；实现层不得把「检查不通过」抛成执行失败。
- 「执行成功但检查不通过」用独立字段表达：DRC 为 `ok:true, passed:false`；函数不在工具侧做网表文本解析——`get_netlist` 传 `expect` 时原样返回网表并把 `match` 置 `null`（附 warning，由 Agent 自行核对）；下单条件未满足为 `ok:true, eligible:false`。
- 信封级 `warnings` 是字符串数组（工具级提示）；业务计数用 `errorCount` / `warningCount` 等独立命名，避免与信封字段同形。

### 2.4 原子性

- PCB 写操作优先使用 `pcb_Document.beginCommandGroup` / `commitCommandGroup` / `rollbackCommandGroup`（v4.1.93+）。
- 3.2 没有 commandGroup，按顺序执行并返回 `partial: true` 与 `applied` 列表。
- 原理图 Source API 不支持 commandGroup；语义动作覆盖不到的顺序批量用 `eda_script`（try / catch + commandGroup）逐步返回结果。

### 2.5 目标文档

- 所有写 / 检查动作默认作用于**当前激活文档**（当前图页 / 当前 PCB）。
- 目标未激活时返回 `DOC_NOT_ACTIVE`，提示先 `eda_project open_page`；工具不自动切换文档，避免改错对象（例外：`eda_pcb import_changes` 可传 `pcbUuid` / `pcbName`、`eda_schematic import_changes` 可传 `pageUuid` / `pageName`、`order_layout` 会按 Board 关联打开 PCB、`eda_view` 截图按 `tabId` 定位）。
- 除两个 `import_changes` 的目标参数与 `eda_view` 截图的 `tabId` 外，动作不提供文档定位参数；要操作其它图页由 Agent 先显式打开。

### 2.6 工具命名

- 统一「`eda_` + 单个词」；查询任务的工具叫 `eda_task`（参数 `taskId`，实体名词对齐，比 `eda_task_status` / `eda_status` 都贴切）
- `eda_schematic` 不缩成 `eda_sch`——与 `eda_pcb` 保持对称，Agent 靠这对命名理解「同一套动作、两种文档」
- `eda_context` 的完整设计见 §3.1

### 2.7 多运行时与任务分发

- 每个打开了本扩展的 EDA 页面 / 窗口都是一个独立运行时（`runtime-*`）；桥接的 `consumers()` 只统计 30s 内轮询过任务的客户端，`pump()` 把新任务派给**最近轮询时间最早**的那个——即多个运行时在线时任务会在它们之间轮转（多窗口/多工程并行时是有意的负载分摊）。
- 同一页面刷新 / 重装扩展后，旧运行时可能仍在线继续跑**旧代码**，于是同一工具在不同调用上表现不一致（实测：6 轮验收里约一半调用由上一版扩展执行）。
- 排查方法：`GET /v1/status` 看 `clients[]`，确认只有当前页面一个在线运行时；验收测试开始前必须先确认。这不是桥接缺陷，不建议改成「只认最新运行时」——正常场景下多窗口并行是合法用法。

### 2.8 3.x 浏览器版挂死接口（调用前拒绝，不做超时）

3.2.217 私有部署浏览器版实测：部分接口一进入就阻塞渲染线程，`setTimeout` / 心跳全部停摆 → 桥接 30s 后判定离线、
任务记 `TASK_UNKNOWN`，浏览器版又无法 abort，页面刷新前运行时一直卡住。**超时护栏（`withTimeout` / `settleWithin` /
执行器 deadline）对这类阻塞一律无效**，唯一正确的做法是调用前识别并拒绝。

- 判定：`legacyBrowserUnstable()`（编辑器主版本 < 4 且非桌面客户端，[tool-kit.ts](../src/core/tool-kit.ts)）；
  工具用 `rejectOnLegacyBrowser()` 抛 `UNSUPPORTED_IN_BROWSER`，消息里说明实测版本、耗时与替代路径。
- 已确认挂死（3.2.217 实测）：
  `lib_*.getDocumentSource`、打开库条目编辑页、`sch_SourcePrimitiveComponent.add`、`sch_SourcePrimitiveWire.add`、
  `sch_PrimitiveAttribute.createNetLabel`（存在但 Promise 永不 resolve，实测白等 119s 到 `TOOL_TIMEOUT`）、
  `sch_Drc.check`、`pcb_Drc.check`、`pcb_Layer.getStackup`、`pcb_Layer.setTheNumberOfCopperLayers`、
  `pcb_Layer.overwriteCurrentPhysicalStackingConfiguration`、
  `pcb_Document.beginCommandGroup`（r10 实测挂起 >100s 拖死 runtime；**r10/r11 定位到此前 move / 删除挂死的根因是 commandGroup 包装，而不是图元写接口本身**）、
  `pcb_PrimitivePour.rebuildAllCopperRegions`（r10 实测 >40s 阻塞渲染线程）、
  `pcb_Document.startAutoRouting`（v4.1.79+ 作业模型；r11 实测 3.2.217 调用 >30s 无响应、心跳停止、`consumer` 消失，`cancelAutoJob` 未走到）、
  `pcb_Document.clearRouting`（r12 实测阻塞 >58s）、
  `pcb_ManufactureData.get*OrderUrl`、`dmt_EditorControl.closeDocument`。
  **结论（r11/r12）**：3.x 浏览器版上图元写操作本身可用——`pcb_PrimitiveLine.create/delete`、`pcb_PrimitivePolyline.create/delete`、
  `pcb_PrimitiveVia.create`、`pcb_PrimitiveComponent.modify/create`、`pcb_PrimitiveAttribute.modify` 实测各约 0.7–2.4s。
  因此：`withCommandGroup()` 在 3.x 浏览器版跳过 `beginCommandGroup`，顺序执行并返回 `grouped:false`；
  `rebuildCopper()` 跳过 `rebuildAllCopperRegions` 并带 warning；PCB 写动作（set_outline 含 replaceExisting、
  move_components、route_tracks、add_vias、place_component、set_designator、delete_primitives、add_pour、add_fill）
  不再整体拒绝，仅 `commit_command_group` 与层接口 `get_stackup` / `set_layers` / `set_stackup` 保留调用前拒绝（`rejectOnLegacyBrowser` / `rejectPcbWrite`）。
  **自动布线双实现（r12 实测）**：3.x 用 `pcb_Document.autoRouting`（v3.2.150+）：触发后布线在后台完成，
  有实际布线时调用本身快速返回 `RPC Call autoRouting Timed Out`（约 0.5s 后导线已落盘），
  工具按导线 / 过孔数量连续 3s 稳定判定完成；`optimization 2`（ULTRA_FAST）仅 4.1+ 作业模型支持（3.x 传会 `INVALID_PARAM`），
  3.x 降级为 1 并带 warning；`clearFirst` 在 3.x 直接删除导线 / 过孔图元（不调 `clearRouting`）。4.1+ 仍走 `startAutoRouting` 作业模型。
  r7 实测 `eda_view take_screenshot_3d`（`dmt_EditorControl.openPcb3DPreview` / 3D 预览）在 3.2 浏览器版返回 `TASK_UNKNOWN`
  且之后 runtime 不再认领任务（心跳仍在），刷新页面才恢复；`take_screenshot_3d` 与 `render_page`（`sch_Document.renderRegion`，r7 同样 `TASK_UNKNOWN`）因此调用前拒绝（`rejectOnLegacyBrowser`），2D 截图与 `zoom_to_selected` 正常。
  r8 实测 `eda_check get_unrouted`（`pcb_Document.getCalculatingRatlineStatus` / `startCalculatingRatline` / `getRatlines`）
  挂死 runtime 约 5 分钟后自行恢复，同样在调用前拒绝。
- 仍可用：`sch_PrimitiveComponent.create(device, x, y)`（放置）、`sch_PrimitiveWire.create(line, net)`；同网络导线会并入已有
  primitive，画布图元计数不变不代表没写入（3.2 r4 实测网表已新增引脚），工具此时只给 warning + `verified:false`，不报 `WIRE_FAILED`
  ——**导线必须按线段格式** `[[x1,y1,x2,y2], …]`，点对数组会抛 `create failed!`；画布写入异步生效，回读要等约 0.5s。
  工具在这两条通道上按执行前后图元数量判定真实写入（画布接口会返回伪对象）。
  原理图侧 `add_net_flag`、`move_components`、`set_designator`、`delete_primitives`、`set_page_size` 在 3.2 r6 实测可用。
- 其余尚未测量的接口一旦在真机验收中出现挂起，按同一约定加入清单，不要只加超时。

### 2.9 传输层与 WebSocket 回退

- Agent ↔ 桥接：MCP Streamable HTTP（`POST /mcp` + Bearer 令牌）或 `--mcp-stdio` 转发，不因扩展传输方式变化。
- 扩展 ↔ 桥接：默认走 `sys_ClientUrl.request` HTTP；在 JLCONE 等内嵌 Chromium 中，公网页面（`https://pro.easyeda.com`）到 `127.0.0.1` 的 fetch/XHR 会被 PNA/CORS 拦截（`Request had no target IP address space`），扩展检测到 HTTP 不通后改用桥接的 `ws://127.0.0.1:<port>/ws` RPC 通道；WS 成功后记住 `wsBase`，后续健康检查、配对、心跳、任务长轮询都只走 WS，不再发起 HTTP。
- 桥接 WS 端点复用同一套 `handleRequest` 路由、Bearer 令牌、Host/Origin 校验与 autoPair；以 WebSocket 握手 Origin 为准，忽略消息内自报的 origin；支持并发请求与 20s 长轮询。
- 扩展入口在 `with (sandbox)` 中执行，取 WebSocket 构造器时依次尝试作用域标识符、`window`、`globalThis` 与 `new Function("return this")()`，并避免依赖 `URL` 构造器。

## 3. 工具设计

### 3.1 `eda_context`

**目的**：运行环境与画布状态的唯一入口；所有任务的第一个调用，无参数、一次返回。

| 字段 | 内容 |
|---|---|
| `runtime` | `desktop` / `browser`（桌面客户端 / 浏览器版） |
| `eda.version` | EDA 版本号，版本门禁依据 |
| `eda.isClient` / `eda.isWeb` | 桌面客户端 / 浏览器标志 |
| `eda.privateEdition` / `eda.edition` | 私有化部署标志；发行版 `jlc` / `easyeda` / `unknown` |
| `eda.mode` | 在线 / 半离线 / 离线 |
| `eda.capabilities` | `systemApi` / `saveFile` 等运行时探测能力 |
| `selection` | 当前选中对象（primitiveId / 类型 / 位号） |
| `note` | 环境提示（浏览器版能力差异等） |

- 工程 / 文档 / 图页 / Board 归 `eda_project` 的 `get_status` 动作（见 §3.2）——工程 / 文档 / 图页 / Board 是工程域，不是环境域
- 板框范围摘要不单独放：`eda_pcb` 的 `get_snapshot` 已返回板框点集与范围
- 为版本门禁与浏览器版能力判断提供依据；不含任务状态（归 `eda_task`）、不含 API 文档（归 `eda_api`）、不含工程结构（归 `eda_project`）

### 3.2 `eda_project`

**目的**：解决工程、团队、图页查找与打开；替代多步 `dmt_*` 调用。

```json
{ "action": "get_status" }
{ "action": "list_projects", "scope": "all" }
{ "action": "create_project", "name": "Gateway-Test-20261216", "projectName": "gateway-test", "description": "电源指示灯板", "fileFormat": "eprj3", "withBoard": true }
{ "action": "open_project", "name": "MyBoard" }
{ "action": "open_page", "project": "MyBoard", "page": "Main" }
{ "action": "save_document", "uuid": "..." }
{ "action": "close_document", "uuid": "..." }
```

内部：

- `get_status`：当前工程（名称 / UUID / 团队）、已打开文档与激活 tabId、图页列表（uuid / 名称）、Board 关联（原理图 ↔ PCB）。**不依赖活动文档**：始终尝试 `dmt_Project.getCurrentProjectInfo()`（3.2 浏览器版刚打开工程时可能没有活动文档但仍可读；读不到时再用活动文档的 `parentProjectUuid` 回读 `getProjectInfo`）。没有活动文档但工程可读时，`documents` 用工程文档列表补全为 `active: false` 并给 warning；没有活动文档也没有工程时也给出 warning——**绝不返回 `ok:true` 且 `project:null` / `documents:[]` 而不提示**
- `list_projects`：`dmt_Team.getAllTeamsInfo()` → 每个 `team.uuid` 调 `getAllProjectsUuid(team.uuid)`（只取 uuid 列表，快）→ **只对本页 `offset..offset+limit` 的工程调 `getProjectInfo`**，不再从 0 扫到 offset（浏览器版逐条读 449 个工程要 60–90 秒，渲染器被占住超过桥接离线阈值会直接丢任务：实测 `offset:150` 报 `TASK_UNKNOWN` 并断连 20 秒）；`limit` 单次最大 200，按 15s 时间预算截断并返回 `nextOffset`（照它继续翻页，不要重试同一页），`total` 为范围内工程总数；每 10 项 `sleep` 20ms 让出事件循环，工程属性有 2 分钟缓存
- `create_project`：
  - `dmt_Project.createProject(friendlyName, projectName?, teamUuid?, folderUuid?, description?, collaborationMode?, fileFormat?)` → 工程 uuid；`fileFormat` 只接受枚举值 `eprj3` / `eprj2`（不是成员名），其他值返回 `INVALID_PARAM`；**按 EDA 内置 API 文档（4.1.128 半离线实测：传 `eprj2` 生成 `.eprj2` 文件），`fileFormat` 仅在客户端半离线 / 全离线模式下生效**，在线模式与浏览器版工程存云端、格式由服务端决定，此时工具丢弃 `fileFormat`、不传给 `createProject`，并附 warning（不报错，工程照常创建）；API 不存在时 `UNSUPPORTED_IN_VERSION`，创建失败 / 无 uuid 返回 `PROJECT_CREATE_FAILED`
  - 工程树异步刷新，先 `waitForReady()`（v4.1.79+，缺失时回读轮询；**上限 8s**，3.2 浏览器版存在但可能永不 resolve，超时给 warning 转入回读）再回读 `getProjectInfo(uuid)`（15s）；`createProject` 不保证自动激活，未激活时 `openProject(uuid)`（30s 超时）切过去；`createProject` 本身 60s 未返回报 `PROJECT_CREATE_TIMEOUT`（工程可能已在服务端创建，先查 `list_projects` 再决定是否重试）
  - **新建工程后先读文档列表**（`dmt_Board.getAllBoardsInfo` / `dmt_Schematic.getAllSchematicsInfo` / `dmt_Pcb.getAllPcbsInfo` / `dmt_Panel.getAllPanelsInfo` / `dmt_Schematic.getAllSchematicPagesInfo`，最多轮询 12s 等异步刷新）：在线 / 浏览器版新建工程**默认就带一块 Board + 原理图 + PCB + 面板**，此时直接复用 `board.schematic` / `board.pcb`（及其图页），**不再调用 `createBoard`**，避免重复建板子 / 原理图 / PCB
  - `withBoard` 默认 `true`：仅当文档列表里没有任何板子 / 原理图 / PCB 时（部分离线客户端新建空工程），才 `dmt_Board.createBoard()` 自动带一对关联原理图 / PCB；随后按 `parentBoardName` 解析 `schematicUuid` / `pcbUuid`，按 `parentSchematicUuid` 解析 `pageUuid`；原理图没有图页时用 `dmt_Schematic.createSchematicPage(schematicUuid)` 补一个，保证后续画图有落点
- `open_project`：按名称 / UUID 匹配 `dmt_Project.openProject`；`waitForReady` 限时 8s，回读 `getCurrentProjectInfo` 轮询 30s（每步探测 15s 超时）
- `open_page`：`getAllSchematicPagesInfo()` / `getAllPcbsInfo()` 按名称取图页 UUID，再 `openDocument`（30s 超时）；`waitForDocumentReady` **限时 8s**——3.2 浏览器版该方法存在但可能永不 resolve（页实际已激活），超时返回 `ready:false` + warning，不再卡死任务循环
- `save_document`：不传 `uuid` 保存当前激活文档（`sch_Document.save()` / `pcb_Document.save()`）；传 `uuid` 时先把该图页 / PCB 打开并激活（图页 uuid 或原理图 uuid 均可，原理图取第一张图页），再按类型保存
- `close_document`：不传 `uuid` 关闭当前激活文档；传 `uuid` 时先用 `openDocument(uuid)` 拿到 tabId 再 `closeDocument(tabId)`（关闭作用在标签页，不是激活文档）

返回（`status`）：

```json
{
  "project": { "name": "MyBoard", "uuid": "...", "team": "个人" },
  "documents": [{ "type": "pcb", "name": "MyBoard", "tabId": "...", "active": true }],
  "pages": [{ "type": "sch", "name": "Main", "uuid": "..." }],
  "board": { "name": "Board1", "schematicUuid": "...", "pcbUuid": "..." }
}
```

返回（`list`）：

```json
{
  "projects": [
    { "name": "MyBoard", "uuid": "...", "team": "个人", "friendlyName": "..." }
  ]
}
```

返回（`create`）：

```json
{
  "created": true,
  "project": { "uuid": "...", "name": "gateway-test", "friendlyName": "Gateway-Test-20261216", "team": "个人" },
  "board": { "name": "Board1", "schematicUuid": "...", "pcbUuid": "...", "pageUuid": "..." },
  "createdBoard": false,
  "documents": { "boards": [{ "name": "Board1", "schematicUuid": "...", "pcbUuid": "..." }], "schematics": [{ "name": "Schematic1", "uuid": "...", "pageCount": 1, "parentBoardName": "Board1" }], "pcbs": [{ "name": "PCB1", "uuid": "...", "parentBoardName": "Board1" }], "panels": [{ "name": "Panel1", "uuid": "..." }], "pages": [{ "name": "P1", "uuid": "...", "parentSchematicUuid": "..." }] }
}
```

`createdBoard` 表示本次是否真的新建了 Board（`false` = 复用了新工程自带的文档）；`documents` 是创建后读到的工程文档快照。`board` 在 `withBoard: false` 或工程里没有任何可用文档（且版本不支持 `createBoard`）时为 `null`（后者附 warning）；工程树尚未刷新完成时 `project` / `board` 字段可能为空并附「稍后重试 get_status」warning，不算失败。

边界：

- `list` 默认只返回当前团队 + 个人；`scope: "all"` 遍历所有团队。
- 名称重复时返回候选列表，让 Agent 选择，不自动猜。
- `create_project` 的 `fileFormat` 只对半离线 / 全离线客户端生效；在线模式与浏览器版工程存云端、格式由服务端决定，传了也不生效——工具忽略该参数并附 warning。离线模式下即使返回了工程 uuid 也不代表指定格式已落地，需核对生成文件扩展名（API 文档原话）。
- `create_project` 的 `name`（friendlyName）必须唯一；重名 / 离线 / 只读时 `createProject` 返回空 uuid，工具报 `PROJECT_CREATE_FAILED`，不重试也不改去打开同名工程。
- **无个人工程空间的部署**（3.2.217 私有部署实测：`getAllTeamsInfo` 只有团队、没有个人）`createProject` 必须显式传 `teamUuid`，否则返回空 uuid；工具支持 `teamUuid` 入参，未传且失败时把可用团队（名称 + UUID，最多 8 个）写进错误消息，由调用方决定在哪个团队建工程，不自动代选（3.2 验收 F-01）。
- 3.2 浏览器版 `openProject` / `createProject` 后切工程可能阻塞渲染器超过桥接超时（实测约 55s 后 `TASK_UNKNOWN`），任务可能实际成功：先 `eda_task` 查迟到结果，不要盲目重开（3.2 验收 F-06，平台限制）。
- 在线 / 浏览器版新建工程默认自带 Board + 原理图 + PCB + 面板，工具创建后先读文档列表并复用，**不会重复创建**；`withBoard: true` 只在工程没有任何板子 / 原理图 / PCB 时才调用 `dmt_Board.createBoard`（版本缺失时只给 warning，不静默伪造文档）。
- 复用已有文档时，若 Board 的原理图 / PCB 还没解析出来（工程树异步刷新），工具会附 warning 并返回已找到的部分，不会为了补齐再建一套文档；原理图缺图页时才补一个图页。


### 3.3 `eda_api`

**目的**：API 文档唯一查询入口：关键字 → 命名空间 → 类 → 方法渐进查询；版本门禁的数据来源。

四种模式（按参数区分，互斥）：

| 调用 | 返回 |
|---|---|
| `eda_api({ query: 'pour' })` | 关键字命中类 / 方法列表 |
| `eda_api({})` / `eda_api({ namespace })` | 命名空间总览 |
| `eda_api({ className })` | 类方法列表 |
| `eda_api({ className, methodName })` | 方法签名 / 参数 / 是否异步 / 枚举 / 示例 |

- `query` 模式由**桥接侧** `searchDocs` 直接应答（不进任务队列；无索引快照时返回提示 note），返回项字段为 `className`，可直接接 `eda_api({ className })` 深查
- 其余模式转发扩展执行；索引三级来源（扩展数据库 > 服务快照 > 内置索引）见 AGENTS.md
- 类名用 API 类名（如 `LIB_Device`）；运行时调用用小写路径（`lib_Device`）
- READ_ONLY


### 3.4 `eda_library`

**目的**：统一搜索系统库、个人库、工程库、收藏库、团队 / 私有库，并在指定归属下放置器件。

```json
{ "action": "list_libraries" }

{ "action": "search_devices", "scope": "system", "query": "0.1uF 0402", "limit": 10 }
{ "action": "search_devices", "scope": "personal", "query": "buck", "limit": 10 }
{ "action": "search_devices", "scope": "all-user", "query": "buck", "limit": 10 }
{ "action": "search_devices", "scope": "library", "libraryUuid": "...", "query": "buck" }

{ "action": "search_devices", "scope": "system", "lcsc": "C1523" }

{ "action": "batch_search_devices", "scope": "system",
  "queries": [{ "wd": "AMS1117", "limit": 5 }, { "wd": "0603", "limit": 10, "offset": 0 }] }

{ "action": "search_footprints", "scope": "system", "query": "0402", "limit": 10 }
{ "action": "search_footprints", "scope": "personal", "query": "QFN", "limit": 10 }
{ "action": "bind_footprint", "target": "device", "libraryUuid": "...", "targetUuid": "...", "footprintUuid": "...", "footprintLibraryUuid": "..." }

{ "action": "search_models3d", "scope": "system", "query": "0402", "limit": 10 }
{ "action": "bind_model3d", "target": "device", "libraryUuid": "...", "targetUuid": "...", "modelUuid": "...", "modelLibraryUuid": "..." }

{ "action": "copy_entry", "kind": "device", "sourceUuid": "...", "sourceLibraryUuid": "lcsc", "targetLibraryUuid": "project", "newName": "MyDevice" }

{ "action": "create_device", "libraryUuid": "project", "name": "MyDevice" }
{ "action": "get_source", "kind": "footprint", "uuid": "...", "libraryUuid": "..." }
{ "action": "update_source", "kind": "footprint", "uuid": "...", "libraryUuid": "...", "source": "...先读回原文再改写..." }
{ "action": "modify_entry", "kind": "device", "uuid": "...", "libraryUuid": "...", "name": "MyDeviceV2", "parameters": { "Manufacturer": "YAGE" } }
{ "action": "render_entry", "kind": "footprint", "uuid": "...", "libraryUuid": "..." }
```

### 3.4.1 `list_libraries`

返回可用库列表，供 Agent 选择归属：

```json
{
  "libraries": [
    { "name": "系统库", "uuid": "lcsc", "type": "system", "isSystem": true },
    { "name": "个人库", "uuid": "mine", "type": "personal", "isSystem": false },
    { "name": "工程库", "uuid": "project", "type": "project", "isSystem": false },
    { "name": "团队 A", "uuid": "owner-uuid", "type": "team", "isSystem": false }
  ]
}
```

内部：

- 系统：`lib_LibrariesList.getSystemLibraryUuid()`
- 个人：`getPersonalLibraryUuid()`
- 工程：`getProjectLibraryUuid()`
- 收藏：`getFavoriteLibraryUuid()`
- 其他 / 团队：`getAllLibrariesList()`（该接口不返回系统、个人、工程、收藏库）

### 3.4.2 `search_devices`

**scope 语义**

| scope | 搜索范围 | 实现 |
|---|---|---|
| `system` | 系统库 | `batchSearchDevices({ uid: 'lcsc' })`，3.2 回退 `search(key, systemLibraryUuid)` |
| `personal` | 个人库 | `batchSearchDevices({ uid: 'mine' })`，3.2 回退 `search(key, personalLibraryUuid)`；**库不存在时报 `LIBRARY_UNAVAILABLE`** |
| `all-user` | 所有非系统库（个人 + 团队 + 收藏等） | `batchSearchDevices({ uid: 'user' })`；回退通道只能搜个人库，没有个人库时报 `LIBRARY_UNAVAILABLE` |
| `library` | 指定库 | `batchSearchDevices({ uid: libraryUuid })`，3.2 回退 `lib_Device.search(key, libraryUuid)` |
| `project` | 工程库 | `batchSearchDevices({ uid: projectLibraryUuid })`，3.2 回退 `search(key, projectLibraryUuid)` |

**搜索方式**

- 4.1.103+ 优先 `lib_Device.batchSearchDevices({ uid, queries: [{ wd, limit }] })`，返回按搜索词分组（器件在 `group.devices`），一次拿到详情和符号 / 封装
- `batchSearchDevices` 抛错（全离线 / 冷启动 / 后端不可用）时降级到 `lib_Device.search` 并附 warning；`RESULT_MAPPING_FAILED` 不降级（结构变了，重试没有意义）
- 3.2 / 旧版本：`lib_Device.search(key, libraryUuid, ...)`；该接口一次只返回一页、没有总数，回退通道返回 `total: null`（`count` 是页大小），不拿页大小冒充总数
- **库不存在不静默改搜**：3.2.217 私有部署实测 `getPersonalLibraryUuid()` 返回空值，旧实现会把它当成 `undefined` 传给 `search`，接口默认搜系统库并返回系统库器件（伪成功，3.2 验收 F-04）；现在 `resolveLibrary` 对空 UUID 直接报 `LIBRARY_UNAVAILABLE`；显式传入的 `libraryUuid` 也会先与 `lib_LibrariesList`（系统 / 个人 / 工程 / 收藏 / 全部库）回报的 uuid 比对，不在列表里同样报 `LIBRARY_UNAVAILABLE`（3.2 会静默搜索或返回空结果，产生 `ok:true` + `count:0` 的伪成功，3.2 验收 F-09）
- **归属校验**：非 `system` 搜索命中条目的 `libraryUuid` 全部与请求库不符时报 `SEARCH_SCOPE_MISMATCH`，不把别的库的结果当成本库结果
- `lcsc` 只在 `scope: "system"` 下有效；用 `getByLcscIds()`，失败 / 不可用时回退 `searchByProperties({ supplierId })` 并附 warning
- **非系统库没有 LCSC 编号**，不要要求用户提供 C 编号，也不要按 C 编号过滤
- 私有化部署环境 `getByLcscIds()` 不可用，必须走关键字搜索（工具自动回退）

**批量搜索：`batch_search_devices`**

```json
{ "action": "batch_search_devices", "scope": "system",
  "queries": ["AMS1117", "0.1uF 0402", { "wd": "0603", "limit": 20, "offset": 20 }] }
```

- `queries` 支持字符串数组或 `[{ wd, limit?, offset? }]`，最多 100 个词；`scope` / `libraryUuid` 语义与 `search_devices` 一致，`uid` 映射相同（lcsc / mine / user / owner UUID）
- 4.1.103+ 优先 `batchSearchDevices`；接口不存在或调用失败（3.2.217 私有部署实测返回 `offline mode is not supported yet`）时**逐词降级到单次搜索**并附 warning，全部关键词都失败才抛第一个错误（不伪成功）
- 返回 `{ scope, queries: [wd...], total, count, groups: [{ wd, total, count, devices }] }`；`total` 是各词 `total` 之和（回退通道没有总数，此时 `total: null`），`count` 是本次实际返回条数，分页用 `offset`
- 某个关键词 0 命中不是错误（`groups` 里该组 `devices: []`）；全部 0 命中附 warning；单个关键词失败时该组带 `error: <code>` 并在 warnings 里说明

返回（`search_devices` / `batch_search_devices` 的器件项统一为）：

```json
{
  "scope": "personal",
  "query": "buck",
  "total": 12,
  "count": 1,
  "devices": [
    {
      "libraryUuid": "...",
      "uuid": "...",
      "name": "0.1uF 0402",
      "description": "...",
      "supplierId": "C1525",
      "symbol": { "uuid": "...", "name": "..." },
      "footprint": { "uuid": "...", "name": "..." },
      "model3D": null
    }
  ]
}
```

- 料号字段是 `supplierId`：顶层 `supplierId` 已废弃，新版本放在 `otherProperty['Supplier Part']`，工具依次回退 `otherProperty.supplierId` / `lcsc`，都没有则为 `null`（非系统库正常为 `null`，不算失败）
- `symbol` / `footprint` / `model3D` 统一为 `{ uuid, name }` 或 `null`，便于直接接 `place_component` / `bind_footprint`
- **空结果返回 `devices: []` 并附 warning**，不是错误；返回了记录但全部没有 uuid / name（幽灵条目）时报 `RESULT_MAPPING_FAILED`，要求先用 `eda_call` 查原始结构——绝不把幽灵条目当成功返回

### 3.4.3 封装搜索与绑定

**搜索封装**

```json
{ "action": "search_footprints", "scope": "system", "query": "0402", "limit": 10 }
{ "action": "search_footprints", "scope": "personal", "query": "QFN", "limit": 10 }
{ "action": "search_footprints", "scope": "library", "libraryUuid": "...", "query": "SOP-8" }
```

内部：

- `lib_Footprint.search(key, libraryUuid?, classification?, itemsPerPage?, page?)`
- 精确搜索用 `lib_Footprint.searchByProperties()`
- scope 语义与器件搜索一致：`system` / `personal` / `project` / `all-user` / `library`
- 返回 `{ uuid, libraryUuid, name, description, ascription }`

**绑定封装**

```json
{
  "action": "bind_footprint",
  "target": "device",
  "libraryUuid": "器件所属库 UUID",
  "targetUuid": "器件 UUID",
  "footprintUuid": "...",
  "footprintLibraryUuid": "..."
}
```

内部：

1. `lib_Device.get(targetUuid)` 读取当前器件与关联
2. `lib_Device.modify(targetUuid, libraryUuid, ..., { association: { footprintUuid, footprint: { uuid: footprintUuid, libraryUuid: footprintLibraryUuid } } })`
3. `lib_Device.get(targetUuid)` 回读，确认封装已绑定

边界：

- **系统库器件不可直接修改**：先把器件 `lib_Device.copy()` 到个人 / 工程 / 团队库，再绑定封装。
- 器件和封装必须在同一个可写库，或使用跨库引用 `{ uuid, libraryUuid }`；以 `eda_api` 查到的当前版本参数为准。
- `lib_Device.modify` 的参数顺序在不同版本可能不同，执行前必须用 `eda_api({ className: 'LIB_Device', methodName: 'modify' })` 确认（查文档用类名 `LIB_Device`，运行时调用用 `lib_Device`）。
- 非系统库封装可能没有 LCSC / 供应商字段，不要用 C 编号做前置条件。

### 3.4.4 复制到工程库 / 可写库

系统库器件 / 封装不能直接修改。需要修改时，先复制到**工程库**或其它可写库，再改该副本。

```json
{
  "action": "copy_entry",
  "kind": "device",
  "sourceUuid": "...",
  "sourceLibraryUuid": "lcsc",
  "targetLibraryUuid": "project",
  "newName": "MyDevice"
}
```

```json
{
  "action": "copy_entry",
  "kind": "footprint",
  "sourceUuid": "...",
  "sourceLibraryUuid": "lcsc",
  "targetLibraryUuid": "project",
  "newName": "MyFootprint"
}
```

内部：

- `targetLibraryUuid: "project"` → 4.1.128 半离线实测：`getProjectLibraryUuid()` 返回占位符 `"project"`，
  但 `openInEditor` / `updateDocumentSource` / `copy` 目标 / 关联对象里的 `libraryUuid` 需要真实工程 UUID
  （`dmt_Project.getCurrentProjectInfo().uuid`）；工具统一把工程库 token 归一化为真实工程 UUID，
  搜索接口（`lib_Footprint.search` 等）再映射回 `"project"`。未打开工程时直接报错
- 也支持传个人库 / 团队库 UUID
- 器件：`lib_Device.copy(sourceUuid, sourceLibraryUuid, targetLibraryUuid, [], newName)`；
  4.1.128 工程库上该调用会抛不透明错误，工具降级为 `lib_Device.create` 复刻源器件的符号 / 封装 / 3D 模型关联
  （跨库关联会被复制进目标库）并告警
- 封装：`lib_Footprint.copy(sourceUuid, sourceLibraryUuid, targetLibraryUuid, [], newName)`
- 4.1.128 实测 `copy` 忽略 `newName`，副本沿用源名称；工具回读名称并在不一致时告警，用 `modify_entry` 改名
- 返回新库内 UUID；后续修改封装 / 3D 模型都对这个副本操作

修改工程库后如何更新已放置器件：

- v4.1.83+：用 `sch_SourcePrimitiveComponent.replace({ primitiveId, libraryUuid, name, projectId, schematicName, pageName })` 把已放置器件指向工程库副本
- v4.1.83 之前：没有等价 Source 替换接口，重新放置或按实际版本用画布 API 替换；执行前用 `eda_api` 确认
- 修改后跑 `eda_check({ action: "get_netlist" })` 确认连接未变

注意：

- 不要在系统库上直接 `modify`
- 工程库 UUID 依赖当前打开的工程；切换工程后需要重新获取
- 复制时目标库重名会失败，`newName` 必须唯一
- 4.1.128 实测工程库的 `lib_Device.get` 会抛不透明错误，回读改用 `lib_Device.search('', 'project', …)` 按 uuid 查找；
  符号 `updateDocumentSource` 在编辑页未打开时返回 true 但不落库，工具会自动打开并激活编辑页后重写、保存、回读校验
  （编辑器保存会重排源码，校验改为几何图元计数 + 属性值比对）
- 向导生成（`generateFootprintByWizard` / `generateSymbolByWizard`）前必须 `dmt_EditorControl.activateDocument(tabId)`，
  否则返回 false

### 3.4.5 3D 模型搜索与绑定

**搜索 3D 模型**

```json
{ "action": "search_models3d", "scope": "system", "query": "0402", "limit": 10 }
{ "action": "search_models3d", "scope": "personal", "query": "QFN", "limit": 10 }
{ "action": "search_models3d", "scope": "library", "libraryUuid": "...", "query": "SOP-8" }
```

内部：

- `lib_3DModel.search(key, libraryUuid?, classification?, itemsPerPage?, page?)`
- scope 语义与器件 / 封装搜索一致
- 返回 `{ uuid, libraryUuid, name, description, ascription }`

**器件绑定 3D 模型**

```json
{
  "action": "bind_model3d",
  "target": "device",
  "libraryUuid": "器件所属库 UUID",
  "targetUuid": "器件 UUID",
  "modelUuid": "...",
  "modelLibraryUuid": "..."
}
```

内部：

- `lib_Device.modify(targetUuid, libraryUuid, ..., { association: { model3D: { uuid: modelUuid, libraryUuid: modelLibraryUuid } } })`
- 修改后 `lib_Device.get(targetUuid)` 回读确认

**封装绑定 3D 模型（v4+）**

```json
{
  "action": "bind_model3d",
  "target": "footprint",
  "libraryUuid": "封装所属库 UUID",
  "targetUuid": "封装 UUID",
  "modelUuid": "...",
  "modelLibraryUuid": "...",
  "modelName": "..."
}
```

内部：

- `lib_Footprint.modify(footprintUuid, libraryUuid, ..., { name: modelName, uuid: modelUuid, libraryUuid: modelLibraryUuid })`
- 第 7 个参数 `model3D` 传封装关联的 3D 模型对象 `{ name, uuid, libraryUuid }`
- 修改后 `lib_Footprint.get(footprintUuid)` 回读确认

**边界**

- 系统库器件 / 封装不可直接修改：先 `lib_Device.copy()` / `lib_Footprint.copy()` 到个人 / 工程 / 团队库
- 封装绑定 3D 模型是 v4.x 能力（具体 patch 运行时探测）；`lib_Footprint.modify` 没有 `model3D` 参数时返回 `UNSUPPORTED_IN_VERSION`
- 3D 模型可以来自系统库或用户库；绑定目标必须在可写库
- 3D 模型没有 LCSC 编号，不要按 C 编号搜索
- `lib_Device.modify` / `lib_Footprint.modify` 参数顺序随版本变化，执行前必须用 `eda_api` 确认

### 3.4.6 创建与修改（骨架与属性）

**创建骨架**：

```json
{ "action": "create_device", "libraryUuid": "project", "name": "MyDevice", "abbreviation": "U", "description": "自定义器件" }
{ "action": "create_footprint", "libraryUuid": "project", "name": "MyFootprint" }
```

- `libraryUuid: "project"` → `getProjectLibraryUuid()`；只接受可写库（个人 / 工程 / 团队），系统库直接拒绝
- 创建后返回新 UUID；随后用 `bind_footprint` / `bind_model3d` / `modify` 补关联与属性
- **已在 lceda-pro 4.1.128 CLI 实测存在（均 beta）**：
  - `lib_Device.create(libraryUuid, deviceName, classification?, association?, description?, property?)`——`association` 可创建时直接绑符号 / 封装，`property` 支持 `designator` / `addIntoBom` / `addIntoPcb`
  - `lib_Footprint.create(libraryUuid, footprintName, classification?, description?, otherProperty?, model3D?)`——创建时可直接绑 3D 模型
  - `lib_Symbol.create` 同族存在
- 更早版本执行前仍用 `eda_api` 探测，不存在返回 `UNSUPPORTED_IN_VERSION`，不静默降级

**修改属性与关联**（不改几何）：

```json
{ "action": "modify_entry", "kind": "device", "uuid": "...", "libraryUuid": "...", "name": "...", "description": "...", "parameters": { "Manufacturer": "YAGE" } }
```

- 底层：`lib_Device.modify` / `lib_Footprint.modify`（与 `bind_footprint` / `bind_model3d` 同一通道），参数顺序执行前用 `eda_api` 确认
- **设备的第 7 参数是结构化的 `ILIB_DeviceModifyProperty`**（`designator` / `addIntoBom` / `addIntoPcb` / `net` / `manufacturer` / `manufacturerId` / `supplier` / `supplierId` / `otherProperty`），不是自由键值表：4.1.128 实测把自由键平铺进去会被**静默忽略**且仍返回 `true`。工具把已知键映射到顶层、其余键放进 `property.otherProperty`，`Description` / `Name` 映射到 `description` / `name`
- 封装 / 符号的第 6 参数是 `Record` 自由键值表，原样传
- 系统库目标直接拒绝，提示先 `copy` 到可写库
- **修改后逐项回读校验**：name / description / 每个提交的属性键（键名忽略大小写与空格）都必须等于新值，否则报 `MODIFY_FAILED`，不返回伪成功

符号经器件关联使用；器件 `copy` 时符号 / 封装是否连带复制以实际版本回读为准，确认后再补绑。

### 3.4.7 几何创建（符号引脚 / 封装焊盘，贴图工作流）

**工作流**：用户把数据手册的**符号引脚图 / 封装尺寸图**贴给 Agent → Agent 读图提取尺寸 → 换算显式坐标 → 调用本工具。**工具不接收图片 / URL，只接收坐标数组**——读图是 Agent 的多模态能力，不进桥接。

**符号几何（`kind: "symbol"`）**：

```json
{ "action": "create_symbol", "libraryUuid": "project", "name": "MySymbol",
  "pins": [
    { "number": "1", "name": "VCC",  "x": -200, "y": 100, "rotation": 0, "electrical": "power" },
    { "number": "2", "name": "GND",  "x": -200, "y": -100, "rotation": 0, "electrical": "power" },
    { "number": "3", "name": "OUT",  "x": 200, "y": 0, "rotation": 180, "electrical": "passive" }
  ],
  "outline": [{ "type": "rect", "x": -200, "y": 200, "width": 400, "height": 400 }],
  "showPinNames": true, "showPinNumbers": true }
```

**封装几何（`kind: "footprint"`）**：

```json
{ "action": "create_footprint", "libraryUuid": "project", "name": "SOP-8_Custom",
  "pads": [
    { "number": "1", "x": -150, "y": 300, "width": 60, "height": 150, "shape": "oval", "layer": 1, "rotation": 0 },
    { "number": "8", "x": 150, "y": 300, "width": 60, "height": 150, "shape": "oval", "layer": 1, "rotation": 0 }
  ],
  "silk": [{ "type": "rect", "x": -190, "y": 190, "width": 380, "height": 380, "lineWidth": 6 }],
  "courtyard": [{ "type": "rect", "x": -230, "y": 430, "width": 460, "height": 460 }],
  "holes": [] }
```

工具层输入（上面示例的 pins / pads 显式数组）不变；实现时按封装形态映射两条通道：**标准类型 → 通道 A 向导参数，异形 → 通道 B 文档源码**。

**通道 A：向导参数化生成（标准封装首选）**

- `lib_Footprint.generateFootprintByWizard(params)` / `lib_Symbol.generateSymbolByWizard(params)`
- 封装向导覆盖 15+ 标准类型：Chip / ChipArray / Axial / Radial / ECap / Sod / Dip / SoicSop / Qfp / Qfn / Dfn4 / Sot23 / Sot223 / ToDpak / HeaderV / HeaderH 等，公共参数含焊盘形状、第一引脚位置、原点位置、散热焊盘、自定义锡膏层，尺寸支持 min/max 区间；符号向导仅 DIP / QFP / SIP 三型；参数字段执行前用 `eda_api` 查询对应 `ILIB_FootprintWizard*Params`
- 版本 **v4.1.109+**（ADD since v4.1.109，beta）；单位毫米
- 前置：`openInEditor` 打开该库条目 + `waitForDocumentReady(tabId)` 激活编辑页
- 副作用与语义（必须写进工具返回，不得当作已成功）：
  - 调用会**先清空画布图元**（保留带关键字的属性文本）再创建，清空与创建记为一次历史可撤回——只用于刚 `create_device / create_footprint / create_symbol` 的空条目或明确要重建的副本
  - 返回 `false` 表示「本次同步未完成」：可能被锁定图元 / 确认框推迟，需回读画布确认，不要盲目重试

**通道 B：文档源码直写（异形 / 非标准封装）**

- `lib_Footprint.getDocumentSource` / `updateDocumentSource(footprintUuid, libraryUuid, documentSource)`（符号同族）
- 链路（推荐）：`lib_*.getDocumentSource(uuid, libraryUuid)` 直接读 3.0（efoo）源码，**不需要打开编辑页，浏览器版同样可用** → Agent 按显式几何改写 → `lib_*.updateDocumentSource(uuid, libraryUuid, source)` 写回
- **强制保存再关页**：4.1.128 实测，向导生成后未保存的封装没有持久化文档源码——编辑页关闭状态下 `getDocumentSource` 返回 `undefined`，
  打开编辑页后才可读（几何本身仍在）。`create_*` 的 wizard 通道因此在 `closeDocument` 前调用 `pcb_Document.save`（符号用 `sch_Document.save`，
  `closeDocument` 文档也明确要求先 save，否则丢弃未保存内容），返回里的 `saved` 报告保存结果；保存失败带 warning
- 旧版本没有类方法时回退桌面版链路：`openInEditor` → `waitForDocumentReady` → `sys_FileManager.getDocumentSource()` 读当前源码 → Agent 改写 → `updateDocumentSource` → `closeDocument(tabId)`
- 源码格式随版本变化：**先原样读回再改写**，不从零拼接；改写前后 `getGeometry` 回读比对

**专用动作：`get_source` / `update_source`**

```json
{ "action": "get_source", "kind": "footprint", "uuid": "...", "libraryUuid": "..." }
{ "action": "update_source", "kind": "footprint", "uuid": "...", "libraryUuid": "...", "source": "..." }
```

- `get_source`：优先 `lib_*.getDocumentSource(uuid, libraryUuid)`（返回 3.0 / efoo JSON 字符串）；返回空 / `undefined` 时（旧版本向导生成后未保存过的封装）
  自动 `openInEditor` + `waitForDocumentReady` → 再读一次 → `closeDocument` 关页，读到时带「该条目没有持久化源码」warning；仍为空报 `SOURCE_READ_FAILED`；
  缺失类方法时回退 `openInEditor` + `waitForDocumentReady` + `sys_FileManager.getDocumentSource()`（浏览器版没有 `sys_FileManager`，直接用类方法）
  - **3.x 浏览器版整体禁用**：3.2.217 私有部署实测，`getDocumentSource` 本身一进入就阻塞渲染线程（不只打开编辑页），桥接 30s 后判定离线、任务变 `TASK_UNKNOWN`，浏览器版无法 abort，超时护栏也救不回来（3.2 验收 F-02）；工具按「编辑器主版本 < 4 且非桌面客户端」在**发起调用前**就报 `SOURCE_READ_FAILED`，并提示改读几何 / 用桌面客户端；3.x 桌面客户端仍按限时读取（8s）处理
  - 返回值形如 `{"type":"DOCHEAD",...}||{...,"uuid":"..."}`，**必须校验 DOCHEAD 里的 uuid 与请求条目一致**：实测会返回另一个符号的源码并伪装成功，不一致时报 `SOURCE_MISMATCH`，不要拿它改写
- `update_source`：直接 `lib_*.updateDocumentSource(uuid, libraryUuid, source)`（`libraryUuid` 为工程库时先归一化为真实工程 UUID），**无论返回值是 true 还是 false 都回读比对**（4.1.128 实测：相同内容写回返回 `false`；真实修改有时返回 `true` 却未落库）。回读与提交内容一致时返回 `ok`（`updated` 取接口返回值，另带 `verified:true`；内容未变则 `unchanged:true` + warning，避免 Agent 反复重试 no-op）；回读与提交内容不一致时，桌面端自动打开并激活条目编辑页重写 + `sch_Document.save` / `pcb_Document.save` 再回读（4.1.128 实测符号编辑页未打开时写入返回 true 但不落库）；编辑页保存会重排源码（ticket / PART id / 补系统属性），此时按几何图元计数 + 属性值是否全部保留做语义校验；仍不一致报 `UPDATE_FAILED`（伪成功不再放过）；没有 `getDocumentSource` 无法回读时按接口返回值返回并带 `verified:false`；3.x 浏览器版 `update_source` 在调用前直接返回 `UNSUPPORTED_IN_BROWSER`（3.2.217 r13 实测：`updateDocumentSource` 对非法源码也返回 `true`，而 `getDocumentSource` 阻塞渲染线程无法回读校验，写坏无法发现），几何修改在桌面客户端做
- `kind` 只支持 `symbol` / `footprint`（器件条目本身没有文档源码）；`getDocumentSource` 与回退链路都缺失返回 `UNSUPPORTED_IN_VERSION`
- `render_entry` 支持 `kind: symbol / footprint / device`（device 先 `lib_Device.get` 解析关联符号 / 封装再渲染，4.1.128 工程库 get 抛错时回退 `lib_Device.search` 读取；浏览器版取封装）；**浏览器版渲染 symbol 会阻塞渲染器并导致扩展掉线**，直接返回 `UNSUPPORTED_IN_BROWSER`（改用桌面客户端，或放置后 `eda_view take_screenshot`）；封装渲染在浏览器版只放行、不做保证
- 写回后必须 `getGeometry` 回读 / `render_entry` 目检，`updateDocumentSource` 返回 `true` 不代表几何已生效

**验证闭环**（弥补 `eda_check` 不覆盖库几何）：

1. `getGeometry` 回读，逐项比对传入尺寸 / 坐标
2. `getRenderImage({ footprintUuid, libraryUuid })` 直接拿渲染图 Blob（无需放置画布）；符号同族；经 `eda_export` 机制落盘 / base64 目检
3. 可选：`place` 到画布 + `eda_view take_screenshot` 复核装配效果
4. 提示用户确认后再批量使用

其它规则：

- 坐标 / 尺寸全部显式传入，工具不猜、不自动布局（与 `eda_pcb` 同一哲学）
- 校验：焊盘 / 引脚编号唯一且连续、坐标有限、同层焊盘重叠检测、丝印压焊盘给 warning
- wizard 入参边界（超界返回 `false`）：`pins` 1~2000；`rowsPins` / `columnsPins` 各 1~200 且乘积 ≤10000；长度字段 0~10000mm；尺寸数组 ≤8；名称 ≤255 字符
- 单位：wizard 为毫米；documentSource / `getGeometry` 的单位与原点在实现时用已知尺寸封装回读标定，不靠猜
- 修改已有条目几何：走 `copy` 副本后重建，不直接改系统库

### 3.4.8 边界

- 用户指定归属时（例如“从团队 A 的库找”），必须先 `libraries` 找到对应 `libraryUuid`，再用 `scope: "library"` 搜索；不能默认落到系统库。
- 非系统库器件可能没有 LCSC、没有供应商字段；返回值允许 `lcsc: null`。
- 库列表 / 搜索结果可能很大，`limit` 默认 10，最大 50。
- 全离线 / 私有化环境系统库可能不存在，按 `libraries` 实际返回处理。


### 3.5 `eda_call`

**目的**：单次底层调用 `eda.<className>.<method>(...args)`；语义工具覆盖不到的动作从这里走。

**入参**（全部必填）：

| 参数 | 类型 | 说明 |
|---|---|---|
| `className` | string | API 类名（如 `sch_PrimitiveComponent`）或实例对象名；执行时经 `docs.resolveClass` 解析为运行时对象 |
| `method` | string | 方法名 |
| `args` | array | 按位置排列的参数（可为空数组）；数量按 `sys_Help` 必填参数校验，不足报 `BAD_ARGS` |
| `intent` | string | 一句话调用目的；写入日志与活动记录，便于用户审计 |

```json
{ "className": "dmt_Team", "method": "getAllTeamsInfo", "args": [], "intent": "获取团队列表" }
```

**处理链路**：claim → `resolveClass` 解析 → 方法探测（`typeof === 'function'`）→ 必填参数校验 → 执行 → `toPlain` 规范化 → 回传。

**出参**（`toPlain` 规范化后的任意 JSON）：

| 返回值形态 | 规范化结果 |
|---|---|
| 普通对象 / 数组 / 字符串 / 数值 | 原样（数组超 200 项截断并附 `__truncatedItems`） |
| 图元对象 | `getState_*()` 展开为普通字段，键名保留下划线后的原大小写（如 `PrimitiveId`、`Location`）；`eda_pcb / eda_schematic get_snapshot` 另外补 `primitiveId` / `designator` 小写别名 |
| `File` / `Blob` | `{ __blob: true, name, size, type }` 摘要（需要内容时在 `eda_script` 内转 base64） |
| `ArrayBuffer` / TypedArray | `{ __binary: true, byteLength, preview }`（前 64 字节） |
| 结果 JSON 超 256KB | `{ __largeResult: true, path, bytes, preview }`，完整 JSON 在桥接 `blobs/` 下，直接读文件 |

**错误码**：`CLASS_NOT_FOUND` / `METHOD_NOT_FOUND` / `BAD_ARGS` / `API_UNAVAILABLE_IN_BROWSER`（浏览器版 `sys_*`）/ `TOOL_ERROR`（EDA 侧异常原样透传 message）/ `TASK_TIMEOUT` / `TASK_UNKNOWN`（用 `eda_task` 查迟到结果）。

**门禁**：调用前必须 `eda_api` 确认类 / 方法 / 枚举（AGENT-SKILL 1.2）。

### 3.6 `eda_script`

**目的**：异步函数体兜底；`eda_call` / 语义工具都无法完成的编排才使用。

**入参**（全部必填）：

| 参数 | 类型 | 说明 |
|---|---|---|
| `code` | string | 异步函数体源码；运行时注入 `eda`，支持 `await`，`return` 即结果 |
| `intent` | string | 一句话调用目的（写入日志） |

**出参**：函数 `return` 值经 `toPlain` 规范化；返回 `File` / `Blob` 只给 `{ __blob: true, name, size, type }` 摘要——需要内容时在脚本内转 base64 再 `return`（浏览器版取 EDA 产物的标准做法，见 §3.10）。

**超时**：120s（`TASK_TIMEOUT_MS` 特判）。

**报错**：脚本抛出的非 `ToolError` 异常统一包装为 `SCRIPT_ERROR`，message 后附脚本行号（`<anonymous>:N:C` 扣掉包装函数头 2 行后还原为脚本内行号，最多 3 帧，如 `boom (script line 3:11)`），Agent 据此定位自己写的代码行；`ToolError` 原样透传。

**原子批量**（脚本内直接写）：

```js
// v4.1.93+：失败整体回滚
const groupId = await eda.pcb_Document.beginCommandGroup('gw-' + Date.now());
try {
  await eda.pcb_PrimitiveLine.create(/* … */);
  await eda.pcb_PrimitiveVia.create(/* … */);
  await eda.pcb_Document.commitCommandGroup(groupId);
} catch (error) {
  await eda.pcb_Document.rollbackCommandGroup(groupId);
  throw error;
}
```

**适用**：多步编排、条件分支、几何计算后写入、Source API 批量脚本。
**不适用**：能用语义工具完成的操作——可读性与审计都差；写线 / 写图元后仍要 `eda_check` 验证。


### 3.7 `eda_pcb`

**目的**：按 Agent 显式坐标执行 PCB 布局、走线、过孔、删除；自动布线默认 `optimization: 1`（部分版本 ULTRA_FAST 会静默 0 导线，工具自动降级重试）；自动布局不使用 EDA 内置接口。

> `import_changes` 方向固定为**原理图 → PCB**；反向用 `eda_schematic` 的 `import_changes`。

动作：

```json
{ "action": "get_snapshot" }
{ "action": "set_outline", "shape": "rect", "rect": { "x": 0, "y": 3000, "width": 4000, "height": 3000, "cornerRadius": 0 }, "lineWidth": 10 }
{ "action": "add_pour", "net": "GND", "layer": 1, "points": [[0,0],[1000,0],[1000,800],[0,800]], "fillMethod": "solid", "pourName": "GND_TOP" }
{ "action": "add_fill", "layer": 1, "points": [[0,0],[500,0],[500,400],[0,400]], "fillMode": "solid" }
{ "action": "get_stackup" }
{ "action": "set_layers", "count": 4 }
{ "action": "move_components", "items": [{ "designator": "U1", "x": 1200, "y": 900, "rotation": 90 }] }
{ "action": "place_component", "libraryUuid": "...", "deviceUuid": "...", "layer": 1, "x": 5000, "y": 5000 }
{ "action": "route_tracks", "tracks": [{ "net": "VCC_5V", "layer": 1, "points": [[1000,800],[1200,800]], "width": 10 }] }
{ "action": "start_auto_route", "clearFirst": true, "engineConfig": { "...": "..." } }
{ "action": "add_vias", "vias": [{ "net": "VCC_5V", "x": 1200, "y": 800, "holeDiameter": 20, "diameter": 40 }] }
{ "action": "set_designator", "items": [{ "designator": "U1", "x": 1200, "y": 950, "rotation": 90 }] }
{ "action": "delete_primitives", "primitiveIds": ["..."], "designators": ["R1", "U2"] }
{ "action": "import_changes", "schematicUuid": "...", "force": true, "createIfMissing": true }
{ "action": "commit_command_group", "groupId": "apigroup-..." }
```

明确不做：

- 不调用 `startAutoLayout`
- 不自动计算器件布局坐标
- `start_auto_route` 之外的走线仍由 Agent 给坐标

#### `add_pour` / `add_fill`

动态铜（覆铜区域）用 `pour`，静态铜（填充区域）用 `fill`，都按显式坐标点创建。

```json
{ "action": "add_pour", "net": "GND", "layer": 1,
  "points": [[0,0],[1000,0],[1000,800],[0,800]],
  "fillMethod": "solid", "preserveSilos": false,
  "pourName": "GND_TOP", "priority": 0, "lineWidth": 10 }

{ "action": "add_fill", "layer": 1,
  "points": [[0,0],[500,0],[500,400],[0,400]],
  "net": "", "fillMode": "solid", "lineWidth": 10 }
```

**动态铜：`add_pour`**

- 构造多边形：`pcb_MathPolygon.createPolygon(source)`
  - 矩形：`['R', x, y, width, height, 0, 0]`
  - 多边形：`[x0, y0, 'L', x1, y1, ... , x0, y0]`
- 创建：`pcb_PrimitivePour.create(net, layer, polygon, fillMethod?, preserveSilos?, pourName?, priority?, lineWidth?, lock?)`
- `fillMethod`：`solid` / `45grid` / `90grid`
- `net` 必填；`layer` 必须是铜层
- `priority`：同层铺铜顺序，`0` 最先，数值越大越靠后
- 创建后调用 `pcb_PrimitivePour.rebuildAllCopperRegions()` 或 `rebuildCopperRegionsByLayer(layer)`（4.1.128 实测挂在 Pour 类上）
- 可用 `getCopperRegion()` 检查实际覆铜结果

**静态铜：`add_fill`**

- 创建：`pcb_PrimitiveFill.create(layer, polygon, net?, fillMode?, lineWidth?, lock?)`
- `fillMode`：`solid` / `mesh` / `innerElectrical`
- `net` 可为空；静态填充不参与覆铜重建
- 适合固定铜块、屏蔽罩、散热焊盘等

**共同规则**

- 点集至少 3 个不同点，首尾闭合，坐标有限，相邻点不能重合
- 不自动计算覆铜 / 填充形状，必须由 Agent 给点
- 创建后回读 primitiveId 和实际层 / 网络
- 删除用 `delete` 按 primitiveId；覆铜边框和填充分别删除
- 覆铜后建议跑 `eda_check({ action: "run_drc", target: "pcb" })`

#### `get_stackup` / `set_layers` / `set_stackup`

**读取叠层**

```json
{ "action": "get_stackup" }
```

- `pcb_Layer.getStackup()`（v4.1.93+）
- 返回 `layers`（layerId / layerName / kind / material / thickness / permittivity / lossTangent / zIndex）、`totalThickness`、`unit`

**设置层数**

```json
{ "action": "set_layers", "count": 4 }
```

- `pcb_Layer.setTheNumberOfCopperLayers(count)`
- 只支持偶数 2–32
- 减少层数时，内层有图元会失败；先清空内层
- 设置后 `dmt_Project.waitForReady()`，再 `getAllLayers()` 确认 `type === 'SIGNAL' && layerStatus === 1` 的层数

**设置叠层**

```json
{ "action": "set_stackup", "layers": [
  { "layerId": 1, "thickness": 1.4, "material": "Copper" },
  { "layerId": 15, "thickness": 3.5, "material": "FR4", "permittivity": 4.2, "lossTangent": 0.02 }
] }
```

- 物理叠层配置 API（`overwriteCurrentPhysicalStackingConfiguration` / `savePhysicalStackingConfiguration`）当前是 **alpha**，`eda_api` 查不到签名
- 执行前先 `get_stackup` 备份当前叠层
- 运行时探测 alpha 接口；不存在时返回 `UNSUPPORTED_IN_VERSION`，不要用 `modifyLayer` 伪装（`modifyLayer` 只能改名称 / 类型 / 颜色 / 透明度，不能改厚度、材料、介电常数）
- `layers` 必须是 `get_stackup` 读回的整份非空数组（改掉对应条目再提交）；只传 `thickness` / `boardThickness` 这类散参数返回 `INVALID_PARAM`，避免静默 no-op
- 设置后重新 `getStackup()` 回读校验；回读与写前一致时附 warning（接口可能未生效），并提示恢复原叠层

#### `set_outline`

创建 / 替换 PCB 板框（板框层 `11`）。只接受显式坐标，不自动生成外形。

```json
{ "action": "set_outline", "shape": "rect",
  "rect": { "x": 0, "y": 3000, "width": 4000, "height": 3000, "cornerRadius": 0 },
  "lineWidth": 10, "replaceExisting": false }

{ "action": "set_outline", "shape": "polyline",
  "points": [[0,0],[4000,0],[4000,3000],[0,3000],[0,0]],
  "lineWidth": 10, "replaceExisting": true }
```

内部：

- 矩形：`pcb_MathPolygon.createPolygon(['R', x, y, width, height, 0, cornerRadius])`
  - 矩形 `(x, y)` 是**左上角**，板坐标 Y 向上，下边是 `y - height`
- 折线：把 points 转成 `[x0, y0, 'L', x1, y1, ... , x0, y0]`，必须闭合
- 板框有两种形态：板框层（`11`）上的**闭合 polyline**，或**独立线 line**（多段首尾相接）。读取 / 删除 / 回读必须同时覆盖两者；不能只按类过滤（浏览器版 `getAll('', 11)` 会漏）
- 读取：`pcb_PrimitivePolyline.getAll()` / `pcb_PrimitiveLine.getAll()` 全量枚举后按 `getState_Layer() === 11` 过滤；polyline 用 `getState_Polygon().getSource()` 还原点集，line 用 `getState_StartX/StartY/EndX/EndY`
- 创建：先试 `pcb_PrimitivePolyline.create('', 11, polygon, lineWidth, false)`，等 200ms 回读：**拿不到新的 layer-11 图元 ID 就放弃 polyline**，回退为逐段 `pcb_PrimitiveLine.create('', 11, x1, y1, x2, y2, lineWidth, false)`，返回 `createdAs: 'polyline' | 'lines'`（`create` 成功返回 ID 不等于画布真的有了图元，必须回读确认）

校验：

- 至少 3 个不同点，首尾必须闭合
- 坐标有限，相邻点不能重合
- 矩形宽高 > 0，`lineWidth > 0`
- 默认 `replaceExisting: false`；已有板框时直接报错 `OUTLINE_EXISTS`，避免误删
- `replaceExisting: true` 时先记录旧板框 `primitiveId`（polyline / line 各自按所属类删除），再创建；v3.2 没有 commandGroup，失败返回 `partial: true`
- 创建后等待约 300ms，再按两种形态回读一次 layer-11 图元；**没有新板框就报 `OUTLINE_FAILED`**（浏览器版画布 `create` 可能只返回伪对象），旧板框残留也会给 warning，不返回伪成功
- 返回 `{ created: true, createdAs, replaced, deletedIds, outlineIds, partial, polygonSource }`：`deletedIds` 是替换前旧板框的 `primitiveId` 列表，`outlineIds` 是创建后回读到的板框图元 ID（可直接与 `get_snapshot.outlineIds` 对账）
- 坐标单位 mil（PCB 画布单位；1 mm = 39.37 mil，30×20 mm = 1181.1×787.4 mil），不要直接按毫米数值传
- 不支持板框挖孔 / 多个外轮廓；第一版只支持单外轮廓

设置板框后：

- 重新读取器件坐标，提示哪些器件在板框外
- 不自动移动器件
- 建议跑 `eda_check({ action: "run_drc", target: "pcb" })`

#### `move_components`

按位号移动 PCB 器件：

```json
{
  "action": "move_components",
  "items": [
    { "designator": "U1", "x": 1200, "y": 900, "rotation": 90, "layer": 1 }
  ]
}
```

- `designator → primitiveId` 解析
- `pcb_PrimitiveComponent.modify(id, { x, y, rotation?, layer? })`
- `modify` 返回值不保证反映画布，必须 `pcb_PrimitiveComponent.get(id)` 回读
- 单位 mil，旋转逆时针为正
- 批量移动默认放在一个 commandGroup 中；失败回滚
- 默认检查是否在板框内；`allowOutsideBoard: true` 可放行
- 移动后自动 `pcb_PrimitivePour.rebuildAllCopperRegions()`（`copperRebuilt`），避免 DRC 大量假违规；版本缺该接口时给 warning，由 Agent 手动重建

#### `delete_primitives`

- `designators`：解析为 PCB 器件 primitiveId 后删除
- `primitiveIds`：按 ID 逐类尝试删除（走线 → 过孔 → 折线 → 器件），全部失败记 warning
- designator 不存在或重复时报错，不静默跳过
- 删除后自动重建覆铜（`copperRebuilt`）；随后建议跑 `eda_check({ action: "run_drc", target: "pcb" })`

#### `get_snapshot`

- `pcb_PrimitiveComponent.getAll()` 读取器件，每个组件平铺所有 `getState_*()`（如 `PrimitiveId` / `Location` / `Rotation`），并补小写别名 `primitiveId` / `designator`，Agent 可直接拿去 `delete_primitives` / `move_components`
- 板框：`pcb_PrimitivePolyline.getAll()` + `pcb_PrimitiveLine.getAll()` 全量枚举后按层 `11` 过滤，覆盖闭合 polyline 与独立 line 两种形态，还原点集与范围；同时返回 `outlineIds`（板框图元 ID）与 `outlineCount`
- 返回 `components`（最多 200 条）、`componentTotal`、`outlines`、`outlineIds`、`counts`（pours / fills / tracks / vias 数量；某类 API 不可用时该项缺省并给 warning，不把「数不出来」当 0）

#### `place_component`

放置库里的已有器件到 PCB（新建库条目用 `eda_library create_device / create_footprint / create_symbol`）：

- `pcb_PrimitiveComponent.create({ libraryUuid, uuid: deviceUuid }, layer, x, y)`
- 必须带 `libraryUuid` + `deviceUuid`（`eda_library search_devices` 结果提供）+ `layer` + 显式 `x/y`
- 器件必须有封装；无封装时放置可能失败或后续 `import_changes` 报错
- 签名以 `eda_api({ className: 'PCB_PrimitiveComponent', methodName: 'create' })` 为准

#### `set_designator`

移动 / 旋转 PCB **位号文字**（位号值仍由原理图同步，本动作不改名）：

```json
{ "action": "set_designator", "items": [{ "designator": "U1", "x": 1200, "y": 950, "rotation": 90 }] }
```

- 位号文字是器件的属性图元（Key === 'Designator'，与原理图同构，lceda-pro 4.1.128 实测）：
  `pcb_PrimitiveAttribute.getAllPrimitiveId(compId)` → `get(ids)` 按 Key 找到 → `pcb_PrimitiveAttribute.modify(attrId, { x, y, rotation })`（beta；v3.2 ⚠️ 探测）
- 批量放在一个 commandGroup 中（v4.1.93+）
- PCB 位号**值**改名仍然只在原理图做，改完 `import_changes` 同步

#### `route_tracks` / `add_vias`

- `route`：`pcb_PrimitiveLine.create`（4.1.128 实测：**直线与圆弧均为导线**，不存在 `PCB_PrimitiveTrack`；签名有 remarks，以 `eda_api` 为准）
  - `points` 至少 2 个点，相邻点不重合；允许任意角度，不强制正交
  - `width` > 0；`net` 可缺省，缺省时由起止焊盘 / 过孔推断，推断失败直接报错
  - 换层、分支由 Agent 用多段 tracks 表达，工具不自动分割或补过孔
- `via`：`pcb_PrimitiveVia.create`；`holeDiameter < diameter`，坐标有限
- 写入后回读 primitiveId；批量放在一个 commandGroup 中（v4.1.93+）

#### `start_auto_route` 细节

- 前置：目标 PCB 已打开并激活；否则返回 `DOC_NOT_ACTIVE`（先 `eda_project open_page`，工具不自动切换文档）
- 版本双实现（r12 实测）：`isLegacyEditor(eda)`（主版本 < 4）走 3.x 分支 `pcb_Document.autoRouting`（v3.2.150+，缺失才报 `UNSUPPORTED_IN_VERSION`）；4.1+ 走作业模型 `startAutoRouting` / `getAutoJobStatus`（运行时探测，缺失报 `UNSUPPORTED_IN_VERSION`）。3.2.217 浏览器版 `startAutoRouting` 调用挂死（r11），不可用
- 3.x 分支细节：`autoRouting(props)` 触发后布线在后台完成；有实际布线时调用本身快速返回 `RPC Call autoRouting Timed Out`（r12 实测约 0.5s 后导线已落盘），工具捕获该错误并每 500ms 轮询 `pcb_PrimitiveLine` / `pcb_PrimitiveVia` 数量，连续 3s 不变判定完成；其他错误（如 `INVALID_PARAM`）照常上抛；`optimization 2`（ULTRA_FAST）仅 4.1+ 支持，3.x 降级为 1 并带 warning；`engineConfig` 在 3.x 忽略并带 warning；`clearFirst` 在 3.x 直接逐条删除导线 / 过孔（`clearRouting` 在 3.2 浏览器版阻塞 >58s）
- 默认参数：
  ```json
  {
    "optimization": 1,
    "engineConfig": { "...": "..." }
  }
  ```
- 默认保留既有布线：`existingPrimitiveMode: 'remove'` 必须显式传入；清线用显式 `clearFirst: true`（先 `clearRouting('all')` 再布），二者关系在 schema 描述中写明
- `optimization: 1` 是默认引擎；`optimization: 2` 即 `EPCB_AutoRoutingOptimization.ULTRA_FAST`（显式传才使用）。实测部分版本 ULTRA_FAST 会静默产出 0 条导线，所以工具在 `completed` 且新增导线为 0、且用的是非 1 优化时，自动用 optimization 1 重试一次并附 warning
- `clearFirst: true` 时先 `pcb_Document.clearRouting('all')`
- 轮询 `getAutoJobStatus(jobId)` 到 `completed` / `failed` / `cancelled`（默认 `timeoutMs` 540s）
- 主动取消：`pcb_Document.cancelAutoJob(jobId)`（beta，实测存在）——Agent 请求取消或超时预算耗尽时调用
- 失败时用 `getAutoJobLog(jobId)` 返回日志摘要（截断 4000 字符）
- 只有 `completed` 才认为布线已提交；取消 / 超时会丢弃已算出的走线和过孔
- 超时：桥接默认任务超时 60s；长动作在 `TASK_TIMEOUT_MS` 特判加长为 600s（配置可覆盖），清单：`eda_pcb` 的 `start_auto_route` / `import_changes` / `set_layers`、`eda_view` 的 `take_screenshot_3d`。仍超时则任务置 `TASK_TIMEOUT`，迟到结果不随超时响应返回——Agent 先 `eda_task` 取回迟到结果再决定，不要直接重试
- 阻塞：执行器单消费者串行，工具内轮询期间队列阻塞；ULTRA_FAST 通常秒级可接受，迭代式引擎可能 8–10 分钟，超时按上一条处理
- 极速引擎下 `RoutingNets` / `layers` / `cornerStyle` 不生效，网络范围通过 `engineConfig.classes` / `skipNets` 控制
- `engineConfig.pours` 会自动生成 GND 覆铜边框（比板框外扩 20mil）；返回 warning 列出自动生成的覆铜 primitiveId，避免 Agent 再调 `pour` 重复铺铜；`rules` 先读 `pcb_Drc.getCurrentRuleConfiguration()`
- 返回（用开始前后 `getAllPrimitiveId` 计数差分统计新增量）：
  ```json
  {
    "ok": true,
    "action": "start_auto_route",
    "jobId": "fe-auto-xxxxx",
    "phase": "completed",
    "completed": true,
    "engineUsed": 1,
    "attempts": 1,
    "trackCount": 12,
    "viaCount": 3,
    "unroutedCount": 0,
    "durationMs": 8200,
    "log": "..."
  }
  ```
- **不要只看 `completed: true`**：`trackCount === 0` 时即使 completed 也附 `AUTO_ROUTE_NO_TRACKS` warning（引擎没布出任何导线），必须结合 `eda_check get_unrouted` / 布局 / 板框排查
- 布线完整度只用 `unroutedCount` 表达，不用 `partial`（避免与 §3.4 原子性字段双语义）；统计不到时为 `null`，提示用 `eda_check({ action: "get_unrouted" })`
- `startAutoRouting` 未返回 jobId（旧版行为不同）时返回 `started: true, completed: false, raw`，不把无法轮询当成成功
- 失败 / 取消：`ok:false` + `error.code: ROUTE_FAILED` / `ROUTE_CANCELLED`（结果已知，不适用「结果未知查 `eda_task`」）

#### `import_changes` 细节（从原理图导入）

用于原理图转 PCB / 原理图变更同步到 PCB。

1. 确定原理图实体 UUID（`dmt_Schematic.getSchematicInfo` 的 `uuid`，不是图页 UUID）
2. 若还没有关联 PCB：
   - `dmt_Board.createBoard(schematicUuid)` 自动创建并关联一对原理图 / PCB，返回板子名称
   - 或 `dmt_Pcb.createPcb()` + `dmt_Board.createBoard(schematicUuid, pcbUuid)`
   - 创建后 `dmt_Project.waitForReady()`（v4.1.79+；不存在时轮询 `eda_context` 确认），回读 `getPcbInfo().parentBoardName` 确认归属
3. 打开并激活目标 PCB
4. `pcb_Document.importChanges(schematicUuid?, force)`
   - `force: true`：无头执行，跳过确认并等待导入完成（桌面客户端 / 4.x 有效；**3.x 浏览器版忽略 force**）
   - `force: false`：弹导入确认，返回 `pendingConfirmation: true`，不能当作已应用
   - **3.x 浏览器版**：无论 force 都弹确认对话框，必须用户点确认才真正导入。`importChanges` 的返回时机不稳定：r6 实测 1.88s 就 resolve（回读只有旧器件，用户点确认后 U2 才出现），r13 之后实测调用本身可能一直挂到用户点确认（参照 `sch_Document.importChanges` 挂起 >120s）——因此旧浏览器对这次调用用 `withTimeout` 限时 5s，超时视为「等待用户确认」，不挂死任务
5. 回读 `pcb_PrimitiveComponent.getAll()` 和 `pcb_Net.getNetlist()`，核对位号和引脚网络
6. 建议随后跑 `eda_check({ action: "run_drc", target: "pcb" })`

注意：

- `createBoard` 的 `schematicUuid` 必须是原理图实体 UUID；传图页 UUID 会返回 `undefined`
- 已有关联 PCB 时不要重复 `createBoard`，否则会多出一块 Board
- `importChanges` 返回 `true` 只表示调用成功；交互模式不代表用户已确认
- 3.x 浏览器版：调用前记录位号集合；`importChanges` 限时 5s（超时按「等待用户确认」继续），调用后回读一次位号集合，若无变化再等 400ms 复读一次，仍无变化（或已超时）立即返回 `{ applied:false, pendingConfirmation:true, raw, componentCount, designators, note }` + warning，**不再长时间轮询**：提示用户点 EDA 确认框后用 `get_snapshot` 复核，对话框未关前不要重跑；集合已变化才按导入成功返回，并继续做重复位号 / IMPORT_EMPTY 检查
- 导入后工具轮询回读位号集合（最多 8 次 × 300ms）：**重复位号**（多见于原理图已删、PCB 残留的幽灵器件）会在 warnings 里列出，提示用 `delete_primitives` 按 `primitiveId` 删除后重跑，不自动删除
- 轮询结束仍为 0 器件时抛 `IMPORT_EMPTY`，**不再返回 `applied:true` 的伪成功**（3.2 验收 F-14）：`importChanges` 返回 true 只代表调用成功，PCB 实际为空时 Agent 会误以为已同步继续布局。最常见原因是原理图有未保存改动——导入器读的是已持久化的工程源数据，`save_document` 后画布内容才进入 Source（3.2 r4 实测：保存后 5 个画布器件成功导入，未保存的 U2 未导入）——错误消息里说明该原因，不要重导（第二次导入会复制器件）
- 返回 `{ applied, raw, componentCount, designators, netlist }`；`applied` 只在 `importChanges` 返回 `true` / `{ ok: true }` 且回读到器件时为真

#### `commit_command_group`

```json
{ "action": "commit_command_group", "groupId": "apigroup-..." }
```

- 写操作的批处理可能留下未提交的命令组，之后所有写操作被 `CONFLICT` 阻断。语义工具检测到冲突会自动提交遗留组并重试一次（返回值带 `recoveredGroup`，已完成的编辑保留，不 rollback）
- 也可显式提交：`pcb_Document.commitCommandGroup(groupId)`；v4.1.93+，缺失返回 `UNSUPPORTED_IN_VERSION`
- 返回 `{ groupId, committed }`；没有遗留组时由 EDA 报错透传，不会伪成功
- 不要用 `rollbackCommandGroup` 清冲突——那会撤销已完成的移动 / 板框

### 3.8 `eda_schematic`

**目的**：按显式坐标移动原理图器件、画导线、加网络标签 / 电源地、删除、放置库器件。新建库条目用 `eda_library create_device / create_footprint / create_symbol`。

> `import_changes` 方向固定为 **PCB → 原理图**；反向用 `eda_pcb` 的 `import_changes`。

动作：

```json
{ "action": "get_snapshot", "includePins": true }
{ "action": "place_component", "libraryUuid": "...", "deviceUuid": "...", "x": 400, "y": 300, "rotation": 0 }
{ "action": "move_components", "items": [{ "designator": "U1", "x": 400, "y": 300, "rotation": 0, "mirror": false }] }
{ "action": "add_wires", "wires": [{ "net": "VCC_5V", "points": [[300,300],[400,300]] }] }
{ "action": "add_net_label", "x": 300, "y": 300, "net": "VCC_5V" }
{ "action": "add_net_flag", "flagType": "Power", "net": "VCC_5V", "x": 300, "y": 300 }
{ "action": "set_page_size", "page": "current", "size": "A4" }
{ "action": "set_designator", "items": [{ "from": "R?", "to": "R1" }, { "primitiveId": "...", "to": "R2" }] }
{ "action": "delete_primitives", "primitiveIds": ["..."], "designators": ["R1", "U2"] }
{ "action": "import_changes", "force": true }
```

#### `set_page_size`

设置原理图图页尺寸（A4 / A3 等）：

```json
{ "action": "set_page_size", "page": "current", "size": "A4" }
```

内部：

- 目标图页必须已打开并激活；否则先 `eda_project open_page`
- `dmt_Schematic.modifySchematicPageTitleBlock(undefined, { Size: { showTitle: false, showValue: true, value: 'A4' } })`
- `Size` 是写入专用 key，回读明细表时不会返回
- A4 = 1170×825，A3 = 1654×1170（单位 10mil）
- 支持值以当前 EDA 实际校验为准：至少 `A4` / `A3`，非法值会抛 `INVALID_PARAM` / `TypeError`

校验：

- `size` 只接受白名单值；工具层先拒绝明显非法值
- 不传 `showTitleBlock`，避免顺带改变明细表显示
- 尺寸改变后重新读取图页元素范围 / 截图确认；不要只信返回值
- 图页上有器件时，缩放到全部图元再提示是否越界

#### `get_snapshot`

- 当前原理图页必须已打开并激活；否则先提示用 `eda_project open_page`
- 器件：`sch_PrimitiveComponent.getAll()`，只返回**有位号的真实器件**；电源标志 / 端口（designator 为空）单列在 `otherPrimitives`（`primitiveId` 列表）并附 warning，避免消费方把无位号图元当缺件
- 引脚（`includePins: true`）：逐个 `sch_PrimitiveComponent.getAllPinsByPrimitiveId(id)`
- 返回器件位号、坐标、旋转、mirror、引脚坐标 / pinNumber
- 导线只返回数量，避免大结果

```json
{
  "page": "Main",
  "components": [
    {
      "primitiveId": "...",
      "designator": "U1",
      "x": 400,
      "y": 300,
      "rotation": 0,
      "pins": [{ "pinNumber": "1", "x": 380, "y": 300 }]
    }
  ],
  "wireCount": 42
}
```

#### `place_component`

放置库里的已有器件到当前原理图页（新建库条目用 `eda_library create_device / create_footprint / create_symbol`）：

- v4.1.83+：`sch_SourcePrimitiveComponent.add({ projectId, schematicName, pageName, libraryUuid, name, x, y, rotation?, mirror?, subPartName?, designator? })`
  - 三段定位由活动图页反查（与 `add_wires` 同一套 `resolveSourceContext`），也可用入参 `projectId` / `schematicName` / `pageName` 覆盖
  - Source add **按 `libraryUuid` + `name` 解析器件**，`deviceUuid` 不在 AddOptions 里：工具先 `lib_Device.get(deviceUuid, libraryUuid)` 取名称（读不到只给 warning）；解析不到名称时 Source 分支报 `PLACE_FAILED` 并转入画布降级，也可直接传 `name` 覆盖
  - 写入后约 1 秒才反映到网表 / DRC
- Source 失败（含 ToolError）：不再直接抛出，降级画布 `sch_PrimitiveComponent.create(device, x, y, subPartName, rotation, mirror)`，warning 里保留 Source 的错误；两条路都没拿到 primitiveId 才报 `PLACE_FAILED`
- 必须带 `libraryUuid` + `deviceUuid`（`eda_library search_devices` 结果提供）+ 显式 `x/y`
- 放置后校验引脚：v4.1 用 `SCH_SourcePin.getGeometry`，v3.2 用 `getAllPinsByPrimitiveId`

#### `move_components`

- `designator → primitiveId` 解析
- `sch_PrimitiveComponent.modify(id, { x, y, rotation, mirror })`
- 修改后 `sch_PrimitiveComponent.get(id)` 回读
- 坐标必须有限；同一调用内 designator 不能重复

#### `add_wires`

- 优先 `sch_SourcePrimitiveWire.add({ projectId, schematicName, pageName, line, net? })`（v4.1.83+）：直接写工程源数据，不依赖画布；三段定位由活动图页反查（`getAllSchematicPagesInfo` → `parentSchematicUuid` → `getSchematicInfo().name`），也可用入参 `projectId` / `schematicName` / `pageName` 覆盖
- Source 返回 `{ ok: true, value: { primitiveId, net } }` / `{ ok: false, error }`；`ok:false` 直接报 `WIRE_FAILED`，不吞错
- 回退 `sch_PrimitiveWire.create(points, net, color?, lineWidth?, lineType?)`：浏览器版该画布接口只返回伪对象，工具用 `getAllPrimitiveId()` 前后计数校验，未新增导线报 `WIRE_FAILED`
- 只接受水平 / 垂直线段；坐标单位 10mil
- 端点落在引脚上才算连接；交叉默认不连通；T 接需要在交叉点形成共享端点
- `net` 可省略，但省略时由端点所在图元推断（Source 通道把网络名写到导线组；返回 `value.net` 为空即没连上网络，工具逐条带 warning 提示端点是悬空的，这种线不会出现在 `get_netlist`）
- Source 通道**不做端点吸附**：两端必须与引脚端点精确重合，否则不会连网；宁可按 `get_snapshot` 的引脚坐标精确重画，也不要指望近似坐标
- 写线后必须用 `eda_check({ action: "get_netlist" })` 验证（Source 写入约 1 秒后才反映到网表）

#### `add_net_label` / `add_net_flag`

- `add_net_label`：`sch_PrimitiveAttribute.createNetLabel(x, y, net)`（v4+）
- `add_net_flag`：`sch_PrimitiveComponent.createNetFlag(flagType, net, x, y)`
- `flagType`：`Power` / `Ground` / `AnalogGround` / `ProtectGround`
- 3.2 不支持 `createNetLabel` 时返回 `UNSUPPORTED_IN_VERSION`，不要静默改用其它图元

#### `set_designator`

修改原理图位号值，并可移动 / 旋转**位号文字**（x / y / rotation，lceda-pro 4.1.128 实测支持）：

```json
{
  "action": "set_designator",
  "items": [
    { "from": "R?", "to": "R1" },
    { "primitiveId": "...", "to": "R2" },
    { "designator": "U1", "x": 300, "y": 280, "rotation": 90 },
    { "designator": "U2", "rotation": 0 }
  ]
}
```

内部：

- `from` 可以传当前位号，也可以用 `primitiveId`
- 位号文字是器件的**属性图元**（Key === 'Designator'）：`sch_PrimitiveAttribute.getAllPrimitiveId(compId)` → `get(ids)` 按 Key 找到 → `sch_PrimitiveAttribute.modify(attrId, { x, y, rotation })`（beta，4.1.128 实测在；v3.2 ⚠️ 探测，缺失返回 `UNSUPPORTED_IN_VERSION`）
- 只改值走 `sch_PrimitiveComponent.modify(id, { designator: 'R1' })`；只移动 / 旋转不传 `to`
- 先解析所有目标，检查新位号在本图页 / 工程内唯一
- 修改后 `get()` 回读
- 批量时先全部校验，再统一写入；任一冲突则整体不写

注意：

- PCB 位号**值**由原理图同步，不要单独改 PCB 位号值；改完原理图后用 `eda_pcb import_changes` 同步
- PCB 位号文字的位置 / 旋转用 `eda_pcb set_designator`（见 §3.7），属画布摆放，可以独立调
- 位号重复、空字符串、非法字符直接拒绝

#### `delete_primitives`

- `designators` 和 `primitiveIds` 可以同时传；先解析 designator → primitiveId
- designator 不存在或重复时报错，不静默跳过
- 支持器件、导线、网络标签
- 删除后建议跑 `eda_check({ action: "get_netlist" })`

#### `import_changes`（从 PCB 导入）

从 PCB 反向导入变更到原理图：

```json
{ "action": "import_changes", "force": true, "pageName": "Main" }
```

- 当前激活的是原理图页就直接导入；否则按 `pageUuid` / `pageName` 打开并激活目标图页（找不到返回 `PAGE_NOT_FOUND`，都没传返回 `DOC_NOT_ACTIVE`）
- `sch_Document.importChanges(force)`
- `force: true` 跳过“导入更新”弹窗并等待完成
- **3.x 浏览器版**（3.2.217 r13 实测）：`sch_Document.importChanges` 忽略 `force`，弹出确认框后 Promise 一直不返回（挂起 >120s），工具在调用前直接返回 `UNSUPPORTED_IN_BROWSER`；原理图改动同步到 PCB 用 `eda_pcb import_changes`（该版本必弹确认框、需要用户介入：限时 5s 后返回 `pendingConfirmation: true`，用户点确认后用 `get_snapshot` 复核），反向导入到桌面客户端做
- **全量重导，会替换原理图侧内容**：导入前记录网络数 / 导线数（Protel2 按 `(` 块计网络），导入后 `waitForAllDocsConsistent` 再回读，返回 `netsBefore / netsAfter / wiresBefore / wiresAfter`；丢线或网络变少时附 warning，提示用 `eda_check get_netlist` 复核并补画。把原理图改动同步到 PCB 请用 `eda_pcb import_changes`
- `componentCount` 只统计有位号的真实器件（电源标志 / 端口不再计数）
- 返回 `pendingConfirmation: true` 时表示还在等待用户确认，不能当作已应用

#### 版本与原子性

- 显式坐标 + 画布 API 在 v3.2 / v4.1 都可用
- Source API 需 v4.1.83+：第一版一律画布 API，保证行为一致；Source 只用于 `eda_library` 的原理图 place 与 `sch_SourcePrimitiveComponent.replace` 副本替换
- 原理图没有 commandGroup；失败时返回 `partial: true` 与 `applied` 列表
- 大批量写入后按版本等待：v4.1.118+ `waitForAllDocsConsistent`，更早版本直接重试
- 读磁盘 / 关闭工程前的落盘等待：v4.1.106+ `waitForPersistReady`（`notApplicable: true` 视为成功），`eda_project close` 内置该等待
- 版本分支以 `eda_api` 运行时探测为准；Source（4.1.83+）与等待屏障（4.1.118+）门槛不同，不能统一按「4.1+」判断

### 3.9 `eda_check`

**目的**：把「写完必须验证」变成一次调用，覆盖原理图和 PCB。

```json
{ "action": "get_netlist", "format": "Protel2" }
{ "action": "get_netlist", "expect": [{ "pin": "U4-1", "net": "VCC_5V" }] }
{ "action": "run_drc", "target": "schematic", "strict": true }
{ "action": "run_drc", "target": "pcb", "strict": true, "includeGroups": true }
{ "action": "get_unrouted" }
```

内部：

- **网表**：`sch_Netlist.getNetlist('Protel2')` 或 `sch_ManufactureData.getNetlistFile`（后者存在性用 `eda_api` 确认）；超 60000 字符截断并提示用 `eda_export export_netlist` 落盘；**空网表**（还没有引脚连上网络）仍返回 `ok:true` + `empty:true`，但附 warning 说明，避免下游把空网表当成功；判定不能只看 `trim()`——Protel2 恒带 `PROTEL NETLIST 2.0` 头，工具先去掉空行、注释行（`*` / `;`）与只含格式名的头部行再判断。传 `expect` 时**不做文本解析**：原样返回网表 + `expect`，`match` 置 `null` 并附 warning，由 Agent 自行核对（网表格式随版本变化，工具侧解析很脆弱）
- **原理图 DRC**：
  - 先确保原理图已打开并激活
  - v4.1.118+ 先 `sch_Document.waitForAllDocsConsistent()`；更早版本直接调用后重试
  - `sch_Drc.check(strict, false, true)` 取详细错误数组
  - 按 `ISCH_DrcError.type` 区分 `fatalError` / `error` / `warn`
- **PCB DRC**：
  - 前置提示：move / delete 等写操作后未重建覆铜会出现大量假违规（实测 140 项）；`eda_check` 保持只读、不在内部重建，返回 warning 提示 Agent 先执行重建（`pour` / `start_auto_route` / `move_components` / `delete_primitives` 动作内部已自动重建）
  - v4.1.93+ 用 `pcb_Drc.checkDetailed({ includeGroups: true })`（门槛运行时用 `eda_api` 探测）
  - 返回 `IPCB_DrcResult { state, totalCount, failedItems, violations[] }`：`passed` 要求 `state === 'passed'` 且 `totalCount === 0`；`errorCount` 取 `totalCount`（不是数组长度）；`failedItems > 0` 或 `state` 为 `incomplete` / `checking` / `notChecked` 时置 `incomplete: true`，并给「结果不完整、不算通过」的 warning，绝不伪通过
  - `checkDetailed` 抛 `INCOMPLETE_RESULT` 时返回 `CHECK_INCOMPLETE` 失败，不能当作通过；其它失败降级到 `pcb_Drc.check`
  - 3.2 / 旧版本回退 `pcb_Drc.check(strict, false, true)`，再归一化分组结果
  - 归一化口径：严重级别取 `type ?? level ?? severity ?? state`（实测有分组结果给 `state:"failed"`），**除 `warn` / `warning` 外一律计 error**，`passed` 要求 error 为 0——曾因只认字面 `'error'` 把 `state:"failed"` 的 Import Changes 网表错误算成通过（伪通过）
- **未布线**：`pcb_Document.getRatlines()`（beta，实测存在，v4.1.93+ 返回 `{ items, nextCursor, hasMore, total }`，按 `limit: 500` 分页读全，最多 20 页；旧版本返回数组）。`getCalculatingRatlineStatus()` 的 `active` / `inactive` 是**飞线计算功能是否启用**，不是「正在计算」——只有 `inactive` 时才调 `startCalculatingRatline()` 并等 500ms，按钮本来就是 active 时不再启动。返回 `unroutedCount`（优先 `total`）/ `unrouted`（前 100 条）/ `truncated`；探测不到 `getRatlines` 时返回 `UNSUPPORTED_IN_VERSION`
- 等待：`waitForAllDocsConsistent`（v4.1.118+）只在**原理图编辑器激活**时可用，仅用于原理图侧；PCB 激活时返回 `ok:false, timeout:false`，是「不可用」不是超时；更早版本直接重试

返回：

```json
{
  "ok": true,
  "action": "run_drc",
  "target": "schematic",
  "passed": false,
  "errorCount": 2,
  "warningCount": 1,
  "total": 3,
  "violations": [
    { "type": "error", "code": "...", "message": "...", "primitiveIds": ["..."] }
  ]
}
```

- `violations` 最多 200 条；`type` / `code` / `message`（截断 500 字符）/ `primitiveIds`（最多 20 个）由各版本原始结构宽松归一化
- `passed`：`strict=false` 时 fatal + error 为 0；`strict=true` 时 warning 也计入

边界：

- `strict=true` 时 warning 也计为不通过；需要只看 error 时由 Agent 按 `type` 过滤。
- 原理图 DRC 作用于当前激活图页；`target: "schematic"` 不自动打开图页，未激活时按 §2.5 返回 `DOC_NOT_ACTIVE`。
- PCB DRC 的 `checkDetailed` 是 v4.1.93+；旧版本回退结果结构不同，统一归一化。
- `get_netlist` / `run_drc target: "schematic"` 需要当前激活的是原理图图页，`run_drc target: "pcb"` / `get_unrouted` 需要 PCB；类型不符返回 `DOC_NOT_ACTIVE`。

### 3.10 `eda_export`

**目的**：EDA 产出的文件统一从这里落盘：预设常用制造文件 + `call` 通用兜底。Agent 自己生成的内容不经过此工具。

```json
{ "action": "export_bom", "format": "csv", "path": "D:/work/bom.csv" }
{ "action": "export_gerber", "path": "D:/work/gerber.zip" }
{ "action": "export_pick_place", "format": "csv", "path": "D:/work/pnp.csv" }
{ "action": "export_step", "path": "D:/work/board.step" }
{ "action": "export_pdf", "path": "D:/work/sch.pdf" }
{ "action": "export_netlist", "format": "Protel2", "path": "D:/work/netlist.txt" }

{ "action": "save_file", "className": "pcb_ManufactureData", "method": "getBomFile",
  "args": ["MyBom", "csv"], "path": "D:/work/other.csv" }
```

内部：

- 预设 action → 接口映射（4.1.128 实测，均 beta）：

| action | PCB | 原理图 |
|---|---|---|
| `export_bom` | `pcb_ManufactureData.getBomFile` | `sch_ManufactureData.getBomFile` |
| `export_gerber` | `pcb_ManufactureData.getGerberFile`（一键 zip） | — |
| `export_pick_place` | `pcb_ManufactureData.getPickAndPlaceFile` | — |
| `export_step` | `pcb_ManufactureData.get3DFile`（注意类名，不是 getStepFile） | — |
| `export_pdf` | `pcb_ManufactureData.getPdfFile` | `sch_ManufactureData.getExportDocumentFile` |
| `export_netlist` | `pcb_ManufactureData.getNetlistFile` | `sch_ManufactureData.getNetlistFile` |
- `export_netlist` 的网表类型是 `getNetlistFile(fileName?, netlistType?)` 的**第二个**参数：调用参数为 `[fileName（默认 netlist）, format（默认 Protel2）]`，把 `format` 当 fileName 会得到不带类型后缀的文件
- `save_file` 为通用兜底：调用任意返回 File / Blob / 字符串 / 字节数组的接口，按 `path` 落盘（`className` / `method` / `args` 必填，`path` 可选，`fileName` 参数保留）；`className` 大小写不敏感（运行时是 `pcb_ManufactureData`，Agent 常写 `PCB_ManufactureData`，工具按类名不区分大小写解析）
- **`format` 先校验再调用**：BOM / 坐标的 `fileType` 只接受 `csv`（默认）/ `xlsx`；`export_netlist` 的 `format` 只接受 `ESYS_NetlistType`（Allegro / PADS / Protel2 / JLCEDA / EasyEDA / DISA）。4.1.128 浏览器版实测给 `getBomFile` 传非法 fileType（如把网表类型 `JLCEDA` 传进去）会阻塞渲染器、拖断扩展连接 2–4 分钟，所以必须在校验层拦截并返回 `INVALID_PARAM`
- 处理 BOM / 坐标文件的 UTF-16 LE + TSV
- 处理 Gerber zip、层设置、钻孔层
- 写入 `path`，返回绝对路径和大小
- `pdf` 默认当前激活文档：原理图用 `sch_ManufactureData`，PCB 用 `pcb_ManufactureData`；签名执行前用 `eda_api` 确认
- **浏览器版不支持 `export_pdf`**：4.1.128 实测 `getPdfFile` / `getExportDocumentFile` 会阻塞并导致扩展掉线（任务丢失，`TASK_UNKNOWN`），工具直接返回 `EXPORT_PDF_UNSUPPORTED_BROWSER`，引导改用 `eda_view take_screenshot`（4.x 浏览器版也可用 `render_page`；3.x 浏览器版 `render_page` 同样不可用），或在桌面版导出 PDF
- 覆盖：目标文件已存在时报 `SAVE_FAILED`（`saveFileToFileSystem` 不覆盖）；`overwrite: true`（默认 `false`）先删再写，仅桌面版
- 文档类型前置：`gerber` / `pick_place` / `step` 需当前激活 PCB；`bom` / `pdf` / `netlist` 原理图与 PCB 均可（接口不同）；类型不符返回 `DOC_TYPE_MISMATCH`

边界：

- 不传 `path` 时弹系统保存对话框。
- 浏览器版没有 `sys_FileSystem`：预设与 `call` 都返回 base64（超 256KB 写 `blobs/` 文件、返回 `path`），由 Agent 自己写盘；不再返回 `UNSUPPORTED_IN_BROWSER`。
- 网表内容级校验用 `eda_check({ action: "get_netlist" })`；本工具只负责落盘。
- 超 256KB 的结构化结果仍走桥接 `blobs/` 机制，返回 `path` + preview。


### 3.11 `eda_task`

**目的**：按 `taskId` 查询任务状态；「响应丢失 / TASK_TIMEOUT」后取回迟到结果的安全通道。

**入参**（必填）：

| 参数 | 类型 | 说明 |
|---|---|---|
| `taskId` | string | 任务 ID；来自失败响应里的 `taskId` 字段（桥接超时 / 连接中断响应都会带） |

**出参**：

```json
{ "taskId": "…", "state": "ok", "result": { "…": "迟到结果原样返回" } }
```

- `state`：任务在桥接侧的生命周期（queued / dispatched / claimed / running / ok / error / rejected / timeout / unknown / expired）
- `ok` → `result` 为完整迟到结果；`error` / `timeout` / `unknown` → `result` 内含 `error: { code, message }`
- 桥接侧任务表直接应答，不进任务队列、不占 EDA 往返
- 恢复链路：响应丢失或 `TASK_TIMEOUT` → 先 `eda_task` 取回结果再决定下一步；**写操作不要盲目重试**（会双重导入 / 重复铺铜）
- 长动作 600s 特判（`start_auto_route` / `import_changes` / `set_layers` / `take_screenshot_3d`）超时后同样走这里
- READ_ONLY


### 3.12 `eda_view`

**目的**：让 Agent 看见 2D 画布、原理图渲染图和 3D 预览，做视觉验证。

```json
{ "action": "take_screenshot", "path": "D:/work/current.png", "tabId": "..." }
{ "action": "take_screenshot_3d", "path": "D:/work/board-3d.png", "tabId": "...", "keepPreview": false }
{ "action": "render_page", "page": "Main", "format": "png", "path": "D:/work/sch.png" }
{ "action": "zoom_to_all" }
{ "action": "zoom_to_region", "x1": 0, "y1": 0, "x2": 4000, "y2": 3000 }
{ "action": "zoom_to_selected" }
```

内部：

- **2D 截图**：`dmt_EditorControl.getCurrentRenderedAreaImage(tabId?)`（beta）
- **原理图渲染图**：`sch_Document.renderRegion`（v4.1.83+，Source 信封），见下
- **3D 预览截图**：
  1. 确认目标是 PCB；`tabId` 省略时取当前激活 PCB
  2. `dmt_EditorControl.openPcb3DPreview(tabId?)`（v4.1.112+）
  3. `waitForDocumentReady(previewTabId)`
  4. `getCurrentRenderedAreaImage(previewTabId)`
  5. `keepPreview=false` 时用 `closeDocument(previewTabId)` 关闭预览
- **缩放**：`zoomToAllPrimitives()` / `zoomToRegion()` / `zoomToSelectedPrimitives()`

#### `render_page`

不依赖当前视口，直接把原理图图页（或指定区域）渲染成 png / svg 文件；与 `take_screenshot` 互补——后者截当前激活文档的可视区域。

- 接口：`sch_Document.renderRegion(options)`（v4.1.83+，Source 信封 `{ ok, value: File } | { ok: false, error }`），**要求工程已在前端打开**（否则 `PROJECT_NOT_FOUND`）
- 实测 4.1.128 浏览器版即使传了 `pageName`，图页未在编辑器打开时仍报 `DOCUMENT_NOT_ACTIVE`——不仅 `renderRegion`，区域自动拟合用的 `sch_PrimitiveComponent.getAll()` 也读「当前激活图页」，会先失败。所以工具在解析出目标页后**先 `openDocument` + `waitForDocumentReady` 激活目标页**（warning 说明），再做自动拟合与渲染；若 `renderRegion` 仍报未激活，再重试一次
- identity：`projectId`（当前工程 UUID）+ `schematicName` + `pageName` 三段；`page` 参数（名称 / UUID）缺省时取当前激活原理图页；名称重复返回 `AMBIGUOUS_PAGE`（同 `open_page` 约定）
- `options.region`：轴对齐矩形，单位 10mil；显式传 `x1 / y1 / x2 / y2` 时精确渲染，否则按器件坐标自动拟合（+100 边距，warning 说明；空页回退 A4 整页 0,0–1170×825）
- `options.format`：`png`（默认）/ `svg`；`options.width`：输出像素宽度（分辨率）
- 返回的 `File` 走 `saveImage` 落盘链路（与截图一致：桌面 `path` 直写 / 弹对话框，浏览器 base64 / blobs）
- v3.2：❌ → `UNSUPPORTED_IN_VERSION`

返回：

```json
{
  "ok": true,
  "path": "D:/work/board-3d.png",
  "width": 1600,
  "height": 900,
  "previewType": "3d",
  "previewTabId": "..."
}
```

边界：

- 2D / 3D 截图都是 beta；API 不存在或返回空 Blob 时返回 `UNSUPPORTED_IN_VERSION` / `PREVIEW_CAPTURE_FAILED`。
- `openPcb3DPreview` 需要 v4.1.112+，且目标必须是 PCB。
- `renderRegion` 需 v4.1.83+；Source 错误码（如 `PROJECT_NOT_FOUND`）原样透传，并提示工程必须已在编辑器打开。
- `render_page` 省略 region 时按器件包围盒自动拟合，导线 / 标签超出器件范围的部分可能被裁掉——需要精确边界时显式传 `x1 / y1 / x2 / y2`。
- `waitForDocumentReady` 不追踪 3D 模型资源加载进度；截图可能早于模型加载完成，工具需要重试几次（不要固定 sleep，重试总时长计入任务超时预算），仍为空则返回失败。
- 3D 预览页是只读页，不能用于图元读写；需要修改时先 `openDocument` 回到可编辑 PCB。
- 只截当前画布 / 当前预览，不做整页拼接。
- 落盘方式与 `eda_export` 一致：桌面版按 `path` 用 `sys_FileSystem` 写入；浏览器版没有 `sys_FileSystem`，图片转 base64 返回、由 Agent 自己写盘（超 256KB 走 `blobs/` 文件，Agent 解析后解码）。

### 3.13 `eda_order`

**目的**：统一封装 PCB / SMT / 元件 / Layout 的下单接口，默认只返回下单页 URL，不自动打开、不自动提交订单。v4.1.115 之前没有 URL 接口，只能在 EDA 内打开下单弹窗。

```json
{ "action": "order_pcb" }
{ "action": "order_smt" }
{ "action": "order_components" }
{ "action": "order_layout" }

{ "action": "order_pcb", "open": true }
```

参数约定：`open` / `confirm` 常驻 inputSchema；`confirm` 仅旧版本回退生效，URL 路径忽略。

#### 内部实现

优先使用 v4.1.115+ 的 URL 接口：

| action | API |
|---|---|
| `pcb` | `pcb_ManufactureData.getPcbOrderUrl()` |
| `smt` | `pcb_ManufactureData.getSmtComponentsOrderUrl()` |
| `components` | `pcb_ManufactureData.getComponentsOrderUrl()` |
| `layout` | `pcb_ManufactureData.getLayoutOrderUrl()` |

- **`layout` 原理图也支持**：原理图和 PCB 都通过当前 Board 关联定位，底层仍调用 `pcb_ManufactureData.getLayoutOrderUrl()`
  - 当前是原理图时，先通过 Board 找到关联 PCB
  - 需要时打开 / 激活该 PCB 再调用；不要要求用户先手动切到 PCB
  - 原理图没有关联 Board / PCB 时返回 `ORDER_NOT_ELIGIBLE`，提示先建 Board
- 原理图页的 `components` / `smt`：**已实测** `sch_ManufactureData.getComponentsOrderUrl` / `getSmtComponentsOrderUrl`（beta）存在，直接用；`layout` 无原理图接口，统一走 Board 关联的 PCB 调 `pcb_ManufactureData.getLayoutOrderUrl`。
- 浏览器版：`open: true` 依赖 `sys_Window.open`，不可用时返回 `UNSUPPORTED_IN_BROWSER`，仅返回 URL 由用户自行打开；旧版 `place*Order` 弹窗在浏览器版未验证，回退前先 `eda_api` 确认
- 私有化部署（`privateEdition: true`）：下单 URL 指向嘉立创云下单页，与私有化环境通常不匹配；返回 warning 提示确认下单环境，不静默返回 URL

- 这些接口静默执行：不弹窗、不检查 DRC、下单确认自动通过，返回下单页 URL
- 返回 `undefined` 表示未通过下单检查或未达成下单条件
- 编辑器不自动打开页面；`open: true` 时用 `sys_Window.open(url)` 打开

#### 旧版本回退

v4.1.115 之前没有 URL 接口，只能：

```js
pcb_ManufactureData.placePcbOrder(false, true)
pcb_ManufactureData.placeSmtComponentsOrder(false, true)
pcb_ManufactureData.placeComponentsOrder(false, true)
```

这些旧接口**不会直接打开网页下单页**，而是在 EDA 内打开下单弹窗，由用户在弹窗里继续确认和提交。
因此拿不到 URL，也无法在桥接侧拦截「最终提交」。

限制与处理：

- 旧接口没有 URL 返回值，不能当作下单成功凭证；`url` / `eligible` 字段为 `null`
- 弹窗一打开就是可见 UI 副作用，Agent 不得静默调用
- 必须显式 `confirm: true` 才允许调用；默认返回 `UNSUPPORTED_IN_VERSION`，
  并提示「当前版本需在 EDA 内下单弹窗完成，请升级到 v4.1.115+ 或用 EDA 菜单下单」
- 调用成功后返回 `{ ok: true, action, url: null, dialog: true, opened: true }`，
  明确告诉 Agent「已在 EDA 中打开下单弹窗，请让用户在弹窗内确认」，不要声称已下单成功
- 不在无用户确认时调用；调用前后都不自动提交订单

#### 安全与前置检查

下单是外部动作。第 1–3 条是**文档约定**（写进 AGENT-SKILL / SERVER_INSTRUCTIONS，由 Agent 客户端的写确认兜底），不是工具内硬校验——本插件无审批机制，工具侧无法强制：

1. 用户明确要求下单，Agent 不得自行发起（文档约定）
2. 先完成 `eda_check`（DRC / 网表）和 `eda_export`（BOM / Gerber / 坐标）（文档约定）
3. 确认当前工程、板子、BOM 版本正确（文档约定）
4. 默认 `open: false`，只返回 URL 给用户确认（工具行为）
5. `open: true` 需要用户再次确认（文档约定，由客户端写确认兜底）
6. 不在日志、返回值里暴露登录凭据（工具行为）

#### 返回

```json
{
  "ok": true,
  "action": "order_pcb",
  "url": "https://...",
  "opened": false,
  "eligible": true
}
```

未达成条件（检查不通过，非执行失败，见 §3.3）：

```json
{
  "ok": true,
  "action": "order_pcb",
  "eligible": false,
  "url": null,
  "warnings": ["下单检查未通过，请先完成 DRC / BOM 检查"]
}
```

执行阻断（如目标文档未激活）仍用 `ok:false` + `DOC_NOT_ACTIVE`。

## 4. 回归测试清单

| 场景 | 预期 |
|---|---|
| `eda_project list_projects` 多团队 | 返回个人 + 团队工程，不遗漏 |
| `eda_project list_projects` `limit` 过大 | 上限截断到 200 并附 warning；可用 `offset` 翻页（`hasMore`）；连接不断、心跳正常 |
| `eda_project list_projects` 深 offset | `offset:150` 只读本页属性，正常返回且连接不断（不再从头扫 449 个工程导致 `TASK_UNKNOWN`）；超时截断时带 `nextOffset` |
| `eda_project create_project` 默认 `withBoard` | 工程 uuid 非空；Board 带原理图 / PCB / 图页；`get_status` 切换成功 |
| `eda_project create_project` 自带文档（在线 / 浏览器版） | `createdBoard: false`；文档列表里只有 1 块板 / 1 个原理图 / 1 个 PCB / 1 个面板，没有重复；`board.schematicUuid` / `pcbUuid` / `pageUuid` 非空 |
| `eda_project create_project` 空工程（无文档） | `createdBoard: true`，`board` 字段完整；文档列表出现新建的板子 |
| `eda_project create_project` 重名 / 离线 | `PROJECT_CREATE_FAILED`，不重试、不打开同名工程 |
| `eda_project create_project` `fileFormat` 非法 | `INVALID_PARAM`（只接受 `eprj3` / `eprj2`） |
| `eda_project create_project` 在线模式传 `fileFormat` | 忽略该参数并附 warning，工程正常创建，不传 `fileFormat` 给 `createProject` |
| `eda_project open_page` 名称重复 | 返回候选，不自动猜 |
| `eda_api({ query })` 关键字检索 | 返回命中类 / 方法，可直接用于 `eda_call` |
| `eda_export save_file` 通用落盘 | 文件存在，内容与接口返回一致 |
| `eda_library list_libraries` | 返回系统 / 个人 / 工程 / 团队库列表 |
| `eda_schematic place_component` sch（4.1.83+ Source 分支） | 放置成功，回读坐标一致 |
| `eda_schematic place_component` sch（画布分支） | `sch_PrimitiveComponent.create` 成功 |
| `eda_pcb place_component` | 器件落在指定层 / 坐标 |
| `eda_check get_unrouted` | 未连接网络数与飞线一致 |
| `eda_pcb get_snapshot` | 返回组件平铺字段 + 小写 `primitiveId` / `designator`，`outlineIds` 与 `counts` 非空 |
| `eda_project get_status` | 返回当前工程 / 文档 / 图页 / Board 关联 |
| `eda_project open_project / save_document / close_document` | 状态切换正确 |
| `eda_export export_step / export_pdf / export_netlist` | 文件存在、可打开 |
| `eda_view zoom_to_*`、`eda_order order_components` | 冒烟：不抛错、返回结构完整 |
| `eda_check get_netlist` 正常 / 串网 | 返回原始网表与 `format`；传 `expect` 时 `match: null` + warning |
| `eda_check get_netlist` 空网表（只有 `PROTEL NETLIST 2.0` 头） | `empty:true` + warning，不把格式头当有效网表 |
| `eda_check run_drc` 原理图 | 返回 error / warning 分类 |
| `eda_check run_drc` PCB | 返回结构化违规；`INCOMPLETE_RESULT` 视为失败 |
| `eda_library search_devices` 个人 / 团队库 | 指定归属命中，非系统库允许无 LCSC |
| `eda_library search_devices` 系统库关键字 | 返回真实器件，`uuid` / `name` 非空；`supplierId` 取自 `otherProperty['Supplier Part']` |
| `eda_library search_devices` 0 命中 | `devices: []` + warning，不报错 |
| `eda_library search_devices` 返回记录全部无 uuid / name | `RESULT_MAPPING_FAILED`，不伪成功 |
| `eda_library batch_search_devices` 多关键词 | 每个词一组 `total` / `count` / `devices`，`offset` 生效 |
| `eda_library batch_search_devices` 接口缺失 / 调用失败（如 3.2 报 offline mode is not supported） | 逐词回退 `search_devices`，按词分组返回并带 warning；单查询分页无总数时 `total: null`；全部关键词都失败才抛第一个 `ToolError` |
| `eda_library search_footprints` | 搜索封装，返回 libraryUuid |
| `eda_library bind_footprint` | 器件封装绑定成功，回读一致 |
| `eda_library bind_footprint` 系统库器件 | 提示先 copy 到可写库 |
| `eda_library copy_entry` 系统库 → 工程库 | 返回新 UUID，可继续修改 |
| `eda_library copy_entry` 浏览器版 | 返回 `UNSUPPORTED_IN_BROWSER`，连接不掉线；`allowUnstable: true` 才实际调用 `lib_*.copy` |
| `eda_library copy_entry` 未打开工程 | 提示 project library 不可用 |
| `eda_library create_device` device 骨架（可写库） | 返回新 UUID，可继续 bind / modify |
| `eda_library create_device` 系统库目标 | 拒绝并提示先 copy |
| `eda_library create_device` API 不存在的版本 | UNSUPPORTED_IN_VERSION |
| `eda_library modify_entry` 参数写入 | 回读一致 |
| `eda_library create_footprint` 含焊盘 | 回读坐标 / 尺寸与传入一致 |
| `eda_library create_symbol` 含引脚 | 回读引脚编号 / 坐标一致 |
| `eda_library create_footprint` wizard 通道（SOP-8 向导） | 生成成功、`getRenderImage` 可目检 |
| `eda_library get_source / update_source` | 读回源码原文，改后写回；`getGeometry` 回读一致 |
| `eda_library update_source` 写回内容未变 | 返回 `ok` + `updated:false` + `unchanged:true` + warning，不报 `UPDATE_FAILED` |
| `eda_library update_source` 接口返回 true 但回读仍是旧值 | 报 `UPDATE_FAILED`（伪成功，靠回读比对识别） |
| `eda_library get_source / update_source` 接口缺失 | `UNSUPPORTED_IN_VERSION` |
| `eda_library render_entry` 封装渲染图 | 返回图片，尺寸非零 |
| 封装创建后 place + `eda_view take_screenshot` | 可放置、截图可目检 |
| `eda_library search_models3d` | 返回模型 uuid / libraryUuid |
| `eda_library bind_model3d` 器件 | 回读 association.model3D 一致 |
| `eda_library bind_model3d` 封装 v4+ | 回读封装 3D 模型一致 |
| `eda_order order_layout` 原理图 | 通过关联 Board 返回 URL |
| `eda_order order_layout` 无关联 PCB | 返回 ORDER_NOT_ELIGIBLE |
| `eda_order order_pcb / order_smt / order_components` | 返回 URL；未达成条件返回 eligible:false |
| `eda_order` 旧版本 | 未 confirm 时返回 UNSUPPORTED_IN_VERSION |
| `eda_export export_bom / export_gerber / export_pick_place` | 文件存在、编码正确 |
| `eda_export export_bom format:"JLCEDA"` | 返回 `INVALID_PARAM`（网表类型不能用于 BOM），不得触发渲染阻塞 |
| `eda_export export_bom` 默认 csv | 浏览器版返回 base64 / 桌面版落盘，均可解析 |
| `eda_pcb add_pour` 动态铜 | 覆铜边框存在，重建后铜皮生成 |
| `eda_pcb add_fill` 静态铜 | 填充存在，模式正确 |
| `eda_pcb get_stackup` | 返回层序 / 板厚 / 材料 |
| `eda_pcb set_layers` 2 → 4 | 内层出现，层数正确 |
| `eda_pcb set_stackup` alpha 不可用 | 返回 UNSUPPORTED_IN_VERSION |
| `eda_pcb set_stackup` 只传 thickness / 空 layers | 返回 `INVALID_PARAM`，要求整份 layers 数组 |
| `eda_order open` / `confirm` 传非布尔值（如 `"yes"`） | 返回 `INVALID_PARAM`，不打开任何页面 |
| `eda_pcb set_outline` 矩形 / 折线 | 板框点集正确，闭合 |
| `eda_pcb set_outline` 已有板框 | 默认 `OUTLINE_EXISTS`，`replaceExisting` 才替换 |
| `eda_pcb set_outline` `replaceExisting: true` | 返回 `deletedIds` 与替换前 `outlineIds` 一致 |
| `eda_pcb move_components` 单个 / 多个 | 回读坐标一致；`copperRebuilt: true` |
| `eda_pcb move_components` 板框外 | 默认拒绝并回滚 |
| `eda_pcb route_tracks` 折线 / 相交 | 段数、网络正确，记录分割 |
| `eda_pcb start_auto_route` 不传 optimization | 按 `engineUsed: 1` 执行；返回 `trackCount` / `viaCount` / `unroutedCount` / `attempts` |
| `eda_pcb start_auto_route` completed 但 0 导线 | 带 `AUTO_ROUTE_NO_TRACKS` warning；非 1 优化时自动降级重试一次 |
| `eda_pcb start_auto_route` 中途取消 | `ok:false` + ROUTE_CANCELLED，不提交走线 |
| `eda_pcb import_changes` 已有 PCB | 导入更新，位号 / 网络回读一致 |
| `eda_pcb import_changes` 无 PCB | 创建 Board 与 PCB 并导入 |
| `eda_pcb import_changes` 重复位号 | warnings 列出重复位号，提示按 primitiveId 删除后重跑 |
| `eda_pcb commit_command_group` 遗留组 | 提交成功，后续写操作不再 `CONFLICT` |
| PCB 写操作遇到遗留命令组 | 自动提交并重试一次，返回 `recoveredGroup` |
| `eda_pcb delete_primitives` 按位号 | 解析后删除，缺失 / 重复报错 |
| `eda_pcb delete_primitives` 按 primitiveIds | 走线 / 过孔删除成功 |
| 浏览器版 `eda_export` / `eda_view` | 返回 base64 / blobs path，不报错 |
| 浏览器版 `eda_order open:true` | 返回 UNSUPPORTED_IN_BROWSER，仅给 URL |
| `eda_schematic set_designator` | 位号更新，回读一致，重复拒绝 |
| `eda_schematic set_designator` 仅 x / y / rotation | 位号文字移动 / 旋转，回读一致 |
| `eda_pcb set_designator` | 位号文字移动 / 旋转，回读一致；不改值 |
| `eda_schematic import_changes` | PCB 变更导入原理图；返回 `netsBefore / netsAfter / wiresBefore / wiresAfter`，丢线附 warning |
| `eda_schematic import_changes` 导入后导线减少 | warning 说明被替换的导线数，`componentCount` 只含真实器件 |
| `eda_schematic delete_primitives` 按位号 | 解析后删除，缺失 / 重复报错 |
| `eda_pcb add_vias` 参数非法 | 报错，不落半成品 |
| `eda_schematic set_page_size` A4 → A3 | 尺寸切换成功，越界提示 |
| `eda_schematic set_page_size` 非法值 | 返回 INVALID_PARAM |
| `eda_schematic get_snapshot` | 返回器件、坐标、引脚；无位号的电源标志 / 端口单列 `otherPrimitives` |
| `eda_schematic move_components` | 回读坐标 / 旋转一致 |
| `eda_schematic add_wires` 端点命中引脚 | 网表连通 |
| `eda_schematic add_wires` 交叉 / 不共端点 | 不连通 |
| `eda_schematic add_net_label` / `add_net_flag` | 网络名生效 |
| v3.2 无 commandGroup | 返回 `partial`，不冒充原子 |
| `eda_view take_screenshot` 2D | 文件存在、尺寸正确 |
| `eda_view take_screenshot_3d` | 预览页打开、截图存在、可关闭 |
| `eda_view render_page` 自动区域 / 指定 region | 文件生成，内容与图页一致 |
| `eda_view render_page` 指定未激活图页 | 渲染前先打开目标页（区域自动拟合同样生效），渲染成功并带 warning |
| `eda_view render_page` v4.1.83 之前 / 工程未打开 | UNSUPPORTED_IN_VERSION / PROJECT_NOT_FOUND |
| `eda_script` 手动 commandGroup（try / catch 回滚） | 失败整体回滚 |
| `eda_script` 抛错 | 返回 `SCRIPT_ERROR`，message 带脚本行号 `line N:M`（N 与脚本内一致） |

## 5. 注意事项与待验证项

1. **PCB 几何校验**：板框挖孔、复杂轮廓、器件重叠只做基础校验。
2. **截图 API 是 beta**：2D / 3D 在浏览器、桌面的表现可能不同；3D 预览需 v4.1.112+，且模型资源加载可能晚于 `waitForDocumentReady`。
3. **原理图 DRC**：不同版本接口差异大，需真机验证。
4. **职责边界**：place_component 放置、move_components 移动、create_device / create_footprint / create_symbol 建库条目；`get_netlist` 返回原始网表（不解析比对）、`export_netlist` 落盘。
5. **极速布线 engineConfig**：字段随版本变化，实现前用 `eda_api` 查 `IPCB_AutoRouteEngineConfig`，无法确认时要求 Agent 显式传完整配置。
6. **导出默认路径**：沿用现有工作区规则，不新增默认目录。
7. **长任务与超时**：`start_auto_route` / `import_changes` / `set_layers` / `take_screenshot_3d` 超时预算 600s；执行器串行，长任务期间队列阻塞是已知取舍。
8. **待真机验证的签名**：`lib_Device.modify` 关联参数、`sch_SourcePrimitiveComponent.add` 选项键名、`sch_PrimitiveWire.create` 位置参数、`eda_project close_document` 的工程级关闭接口；失败时 EDA 报错透传，按报错修正。
9. **下单**：默认只返回 URL；旧版回退（confirm）在 EDA 内打开弹窗，由用户完成，不声称下单成功。

## 6. 附录：各工具 API 组合与 v3.2 降级矩阵

> 主通道 API 已在 lceda-pro 4.1.128 CLI 逐类核实（标注 beta 的为 beta 可见性）。
> v3.2 判定依据 `AGENT-SKILL.md` 版本可用性表：✅ 基线可用、❌ 不存在、⚠️ 现场用 `eda_api` 确认。
> 通用规则：主通道探测失败返回 `UNSUPPORTED_IN_VERSION`，不静默换成行为不同的另一条路。

### 6.1 `eda_context`

| 能力 | 主通道（4.1.128） | v3.2 降级 |
|---|---|---|
| 版本 | `sys_Environment.getEditorCurrentVersion()` | ✅ |
| desktop / browser | `isClient()` / `isWeb()` | ✅ |
| 私有化 / 发行版 | `isProPrivateEdition()` / `isJLCEDAProEdition()` / `isEasyEDAProEdition()` | ⚠️ 逐个探测，缺失置 `null` 不阻断 |
| mode | `isHalfOfflineMode()` 等环境方法 | ⚠️ |
| capabilities | 运行时探测（`sys_FileSystem` 等可用性） | ⚠️ 探测本身即降级路径 |
| selection / 工程结构 | 已移入 `eda_project`（见 §3.2） | — |

### 6.2 `eda_project`

| action | 主通道 | v3.2 降级 |
|---|---|---|
| `get_status` | `dmt_Project.getCurrentProjectInfo`（无活动文档时也读）+ `dmt_Schematic.getAllSchematicPagesInfo` / `dmt_Pcb.getAllPcbsInfo` + `dmt_Board.getCurrentBoardInfo` | ✅（Board 接口 ⚠️ 探测，缺失时从工程文档列表反查；3.2 无活动文档返回 `documents` 列表 `active:false` + warning） |
| `list_projects` | `dmt_Team.getAllTeamsInfo` → `dmt_Project.getAllProjectsUuid(teamUuid)` → `getProjectInfo` | ✅ |
| `create_project` | `dmt_Project.createProject`（含 `fileFormat` 枚举 `eprj3` / `eprj2`；在线模式 / 浏览器版不传；60s 超时 → `PROJECT_CREATE_TIMEOUT`）+ `waitForReady`（8s 上限）+ 回读 `getProjectInfo`（15s） + `openProject`（30s 超时）激活 + 文档列表探测（`getAllBoardsInfo` / `getAllSchematicsInfo` / `getAllPcbsInfo` / `getAllPanelsInfo`，有文档直接复用）+ 无文档时才 `dmt_Board.createBoard`（`withBoard` 默认 true）+ `createSchematicPage` 兜底 | 版本缺 `createProject` → `UNSUPPORTED_IN_VERSION`；`createBoard` 缺失只给 warning；就绪等待超时给 warning 改回读轮询；无个人工程空间需传 `teamUuid`；在线模式 `fileFormat` 忽略 + warning；文档列表接口缺失时退化为建 Board |
| `open_project` | `dmt_Project.openProject`；就绪等待 v4.1.79+ `waitForReady` / `getReadyState`（beta，轮询友好） | 就绪等待改轮询 `getCurrentProjectInfo` |
| `open_page` | 图页 UUID → `dmt_EditorControl.openDocument`（30s 超时）；v4.1.79+ `waitForDocumentReady`（8s 上限） | ✅ 接口本身；3.2 索引含 `waitForDocumentReady` 但实测永不 resolve → 8s 后返回 `ready:false` + warning，用 `eda_context` / `get_status` 确认 |
| `save_document` | `sch_Document.save` / `pcb_Document.save` | ✅ |
| `close_document` | 落盘等待 v4.1.106+ `sch_SourceDocument.waitForPersistReady` / `getPersistState`（beta） | 跳过等待 + warning；工程级关闭接口未见公开方法 ⚠️，第一版实现为逐个 `closeDocument` 已打开文档，探测不到整体关闭就部分完成 |

### 6.3 `eda_api`

| 模式 | 主通道 | v3.2 降级 |
|---|---|---|
| `query` | 桥接侧 `searchDocs`（无 EDA 往返） | 无差异 |
| 其余模式 | 扩展侧 `sys_Help.help` 渐进索引（扩展数据库 > 服务快照 > 内置索引） | ✅ 索引生成本身跨版本 |

### 6.4 `eda_library`

| action | 主通道（4.1.128 实测） | v3.2 降级 |
|---|---|---|
| `list_libraries` | `lib_LibrariesList.getSystemLibraryUuid` / `getPersonalLibraryUuid` / `getProjectLibraryUuid` / `getFavoriteLibraryUuid` / `getAllLibrariesList` | ⚠️ 逐个探测 |
| `search_devices` | v4.1.103+ `lib_Device.batchSearchDevices({ uid, queries })` | 回退 `lib_Device.search(key, libraryUuid)` ✅ |
| `batch_search_devices` | `lib_Device.batchSearchDevices({ uid, queries: [{ wd, limit, offset }] })`（v4.1.103+，最多 100 词） | 回退逐词 `lib_Device.search`（3.2.217 实测 batch 接口报 offline mode is not supported；每组带 warning，`total: null`） |
| `search_devices`（`lcsc` 参数） | `lib_Device.getByLcscIds` | ⚠️ / `searchByProperties` |
| `search_footprints` | `lib_Footprint.search` / `searchByProperties` | ⚠️ 探测（基线大概率 ✅） |
| `search_models3d` | `lib_3DModel.search` | ⚠️ 探测 |
| `bind_footprint` | `lib_Device.get` → `lib_Device.modify` → 回读 | ⚠️ 探测（beta） |
| `bind_model3d` | 器件 `lib_Device.modify`；封装 `lib_Footprint.modify` 第 7 参 model3D（v4+） | 封装绑定 ❌ → `UNSUPPORTED_IN_VERSION` |
| `copy_entry` | `lib_Device.copy` / `lib_Footprint.copy` | ⚠️ 探测（beta） |
| `create_device / create_footprint / create_symbol` 骨架 | `lib_Device.create`（含 association / property）/ `lib_Footprint.create`（含 model3D）/ `lib_Symbol.create` | ⚠️ 探测（beta）→ ❌ 时 `UNSUPPORTED_IN_VERSION` |
| `modify_entry` | `lib_Device.modify` / `lib_Footprint.modify` → 回读 | ⚠️ 探测（beta）→ ❌ 时 `UNSUPPORTED_IN_VERSION` |
| 几何通道 A（`create_footprint` / `create_symbol` 传 `wizard`，向导参数化） | `generateFootprintByWizard` / `generateSymbolByWizard`（v4.1.109+）+ `openInEditor`（或 `dmt_EditorControl.openLibraryDocument`）+ `waitForDocumentReady` | ❌ → `UNSUPPORTED_IN_VERSION` |
| 几何通道 B（`get_source` / `update_source`，文档源码直写） | `lib_Footprint/Symbol.openInEditor` + `updateDocumentSource`（beta）+ `sys_FileManager.getDocumentSource`；`get_source` 保留编辑页，`update_source` 写回后关闭 | ⚠️ 探测 → ❌ 时 `UNSUPPORTED_IN_VERSION` |
| `render_entry` | `lib_Footprint.getRenderImage` / 符号同族（beta） | ❌ 时回退 `place_component` + `eda_view take_screenshot` |

### 6.5 `eda_call`

- 通用执行通道（claim → 执行 → `toPlain`），与 EDA 版本无关，v3.2 无差异

### 6.6 `eda_script`

- 同 `eda_call`：通用执行通道，v3.2 无差异
- 脚本异常包装为 `SCRIPT_ERROR`，附带还原后的脚本行号（包装函数头 2 行已扣除），与 EDA 版本无关
- 原子批量（脚本内手动 commandGroup）：`pcb_Document.beginCommandGroup` / `commitCommandGroup` / `rollbackCommandGroup`（v4.1.93+，4.1.128 实测存在，另有 `undoLastCommandGroup` / `redoLastCommandGroup`）；v3.2 ❌ → 顺序执行 + `partial: true`

### 6.7 `eda_pcb`

| action | 主通道 | v3.2 降级 |
|---|---|---|
| `get_snapshot` | `pcb_PrimitiveComponent.getAll` → 平铺 `getState_*` 并补 `primitiveId` / `designator` 小写别名 + 板框（全量枚举 polyline / line 后按层 11 过滤，覆盖闭合折线与独立线两种形态；`outlines` / `outlineIds` / `outlineCount`）+ pours / fills / tracks / vias 数量统计（`getAllPrimitiveId`，失败仅 warning） | ✅ |
| `set_outline` | `pcb_MathPolygon.createPolygon` + `pcb_PrimitivePolyline.create`，失败回退逐段 `pcb_PrimitiveLine.create`；替换时按两种形态记录旧 ID 并删除，返回 `deletedIds` / `createdAs` / `outlineIds`；创建后回读不到 layer-11 图元报 `OUTLINE_FAILED` | ✅；无 commandGroup 时顺序执行 + `partial` |
| `add_pour` | `pcb_MathPolygon` + `pcb_PrimitivePour.create`；重建 `pcb_PrimitivePour.rebuildAllCopperRegions` / `rebuildCopperRegionsByLayer`（beta） | 创建 ✅；重建 ⚠️ 探测，失败给 warning |
| `add_fill` | `pcb_PrimitiveFill.create` | ✅（beta ⚠️） |
| `get_stackup` | `pcb_Layer.getStackup`（v4.1.93+） | ❌ → `UNSUPPORTED_IN_VERSION` |
| `set_layers` | `pcb_Layer.setTheNumberOfCopperLayers`（beta）+ `getAllLayers` 回读；等待用 `waitForReady` | ⚠️ 探测；等待改轮询 |
| `set_stackup` | alpha 探测（4.1.128 类清单未见公开方法） | ❌ → `UNSUPPORTED_IN_VERSION` |
| `move_components` | `pcb_PrimitiveComponent.modify` → `get` 回读；完成后 `rebuildAllCopperRegions`（`copperRebuilt`） | ✅；覆铜重建 ⚠️ 探测，失败给 warning |
| `route_tracks` | `pcb_PrimitiveLine.create(net, layer, x1, y1, x2, y2, width, false)` 逐段创建（4.1.128 实测签名；直线/圆弧均为导线），返回 `primitiveIds` | ✅（beta ⚠️） |
| `start_auto_route` | **按版本双实现**：4.1+ 走 `pcb_Document.startAutoRouting` / `getAutoJobStatus` / `cancelAutoJob` / `getAutoJobLog` / `clearRouting`（beta；默认 `optimization: 1`，completed 且 0 导线时自动用 1 重试；返回 `engineUsed` / `attempts` / `trackCount` / `viaCount` / `unroutedCount`；枚举 `EPCB_AutoRoutingOptimization`、engineConfig `IPCB_AutoRouteEngineConfig`）；3.x 走 `pcb_Document.autoRouting`（v3.2.150+；后台布线，调用可能快速返回 `RPC Call autoRouting Timed Out`，工具轮询导线 / 过孔数连续 3s 稳定后返回；`jobId:null`；`optimization 2` / `engineConfig` 降级并带 warning；`clearFirst` 直接删导线 / 过孔） | ⚠️ 版本表标 ⚠️；4.1+ 探测失败 → `UNSUPPORTED_IN_VERSION`；3.x 缺 `autoRouting` → `UNSUPPORTED_IN_VERSION` |
| `add_vias` | `pcb_PrimitiveVia.create(net, x, y, holeDiameter, diameter, …)`（孔径在前、外径在后；4.1.128 实测） | ✅ |
| `place_component` | `pcb_PrimitiveComponent.create({ libraryUuid, uuid }, layer, x, y)` | ✅ |
| `set_designator` | 位号文字：`pcb_PrimitiveAttribute.getAllPrimitiveId(compId)` → `get` 按 Key 找 Designator → `modify({ x, y, rotation })`（beta，4.1.128 实测） | ⚠️ 探测 → ❌ `UNSUPPORTED_IN_VERSION` |
| `delete_primitives` | 先枚举 `Component / Line / Via / Polyline / Pour / Fill` 的 `getAll()` 建立 id → 所属类映射，再按所属类 `delete`；删除后重新枚举校验，缺失 id 报 `notFound`；完成后 `rebuildAllCopperRegions` | ✅（beta ⚠️）；覆铜重建 ⚠️ |
| `import_changes` | `dmt_Board.createBoard` / `dmt_Pcb.createPcb` + `pcb_Document.importChanges`；等待 v4.1.79+ `waitForReady`；回读重复位号给 warning | ✅ 接口；等待改轮询 |
| `commit_command_group` | `pcb_Document.commitCommandGroup(groupId)`；写操作遇 `CONFLICT` 时 `withCommandGroup` 自动提交遗留组并重试一次（`recoveredGroup`） | ❌ → `UNSUPPORTED_IN_VERSION`（v4.1.93+） |

### 6.8 `eda_schematic`

| action | 主通道 | v3.2 降级 |
|---|---|---|
| `get_snapshot` | `sch_PrimitiveComponent.getAll` + `getAllPinsByPrimitiveId` | ✅ |
| `place_component` | v4.1.83+ `sch_SourcePrimitiveComponent.add` → 回退 `sch_PrimitiveComponent.create` | 画布分支 ✅ |
| `move_components` / `set_designator` | 改名：`sch_PrimitiveComponent.modify` → `get` 回读；位号文字移动 / 旋转：`sch_PrimitiveAttribute.getAllPrimitiveId(compId)` → 按 Key 找 Designator → `modify({ x, y, rotation })`（beta，4.1.128 实测） | 改名 ✅；文字移动 ⚠️ 探测 → ❌ `UNSUPPORTED_IN_VERSION` |
| `add_wires` | v4.1.83+ `sch_SourcePrimitiveWire.add({ projectId, schematicName, pageName, line, net? })`；回退 `sch_PrimitiveWire.create`（用 `getAllPrimitiveId()` 前后计数识别伪对象） | Source ❌ → 画布分支 ✅（3.2 浏览器版用线段数组格式；计数未增加时带 warning + `verified:false`，同网络导线会并入已有图元，用 `get_netlist` 确认） |
| `add_net_label` | `sch_PrimitiveAttribute.createNetLabel`（v4+） | ❌ → `UNSUPPORTED_IN_VERSION`（不静默换图元） |
| `add_net_flag` | `sch_PrimitiveComponent.createNetFlag`（另有 `createNetPort` 可后续扩展） | ⚠️ 探测 |
| `set_page_size` | `dmt_Schematic.modifySchematicPageTitleBlock`（beta）；`DOCUMENT_NOT_READY` 重试 3 次后返回 `PAGE_TITLE_BLOCK_NOT_READY`（API 新建图页 titleBlockData 恒为空，重试不会就绪） | ⚠️ 探测 |
| `delete_primitives` | `sch_PrimitiveComponent/Wire.delete`、`sch_PrimitiveAttribute.delete` | ✅ |
| `import_changes` | `sch_Document.importChanges` | 3.x 浏览器版弹出确认框后不返回（r13 实测 >120s），调用前直接 `UNSUPPORTED_IN_BROWSER` |
| 大批量（可选） | v4.1.83+ `sch_SourcePrimitiveComponent.*` | 画布逐条 ✅ |

### 6.9 `eda_check`

| action | 主通道 | v3.2 降级 |
|---|---|---|
| `get_netlist` | `sch_Netlist.getNetlist('Protel2')`；文件版 `sch_ManufactureData.getNetlistFile`；`expect` 原样回传 + `match: null`（不做文本解析） | `getNetlist` ✅；`getNetlistFile` ⚠️ |
| `run_drc`（target: schematic） | `sch_Drc.check`（beta）；前置 v4.1.118+ `sch_Document.waitForAllDocsConsistent`（仅原理图激活时可用） | ✅ check；等待改「读结果重试」 |
| `run_drc`（target: pcb） | v4.1.93+ `pcb_Drc.checkDetailed`；`INCOMPLETE_RESULT` → `CHECK_INCOMPLETE` 失败；其它失败回退 `pcb_Drc.check`；规则基线 `pcb_Drc.getCurrentRuleConfiguration` | 回退 `pcb_Drc.check`，再归一化 |
| `get_unrouted` | `pcb_Document.getRatlines`（beta，分页）+ `getCalculatingRatlineStatus` / `startCalculatingRatline` | ⚠️ 探测 → ❌ `UNSUPPORTED_IN_VERSION` |

### 6.10 `eda_export`

| action | 主通道（beta，4.1.128 实测） | v3.2 降级 |
|---|---|---|
| `export_bom` | `pcb/sch_ManufactureData.getBomFile`（UTF-16 LE + TSV） | ⚠️ 逐接口现场确认 |
| `export_gerber` | `pcb_ManufactureData.getGerberFile`（一键 zip，mm / 4:5） | ⚠️ |
| `export_pick_place` | `pcb_ManufactureData.getPickAndPlaceFile`（csv 单位 mm） | ⚠️ |
| `export_step` | `pcb_ManufactureData.get3DFile` | ⚠️ |
| `export_pdf` | `pcb_ManufactureData.getPdfFile` / `sch_ManufactureData.getExportDocumentFile`；浏览器版直接 `EXPORT_PDF_UNSUPPORTED_BROWSER`（接口阻塞导致扩展掉线） | ⚠️ |
| `export_netlist` | `pcb/sch_ManufactureData.getNetlistFile` | ⚠️ |
| `save_file` 兜底 | 任意返回文件的接口 + `path` 落盘 | 同左 |

### 6.11 `eda_task`

桥接侧任务表应答，不触 EDA API；v3.2 无差异。

### 6.12 `eda_view`

| action | 主通道（beta） | v3.2 降级 |
|---|---|---|
| `take_screenshot` | `dmt_EditorControl.getCurrentRenderedAreaImage` | ⚠️ 探测 → ❌ `UNSUPPORTED_IN_VERSION` |
| `take_screenshot_3d` | `openPcb3DPreview`（v4.1.112+）+ `waitForDocumentReady`；2D 预览页 `openPcb2DPreview` | ❌ → `UNSUPPORTED_IN_VERSION` |
| `render_page` | `sch_Document.renderRegion`（v4.1.83+，Source 信封；region 显式或按器件坐标自动拟合；目标页未激活时先 `openDocument` + `waitForDocumentReady`，仍报未激活再重试一次） | ❌ → `UNSUPPORTED_IN_VERSION` |
| `zoom_*` | `zoomToAllPrimitives` / `zoomToRegion` / `zoomToSelectedPrimitives` / `zoomTo`；PCB 侧 `navigateToRegion` / `zoomToBoardOutline` | ⚠️ 探测；缺失时跳过缩放仅截图 + warning |

### 6.13 `eda_order`

| action | 主通道（beta，4.1.128 实测四个 URL 全在） | v3.2 / 旧版降级 |
|---|---|---|
| `order_pcb` / `order_smt` / `order_components` / `order_layout` | `pcb_ManufactureData.getPcbOrderUrl` / `getSmtComponentsOrderUrl` / `getComponentsOrderUrl` / `getLayoutOrderUrl`；原理图元件 / SMT 用 `sch_ManufactureData.getComponentsOrderUrl` / `getSmtComponentsOrderUrl` | ❌（< v4.1.115）→ `confirm: true` 时 `placePcbOrder` / `placeSmtComponentsOrder` / `placeComponentsOrder`（EDA 内弹窗，⚠️ 现场确认） |
| `order_layout` | `pcb_ManufactureData.getLayoutOrderUrl`（经 Board 关联） | 同上 `place*Order` 弹窗 |
