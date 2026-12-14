---
name: easyeda-gateway
description: >-
  通过 Run API Gateway 的 MCP 服务操作嘉立创EDA专业版（EasyEDA Pro），读取和修改当前工程，
  查询 EDA API 文档，保存或导出文件。
  必须把 Run API Gateway 注册为客户端常驻 MCP 服务，让 eda_* 成为可直接调用的原生工具，
  不要每次任务临时唤起。
  用于用户说「打开嘉立创EDA」「连接立创EDA」「打开EasyEDA」「桥接EDA」，或要求操作 EasyEDA / 嘉立创EDA 的原理图、PCB、封装、工程时。
---

# Run API Gateway

> **开工前必读：先读 API 索引，再按版本选择 API。**
> 本 Skill 的 API 建议以 **EDA 4.1.x** 为主；**3.2.x 缺少大量 4.1 API（尤其 `sch_Source*`、
> `waitFor*`）**。每次任务先 `eda_context` 读 `eda.version`，再用 `eda_api_search` /
> `eda_api_class` 确认当前版本是否真的有该 API；不存在就用画布 API 或旧接口，
> 不要直接照搬下面的示例。

用 MCP 操作嘉立创EDA专业版。先确保 `eda_*` 工具已注册，再按「标准工作循环」执行。

## 0. 唤起与连接

用户说「打开嘉立创EDA」「连接立创EDA」「打开EasyEDA」「桥接EDA」，或要求操作 EasyEDA / 嘉立创EDA 的原理图、PCB、封装、工程时：

1. 回复 `📋 EasyEDA Session`，把会话标题设为 EasyEDA Session。
2. 调用 `eda_context`，确认工程、文档和连接状态。
3. 如果返回 `EDA_OFFLINE` 或连接失败：
   - 先确认 `eda_*` 已注册为 MCP 工具；
   - **先看扩展状态面板**：显示「已连接」时不要刷新页面、重启网关或让用户重连，
     按 4.14 检查手动 HTTP 调用是否混入了扩展通道头；
   - 只有面板确实显示未连接时，才让用户点顶部菜单 **Run API Gateway → 开启桥接...**
     （或「设置...」），并保持状态面板打开或最小化；
   - 再重试。
4. 不要使用旧版 `easyeda-api` 技能的 WebSocket 桥接（49620-49629）或 `/execute`。
   如果用户同时安装了 `easyeda-api`，先询问是否移除或禁用。

## 1. 前置：注册并保持 MCP 工具

`eda_*` 是 MCP 工具，不是本机命令，也不是临时函数。必须写入客户端持久的 `mcpServers`：

`eda_context`、`eda_api_overview`、`eda_api_search`、`eda_api_class`、`eda_api_method`、
`eda_call`、`eda_batch`、`eda_script`、`eda_save_file`、`eda_export_file`、
`eda_task_status`、`eda_blob_get`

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
   **不要带 `X-Client-Id` / `X-Lease-Id`**：这两个是扩展长轮询通道的头，混用会让请求落到
   没有 EDA 会话的通道，实测出现“假离线” `EDA_OFFLINE`。
3. 长 JSON 写入临时文件（如 `tmp/mcp-call.json`），用 `curl --data @tmp/mcp-call.json`
   避免 shell 转义；每次 `tools/call` 的 `_meta.idempotencyKey` 用唯一值。
4. 遇到 `EDA_OFFLINE` 先核对扩展面板状态，不要急着让用户刷新页面或重启网关（见 4.14）。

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

Skill 里的 API 建议以 **4.1.x** 为主，不同 EDA 版本可用 API 差别很大：

- **3.2.x** 缺少大量 4.1 API，尤其是 `sch_Source*` 和 `waitFor*` 系列。
- **4.1.x** 才逐步加入 Source API 和等待屏障。
- 不要因为 Skill 提到某个 API 就直接调用；先确认当前版本存在。

开工顺序：

1. `eda_context` 读 `eda.version`、`runtime`、`privateEdition`。
2. 用 `eda_api_overview` / `eda_api_search` 找类，用 `eda_api_class` / `eda_api_method`
   看当前版本是否有该方法。`eda_api_class` 查询的是当前编辑器的实时 API；类不存在或报错，
   就是该版本没有。
