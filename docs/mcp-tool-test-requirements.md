# Run API Gateway MCP 工具全量测试需求（独立版）

> **读者**：执行测试的外部 Agent。本文档是独立自足的，你**不需要、也无法**访问 Run API Gateway 的源码仓库；
> 所有需要的信息都在本文档、MCP 工具定义（`tools/list`）和运行时返回值里。
> 与本文件冲突时，以运行中的 MCP 服务器返回的工具 schema 与 `eda_api` 的文档为准，并在报告里记录差异。

## 0. 被测系统简介

Run API Gateway 是嘉立创EDA专业版（EasyEDA Pro）的一个扩展 + 本机桥接服务，把 EDA 通过 MCP 暴露给 AI Agent：

```
你（Agent） ⇄ MCP（HTTP: http://127.0.0.1:<port>/mcp 或 stdio 转发） ⇄ 本机桥接服务 ⇄ 长轮询 ⇄ EDA 扩展
```

- 桥接服务只监听 `127.0.0.1`，端口在 49800–49809 之间；除健康检查与配对外都需要 Bearer 令牌。
- 扩展与桥接都**不做审批、不做权限模式**：拿到令牌的 Agent 可以调用全部 EDA 接口，**包括写操作**。
  你是唯一的守门人：只做本需求允许的操作。
- 13 个 MCP 工具：`eda_context`、`eda_project`、`eda_api`、`eda_library`、`eda_call`、`eda_script`、
  `eda_pcb`、`eda_schematic`、`eda_check`、`eda_export`、`eda_task`、`eda_view`、`eda_order`。
- 工具描述（`tools/list` 里的 `description`）是行为约定的第一手资料，执行前先读一遍。

## 1. 目标

1. 验证 13 个工具、68 个 action（本文矩阵共 85 个用例）在当前 EDA 版本上可用。
2. 区分**成功、降级成功（版本不支持已正确降级）、真失败**；重点抓「返回 `ok: true` 但内容是空的/错的」这类伪成功。
3. 验证第 7 节的重点断言。
4. 产出一份可直接评审的报告（第 8 节规格）。

## 2. 环境与前置条件

| 项 | 要求 | 自查方式 |
|---|---|---|
| EDA | 嘉立创EDA专业版桌面客户端优先；浏览器版可作为第二组单独记录 | `eda_context` 的 `runtime` / `isClient` |
| 扩展 | Run API Gateway 已安装，扩展「外部交互」已开启 | 由用户确认 |
| 桥接 | 本地服务运行中，MCP 端点可达 | 工具调用不返回 `EDA_NOT_CONNECTED` |
| 令牌 | 你的 MCP 客户端已配置 `Authorization: Bearer <token>` | 能正常 `tools/list` / 调用工具 |
| 工作目录 | 用来写导出文件与报告的可写目录（由调用者指定；未指定用当前工作目录） | — |

**开始前必须先调 `eda_context`**，把以下信息写进报告头部（不要凭记忆填写）：

- `edaVersion`（EDA 版本）、`runtime`（`desktop` / `browser`）、`isWeb` / `isClient`；
- `capabilities.systemApi` / `capabilities.saveFile`（桌面版才有系统级文件能力）；
- 当前画布选中信息。

若返回 `EDA_NOT_CONNECTED`：说明扩展没连上桥接。**停止测试并告知用户**按顺序检查：
本地服务窗口是否打开 → 扩展「外部交互」是否开启 → 是否点过菜单打开 Run API Gateway 面板
（扩展只在用户点开面板后才连接）→ 端口是否在 49800–49809。不要自行重装或改配置。

## 3. 测试数据与隔离（重要）

1. **必须使用一个可随意修改的测试工程**（空工程或用户明确指定的废弃工程）。
   工具集没有「新建工程」能力，所以：
   - 若当前已打开的是测试工程 → 直接使用；
   - 若是用户正式工程 → **停下来**，请用户新建/打开一个空工程后再继续，**不得在正式工程上做任何写操作**。
2. 读操作（`list_projects` / `get_status` / `get_snapshot` 等）可以看用户工程，但**不修改**。
3. 库操作：系统库只读；新建/修改条目一律放在**个人库**（`scope: "personal"`），禁止修改或删除系统库条目。
4. 导出文件、截图写到调用者指定的目录（默认当前工作目录下的 `tool-test-output/`），测试结束清理。
5. 每次写操作前先读快照，写后立即复查；不要连续堆写操作。

