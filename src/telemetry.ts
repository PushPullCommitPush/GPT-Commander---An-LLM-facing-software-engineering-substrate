import * as fs from "fs";
import * as path from "path";

export interface TelemetryConfig {
  enabled: boolean;
  logFile: string;
  maxEvents: number;
}

export type TelemetryEvent =
  | {
      type: "tool_call";
      timestamp: number;
      tool: string;
      ok: boolean;
      durationMs: number;
      meta?: Record<string, unknown>;
    }
  | {
      type: "command";
      timestamp: number;
      tool: string;
      command: string;
      cwd: string;
      exitCode: number | null;
      durationMs: number;
      source?: string;
      argsCount?: number;
    }
  | {
      type: "process_start";
      timestamp: number;
      id: string;
      tool?: string;
      command: string;
      cwd: string;
      source?: string;
      argsCount?: number;
      shell?: boolean;
    }
  | {
      type: "process_exit";
      timestamp: number;
      id: string;
      tool?: string;
      command: string;
      cwd: string;
      exitCode: number | null;
      signal: string | null;
      durationMs: number;
      source?: string;
      argsCount?: number;
    }
  | {
      type: "process_error";
      timestamp: number;
      id: string;
      tool?: string;
      command: string;
      cwd: string;
      error: string;
      source?: string;
      argsCount?: number;
    };

type ToolStats = {
  count: number;
  failures: number;
  totalDurationMs: number;
  maxDurationMs: number;
};

type CommandStats = {
  started: number;
  completed: number;
  failed: number;
  totalDurationMs: number;
  maxDurationMs: number;
};

export interface TelemetrySnapshot {
  enabled: boolean;
  since: number | null;
  logFile: string | null;
  totals: {
    toolCalls: number;
    toolFailures: number;
  };
  perTool: Record<
    string,
    {
      count: number;
      failures: number;
      avgDurationMs: number;
      maxDurationMs: number;
    }
  >;
  commands: {
    started: number;
    completed: number;
    failed: number;
    avgDurationMs: number;
    maxDurationMs: number;
  };
  recentEvents?: TelemetryEvent[];
}

export class Telemetry {
  private enabled: boolean;
  private logFile: string;
  private maxEvents: number;
  private since: number | null;
  private toolStats = new Map<string, ToolStats>();
  private commandStats: CommandStats = {
    started: 0,
    completed: 0,
    failed: 0,
    totalDurationMs: 0,
    maxDurationMs: 0,
  };
  private events: TelemetryEvent[] = [];

  constructor(config: TelemetryConfig) {
    this.enabled = config.enabled;
    this.logFile = config.logFile;
    this.maxEvents = config.maxEvents;
    this.since = this.enabled ? Date.now() : null;
    if (this.enabled) this.ensureLogPath();
  }

  recordToolCall(tool: string, ok: boolean, durationMs: number, meta?: Record<string, unknown>) {
    if (!this.enabled) return;
    const stats = this.toolStats.get(tool) || {
      count: 0,
      failures: 0,
      totalDurationMs: 0,
      maxDurationMs: 0,
    };
    stats.count += 1;
    if (!ok) stats.failures += 1;
    stats.totalDurationMs += durationMs;
    stats.maxDurationMs = Math.max(stats.maxDurationMs, durationMs);
    this.toolStats.set(tool, stats);
    this.appendEvent({
      type: "tool_call",
      timestamp: Date.now(),
      tool,
      ok,
      durationMs,
      meta,
    });
  }

  recordCommandResult(input: {
    tool: string;
    command: string;
    cwd: string;
    exitCode: number | null;
    durationMs: number;
    source?: string;
    argsCount?: number;
  }) {
    if (!this.enabled) return;
    this.commandStats.started += 1;
    this.commandStats.completed += 1;
    if (input.exitCode !== 0) this.commandStats.failed += 1;
    this.commandStats.totalDurationMs += input.durationMs;
    this.commandStats.maxDurationMs = Math.max(this.commandStats.maxDurationMs, input.durationMs);
    this.appendEvent({
      type: "command",
      timestamp: Date.now(),
      tool: input.tool,
      command: input.command,
      cwd: input.cwd,
      exitCode: input.exitCode,
      durationMs: input.durationMs,
      source: input.source,
      argsCount: input.argsCount,
    });
  }

