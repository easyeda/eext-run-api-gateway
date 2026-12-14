---
name: easyeda-gateway
description: >-
  通过 Run API Gateway 的 MCP 服务操作嘉立创EDA专业版（EasyEDA Pro），读取和修改当前工程，
  查询 EDA API 文档，保存或导出文件。
  每次任务必须先读 eda_context 的版本，并用 eda_api 查询当前版本的
  API 与枚举，禁止照搬示例；v3.2.x 与 v4.1.x 可用 API 差异很大。
  必须把 Run API Gateway 注册为客户端常驻 MCP 服务，让 eda_* 成为可直接调用的原生工具，
  不要每次任务临时唤起。
  用于用户说「打开嘉立创EDA」「连接立创EDA」「打开EasyEDA」「桥接EDA」，或要求操作 EasyEDA / 嘉立创EDA 的原理图、PCB、封装、工程时。
---

# Run API Gateway

> **开工前先读 1.1：API 与 EDA 版本强相关，禁止照搬示例。**

用 MCP 操作嘉立创EDA专业版。先确保 `eda_*` 工具已注册，再按「标准工作循环」执行。

## 0. 唤起与连接

用户说「打开嘉立创EDA」「连接立创EDA」「打开EasyEDA」「桥接EDA」，或要求操作 EasyEDA / 嘉立创EDA 的原理图、PCB、封装、工程时：

1. 调用 `eda_context`，确认工程、文档和连接状态。
2. 如果返回 `EDA_NOT_CONNECTED`（EDA 扩展未连到桥接服务）或连接失败：
   - 先确认 `eda_*` 已注册为 MCP 工具；
   - **先看扩展状态面板**：显示「已连接」时不要刷新页面、重启网关或让用户重连，
     按 4.2 检查手动 HTTP 调用是否混入了扩展通道头；
   - 只有面板确实显示未连接时，才让用户点顶部菜单 **Run API Gateway → 开启桥接...**
     （或「设置...」），并保持状态面板打开或最小化；
   - 再重试。
3. 不要使用旧版 `easyeda-api` 技能的 WebSocket 桥接（49620-49629）或 `/execute`。
   如果用户同时安装了 `easyeda-api`，先询问是否移除或禁用。

## 1. 前置：注册并保持 MCP 工具

`eda_*` 是 MCP 工具，不是本机命令，也不是临时函数。必须写入客户端持久的 `mcpServers`：

`eda_context`、`eda_api`、`eda_api_search`、`eda_call`、`eda_batch`、`eda_script`、
`eda_save_file`、`eda_task_status`

### 工具速查

| 工具 | 用途 |
|---|---|
| `eda_context` | 工程、文档、图页、选中对象、EDA 版本、runtime（desktop/browser）、能力 |
| `eda_api` | 渐进查询命名空间 / 类 / 方法 |
| `eda_api_search` | 按关键字检索 API 索引 |
| `eda_call` / `eda_batch` / `eda_script` | 单次调用 / 批量调用 / 执行异步函数体 |
| `eda_save_file` | 调用返回文件的接口；传 `path` 直接落盘，不传弹保存对话框 |
| `eda_task_status` | 查询任务状态 |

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
- 客户端支持工具白名单 / 自动批准时，把 `eda_*` 加入。
- 客户端不能持久保存 MCP 配置：告诉用户如何添加，不要每次任务临时拼调用。

**兜底：手动 HTTP 调用（非首选）**

只有客户端确实无法注册 MCP 工具时才用：

1. 从 `endpoint.json` 取端口，从 `tokens.json` 取 `agent` 令牌。
2. `POST http://127.0.0.1:<port>/mcp`，Header 只带：
   - `Authorization: Bearer <agent token>`
   - `Content-Type: application/json`
   - `Accept: application/json, text/event-stream`
   **不要带 `X-Client-Id` / `X-Lease-Id`**（见 4.2）。
3. 长 JSON 写入临时文件（如 `tmp/mcp-call.json`），用 `curl --data @tmp/mcp-call.json`
   避免 shell 转义；每次 `tools/call` 的 `_meta.idempotencyKey` 用唯一值。
