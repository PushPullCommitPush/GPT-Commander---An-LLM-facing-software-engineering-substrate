import * as fs from "fs";
import * as path from "path";
import { CommanderConfig } from "./config.js";
import { resolveWithinAllowed } from "./fs-utils.js";

export type ToolKind =
  | "run_tests"
  | "run_unit_tests"
  | "run_integration_tests"
  | "lint"
  | "format"
  | "typecheck"
  | "build"
  | "dev_server_start";

export type ProjectLanguage = "node" | "python" | "unknown";

export interface CommandSpec {
  command: string;
  args: string[];
  cwd: string;
  source: string;
}

export interface NodeInfo {
  packageRoot: string;
  packageManager: "npm" | "yarn" | "pnpm";
  scripts: Record<string, string>;
  hasTypescript: boolean;
  hasNodeModules: boolean;
}

export interface PythonInfo {
  projectRoot: string;
  packageManager: "uv" | "poetry" | "pip";
  tools: {
    pytest: boolean;
    ruff: boolean;
    black: boolean;
    mypy: boolean;
  };
  pytestMarkers: string[];
}

export interface ProjectInfo {
  root: string;
  repoRoot: string | null;
  primaryLanguage: ProjectLanguage;
  node: NodeInfo | null;
  python: PythonInfo | null;
  ci: {
    githubActions: boolean;
    gitlabCi: boolean;
    circleCi: boolean;
  };
  envFiles: string[];
}

const ENV_FILES = [".env", ".env.local", ".env.development", ".env.production", ".env.test"];

export function detectProjectInfo(cwd: string, config: CommanderConfig): ProjectInfo {
  const startPath = resolveWithinAllowed(cwd, config);
  const stat = fs.statSync(startPath);
  const startDir = stat.isDirectory() ? startPath : path.dirname(startPath);
  const allowedRoots = config.allowedDirectories
    .map((p) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    })
    .filter(Boolean);

  const withinAllowed = (candidate: string) =>
    allowedRoots.some((root) => candidate === root || candidate.startsWith(root + path.sep));

  const findUpwards = (predicate: (dir: string) => boolean, stopAt?: string): string | null => {
    let dir = startDir;
    while (withinAllowed(dir)) {
      if (predicate(dir)) return dir;
      if (stopAt && dir === stopAt) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  };

  const repoRoot = findUpwards((dir) => fs.existsSync(path.join(dir, ".git")));
  const packageRoot = findUpwards((dir) => fs.existsSync(path.join(dir, "package.json")), repoRoot || undefined);
  const pythonRoot = findUpwards(
    (dir) =>
      fs.existsSync(path.join(dir, "pyproject.toml")) ||
      fs.existsSync(path.join(dir, "requirements.txt")) ||
      fs.existsSync(path.join(dir, "setup.py")),
    repoRoot || undefined
  );

  const root = packageRoot || pythonRoot || repoRoot || startDir;
  const primaryLanguage: ProjectLanguage = packageRoot ? "node" : pythonRoot ? "python" : "unknown";

  const node = packageRoot ? detectNodeInfo(packageRoot) : null;
  const python = pythonRoot ? detectPythonInfo(pythonRoot) : null;

  return {
    root,
    repoRoot,
    primaryLanguage,
    node,
    python,
    ci: {
      githubActions: fs.existsSync(path.join(root, ".github", "workflows")),
      gitlabCi: fs.existsSync(path.join(root, ".gitlab-ci.yml")),
      circleCi: fs.existsSync(path.join(root, ".circleci", "config.yml")),
    },
    envFiles: ENV_FILES.filter((name) => fs.existsSync(path.join(root, name))),
  };
}

export function resolveToolCommand(
  tool: ToolKind,
  info: ProjectInfo,
  target?: ProjectLanguage
): CommandSpec | null {
  const preferred = target && target !== "unknown" ? target : info.primaryLanguage;
  if (preferred === "node" && info.node) {
    return resolveNodeTool(tool, info.node);
  }
  if (preferred === "python" && info.python) {
    return resolvePythonTool(tool, info.python);
  }
  if (info.node) return resolveNodeTool(tool, info.node);
  if (info.python) return resolvePythonTool(tool, info.python);
  return null;
}