## 4. 执行流程

1. `eda_context` 记录环境；`eda_project get_status` 确认当前工程是否为测试工程（不是则按第 3 节停下）。
2. 准备素材：一个可放置的库器件（用于 PCB / 原理图放置）、一块 PCB、一个原理图页。
3. 按第 6 节矩阵逐项执行，每项当场判定（第 5 节）；某项失败后，先记录复现参数，再判断是否继续该工具的其它 action。
4. 执行第 7 节重点断言。
5. 按第 8 节写报告，然后执行第 9 节清理。

## 5. 判定规则

| 结论 | 条件 |
|---|---|
| PASS | 返回结构符合断言，关键字段非空且语义正确 |
| SKIP | 返回 `UNSUPPORTED_IN_VERSION` / `API_UNAVAILABLE_IN_BROWSER`，且该能力确实有版本/运行时门槛（在报告里记录门槛） |
| FAIL | 返回码与断言不符；或 `ok: true` 但关键字段为空/结构与断言不符（伪成功，**最高优先级**）；或超时且 `eda_task` 查不到结果 |
| BLOCKED | 前置条件缺失（未连接、无测试工程），报告里写明原因 |

判定看 `error.code`，不要按报错文本猜。常见错误码：

| 码 | 含义 | 该怎么处理 |
|---|---|---|
| `EDA_NOT_CONNECTED` | 扩展没连上桥接 | 停止，按第 2 节让用户检查 |
| `UNSUPPORTED_IN_VERSION` | 当前 EDA 版本没有该能力 | 记 SKIP，并在报告写版本门槛 |
| `API_UNAVAILABLE_IN_BROWSER` | 浏览器版没有系统级接口 | 记 SKIP（运行时能力差异，不是安全限制） |
| `INVALID_PARAM` | 参数缺失或非法 | 检查调用参数；若按本文档传参仍报错，记 FAIL |
| `DOC_NOT_ACTIVE` / `DOC_TYPE_MISMATCH` | 当前激活文档类型不对 | 先 `eda_project open_page` 激活目标文档再重试一次 |
| `DESIGNATOR_NOT_FOUND` / `DESIGNATOR_AMBIGUOUS` | 位号不存在 / 重复 | 用快照里的 `primitiveId` 指定目标 |
| `CLASS_NOT_FOUND` / `METHOD_NOT_FOUND` | `eda_call` 的类或方法不存在 | 先用 `eda_api` 查证；查证后仍不存在即为用例预期结果 |
| `SCRIPT_ERROR` | `eda_script` 脚本抛错 | 检查 message 里的 `line N:M` 是否指向脚本行 |
| `TOOL_TIMEOUT` / `TASK_TIMEOUT` | 执行超时、结果未知 | 用 `eda_task` 按 `taskId` 查迟到结果，**不要盲目重试写操作** |

返回 `isError: true` 的结果里带 `taskId`，可在 `eda_task` 里查状态。部分工具成功时会带 `warnings` 数组，
warnings 不是失败，但必须记录。

## 6. 工具与动作矩阵

> 参数只列关键字段；完整 schema 以 `tools/list` 为准。`eda_call` / `eda_script` 调用前必须先用 `eda_api`
> 确认类名、方法名和参数（类参数名是 `className`，不是 `class`）。

### 6.1 eda_context

| 断言 |
|---|
| 返回 `edaVersion`、`runtime`、`capabilities`；桌面版 `runtime=desktop`、`isClient=true`，浏览器版 `runtime=browser`、`capabilities.systemApi=false` |

### 6.2 eda_project

| 动作 | 参数要点 | 通过断言 |
|---|---|---|
| get_status | — | 返回工程 name/uuid 与当前文档信息 |
| list_projects | — | 返回数组 |
| open_project | 测试工程路径或名称 | 成功；`get_status` 能反映 |
| open_page | 图页名称 | 返回 `tabId` |
| save_document | — | 成功；再次 `get_status` 正常 |
| close_document | 非当前文档的 `tabId` | 成功 |

### 6.3 eda_api

| 用例 | 断言 |
|---|---|
| `query: "pcb_Drc"` | 返回非空结果列表 |
| `className: "PCB_Document"` | 返回方法列表 |
| `className + methodName: "beginCommandGroup"` | 返回签名/参数说明 |
| 不存在的类 | 明确「不存在」，不得空成功 |

### 6.4 eda_library（15 个 action）