4. 遇到 `EDA_NOT_CONNECTED` 先核对扩展面板状态，不要急着让用户刷新页面或重启网关（见 4.2）。

```bash
# 请求体示例：tmp/mcp-call.json
# {"jsonrpc":"2.0","id":1,"method":"tools/call",
#  "params":{"name":"eda_context","arguments":{},
#            "_meta":{"idempotencyKey":"call-1720000000"}}}

curl -s "http://127.0.0.1:<port>/mcp" \
  -H "Authorization: Bearer <agent token>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  --data @tmp/mcp-call.json
```

**连接条件**

- EDA 扩展需要用户点菜单打开 Run API Gateway 面板后才会连接；服务进程在跑不等于 EDA 已连接。
- 只有你无法启动时（找不到 node、没有空闲端口、没有进程/写目录权限），才让用户运行
  `<服务目录>/start-gateway.bat`（macOS / Linux：`sh start-gateway.sh`），并保持窗口打开。

### 1.1 版本与 API 索引（开工前必读）

不同 EDA 版本可用 API 差别很大：v3.2.x 没有 `sch_Source*` / `waitFor*` 等 v4.1 API；
Source API 是版本能力，v4.1+ 浏览器同样可用。先看下表，再按门禁查询。

开工顺序：

1. `eda_context` 读 `eda.version`、`runtime`、`privateEdition`。
2. `eda_api` 确认类和方法真实存在；报错就是该版本没有，按表降级。
3. `eda_api_search` 的 `edaVersion` 与运行时不一致时，以 `eda_api` 的实时结果为准。

**版本可用性速查**

| 能力 / API | v3.2.x | v4.1.x | v3.2 替代 |
|---|---|---|---|
| `dmt_*` 工程 / 文档 / 图页（`getCurrentProjectInfo`、`getAllSchematicPagesInfo`、`openDocument`、`getAllProjectsUuid`、`getAllTeamsInfo`） | ✅ | ✅ | — |
| `sch_Primitive*` 画布（含 `getAllPinsByPrimitiveId`） | ✅ | ✅ | v3.2 首选；v4.1 优先 Source |
| `pcb_Primitive*` 画布 | ✅ | ✅ | — |
| `lib_*` / `LIB_Symbol` 系统库 | ✅ | ✅ | — |
| `sch_Netlist.getNetlist` | ✅ | ✅ | 枚举值仍要现场查 |
| `SCH_ManufactureData.getNetlistFile` | ⚠️ | ✅ | v3.2 先 `eda_api` 确认 |
| `pcb_Document.importChanges` / 命令组 | ✅ | ✅ | — |
| `dmt_EditorControl.openDocument` / `activateDocument` | ✅ | ✅ | — |
| `dmt_Project.waitForReady` | ❌ | v4.1.79+ | 轮询工程树 / `eda_context` |
| `dmt_EditorControl.waitForDocumentReady` | ❌ | v4.1.79+ | `eda_context` 确认 |
| `sch_Source*`（Component / Wire / Pin） | ❌ | v4.1.83+ | `sch_Primitive*` |
| `SCH_SourcePin.getGeometry` | ❌ | v4.1.91+ | `getAllPinsByPrimitiveId` |
| `sch_SourceDocument.waitForPersistReady` | ❌ | v4.1.106+ | 直接读结果 |
| `sch_Document.waitForAllDocsConsistent` | ❌ | v4.1.118+ | 读 DRC / 网表重试 |
| `pcb_Document.beginCommandGroup` / `commitCommandGroup` / `rollbackCommandGroup` | ❌ | v4.1.93+ | v3.2 直接 `pcb_Primitive*` 批量创建 |
| `pcb_Document.startAutoRouting` / `getAutoJobStatus` | ⚠️ | ✅ | v3.2 先 `eda_api` 确认 |

✅ = v3.2 基线 API（类存在，具体方法仍要 `eda_api` 确认）；❌ = v3.2 没有；
⚠️ = 不要假设，必须现场查。

**硬性门禁（跳过即禁止继续）**

第一次 `eda_call` / `eda_batch` / `eda_script` 前必须完成：