3. 确认存在后再调用；不存在时按版本降级：
   - 3.2.x：用画布 API `sch_Primitive*` / `pcb_Primitive*` / `dmt_*` 旧接口；
   - 4.1.x：才优先 Source API。
4. `eda_api_search` 返回的 `edaVersion` 如果与 `eda_context.eda.version` 不一致，以
   `eda_api_class` 的实时结果为准，或等扩展同步索引后再查。

4.1.x 版本门槛：

| 能力 | 起始版本 |
|---|---|
| `dmt_Project.waitForReady` / `dmt_EditorControl.waitForDocumentReady` | 4.1.79 |
| `sch_Source*` 创建 / 更新 | 4.1.83 |
| `SCH_SourcePin.getGeometry` | 4.1.91 |
| `sch_SourceDocument.waitForPersistReady` | 4.1.106 |
| `sch_Document.waitForAllDocsConsistent` | 4.1.118 |

3.2.x 没有上述接口，不要照搬 4.1 示例。

## 2. 标准工作循环

1. `eda_context`，确认工程和当前文档。
2. 需要操作画布 / 文档层 API 时，先用**图页 UUID** 调 `dmt_EditorControl.openDocument(...)`，
   再 `waitForDocumentReady(tabId)`；Source API 不需要打开页面。
3. 用 `eda_api_class` / `eda_api_method` 查清签名，再调用。
4. 执行：单次用 `eda_call`，多次用 `eda_batch`，结构化调用无法完成时用 `eda_script`。
5. 使用下面「等待屏障」中对应的一项，不要用固定 sleep。
6. 读取结果、DRC 或网表验证；不要只看 `ok:true`。
7. 保存文档并导出文件到用户工作区。

### 工具速查

| 工具 | 用途 |
|---|---|
| `eda_context` | 工程、文档、图页、选中对象、EDA 版本、runtime（desktop/browser）、能力 |
| `eda_api_*` | 查 API 总览、搜索、类方法、方法签名 |
| `eda_call` / `eda_batch` / `eda_script` | 单次调用 / 批量调用 / 执行异步函数体 |
| `eda_save_file` | 调用返回文件的接口；传 `path` 直接落盘，不传弹保存对话框 |
| `eda_export_file` | 写 Agent 生成的内容；传 `path` 写工作区，不传写默认导出目录 |
| `eda_task_status` | 查询任务状态 |
| `eda_blob_get` | 分页读取超过 256KB 的结果 |

## 3. API 规范

### 3.1 查签名

不确定签名时先查，不要猜参数和枚举。

- 用 `eda_api_class` 看 `callPath` 和方法列表，用 `eda_api_method` 看参数、返回值、是否异步和示例。
- `class` 可用类型名（`DMT_Project`）或运行时属性名（`dmt_Project`）；不确定时先查。
- 枚举参数必须用枚举成员（如 `EPCB_LayerId.TOP`），不要猜数字。

### 3.2 原理图优先用 Source API（桌面客户端）

原理图批量修改优先 Source API：快、不渲染、不依赖打开的页面。

- `sch_SourcePrimitiveComponent.add/update/remove`、`sch_SourcePrimitiveWire.add`、
  `sch_SourcePin.getGeometry` 写入快、不逐次渲染、不吸附或合并线。
- **版本门槛**：`sch_Source*` 从 4.1.83 起才逐步可用；3.2.x 没有。开工前先用
  `eda_api_class('SCH_SourcePrimitiveComponent')` 确认，不存在或报错就用画布
  `sch_Primitive*`，不要硬调。
- **浏览器版 / 私有化部署慎用**：私有化浏览器版（实测 3.2.216）调用
  `sch_SourcePin.getGeometry`、`sch_SourcePrimitiveComponent.get` 可能直接
  `TASK_TIMEOUT`，随后扩展变成 `EDA_OFFLINE`。浏览器版改用画布 API：
  `sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId)` 读取引脚，
  一次只读一个器件，不要在长脚本里批量读十几个器件。
