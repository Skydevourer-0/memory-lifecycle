// cli.js — self-implemented mnemon CLI driver (node builtins only, no bare specifiers).
// Faithful copy of findMnemonCommand from dsh-mnemon-source-memory-spaces/lib/native-cli.js
// plus resolveDataDir + spawn wrappers + a strict subcommand whitelist.
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";

const MNEMON_NPM_PACKAGE = "@mnemon-dev/mnemon";
const UNIX_COMMON_CLI_PATHS = [
  "~/.local/bin/mnemon",
  "/opt/homebrew/bin/mnemon",
  "/usr/local/bin/mnemon",
  "/usr/bin/mnemon",
];

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function samePath(left, right) {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

function mnemonNpmLauncher(command) {
  let realCommand = command;
  try {
    realCommand = realpathSync(command);
  } catch {}
  const root = dirname(dirname(realCommand));
  if (readJson(join(root, "package.json"))?.name === MNEMON_NPM_PACKAGE && samePath(realCommand, join(root, "bin/mnemon.js"))) return realCommand;
  if (/\.cmd$/i.test(command)) {
    const launcher = join(dirname(command), "node_modules", MNEMON_NPM_PACKAGE, "bin/mnemon.js");
    try {
      if (readJson(join(dirname(dirname(launcher)), "package.json"))?.name === MNEMON_NPM_PACKAGE && existsSync(launcher) && readFileSync(command, "utf8").replaceAll("\\", "/").includes("node_modules/@mnemon-dev/mnemon/bin/mnemon.js")) return launcher;
    } catch {}
  }
  return undefined;
}

function pathApi(platform) {
  return platform === "win32" ? win32 : posix;
}

function expandHome(path, home = homedir(), platform = process.platform) {
  if (path === "~") return home;
  return path.startsWith("~/") || path.startsWith("~\\") ? pathApi(platform).join(home, path.slice(2)) : path;
}

function envValue(env, name, platform) {
  if (platform !== "win32") return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

function isMnemonExecutable(path, platform = process.platform) {
  if (platform === "win32" && win32.extname(path).toLowerCase() !== ".exe" && mnemonNpmLauncher(path) === undefined) return false;
  try {
    accessSync(path, platform === "win32" ? constants.F_OK : constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function windowsCommonCliPaths(env, home) {
  const candidates = [];
  const goBin = envValue(env, "GOBIN", "win32")?.trim();
  if (goBin !== undefined && win32.isAbsolute(goBin)) candidates.push(win32.join(goBin, "mnemon.exe"));
  const goInstallRoot = envValue(env, "GOPATH", "win32")?.trim()?.split(win32.delimiter).map((c) => c.trim()).find((c) => c !== "" && win32.isAbsolute(c)) ?? win32.join(home, "go");
  candidates.push(win32.join(goInstallRoot, "bin", "mnemon.exe"));
  const localAppData = envValue(env, "LOCALAPPDATA", "win32")?.trim();
  if (localAppData !== undefined && win32.isAbsolute(localAppData)) candidates.push(win32.join(localAppData, "Programs", "mnemon", "mnemon.exe"));
  const programFiles = envValue(env, "ProgramFiles", "win32")?.trim();
  if (programFiles !== undefined && win32.isAbsolute(programFiles)) candidates.push(win32.join(programFiles, "mnemon", "mnemon.exe"));
  return [...new Set(candidates)];
}

function commonCliPaths(platform, env, home) {
  if (platform === "win32") return windowsCommonCliPaths(env, home);
  return UNIX_COMMON_CLI_PATHS.map((candidate) => expandHome(candidate, home, platform));
}

export function findMnemonCommand(config, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const isExecutable = options.isExecutable ?? ((path) => isMnemonExecutable(path, platform));
  const paths = pathApi(platform);
  const resolveCommand = (command) => {
    const expanded = expandHome(command, home, platform);
    if (expanded.includes("/") || expanded.includes("\\")) return expanded;
    const names = platform === "win32" && paths.extname(expanded) === "" ? [`${expanded}.exe`, `${expanded}.cmd`] : [expanded];
    for (const directory of (envValue(env, "PATH", platform) ?? "").split(paths.delimiter)) {
      if (directory === "") continue;
      for (const name of names) {
        const path = paths.join(directory, name);
        if (/\.cmd$/i.test(name) && mnemonNpmLauncher(path) === undefined) continue;
        if (isExecutable(path)) return path;
      }
    }
    return undefined;
  };
  const cliPath = (config.cliPath ?? "").trim();
  if (cliPath !== "") return resolveCommand(cliPath);
  const envPath = envValue(env, "MNEMON_CLI_PATH", platform)?.trim();
  if (envPath !== undefined && envPath !== "") {
    const path = resolveCommand(envPath);
    if (path !== undefined && isExecutable(path)) return path;
  }
  const fromPath = resolveCommand("mnemon");
  if (fromPath !== undefined) return fromPath;
  for (const path of commonCliPaths(platform, env, home)) if (isExecutable(path)) return path;
  return undefined;
}

// ---- dataDir / store resolution (same rules as dsh-mnemon) ----
export function resolveDataDir(config, workspaceRoot, env = process.env) {
  if (config.storageScope === "workspace") return resolve(workspaceRoot ?? process.cwd(), ".mnemon");
  if (config.storageScope === "custom") return expandHome(config.dataDir);
  return expandHome(env.MNEMON_DATA_DIR?.trim() || "~/.mnemon");
}

// Strict subcommand whitelist: the bridge must never invoke assist/distill/subagent-adjacent commands.
const ALLOWED_SUBCOMMANDS = new Set(["store", "remember", "import", "forget", "status", "recall", "show", "list"]);

export class MnemonCliError extends Error {
  constructor(message, exitCode, stderr) {
    super(message);
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

const DEFAULT_MAX_OUTPUT_BYTES = 2097152;

function spawnProcess(command, args, options) {
  return new Promise((resolvePromise, reject) => {
    const child = execFile(command, args, {
      timeout: options.timeoutMs ?? 10000,
      maxBuffer: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      windowsHide: true,
      shell: false,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
    }, (error, stdout, stderr) => {
      if (error) {
        reject(new MnemonCliError(`mnemon ${args.join(" ")} failed: ${error.message}`, error.code, stderr));
        return;
      }
      resolvePromise({ stdout, stderr, exitCode: 0 });
    });
  });
}

export class MnemonCli {
  constructor(config, workspaceRoot) {
    this.config = config;
    this.cliPath = findMnemonCommand({ cliPath: config.cliPath });
    this.dataDir = resolveDataDir(config, workspaceRoot);
    this.store = config.storeId || "default";
  }

  get commandFound() {
    return this.cliPath !== undefined && isMnemonExecutable(this.cliPath);
  }

  buildArgs(subcommand, rest = [], store = this.store) {
    if (!ALLOWED_SUBCOMMANDS.has(subcommand)) {
      throw new MnemonCliError(`forbidden mnemon subcommand: ${subcommand}`);
    }
    const args = [];
    args.push("--data-dir", this.dataDir);
    if (store !== undefined && store !== "") args.push("--store", store);
    args.push(subcommand, ...rest);
    return args;
  }

  async runJson(subcommand, rest = [], store) {
    const args = this.buildArgs(subcommand, rest, store);
    const { stdout } = await spawnProcess(this.cliPath, args, { timeoutMs: this.config.timeoutMs });
    try {
      return JSON.parse(stdout);
    } catch {
      throw new MnemonCliError(`mnemon ${args.join(" ")} returned invalid JSON: ${stdout.slice(0, 200)}`);
    }
  }

  async runText(subcommand, rest = [], store) {
    const args = this.buildArgs(subcommand, rest, store);
    const { stdout } = await spawnProcess(this.cliPath, args, { timeoutMs: this.config.timeoutMs });
    return stdout;
  }

  async storeStatus(store) {
    return this.runJson("status", [], store);
  }

  async storeCreate(store) {
    try {
      return await this.runText("store", ["create", store], undefined);
    } catch (error) {
      if (error instanceof MnemonCliError && String(error.stderr).includes("already exists")) return "exists";
      throw error;
    }
  }

  async storeActivate() {
    return this.runText("store", ["set", this.store]);
  }

  async storeList() {
    // `mnemon store list` prints plain text (one store per line, "*" marks the
    // active one), not JSON — on both Linux and Windows. Parse it leniently.
    try {
      const text = await this.runText("store", ["list"], undefined);
      return text.split("\n").map((line) => line.replace(/^\*?\s*/, "").trim()).filter(Boolean);
    } catch {
      return [];
    }
  }

  async importDraft(draftPath) {
    // --no-diff: mnemon's default import dedups/replaces near-identical insights
    // (import-replace), which breaks the bridge's index->key mapping. The bridge
    // already does its own exact diff (forget + reimport), so insert-as-new only.
    return this.runJson("import", [draftPath, "--no-diff"]);
  }

  async forget(id) {
    return this.runJson("forget", [id]);
  }

  async show(id) {
    return this.runJson("show", [id]);
  }

  async link(sourceId, targetId, type, weight) {
    const args = [sourceId, targetId, "--type", type, "--weight", String(weight)];
    return this.runJson("link", args);
  }
}
