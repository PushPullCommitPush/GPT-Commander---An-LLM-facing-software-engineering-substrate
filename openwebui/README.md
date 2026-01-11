# OpenWebUI: Commander MCP Bridge (Sparse + CLI)

This Function plugin exposes a small OpenWebUI tool surface that can drive a full Commander MCP instance. It keeps the UI sparse while still giving dense CLI access.

## Files
- `openwebui/commander_mcp_bridge.py`

## Install
1) In OpenWebUI, open **Functions**.
2) Create a new Function.
3) Paste the contents of `commander_mcp_bridge.py`.
4) Set an environment variable in the Function (or per tool call):
   - `COMMANDER_MCP_URL` = your MCP URL (example: `https://your-host/desktop/mcp`)

## Tools
- `commander_tools(mcp_url?, hide_git=true)`
- `commander_call(tool, args?, mcp_url?)`
- `codex_cli(args, cwd?, env?, timeout_ms?, max_buffer_bytes?, input_text?, mcp_url?)`
- `claude_cli(args, cwd?, env?, timeout_ms?, max_buffer_bytes?, input_text?, mcp_url?)`
- `gemini_cli(args, cwd?, env?, timeout_ms?, max_buffer_bytes?, input_text?, mcp_url?)`

## Example
```json
{
  "tool": "commander_call",
  "args": {
    "tool": "list_directory",
    "args": { "path": "." }
  }
}
```
