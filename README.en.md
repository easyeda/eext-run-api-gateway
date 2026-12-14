# Run API Gateway

English | [中文描述](https://github.com/easyeda/eext-run-api-gateway/blob/main/README.md)

Connect JLCEDA Pro (EasyEDA Pro) to your own AI tool. Chat in Trae, WorkBuddy, Codex, Claude Code,
Cursor, or Claude Desktop, and let the AI read and edit the current EDA project.

This V2 release is a major change from V1. Its scripts and skill are not compatible with the old
version, so reinstall and reconnect by following the guide below.

**Differences between V2.x and V1.x**:

1. V2 is a rewrite that bridges over MCP/HTTP; V1 used WebSocket.
2. V2 fixes the connection reliability issues in V1.
3. V2 bundles the skill, so you no longer need to install the "easyeda-api" skill separately.
4. In V2 the bridge must be started and stopped manually.

> Ordinary users only need the first half. Architecture, manual configuration, and development
> notes are in the second half.

> **Fastest path**: install the extension -> export and extract the service package into any folder
> (remember the path) -> open **Settings... -> Agent**, click "Let the agent install
> itself", and send the prompt (with that extracted folder as the service folder) to your AI. The
> agent installs the service, creates the skill, starts it, and writes the MCP config.

|Connect|Agent|
|---|---|
|![Connection](images/settings-connection-en.jpg)|![Agent](images/settings-agent-en.jpg)|

---

# Part 1 — Ordinary users: three steps

## What it does

- Say things like "move these two resistors apart", "check DRC", or "export BOM" in your AI tool.
- The AI operates EDA through Run API Gateway; you do not need a chat box inside EDA.
- The extension stores no model account; your AI tool manages its own login.
- The extension does not ask for approval. Enable write confirmations in your AI tool.

## What you need

1. JLCEDA Pro (desktop client or browser edition).
2. This extension: `run-api-gateway_v<version>.eext`.
3. An MCP-capable AI tool: Trae, WorkBuddy, Codex, Claude Code, Cursor, Claude Desktop, etc.

## Step 1 — Install the extension

1. In EDA open **Advanced -> Extension Manager -> Import** and pick the `.eext` file.
2. Find "Run API Gateway" and enable **External Interaction**.
3. The top menu now shows **Run API Gateway -> Open Run API Gateway...** and **Settings...**.

## Step 2 — Export and extract the service package

This is the only manual setup:

1. Click **Run API Gateway -> Settings...** (opening "Open Run API Gateway..." the first time also leads here).
2. Under **Connection**, click **Export service package** and save `easyeda-gateway.zip`.
3. Extract it into any folder, for example `D:\tools\easyeda-gateway`, and remember the path.
   Give that path to the agent next; it reads `AGENT-SETUP.md` there, copies the service into its own
   default MCP folder, and the original extracted folder can then be deleted.

> No manual service start, no manual bat, and no manual Node setup.
> The agent completes the rest from this extracted folder.

## Step 3 — Send the prompt to the agent

After extracting, copy the line below (replace the path with the folder from Step 2) and send it to your AI:

```text
Read "<service folder>/AGENT-SETUP.md" and follow its steps to connect Run API Gateway to yourself.
```

**Settings -> Agent -> Let the agent install itself** fills in this prompt automatically.

The agent follows `AGENT-SETUP.md`: copies the service, installs the `easyeda-gateway` skill,
registers the MCP tools, and starts the service. Ask it to call `eda_context`; if it returns the
current project, you are done.

If the AI cannot edit its own config, it will print the config and steps for you to paste.

### Only when the agent cannot do it automatically

Then let the user step in:

| Case | What to do |
|---|---|
| HTTP connection | Double-click `start-gateway.bat` in the extracted folder (macOS / Linux: `sh start-gateway.sh`) and keep the window open |
| Agent cannot find Node / cannot start | Run the same script; Windows downloads a portable Node automatically, macOS / Linux needs Node.js 20+ |
| `autoPair: false` | Start the service manually, then enter the pairing code under Settings -> Connection |
| You need logs | Run the script manually; the window shows the MCP endpoint, token, and errors |

After a manual start, keep the service window open; closing it stops the service.
In all cases, the EDA extension connects only after the user opens Run API Gateway from the menu.

## Upgrading from the old version (easyeda-api skill)

The old Run API Gateway used the `easyeda-api` skill over a WebSocket bridge (ports 49620-49629);
this version uses MCP (ports 49800-49809) and the `easyeda-gateway` skill. The two overlap, so having
both enabled can send the agent down the wrong path. When upgrading:

1. Install the new `.eext` over the old extension.
2. Let the agent install `easyeda-gateway`. It checks for the old skill and asks whether to remove or
   disable `easyeda-api`; confirm before changing anything, and do not delete it silently.
3. If you still use `easyeda-api` for API documentation or extension development, keep it, but stop
   using its WebSocket bridge and `/execute`; perform all EDA operations through the `eda_*` tools.
4. Ports 49620-49629 are no longer used; the service id and config folder are now `easyeda-gateway`
   (Windows `%LOCALAPPDATA%\easyeda-gateway`, macOS / Linux `~/.config/easyeda-gateway`). The new
   folder starts with a fresh token; the old folder is not migrated automatically.
5. A future `easyeda-api` update will remove the old Run API Gateway descriptions and scripts and
   point users to this version.

## FAQ

| Symptom | Fix |
|---|---|
| Settings says "local service not found" | Service window closed; external interaction disabled; port outside 49800-49809 |
| I previously installed easyeda-api / the old extension | Remove or disable the old `easyeda-api` skill so it stops using the 49620-49629 WebSocket bridge |
| Pairing code always wrong | A code is only needed when `autoPair: false`; it rotates every 10 minutes, use the latest one |
| AI gets `EDA_NOT_CONNECTED` | The **EDA extension is not connected to the bridge**; the service may be stopped, the panel closed, or the connection dropped. Reopen the bridge from the menu |
| AI says an API does not exist | Call `eda_context` first; the browser edition lacks system APIs |
| Agent cannot connect after moving the installed service folder | Stop and restart the service, then update the `bridge.mjs` path in the agent's MCP config |
| Does WorkBuddy stdio need the bat first? | No; `--mcp-stdio` starts the background service automatically (`autoPair: true`). HTTP still needs the service running |
| Saving fails in the browser edition | No `sys_FileSystem`; have the agent use `eda_script` to return base64 and write the file itself |
| Not sure whether the AI supports MCP | Look for "MCP / MCP Servers / Connectors" in its settings |

---

# Part 2 — Advanced: architecture, manual setup, development

## How it works

```
GUI agent (Trae / WorkBuddy / Codex GUI ...)      CLI agent (Codex CLI / Claude Code ...)
                    │                                      │
                    │        MCP Streamable HTTP            │  HTTP or stdio relay
                    └──────────────┬───────────────────────┘
                                   ▼
                         bridge.mjs (local background service)
                     pairing / task queue / MCP / files / logs
                                   │ long-poll tasks, post results
                                   ▼
                    EDA extension entry (runs after the menu opens, executes eda_* calls)
                                   ▲
                                   │ read-only status
                    EDA compact panel (status + info + settings)
```

- No bridge-side approval and no permission modes: anyone holding the MCP token can call every EDA API.
- The connection starts only after you open the status panel or settings from the menu; closing the
  status panel disconnects it. Closing settings or minimizing does not disconnect.
- The extension stores no model keys.

## Manual connection

**HTTP MCP** (Trae, Codex, Cursor, VS Code, ...):

```text
URL:    http://127.0.0.1:<port>/mcp
Header: Authorization: Bearer <token>
```

**stdio relay** (Claude Desktop, stdio-only clients):

```text
command: node
args:    ["<service folder>/bridge.mjs", "--mcp-stdio"]
cwd:     <service folder>
```

The stdio relay first looks for a running local service; if none is found, it starts one in the
background, so an existing service is never duplicated. If the client cannot find `node`, set
`command` to the portable executable's absolute path:
`%LOCALAPPDATA%\easyeda-gateway\node\v26.14.0\node.exe` (created after running the bat once).
The settings page generates ready-to-copy JSON.

## Client check

| Client supports | Use |
|---|---|
| `command` / `args` (stdio) | stdio, most compatible |
| `url` / `headers` (HTTP) | HTTP |
| both | prefer HTTP; fall back to stdio |
| neither | it is not an MCP client |

## MCP tools

| Tool | Purpose |
|---|---|
| `eda_context` | Project, document, page, selection, EDA version, client/browser mode, system API capabilities |
| `eda_api` | Progressive namespace / class / method lookup |
| `eda_api_search` | Keyword search over the API index |
| `eda_call` | Call `eda.<class>.<method>(...args)` |
| `eda_batch` | Several calls in one round trip |
| `eda_script` | Run an async function body with `eda` injected |
| `eda_save_file` | Call a file-returning API; pass `path` to write into the workspace, omit it to open the save dialog |
| `eda_task_status` | Query task state |

`eda_call` / `eda_batch` / `eda_save_file` all use `className` for the class parameter.

The API index usually needs no manual work: when the runtime starts after opening the bridge, it compares
the current EDA version with the existing index and rebuilds/uploads it in the background when the versions
differ (including downgrading the EDA client). An index newer than the current EDA is never used.
"Update API index" in settings is only for a forced refresh.

## File output

Whether to write files and where is decided by the agent based on the user's workspace; prefer the workspace.

- Files produced by editor APIs (Gerber, BOM, pick-and-place, STEP, PDF): use `eda_save_file`.
  Pass `path` (absolute path including the filename) to write into the workspace; omit it to open the
  system save dialog.
- Agent-generated content (reports, CSV, scripts): write it directly with the agent's own filesystem;
  no MCP call is needed.

When a single tool result exceeds 256 KB, the bridge writes the full JSON to the `blobs/` folder and
returns a `path` plus a preview; the agent reads that file directly.

## Browser edition

The browser edition has no desktop system APIs:

- `eda_context.eda.capabilities.systemApi` is `false`;
- unavailable calls return `API_UNAVAILABLE_IN_BROWSER`;
- `eda_save_file` returns `UNSUPPORTED_IN_BROWSER`; to save an EDA-generated file, use
  `eda_script` to return base64 and write it with the agent's own filesystem.

## Security

- The service listens on `127.0.0.1` only; every endpoint except health and pairing needs a Bearer token.
- No bridge-side approval: anyone holding the token can call every EDA API, including `sys_*`.
- Enable write confirmations in your AI client and back up important projects.
- `eda_save_file` can write to any absolute path chosen by the agent; verify the workspace path.
- Browser cross-origin: public cloud accepts official JLCEDA / EasyEDA domains; local / intranet
  private deployments are allowed automatically; a public custom-domain private deployment needs the
  pairing code the first time.

## Development and layout

```shell
npm install
npm run build     # bump patch, output build/dist/run-api-gateway_v<version>.eext
npm run debug     # dev push, does not bump the version
npm run lint
npm run index:generate   # rebuild the bundled API index (runtime index updates by EDA version)
```

| Path | Contents |
|---|---|
| `src/index.ts` | Extension entry: background runtime, menu, status/settings windows |
| `src/core/runtime.ts` | Background runtime: connection, heartbeat, task poll, execution |
| `src/core/control.ts` | Settings control: pairing, status, MCP config, logs, diagnostics |
| `src/core/executor.ts` | Task execution and result normalization |
| `iframe/src/` | Settings panel source (no framework) |
| `bridge/bridge.mjs` | Local bridge service (single file, zero dependencies) |
| `bridge/AGENT-SETUP.md` | Agent self-setup guide |
| `build/` | Version, assets, packaging |

## Uninstall

1. Remove Run API Gateway in **Advanced -> Extension Manager**.
2. Delete the extracted service folder.
3. To remove tokens and logs, delete `%LOCALAPPDATA%\easyeda-gateway`
   (macOS / Linux: `~/.config/easyeda-gateway`).
4. Delete `%LOCALAPPDATA%\easyeda-gateway\node` if you no longer need the portable Node.js.