- [ ] `eda_context` 读取 `eda.version`
- [ ] 每个用到的类都调用 `eda_api` 且返回成功
- [ ] 每个用到的方法都调用 `eda_api`，确认参数、是否异步、返回值
- [ ] 每个枚举参数都用 `eda_api` 查成员，禁止凭记忆写数字或字符串
- [ ] 确认没有在 v3.2 上调用 Source / wait 系列

没查就调用属于违规，必须先停下来查。

## 2. 标准工作循环

1. `eda_context`，确认工程和当前文档。
2. 需要操作画布 / 文档层 API 时，先用**图页 UUID** 调 `dmt_EditorControl.openDocument(...)`；
   v4.1.x 再 `waitForDocumentReady(tabId)`，v3.2 直接用 `eda_context` 确认当前文档。
3. 按 1.1 完成门禁（查类、方法、枚举）后再调用。
4. 执行：单次用 `eda_call`，多次用 `eda_batch`，结构化调用无法完成时用 `eda_script`。
5. 使用下面「等待屏障」中对应的一项，不要用固定 sleep；v3.2 没有等待屏障，读结果后按需重试。
6. 读取结果、DRC 或网表验证；不要只看 `ok:true`。
7. 保存文档并导出文件到用户工作区。

## 3. API 用法与规范

### 3.1 查询 API 与枚举（开工门禁）

门禁见 1.1。查询方式：

- **查类型总览**：`eda_api({})` 或 `eda_api({ namespace })`
- **查类方法列表**：`eda_api({ className })`
- **查参数、返回值、是否异步、示例**：`eda_api({ className, methodName })`
- **查枚举成员**：`eda_api({ className: 'EPCB_LayerId' })`，读 `values` / `writeAs`；参数用成员，不写数字
- **查当前版本是否存在**：`eda_api` 返回 `error` / `hint` 即没有，按 1.1 表降级，不要重复调用
- **批量 / 脚本**：`eda_batch` / `eda_script` 内每一步同样先查，不能因为批量跳过

**调用参数**：`eda_call` / `eda_batch` / `eda_save_file` 都用 `className`（不是 `class`）。

`eda_call`：

```json
{ "className": "dmt_Team", "method": "getAllTeamsInfo", "args": [], "intent": "获取团队列表" }
```

`eda_batch`：

```json
{ "calls": [{ "className": "dmt_Team", "method": "getAllTeamsInfo", "args": [] }], "intent": "获取团队列表" }
```

### 3.2 工程与文档

**打开文档**：传图页 UUID，不是文档 UUID。

- 原理图图页：`dmt_Schematic.getAllSchematicPagesInfo()[].uuid`
- PCB：`dmt_Pcb.getAllPcbsInfo()[].uuid`
- 不要传 `dmt_SelectControl.getCurrentDocumentInfo().uuid`，可能打不开
- `openDocument` 返回 tab id；`activateDocument` 传 tab id
- 跨原理图 / PCB 操作前，先激活目标文档

**查找工程**：先取团队，再取工程 UUID。

1. `dmt_Team.getAllTeamsInfo()` → `team.uuid`
2. `dmt_Project.getAllProjectsUuid(team.uuid)`
3. `getProjectInfo(uuid)` 按名称匹配

`getAllProjectsUuid()` 无参拿不到数据；`team.uuid` 是团队路径，不是 `getCurrentProjectInfo().teamUuid` 的哈希。

**等待屏障**：全部 v4.1+，v3.2 没有。

| 接口 | 版本 | 等待什么 | 何时用 |
|---|---|---|---|
| `sch_SourceDocument.waitForPersistReady({ projectId, timeoutMs })` | v4.1.106+ | Source 数据落盘 | Source 写入后、读磁盘文件、关闭工程前 |
| `sch_Document.waitForAllDocsConsistent()` | v4.1.118+ | 画布 / 拓扑重建 | DRC、网表、区域查询、截图前 |
| `dmt_Project.waitForReady()` | v4.1.79+ | 工程树 | 创建 / 打开工程后读工程树 |
| `dmt_EditorControl.waitForDocumentReady(tabId)` | v4.1.79+ | 文档打开完成 | `openDocument()` 后操作该文档 |

