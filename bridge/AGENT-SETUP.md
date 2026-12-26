# Run API Gateway 接入指令（给 Agent）

你的任务：把 Run API Gateway 接入当前客户端，让 `eda_*` 成为可以直接调用的原生工具。

## 执行步骤

1. **确定服务目录**：本文件所在目录就是服务目录（下文记为 `<服务目录>`）。
   - 将 `bridge.mjs`、`config.json`、`AGENT-SKILL.md`、`start-gateway.bat`、`start-gateway.sh`
     复制到**你自己的默认 MCP / 服务目录**（长期保留）；没有默认目录时，再用
     Windows `%USERPROFILE%\.easyeda-gateway`、macOS / Linux `~/.easyeda-gateway`；
   - 不要使用下载目录或临时目录；安装后不要移动或删除。
2. **安装技能**：把 `AGENT-SKILL.md` 安装为你的技能 `easyeda-gateway`。
   - Claude Code：复制到 `~/.claude/skills/easyeda-gateway/SKILL.md`；
   - 其他客户端：放到自己的 skills / commands / prompt 目录；
   - 安装后把技能里的 `<服务目录>` 改成第 1 步的安装目录。
3. **处理旧技能**：检查是否存在旧版 `easyeda-api` 技能。
   - 如果存在，询问用户是否移除或禁用；
   - 用户确认前不要删除；
   - 用户还要用它做 API 文档或扩展开发时，可以保留，但不要使用它的 WebSocket 桥接或 `/execute`。
4. **选择接入方式**：
   - 客户端支持 `command` / `args` → 用 stdio；
   - 支持 `url` / `headers` → 用 HTTP；
   - 两者都支持 → 优先 HTTP；
   - **客户端不支持 MCP，或 IT 禁止 Agent 安装/注册 MCP → 用 CLI 模式**：
     不要写入或修改任何 `mcpServers` 配置，只安装技能；用
     `node "<安装目录>/bridge.mjs" status / tools / call <tool> --args-file <json>`
     调用工具（服务未运行时 `tools` / `call` 会自动在后台拉起桥接服务）；
   - 既不能注册 MCP 也不能运行本地命令 → 告诉用户该客户端无法接入。
   选择 stdio / HTTP 时，将配置写入客户端的**持久** `mcpServers`，键名使用 `easyeda-gateway`。
5. **启动服务**：
   - stdio：配置 `node "<安装目录>/bridge.mjs" --mcp-stdio`；它会先找现有服务，找不到会自动在后台拉起；
   - HTTP：后台运行 `node "<安装目录>/bridge.mjs"`，再连接 `http://127.0.0.1:<port>/mcp`；
   - CLI：`call` / `tools` 会自动拉起服务；`status` 只检查不启动；也可以让用户手动运行 `<服务目录>/start-gateway.bat`（macOS / Linux：`sh start-gateway.sh`）；
   - 找不到 `node`：Windows 检查 `%LOCALAPPDATA%\easyeda-gateway\endpoint.json` 对应的便携版
     `%LOCALAPPDATA%\easyeda-gateway\node\v26.14.0\node.exe`；macOS / Linux 用 `which node` 检查；
   - 只有你无法启动时，才让用户运行 `<服务目录>/start-gateway.bat`（macOS / Linux：`sh start-gateway.sh`）。
6. **重载并验证**：
   - 重载 / 重启客户端；
   - MCP 模式：确认工具列表出现 `eda_context`、`eda_project`、`eda_api`、`eda_library`、`eda_call`、
     `eda_script`、`eda_pcb`、`eda_schematic`、`eda_check`、`eda_export`、`eda_task`、`eda_view`、`eda_order`；
     调用 `eda_context`；
   - CLI 模式：运行 `node "<安装目录>/bridge.mjs" status` 确认 `edaConnected`，再运行
     `node "<安装目录>/bridge.mjs" call eda_context '{}'`；
   - 返回当前工程 → 接通；
     - 返回 `EDA_NOT_CONNECTED`（扩展未连到桥接服务）→ 让用户点顶部菜单
       **Run API Gateway → 开启桥接...**（或「设置...」），并保持状态面板打开或最小化；
       关闭状态面板会断开连接；
     - 连接被拒绝 → 服务未启动或端口不一致。
   - 如果 `config.json` 里 `autoPair=false`，或私有化部署 / 公网自定义域名等非自动配对来源，
     EDA 弹窗会要求输入 6 位配对码：运行 `node "<安装目录>/bridge.mjs" status` 读取 `pairingCode`
     字段（或 `GET http://127.0.0.1:<port>/v1/health` 取 `data.pairingCode`），
     **在你的回复里把配对码原样告诉用户**，让用户在 EDA 弹窗 / 设置 → 连接里输入；
     配对码 10 分钟轮换，过期就重新读一次，不要猜数字。