- Source API 不依赖“当前打开页面”；每次调用显式传 `projectId` / `schematicName` / `pageName`。
- 放置前先查系统库：`lib_LibrariesList.getSystemLibraryUuid()`，再用
  `lib_Device.search()` / `getByLcscIds()` 找器件；用返回的 `libraryUuid` / `name` 放置。
- 放置前用 `LIB_Symbol.getGeometry` 读符号几何；`x` / `y` 是器件锚点，不是体中心。
  放置后 4.1.x 用 `SCH_SourcePin.getGeometry` 校验；3.2.x 用
  `sch_PrimitiveComponent.getAllPinsByPrimitiveId` 校验。
- 连线端点必须来自 `getGeometry()`，不要自己计算引脚坐标；线段只能水平或垂直；
  只有引脚是线段端点时才连接，交叉线不算连接；T 接先拆线。
- **不同网络的导线端点不能重合**：两条线端点相碰会把两个网络合并（实测把 VCC_5V 和
  USB1_VBUS 短成一个网络），布线时要留出间距。
- 写完导线后必须读网表核对：`sch_Netlist.getNetlist('Protel2')` 或
  `sch_ManufactureData.getNetlistFile(...)`，逐引脚确认网络；`ok:true` 只代表写入成功，
  不代表连接正确。
- Source 返回 `ok:true` 只表示写入 Source 数据；网表、DRC、区域查询会异步刷新，
  通常约 1 秒后再读，不要把旧快照当失败。
- 批量写入后统一等待一次，不要每次小写入都等待。

### 3.3 等待屏障

按下一步依赖选择等待屏障，不要用固定 sleep。

| 接口 | 等待什么 | 何时用 |
|---|---|---|
| `sch_SourceDocument.waitForPersistReady({ projectId, timeoutMs })` | Source 数据落盘 | Source 写入后、读磁盘文件、关闭工程前 |
| `sch_Document.waitForAllDocsConsistent()` | 画布 / 拓扑重建 | DRC、网表、区域查询、截图前 |
| `dmt_Project.waitForReady()` | 工程树 | 创建 / 打开工程后读工程树 |
| `dmt_EditorControl.waitForDocumentReady(tabId)` | 文档打开完成 | `openDocument()` 后操作该文档 |

- `waitForPersistReady` 可传 `docIds` 缩小范围；`timeoutMs` 默认 30000，上限 120000；
  云端工程返回 `{ notApplicable: true }` 视为成功。
- `waitForAllDocsConsistent` 只在原理图编辑器激活时可用；PCB 激活时返回
  `ok:false, timeout:false`，表示“不可用”，不是超时。
- 非阻塞查看用 `getPersistState({ projectId })`：`pendingDocs` 为空且 `pendingManifest=false` 表示空闲。
- **浏览器版** `waitForDocumentReady` 可能超时；超时后改用 `eda_context` 确认当前文档 / 图页，
  不要连续重试或重启网关。
- 上表除 `waitForDocumentReady` 外均为 4.1.x 接口；3.2.x 没有，不要硬调，改用画布 API 后
  直接读结果 / DRC / 网表验证。
- 超时类错误可提高 `timeoutMs` 重试。

### 3.4 PCB

PCB 先关联 Board 并打开文档，再用 `pcb_Primitive*` 绘制。

- 先把原理图和 PCB 关联到同一个 Board；打开 PCB 并 `waitForDocumentReady(tabId)` 后，
  再用 `pcb_Document.importChanges(undefined, true)` 导入原理图变更。
- PCB 绘制优先尝试 `PCB_Source*`（4.1.x alpha，签名需实际调用验证）；3.2.x 或不可用时用
  `pcb_Primitive*` 绘制。
- 批量编辑可用 `pcb_Document.beginCommandGroup` / `commitCommandGroup` / `rollbackCommandGroup`。
- 自动布线用 `startAutoRouting({ optimization: 2 })`（ULTRA_FAST），拿到 jobId 后轮询
  `getAutoJobStatus`；只有 `completed` 才提交。
- 修改前先 `getAll` 读取当前状态，不要假设是空板。

### 3.5 坐标与单位

原理图和 PCB 的单位不同，混用会放错位置。

