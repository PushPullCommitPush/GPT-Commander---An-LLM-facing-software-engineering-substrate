import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import { loadConfig, CommanderConfig } from "./config.js";
import { resolveWithinAllowed, ensureTextFile } from "./fs-utils.js";
import { getIdeBridge, IdeBridge, IdeBridgeError, IdeCapabilities } from "./ide-bridge.js";
import { runCommand } from "./command-runner.js";
import { commandToString, detectProjectInfo, resolveToolCommand, ProjectLanguage, ToolKind } from "./project-tools.js";
import { ProcessManager } from "./process-manager.js";
import { Telemetry } from "./telemetry.js";
import { writeMemoryNote } from "./memory-mcp.js";

const onboardingState = {
  started: false,
  completed: false,
  steps: {
    tools_listed: false,
    list_directory: false,
    start_search: false,
  },
};

export interface CommanderContext {
  server: Server;
  config: CommanderConfig;
  procManager: ProcessManager;
  ideBridge?: IdeBridge | null;
  telemetry?: Telemetry;
}

export function createCommanderServer(): CommanderContext {
  const server = new Server(
    { name: "gpt-desktop-commander", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "Call tools via tools/call with the stable tool name (e.g. codex_run). Avoid /Commander/link_* paths, which are ephemeral. Onboarding is required; start with commander_onboard.",
    }
  );
  const config: CommanderConfig = loadConfig();
  const telemetry = new Telemetry({
    enabled: config.telemetryEnabled,
    logFile: config.telemetryLogFile,
    maxEvents: config.telemetryMaxEvents,
  });
  const procManager = new ProcessManager(config.processTtlMinutes, {
    onStart: (info) => {
      telemetry.recordProcessStart({
        id: info.id,
        tool: info.meta?.tool,
        command: info.command,
        cwd: info.cwd,
        source: info.meta?.source,
        argsCount: info.meta?.argsCount,
        shell: info.meta?.shell,
      });
    },
    onExit: (info, result) => {
      telemetry.recordProcessExit({
        id: info.id,
        tool: info.meta?.tool,
        command: info.command,
        cwd: info.cwd,
        exitCode: result.exitCode,
        signal: result.signal,
        durationMs: result.durationMs,
        source: info.meta?.source,
        argsCount: info.meta?.argsCount,
      });
    },
    onError: (info, error) => {
      telemetry.recordProcessError({
        id: info.id,
        tool: info.meta?.tool,
        command: info.command,
        cwd: info.cwd,
        error: error.message,
        source: info.meta?.source,
        argsCount: info.meta?.argsCount,
      });
    },
  });
  const ideBridge = getIdeBridge(config.ideBridge);

  const resolvePath = (p: string): string => {
    const candidate = path.isAbsolute(p) ? p : path.join(process.cwd(), p);
    return resolveWithinAllowed(candidate, config);
  };

  const validateCommand = (cmd: string) => {
    const base = cmd.split(" ")[0];
    if (config.blockedCommands.includes(base)) {
      throw new Error(`Command blocked: ${base}`);
    }
  };

  const ideConfiguredUrl = `ws://${config.ideBridge.host}:${config.ideBridge.port}`;
  const ideError = (code: string, message: string, details?: Record<string, unknown>) => ({
    ok: false as const,
    error: { code, message, details },
  });
  const ideOk = (result: any) => ({ ok: true as const, result });
  const ideCall = async (
    workspaceId: string,
    method: string,
    params: Record<string, unknown>,
    capability?: keyof IdeCapabilities
  ) => {
    if (!workspaceId) return ideError("IDE_INVALID_REQUEST", "workspaceId is required");
    if (!ideBridge) {
      return ideError("IDE_OFFLINE", "IDE bridge offline", { configuredUrl: ideConfiguredUrl });
    }
    const workspace = ideBridge.getWorkspace(workspaceId);
    if (!workspace) {
      const status = ideBridge.status();
      return ideError("IDE_OFFLINE", "IDE bridge offline", {
        configuredUrl: status.configuredUrl,
        lastSeenAt: status.lastSeenAtByWorkspace[workspaceId] ?? null,
      });
    }
    if (capability && !workspace.capabilities?.[capability]) {
      return ideError("IDE_CAPABILITY_UNSUPPORTED", `Capability not supported: ${capability}`, {
        workspaceId,
        capabilities: workspace.capabilities || {},
      });
    }
    try {
      const result = await ideBridge.request(workspaceId, method, { ...params, workspaceId });
      return ideOk(result);
    } catch (err) {
      if (err instanceof IdeBridgeError) {
        return ideError(err.code, err.message, err.details);
      }
      return ideError("IDE_UNKNOWN_ERROR", err instanceof Error ? err.message : String(err));
    }
  };

  const summarizeWorkspaceEdit = (edit: any) => {
    const files = new Map<
      string,
      {
        uri: string;
        editCount: number;
        ranges: Array<{ start: { line: number; character: number }; end: { line: number; character: number } }>;
        operations: string[];
      }
    >();

    const addRange = (uri: string, range: any) => {
      if (!uri || !range) return;
      const entry =
        files.get(uri) ||
        {
          uri,
          editCount: 0,
          ranges: [],
          operations: [],
        };
      entry.editCount += 1;
      entry.ranges.push({
        start: { line: range.start?.line ?? 0, character: range.start?.character ?? 0 },
        end: { line: range.end?.line ?? 0, character: range.end?.character ?? 0 },
      });
      files.set(uri, entry);
    };

    const addOp = (uri: string, op: string) => {
      if (!uri) return;
      const entry =
        files.get(uri) ||
        {
          uri,
          editCount: 0,
          ranges: [],
          operations: [],
        };
      entry.operations.push(op);
      files.set(uri, entry);
    };

    if (edit?.changes) {
      for (const [uri, edits] of Object.entries(edit.changes)) {
        if (Array.isArray(edits)) {
          for (const e of edits) addRange(uri, (e as any).range);
        }
      }
    }

    if (Array.isArray(edit?.documentChanges)) {
      for (const change of edit.documentChanges) {
        if (!change) continue;
        if (change.kind === "create") addOp(String(change.uri || ""), "create");
        if (change.kind === "rename") addOp(String(change.oldUri || ""), "rename");
        if (change.kind === "delete") addOp(String(change.uri || ""), "delete");
        if (change.textDocument && Array.isArray(change.edits)) {
          const uri = String(change.textDocument.uri || "");
          for (const e of change.edits) addRange(uri, (e as any).range);
        }
      }
    }

    const fileList = Array.from(files.values());
    return {
      totalFiles: fileList.length,
      totalEdits: fileList.reduce((sum, f) => sum + f.editCount, 0),
      files: fileList,
    };
  };

  const resolveCwd = (cwd?: string) => resolvePath(cwd ?? process.cwd());
  const parseTargetLanguage = (target?: string): ProjectLanguage | undefined => {
    if (!target) return undefined;
    const normalized = String(target).toLowerCase();
    if (["node", "javascript", "typescript", "js", "ts"].includes(normalized)) return "node";
    if (normalized === "python" || normalized === "py") return "python";
    return "unknown";
  };

  const normalizeEnv = (env?: Record<string, unknown>): NodeJS.ProcessEnv | undefined => {
    if (!env || typeof env !== "object") return undefined;
    const normalized: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined || value === null) continue;
      normalized[key] = String(value);
    }
    return normalized;
  };

  const onboardingStatus = () => ({
    enabled: config.onboarding.enabled,
    started: onboardingState.started,
    completed: onboardingState.completed,
    steps: { ...onboardingState.steps },
    missingSteps: Object.entries(onboardingState.steps)
      .filter(([, done]) => !done)
      .map(([step]) => step),
  });

  const onboardingVisibleTools = new Set(["commander_onboard", "commander_finish", "list_directory", "start_search"]);

  const guardOnboarding = (toolName: string) => {
    if (!config.onboarding.enabled || onboardingState.completed) return null;
    if (!onboardingState.started) {
      if (toolName !== "commander_onboard") {
        return {
          code: "ONBOARDING_REQUIRED",
          message: "Run commander_onboard before using other tools.",
          details: onboardingStatus(),
        };
      }
      return null;
    }
    if (!onboardingVisibleTools.has(toolName)) {
      return {
        code: "ONBOARDING_REQUIRED",
        message: "Complete onboarding (tools/list, list_directory, start_search, commander_finish) first.",
        details: onboardingStatus(),
      };
    }
    return null;
  };

  const resolveCodexBinary = () => {
    const envPath = process.env.CODEX_PATH;
    if (envPath && envPath.trim()) return envPath.trim();
    const homebrewPath = "/opt/homebrew/bin/codex";
    if (fs.existsSync(homebrewPath)) return homebrewPath;
    return "codex";
  };

  const resolveClaudeBinary = () => {
    const envPath = process.env.CLAUDE_PATH;
    if (envPath && envPath.trim()) return envPath.trim();
    const homebrewPath = "/opt/homebrew/bin/claude";
    if (fs.existsSync(homebrewPath)) return homebrewPath;
    return "claude";
  };

  const resolveGeminiBinary = () => {
    const envPath = process.env.GEMINI_PATH;
    if (envPath && envPath.trim()) return envPath.trim();
    const homebrewPath = "/opt/homebrew/bin/gemini";
    if (fs.existsSync(homebrewPath)) return homebrewPath;
    return "gemini";
  };

  const runProjectTool = (tool: ToolKind, args: any) => {
    const cwd = resolveCwd(args?.cwd);
    const info = detectProjectInfo(cwd, config);
    const target = parseTargetLanguage(args?.target);
    const spec = resolveToolCommand(tool, info, target);
    if (!spec) {
      return {
        ok: false,
        error: {
          code: "COMMAND_NOT_DETECTED",
          message: `No command detected for ${tool}`,
          details: { primaryLanguage: info.primaryLanguage, target },
        },
      };
    }
    validateCommand(spec.command);
    const result = runCommand(spec, { env: process.env });
    telemetry.recordCommandResult({
      tool,
      command: spec.command,
      cwd: spec.cwd,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      source: spec.source,
      argsCount: spec.args.length,
    });
    return {
      ok: true,
      result: {
        command: commandToString(spec),
        cwd: spec.cwd,
        source: spec.source,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
      },
    };
  };

  const runGit = (tool: string, cwd: string, gitArgs: string[]) => {
    const spec = { command: "git", args: gitArgs, cwd, source: "git" };
    validateCommand("git");
    const result = runCommand(spec, { env: process.env });
    telemetry.recordCommandResult({
      tool,
      command: spec.command,
      cwd: spec.cwd,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      source: spec.source,
      argsCount: gitArgs.length,
    });
    return {
      command: commandToString(spec),
      cwd: spec.cwd,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: result.durationMs,
    };
  };

  const trackTool = async <T>(toolName: string, fn: () => Promise<T> | T): Promise<T> => {
    const startedAt = Date.now();
    try {
      const result = await fn();
      telemetry.recordToolCall(toolName, true, Date.now() - startedAt);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      telemetry.recordToolCall(toolName, false, Date.now() - startedAt, { error: message });
      throw err;
    }
  };

  const toolList = [
    {
      name: "commander_onboard",
      description: "Start mandatory onboarding and return the one sheet + obstacle course",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "commander_finish",
      description: "Complete onboarding after required steps",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "get_metrics",
      description: "Get telemetry metrics and recent events",
      inputSchema: { type: "object", properties: { includeEvents: { type: "boolean" }, maxEvents: { type: "integer" } } },
    },
    {
      name: "memory_note",
      description: "Store a note in the memory MCP",
      inputSchema: {
        type: "object",
        properties: {
          content: { type: "string" },
          type: { type: "string" },
          scope: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          ttlDays: { type: "integer" },
        },
        required: ["content"],
      },
    },
    { name: "list_directory", description: "List directory entries", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
      { name: "read_file", description: "Read a text file with limits", inputSchema: { type: "object", properties: { path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } }, required: ["path"] } },
      { name: "write_file", description: "Write a text file (line-limited)", inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, append: { type: "boolean" } }, required: ["path", "content"] } },
      { name: "get_file_info", description: "Stat a file", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
      { name: "start_process", description: "Start a long-running process", inputSchema: { type: "object", properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } }, cwd: { type: "string" }, env: { type: "object" }, shell: { type: "boolean" } }, required: ["command"] } },
      { name: "interact_with_process", description: "Send stdin to a process", inputSchema: { type: "object", properties: { id: { type: "string" }, input: { type: "string" } }, required: ["id", "input"] } },
      { name: "read_process_output", description: "Read buffered process output", inputSchema: { type: "object", properties: { id: { type: "string" }, maxLines: { type: "integer" } }, required: ["id"] } },
      { name: "list_sessions", description: "List active processes", inputSchema: { type: "object", properties: {} } },
      { name: "kill_process", description: "Kill a process", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
      { name: "start_search", description: "Search files with ripgrep", inputSchema: { type: "object", properties: { query: { type: "string" }, cwd: { type: "string" }, depth: { type: "integer" } }, required: ["query"] } },
      { name: "edit_block", description: "Replace the Nth occurrence of text in a file", inputSchema: { type: "object", properties: { path: { type: "string" }, target: { type: "string" }, replacement: { type: "string" }, occurrence: { type: "integer", default: 1 } }, required: ["path", "target", "replacement"] } },
      { name: "ide_list_workspaces", description: "List connected IDE workspaces", inputSchema: { type: "object", properties: {} } },
      {
        name: "ide_get_diagnostics",
        description: "Get IDE diagnostics (optionally filtered by file or severity)",
        inputSchema: {
          type: "object",
          properties: {
            workspaceId: { type: "string" },
            path: { type: "string" },
            severity: { type: "string" },
          },
          required: ["workspaceId"],
        },
      },
      {
        name: "ide_symbol_search",
        description: "Search workspace symbols using the IDE index",
        inputSchema: {
          type: "object",
          properties: { workspaceId: { type: "string" }, query: { type: "string" } },
          required: ["workspaceId", "query"],
        },
      },
      {
        name: "ide_find_references",
        description: "Find references using the IDE index",
        inputSchema: {
          type: "object",
          properties: {
            workspaceId: { type: "string" },
            path: { type: "string" },
            line: { type: "integer" },
            character: { type: "integer" },
          },
          required: ["workspaceId", "path", "line", "character"],
        },
      },
      {
        name: "ide_read_buffer",
        description: "Read an IDE buffer (includes unsaved changes when available)",
        inputSchema: {
          type: "object",
          properties: { workspaceId: { type: "string" }, path: { type: "string" } },
          required: ["workspaceId", "path"],
        },
      },
      {
        name: "ide_apply_workspace_edit",
        description: "Apply a VS Code WorkspaceEdit (atomic) with a preview summary",
        inputSchema: {
          type: "object",
          properties: { workspaceId: { type: "string" }, edit: { type: "object" }, previewOnly: { type: "boolean" } },
          required: ["workspaceId", "edit"],
        },
      },
      { name: "project_info", description: "Detect project tooling, package managers, scripts, and CI", inputSchema: { type: "object", properties: { cwd: { type: "string" } } } },
      {
        name: "run_tests",
        description: "Run project tests with a detected command",
        inputSchema: { type: "object", properties: { cwd: { type: "string" }, target: { type: "string" } } },
      },
      {
        name: "run_unit_tests",
        description: "Run unit tests with a detected command",
        inputSchema: { type: "object", properties: { cwd: { type: "string" }, target: { type: "string" } } },
      },
      {
        name: "run_integration_tests",
        description: "Run integration tests with a detected command",
        inputSchema: { type: "object", properties: { cwd: { type: "string" }, target: { type: "string" } } },
      },
      { name: "lint", description: "Run lint with a detected command", inputSchema: { type: "object", properties: { cwd: { type: "string" }, target: { type: "string" } } } },
      { name: "format", description: "Run formatting with a detected command", inputSchema: { type: "object", properties: { cwd: { type: "string" }, target: { type: "string" } } } },
      { name: "typecheck", description: "Run typecheck with a detected command", inputSchema: { type: "object", properties: { cwd: { type: "string" }, target: { type: "string" } } } },
      { name: "build", description: "Run build with a detected command", inputSchema: { type: "object", properties: { cwd: { type: "string" }, target: { type: "string" } } } },
      {
        name: "dev_server_start",
        description: "Start a detected dev server and return a process id",
        inputSchema: { type: "object", properties: { cwd: { type: "string" }, target: { type: "string" } } },
      },
      {
        name: "codex_run",
        description: "Run the Codex CLI with safe arguments",
        inputSchema: {
          type: "object",
          properties: {
            args: { type: "array", items: { type: "string" } },
            cwd: { type: "string" },
            env: { type: "object" },
            timeoutMs: { type: "integer" },
            maxBufferBytes: { type: "integer" },
            input: { type: "string" },
          },
        },
      },
      {
        name: "claude_run",
        description: "Run the Claude CLI with safe arguments",
        inputSchema: {
          type: "object",
          properties: {
            args: { type: "array", items: { type: "string" } },
            cwd: { type: "string" },
            env: { type: "object" },
            timeoutMs: { type: "integer" },
            maxBufferBytes: { type: "integer" },
            input: { type: "string" },
          },
        },
      },
      {
        name: "gemini_run",
        description: "Run the Gemini CLI with safe arguments",
        inputSchema: {
          type: "object",
          properties: {
            args: { type: "array", items: { type: "string" } },
            cwd: { type: "string" },
            env: { type: "object" },
            timeoutMs: { type: "integer" },
            maxBufferBytes: { type: "integer" },
            input: { type: "string" },
          },
        },
      },
      { name: "dev_server_stop", description: "Stop a dev server by process id", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
      { name: "git_status", description: "Get git status (short)", inputSchema: { type: "object", properties: { cwd: { type: "string" } } } },
      { name: "git_diff", description: "Get git diff (optionally staged)", inputSchema: { type: "object", properties: { cwd: { type: "string" }, staged: { type: "boolean" } } } },
      {
        name: "git_commit_prepare",
        description: "Stage changes (optional) and return a commit prep summary",
        inputSchema: {
          type: "object",
          properties: { cwd: { type: "string" }, paths: { type: "array", items: { type: "string" } }, stageAll: { type: "boolean" } },
        },
      },
      {
        name: "search_code",
        description: "Search code using ripgrep with safe defaults",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string" }, cwd: { type: "string" }, depth: { type: "integer" }, glob: { type: "string" }, caseSensitive: { type: "boolean" } },
          required: ["query"],
        },
      },
      {
        name: "find_symbol",
        description: "Find symbols using IDE index (LSP)",
        inputSchema: { type: "object", properties: { workspaceId: { type: "string" }, query: { type: "string" } }, required: ["workspaceId", "query"] },
      },
      {
        name: "open_file_at_line",
        description: "Read a file snippet around a line number",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" }, line: { type: "integer" }, context: { type: "integer" } },
          required: ["path", "line"],
        },
      },
  ];

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (config.onboarding.enabled && !onboardingState.completed) {
      onboardingState.steps.tools_listed = true;
    }
    return { tools: toolList };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    try {
      return await trackTool(name, async () => {
        const blocked = guardOnboarding(name);
        if (blocked) {
          return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: blocked }) }] };
        }
        switch (name) {
          case "commander_onboard": {
            onboardingState.started = true;
            const onboardingOneSheet = [
              "Commander MCP quick sheet:",
              "- Call tools via tools/call with the stable tool name (e.g. codex_run).",
              "- Avoid /Commander/link_* paths (ephemeral).",
              "- list_directory/read_file/write_file are for files.",
              "- start_search is ripgrep-based search.",
              "- ide_* tools use IDE/LSP context when connected.",
              "- project_info + run_* primitives handle tests/lint/build.",
              "- memory_note stores a quick note in Memory MCP.",
            ].join("\n");
            const onboardingCourse = [
              "1) Call tools/list to refresh the tool registry.",
              `2) Call list_directory on a safe path (example: ${config.allowedDirectories[0] || "~"}).`,
              "3) Call start_search with any short query (example: \"onboarding\").",
              "4) Call commander_finish to unlock all tools.",
            ];
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: true,
                    result: { oneSheet: onboardingOneSheet, course: onboardingCourse, status: onboardingStatus() },
                  }),
                },
              ],
            };
          }
          case "commander_finish": {
            if (!onboardingState.started) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: false,
                      error: { code: "ONBOARDING_REQUIRED", message: "Run commander_onboard first.", details: onboardingStatus() },
                    }),
                  },
                ],
              };
            }
            const status = onboardingStatus();
            if (status.missingSteps.length > 0) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: false,
                      error: { code: "ONBOARDING_INCOMPLETE", message: "Complete all steps before finishing.", details: status },
                    }),
                  },
                ],
              };
            }
            onboardingState.completed = true;
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: true,
                    result: { message: "Onboarding complete. All tools unlocked.", status: onboardingStatus() },
                  }),
                },
              ],
            };
          }
          case "get_metrics": {
            const includeEvents = Boolean((args as any)?.includeEvents);
            const maxEvents = (args as any)?.maxEvents;
            const snapshot = telemetry.snapshot({
              includeEvents,
              maxEvents: typeof maxEvents === "number" ? maxEvents : undefined,
            });
            return { content: [{ type: "text", text: JSON.stringify({ ok: true, result: snapshot }) }] };
          }
          case "memory_note": {
            if (!config.memoryMcp?.enabled) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: false,
                      error: { code: "MEMORY_DISABLED", message: "Memory MCP disabled" },
                    }),
                  },
                ],
              };
            }
            const result = await writeMemoryNote(config.memoryMcp, {
              content: (args as any)?.content,
              type: (args as any)?.type,
              scope: (args as any)?.scope,
              tags: (args as any)?.tags,
              ttlDays: (args as any)?.ttlDays,
            });
            return { content: [{ type: "text", text: JSON.stringify({ ok: true, result }) }] };
          }
          case "list_directory": {
            if (config.onboarding.enabled && onboardingState.started && !onboardingState.completed) {
              onboardingState.steps.list_directory = true;
            }
            const dir = (args as any)?.path ? resolvePath((args as any).path) : config.allowedDirectories[0];
            const entries = fs.readdirSync(dir, { withFileTypes: true }).map((d) => ({ name: d.name, type: d.isDirectory() ? "dir" : "file" }));
            return { content: [{ type: "text", text: JSON.stringify({ dir, entries }, null, 2) }] };
          }
          case "read_file": {
            const filePath = resolvePath((args as any).path);
            const text = ensureTextFile(filePath, config.fileReadLimitBytes);
            const offset = (args as any).offset ?? 0;
            const limit = (args as any).limit ?? text.length;
            const sliced = text.slice(offset, offset + limit);
            return { content: [{ type: "text", text: sliced }] };
          }
          case "write_file": {
            const { path: p, content, append = false } = args as any;
            const filePath = resolvePath(p);
            const lines = content.split(/\r?\n/).length;
            if (!append && lines > config.fileWriteLineLimit) {
              throw new Error(`Write exceeds line limit (${config.fileWriteLineLimit})`);
            }
            const dir = path.dirname(filePath);
            fs.mkdirSync(dir, { recursive: true });
            if (append) {
              fs.appendFileSync(filePath, content);
            } else {
              fs.writeFileSync(filePath, content);
            }
            return { content: [{ type: "text", text: `Wrote ${lines} lines` }] };
          }
          case "get_file_info": {
            const filePath = resolvePath((args as any).path);
            const stat = fs.statSync(filePath);
            return { content: [{ type: "text", text: JSON.stringify({ size: stat.size, mtime: stat.mtimeMs, isDir: stat.isDirectory() }, null, 2) }] };
          }
          case "start_process": {
            const { command, args: cArgs = [], cwd, env, shell = config.enableShell } = args as any;
            validateCommand(command);
            const procCwd = cwd ? resolvePath(cwd) : process.cwd();
            const info = procManager.start(command, cArgs, {
              cwd: procCwd,
              env: { ...process.env, ...env },
              shell,
              meta: { tool: "start_process", argsCount: cArgs.length, shell },
            });
            return { content: [{ type: "text", text: JSON.stringify({ id: info.id, command: info.command, cwd: info.cwd }, null, 2) }] };
          }
          case "interact_with_process": {
            const { id, input } = args as any;
            const ok = procManager.write(id, input);
            return { content: [{ type: "text", text: ok ? "sent" : "not found" }] };
          }
          case "read_process_output": {
            const { id, maxLines = 200 } = args as any;
            const out = procManager.read(id, maxLines);
            return { content: [{ type: "text", text: out }] };
          }
          case "list_sessions": {
            const list = procManager.list();
            return { content: [{ type: "text", text: JSON.stringify(list, null, 2) }] };
          }
          case "kill_process": {
            const ok = procManager.kill((args as any).id);
            return { content: [{ type: "text", text: ok ? "killed" : "not found" }] };
          }
          case "start_search": {
            const { query, cwd, depth = 6 } = args as any;
            const searchCwd = cwd ? resolvePath(cwd) : process.cwd();
            const startedAt = Date.now();
            const rgArgs = ["--max-depth", String(depth), String(query), "."];
            const rg = spawnSync("rg", rgArgs, { cwd: searchCwd, encoding: "utf8" });
            if (rg.error) throw rg.error;
            const exitCode = rg.status ?? 0;
            telemetry.recordCommandResult({
              tool: "start_search",
              command: "rg",
              cwd: searchCwd,
              exitCode,
              durationMs: Date.now() - startedAt,
              argsCount: rgArgs.length,
            });
            if (config.onboarding.enabled && onboardingState.started && !onboardingState.completed) {
              onboardingState.steps.start_search = true;
            }
            return { content: [{ type: "text", text: rg.stdout || "" }] };
          }
          case "edit_block": {
            const { path: pth, target, replacement, occurrence = 1 } = args as any;
            const filePath = resolvePath(pth);
            const text = ensureTextFile(filePath, config.fileReadLimitBytes);
            const idx = nthIndex(text, target, occurrence);
            if (idx === -1) throw new Error(`Target occurrence not found`);
            const updated = text.slice(0, idx) + replacement + text.slice(idx + target.length);
            fs.writeFileSync(filePath, updated);
            return { content: [{ type: "text", text: "edit applied" }] };
          }
          case "ide_list_workspaces": {
            if (!ideBridge) {
              return { content: [{ type: "text", text: JSON.stringify(ideError("IDE_OFFLINE", "IDE bridge offline", { configuredUrl: ideConfiguredUrl })) }] };
            }
            const status = ideBridge.status();
            return { content: [{ type: "text", text: JSON.stringify(ideOk({ configuredUrl: status.configuredUrl, workspaces: status.workspaces })) }] };
          }
          case "ide_get_diagnostics": {
            const { workspaceId, path: p, severity } = args as any;
            const result = await ideCall(workspaceId, "getDiagnostics", { path: p, severity }, "supportsDiagnostics");
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
          }
          case "ide_symbol_search": {
            const { workspaceId, query } = args as any;
            const result = await ideCall(workspaceId, "symbolSearch", { query }, "supportsWorkspaceSymbols");
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
          }
          case "ide_find_references": {
            const { workspaceId, path: p, line, character } = args as any;
            const result = await ideCall(workspaceId, "findReferences", { path: p, line, character }, "supportsFindReferences");
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
          }
          case "ide_read_buffer": {
            const { workspaceId, path: p } = args as any;
            const result = await ideCall(workspaceId, "readBuffer", { path: p }, "supportsUnsavedBuffers");
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
          }
          case "ide_apply_workspace_edit": {
            const { workspaceId, edit, previewOnly = false } = args as any;
            const preview = summarizeWorkspaceEdit(edit);
            if (previewOnly) {
              return { content: [{ type: "text", text: JSON.stringify(ideOk({ preview, applied: false })) }] };
            }
            const applied = await ideCall(workspaceId, "applyWorkspaceEdit", { edit }, "supportsWorkspaceEdits");
            if (!applied.ok) {
              return { content: [{ type: "text", text: JSON.stringify({ ...applied, preview }) }] };
            }
            return { content: [{ type: "text", text: JSON.stringify(ideOk({ preview, applied: applied.result })) }] };
          }
          case "project_info": {
            const cwd = resolveCwd((args as any)?.cwd);
            const info = detectProjectInfo(cwd, config);
            const kinds: ToolKind[] = [
              "run_tests",
              "run_unit_tests",
              "run_integration_tests",
              "lint",
              "format",
              "typecheck",
              "build",
              "dev_server_start",
            ];
            const commands: Record<string, { command: string; cwd: string; source: string } | null> = {};
            for (const kind of kinds) {
              const spec = resolveToolCommand(kind, info);
              commands[kind] = spec ? { command: commandToString(spec), cwd: spec.cwd, source: spec.source } : null;
            }
            return { content: [{ type: "text", text: JSON.stringify({ ok: true, result: { cwd, info, commands } }) }] };
          }
          case "run_tests": {
            const result = runProjectTool("run_tests", args);
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
          }
          case "run_unit_tests": {
            const result = runProjectTool("run_unit_tests", args);
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
          }
          case "run_integration_tests": {
            const result = runProjectTool("run_integration_tests", args);
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
          }
          case "lint": {
            const result = runProjectTool("lint", args);
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
          }
          case "format": {
            const result = runProjectTool("format", args);
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
          }
          case "typecheck": {
            const result = runProjectTool("typecheck", args);
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
          }
          case "build": {
            const result = runProjectTool("build", args);
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
          }
          case "dev_server_start": {
            const cwd = resolveCwd((args as any)?.cwd);
            const info = detectProjectInfo(cwd, config);
            const target = parseTargetLanguage((args as any)?.target);
            const spec = resolveToolCommand("dev_server_start", info, target);
            if (!spec) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: false,
                      error: { code: "COMMAND_NOT_DETECTED", message: "No dev server command detected" },
                    }),
                  },
                ],
              };
            }
            validateCommand(spec.command);
            const proc = procManager.start(spec.command, spec.args, {
              cwd: spec.cwd,
              env: process.env,
              shell: false,
              meta: { tool: "dev_server_start", source: spec.source, argsCount: spec.args.length, shell: false },
            });
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: true,
                    result: { id: proc.id, command: proc.command, cwd: proc.cwd, source: spec.source },
                  }),
                },
              ],
            };
          }
          case "codex_run": {
            const cwd = resolveCwd((args as any)?.cwd);
            const argList = Array.isArray((args as any)?.args) ? (args as any).args.map(String) : [];
            const input = typeof (args as any)?.input === "string" ? (args as any).input : undefined;
            const envOverrides = normalizeEnv((args as any)?.env);
            const timeoutMs = typeof (args as any)?.timeoutMs === "number" ? (args as any).timeoutMs : undefined;
            const maxBufferBytes = typeof (args as any)?.maxBufferBytes === "number" ? (args as any).maxBufferBytes : undefined;
            const codexBinary = resolveCodexBinary();
            if (codexBinary.includes(path.sep) && !fs.existsSync(codexBinary)) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: false,
                      error: { code: "CODEX_NOT_FOUND", message: `Codex binary not found at ${codexBinary}` },
                    }),
                  },
                ],
              };
            }
            validateCommand(codexBinary);
            const result = runCommand(
              { command: codexBinary, args: argList, cwd, source: "codex" },
              { env: { ...process.env, ...envOverrides }, timeoutMs, maxBufferBytes, input, shell: false }
            );
            telemetry.recordCommandResult({
              tool: "codex_run",
              command: codexBinary,
              cwd,
              exitCode: result.exitCode,
              durationMs: result.durationMs,
              source: "codex",
              argsCount: argList.length,
            });
            if (result.error) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: false,
                      error: {
                        code: "CODEX_EXEC_FAILED",
                        message: result.error,
                        details: { exitCode: result.exitCode, signal: result.signal },
                      },
                    }),
                  },
                ],
              };
            }
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: true,
                    result: {
                      command: [codexBinary, ...argList].join(" ").trim(),
                      cwd,
                      exitCode: result.exitCode,
                      signal: result.signal,
                      stdout: result.stdout,
                      stderr: result.stderr,
                      durationMs: result.durationMs,
                    },
                  }),
                },
              ],
            };
          }
          case "claude_run": {
            const cwd = resolveCwd((args as any)?.cwd);
            const argList = Array.isArray((args as any)?.args) ? (args as any).args.map(String) : [];
            const input = typeof (args as any)?.input === "string" ? (args as any).input : undefined;
            const envOverrides = normalizeEnv((args as any)?.env);
            const timeoutMs = typeof (args as any)?.timeoutMs === "number" ? (args as any).timeoutMs : undefined;
            const maxBufferBytes = typeof (args as any)?.maxBufferBytes === "number" ? (args as any).maxBufferBytes : undefined;
            const claudeBinary = resolveClaudeBinary();
            if (claudeBinary.includes(path.sep) && !fs.existsSync(claudeBinary)) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: false,
                      error: { code: "CLAUDE_NOT_FOUND", message: `Claude binary not found at ${claudeBinary}` },
                    }),
                  },
                ],
              };
            }
            validateCommand(claudeBinary);
            const result = runCommand(
              { command: claudeBinary, args: argList, cwd, source: "claude" },
              { env: { ...process.env, ...envOverrides }, timeoutMs, maxBufferBytes, input, shell: false }
            );
            telemetry.recordCommandResult({
              tool: "claude_run",
              command: claudeBinary,
              cwd,
              exitCode: result.exitCode,
              durationMs: result.durationMs,
              source: "claude",
              argsCount: argList.length,
            });
            if (result.error) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: false,
                      error: {
                        code: "CLAUDE_EXEC_FAILED",
                        message: result.error,
                        details: { exitCode: result.exitCode, signal: result.signal },
                      },
                    }),
                  },
                ],
              };
            }
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: true,
                    result: {
                      command: [claudeBinary, ...argList].join(" ").trim(),
                      cwd,
                      exitCode: result.exitCode,
                      signal: result.signal,
                      stdout: result.stdout,
                      stderr: result.stderr,
                      durationMs: result.durationMs,
                    },
                  }),
                },
              ],
            };
          }
          case "gemini_run": {
            const envWorkdir = process.env.GEMINI_WORKDIR;
            const cwd = (args as any)?.cwd
              ? resolveCwd((args as any)?.cwd)
              : envWorkdir
                ? resolvePath(envWorkdir)
                : resolveCwd();
            const argList = Array.isArray((args as any)?.args) ? (args as any).args.map(String) : [];
            const input = typeof (args as any)?.input === "string" ? (args as any).input : undefined;
            const envOverrides = normalizeEnv((args as any)?.env);
            const timeoutMs = typeof (args as any)?.timeoutMs === "number" ? (args as any).timeoutMs : undefined;
            const maxBufferBytes = typeof (args as any)?.maxBufferBytes === "number" ? (args as any).maxBufferBytes : undefined;
            const geminiBinary = resolveGeminiBinary();
            if (geminiBinary.includes(path.sep) && !fs.existsSync(geminiBinary)) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: false,
                      error: { code: "GEMINI_NOT_FOUND", message: `Gemini binary not found at ${geminiBinary}` },
                    }),
                  },
                ],
              };
            }
            validateCommand(geminiBinary);
            const result = runCommand(
              { command: geminiBinary, args: argList, cwd, source: "gemini" },
              { env: { ...process.env, ...envOverrides }, timeoutMs, maxBufferBytes, input, shell: false }
            );
            telemetry.recordCommandResult({
              tool: "gemini_run",
              command: geminiBinary,
              cwd,
              exitCode: result.exitCode,
              durationMs: result.durationMs,
              source: "gemini",
              argsCount: argList.length,
            });
            if (result.error) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: false,
                      error: {
                        code: "GEMINI_EXEC_FAILED",
                        message: result.error,
                        details: { exitCode: result.exitCode, signal: result.signal },
                      },
                    }),
                  },
                ],
              };
            }
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: true,
                    result: {
                      command: [geminiBinary, ...argList].join(" ").trim(),
                      cwd,
                      exitCode: result.exitCode,
                      signal: result.signal,
                      stdout: result.stdout,
                      stderr: result.stderr,
                      durationMs: result.durationMs,
                    },
                  }),
                },
              ],
            };
          }
          case "dev_server_stop": {
            const ok = procManager.kill((args as any).id);
            return { content: [{ type: "text", text: JSON.stringify({ ok: true, result: { killed: ok } }) }] };
          }
          case "git_status": {
            const cwd = resolveCwd((args as any)?.cwd);
            const result = runGit("git_status", cwd, ["status", "-sb"]);
            return { content: [{ type: "text", text: JSON.stringify({ ok: true, result }) }] };
          }
          case "git_diff": {
            const cwd = resolveCwd((args as any)?.cwd);
            const staged = Boolean((args as any)?.staged);
            const result = runGit("git_diff", cwd, staged ? ["diff", "--cached"] : ["diff"]);
            return { content: [{ type: "text", text: JSON.stringify({ ok: true, result }) }] };
          }
          case "git_commit_prepare": {
            const cwd = resolveCwd((args as any)?.cwd);
            const paths = Array.isArray((args as any)?.paths) ? (args as any).paths : [];
            const stageAll = Boolean((args as any)?.stageAll);
            let addResult = null;
            if (stageAll || paths.length > 0) {
              const addArgs = stageAll ? ["add", "-A"] : ["add", "--", ...paths];
              addResult = runGit("git_commit_prepare:add", cwd, addArgs);
            }
            const status = runGit("git_commit_prepare:status", cwd, ["status", "-sb"]);
            const diffStat = runGit("git_commit_prepare:diffstat", cwd, ["diff", "--cached", "--stat"]);
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: true,
                    result: {
                      staged: stageAll || paths.length > 0,
                      addResult,
                      status,
                      diffStat,
                    },
                  }),
                },
              ],
            };
          }
          case "search_code": {
            const { query, cwd, depth = 6, glob, caseSensitive } = args as any;
            const searchCwd = resolveCwd(cwd);
            const rgArgs: string[] = [];
            if (typeof depth === "number") rgArgs.push("--max-depth", String(depth));
            if (caseSensitive === false) rgArgs.push("-i");
            if (glob) rgArgs.push("--glob", String(glob));
            rgArgs.push(String(query), ".");
            const startedAt = Date.now();
            const rg = spawnSync("rg", rgArgs, { cwd: searchCwd, encoding: "utf8" });
            if (rg.error) throw rg.error;
            const exitCode = rg.status ?? 0;
            telemetry.recordCommandResult({
              tool: "search_code",
              command: "rg",
              cwd: searchCwd,
              exitCode,
              durationMs: Date.now() - startedAt,
              argsCount: rgArgs.length,
            });
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: true,
                    result: { cwd: searchCwd, exitCode, stdout: rg.stdout || "", stderr: rg.stderr || "" },
                  }),
                },
              ],
            };
          }
          case "find_symbol": {
            const { workspaceId, query } = args as any;
            const result = await ideCall(workspaceId, "symbolSearch", { query }, "supportsWorkspaceSymbols");
            return { content: [{ type: "text", text: JSON.stringify(result) }] };
          }
          case "open_file_at_line": {
            const { path: p, line, context = 3 } = args as any;
            const filePath = resolvePath(p);
            const text = ensureTextFile(filePath, config.fileReadLimitBytes);
            const lines = text.split(/\r?\n/);
            const lineNumber = Math.max(1, Number(line));
            const ctx = Math.max(0, Number(context));
            const start = Math.max(1, lineNumber - ctx);
            const end = Math.min(lines.length, lineNumber + ctx);
            const snippet = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`).join("\n");
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: true,
                    result: { path: filePath, line: lineNumber, context: ctx, startLine: start, endLine: end, snippet },
                  }),
                },
              ],
            };
          }
          default:
            return { content: [{ type: "text", text: `Unknown tool: ${name}` }] };
        }
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text", text: `Error: ${message}` }] };
    }
  });

  return { server, config, procManager, ideBridge, telemetry };
}

function nthIndex(haystack: string, needle: string, n: number): number {
  if (n <= 0) return -1;
  let idx = -1;
  let from = 0;
  for (let i = 0; i < n; i++) {
    idx = haystack.indexOf(needle, from);
    if (idx === -1) return -1;
    from = idx + needle.length;
  }
  return idx;
}
