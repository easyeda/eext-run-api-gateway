# Run API Gateway MCP 技术方案

> 本文描述 Run API Gateway 的 MCP 工具技术方案：当前实现的事实文档（工具、入参出参、内部 API 组合、v3.2 降级路径、回归清单）。
> 作为后续开发的指导依据；修改工具行为前先更新本文，实现与本文冲突时以本文为准。

## 1. 工具总览

共 13 个工具：

| 工具 | 功能点 |
|---|---|
| `eda_context` | 一次返回：`runtime`（desktop/browser）、EDA 版本、`isClient`/`isWeb`、`privateEdition`/`edition`、`mode`、`capabilities`（systemApi/saveFile）、画布 `selection`、环境 `note`；无参数 |
| `eda_project` | `get_status`（当前工程 / 已打开文档与激活 tabId / 图页列表 / Board 关联）、`list_projects`（多团队工程列表）、`open_project`（按名称 / UUID）、`open_page`（按名称开图页）、`save_document`、`close_document`（内置 persist 等待） |
| `eda_api` | `query` 关键字检索（桥接侧应答）、命名空间总览、类方法列表、方法签名 / 参数 / 枚举 / 示例 |
| `eda_library` | `list_libraries`（可用库列表）、`search_devices`（器件，scope：system / personal / all-user / library / project，支持 lcsc）、`search_footprints`（封装搜索）、`search_models3d`（3D 模型搜索）、`bind_footprint`、`bind_model3d`（器件 / 封装）、`copy_entry`（复制到工程库等可写库）、`create_device / create_footprint / create_symbol`（骨架 + 符号 / 封装几何：标准封装走向导、异形走文档源码，贴图工作流）、`modify_entry`（名称 / 描述 / 参数等属性级）、`render_entry`（符号 / 封装渲染图，`getRenderImage`） |
| `eda_call` | 单次 `eda.<className>.<method>(...args)`；`intent` 审计；`toPlain` 规范化；超 256KB 走 blobs 文件 |
| `eda_script` | 异步函数体兜底（注入 `eda`）；多步编排 / 条件分支 / 几何计算；`__blob` 摘要；超时 120s |
| `eda_pcb` | `get_snapshot`、`set_outline`、`add_pour`（动态铜）、`add_fill`（静态铜）、`get_stackup`、`set_layers`、`set_stackup`、`place_component`（放置库器件，pcb）、`move_components`、`route_tracks`、`start_auto_route`（ULTRA_FAST）、`add_vias`、`set_designator`（位号文字位置 / 旋转）、`delete_primitives`、`import_changes`（原理图 → PCB） |
| `eda_schematic` | `get_snapshot`（含引脚）、`place_component`（放置库器件，sch）、`move_components`、`add_wires`、`add_net_label`、`add_net_flag`、`set_page_size`（A3 / A4）、`set_designator`（改名 + 位号文字 x / y / rotation）、`delete_primitives`、`import_changes`（PCB → 原理图） |
| `eda_check` | `get_netlist`（含 `expect` 逐引脚比对）、`run_drc`（schematic / pcb）、`get_unrouted` |
| `eda_export` | 预设 `export_bom` / `export_gerber` / `export_pick_place` / `export_step` / `export_pdf` / `export_netlist` + `save_file`（任意返回文件接口落盘）；`overwrite`；浏览器版返回 base64 / blobs path |
| `eda_task` | `taskId` 查任务状态（queued / dispatched / claimed / running / ok / error / rejected / timeout / unknown / expired）；响应丢失 / `TASK_TIMEOUT` 后取回迟到结果 |
| `eda_view` | `take_screenshot`（2D）、`take_screenshot_3d`（v4.1.112+）、`render_page`（原理图渲染图 png / svg，v4.1.83+，图页不必激活）、`zoom_to_all`、`zoom_to_region`、`zoom_to_selected` |
| `eda_order` | `order_pcb` / `order_smt` / `order_components` / `order_layout`（原理图经 Board 关联）/ `order_shell3d` 下单 URL；默认只回 URL 不打开；`open` / `confirm` |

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
- 自动布线：允许调用 `startAutoRouting`，优先 `ULTRA_FAST`（`optimization: 2`）。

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
- 「执行成功但检查不通过」用独立字段表达：DRC 为 `ok:true, passed:false`；网表比对为 `ok:true, match:false, mismatches: [...]`；下单条件未满足为 `ok:true, eligible:false`。
- 信封级 `warnings` 是字符串数组（工具级提示）；业务计数用 `errorCount` / `warningCount` 等独立命名，避免与信封字段同形。

### 2.4 原子性

- PCB 写操作优先使用 `pcb_Document.beginCommandGroup` / `commitCommandGroup` / `rollbackCommandGroup`（v4.1.93+）。
- 3.2 没有 commandGroup，按顺序执行并返回 `partial: true` 与 `applied` 列表。
- 原理图 Source API 不支持 commandGroup；语义动作覆盖不到的顺序批量用 `eda_script`（try / catch + commandGroup）逐步返回结果。

### 2.5 目标文档

