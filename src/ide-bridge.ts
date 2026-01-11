import { randomUUID } from "crypto";
import { WebSocketServer, WebSocket } from "ws";
import { IdeBridgeConfig } from "./config.js";

export interface IdeCapabilities {
  supportsUnsavedBuffers?: boolean;
  supportsCodeActions?: boolean;
  supportsCallHierarchy?: boolean;
  supportsWorkspaceSymbols?: boolean;
  supportsFindReferences?: boolean;
  supportsWorkspaceEdits?: boolean;
  supportsDiagnostics?: boolean;
}

export interface IdeInfo {
  name: string;
  version: string;
}

export interface IdeWorkspaceInfo {
  workspaceId: string;
  workspaceRoots: string[];
  workspaceName?: string;
  ide: IdeInfo;
  capabilities: IdeCapabilities;
  sessionId: string;
  connectedAt: number;
  lastSeenAt: number;
}

export interface IdeBridgeStatus {
  configuredUrl: string;
  enabled: boolean;
  workspaces: IdeWorkspaceInfo[];
  lastSeenAtByWorkspace: Record<string, number>;
}

export class IdeBridgeError extends Error {
  code: string;
  details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

type PendingRequest = {
  resolve: (value: any) => void;
  reject: (err: IdeBridgeError) => void;
  timeout: NodeJS.Timeout;
};

type WorkspaceConnection = {
  socket: WebSocket;
  info: IdeWorkspaceInfo;
};

const HANDSHAKE_TIMEOUT_MS = 15000;

export class IdeBridge {
  private config: IdeBridgeConfig;
  private server: WebSocketServer | null = null;
  private workspaces = new Map<string, WorkspaceConnection>();
  private pending = new Map<string, PendingRequest>();
  private lastSeenAtByWorkspace = new Map<string, number>();

  constructor(config: IdeBridgeConfig) {
    this.config = config;
  }

  start(): void {
    if (!this.config.enabled || this.server) return;
    this.server = new WebSocketServer({
      host: this.config.host,
      port: this.config.port,
    });

    this.server.on("connection", (socket, req) => {
      const requestUrl = req.url || "";
      const host = req.headers.host || `${this.config.host}:${this.config.port}`;
      const url = new URL(requestUrl, `ws://${host}`);
      const token = url.searchParams.get("token") || "";
      const origin = req.headers.origin;

      if (this.config.token && token !== this.config.token) {
        socket.close(1008, "Invalid token");
        return;
      }

      if (this.config.originAllowlist.length > 0) {
        if (!origin || !this.config.originAllowlist.includes(origin)) {
          socket.close(1008, "Origin not allowed");
          return;
        }
      }

      let handshakeComplete = false;
      const handshakeTimer = setTimeout(() => {
        if (!handshakeComplete) socket.close(1008, "Handshake timeout");
      }, HANDSHAKE_TIMEOUT_MS);
      handshakeTimer.unref();

      socket.on("message", (data) => {
        const raw = typeof data === "string" ? data : data.toString("utf8");
        let msg: any;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }

        if (msg?.type === "hello") {
          const workspaceId = String(msg.workspaceId || "");
          if (!workspaceId) {
            socket.close(1008, "Missing workspaceId");
            return;
          }
          const now = Date.now();
          const existing = this.workspaces.get(workspaceId);
          if (existing) {
            existing.socket.close(1000, "Superseded by new connection");
          }
          const info: IdeWorkspaceInfo = {
            workspaceId,
            workspaceRoots: Array.isArray(msg.workspaceRoots) ? msg.workspaceRoots.map(String) : [],
            workspaceName: msg.workspaceName ? String(msg.workspaceName) : undefined,
            ide: {
              name: String(msg.ide?.name || "unknown"),
              version: String(msg.ide?.version || "unknown"),
            },
            capabilities: typeof msg.capabilities === "object" && msg.capabilities ? msg.capabilities : {},
            sessionId: randomUUID(),
            connectedAt: now,
            lastSeenAt: now,
          };
          this.workspaces.set(workspaceId, { socket, info });
          this.lastSeenAtByWorkspace.set(workspaceId, now);
          handshakeComplete = true;
          clearTimeout(handshakeTimer);
          socket.send(
            JSON.stringify({
              type: "hello_ack",
              workspaceId: info.workspaceId,
              capabilities: info.capabilities,
              ide: info.ide,
              server: { name: "gpt-desktop-commander", version: "0.1.0" },
              sessionId: info.sessionId,
              connectedAt: info.connectedAt,
            })
          );
          return;
        }

        const workspaceId = msg?.workspaceId ? String(msg.workspaceId) : undefined;
        if (workspaceId && this.workspaces.has(workspaceId)) {
          const connection = this.workspaces.get(workspaceId);
          if (connection) {
            connection.info.lastSeenAt = Date.now();
            this.lastSeenAtByWorkspace.set(workspaceId, connection.info.lastSeenAt);
          }
        }

        if (msg?.type === "response" && msg?.id) {
          const pending = this.pending.get(String(msg.id));
          if (!pending) return;
          clearTimeout(pending.timeout);
          this.pending.delete(String(msg.id));
          if (msg.error) {
            const code = String(msg.error.code || "IDE_REMOTE_ERROR");
            const message = String(msg.error.message || "IDE error");
            pending.reject(new IdeBridgeError(code, message, msg.error.details));
          } else {
            pending.resolve(msg.result);
          }
        }
      });

      socket.on("close", () => {
        clearTimeout(handshakeTimer);
        for (const [workspaceId, conn] of this.workspaces.entries()) {
          if (conn.socket === socket) {
            this.workspaces.delete(workspaceId);
          }
        }
      });
    });
  }

