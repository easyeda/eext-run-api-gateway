# 2.0.1 - 2026.12.21

## 中文

1. 新增 WebSocket 回退通道：在 JLCONE 等内嵌 Chromium 中网页版无法用 fetch/XHR 访问 127.0.0.1 时，扩展自动改走桥接服务的 ws://127.0.0.1:<port>/ws；Agent 侧 MCP 配置不变

## English

1. Added a WebSocket fallback transport: when the browser edition inside embedded Chromium (such as JLCONE) cannot reach 127.0.0.1 via fetch/XHR, the extension automatically switches to the bridge's ws://127.0.0.1:<port>/ws RPC endpoint; the agent-side MCP setup is unchanged.


# 2.0.0 - 2026.12.15

## 中文

此版本为 Run API Gateway 重大破坏性版本更新。请安装后根据教程步骤使用 agent 重新安装连接。

1. 移除websocket通讯方式，改为mcp/http，增强连接稳定性
2. 支持提示词让AI自动安装mcp
3. 手动启动和关闭桥接
4. 完整覆盖旧版功能，提供 13 个mcp工具
5. 自带SKILL，agent安装时自动安装，无需旧版大量skill文档，agent按需查询api
6. 增加弹窗界面和设置


## English

This is a major break release of Run API Gateway. After installing it, reinstall and reconnect the
agent by following the guide.

1. Removed the WebSocket transport and switched to MCP/HTTP for more reliable connections.
2. The agent can install the MCP service from a prompt.
3. The bridge is started and stopped manually.
4. Full feature coverage of the previous version. Provide 13 mcp tools.
5. Bundled skill; the agent installs it automatically and queries the API on demand, so the large
   legacy skill docs are no longer needed.
6. Added the settings window and UI.



# 1.0.X 旧版本记录 / Legacy releases

https://github.com/easyeda/eext-run-api-gateway/blob/v1.0.9-ws-latest/CHANGELOG.md

V1.x 版代码分支 / V1.x code branch: https://github.com/easyeda/eext-run-api-gateway/tree/v1.0.9-ws-latest