| 动作 | 参数要点 | 通过断言 |
|---|---|---|
| list_libraries | — | 返回系统库 + 个人库，含 uuid |
| search_devices | `query:"BZ", scope:"system", limit:10` | `devices` 非空；每条 `uuid`/`name` 非空，`supplierId` 非空 |
| search_devices | `scope:"personal"` | 与 system 结构一致（`devices` 数组，字段同名） |
| batch_search_devices | `queries:["0603","BZ"]` | 返回 `groups`，每组 `wd` 与输入对应（要求 v4.1.103+，否则 SKIP） |
| search_footprints | `query:"0603", scope:"system"` | 数组非空，字段含 `uuid`/`name` |
| search_models3d | `query:"0603"` | 结构与 footprints 一致 |
| create_device | 个人库建测试器件 | 返回 uuid；`search_devices scope:"personal"` 能搜到 |
| create_footprint | 同上 | 返回 uuid |
| create_symbol | 同上 | 返回 uuid |
| bind_footprint | 测试器件 + 新建 footprint | 成功；`get_source` 能反映绑定 |
| bind_model3d | 测试器件 + 3D 模型 | 成功，或明确 SKIP（无可用 3D 模型库） |
| copy_entry | 系统库器件 → 个人库 | 成功，返回新 uuid |
| get_source | 测试器件 | 返回源码文本 |
| update_source | 回写相同内容 | 成功且结构不坏 |
| modify_entry | 改描述等非破坏字段 | 成功 |
| render_entry | 测试器件 | 返回图片（桌面落盘 / 浏览器 base64） |

### 6.5 eda_call

| 用例 | 断言 |
|---|---|
| `className:'sys_Environment', methodName:'getEditorCurrentVersion'` | 桌面版返回版本字符串；浏览器版返回 `API_UNAVAILABLE_IN_BROWSER` |
| 不存在的类 | `CLASS_NOT_FOUND` |
| 存在类 + 不存在方法 | `METHOD_NOT_FOUND` |

### 6.6 eda_script

| 用例 | 断言 |
|---|---|
| `return eda.sys_Environment.isClient()` | 返回布尔值 |
| 抛错脚本（`throw new Error('boom')`） | 返回 `SCRIPT_ERROR`，message 内含 `line N:M` |
| 返回 Blob / File | 返回摘要，不崩溃 |

### 6.7 eda_pcb（16 个 action）

| 动作 | 参数要点 | 通过断言 |
|---|---|---|
| get_snapshot | — | 每个组件 `primitiveId` 非空；`outlineIds` 为数组 |
| set_outline | 矩形 x/y/w/h 或点列 | 成功；`get_snapshot.outlineIds` 增加 |
| set_outline | `replaceExisting:true` | 返回 `deletedIds`，旧 id 全部被删 |
| place_component | 库器件 uuid + 坐标 | 成功；快照出现该位号 |
| move_components | 位号 + 新坐标 | 成功；有覆铜时 `copperRebuilt` 为 true |
| route_tracks | 两点 + 层 + 线宽 | 成功；返回 `primitiveId` |
| start_auto_route | 不传 optimization | `engineUsed=1`；有网络时 `trackCount>0`；若为 0 必须带 `AUTO_ROUTE_NO_TRACKS` |
| start_auto_route | `optimization:2` | 允许 0 导线，但必须自动重试（返回值含 `attempts`） |
| add_vias | 坐标 + 层 | 成功 |
| add_pour | 多边形点列 + 网络 | 成功；`counts.pours` 增加 |
| add_fill | 同上静态铜 | 成功；`counts.fills` 增加 |
| get_stackup | — | 返回层叠结构 |
| set_layers | 2 / 4 层 | 成功；`get_stackup` 反映 |
| set_stackup | 层叠参数 | 成功或 SKIP（版本门槛） |
| set_designator | 位号 + x/y/旋转 | 成功 |
| delete_primitives | 用 `primitiveId` 删除测试导线 | 成功；快照计数减少 |
| import_changes | 原理图→PCB | 成功；重复位号有告警 |
| commit_command_group | 传已知 groupId | 成功；无遗留组时返回明确错误，不得伪成功 |

### 6.8 eda_schematic（10 个 action）