- **落盘等待**：`waitForPersistReady` 可传 `docIds`；`timeoutMs` 默认 30000、上限 120000；云端工程返回 `{ notApplicable: true }` 视为成功
- **画布等待**：`waitForAllDocsConsistent` 只在原理图编辑器激活时可用；PCB 激活时返回 `ok:false, timeout:false`，是“不可用”不是超时
- **非阻塞查看**：`getPersistState({ projectId })`，`pendingDocs` 为空且 `pendingManifest=false` 表示空闲
- **浏览器超时**：`waitForDocumentReady` 超时后改用 `eda_context` 确认当前文档，不要连续重试或重启网关
- **v3.2 降级**：没有等待屏障，直接读结果 / DRC / 网表验证

### 3.3 原理图

**批量修改**：优先 Source API（v4.1.83+，与 runtime 无关；v4.1+ 浏览器可用；v3.2 用画布）。

- 写入：`sch_SourcePrimitiveComponent.add/update/remove`、`sch_SourcePrimitiveWire.add`
- 读引脚：`SCH_SourcePin.getGeometry`（v4.1.91+）
- 不依赖打开页面；每次显式传 `projectId` / `schematicName` / `pageName`
- v3.2 私有化浏览器实测 Source 会 `TASK_TIMEOUT` 并导致 `EDA_NOT_CONNECTED`；改用 `getAllPinsByPrimitiveId`，一次只读一个器件

**放置器件**：先查系统库和符号几何。

- 系统库：`lib_LibrariesList.getSystemLibraryUuid()`
- 查找：`lib_Device.search()` / `getByLcscIds()`，用返回的 `libraryUuid` / `name`
- 符号：`LIB_Symbol.getGeometry`；`x` / `y` 是锚点，不是体中心
- 放置后校验引脚：v4.1 用 `getGeometry`，v3.2 用 `getAllPinsByPrimitiveId`
- 不要硬编码 `libraryUuid` / 器件名；半离线模式系统库查询会用在线数据

**连线**：端点来自引脚几何，避免串网。

- 线段只能水平或垂直；只有引脚是端点才连接；交叉不算连接；T 接先拆线
- 不同网络的导线端点不能重合，端点相碰会合并网络（实测 VCC_5V 与 USB1_VBUS 短接）
- 写线后必须读网表逐引脚核对：`sch_Netlist.getNetlist('Protel2')` 或 `sch_ManufactureData.getNetlistFile(...)`；`ok:true` 只代表写入成功，不代表连接正确

**刷新时序**：Source、网表、DRC 异步刷新，约 1 秒后再读；批量写入后统一等待一次，不要把旧快照当失败。

### 3.4 PCB

**导入变更**：先确认器件有封装。

- 原理图和 PCB 关联到同一 Board；打开 PCB 并等待就绪（v4.1+ `waitForDocumentReady`；v3.2 用 `eda_context` 确认）后，`pcb_Document.importChanges(undefined, true)`
- 无 Footprint 时导入可能失败或无变化
- 批量绑定：`lib_Device.getByLcscIds()` + `sch_SourcePrimitiveComponent.replace({ primitiveId, libraryUuid, name, projectId, schematicName, pageName })`；参数不全会失败
- 绑定后 v4.1+ 等 `waitForAllDocsConsistent`，v3.2 直接读状态后重试

**绘制**：统一用 `pcb_Primitive*`；批量快速创建用 commandGroup（v4.1.93+ beta）。

- 批量创建：`beginCommandGroup(name)` → 连续 `pcb_Primitive*` 写入 → `commitCommandGroup(groupId)`；失败用 `rollbackCommandGroup(groupId)` 整组撤销
- 命令组减少画布刷新，适合一次创建多个器件 / 走线；同一时间只允许一个打开的命令组
- v3.2 没有 commandGroup，直接逐次调用 `pcb_Primitive*`
- 修改前先 `getAll` 读取当前状态，不要假设空板

**板框坐标**：矩形用左上角，Y 向上为正。

- `pcb_MathPolygon.createPolygon(['R', x, y, w, h, 0, 0])` 的 `(x, y)` 是左上角，下边是 `y - h`
- 例：`['R', 2000, 1000, 2165.3543, 1377.9528, 0, 0]` 的真实范围是 `x=2000..4165.3543`、`y=-377.9528..1000`
- 判断器件是否在板框内，从板框源数组读真实范围，不要硬编码边界
- `startAutoLayout()` 把器件放在 Y 负值区域正常，不要因为负坐标平移居中