- 所有写 / 检查动作默认作用于**当前激活文档**（当前图页 / 当前 PCB）。
- 目标未激活时返回 `DOC_NOT_ACTIVE`，提示先 `eda_project open_page`；工具不自动切换文档，避免改错对象（例外：`start_auto_route` / `import_changes` / `order_layout` / `eda_view` 截图会按需打开并激活目标文档）。
- 除 `start_auto_route` / `import_changes` / `eda_view` 截图外，动作不提供 `tabId` 参数；要操作其它图页由 Agent 先显式打开。

### 2.6 工具命名

- 统一「`eda_` + 单个词」；查询任务的工具叫 `eda_task`（参数 `taskId`，实体名词对齐，比 `eda_task_status` / `eda_status` 都贴切）
- `eda_schematic` 不缩成 `eda_sch`——与 `eda_pcb` 保持对称，Agent 靠这对命名理解「同一套动作、两种文档」
- `eda_context` 的完整设计见 §3.1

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
{ "action": "open_project", "name": "MyBoard" }
{ "action": "open_page", "project": "MyBoard", "page": "Main" }
{ "action": "save_document" }
{ "action": "close_document" }
```

内部：

- `get_status`：当前工程（名称 / UUID / 团队）、已打开文档与激活 tabId、图页列表（uuid / 名称）、Board 关联（原理图 ↔ PCB）
- `list_projects`：`dmt_Team.getAllTeamsInfo()` → 每个 `team.uuid` 调 `getAllProjectsUuid(team.uuid)` → `getProjectInfo(uuid)`
- `open_project`：按名称 / UUID 匹配 `dmt_Project.openProject`
- `open_page`：`getAllSchematicPagesInfo()` / `getAllPcbsInfo()` 按名称取图页 UUID，再 `openDocument`
- `save_document`：`sch_Document.save()` / `pcb_Document.save()`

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

边界：

- `list` 默认只返回当前团队 + 个人；`scope: "all"` 遍历所有团队。
- 名称重复时返回候选列表，让 Agent 选择，不自动猜。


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

{ "action": "search_footprints", "scope": "system", "query": "0402", "limit": 10 }
{ "action": "search_footprints", "scope": "personal", "query": "QFN", "limit": 10 }
{ "action": "bind_footprint", "target": "device", "libraryUuid": "...", "targetUuid": "...", "footprintUuid": "...", "footprintLibraryUuid": "..." }

{ "action": "search_models3d", "scope": "system", "query": "0402", "limit": 10 }
{ "action": "bind_model3d", "target": "device", "libraryUuid": "...", "targetUuid": "...", "modelUuid": "...", "modelLibraryUuid": "..." }

{ "action": "copy_entry", "kind": "device", "sourceUuid": "...", "sourceLibraryUuid": "lcsc", "targetLibraryUuid": "project", "newName": "MyDevice" }

{ "action": "create_device", "libraryUuid": "project", "name": "MyDevice" }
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
| `personal` | 个人库 | `batchSearchDevices({ uid: 'mine' })`，3.2 回退 `search(key, personalLibraryUuid)` |
| `all-user` | 所有非系统库（个人 + 团队 + 收藏等） | `batchSearchDevices({ uid: 'user' })` |
| `library` | 指定库 | `lib_Device.search(key, libraryUuid)` |
| `project` | 工程库 | `lib_Device.search(key, projectLibraryUuid)` |

**搜索方式**

- 4.1.103+ 优先 `lib_Device.batchSearchDevices({ uid, queries: [{ wd, limit }] })`，一次返回详情和符号 / 封装
- 3.2 / 旧版本：`lib_Device.search(key, libraryUuid, ...)`
- `lcsc` 只在 `scope: "system"` 下有效；用 `getByLcscIds()` 或 `searchByProperties({ supplierId })`
- **非系统库没有 LCSC 编号**，不要要求用户提供 C 编号，也不要按 C 编号过滤
- 私有化部署环境 `getByLcscIds()` 不可用，必须走关键字搜索

返回：

```json
{
  "scope": "personal",
  "devices": [
    {
      "libraryUuid": "...",
      "libraryName": "个人库",
      "uuid": "...",
      "name": "0.1uF 0402",
      "lcsc": null,
      "supplierId": null
    }
  ]
}
```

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

- `targetLibraryUuid: "project"` → `lib_LibrariesList.getProjectLibraryUuid()`；未打开工程时返回 `undefined`，直接报错
- 也支持传个人库 / 团队库 UUID
- 器件：`lib_Device.copy(sourceUuid, sourceLibraryUuid, targetLibraryUuid, [], newName)`
- 封装：`lib_Footprint.copy(sourceUuid, sourceLibraryUuid, targetLibraryUuid, [], newName)`
- 返回新库内 UUID；后续修改封装 / 3D 模型都对这个副本操作

修改工程库后如何更新已放置器件：

- v4.1.83+：用 `sch_SourcePrimitiveComponent.replace({ primitiveId, libraryUuid, name, projectId, schematicName, pageName })` 把已放置器件指向工程库副本
- v4.1.83 之前：没有等价 Source 替换接口，重新放置或按实际版本用画布 API 替换；执行前用 `eda_api` 确认
- 修改后跑 `eda_check({ action: "get_netlist" })` 确认连接未变

注意：

- 不要在系统库上直接 `modify`
- 工程库 UUID 依赖当前打开的工程；切换工程后需要重新获取
- 复制时目标库重名会失败，`newName` 必须唯一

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
- `parameters` 按器件属性键值写入；键名以 `lib_Device.get` 回读的实际结构为准
- 系统库目标直接拒绝，提示先 `copy` 到可写库
- 修改后回读校验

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
- 链路：`create_device / create_footprint / create_symbol` → `openInEditor` → `waitForDocumentReady` → `sys_FileManager.getDocumentSource()` 读当前源码 → Agent 按显式几何改写 → `updateDocumentSource` → `closeDocument(tabId)`
- 源码格式随版本变化：**先原样读回再改写**，不从零拼接；改写前后 `getGeometry` 回读比对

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
| 图元对象 | `getState_*()` 展开为普通字段（如 `{ primitiveId, x, y, … }`） |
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

**目的**：按 Agent 显式坐标执行 PCB 布局、走线、过孔、删除；自动布线允许调用 EDA 引擎，优先 `ULTRA_FAST`；自动布局不使用 EDA 内置接口。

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
{ "action": "start_auto_route", "optimization": 2, "clearFirst": true, "engineConfig": { "...": "..." } }
{ "action": "add_vias", "vias": [{ "net": "VCC_5V", "x": 1200, "y": 800, "holeDiameter": 20, "diameter": 40 }] }
{ "action": "set_designator", "items": [{ "designator": "U1", "x": 1200, "y": 950, "rotation": 90 }] }
{ "action": "delete_primitives", "primitiveIds": ["..."], "designators": ["R1", "U2"] }
{ "action": "import_changes", "schematicUuid": "...", "force": true, "createIfMissing": true }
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
- 设置后重新 `getStackup()` 回读校验；失败时提示恢复原叠层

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
- 创建：`pcb_PrimitivePolyline.create('', 11, polygon, lineWidth, false)`
- 读取：`pcb_PrimitivePolyline.getAll('', 11)`，用 `getState_Polygon().getSource()` 还原点集

校验：

- 至少 3 个不同点，首尾必须闭合
- 坐标有限，相邻点不能重合
- 矩形宽高 > 0，`lineWidth > 0`
- 默认 `replaceExisting: false`；已有板框时直接报错，避免误删
- `replaceExisting: true` 时先记录旧板框 primitiveId，再在 commandGroup 中删除并创建；v3.2 没有 commandGroup，失败返回 `partial: true`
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

#### `delete_primitives`

- `designators`：解析为 PCB 器件 primitiveId 后删除
- `primitiveIds`：走线、过孔、器件都按 ID 删除
- designator 不存在或重复时报错，不静默跳过
- 删除后建议跑 `eda_check({ action: "run_drc", target: "pcb" })`

#### `get_snapshot`

- `pcb_PrimitiveComponent.getAll()` 读取器件位号 / 坐标 / 层 / 旋转
- 板框：`pcb_PrimitivePolyline.getAll('', 11)` 还原点集与范围
- 覆铜 / 填充 / 走线只返回数量，避免大结果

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

- 前置：目标 PCB 已打开并激活；未激活时先 `openDocument` + `activateDocument`
- 版本：不按版本号硬判断；`startAutoRouting` / `getAutoJobStatus` 用 `eda_api` 运行时探测（版本表对 v3.2 标 ⚠️，需现场确认），确认不存在才返回 `UNSUPPORTED_IN_VERSION`
- 默认参数：
  ```json
  {
    "optimization": 2,
    "engineConfig": { "...": "..." }
  }
  ```
- 默认保留既有布线：`existingPrimitiveMode: 'remove'` 必须显式传入；清线用显式 `clearFirst: true`（先 `clearRouting('all')` 再布），二者关系在 schema 描述中写明
- `optimization: 2` 即 `EPCB_AutoRoutingOptimization.ULTRA_FAST`
- `clearFirst: true` 时先 `pcb_Document.clearRouting('all')`
- 轮询 `getAutoJobStatus(jobId)` 到 `completed` / `failed` / `cancelled`
- 主动取消：`pcb_Document.cancelAutoJob(jobId)`（beta，实测存在）——Agent 请求取消或超时预算耗尽时调用
- 失败时用 `getAutoJobLog(jobId)` 返回日志摘要
- 只有 `completed` 才认为布线已提交；取消 / 超时会丢弃已算出的走线和过孔
- 超时：桥接默认任务超时 60s；长动作在 `TASK_TIMEOUT_MS` 特判加长为 600s（配置可覆盖），清单：`eda_pcb` 的 `start_auto_route` / `import_changes` / `set_layers`、`eda_view` 的 `take_screenshot_3d`。仍超时则任务置 `TASK_TIMEOUT`，迟到结果不随超时响应返回——Agent 先 `eda_task` 取回迟到结果再决定，不要直接重试
- 阻塞：执行器单消费者串行，工具内轮询期间队列阻塞；ULTRA_FAST 通常秒级可接受，迭代式引擎可能 8–10 分钟，超时按上一条处理
- 极速引擎下 `RoutingNets` / `layers` / `cornerStyle` 不生效，网络范围通过 `engineConfig.classes` / `skipNets` 控制
- `engineConfig.pours` 会自动生成 GND 覆铜边框（比板框外扩 20mil）；返回 warning 列出自动生成的覆铜 primitiveId，避免 Agent 再调 `pour` 重复铺铜；`rules` 先读 `pcb_Drc.getCurrentRuleConfiguration()`
- 返回：
  ```json
  {
    "ok": true,
    "action": "start_auto_route",
    "jobId": "fe-auto-xxxxx",
    "completed": true,
    "unroutedCount": 0,
    "durationMs": 8200
  }
  ```
- 布线完整度只用 `unroutedCount` 表达，不用 `partial`（避免与 §3.4 原子性字段双语义）
- 失败 / 取消：`ok:false` + `error.code: ROUTE_FAILED` / `ROUTE_CANCELLED`（结果已知，不适用「结果未知查 `eda_task`」）；`unroutedCount` 统计不到时提示用 `eda_check({ action: "get_unrouted" })` 查询

#### `import_changes` 细节（从原理图导入）

用于原理图转 PCB / 原理图变更同步到 PCB。

1. 确定原理图实体 UUID（`dmt_Schematic.getSchematicInfo` 的 `uuid`，不是图页 UUID）
2. 若还没有关联 PCB：
   - `dmt_Board.createBoard(schematicUuid)` 自动创建并关联一对原理图 / PCB，返回板子名称
   - 或 `dmt_Pcb.createPcb()` + `dmt_Board.createBoard(schematicUuid, pcbUuid)`
   - 创建后 `dmt_Project.waitForReady()`（v4.1.79+；不存在时轮询 `eda_context` 确认），回读 `getPcbInfo().parentBoardName` 确认归属
3. 打开并激活目标 PCB
4. `pcb_Document.importChanges(schematicUuid?, force)`
   - `force: true`：无头执行，跳过确认并等待导入完成
   - `force: false`：弹导入确认，返回 `pendingConfirmation: true`，不能当作已应用
5. 回读 `pcb_PrimitiveComponent.getAll()` 和 `pcb_Net.getNetlist()`，核对位号和引脚网络
6. 建议随后跑 `eda_check({ action: "run_drc", target: "pcb" })`

注意：

- `createBoard` 的 `schematicUuid` 必须是原理图实体 UUID；传图页 UUID 会返回 `undefined`
- 已有关联 PCB 时不要重复 `createBoard`，否则会多出一块 Board
- `importChanges` 返回 `true` 只表示调用成功；交互模式不代表用户已确认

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
- 器件：`sch_PrimitiveComponent.getAll()`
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

- v4.1.83+：`sch_SourcePrimitiveComponent.add({ libraryUuid, deviceUuid, x, y, rotation?, projectId?, schematicName?, pageName? })`
- 更早版本 / 探测失败：回退 `sch_PrimitiveComponent.create({ libraryUuid, deviceUuid }, x, y)`
- 必须带 `libraryUuid` + `deviceUuid`（`eda_library search_devices` 结果提供）+ 显式 `x/y`
- 放置后校验引脚：v4.1 用 `SCH_SourcePin.getGeometry`，v3.2 用 `getAllPinsByPrimitiveId`

#### `move_components`

- `designator → primitiveId` 解析
- `sch_PrimitiveComponent.modify(id, { x, y, rotation, mirror })`
- 修改后 `sch_PrimitiveComponent.get(id)` 回读
- 坐标必须有限；同一调用内 designator 不能重复

#### `add_wires`

- `sch_PrimitiveWire.create(points, net, color?, lineWidth?, lineType?)`
- 只接受水平 / 垂直线段；坐标单位 10mil
- 端点落在引脚上才算连接；交叉默认不连通；T 接需要在交叉点形成共享端点
- 同一输入折线的共线相邻段会合并
- `net` 可省略，但省略时由端点所在图元推断；多网络冲突会失败
- 写线后必须用 `eda_check({ action: "get_netlist" })` 验证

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
{ "action": "import_changes", "force": true }
```