| 动作 | 参数要点 | 通过断言 |
|---|---|---|
| get_snapshot | — | 返回器件与引脚几何 |
| place_component | 库器件 uuid | 成功；快照出现位号 |
| move_components | 位号 + 坐标 | 成功 |
| add_wires | 水平/垂直线段，端点落在引脚 | 成功；返回导线 id |
| add_net_label | 名称 + 坐标 | 成功 |
| add_net_flag | 电源/地标志 | 成功 |
| set_page_size | `A3` / `A4` | 成功 |
| set_designator | 改名 + 位号文字位置 | 成功；重名被拒 |
| delete_primitives | 删除测试导线 | 成功 |
| import_changes | PCB→原理图 | 成功 |

### 6.9 eda_check（3 个 action）

| 动作 | 参数要点 | 通过断言 |
|---|---|---|
| get_netlist | 原理图页激活 | 返回网表文本；超长截断并提示用 `eda_export export_netlist` 导出全文 |
| run_drc | `target:'schematic'` | 返回 `errorCount` / `warningCount` / `violations`，且 violations 含 `type` / `code` / `message` / `primitiveIds` |
| run_drc | `target:'pcb'` | 同上；移动/删除后不得出现大量误报（工具应自动重建覆铜） |
| get_unrouted | PCB 激活 | 返回 `unroutedCount` 与列表 |

### 6.10 eda_export（6 个预设 + save_file）

| 动作 | 断言 |
|---|---|
| export_bom | 桌面：路径文件存在且 >0 字节（UTF-16 LE + TSV）；浏览器：返回 base64 |
| export_gerber | 同上 |
| export_pick_place | 同上 |
| export_step | 同上 |
| export_pdf | 同上 |
| export_netlist | 返回网表文件/文本 |
| save_file | 传 `path` 直写；已存在时报错，`overwrite:true` 成功 |

### 6.11 eda_task

| 用例 | 断言 |
|---|---|
| 用失败/超时任务的 `taskId` 查询 | 返回 `state` 与 `result` |
| 不存在的 id | 返回 `state:'unknown'`，不抛异常 |

### 6.12 eda_view（6 个 action）

| 动作 | 断言 |
|---|---|
| take_screenshot | 桌面落盘成功；浏览器返回 base64 |
| take_screenshot_3d | PCB 激活时成功；未激活报 `DOC_TYPE_MISMATCH`；预览页按 `keepPreview` 关闭 |
| render_page | 指定/当前图页渲染出 png 或 svg |
| zoom_to_all | 返回 `zoomed:true` |
| zoom_to_region | 显式 x1/y1/x2/y2 成功；缺参报 `INVALID_PARAM` |
| zoom_to_selected | 有选中对象时成功 |

### 6.13 eda_order（5 个 action）

| 动作 | 断言 |
|---|---|
| order_pcb / order_smt / order_components / order_layout / order_shell3d | 默认只返回 URL；**不得自动打开浏览器或提交订单**；缺必要参数报 `INVALID_PARAM` |

## 7. 重点断言（必须单独成组记录）

1. `search_devices(query:"BZ", scope:"system", limit:10)` 返回 ≥1 条，`uuid` / `name` / `supplierId` 非空。
2. `search_devices(scope:"personal")` 与 `search_footprints(scope:"system", query:"0603")` 结构一致。
3. `start_auto_route` 不传参数时按 `optimization 1` 执行；0 导线必须带 `AUTO_ROUTE_NO_TRACKS`，不得静默成功。
4. 连续两次 PCB 写操作不得出现 `CONFLICT ... apigroup`；若出现遗留命令组，下一次写操作应返回 `recoveredGroup`。
5. `set_outline(replaceExisting:true)` 的 `deletedIds` 与替换前的 `outlineIds` 一致。
6. `get_snapshot.components[*].primitiveId` 非空，且能直接用于 `delete_primitives`。
7. `import_changes` 遇到重复/幽灵位号时给出告警。
8. `eda_script` 抛错返回 `SCRIPT_ERROR` 且带脚本行号。

## 8. 报告要求（必须产出）

### 8.1 输出

- 文件：`<调用者指定目录>/tool-test-report-<YYYYMMDD-HHmm>.md`，结构照抄 8.3。
- 未执行的项目不要删除，标记 BLOCKED 并写明原因。
- 失败用例必须附**最小复现**：工具名 + 参数 JSON + 实际返回片段（截断到 500 字符内）。

### 8.2 必填内容