- 原理图：单位 10mil，原点在图页左下，Y 向上，A4 为 1170×825。
- PCB：单位 mil；`layerId` 1 是顶层，11 是板框；角度按 API 逆时针为正。

### 3.6 文件与导出

文件写到哪里由用户工作区决定，优先写入工作区。

- 是否需要写文件、写到哪里由你根据用户要求决定；优先写用户设置的工作区。
- `eda_save_file`：传 `path`（包含文件名的绝对路径）直接写入；不传时弹系统保存对话框。
- `eda_export_file`：传 `path` 直接写入；不传写到默认导出目录。
- `saveFileToFileSystem` 不覆盖，已存在时先 `deleteFileInFileSystem`。
- 导出的 Blob / File 可用 `eda_save_file` + `path` 直接落盘。

### 3.7 批量、验证与下单

大批量分批执行，每步验证。

- 大批量操作按 20–25 个一组，用 `eda_batch` 或 `eda_script`。
- 写线、改连接后必须读网表逐引脚核对（见 3.2），不能只凭 `ok:true`；端点重合会串网。
- 长操作先告诉用户；每步检查返回值，完成后调用 `sch_Document.save()` / `pcb_Document.save()`，
  并确认导出的文件存在。
- `pcb_ManufactureData` / `sch_ManufactureData` 的下单 URL 接口会生成真实订单数据；
  先征得用户同意，默认只返回 URL，不自动打开网页。

### 3.8 常用类

| 类别 | 用途 | 常用类 |
|---|---|---|
| 工程 / 文档 | 创建、打开工程，管理文档、标签页和编辑器 | `DMT_Project`、`DMT_EditorControl`、`DMT_Schematic`、`DMT_Pcb`、`DMT_Board` |
| 器件库 | 查系统库、搜索器件、读取符号几何 | `LIB_LibrariesList`、`LIB_Device`、`LIB_Symbol` |
| 原理图 Source | 不打开页面直接增删改器件、连线、读取引脚 | `SCH_SourcePrimitiveComponent`、`SCH_SourcePrimitiveWire`、`SCH_SourcePin`、`SCH_SourceDocument` |
| 原理图文档 / 检查 / 导出 | 等待画布重建、DRC、网表 / BOM / 图片 | `SCH_Document`、`SCH_Drc`、`SCH_ManufactureData` |
| PCB | PCB 文档、图元绘制、DRC、制造文件、网络 | `PCB_Document`、`PCB_Primitive*`、`PCB_Drc`、`PCB_ManufactureData`、`PCB_Net` |
| 文件 / 环境 | 本地文件读写、版本 / 运行模式探测 | `SYS_FileSystem`、`SYS_Environment` |

## 4. 已知坑点与排错

### 4.1 连续调用返回同一结果

- 手动拼 MCP `tools/call` 时，给 `params._meta['claudecode/toolUseId']` 或
  `_meta.idempotencyKey` 一个唯一值。
- 原生工具调用由客户端自动带；手动 HTTP / 脚本调用建议也带，避免旧版桥接把后续调用
  命中第一次的任务缓存。
- 当前桥接在缺少幂等键时不再复用旧结果；如果仍看到重复结果，先检查这个键。

### 4.2 浏览器版不能写本地文件系统

- `eda_context.runtime === "browser"`（等价于 `eda_context.eda.isClient=false`）即为浏览器版；
  `capabilities.systemApi=false / saveFile=false`。
- `eda_context.eda.privateEdition === true` 表示私有化部署。私有化部署可能是专属客户端
  （`runtime=desktop`，仅在线模式）或浏览器版（`runtime=browser`），以 `runtime` 为准。
- 私有化部署的浏览器版：内网 / 私有 origin 自动允许，直接连接；公网自定义域名的部署首次需要
  用户在设置里输入服务窗口显示的 6 位配对码，之后令牌会保存，不需要再输入。
- 不要调用 `sys_FileSystem.saveFile` / `saveFileToFileSystem`；改用 `eda_save_file` /
  `eda_export_file` 并传 `path` 绝对路径。

### 4.3 返回 File / Blob 的接口如何落盘