**自动布局 / 布线**：异步作业，轮询 job。

- `startAutoLayout()` / `startAutoRouting()` 立即返回 jobId；用 `getAutoJobStatus(jobId)` 轮询，`getAutoJobLog(jobId)` 看日志
- jobId 形如 `autoroute-N` / `fe-auto-xxxxx`
- 进度停在 3% 不一定卡死；迭代式 30 轮约 8–10 分钟，观察日志收敛

**极速布线**：优先 `optimization: 2`，重布前清旧线。

- 无参 `startAutoRouting()` 是迭代式，慢且可能 `partial: true`
- `startAutoRouting({ optimization: 2, existingPrimitiveMode: 'remove', engineConfig: {...} })` 通常秒级完成
- 重布前用 `pcb_Document.clearRouting('all')`；改布局必须重布

**engineConfig 约束**：

- `layers` 必须是数组，每项带数字 `id`（2 层板示例：`[{ id: 1, dir: 'V' }, { id: 2, dir: 'H' }]`）
- `rules` 单位 mil（如 width 10、clearance 6、via `{ d: 24, h: 12 }`），先从 `pcb_Drc.getCurrentRuleConfiguration()` 读
- `classes` 配网络线宽优先级；`pairClasses` + `extraPairs` 配差分对
- `pours` 自动生成 GND 覆铜边框（比板框外扩 20mil），无需手工 `pcb_PrimitivePour.create`

**覆铜与 DRC**：改布局 / 清线后先重建覆铜再 DRC。

- 顺序：`rebuildAllCopperRegions()` → `pcb_Drc.checkDetailed({ includeGroups: true })`
- 漏掉重建会出现大量假违规（实测 140 项，重建后只剩 2 项真实间距告警）

### 3.5 坐标与单位

原理图和 PCB 的单位不同，混用会放错位置。

- 原理图：单位 10mil，原点在图页左下，Y 向上，A4 为 1170×825
- PCB：单位 mil；`layerId` 1 是顶层，11 是板框；角度按 API 逆时针为正

### 3.6 文件与导出

**写入方式**：EDA 生成的文件用 `eda_save_file`；Agent 自己生成的内容直接用自己的文件系统写，不走 MCP。

- `eda_save_file`：传 `path` 直接写入；不传弹系统保存对话框
- `saveFileToFileSystem` 不覆盖，已存在先 `deleteFileInFileSystem`
- Blob / File 用 `eda_save_file` + `path` 直接落盘

**浏览器版**：不能写本地文件系统。

- 判断：`runtime === "browser"`（等价 `isClient=false`），`capabilities.systemApi=false / saveFile=false`
- 不要调用 `sys_FileSystem.saveFile` / `saveFileToFileSystem`；需要 EDA 产出的文件时用
  `eda_script` 返回 base64，再自己写盘
- `eda_script` 直接返回 File 只给 `{ __blob: true, name, size, type }` 摘要；在脚本内转 base64 再返回：
  ```text
  const f = await eda.pcb_ManufactureData.getGerberFile('Board_Gerber');
  const bytes = new Uint8Array(await f.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { name: f.name, size: f.size, b64: btoa(bin) };
  ```

**大结果**：超过 256KB 时工具返回 `{ __largeResult: true, path, bytes, preview }`；完整 JSON 已写入 `path`，直接用文件系统读取，不再分页。

**CSV / BOM**：不是普通 UTF-8。

- `getBomFile(name, 'csv')`、`getPickAndPlaceFile(name, 'csv', 'mm')` 返回 **UTF-16 LE + TSV（带 BOM）**；按 UTF-8 或逗号解析会乱码
- 用上面的 base64 方案落盘；`getGerberFile` 默认按一键导出返回 zip（mm、4:5、板内实际使用层 + 钻孔层），zip 里的 `Drill_PTH_Through_Via.DRL` 可确认钻孔层

### 3.7 批量、验证与下单

