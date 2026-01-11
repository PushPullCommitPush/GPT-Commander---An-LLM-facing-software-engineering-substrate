"""
title: Commander MCP Bridge (Sparse + CLI)
author: PushPullCommitPush
description: OpenWebUI function exposing sparse Commander MCP calls plus dense CLI wrappers.
requirements: requests
version: 0.1.0
"""

import json
import os
import uuid
from typing import Any, Dict, Iterable, List, Optional
from urllib.parse import urlparse

import requests

DEFAULT_TIMEOUT_MS = 120000


class CommanderMcpClient:
    def __init__(self, mcp_url: str, timeout_ms: int = DEFAULT_TIMEOUT_MS) -> None:
        self.mcp_url = mcp_url.rstrip("/")
        self.timeout = timeout_ms / 1000.0

    def _iter_sse_events(self, response: requests.Response) -> Iterable[Dict[str, str]]:
        event = None
        data_lines: List[str] = []
        for raw_line in response.iter_lines(decode_unicode=True):
            if raw_line is None:
                continue
            line = raw_line.strip("\r")
            if line == "":
                if event is not None or data_lines:
                    yield {"event": event or "message", "data": "\n".join(data_lines)}
                    event = None
                    data_lines = []
                continue
            if line.startswith(":"):
                continue
            if line.startswith("event:"):
                event = line[len("event:") :].strip()
                continue
            if line.startswith("data:"):
                data_lines.append(line[len("data:") :].lstrip())
                continue
        if event is not None or data_lines:
            yield {"event": event or "message", "data": "\n".join(data_lines)}

    def _resolve_messages_url(self, endpoint: str) -> str:
        if endpoint.startswith("http://") or endpoint.startswith("https://"):
            return endpoint
        parsed = urlparse(self.mcp_url)
        base_path = parsed.path.rstrip("/")
        for suffix in ("/mcp", "/sse", "/mcpsse"):
            if base_path.endswith(suffix):
                base_path = base_path[: -len(suffix)]
                break
        base = parsed._replace(path=base_path, params="", query="", fragment="").geturl()
        if base.endswith("/"):
            base = base[:-1]
        return base + endpoint

    def _open_sse(self) -> tuple[requests.Response, Iterable[Dict[str, str]], str]:
        response = requests.get(
            self.mcp_url,
            headers={"Accept": "text/event-stream"},
            stream=True,
            timeout=(10, self.timeout),
        )
        response.raise_for_status()
        event_iter = self._iter_sse_events(response)
        endpoint = None
        for event in event_iter:
            if event.get("event") == "endpoint":
                endpoint = event.get("data", "").strip()
                break
        if not endpoint:
            response.close()
            raise RuntimeError("No endpoint event from MCP server")
        return response, event_iter, self._resolve_messages_url(endpoint)

    def request(self, method: str, params: Dict[str, Any]) -> Dict[str, Any]:
        request_id = str(uuid.uuid4())
        payload = {
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
            "params": params,
        }
        response, event_iter, messages_url = self._open_sse()
        try:
            post = requests.post(messages_url, json=payload, timeout=self.timeout)
            post.raise_for_status()
            for event in event_iter:
                if event.get("event") != "message":
                    continue
                try:
                    message = json.loads(event.get("data", ""))
                except json.JSONDecodeError:
                    continue
                if message.get("id") == request_id:
                    return message
            raise RuntimeError("No response from MCP server")
        finally:
            response.close()

    def list_tools(self) -> Dict[str, Any]:
        return self.request("tools/list", {})

    def call_tool(self, name: str, arguments: Dict[str, Any]) -> Dict[str, Any]:
        return self.request("tools/call", {"name": name, "arguments": arguments})


def _resolve_mcp_url(mcp_url: Optional[str]) -> str:
    url = mcp_url or os.getenv("COMMANDER_MCP_URL") or os.getenv("MCP_URL") or os.getenv("MCP_ENDPOINT")
    if not url:
        raise ValueError("mcp_url is required or set COMMANDER_MCP_URL")
    return url


class Tools:
    def commander_tools(self, mcp_url: Optional[str] = None, hide_git: bool = True) -> str:
        try:
            client = CommanderMcpClient(_resolve_mcp_url(mcp_url))
            response = client.list_tools()
            tools = response.get("result", {}).get("tools", [])
            if hide_git:
                tools = [tool for tool in tools if not tool.get("name", "").startswith("git_")]
            return json.dumps({"tools": tools, "count": len(tools)})
        except Exception as exc:
            return json.dumps({"ok": False, "error": str(exc)})

    def commander_call(self, tool: str, args: Optional[Dict[str, Any]] = None, mcp_url: Optional[str] = None) -> str:
        try:
            client = CommanderMcpClient(_resolve_mcp_url(mcp_url))
            response = client.call_tool(tool, args or {})
            return json.dumps(response)
        except Exception as exc:
            return json.dumps({"ok": False, "error": str(exc)})

    def codex_cli(
        self,
        args: List[str],
        cwd: Optional[str] = None,
        env: Optional[Dict[str, str]] = None,
        timeout_ms: Optional[int] = None,
        max_buffer_bytes: Optional[int] = None,
        input_text: Optional[str] = None,
        mcp_url: Optional[str] = None,
    ) -> str:
        payload: Dict[str, Any] = {"args": args}
        if cwd:
            payload["cwd"] = cwd
        if env:
            payload["env"] = env
        if timeout_ms is not None:
            payload["timeoutMs"] = timeout_ms
        if max_buffer_bytes is not None:
            payload["maxBufferBytes"] = max_buffer_bytes
        if input_text is not None:
            payload["input"] = input_text
        return self.commander_call("codex_run", payload, mcp_url)

    def claude_cli(
        self,
        args: List[str],
        cwd: Optional[str] = None,
        env: Optional[Dict[str, str]] = None,
        timeout_ms: Optional[int] = None,
        max_buffer_bytes: Optional[int] = None,
        input_text: Optional[str] = None,
        mcp_url: Optional[str] = None,
    ) -> str:
        payload: Dict[str, Any] = {"args": args}
        if cwd:
            payload["cwd"] = cwd
        if env:
            payload["env"] = env
        if timeout_ms is not None:
            payload["timeoutMs"] = timeout_ms
        if max_buffer_bytes is not None:
            payload["maxBufferBytes"] = max_buffer_bytes
        if input_text is not None:
            payload["input"] = input_text
        return self.commander_call("claude_run", payload, mcp_url)

    def gemini_cli(
        self,
        args: List[str],
        cwd: Optional[str] = None,
        env: Optional[Dict[str, str]] = None,
        timeout_ms: Optional[int] = None,
        max_buffer_bytes: Optional[int] = None,
        input_text: Optional[str] = None,
        mcp_url: Optional[str] = None,
    ) -> str:
        payload: Dict[str, Any] = {"args": args}
        if cwd:
            payload["cwd"] = cwd
        if env:
            payload["env"] = env
        if timeout_ms is not None:
            payload["timeoutMs"] = timeout_ms
        if max_buffer_bytes is not None:
            payload["maxBufferBytes"] = max_buffer_bytes
        if input_text is not None:
            payload["input"] = input_text
        return self.commander_call("gemini_run", payload, mcp_url)
