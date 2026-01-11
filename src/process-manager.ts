import { spawn, ChildProcessWithoutNullStreams } from "child_process";
import { randomUUID } from "crypto";

export interface ProcInfo {
  id: string;
  command: string;
  cwd: string;
  startedAt: number;
  proc: ChildProcessWithoutNullStreams;
  buffer: string[];
  meta?: {
    tool?: string;
    source?: string;
    argsCount?: number;
    shell?: boolean;
  };
}

export interface ProcessHandlers {
  onStart?: (info: ProcInfo) => void;
  onExit?: (info: ProcInfo, result: { exitCode: number | null; signal: string | null; durationMs: number }) => void;
  onError?: (info: ProcInfo, error: Error) => void;
}

export class ProcessManager {
  private processes = new Map<string, ProcInfo>();
  private ttlMs: number;
  private handlers?: ProcessHandlers;

  constructor(ttlMinutes: number, handlers?: ProcessHandlers) {
    this.ttlMs = ttlMinutes * 60 * 1000;
    this.handlers = handlers;
    setInterval(() => this.prune(), 5 * 60 * 1000).unref();
  }

  start(
    command: string,
    args: string[],
    options: { cwd?: string; env?: NodeJS.ProcessEnv; shell?: boolean; meta?: ProcInfo["meta"] }
  ): ProcInfo {
    const id = randomUUID();
    const proc = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: options.shell,
    });
    const info: ProcInfo = {
      id,
      command: `${command} ${args.join(" ")}`.trim(),
      cwd: options.cwd || process.cwd(),
      startedAt: Date.now(),
      proc,
      buffer: [],
      meta: options.meta,
    };
    this.handlers?.onStart?.(info);
    proc.stdout.on("data", (d) => this.append(id, d.toString()));
    proc.stderr.on("data", (d) => this.append(id, d.toString()));
    proc.on("error", (err) => {
      this.handlers?.onError?.(info, err as Error);
    });
    proc.on("close", (code, signal) => {
      this.append(id, `\n[exit ${code}]`);
      const durationMs = Date.now() - info.startedAt;
      this.handlers?.onExit?.(info, {
        exitCode: code === null ? null : code,
        signal: signal ? String(signal) : null,
        durationMs,
      });
    });
    this.processes.set(id, info);
    return info;
  }

  write(id: string, data: string): boolean {
    const info = this.processes.get(id);
    if (!info || info.proc.killed) return false;
    info.proc.stdin.write(data);
    return true;
  }

  read(id: string, maxLines = 200): string {
    const info = this.processes.get(id);
    if (!info) return "";
    return info.buffer.slice(-maxLines).join("");
  }

  kill(id: string): boolean {
    const info = this.processes.get(id);
    if (!info) return false;
    info.proc.kill("SIGTERM");
    this.processes.delete(id);
    return true;
  }

  list(): Array<{ id: string; command: string; cwd: string; startedAt: number; alive: boolean }> {
    return Array.from(this.processes.values()).map((p) => ({
      id: p.id,
      command: p.command,
      cwd: p.cwd,
      startedAt: p.startedAt,
      alive: !p.proc.killed,
    }));
  }

  private append(id: string, data: string) {
    const info = this.processes.get(id);
    if (!info) return;
    info.buffer.push(data);
    if (info.buffer.length > 1000) {
      info.buffer.splice(0, info.buffer.length - 1000);
    }
  }

  private prune() {
    const now = Date.now();
    for (const [id, info] of this.processes.entries()) {
      if (now - info.startedAt > this.ttlMs) {
        info.proc.kill("SIGTERM");
        this.processes.delete(id);
      }
    }
  }
}