  recordProcessStart(input: {
    id: string;
    tool?: string;
    command: string;
    cwd: string;
    source?: string;
    argsCount?: number;
    shell?: boolean;
  }) {
    if (!this.enabled) return;
    this.commandStats.started += 1;
    this.appendEvent({
      type: "process_start",
      timestamp: Date.now(),
      id: input.id,
      tool: input.tool,
      command: input.command,
      cwd: input.cwd,
      source: input.source,
      argsCount: input.argsCount,
      shell: input.shell,
    });
  }

  recordProcessExit(input: {
    id: string;
    tool?: string;
    command: string;
    cwd: string;
    exitCode: number | null;
    signal: string | null;
    durationMs: number;
    source?: string;
    argsCount?: number;
  }) {
    if (!this.enabled) return;
    this.commandStats.completed += 1;
    if (input.exitCode !== 0 || input.signal) this.commandStats.failed += 1;
    this.commandStats.totalDurationMs += input.durationMs;
    this.commandStats.maxDurationMs = Math.max(this.commandStats.maxDurationMs, input.durationMs);
    this.appendEvent({
      type: "process_exit",
      timestamp: Date.now(),
      id: input.id,
      tool: input.tool,
      command: input.command,
      cwd: input.cwd,
      exitCode: input.exitCode,
      signal: input.signal,
      durationMs: input.durationMs,
      source: input.source,
      argsCount: input.argsCount,
    });
  }

  recordProcessError(input: { id: string; tool?: string; command: string; cwd: string; error: string; source?: string; argsCount?: number }) {
    if (!this.enabled) return;
    this.commandStats.failed += 1;
    this.appendEvent({
      type: "process_error",
      timestamp: Date.now(),
      id: input.id,
      tool: input.tool,
      command: input.command,
      cwd: input.cwd,
      error: input.error,
      source: input.source,
      argsCount: input.argsCount,
    });
  }

  snapshot(options?: { includeEvents?: boolean; maxEvents?: number }): TelemetrySnapshot {
    if (!this.enabled) {
      return {
        enabled: false,
        since: null,
        logFile: null,
        totals: { toolCalls: 0, toolFailures: 0 },
        perTool: {},
        commands: { started: 0, completed: 0, failed: 0, avgDurationMs: 0, maxDurationMs: 0 },
      };
    }

    const perTool: TelemetrySnapshot["perTool"] = {};
    let toolCalls = 0;
    let toolFailures = 0;
    for (const [tool, stats] of this.toolStats.entries()) {
      toolCalls += stats.count;
      toolFailures += stats.failures;
      perTool[tool] = {
        count: stats.count,
        failures: stats.failures,
        avgDurationMs: stats.count ? Math.round(stats.totalDurationMs / stats.count) : 0,
        maxDurationMs: stats.maxDurationMs,
      };
    }
    const commands = {
      started: this.commandStats.started,
      completed: this.commandStats.completed,
      failed: this.commandStats.failed,
      avgDurationMs: this.commandStats.completed
        ? Math.round(this.commandStats.totalDurationMs / this.commandStats.completed)
        : 0,
      maxDurationMs: this.commandStats.maxDurationMs,
    };

    const snapshot: TelemetrySnapshot = {
      enabled: true,
      since: this.since,
      logFile: this.logFile,
      totals: { toolCalls, toolFailures },
      perTool,
      commands,
    };

    if (options?.includeEvents) {
      const maxEvents = options.maxEvents && options.maxEvents > 0 ? options.maxEvents : this.maxEvents;
      snapshot.recentEvents = this.events.slice(-maxEvents);
    }

    return snapshot;
  }

  private appendEvent(event: TelemetryEvent) {
    if (!this.enabled) return;
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    try {
      fs.appendFileSync(this.logFile, `${JSON.stringify(event)}\n`, "utf8");
    } catch {
      // Ignore logging errors to avoid breaking tool execution.
    }
  }

  private ensureLogPath() {
    const dir = path.dirname(this.logFile);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }
}
