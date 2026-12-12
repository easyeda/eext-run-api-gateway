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

用 MCP 操作嘉立创EDA专业版。先确保 `eda_*` 工具已注册，再按「标准工作循环」执行。

## 0. 唤起与连接

用户说「打开嘉立创EDA」「连接立创EDA」「打开EasyEDA」「桥接EDA」，或要求操作 EasyEDA / 嘉立创EDA 的原理图、PCB、封装、工程时：

1. 回复 `📋 EasyEDA Session`，把会话标题设为 EasyEDA Session。
2. 调用 `eda_context`，确认工程、文档和连接状态。
3. 如果返回 `EDA_OFFLINE` 或连接失败：
   - 先确认 `eda_*` 已注册为 MCP 工具；
   - 让用户点顶部菜单 **Run API Gateway → 开启桥接...**（或「设置...」）；
   - 保持状态面板打开或最小化，关闭会断开连接；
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

**连接条件**

- EDA 扩展需要用户点菜单打开 Run API Gateway 面板后才会连接；服务进程在跑不等于 EDA 已连接。
- 只有你无法启动时（找不到 node、没有空闲端口、没有进程/写目录权限），才让用户运行
  `<服务目录>/start-gateway.bat`（macOS / Linux：`sh start-gateway.sh`），并保持窗口打开。

## 2. 标准工作循环

1. `eda_context`，确认工程和当前文档。
2. 需要操作画布 / 文档层 API 时，先 `dmt_EditorControl.openDocument(docUuid)` 并
   `waitForDocumentReady(tabId)`；Source API 不需要打开页面。
3. 用 `eda_api_class` / `eda_api_method` 查清签名，再调用。
4. 执行：单次用 `eda_call`，多次用 `eda_batch`，结构化调用无法完成时用 `eda_script`。
5. 使用下面「等待屏障」中对应的一项，不要用固定 sleep。
6. 读取结果、DRC 或网表验证；不要只看 `ok:true`。
7. 保存文档并导出文件到用户工作区。

### 工具速查

| 工具 | 用途 |
|---|---|
| `eda_context` | 工程、文档、图页、选中对象、EDA 版本、运行模式、能力 |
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

### 3.2 原理图优先用 Source API

原理图批量修改优先 Source API：快、不渲染、不依赖打开的页面。

- `sch_SourcePrimitiveComponent.add/update/remove`、`sch_SourcePrimitiveWire.add`、
  `sch_SourcePin.getGeometry` 写入快、不逐次渲染、不吸附或合并线。
- Source API 不依赖“当前打开页面”；每次调用显式传 `projectId` / `schematicName` / `pageName`。
- 放置前先查系统库：`lib_LibrariesList.getSystemLibraryUuid()`，再用
  `lib_Device.search()` / `getByLcscIds()` 找器件；用返回的 `libraryUuid` / `name` 放置。
- 放置前用 `LIB_Symbol.getGeometry` 读符号几何；`x` / `y` 是器件锚点，不是体中心。
  放置后再用 `SCH_SourcePin.getGeometry` 校验。
- 连线端点必须来自 `getGeometry()`，不要自己计算引脚坐标；线段只能水平或垂直；
  只有引脚是线段端点时才连接，交叉线不算连接；T 接先拆线。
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
- 超时类错误可提高 `timeoutMs` 重试。

### 3.4 PCB

PCB 先关联 Board 并打开文档，再用 `pcb_Primitive*` 绘制。

- 先把原理图和 PCB 关联到同一个 Board；打开 PCB 并 `waitForDocumentReady(tabId)` 后，
  再用 `pcb_Document.importChanges(undefined, true)` 导入原理图变更。
- PCB 绘制优先尝试 `PCB_Source*`（alpha，签名需实际调用验证）；不可用时用 `pcb_Primitive*` 绘制。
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

- `eda_context.eda.isClient=false`、`capabilities.systemApi=false / saveFile=false` 时即为浏览器版。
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

### 4.4 打开 / 激活文档要用 tab id

- 打开工程不会自动打开图页；操作画布 / 文档层 API 前，先 `openDocument` 并 `waitForDocumentReady`。
- `dmt_EditorControl.openDocument(docUuid)` 返回 tab id；`activateDocument` 传这个 tab id，
  不是 document uuid。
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

### 4.13 桥接是后台进程

- 长时间任务前先确认连接（`/v1/health` 或 `eda_context`）；服务退出时用
  `node "<服务目录>/bridge.mjs"` 或运行服务目录里的 `start-gateway.bat` 重新拉起。
- 会话中断可能导致后台进程退出，不要假设它一直在线。
