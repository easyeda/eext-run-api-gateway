# Run API Gateway

English | [中文描述](https://github.com/easyeda/eext-run-api-gateway/blob/main/README.md)

Connect JLCEDA Pro (EasyEDA Pro) to your own AI tool. Chat in Trae, WorkBuddy, Codex, Claude Code,
Cursor, or Claude Desktop, and let the AI read and edit the current EDA project.

> [!IMPORTANT]
> If you are using the JLCEDA Pro desktop client, use the latest client's built-in local CLI/MCP bridge
> for your agent instead of this extension — local CLI bridging is faster, more stable, and uses
> fewer tokens. Guide: https://prodocs.easyeda.com/en/api/guide/cli.html

This V2 release is a major break update from V1. Its scripts and skill are not compatible with the old
version, so reinstall and reconnect by following the guide below.

**Differences between V2.x and V1.x**:

1. V2 is a rewrite: the agent side always uses MCP (HTTP or stdio relay) by default, and also supports a CLI mode for clients that cannot install MCP; extension-to-bridge uses HTTP by default and automatically falls back to WebSocket when an embedded browser (such as JLCONE) blocks local HTTP; V1 used WebSocket on the agent side directly.
2. V2 fixes the connection reliability issues in V1.
3. V2 bundles the skill, so you no longer need to install the "easyeda-api" skill separately.
4. V2 supports MCP (HTTP / stdio) and CLI modes; the bridge service can be started in the background by the agent, and is stopped with `stop.bat` / `stop.sh` (or by closing the `start-gateway.bat` window).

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
registers the MCP tools, and starts the service. Ask it to call `eda_project get_status`;
if it returns the current project, you are done.

If the AI cannot edit its own config, it will print the config and steps for you to paste.

### Agents that cannot install MCP (CLI mode)

If the client does not support MCP, or company IT forbids the agent from installing/registering MCP servers, use CLI mode: **no MCP registration and no MCP config changes** — the agent calls the same `eda_*` tools through local commands.

1. In **Settings -> Agent**, copy the prompt from the "CLI mode (no MCP install)" card and send it to the agent; or ask it to read `<service folder>/AGENT-SETUP.md`.
2. The agent only installs the `easyeda-gateway` skill and does not modify any MCP config.
3. If no service is running, `tools` / `call` start the bridge in the background automatically; you can also run `start-gateway.bat` / `sh start-gateway.sh` manually.
4. In JLCEDA Pro open **Run API Gateway -> Open Run API Gateway...** and keep the panel open or minimized.
5. Verify:

```shell
node "<service folder>/bridge.mjs" status
node "<service folder>/bridge.mjs" tools
node "<service folder>/bridge.mjs" call eda_context '{}'
```

- For long JSON arguments, write them to a file: `node "<service folder>/bridge.mjs" call eda_project --args-file tmp/args.json`.
- With several EDA windows open, `status` lists all connected windows in `windows` and `call` targets one with `--window <clientId or project name>` (or the `EASYEDA_GATEWAY_WINDOW` environment variable); see "Multiple windows" below.
- Node must be runnable on the machine; on Windows without Node, run `start-gateway.bat` once (it downloads a portable Node).
- If the agent cannot run local commands at all, use manual HTTP calls to `/mcp` where allowed, or switch to an MCP-capable client.

### Multiple windows

You can open several JLCEDA Pro windows (different projects / pages) at once; open Run API Gateway from the menu in each window and they connect independently:

- With a single window, nothing changes: no extra argument is needed.
- With several windows, every MCP tool takes an optional `window` argument: a `clientId`, a project UUID or a project name (case-insensitive).
  An `eda_context` call without `window` returns the full window list (`ambiguous: true` + `windows`), and other tools without `window` fail with `WINDOW_REQUIRED` plus the list — a call never silently lands in the wrong project.
- If the target window is busy running a long task, new tasks queue for it and are never reassigned to another window; different windows can run tasks in parallel.
- CLI uses `--window` (or `EASYEDA_GATEWAY_WINDOW`); the stdio relay also honors `EASYEDA_GATEWAY_WINDOW` to pin that client to a window; the settings page's Runtime info lists connected windows and marks the current one.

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
| Settings says "local service not found" | Service window closed; external interaction disabled; port outside 49800-49809. Embedded browsers such as JLCONE automatically try the WebSocket fallback; if it still fails, check the `[easyeda-gateway]` logs in the panel / console |
| I previously installed easyeda-api / the old extension | Remove or disable the old `easyeda-api` skill so it stops using the 49620-49629 WebSocket bridge |
| Pairing code always wrong | Untrusted sites and services with automatic pairing off require a code. Use the latest code from the service window. It rotates every 10 minutes. |
| AI gets `EDA_NOT_CONNECTED` | The **EDA extension is not connected to the bridge**; the service may be stopped, the panel closed, or the connection dropped. Reopen the bridge from the menu |
| AI gets `WINDOW_REQUIRED` / is unsure which window to use | Several EDA windows are open: have the agent pass the `window` argument (clientId or project name), or keep only the target window's panel open; see "Multiple windows" |
| AI says an API does not exist | Have it call `eda_context` to read the version; semantic-tool failures are handled by `error.code` (`UNSUPPORTED_IN_VERSION` = not available on this version) |
| Agent cannot connect after moving the installed service folder | Stop and restart the service, then update the `bridge.mjs` path in the agent's MCP config |
| Does WorkBuddy stdio need the bat first? | No; `--mcp-stdio` starts the background service automatically (`autoPair: true`). HTTP still needs the service running |
| Saving fails in the browser edition | No `sys_FileSystem`; `eda_export` returns base64 directly — just have the agent write the file |
| Client does not support MCP / IT forbids installing MCP | Use the "CLI mode (no MCP install)" prompt in Settings; the agent leaves MCP config untouched and runs `node "<service folder>/bridge.mjs" call ...`; the service starts in the background automatically |
| CLI says `node` is not found | On Windows run `start-gateway.bat` once to download portable Node, then use its absolute path (`%LOCALAPPDATA%\easyeda-gateway\node\v26.14.0\node.exe`); on macOS / Linux install Node 20+ |
| Not sure whether the AI supports MCP | Look for "MCP / MCP Servers / Connectors" in its settings; if there is none, use CLI mode |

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

**CLI mode** (for agents that cannot register MCP; recommended):

```shell
node "<service folder>/bridge.mjs" status
node "<service folder>/bridge.mjs" tools
node "<service folder>/bridge.mjs" call eda_context '{}'
node "<service folder>/bridge.mjs" call eda_project --args-file tmp/args.json
```

- No `mcpServers` config is needed; `tools` / `call` start the service in the background automatically (`--no-start` disables this).
- Exit codes: `0` success, `1` tool error, `2` connection / argument error; `--raw` prints the raw JSON-RPC response.
- Port and token are read automatically from `%LOCALAPPDATA%\easyeda-gateway` (macOS / Linux: `~/.config/easyeda-gateway`).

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
| `eda_context` | Runtime environment: runtime (desktop/browser), EDA version, capabilities, canvas selection (first call of every task) |
| `eda_project` | Project domain: `get_status` / `list_projects` / `create_project` (create a project from scratch; after creation it reads the document list and reuses the default Board / schematic / PCB / panel, creating a Board only when none exists) / `open_project` / `open_page` (returns tabId) / `save_document` / `close_document` |
| `eda_api` | Query the API docs: `query` keyword search; `className` / `methodName` progressive signatures (before fallback calls) |
| `eda_library` | Library: `list_libraries` / `search_devices` (lcsc supported; results carry supplierId / symbol / footprint) / `batch_search_devices` (several keywords in one call, v4.1.103+) / `search_footprints` / `search_models3d` / `bind_footprint` / `bind_model3d` / `copy_entry` / `create_device` / `create_footprint` / `create_symbol` (incl. wizard geometry) / `get_source` / `update_source` / `modify_entry` / `render_entry` |
| `eda_call` | Single low-level call (fallback; confirm the API first) |
| `eda_script` | Async function body fallback (120s timeout) |
| `eda_pcb` | PCB: `get_snapshot` (components carry primitiveId, incl. outlineIds) / `set_outline` / `add_pour` / `add_fill` / `get_stackup` / `set_layers` / `place_component` / `move_components` (copper rebuilt automatically) / `route_tracks` / `start_auto_route` (default optimization 1; returns track / via / unrouted counts) / `add_vias` / `set_designator` (designator text) / `delete_primitives` / `import_changes` (schematic→PCB) / `commit_command_group` (commit a lingering group) |
| `eda_schematic` | Schematic: `get_snapshot` / `place_component` / `move_components` / `add_wires` / `add_net_label` / `add_net_flag` / `set_page_size` / `set_designator` (rename + designator text) / `delete_primitives` / `import_changes` (PCB→schematic) |
| `eda_check` | Verification: `get_netlist` / `run_drc` / `get_unrouted` |
| `eda_export` | File output: `export_bom` / `export_gerber` / `export_pick_place` / `export_step` / `export_pdf` / `export_netlist` presets + `save_file` for any file-returning API |
| `eda_task` | Query a task state by taskId (retrieve late results after timeouts / lost responses) |

Except for `eda_task`, every tool accepts an optional `window` argument (target window when several are connected: clientId / project UUID / project name).
| `eda_view` | `take_screenshot` / `take_screenshot_3d` / `render_page` (schematic render as png / svg) / `zoom_to_all` / `zoom_to_region` / `zoom_to_selected` |
| `eda_order` | Ordering: `order_pcb` / `order_smt` / `order_components` / `order_layout`; URL-only by default, never opens or submits automatically |

Fallback calls (`eda_call` / `eda_script`) use `className` and must be confirmed with
`eda_api` first; the semantic tools (`eda_pcb` etc.) already probe versions and degrade for v3.2
internally — call them directly and handle failures by `error.code`.

The API index usually needs no manual work: when the runtime starts after opening the bridge, it compares
the current EDA version with the existing index and rebuilds/uploads it in the background when the versions
differ (including downgrading the EDA client). An index newer than the current EDA is never used.
"Update API index" in settings is only for a forced refresh.

## File output

Whether to write files and where is decided by the agent based on the user's workspace; prefer the workspace.

- **EDA-produced files go through `eda_export`**: presets `export_bom` / `export_gerber` /
  `export_pick_place` / `export_step` / `export_pdf` / `export_netlist` (the PCB or schematic
  interface is picked from the active document); the `save_file` action is the generic fallback for
  any file-returning API. Desktop: with `path` writes directly (no overwrite; `overwrite: true`
  deletes first), without `path` opens the save dialog; **the browser edition returns base64
  directly** and the agent writes the file.
- BOM / pick-and-place files are UTF-16 LE + TSV (with BOM); parsing them as UTF-8 / comma-separated
  produces garbage.
- Agent-generated content (reports, CSV, scripts): write it directly with the agent's own filesystem;
  no MCP call is needed.

When a single tool result exceeds 256 KB, the bridge writes the full JSON to the `blobs/` folder and
returns a `path` plus a preview; the agent reads that file directly.

## Browser edition

The browser edition has no desktop system APIs:

- `eda_context.eda.capabilities.systemApi` is `false`;
- unavailable calls return `API_UNAVAILABLE_IN_BROWSER`;
- for files, `eda_export` returns base64 directly (over 256KB goes to a blobs file) and the agent
  writes it with its own filesystem.
- In the browser edition (including EasyEDA Pro embedded in the JLCONE client), if the page cannot
  reach `127.0.0.1` over HTTP because of Chromium local-network policies, the extension automatically
  falls back to the bridge service at `ws://127.0.0.1:<port>/ws` (same auth and pairing); the agent MCP
  config stays unchanged, and the desktop client / normal browsers still prefer HTTP.
- EDA 3.x browser editions have platform limits: DRC, unrouted check, stackup read/write, 3D preview,
  `render_page`, ordering, closing documents, `commit_command_group` and similar return
  `UNSUPPORTED_IN_BROWSER`; `add_wires` is limited to 4 wires per
  call; creating directly in the project library is rejected with `UNSUPPORTED_IN_VERSION`; use the
  desktop client or 4.x instead.

## Security

- The service listens on `127.0.0.1` only; every endpoint except health and pairing needs a Bearer token.
- No bridge-side approval: anyone holding the token can call every EDA API, including `sys_*`.
- Enable write confirmations in your AI client and back up important projects.
- `eda_export` (including the `save_file` action) can write to any absolute path chosen by the agent;
  verify the workspace path.
- Browser cross-origin: public cloud accepts official JLCEDA / EasyEDA domains; local / intranet
  private deployments are allowed automatically; a public custom-domain private deployment needs the
  pairing code the first time.

## Development and layout

```shell
npm install
npm run build     # package with the formal version from extension.json, no version changes
npm run build:dev # temporary version <version>-<MMDDHHmm>, written into the package only; local files are not touched
npm run debug     # dev push, does not bump the version
npm run lint
npm run index:generate   # rebuild the bundled API index (needs a running client; --cli for panel-less mode)
```

| Path | Contents |
|---|---|
| `src/index.ts` | Extension entry: background runtime, menu, status/settings windows |
| `src/core/runtime.ts` | Background runtime: connection, heartbeat, task poll, execution |
| `src/core/control.ts` | Settings control: pairing, status, MCP config, logs, diagnostics |
| `src/core/executor.ts` | Task execution, result normalization, semantic-tool routing |
| `src/core/tool-kit.ts` | Semantic-tool shared layer: result wrapping, runtime probing, validation, polling |
| `src/core/project.ts` etc | Semantic tools: project / library / pcb / schematic / check / export / view / order |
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
