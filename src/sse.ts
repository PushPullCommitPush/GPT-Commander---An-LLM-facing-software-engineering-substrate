#!/usr/bin/env node
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import type { Request, Response } from "express";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import { createCommanderServer } from "./core.js";

const PORT = parseInt(process.env.GPT_DC_PORT || "3333", 10);
const HOST = process.env.GPT_DC_HOST || "127.0.0.1";
const hostAliases = [HOST, "localhost", "127.0.0.1"];
const TLS_KEY = process.env.GPT_DC_TLS_KEY;
const TLS_CERT = process.env.GPT_DC_TLS_CERT;
const tailnetHost = process.env.GPT_DC_TAILNET_HOST || "localhost";

const app = createMcpExpressApp({
  host: "0.0.0.0",
  allowedHosts: [
    ...hostAliases,
    ...hostAliases.map((h) => `${h}:${PORT}`),
    tailnetHost,
    `${tailnetHost}:443`,
    `${tailnetHost}:${PORT}`,
  ],
});

function logHeaders(prefix: string, req: Request) {
  console.log(`${prefix} - Host:${req.headers.host} Forwarded:${req.headers["forwarded"]} X-Forwarded-Host:${req.headers["x-forwarded-host"]} Origin:${req.headers.origin} UA:${req.headers["user-agent"]}`);
}
const transports: Record<string, SSEServerTransport> = {};
const endpointScheme = process.env.GPT_DC_ENDPOINT_SCHEME || "https";
const endpointHost = process.env.GPT_DC_ENDPOINT_HOST || tailnetHost;
const endpointPortSuffix = process.env.GPT_DC_ENDPOINT_PORT ? `:${process.env.GPT_DC_ENDPOINT_PORT}` : "";
const endpointPath = process.env.GPT_DC_ENDPOINT_PATH || "/messages";
const absoluteEndpoint =
  process.env.GPT_DC_ABSOLUTE_ENDPOINT ||
  `${endpointScheme}://${endpointHost}${endpointPortSuffix}${endpointPath}`;

// SSE endpoints (aliases: /mcp and /mcpsse, token is accepted but ignored)
const ssePaths = ["/sse", "/mcp", "/mcpsse"];
for (const p of ssePaths) {
  app.get(p, async (req: Request, res: Response) => {
    logHeaders(`[SSE GET ${p}]`, req);
    res.on("error", (err) => {
      console.warn(`Response error on ${p}:`, err);
    });
    req.on("close", () => {
      console.log(`Client closed ${p}`);
    });

    const absoluteBaseUrl = absoluteEndpoint;
    let interceptingEndpoint = true;
    let endpointBuffer = "";
    const originalWrite = res.write.bind(res) as (chunk: any, ...args: any[]) => boolean;
    res.write = (chunk: Buffer | string, ...args: any[]) => {
      if (interceptingEndpoint) {
        endpointBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        if (endpointBuffer.includes("\n\n")) {
          interceptingEndpoint = false;
          const match = endpointBuffer.match(/data: (.+)\n/);
          if (match) {
            const relativeUrl = match[1];
            // Simple string replace - absoluteBaseUrl should be the full prefix (e.g. https://host/desktop)
            const absoluteUrl = absoluteBaseUrl.replace(/\/$/, '') + relativeUrl;
            const rewritten = endpointBuffer.replace(relativeUrl, absoluteUrl);
            endpointBuffer = "";
            return originalWrite(rewritten, ...args);
          }
          const bufferCopy = endpointBuffer;
          endpointBuffer = "";
          return originalWrite(bufferCopy, ...args);
        }
        return true;
      }
      return originalWrite(chunk, ...args);
    };

    try {
      const transport = new SSEServerTransport("/messages", res, {
        enableDnsRebindingProtection: false,
      });

      const sessionId = transport.sessionId;
      transports[sessionId] = transport;
      transport.onclose = () => {
        delete transports[sessionId];
      };

      const { server } = createCommanderServer();
      await server.connect(transport);
    } catch (error) {
      console.error("Error establishing SSE stream", error);
      if (!res.headersSent) res.status(500).send("Error establishing SSE stream");
    }
  });
}

// Message endpoint
app.post("/messages", async (req: Request, res: Response) => {
  const sessionId =
    (req.query.sessionId as string | undefined) ||
    (req.query.session_id as string | undefined);
  logHeaders("[POST /messages]", req);
  if (!sessionId) {
    res.status(400).send("Missing sessionId");
    return;
  }
  const transport = transports[sessionId];
  if (!transport) {
    res.status(404).send("Session not found");
    return;
  }
  try {
    await transport.handlePostMessage(req as any, res as any, req.body);
  } catch (error) {
    console.error("Error handling message", error);
    if (!res.headersSent) res.status(500).send("Error handling message");
  }
});
process.on("uncaughtException", (error) => {
  console.error("uncaughtException:", error);
});
process.on("unhandledRejection", (reason) => {
  console.error("unhandledRejection:", reason);
});

// Wrap express in HTTP/HTTPS server for TLS support
const start = () => {
  const server = TLS_KEY && TLS_CERT
    ? https.createServer(
        {
          key: fs.readFileSync(TLS_KEY),
          cert: fs.readFileSync(TLS_CERT),
        },
        app
      )
    : http.createServer(app);

  server.listen(PORT, HOST, () => {
    const scheme = TLS_KEY && TLS_CERT ? "https" : "http";
    console.log(`GPT Desktop Commander MCP (SSE) listening at ${scheme}://${HOST}:${PORT}/mcp`);
  });
};

start();

process.on("SIGINT", () => {
  Object.values(transports).forEach((t) => t.close?.().catch?.(() => {}));
  process.exit(0);
});