- 打开并激活目标原理图
- `sch_Document.importChanges(force)`
- `force: true` 跳过“导入更新”弹窗并等待完成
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

- **网表**：`sch_Netlist.getNetlist('Protel2')` 或 `sch_ManufactureData.getNetlistFile`（后者存在性用 `eda_api` 确认）
- **原理图 DRC**：
  - 先确保原理图已打开并激活
  - v4.1.118+ 先 `sch_Document.waitForAllDocsConsistent()`；更早版本直接调用后重试
  - `sch_Drc.check(strict, false, true)` 取详细错误数组
  - 按 `ISCH_DrcError.type` 区分 `fatalError` / `error` / `warn`
- **PCB DRC**：
  - 前置提示：move / delete 等写操作后未重建覆铜会出现大量假违规（实测 140 项）；`eda_check` 保持只读、不在内部重建，返回 warning 提示 Agent 先执行重建（`pour` / `start_auto_route` 动作内部已自动重建）
  - v4.1.93+ 用 `pcb_Drc.checkDetailed({ includeGroups: true })`（门槛运行时用 `eda_api` 探测）
  - 3.2 / 旧版本回退 `pcb_Drc.check(strict, false, true)`，再归一化分组结果
  - `checkDetailed` 抛 `INCOMPLETE_RESULT` 时必须返回失败，不能当作通过
