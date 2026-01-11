# GPT Desktop Commander MCP - One Sheet

## What it is
A security-first MCP server with filesystem + shell tools, optional IDE bridge (VS Code), and opinionated build/test/lint primitives. Runs as stdio or SSE/HTTP.

## Runtime modes
1) Stdio (local MCP client)
- Launches `dist/index.js` directly.

2) SSE/HTTP (URL-based clients)
- Launch `dist/sse.js` and point clients at `/mcp`.
- The server returns a `/messages` endpoint automatically.

## Config (runtime)
File: `~/.gpt-desktop-commander/config.json`
Key fields:
- `allowedDirectories`, `blockedCommands`, `fileReadLimitBytes`, `fileWriteLineLimit`, `processTtlMinutes`
- `telemetryEnabled`, `telemetryLogFile`, `telemetryMaxEvents`
- `onboarding` (mandatory gate before tools unlock)
- `memoryMcp` (URL + defaults for quick notes)
- `ideBridge` (see below)

Load order:
- Use `GPT_DC_CONFIG` to pin a config path.
- Config is read on server start; restart the server to apply edits.

## Onboarding gate
When enabled, only onboarding tools are available until completed:
1) `commander_onboard` (get the one sheet + steps)
2) `tools/list`
3) `list_directory` and `start_search`
4) `commander_finish` (unlocks all tools)

## IDE bridge (VS Code)
Enable in config:
```json
{
  "ideBridge": {
    "enabled": true,
    "host": "127.0.0.1",
    "port": 7311,
    "token": "YOUR_TOKEN",
    "requestTimeoutMs": 15000,
    "originAllowlist": []
  }
}
```
VS Code settings:
```
gptDesktopCommander.bridgeUrl = "ws://127.0.0.1:7311"
gptDesktopCommander.bridgeToken = "YOUR_TOKEN"
```
First call `ide_list_workspaces()` to get `workspaceId`, then use it for:
- `ide_get_diagnostics`, `ide_symbol_search`, `ide_find_references`
- `ide_read_buffer` (unsaved buffers)
- `ide_apply_workspace_edit` (atomic edits)

## Opinionated primitives
Project detection: Node/TS + Python (from `package.json`, `pyproject.toml`, etc.)
Tools:
- `project_info`
- `run_tests`, `run_unit_tests`, `run_integration_tests`
- `lint`, `format`, `typecheck`, `build`
- `dev_server_start` / `dev_server_stop`
- `git_status`, `git_diff`, `git_commit_prepare`
- `search_code`, `open_file_at_line`, `find_symbol`

## Memory notes
Quickly store ad hoc notes into the Memory MCP via `memory_note`.
Config:
```json
{
  "memoryMcp": {
    "enabled": true,
    "url": "https://memory.example/mcp",
    "defaultType": "note"
  }
}
```

## CLI tool wrappers (env-driven)
Expose CLI wrappers by setting paths:
- `CODEX_PATH` -> `codex_run`
- `CLAUDE_PATH` -> `claude_run`
- `GEMINI_PATH`, `GEMINI_WORKDIR` -> `gemini_run`

## Telemetry
Enable `telemetryEnabled` to track totals, failures, durations.
Use `get_metrics(includeEvents?, maxEvents?)` for snapshots.
Optional JSONL log at `telemetryLogFile`.

## Common env vars
Server:
- `GPT_DC_CONFIG` (config path)
- `GPT_DC_HOST`, `GPT_DC_PORT` (SSE host/port)
- `GPT_DC_TAILNET_HOST` (allowed host list)
- `GPT_DC_ABSOLUTE_ENDPOINT` (absolute base for `/messages` rewrite)
- `GPT_DC_TLS_KEY`, `GPT_DC_TLS_CERT` (optional HTTPS)

## Quick start (SSE + URL client)
```bash
npm run build
GPT_DC_HOST=127.0.0.1 GPT_DC_PORT=3333 \
GPT_DC_TAILNET_HOST="YOUR_HOST.ts.net" \
GPT_DC_ABSOLUTE_ENDPOINT="https://YOUR_HOST.ts.net/desktop" \
GPT_DC_CONFIG="$HOME/.gpt-desktop-commander/config.json" \
nohup node dist/sse.js > /tmp/desktop-commander.log 2>&1 &
```
Client URL: `https://YOUR_HOST.ts.net/desktop/mcp`

## Gotchas
- After changing config or tool env vars, restart the server and open a new MCP session.
- IDE bridge requires the VS Code extension running and a matching token.