- 优先用 `eda_save_file` 工具：传 `path` 直接写入，不传弹保存对话框。
- 用 `eda_script` 直接返回 File 时，桥接只给 `{ __blob: true, name, size, type }` 摘要，
  不能直接 `eda_blob_get`；在脚本内转 base64 再返回：
  ```text
  const f = await eda.pcb_ManufactureData.getGerberFile('Board_Gerber');
  const bytes = new Uint8Array(await f.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000)
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { name: f.name, size: f.size, b64: btoa(bin) };
  ```
- `getGerberFile(fileName)` 默认按一键导出返回 zip（mm、4:5、板内实际使用层 + 钻孔层）。

### 4.4 openDocument 传图页 UUID，不是文档 UUID

- `dmt_EditorControl.openDocument(documentUuid)` 的参数名是 `documentUuid`，但实际要传
  **图页 UUID**：原理图用 `dmt_Schematic.getAllSchematicPagesInfo()[].uuid`，
  PCB 用 `dmt_Pcb.getAllPcbsInfo()[].uuid`。传 `dmt_SelectControl.getCurrentDocumentInfo().uuid`
  可能打不开。
- `openDocument` 返回 tab id；`activateDocument` 传这个 tab id，不是 document uuid。
- 浏览器版 `waitForDocumentReady` 可能超时；超时后改用 `eda_context` 确认当前文档 / 图页，
  不要连续重试或重启网关。
- 跨原理图 / PCB 操作前先激活目标文档，否则 API 作用在错误文档上。

### 4.5 PCB 导入前确认器件有封装

- `pcb_Document.importChanges` 在器件没有 Footprint 时可能失败或无变化；先确认网表器件都有封装。
- 批量绑定可用 `lib_Device.getByLcscIds()` 取器件，再用
  `sch_SourcePrimitiveComponent.replace({ primitiveId, libraryUuid, name, projectId, schematicName, pageName })`
  替换；参数不全会失败。
- 绑定后调用 `sch_Document.waitForAllDocsConsistent()`，再导入 PCB。

### 4.6 元件放置先查系统库

- 放置前先 `lib_LibrariesList.getSystemLibraryUuid()` 取系统库，再用 `lib_Device.search()` /
  `getByLcscIds()` 找器件；用返回的 `libraryUuid` / `name` 调 Source add。
- 不要硬编码 libraryUuid 或器件名；半离线模式下系统库查询会使用在线数据。

### 4.7 板框坐标：矩形用左上角，Y 向上为正

- `pcb_MathPolygon.createPolygon(['R', x, y, w, h, 0, 0])` 中 `(x, y)` 是左上角；板坐标 Y 向上为正，
  矩形下边是 `y - h`，不是 `y + h`。
- 例：`['R', 2000, 1000, 2165.3543, 1377.9528, 0, 0]` 的真实范围是
  `x=2000..4165.3543`、`y=-377.9528..1000`；按「Y 向下增长」会算错。
- 判断器件是否在板框内时，从板框折线 / 多边形源数组读取真实范围，不要硬编码边界。
- `pcb_Document.startAutoLayout()` 把器件放在板框内但 Y 为负值区域是正常的；不要因为负坐标就平移居中，
  否则会把器件推出板框。

### 4.8 自动布局 / 自动布线是异步作业

- `startAutoLayout()` / `startAutoRouting()` 立即返回 jobId，不阻塞；用 `getAutoJobStatus(jobId)` 轮询，
  `getAutoJobLog(jobId)` 查看计算日志。
- 常规布线 jobId 形如 `autoroute-N`，极速引擎形如 `fe-auto-xxxxx`。
- 进度长时间停在 3% 不代表卡死；迭代式引擎 30 轮约 8–10 分钟，观察日志里的迭代与分数收敛，
  不要急着重启。

### 4.9 优先极速布线，重布前清旧线

- 无参 `startAutoRouting()` 是迭代式引擎，耗时长，完成也可能带 `partial: true`。
- 极速引擎：`startAutoRouting({ optimization: 2, existingPrimitiveMode: 'remove', engineConfig: {...} })`，
  通常秒级完成、`partial: false`。