- **未布线**：`pcb_Document.getRatlines()`（beta，实测存在，分页读飞线）；前置 `getCalculatingRatlineStatus` / `startCalculatingRatline` 确保飞线计算已开启；探测不到时返回 `UNSUPPORTED_IN_VERSION`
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
  "violations": [
    { "type": "error", "code": "...", "message": "...", "primitiveIds": ["..."] }
  ]
}
```

边界：

- `strict=true` 时 warning 也计为不通过；需要只看 error 时由 Agent 按 `type` 过滤。
- 原理图 DRC 作用于当前激活图页；`target: "schematic"` 不自动打开图页，未激活时按 §2.5 返回 `DOC_NOT_ACTIVE`。
- PCB DRC 的 `checkDetailed` 是 v4.1.93+；旧版本回退结果结构不同，统一归一化。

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
- `save_file` 为通用兜底：调用任意返回 File / Blob / 字符串 / 字节数组的接口，按 `path` 落盘（`className` / `method` / `args` / `intent` 必填，`path` 可选，`fileName` 参数保留）
- 处理 BOM / 坐标文件的 UTF-16 LE + TSV
- 处理 Gerber zip、层设置、钻孔层
- 写入 `path`，返回绝对路径和大小
- `pdf` 默认当前激活文档：原理图用 `sch_ManufactureData`，PCB 用 `pcb_ManufactureData`；签名执行前用 `eda_api` 确认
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

- 接口：`sch_Document.renderRegion(options)`（v4.1.83+，Source 信封 `{ ok, value: File } | { ok: false, error }`），**要求工程已在前端打开**（否则 `PROJECT_NOT_FOUND`），图页本身不必激活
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

**目的**：统一封装 PCB / SMT / 元件 / Layout / 3D 外壳的下单接口，默认只返回下单页 URL，不自动打开、不自动提交订单。v4.1.115 之前没有 URL 接口，只能在 EDA 内打开下单弹窗。

```json
{ "action": "order_pcb" }
{ "action": "order_smt" }
{ "action": "order_components" }
{ "action": "order_layout" }
{ "action": "order_shell3d" }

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
| `shell3d` | `pcb_ManufactureData.get3DShellOrderUrl()` |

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
pcb_ManufactureData.place3DShellOrder(false, true)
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
| `eda_project open_page` 名称重复 | 返回候选，不自动猜 |
| `eda_api({ query })` 关键字检索 | 返回命中类 / 方法，可直接用于 `eda_call` |
| `eda_export save_file` 通用落盘 | 文件存在，内容与接口返回一致 |
| `eda_library list_libraries` | 返回系统 / 个人 / 工程 / 团队库列表 |
| `eda_schematic place_component` sch（4.1.83+ Source 分支） | 放置成功，回读坐标一致 |
| `eda_schematic place_component` sch（画布分支） | `sch_PrimitiveComponent.create` 成功 |
| `eda_pcb place_component` | 器件落在指定层 / 坐标 |
| `eda_check get_unrouted` | 未连接网络数与飞线一致 |
| `eda_pcb get_snapshot` | 返回器件坐标 / 层 / 位号 |
| `eda_project get_status` | 返回当前工程 / 文档 / 图页 / Board 关联 |
| `eda_project open_project / save_document / close_document` | 状态切换正确 |
| `eda_export export_step / export_pdf / export_netlist` | 文件存在、可打开 |
| `eda_view zoom_to_*`、`eda_order order_shell3d` | 冒烟：不抛错、返回结构完整 |
| `eda_check get_netlist` 正常 / 串网 | 返回 mismatches |
| `eda_check run_drc` 原理图 | 返回 error / warning 分类 |
| `eda_check run_drc` PCB | 返回结构化违规；`INCOMPLETE_RESULT` 视为失败 |
| `eda_library search_devices` 个人 / 团队库 | 指定归属命中，非系统库允许无 LCSC |
| `eda_library search_footprints` | 搜索封装，返回 libraryUuid |
| `eda_library bind_footprint` | 器件封装绑定成功，回读一致 |
| `eda_library bind_footprint` 系统库器件 | 提示先 copy 到可写库 |
| `eda_library copy_entry` 系统库 → 工程库 | 返回新 UUID，可继续修改 |
| `eda_library copy_entry` 未打开工程 | 提示 project library 不可用 |
| `eda_library create_device` device 骨架（可写库） | 返回新 UUID，可继续 bind / modify |
| `eda_library create_device` 系统库目标 | 拒绝并提示先 copy |
| `eda_library create_device` API 不存在的版本 | UNSUPPORTED_IN_VERSION |
| `eda_library modify_entry` 参数写入 | 回读一致 |
| `eda_library create_footprint` 含焊盘 | 回读坐标 / 尺寸与传入一致 |
| `eda_library create_symbol` 含引脚 | 回读引脚编号 / 坐标一致 |
| `eda_library create_footprint` wizard 通道（SOP-8 向导） | 生成成功、`getRenderImage` 可目检 |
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
| `eda_pcb add_pour` 动态铜 | 覆铜边框存在，重建后铜皮生成 |
| `eda_pcb add_fill` 静态铜 | 填充存在，模式正确 |
| `eda_pcb get_stackup` | 返回层序 / 板厚 / 材料 |
| `eda_pcb set_layers` 2 → 4 | 内层出现，层数正确 |
| `eda_pcb set_stackup` alpha 不可用 | 返回 UNSUPPORTED_IN_VERSION |
| `eda_pcb set_outline` 矩形 / 折线 | 板框点集正确，闭合 |
| `eda_pcb set_outline` 已有板框 | 默认报错，`replaceExisting` 才替换 |
| `eda_pcb move_components` 单个 / 多个 | 回读坐标一致 |
| `eda_pcb move_components` 板框外 | 默认拒绝并回滚 |
| `eda_pcb route_tracks` 折线 / 相交 | 段数、网络正确，记录分割 |
| `eda_pcb start_auto_route` ULTRA_FAST | job 完成，unroutedCount 正确（不用 partial） |
| `eda_pcb start_auto_route` 中途取消 | `ok:false` + ROUTE_CANCELLED，不提交走线 |
| `eda_pcb import_changes` 已有 PCB | 导入更新，位号 / 网络回读一致 |
| `eda_pcb import_changes` 无 PCB | 创建 Board 与 PCB 并导入 |
| `eda_pcb delete_primitives` 按位号 | 解析后删除，缺失 / 重复报错 |
| `eda_pcb delete_primitives` 按 primitiveIds | 走线 / 过孔删除成功 |
| 浏览器版 `eda_export` / `eda_view` | 返回 base64 / blobs path，不报错 |
| 浏览器版 `eda_order open:true` | 返回 UNSUPPORTED_IN_BROWSER，仅给 URL |
| `eda_schematic set_designator` | 位号更新，回读一致，重复拒绝 |
| `eda_schematic set_designator` 仅 x / y / rotation | 位号文字移动 / 旋转，回读一致 |
| `eda_pcb set_designator` | 位号文字移动 / 旋转，回读一致；不改值 |
| `eda_schematic import_changes` | PCB 变更导入原理图 |
| `eda_schematic delete_primitives` 按位号 | 解析后删除，缺失 / 重复报错 |
| `eda_pcb add_vias` 参数非法 | 报错，不落半成品 |
| `eda_schematic set_page_size` A4 → A3 | 尺寸切换成功，越界提示 |
| `eda_schematic set_page_size` 非法值 | 返回 INVALID_PARAM |
| `eda_schematic get_snapshot` | 返回器件、坐标、引脚 |
| `eda_schematic move_components` | 回读坐标 / 旋转一致 |
| `eda_schematic add_wires` 端点命中引脚 | 网表连通 |
| `eda_schematic add_wires` 交叉 / 不共端点 | 不连通 |
| `eda_schematic add_net_label` / `add_net_flag` | 网络名生效 |
| v3.2 无 commandGroup | 返回 `partial`，不冒充原子 |
| `eda_view take_screenshot` 2D | 文件存在、尺寸正确 |
| `eda_view take_screenshot_3d` | 预览页打开、截图存在、可关闭 |
| `eda_view render_page` 自动区域 / 指定 region | 文件生成，内容与图页一致 |
| `eda_view render_page` 指定未激活图页 | 渲染目标页成功，图页无需激活 |
| `eda_view render_page` v4.1.83 之前 / 工程未打开 | UNSUPPORTED_IN_VERSION / PROJECT_NOT_FOUND |
| `eda_script` 手动 commandGroup（try / catch 回滚） | 失败整体回滚 |

