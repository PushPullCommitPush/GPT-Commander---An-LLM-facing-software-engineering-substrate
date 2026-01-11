import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { MemoryMcpConfig } from "./config.js";

const MEMORY_WRITE_TOOL = "memory.write";
const ALLOWED_TYPES = new Set(["preference", "identity", "task", "decision", "note"]);

export interface MemoryNoteInput {
  content: string;
  type?: string;
  scope?: string;
  tags?: string[];
  ttlDays?: number | null;
}

export async function writeMemoryNote(config: MemoryMcpConfig, input: MemoryNoteInput): Promise<CallToolResult> {
  if (!config.enabled) {
    throw new Error("Memory MCP disabled");
  }
  const url = normalizeString(config.url);
  if (!url) {
    throw new Error("Memory MCP URL not configured");
  }
  if (typeof input.content !== "string" || !input.content.trim()) {
    throw new Error("content is required");
  }

  const args: Record<string, unknown> = { content: input.content };
  const type = normalizeType(input.type) ?? normalizeType(config.defaultType) ?? "note";
  if (type) args.type = type;

  const scope = normalizeString(input.scope) ?? normalizeString(config.defaultScope);
  if (scope) args.scope = scope;

  const tags = normalizeTags(input.tags) ?? normalizeTags(config.defaultTags);
  if (tags) args.tags = tags;

  const ttlDays = normalizeTtl(input.ttlDays) ?? normalizeTtl(config.defaultTtlDays);
  if (ttlDays !== undefined) args.ttl_days = ttlDays;

  const client = new Client({ name: "gpt-desktop-commander-memory", version: "0.1.0" });
  const transport = new SSEClientTransport(new URL(url));
  client.onerror = (err) => {
    console.warn("Memory MCP client error:", err);
  };

  try {
    await client.connect(transport);
    return await client.request(
      { method: "tools/call", params: { name: MEMORY_WRITE_TOOL, arguments: args } },
      CallToolResultSchema
    );
  } finally {
    await client.close().catch(() => {});
  }
}

function normalizeString(value?: string | null): string | undefined {
  if (value === undefined || value === null) return undefined;
  const trimmed = String(value).trim();
  return trimmed ? trimmed : undefined;
}

function normalizeType(value?: string): string | undefined {
  const trimmed = normalizeString(value);
  if (!trimmed) return undefined;
  return ALLOWED_TYPES.has(trimmed) ? trimmed : undefined;
}

function normalizeTags(value?: string[] | null): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const cleaned = value.map((tag) => String(tag).trim()).filter(Boolean);
  return cleaned.length ? cleaned : undefined;
}

function normalizeTtl(value?: number | null): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const ttl = Math.trunc(value);
  if (ttl <= 0) return undefined;
  return ttl;
}
