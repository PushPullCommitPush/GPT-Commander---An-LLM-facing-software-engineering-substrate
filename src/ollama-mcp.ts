#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

type JsonRecord = Record<string, unknown>;

const OLLAMA_HOST = (process.env.OLLAMA_HOST || "http://127.0.0.1:11434").replace(/\/+$/, "");
const OLLAMA_TIMEOUT_MS = parseInt(process.env.OLLAMA_TIMEOUT_MS || "120000", 10);

const toolList = [
  {
    name: "ollama_list_models",
    description: "List local Ollama models.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "ollama_show_model",
    description: "Get details for a specific Ollama model.",
    inputSchema: {
      type: "object",
      properties: { model: { type: "string" } },
      required: ["model"],
    },
  },
  {
    name: "ollama_generate",
    description: "Run a text generation request against Ollama.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string" },
        prompt: { type: "string" },
        system: { type: "string" },
        template: { type: "string" },
        context: { type: "array", items: { type: "integer" } },
        options: { type: "object" },
        format: { type: "string" },
        keep_alive: { type: ["string", "number"] },
        stream: { type: "boolean" },
      },
      required: ["model", "prompt"],
    },
  },
  {
    name: "ollama_chat",
    description: "Run a chat request against Ollama.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string" },
        messages: {
          type: "array",
          items: {
            type: "object",
            properties: {
              role: { type: "string" },
              content: { type: "string" },
              images: { type: "array", items: { type: "string" } },
            },
            required: ["role", "content"],
          },
        },
        options: { type: "object" },
        format: { type: "string" },
        keep_alive: { type: ["string", "number"] },
        stream: { type: "boolean" },
      },
      required: ["model", "messages"],
    },
  },
];

function jsonResult(ok: boolean, payload: unknown) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(ok ? { ok: true, result: payload } : { ok: false, error: payload }),
      },
    ],
  };
}

function parseNdjson(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as JsonRecord);
}

function flattenStream(chunks: JsonRecord[]) {
  let output = "";
  let last: JsonRecord | null = null;
  for (const chunk of chunks) {
    last = chunk;
    if (typeof chunk.response === "string") {
      output += chunk.response;
    }
    const message = chunk.message as { content?: string } | undefined;
    if (message?.content) {
      output += message.content;
    }
  }
  return { output, last, chunks };
}

async function requestOllama(path: string, options?: { method?: string; body?: JsonRecord }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OLLAMA_TIMEOUT_MS);
  try {
    const method = options?.method || "POST";
    const body = options?.body;
    const res = await fetch(`${OLLAMA_HOST}${path}`, {
      method,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: { status: res.status, body: text } };
    }
    if (!text) {
      return { ok: true, result: null };
    }
    try {
      return { ok: true, result: JSON.parse(text) as JsonRecord };
    } catch {
      const chunks = parseNdjson(text);
      return { ok: true, result: flattenStream(chunks) };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return { ok: false, error: { message } };
  } finally {
    clearTimeout(timeout);
  }
}

export function createOllamaServer() {
  const server = new Server(
    { name: "ollama-mcp", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      instructions: "Expose Ollama models through MCP tools (ollama_chat, ollama_generate, etc).",
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    switch (name) {
      case "ollama_list_models": {
        const response = await requestOllama("/api/tags", { method: "GET" });
        return response.ok ? jsonResult(true, response.result) : jsonResult(false, response.error);
      }
      case "ollama_show_model": {
        const model = (args as any)?.model as string | undefined;
        if (!model) {
          return jsonResult(false, { message: "model is required" });
        }
        const response = await requestOllama("/api/show", { body: { name: model } });
        return response.ok ? jsonResult(true, response.result) : jsonResult(false, response.error);
      }
      case "ollama_generate": {
        const body = { ...(args as JsonRecord), stream: (args as any)?.stream ?? false };
        const response = await requestOllama("/api/generate", { body });
        return response.ok ? jsonResult(true, response.result) : jsonResult(false, response.error);
      }
      case "ollama_chat": {
        const body = { ...(args as JsonRecord), stream: (args as any)?.stream ?? false };
        const response = await requestOllama("/api/chat", { body });
        return response.ok ? jsonResult(true, response.result) : jsonResult(false, response.error);
      }
      default:
        return jsonResult(false, { message: `Unknown tool: ${name}` });
    }
  });

  return { server };
}

async function main() {
  const { server } = createOllamaServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Ollama MCP (stdio) running");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