## 5. 注意事项与待验证项

1. **PCB 几何校验**：板框挖孔、复杂轮廓、器件重叠只做基础校验。
2. **截图 API 是 beta**：2D / 3D 在浏览器、桌面的表现可能不同；3D 预览需 v4.1.112+，且模型资源加载可能晚于 `waitForDocumentReady`。
3. **原理图 DRC**：不同版本接口差异大，需真机验证。
4. **职责边界**：place_component 放置、move_components 移动、create_device / create_footprint / create_symbol 建库条目；`get_netlist` 比对、`export_netlist` 落盘。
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
| `get_status` | `dmt_Project.getCurrentProjectInfo` + `dmt_Schematic.getAllSchematicPagesInfo` / `dmt_Pcb.getAllPcbsInfo` + `dmt_Board.getCurrentBoardInfo` | ✅（Board 接口 ⚠️ 探测，缺失时 `board: null`） |
| `list_projects` | `dmt_Team.getAllTeamsInfo` → `dmt_Project.getAllProjectsUuid(teamUuid)` → `getProjectInfo` | ✅ |
| `open_project` | `dmt_Project.openProject`；就绪等待 v4.1.79+ `waitForReady` / `getReadyState`（beta，轮询友好） | 就绪等待改轮询 `getCurrentProjectInfo` |
| `open_page` | 图页 UUID → `dmt_EditorControl.openDocument`；v4.1.79+ `waitForDocumentReady` | ✅ 接口本身；就绪改 `eda_context` 确认 |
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
| `search_devices`（`lcsc` 参数） | `lib_Device.getByLcscIds` | ⚠️ / `searchByProperties` |
| `search_footprints` | `lib_Footprint.search` / `searchByProperties` | ⚠️ 探测（基线大概率 ✅） |
| `search_models3d` | `lib_3DModel.search` | ⚠️ 探测 |
| `bind_footprint` | `lib_Device.get` → `lib_Device.modify` → 回读 | ⚠️ 探测（beta） |
| `bind_model3d` | 器件 `lib_Device.modify`；封装 `lib_Footprint.modify` 第 7 参 model3D（v4+） | 封装绑定 ❌ → `UNSUPPORTED_IN_VERSION` |
| `copy_entry` | `lib_Device.copy` / `lib_Footprint.copy` | ⚠️ 探测（beta） |
| `create_device / create_footprint / create_symbol` 骨架 | `lib_Device.create`（含 association / property）/ `lib_Footprint.create`（含 model3D）/ `lib_Symbol.create` | ⚠️ 探测（beta）→ ❌ 时 `UNSUPPORTED_IN_VERSION` |
| `modify_entry` | `lib_Device.modify` / `lib_Footprint.modify` → 回读 | ⚠️ 探测（beta）→ ❌ 时 `UNSUPPORTED_IN_VERSION` |
| 几何通道 A（`create_footprint` / `create_symbol` 传 `wizard`，向导参数化） | `generateFootprintByWizard` / `generateSymbolByWizard`（v4.1.109+）+ `openInEditor`（或 `dmt_EditorControl.openLibraryDocument`）+ `waitForDocumentReady` | ❌ → `UNSUPPORTED_IN_VERSION` |
| 几何通道 B（`get_source` / `update_source`，文档源码直写） | `getDocumentSource` / `updateDocumentSource`（beta）+ `sys_FileManager.getDocumentSource` | ⚠️ 探测 → ❌ 时 `UNSUPPORTED_IN_VERSION` |
| `render_entry` | `lib_Footprint.getRenderImage` / 符号同族（beta） | ❌ 时回退 `place_component` + `eda_view take_screenshot` |

