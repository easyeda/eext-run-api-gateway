Run API Gateway · 本地服务包
============================

这个目录里的程序在本机启动一个只监听 127.0.0.1 的桥接服务，把嘉立创EDA专业版
通过 MCP 交给你自己的 AI Agent（Trae、WorkBuddy、Codex、Claude Code、Cursor、
Claude Desktop 等）。

桥接只执行 Agent 发来的 EDA 调用，不做审批、不做权限模式；是否允许写操作由
Agent 客户端自己控制。

让 Agent 自己安装（推荐）
-------------------------
不需要把本目录解压到固定位置，也不需要先运行脚本。把设置页「让 Agent 自己安装」那段话发给 Agent：
1. 读取本目录的 AGENT-SETUP.md；
2. 把服务复制到它自己的默认 MCP / 服务目录；
3. 安装 easyeda-gateway 技能并注册 MCP 工具；
4. 启动服务并调用 eda_context 验证。

需要手动介入时
--------------
只有 Agent 无法自动启动服务时才处理：
- Windows：双击 start-gateway.bat；首次运行会自动下载便携版 Node，窗口保持打开；
- macOS / Linux：先安装 Node.js 20 或更高版本，再运行 sh start-gateway.sh；
- 窗口会显示 MCP 地址、令牌、配对码和 stdio 命令；配对码每 10 分钟轮换。

在 EDA 里
---------
1. 打开 Run API Gateway → 设置（或「开启桥接...」）。
2. 默认 autoPair=true，本机、公有 EDA 域名和内网来源会自动接入；私有部署 / 公网自定义域名的
   浏览器版首次需要在设置里输入窗口显示的配对码——Agent 可用
   node "<服务目录>/bridge.mjs" status 读取 pairingCode 字段并转述给用户（10 分钟轮换）。
3. 未连接时「接入 Agent」显示自助安装提示词；已连接时显示就绪状态，可展开「查看 MCP 配置」。

连接生命周期
------------
- EDA 扩展需要点菜单打开面板后才会连接；
- 关闭状态面板会断开连接并提示；关闭设置页不影响；
- 最小化状态面板保持连接。
- 内嵌浏览器（如 嘉立创下单小助手 客户端里的 EDA编辑器）中页面到 127.0.0.1 的 HTTP 请求可能被浏览器本地网络策略拦截，扩展会自动改用同一服务的 ws://127.0.0.1:<端口>/ws；Agent 的 MCP 配置不变。

两种接入方式
------------
CLI（客户端不支持 MCP 或 IT 禁止 Agent 安装/注册 MCP 时用；不修改 MCP 配置）：
  node "<服务目录>/bridge.mjs" status
  node "<服务目录>/bridge.mjs" tools
  node "<服务目录>/bridge.mjs" call eda_context '{}'
  node "<服务目录>/bridge.mjs" call eda_project --args-file args.json
  node "<服务目录>/bridge.mjs" call eda_project --window 我的工程 '{"action":"get_status"}'
  - tools / call 在服务未运行时会自动在后台拉起服务（--no-start 可关闭）；
  - 退出码：0 成功、1 工具错误、2 连接/参数错误。

多窗口
------
同时打开多个 EDA 窗口时可以分别操作不同窗口的工程：
- 每个窗口各连一个（各自有 clientId）；status 的 windows 列出全部已连接窗口（工程 / 图页 / EDA 版本 / 是否忙碌）；
- MCP 工具统一用可选参数 window 指定窗口：clientId、工程 UUID 或工程名（忽略大小写）；
- 只开一个窗口时不用传 window，行为与以前一致；开多个窗口又不指定时：
  eda_context 返回窗口清单（ambiguous: true），其他工具返回 WINDOW_REQUIRED 并附清单，不会静默落到某个工程；
- 指定的窗口正忙时任务排队等它完成，不会改投别的窗口；
- CLI 用 --window <target>，或设置环境变量 EASYEDA_GATEWAY_WINDOW；
- stdio 转发也支持 EASYEDA_GATEWAY_WINDOW，把该客户端固定到某个窗口（参数里已写 window 时不覆盖）。

HTTP：
  URL:    http://127.0.0.1:<端口>/mcp
  Header: Authorization: Bearer <token>
  - 适合 Trae、Codex、Cursor、VS Code 等支持 URL + Header 的客户端；
  - 服务要一直运行，可同时给多个 Agent 使用。

stdio：
  command: node
  args:    ["<服务目录>/bridge.mjs", "--mcp-stdio"]
  - 适合 Claude Desktop、WorkBuddy 等只支持 command/args 的客户端；
  - 会先找正在运行的服务，找不到就自动在后台拉起一个；
  - 客户端必须能找到 node；找不到时改用便携版 node.exe 的绝对路径，或改用 HTTP。

详细配置以设置页「接入 Agent」生成的 JSON 为准。

配置目录
--------
Windows：%LOCALAPPDATA%\easyeda-gateway
macOS / Linux：~/.config/easyeda-gateway
可用 EASYEDA_GATEWAY_HOME 覆盖。tokens.json、endpoint.json、blobs、logs 都在这个目录。

从旧版升级
----------
旧版 Run API Gateway 依赖 easyeda-api 技能，通过 WebSocket（端口 49620–49629）操作 EDA。
本版本改用 MCP（端口 49800–49809），对应技能是 easyeda-gateway。升级后请让 Agent 安装
easyeda-gateway，并移除或禁用旧的 easyeda-api 技能；先确认再操作，不要直接删。
如果还要用 easyeda-api 查 API 文档或做扩展开发，可以保留，但不要再用它的 WebSocket 桥接。
easyeda-api 后续更新会移除旧版 Run API Gateway 的说明和脚本，并引导用户使用本版本。

参数
----
--port <端口>    指定监听端口（默认在 49800–49809 里自动选）
--host <地址>    指定监听地址（默认 127.0.0.1；非本机地址需要 config.json 里 allowRemote=true）
--no-start       CLI 模式：服务未运行时不要自动在后台拉起
--window <目标>  CLI call：多窗口时指定目标窗口（clientId、工程 UUID 或工程名）

文件
----
bridge.mjs              桥接服务（单文件、零依赖）
config.json             端口、CORS、超时、Agent 识别名单（agentNames）等配置
start-gateway.bat       Windows 启动脚本
start-gateway.sh        macOS / Linux 启动脚本
stop.bat / stop.sh      停止服务（Windows / macOS 与 Linux）
AGENT-SETUP.md          Agent 接入指令
AGENT-SKILL.md          easyeda-gateway 技能模板
README.txt              本说明（English: README.en.txt）

停止
----
关掉服务窗口，或运行 stop.bat（Windows）/ sh stop.sh（macOS / Linux）。

安全
----
- 服务只监听 127.0.0.1；除健康检查与配对外，所有接口都要令牌。
- 服务不保存任何模型密钥；Agent 的登录由 Agent 自己管理。
- 桥接不做审批；拿到 MCP 令牌的 Agent 可以执行全部 EDA 接口。请在 Agent 客户端里开启
  写操作确认，并在重要工程上先备份。
- 在线浏览器版没有桌面客户端的系统级接口（如 sys_FileSystem、sys_Window）。
  调用不可用接口会返回 API_UNAVAILABLE_IN_BROWSER；需要 EDA 产出的文件时用 eda_export
  （浏览器版直接返回 base64），再由 Agent 自己写盘。
- 私有化 / 内网部署的浏览器版：桥接会自动允许 localhost、内网 IP、单标签主机名和内网域名，
  直接连接；公网自定义域名的部署首次需要在设置里输入服务窗口显示的 6 位配对码，之后自动重连。