大批量分批执行，每步验证。

- 大批量操作按 20–25 个一组，用 `eda_batch` 或 `eda_script`
- 写线、改连接后按 3.3 读网表逐引脚核对，不能只凭 `ok:true`
- 长操作先告诉用户；每步检查返回值，完成后调用 `sch_Document.save()` / `pcb_Document.save()`，并确认导出文件存在
- `pcb_ManufactureData` / `sch_ManufactureData` 的下单 URL 接口会生成真实订单数据；先征得用户同意，默认只返回 URL，不自动打开网页

### 3.8 常用类

| 类别 | 用途 | 常用类 |
|---|---|---|
| 工程 / 文档 | 创建、打开工程，管理文档、标签页和编辑器 | `DMT_Project`、`DMT_EditorControl`、`DMT_Schematic`、`DMT_Pcb`、`DMT_Board` |
| 器件库 | 查系统库、搜索器件、读取符号几何 | `LIB_LibrariesList`、`LIB_Device`、`LIB_Symbol` |
| 原理图 Source | 不打开页面直接增删改器件、连线、读取引脚 | `SCH_SourcePrimitiveComponent`、`SCH_SourcePrimitiveWire`、`SCH_SourcePin`、`SCH_SourceDocument` |
| 原理图文档 / 检查 / 导出 | 等待画布重建、DRC、网表 / BOM / 图片 | `SCH_Document`、`SCH_Drc`、`SCH_ManufactureData` |
| PCB | PCB 文档、图元绘制、DRC、制造文件、网络 | `PCB_Document`、`PCB_Primitive*`、`PCB_Drc`、`PCB_ManufactureData`、`PCB_Net` |
| 文件 / 环境 | 本地文件读写、版本 / 运行模式探测 | `SYS_FileSystem`、`SYS_Environment` |

原理图 Source 类仅 v4.1.83+；v3.2 用 `sch_Primitive*`。表内其余类的方法仍要 `eda_api` 确认。

## 4. 连接与排错

### 4.1 连续调用返回同一结果

- 手动拼 MCP `tools/call` 时，给 `params._meta['claudecode/toolUseId']` 或 `_meta.idempotencyKey` 一个唯一值
- 原生工具调用由客户端自动带；手动 HTTP / 脚本调用建议也带，避免旧版桥接命中第一次的任务缓存
- 当前桥接在缺少幂等键时不再复用旧结果；仍看到重复结果时先检查这个键
- 手动调 `/mcp` 只带 `Authorization`、`Content-Type`、`Accept`，**不要带 `X-Client-Id` / `X-Lease-Id`**；长 JSON 用 `--data @tmp/call.json`

### 4.2 连接与异常恢复

`EDA_NOT_CONNECTED` 表示 **扩展与桥接服务断开**。先看扩展状态面板和 `/v1/health`，再决定恢复方式，不要一律让用户刷新或重启：

| 现象 | 判断 | 处理 |
|---|---|---|
| 面板显示未连接、`/v1/health` 不通、服务窗口已退出 | 网关进程异常 | 重新运行 `node bridge.mjs` 或 `start-gateway.bat`，再让扩展重新连接 |
| 面板仍显示「已连接」、health 正常，但工具 `TASK_TIMEOUT` / `EDA_NOT_CONNECTED`，或报 `undefined.forEach` 等扩展内部错误 | 扩展内部异常（如 `SCH_SelectControlUtil`），网关健康也救不回来 | 浏览器版刷新页面（F5）；桌面客户端重开 EDA 窗口 / 重启客户端。重启网关无效 |
| 面板已连接，只有手动 HTTP 调用报 `EDA_NOT_CONNECTED` | 多半是手动调用混入了扩展通道头 | 去掉 `X-Client-Id` / `X-Lease-Id`，见 v4.1 |

- **长任务前**：先确认连接（`/v1/health` 或 `eda_context`）；会话中断可能导致后台进程退出
- **私有化浏览器版**：内网 / 私有 origin 自动允许；公网自定义域名首次需输入服务窗口的 6 位配对码，之后保存令牌
- **私有化专属客户端**：`runtime=desktop`、`privateEdition=true`、仅在线模式；系统接口正常