1. 环境（EDA 版本、runtime、扩展版本、桥接版本与端口）；
2. 汇总统计：用例总数 / PASS / FAIL / SKIP / BLOCKED 与通过率；
3. 失败明细：工具、动作、实际返回、期望、复现参数、初步定位；
4. 第 7 节重点断言逐条结果；
5. 版本门槛清单（哪些 action 因版本/运行时被 SKIP）；
6. 结论：是否可发布、阻塞项、建议。

### 8.3 报告模板（照抄填写）

```markdown
# MCP 工具测试报告

## 0. 基本信息

| 项 | 值 |
|---|---|
| 执行人（Agent / 模型） | |
| 执行时间 | |
| 扩展版本 | |
| 桥接版本 / 端口 | |
| EDA 版本（eda_context.edaVersion） | |
| 运行环境（desktop / browser） | |
| 测试工程 | |
| 报告结论 | 通过 / 有条件通过 / 不通过 |

## 1. 汇总

| 总数 | PASS | FAIL | SKIP | BLOCKED | 通过率（PASS /（总数−BLOCKED）） |
|---|---|---|---|---|---|
| 85 | | | | | |

## 2. 分工具结果

| 工具 | 用例数 | PASS | FAIL | SKIP | BLOCKED | 备注 |
|---|---|---|---|---|---|---|
| eda_context | 1 | | | | | |
| eda_project | 6 | | | | | |
| eda_api | 4 | | | | | |
| eda_library | 16 | | | | | |
| eda_call | 3 | | | | | |
| eda_script | 3 | | | | | |
| eda_pcb | 18 | | | | | |
| eda_schematic | 10 | | | | | |
| eda_check | 4 | | | | | |
| eda_export | 7 | | | | | |
| eda_task | 2 | | | | | |
| eda_view | 6 | | | | | |
| eda_order | 5 | | | | | |

## 3. 失败明细

### F-01 <工具 / 动作>

- 期望：
- 实际：
- 复现调用：
  ```json
  { "tool": "eda_pcb", "args": { } }
  ```
- 初步定位：
- 严重级别：P0 / P1 / P2

## 4. 重点断言（§7）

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

## 5. 版本门槛清单

| 工具 / 动作 | 要求版本或运行时 | 实际环境 | 结论 |
|---|---|---|---|
| | | | |

## 6. 清理确认

- [ ] 测试文档已关闭
- [ ] 测试工程已恢复到测试前状态（或已按用户要求删除）
- [ ] 导出文件与截图已清理
- [ ] 报告已保存

## 7. 结论与建议

- 是否可发布：
- 阻塞项：
- 建议修复顺序：
```

## 9. 清理

1. 关闭测试过程中打开的文档；
2. 按用户要求处理测试工程（默认保留，便于用户复查；用户要求删除时再删除）；
3. 删除导出文件与截图（报告除外）。

## 10. 禁止事项

- 禁止在用户正式工程上执行写操作；拿不准时先问。
- 禁止修改或删除系统库条目。
- 禁止自动提交下单（`eda_order` 只允许取 URL）。
- 写操作失败或超时后禁止盲目重试：先 `eda_task` 查任务状态，避免重复导入、重复铺铜。
- 禁止把 `ok:true` 当通过——必须校验字段。
- 禁止修改扩展、桥接服务的文件或配置，禁止自行重启/重装服务。

## 附录 A：连接自查（测试开始前）

1. `tools/list` 能看到 13 个 `eda_*` 工具（看不到说明 MCP 没接上，找用户）。
2. 调 `eda_context`：返回版本与 runtime → 已连通；返回 `EDA_NOT_CONNECTED` → 按第 2 节让用户检查。
3. 若用户使用 stdio 方式接入，桥接进程可能由 MCP 客户端自动拉起；`EDA_NOT_CONNECTED` 仍然只说明
   **EDA 扩展**没连上，与 MCP 进程是否运行是两件事。

## 附录 B：术语

| 术语 | 含义 |
|---|---|
| runtime=desktop | 桌面客户端，可用 `sys_*` 系统接口（文件读写等） |
| runtime=browser | 浏览器版，没有系统级接口；文件内容以 base64 / blobs 返回，由 Agent 自己写盘 |
| `tabId` | 编辑器文档页标识，`eda_project open_page` / `get_status` 返回 |
| `primitiveId` | 图元唯一 id，删除/移动时用来精确定位 |
| blobs | 结果超过 256KB 时桥接把完整 JSON 写入本地文件，工具返回 `path` 供读取 |
| command group | PCB 批量写操作的命令组；未提交的组会阻塞后续写入，可用 `commit_command_group` 处理 |