export function commandToString(spec: CommandSpec): string {
  return [spec.command, ...spec.args].join(" ").trim();
}

function detectNodeInfo(packageRoot: string): NodeInfo {
  const packageJsonPath = path.join(packageRoot, "package.json");
  let scripts: Record<string, string> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
    if (raw?.scripts && typeof raw.scripts === "object") {
      scripts = raw.scripts;
    }
  } catch {
    scripts = {};
  }

  const packageManager = detectNodePackageManager(packageRoot);
  const hasTypescript =
    fs.existsSync(path.join(packageRoot, "tsconfig.json")) ||
    fs.existsSync(path.join(packageRoot, "tsconfig.base.json")) ||
    fs.existsSync(path.join(packageRoot, "tsconfig.build.json"));

  return {
    packageRoot,
    packageManager,
    scripts,
    hasTypescript,
    hasNodeModules: fs.existsSync(path.join(packageRoot, "node_modules")),
  };
}

function detectNodePackageManager(packageRoot: string): "npm" | "yarn" | "pnpm" {
  if (fs.existsSync(path.join(packageRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(packageRoot, "yarn.lock"))) return "yarn";
  if (fs.existsSync(path.join(packageRoot, "package-lock.json")) || fs.existsSync(path.join(packageRoot, "npm-shrinkwrap.json"))) {
    return "npm";
  }
  return "npm";
}

function detectPythonInfo(projectRoot: string): PythonInfo {
  const pyprojectPath = path.join(projectRoot, "pyproject.toml");
  const pyproject = readTextIfExists(pyprojectPath);
  const requirements = readTextIfExists(path.join(projectRoot, "requirements.txt"));
  const hasPoetry = !!pyproject?.includes("[tool.poetry]") || fs.existsSync(path.join(projectRoot, "poetry.lock"));
  const hasUv = !!pyproject?.includes("[tool.uv]") || fs.existsSync(path.join(projectRoot, "uv.lock"));
  const packageManager: "uv" | "poetry" | "pip" = hasUv ? "uv" : hasPoetry ? "poetry" : "pip";

  const tools = {
    pytest:
      fs.existsSync(path.join(projectRoot, "pytest.ini")) ||
      !!pyproject?.includes("pytest") ||
      !!requirements?.includes("pytest"),
    ruff: fs.existsSync(path.join(projectRoot, "ruff.toml")) || !!pyproject?.includes("[tool.ruff]"),
    black: fs.existsSync(path.join(projectRoot, "black.toml")) || !!pyproject?.includes("[tool.black]"),
    mypy: fs.existsSync(path.join(projectRoot, "mypy.ini")) || !!pyproject?.includes("[tool.mypy]"),
  };

  return {
    projectRoot,
    packageManager,
    tools,
    pytestMarkers: detectPytestMarkers(projectRoot, pyproject),
  };
}

function detectPytestMarkers(projectRoot: string, pyproject: string | null): string[] {
  const markers = new Set<string>();
  const candidates = [
    pyproject,
    readTextIfExists(path.join(projectRoot, "pytest.ini")),
    readTextIfExists(path.join(projectRoot, "setup.cfg")),
  ].filter(Boolean) as string[];

  for (const content of candidates) {
    if (/\bintegration\b/i.test(content)) markers.add("integration");
    if (/\bunit\b/i.test(content)) markers.add("unit");
  }
  return Array.from(markers);
}

function readTextIfExists(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function resolveNodeTool(tool: ToolKind, info: NodeInfo): CommandSpec | null {
  const scripts = info.scripts || {};
  const pickScript = (names: string[]) => names.find((name) => Boolean(scripts[name]));
  const scriptCmd = (name: string): CommandSpec => ({
    command: info.packageManager,
    args: ["run", name],
    cwd: info.packageRoot,
    source: `script:${name}`,
  });
  const nodeBin = (name: string) => path.join(info.packageRoot, "node_modules", ".bin", name);
  const findBin = (names: string[]) => names.find((name) => fs.existsSync(nodeBin(name)));

  if (tool === "run_tests") {
    const script = pickScript(["test", "test:ci", "test:all"]);
    if (script) return scriptCmd(script);
    const bin = findBin(["vitest", "jest", "mocha", "ava"]);
    if (bin) {
      const binPath = nodeBin(bin);
      const args = bin === "vitest" ? ["run"] : [];
      return { command: binPath, args, cwd: info.packageRoot, source: `bin:${bin}` };
    }
    return null;
  }

  if (tool === "run_unit_tests") {
    const script = pickScript(["test:unit", "unit"]);
    if (script) return scriptCmd(script);
    return null;
  }

  if (tool === "run_integration_tests") {
    const script = pickScript(["test:integration", "integration"]);
    if (script) return scriptCmd(script);
    return null;
  }

  if (tool === "lint") {
    const script = pickScript(["lint"]);
    if (script) return scriptCmd(script);
    const bin = findBin(["eslint", "biome"]);
    if (bin) {
      const binPath = nodeBin(bin);
      const args = bin === "biome" ? ["lint", "."] : ["."];
      return { command: binPath, args, cwd: info.packageRoot, source: `bin:${bin}` };
    }
    return null;
  }

  if (tool === "format") {
    const script = pickScript(["format", "fmt"]);
    if (script) return scriptCmd(script);
    const bin = findBin(["prettier", "biome"]);
    if (bin) {
      const binPath = nodeBin(bin);
      const args = bin === "biome" ? ["format", "--write", "."] : ["--write", "."];
      return { command: binPath, args, cwd: info.packageRoot, source: `bin:${bin}` };
    }
    return null;
  }

  if (tool === "typecheck") {
    const script = pickScript(["typecheck", "check:types"]);
    if (script) return scriptCmd(script);
    if (info.hasTypescript) {
      const bin = findBin(["tsc", "vue-tsc"]);
      if (bin) {
        const binPath = nodeBin(bin);
        return { command: binPath, args: ["--noEmit"], cwd: info.packageRoot, source: `bin:${bin}` };
      }
    }
    return null;
  }

  if (tool === "build") {
    const script = pickScript(["build"]);
    if (script) return scriptCmd(script);
    return null;
  }

  if (tool === "dev_server_start") {
    const script = pickScript(["dev", "start"]);
    if (script) return scriptCmd(script);
    return null;
  }

  return null;
}

function resolvePythonTool(tool: ToolKind, info: PythonInfo): CommandSpec | null {
  const runner = (module: string, args: string[], source: string): CommandSpec => {
    if (info.packageManager === "poetry") {
      return { command: "poetry", args: ["run", module, ...args], cwd: info.projectRoot, source };
    }
    if (info.packageManager === "uv") {
      return { command: "uv", args: ["run", module, ...args], cwd: info.projectRoot, source };
    }
    return { command: "python", args: ["-m", module, ...args], cwd: info.projectRoot, source };
  };

  if (tool === "run_tests") {
    if (!info.tools.pytest) return null;
    return runner("pytest", [], "tool:pytest");
  }

  if (tool === "run_unit_tests") {
    if (!info.tools.pytest) return null;
    if (!info.pytestMarkers.includes("unit")) return null;
    return runner("pytest", ["-m", "unit"], "tool:pytest");
  }

  if (tool === "run_integration_tests") {
    if (!info.tools.pytest) return null;
    if (!info.pytestMarkers.includes("integration")) return null;
    return runner("pytest", ["-m", "integration"], "tool:pytest");
  }

  if (tool === "lint") {
    if (!info.tools.ruff) return null;
    return runner("ruff", ["check", "."], "tool:ruff");
  }

  if (tool === "format") {
    if (info.tools.ruff) return runner("ruff", ["format", "."], "tool:ruff");
    if (info.tools.black) return runner("black", ["."], "tool:black");
    return null;
  }

  if (tool === "typecheck") {
    if (!info.tools.mypy) return null;
    return runner("mypy", ["."], "tool:mypy");
  }

  return null;
}