7. **不能修改自己的配置时**：不要猜路径。把客户端名称、应使用 stdio 还是 HTTP、完整 JSON、
   重载 / 重启提示输出给用户，让用户自己粘贴。

## 运行信息

| 信息 | 位置 |
|---|---|
| 服务目录 | 本文件所在目录 |
| 桥接脚本 | `<服务目录>/bridge.mjs` |
| 端口范围 | 49800–49809 |
| 实际端口 | `%LOCALAPPDATA%\easyeda-gateway\endpoint.json` 的 `port`（macOS / Linux：`~/.config/easyeda-gateway/endpoint.json`） |
| MCP 令牌 | 同目录 `tokens.json` 的 `agent` 字段 |
| HTTP 地址 | `http://127.0.0.1:<port>/mcp` |

如果用户设置了 `EASYEDA_GATEWAY_HOME`，以该目录为准。
如果 `endpoint.json` 不存在，说明服务未启动：让用户运行 `start-gateway.bat`（macOS / Linux：`sh start-gateway.sh`），并保持窗口打开。

## CLI 模式（无法注册 MCP 时）

不安装、不注册 MCP server，不修改 MCP 配置，只使用本地命令：

```text
node "<安装目录>/bridge.mjs" status
node "<安装目录>/bridge.mjs" tools
node "<安装目录>/bridge.mjs" call eda_context '{}'
node "<安装目录>/bridge.mjs" call eda_project --args-file tmp/args.json
```

- `tools` / `call` 在服务未运行时会自动在后台拉起桥接服务；`status` 只检查状态，不会自动启动。
- 长 JSON 写入临时文件用 `--args-file`；也可用 `--args -` 从 stdin 读取。
- 退出码：`0` 成功、`1` 工具返回错误、`2` 连接/参数错误；`--raw` 可查看完整 JSON-RPC 响应。
- 多窗口：`status` 的 `windows` 列出所有已连接窗口；`call` 用 `--window <clientId 或工程名>` 指定窗口，
  或设置环境变量 `EASYEDA_GATEWAY_WINDOW`（MCP 工具统一用参数 `window`，规则见 `AGENT-SKILL.md` 1.3）。

## MCP 配置示例

stdio：

```text
{
  "mcpServers": {
    "easyeda-gateway": {
      "command": "node",
      "args": ["<安装目录>/bridge.mjs", "--mcp-stdio"],
      "cwd": "<安装目录>"
    }
  }
}
```

HTTP：

```text
{
  "mcpServers": {
    "easyeda-gateway": {
      "url": "http://127.0.0.1:<port>/mcp",
      "headers": {
        "Authorization": "Bearer <tokens.json 里的 agent 令牌>"
      }
    }
  }
}
```

Windows 路径写成 `C:\\path\\to\\bridge.mjs` 或 `C:/path/to/bridge.mjs`；路径有空格也可以。

## 客户端入口

- **Trae**：设置 → MCP（或 MCP Servers）→ 添加 / 手动配置。
- **WorkBuddy**：MCP / 连接器 / 插件设置 → 添加本地命令或远程 MCP。
- **Cursor**：设置 → MCP → Add new global MCP server。
- **Claude Desktop**：编辑 `claude_desktop_config.json`（Windows `%APPDATA%\Claude\`；macOS
  `~/Library/Application Support/Claude/`），加入 stdio 配置后完全退出并重启。
- **Codex CLI**：在 `~/.codex/config.toml` 添加，或运行
  `codex mcp add easyeda-gateway --url http://127.0.0.1:<port>/mcp`。
- **VS Code / 其他**：在 MCP 设置里添加 `mcpServers.easyeda-gateway`。

## 合并规则

如果客户端已有 `mcpServers`，只新增 `easyeda-gateway`，不要删除其他服务；保持 JSON 合法。
