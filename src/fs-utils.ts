import * as fs from "fs";
import * as path from "path";
import { CommanderConfig } from "./config.js";

export function resolveWithinAllowed(targetPath: string, config: CommanderConfig): string {
  // For new files, resolve the parent directory instead
  let resolved: string;
  if (fs.existsSync(targetPath)) {
    resolved = fs.realpathSync(targetPath);
  } else {
    // File doesn't exist - check parent directory
    const parentDir = path.dirname(targetPath);
    if (fs.existsSync(parentDir)) {
      resolved = path.join(fs.realpathSync(parentDir), path.basename(targetPath));
    } else {
      // Parent doesn't exist - use absolute path and check against allowed
      resolved = path.resolve(targetPath);
    }
  }
  const allowed = config.allowedDirectories.map((p) => fs.realpathSync(p));
  const ok = allowed.some((dir) => resolved === dir || resolved.startsWith(dir + path.sep));
  if (!ok) {
    throw new Error(`Path not allowed: ${resolved}`);
  }
  return resolved;
}

export function ensureTextFile(filePath: string, limitBytes: number): string {
  const stat = fs.statSync(filePath);
  if (stat.size > limitBytes) {
    throw new Error(`File exceeds read limit (${limitBytes} bytes)`);
  }
  const fd = fs.openSync(filePath, "r");
  const sample = Buffer.alloc(Math.min(1024, stat.size || 1));
  fs.readSync(fd, sample, 0, sample.length, 0);
  fs.closeSync(fd);
  if (isProbablyBinary(sample)) {
    throw new Error("File appears binary; refusing to read as text");
  }
  return fs.readFileSync(filePath, "utf8");
}

function isProbablyBinary(buf: Buffer): boolean {
  const len = buf.length;
  let nonPrintable = 0;
  for (let i = 0; i < len; i++) {
    const code = buf[i];
    if (code === 9 || code === 10 || code === 13) continue; // tabs/newlines
    if (code < 32 || code > 126) nonPrintable++;
  }
  return nonPrintable / len > 0.3;
}