### 6.5 `eda_call`

- 通用执行通道（claim → 执行 → `toPlain`），与 EDA 版本无关，v3.2 无差异

### 6.6 `eda_script`

- 同 `eda_call`：通用执行通道，v3.2 无差异
- 原子批量（脚本内手动 commandGroup）：`pcb_Document.beginCommandGroup` / `commitCommandGroup` / `rollbackCommandGroup`（v4.1.93+，4.1.128 实测存在，另有 `undoLastCommandGroup` / `redoLastCommandGroup`）；v3.2 ❌ → 顺序执行 + `partial: true`

### 6.7 `eda_pcb`

| action | 主通道 | v3.2 降级 |
|---|---|---|
| `get_snapshot` | `pcb_PrimitiveComponent.getAll`（位号 / 坐标 / 层 / 旋转）+ 板框 `pcb_PrimitivePolyline.getAll('', 11)` 还原点集与范围 + pours / fills / tracks / vias 数量统计（`getAllPrimitiveId`，失败仅 warning） | ✅ |
| `set_outline` | `pcb_MathPolygon.createPolygon` + `pcb_PrimitivePolyline.create` | ✅ |
| `add_pour` | `pcb_MathPolygon` + `pcb_PrimitivePour.create`；重建 `pcb_PrimitivePour.rebuildAllCopperRegions` / `rebuildCopperRegionsByLayer`（beta） | 创建 ✅；重建 ⚠️ 探测，失败给 warning |
| `add_fill` | `pcb_PrimitiveFill.create` | ✅（beta ⚠️） |
| `get_stackup` | `pcb_Layer.getStackup`（v4.1.93+） | ❌ → `UNSUPPORTED_IN_VERSION` |
| `set_layers` | `pcb_Layer.setTheNumberOfCopperLayers`（beta）+ `getAllLayers` 回读；等待用 `waitForReady` | ⚠️ 探测；等待改轮询 |
| `set_stackup` | alpha 探测（4.1.128 类清单未见公开方法） | ❌ → `UNSUPPORTED_IN_VERSION` |
| `move_components` | `pcb_PrimitiveComponent.modify` → `get` 回读 | ✅ |
| `route_tracks` | `pcb_PrimitiveLine.create`（直线/圆弧均为导线） | ✅（beta ⚠️） |
| `start_auto_route` | `pcb_Document.startAutoRouting` / `getAutoJobStatus` / `cancelAutoJob` / `clearRouting`（beta）；枚举 `EPCB_AutoRoutingOptimization`、engineConfig `IPCB_AutoRouteEngineConfig` | ⚠️ 版本表标 ⚠️；探测失败 → `UNSUPPORTED_IN_VERSION` |
| `add_vias` | `pcb_PrimitiveVia.create` | ✅ |
| `place_component` | `pcb_PrimitiveComponent.create({ libraryUuid, uuid }, layer, x, y)` | ✅ |
| `set_designator` | 位号文字：`pcb_PrimitiveAttribute.getAllPrimitiveId(compId)` → `get` 按 Key 找 Designator → `modify({ x, y, rotation })`（beta，4.1.128 实测） | ⚠️ 探测 → ❌ `UNSUPPORTED_IN_VERSION` |
| `delete_primitives` | `pcb_PrimitiveLine/Via/Component.delete` | ✅（beta ⚠️） |
| `import_changes` | `dmt_Board.createBoard` / `dmt_Pcb.createPcb` + `pcb_Document.importChanges`；等待 v4.1.79+ `waitForReady` | ✅ 接口；等待改轮询 |

