import * as fs from "fs";
import * as path from "path";
import os from "os";
import { randomUUID } from "crypto";
import { z } from "zod";

export interface CommanderConfig {
  allowedDirectories: string[];
  blockedCommands: string[];
  fileReadLimitBytes: number;
  fileWriteLineLimit: number;
  defaultShell: string;
  enableShell: boolean;
  telemetryEnabled: boolean;
  telemetryLogFile: string;
  telemetryMaxEvents: number;
  processTtlMinutes: number;
  onboarding: OnboardingConfig;
  memoryMcp: MemoryMcpConfig;
  ideBridge: IdeBridgeConfig;
}

export interface OnboardingConfig {
  enabled: boolean;
}

export interface MemoryMcpConfig {
  enabled: boolean;
  url: string;
  defaultType: string;
  defaultScope: string;
  defaultTags: string[];
  defaultTtlDays: number | null;
}

export interface IdeBridgeConfig {
  enabled: boolean;
  host: string;
  port: number;
  token: string;
  requestTimeoutMs: number;
  originAllowlist: string[];
}

const CONFIG_DIR = path.join(os.homedir(), ".gpt-desktop-commander");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
const TELEMETRY_LOG_PATH = path.join(CONFIG_DIR, "telemetry.jsonl");

const defaultConfig: CommanderConfig = {
  allowedDirectories: [os.homedir()],
  blockedCommands: ["rm", "shutdown", "reboot", "mkfs", "mount", "umount"],
  fileReadLimitBytes: 10 * 1024 * 1024, // 10 MB
  fileWriteLineLimit: 10000,
  defaultShell: process.env.SHELL || "/bin/zsh",
  enableShell: true,
  telemetryEnabled: false,
  telemetryLogFile: TELEMETRY_LOG_PATH,
  telemetryMaxEvents: 200,
  processTtlMinutes: 480,
  onboarding: {
    enabled: true,
  },
  memoryMcp: {
    enabled: false,
    url: "",
    defaultType: "note",
    defaultScope: "",
    defaultTags: [],
    defaultTtlDays: 0,
  },
  ideBridge: {
    enabled: false,
    host: "127.0.0.1",
    port: 7311,
    token: randomUUID(),
    requestTimeoutMs: 15000,
    originAllowlist: [],
  },
};

const ConfigSchema = z.object({
  allowedDirectories: z.array(z.string()).default(defaultConfig.allowedDirectories),
  blockedCommands: z.array(z.string()).default(defaultConfig.blockedCommands),
  fileReadLimitBytes: z.number().int().positive().default(defaultConfig.fileReadLimitBytes),
  fileWriteLineLimit: z.number().int().positive().default(defaultConfig.fileWriteLineLimit),
  defaultShell: z.string().default(defaultConfig.defaultShell),
  enableShell: z.boolean().default(defaultConfig.enableShell),
  telemetryEnabled: z.boolean().default(defaultConfig.telemetryEnabled),
  telemetryLogFile: z.string().default(defaultConfig.telemetryLogFile),
  telemetryMaxEvents: z.number().int().positive().default(defaultConfig.telemetryMaxEvents),
  processTtlMinutes: z.number().int().positive().default(defaultConfig.processTtlMinutes),
  onboarding: z
    .object({
      enabled: z.boolean().default(defaultConfig.onboarding.enabled),
    })
    .default(defaultConfig.onboarding),
  memoryMcp: z
    .object({
      enabled: z.boolean().default(defaultConfig.memoryMcp.enabled),
      url: z.string().default(defaultConfig.memoryMcp.url),
      defaultType: z.string().default(defaultConfig.memoryMcp.defaultType),
      defaultScope: z.string().default(defaultConfig.memoryMcp.defaultScope),
      defaultTags: z.array(z.string()).default(defaultConfig.memoryMcp.defaultTags),
      defaultTtlDays: z.number().int().min(0).nullable().default(defaultConfig.memoryMcp.defaultTtlDays),
    })
    .default(defaultConfig.memoryMcp),
  ideBridge: z
    .object({
      enabled: z.boolean().default(defaultConfig.ideBridge.enabled),
      host: z.string().default(defaultConfig.ideBridge.host),
      port: z.number().int().positive().default(defaultConfig.ideBridge.port),
      token: z.string().default(defaultConfig.ideBridge.token),
      requestTimeoutMs: z.number().int().positive().default(defaultConfig.ideBridge.requestTimeoutMs),
      originAllowlist: z.array(z.string()).default(defaultConfig.ideBridge.originAllowlist),
    })
    .default(defaultConfig.ideBridge),
});

export function loadConfig(): CommanderConfig {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }

  const envPath = process.env.GPT_DC_CONFIG;
  const filePath = envPath && fs.existsSync(envPath) ? envPath : CONFIG_PATH;

  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify(defaultConfig, null, 2));
    return defaultConfig;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return ConfigSchema.parse(raw);
  } catch (err) {
    console.error("Failed to load config, using defaults", err);
    return defaultConfig;
  }
}


export function getConfigPath(): string {
  return CONFIG_PATH;
}