  status(): IdeBridgeStatus {
    return {
      configuredUrl: this.configuredUrl(),
      enabled: this.config.enabled,
      workspaces: Array.from(this.workspaces.values()).map((c) => c.info),
      lastSeenAtByWorkspace: Object.fromEntries(this.lastSeenAtByWorkspace.entries()),
    };
  }

  listWorkspaces(): IdeWorkspaceInfo[] {
    return Array.from(this.workspaces.values()).map((c) => c.info);
  }

  getWorkspace(workspaceId: string): IdeWorkspaceInfo | undefined {
    return this.workspaces.get(workspaceId)?.info;
  }

  async request(workspaceId: string, method: string, params: Record<string, unknown>): Promise<any> {
    if (!this.config.enabled || !this.server) {
      throw new IdeBridgeError("IDE_OFFLINE", "IDE bridge offline", {
        configuredUrl: this.configuredUrl(),
        enabled: this.config.enabled,
      });
    }
    const connection = this.workspaces.get(workspaceId);
    if (!connection) {
      throw new IdeBridgeError("IDE_OFFLINE", "IDE bridge offline", {
        configuredUrl: this.configuredUrl(),
        lastSeenAt: this.lastSeenAtByWorkspace.get(workspaceId) || null,
      });
    }

    const id = randomUUID();
    const payload = {
      type: "request",
      id,
      workspaceId,
      method,
      params,
    };

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new IdeBridgeError("IDE_TIMEOUT", `IDE request timed out: ${method}`, {
            configuredUrl: this.configuredUrl(),
          })
        );
      }, this.config.requestTimeoutMs);
      timeout.unref();

      this.pending.set(id, { resolve, reject, timeout });
      connection.socket.send(JSON.stringify(payload), (err) => {
        if (err) {
          clearTimeout(timeout);
          this.pending.delete(id);
          reject(new IdeBridgeError("IDE_SEND_FAILED", "Failed to send IDE request", { error: err.message }));
        }
      });
    });
  }

  private configuredUrl(): string {
    return `ws://${this.config.host}:${this.config.port}`;
  }
}

let ideBridgeSingleton: IdeBridge | null = null;

export function getIdeBridge(config: IdeBridgeConfig): IdeBridge | null {
  if (!config.enabled) return null;
  if (!ideBridgeSingleton) {
    ideBridgeSingleton = new IdeBridge(config);
    ideBridgeSingleton.start();
  }
  return ideBridgeSingleton;
}