### 6.8 `eda_schematic`

| action | 主通道 | v3.2 降级 |
|---|---|---|
| `get_snapshot` | `sch_PrimitiveComponent.getAll` + `getAllPinsByPrimitiveId` | ✅ |
| `place_component` | v4.1.83+ `sch_SourcePrimitiveComponent.add` → 回退 `sch_PrimitiveComponent.create` | 画布分支 ✅ |
| `move_components` / `set_designator` | 改名：`sch_PrimitiveComponent.modify` → `get` 回读；位号文字移动 / 旋转：`sch_PrimitiveAttribute.getAllPrimitiveId(compId)` → 按 Key 找 Designator → `modify({ x, y, rotation })`（beta，4.1.128 实测） | 改名 ✅；文字移动 ⚠️ 探测 → ❌ `UNSUPPORTED_IN_VERSION` |
| `add_wires` | `sch_PrimitiveWire.create` | ✅ |
| `add_net_label` | `sch_PrimitiveAttribute.createNetLabel`（v4+） | ❌ → `UNSUPPORTED_IN_VERSION`（不静默换图元） |
| `add_net_flag` | `sch_PrimitiveComponent.createNetFlag`（另有 `createNetPort` 可后续扩展） | ⚠️ 探测 |
| `set_page_size` | `dmt_Schematic.modifySchematicPageTitleBlock`（beta） | ⚠️ 探测 |
| `delete_primitives` | `sch_PrimitiveComponent/Wire.delete`、`sch_PrimitiveAttribute.delete` | ✅ |
| `import_changes` | `sch_Document.importChanges` | ✅ |
| 大批量（可选） | v4.1.83+ `sch_SourcePrimitiveComponent.*` | 画布逐条 ✅ |