- 重布前用 `pcb_Document.clearRouting('all')` 清残留；改了布局必须重布，旧走线不会自动失效。

### 4.10 极速引擎 engineConfig 约束

- `layers` 必须是数组，每项带数字 `id`（2 层板示例：`[{ id: 1, dir: 'V' }, { id: 2, dir: 'H' }]`）。
- `rules` 单位是 mil（如 width 10、clearance 6、via `{ d: 24, h: 12 }`）；先从
  `pcb_Drc.getCurrentRuleConfiguration()` 读取，不要自己编。
- `classes` 配电源 / USB 等网络线宽优先级；`pairClasses` + `extraPairs` 定义差分对。
- `pours: [{ layer: 1, net: 'GND' }, { layer: 2, net: 'GND' }]` 会自动生成整板 GND 覆铜边框
  （比板框外扩 20mil），无需再手工 `pcb_PrimitivePour.create`。

### 4.11 改布局 / 清线后先重建覆铜再 DRC

- 顺序：`rebuildAllCopperRegions()` → `pcb_Drc.checkDetailed({ includeGroups: true })`。
- 漏掉重建会产生大量假违规（例如 140 项，重建后只剩 2 项真实间距告警）。

### 4.12 下单 CSV 不是普通 UTF-8

- `getBomFile(name, 'csv')`、`getPickAndPlaceFile(name, 'csv', 'mm')` 返回 **UTF-16 LE + TSV（带 BOM）**；
  按 UTF-8 或逗号解析会乱码。
- 用 4.3 的 base64 方案落盘；布线完成后 `getGerberFile` 的 zip 会新增
  `Drill_PTH_Through_Via.DRL`（过孔钻孔），可用它确认布线已进入制版文件。

### 4.13 区分网关进程异常与扩展内部异常

先看扩展状态面板和 `/v1/health`，再决定恢复方式，不要一律让用户刷新或重启：

| 现象 | 判断 | 处理 |
|---|---|---|
| 面板显示未连接、`/v1/health` 不通、服务窗口已退出 | 网关进程异常 | 重新运行 `node bridge.mjs` 或 `start-gateway.bat`，再让扩展重新连接 |
| 面板仍显示「已连接」、health 正常，但工具 `TASK_TIMEOUT` / `EDA_OFFLINE`，或报 `undefined.forEach` 等扩展内部错误 | 扩展内部异常（如 `SCH_SelectControlUtil`），网关健康也救不回来 | 浏览器版刷新页面（F5）；桌面客户端重开 EDA 窗口 / 重启客户端。重启网关无效 |
| 面板已连接，只有手动 HTTP 调用报 `EDA_OFFLINE` | 多半是手动调用混入了扩展通道头 | 按 4.14 去掉 `X-Client-Id` / `X-Lease-Id` |

- 长时间任务前先确认连接（`/v1/health` 或 `eda_context`）。
- 会话中断可能导致后台进程退出，不要假设它一直在线。

### 4.14 手动 HTTP 调用不要带扩展通道头

- 手动调 `/mcp` 只带 `Authorization: Bearer <agent token>`、`Content-Type`、`Accept`，
  **不要带 `X-Client-Id` / `X-Lease-Id`**；这些是扩展长轮询通道的头。
- 实测带上 `X-Client-Id: agent-xxx` 后会返回 `EDA_OFFLINE`，但扩展面板其实一直是已连接；
  此时不要反复让用户刷新页面、重启网关。
- 长 JSON 用文件传给 curl（`--data @tmp/call.json`），每次 `tools/call` 带唯一
  `_meta.idempotencyKey`。

### 4.15 查找工程要先取团队

- `dmt_Project.getAllProjectsUuid()` **无参调用拿不到数据**。
- 正确顺序：
  1. `const teams = await eda.dmt_Team.getAllTeamsInfo();`
  2. `const uuids = await eda.dmt_Project.getAllProjectsUuid(teams[0].uuid);`
  3. 逐个 `getProjectInfo(uuid)` 按名称匹配。
- `getAllTeamsInfo()` 返回的 `team.uuid` 是团队路径，不是
  `getCurrentProjectInfo().teamUuid` 的哈希值。
