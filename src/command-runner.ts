import { spawnSync } from "child_process";
import { CommandSpec } from "./project-tools.js";

export interface CommandResult {
  command: string;
  args: string[];
  cwd: string;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export function runCommand(
  spec: CommandSpec,
  options?: { env?: NodeJS.ProcessEnv; maxBufferBytes?: number; shell?: boolean; timeoutMs?: number; input?: string }
): CommandResult {
  const startedAt = Date.now();
  const result = spawnSync(spec.command, spec.args, {
    cwd: spec.cwd,
    env: options?.env,
    encoding: "utf8",
    shell: options?.shell ?? false,
    maxBuffer: options?.maxBufferBytes ?? 5 * 1024 * 1024,
    timeout: options?.timeoutMs,
    input: options?.input,
  });

  return {
    command: spec.command,
    args: spec.args,
    cwd: spec.cwd,
    exitCode: result.status,
    signal: result.signal ? String(result.signal) : null,
    error: result.error ? result.error.message : null,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    durationMs: Date.now() - startedAt,
  };
}