### 6.9 `eda_check`

| action | 主通道 | v3.2 降级 |
|---|---|---|
| `get_netlist` | `sch_Netlist.getNetlist('Protel2')`；文件版 `sch_ManufactureData.getNetlistFile` | `getNetlist` ✅；`getNetlistFile` ⚠️ |
| `run_drc`（target: schematic） | `sch_Drc.check`（beta）；前置 v4.1.118+ `sch_Document.waitForAllDocsConsistent`（仅原理图激活时可用） | ✅ check；等待改「读结果重试」 |
| `run_drc`（target: pcb） | v4.1.93+ `pcb_Drc.checkDetailed`；上次结果 `pcb_Drc.getDrcResult`（beta）；规则基线 `pcb_Drc.getCurrentRuleConfiguration` | 回退 `pcb_Drc.check`，再归一化 |
| `get_unrouted` | `pcb_Document.getRatlines`（beta，分页）+ `getCalculatingRatlineStatus` / `startCalculatingRatline` | ⚠️ 探测 → ❌ `UNSUPPORTED_IN_VERSION` |

### 6.10 `eda_export`

| action | 主通道（beta，4.1.128 实测） | v3.2 降级 |
|---|---|---|
| `export_bom` | `pcb/sch_ManufactureData.getBomFile`（UTF-16 LE + TSV） | ⚠️ 逐接口现场确认 |
| `export_gerber` | `pcb_ManufactureData.getGerberFile`（一键 zip，mm / 4:5） | ⚠️ |
| `export_pick_place` | `pcb_ManufactureData.getPickAndPlaceFile`（csv 单位 mm） | ⚠️ |
| `export_step` | `pcb_ManufactureData.get3DFile` | ⚠️ |
| `export_pdf` | `pcb_ManufactureData.getPdfFile` / `sch_ManufactureData.getExportDocumentFile` | ⚠️ |
| `export_netlist` | `pcb/sch_ManufactureData.getNetlistFile` | ⚠️ |
| `save_file` 兜底 | 任意返回文件的接口 + `path` 落盘 | 同左 |

### 6.11 `eda_task`

桥接侧任务表应答，不触 EDA API；v3.2 无差异。

### 6.12 `eda_view`

| action | 主通道（beta） | v3.2 降级 |
|---|---|---|
| `take_screenshot` | `dmt_EditorControl.getCurrentRenderedAreaImage` | ⚠️ 探测 → ❌ `UNSUPPORTED_IN_VERSION` |
| `take_screenshot_3d` | `openPcb3DPreview`（v4.1.112+）+ `waitForDocumentReady`；2D 预览页 `openPcb2DPreview` | ❌ → `UNSUPPORTED_IN_VERSION` |
| `render_page` | `sch_Document.renderRegion`（v4.1.83+，Source 信封；region 显式或按器件坐标自动拟合；图页不必激活） | ❌ → `UNSUPPORTED_IN_VERSION` |
| `zoom_*` | `zoomToAllPrimitives` / `zoomToRegion` / `zoomToSelectedPrimitives` / `zoomTo`；PCB 侧 `navigateToRegion` / `zoomToBoardOutline` | ⚠️ 探测；缺失时跳过缩放仅截图 + warning |

### 6.13 `eda_order`

| action | 主通道（beta，4.1.128 实测五个 URL 全在） | v3.2 / 旧版降级 |
|---|---|---|
| `order_pcb` / `order_smt` / `order_components` / `order_shell3d` | `pcb_ManufactureData.getPcbOrderUrl` / `getSmtComponentsOrderUrl` / `getComponentsOrderUrl` / `get3DShellOrderUrl`；原理图元件 / SMT 用 `sch_ManufactureData.getComponentsOrderUrl` / `getSmtComponentsOrderUrl` | ❌（< v4.1.115）→ `confirm: true` 时 `placePcbOrder` / `placeSmtComponentsOrder` / `placeComponentsOrder` / `place3DShellOrder`（EDA 内弹窗，⚠️ 现场确认） |
| `order_layout` | `pcb_ManufactureData.getLayoutOrderUrl`（经 Board 关联） | 同上 `place*Order` 弹窗 |
