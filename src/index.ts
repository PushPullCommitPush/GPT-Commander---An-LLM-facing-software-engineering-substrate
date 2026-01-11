#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createCommanderServer } from "./core.js";

async function main() {
  const { server } = createCommanderServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("GPT Desktop Commander MCP (stdio) running");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
