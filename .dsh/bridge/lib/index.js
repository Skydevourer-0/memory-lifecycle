// index.js — bridge assembly: probe + agent/created hook + /mnemon-bridge command.
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { MnemonCli } from "./cli.js";
import { runSync } from "./reconcile.js";
import { ensureGitExclude, ensureStoreLink } from "./store-link.js";

export const name = "mnemon-lifecycle-bridge";
export const inject = ["commands"];

const DEFAULTS = {
  enabled: true,
  memoryDir: "~/.cc-switch/memory",
  storeId: "memory-lifecycle",
  bridgeTag: "bridge:memory-lifecycle",
  cliSource: "memory-lifecycle",
  contentMode: "description",
  storageScope: "global",
  centralRoot: "~/.cc-switch/mnemon",
  dataDir: "",
  cliPath: "",
  importBatchSize: 20,
  timeoutMs: 10000,
  syncOnSessionStart: true,
};

function resolveConfig(raw = {}) {
  const config = { ...DEFAULTS, ...raw };
  if (typeof config.memoryDir !== "string" || config.memoryDir.trim() === "") throw new Error("mnemon-lifecycle-bridge: memoryDir must be a non-empty string");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(config.storeId)) throw new Error("mnemon-lifecycle-bridge: invalid storeId");
  if (config.contentMode !== "description" && config.contentMode !== "sections") throw new Error("mnemon-lifecycle-bridge: contentMode must be description|sections");
  if (!["global", "workspace", "custom"].includes(config.storageScope)) throw new Error("mnemon-lifecycle-bridge: invalid storageScope");
  if (typeof config.centralRoot !== "string" || config.centralRoot.trim() === "") {
    config.centralRoot = DEFAULTS.centralRoot;
  } else if (!config.centralRoot.startsWith("~") && !isAbsolute(config.centralRoot)) {
    // A relative centralRoot must anchor to the home dir, never the bridge
    // process cwd, so per-workspace stores cannot fragment across sessions.
    config.centralRoot = join(homedir(), config.centralRoot);
  }
  if (!Number.isInteger(config.importBatchSize) || config.importBatchSize < 1) throw new Error("mnemon-lifecycle-bridge: importBatchSize must be a positive integer");
  if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 100) throw new Error("mnemon-lifecycle-bridge: timeoutMs too small");
  return config;
}

/** Build the single-flight sync runner. Under workspace scope a fresh MnemonCli is
 * constructed per call so dataDir resolves against the session cwd, matching
 * dsh-mnemon's per-workspace graph. */
export function createSync(config, cli, logger) {
  let queue = Promise.resolve();
  const enqueue = (task) => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };
  const sync = (workspaceRoot) => enqueue(() => {
    if (!cli.commandFound) {
      logger.warn("mnemon-lifecycle-bridge: sync skipped (CLI not found)");
      return { skipped: true, reason: "cli-not-found" };
    }
    if (config.storageScope === "workspace") {
      const root = workspaceRoot === undefined ? "" : String(workspaceRoot).trim();
      if (root === "") {
        logger.warn("mnemon-lifecycle-bridge: sync skipped (workspace scope requires a session cwd)");
        return { skipped: true, reason: "no-workspace-cwd" };
      }
      const workspaceCli = new MnemonCli(config, root);
      if (!workspaceCli.commandFound) {
        logger.warn("mnemon-lifecycle-bridge: sync skipped (CLI not found)");
        return { skipped: true, reason: "cli-not-found" };
      }
      try {
        const relinked = ensureStoreLink(config, root);
        if (relinked) logger.info("mnemon-lifecycle-bridge: workspace store wired to central root (" + workspaceCli.dataDir + ")");
        if (ensureGitExclude(root)) logger.info("mnemon-lifecycle-bridge: added .mnemon to .git/info/exclude of the workspace repo");
      } catch (error) {
        logger.warn("mnemon-lifecycle-bridge: store-link setup failed (sync proceeds against the in-tree dir): " + String(error?.message || error));
      }
      return runSync(config, workspaceCli, root);
    }
    return runSync(config, cli, workspaceRoot);
  });
  return { sync };
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig);
  if (config.enabled === false) return;

  const cli = new MnemonCli(config);
  let probeError = null;

  if (!cli.commandFound) {
    probeError = "mnemon CLI not found; set cliPath or install mnemon (looked via auto-detect)";
    ctx.logger.error("mnemon-lifecycle-bridge: " + probeError);
  } else if (config.storageScope !== "workspace") {
    cli.storeCreate(cli.store)
      .then((r) => ctx.logger.info("mnemon-lifecycle-bridge: store \"" + cli.store + "\" ready (" + (r === "exists" ? "existing" : "created") + ") at " + cli.dataDir))
      .catch((e) => {
        probeError = String(e?.message || e);
        ctx.logger.error("mnemon-lifecycle-bridge: store probe failed: " + probeError);
      });
  }

  const { sync } = createSync(config, cli, ctx.logger);

  // Deliberately not awaited: creation must not block on a background mirror of
  // the memory store, and a failure here is logged rather than surfaced as a
  // rejected creation listener.
  ctx.on("agent/created", ({ agent, source }) => {
    if (!config.syncOnSessionStart) return;
    if (source !== "startup" && source !== "resume") return;
    // Subagent children are agents too; one sync per parent session start is
    // enough, and per-child syncs would race on the same store.
    if (agent?.session?.header?.origin === "subagent") return;
    const workspaceRoot = agent?.session?.header?.cwd;
    void sync(workspaceRoot).catch((e) =>
      ctx.logger.warn("mnemon-lifecycle-bridge: sync failed: " + String(e?.message || e)),
    );
  });

  ctx.commands.register({
    name: "mnemon-bridge",
    description: "sync memory-lifecycle memories into dsh-mnemon, or show bridge status",
    input: { hint: "[sync|status]" },
    handler: async (invocation) => {
      const arg = (invocation.rawInput || "").trim();
      if (arg === "" || arg === "status") {
        const sessionRoot = invocation.agent?.session?.header?.cwd;
        const statusCli = config.storageScope === "workspace" && sessionRoot !== undefined && String(sessionRoot).trim() !== ""
          ? new MnemonCli(config, String(sessionRoot))
          : cli;
        const lines = [
          "mnemon-lifecycle-bridge status:",
          "- cli: " + (cli.commandFound ? cli.cliPath : "NOT FOUND"),
          ...(probeError ? ["- probe error: " + probeError] : []),
          "- dataDir: " + statusCli.dataDir,
          ...(config.storageScope === "workspace" ? ["- scope: workspace (dataDir resolved per session cwd)"] : []),
          "- store: " + cli.store,
          "- memoryDir: " + config.memoryDir,
        ];
        return lines.join("\n");
      }
      if (arg === "sync") {
        const workspaceRoot = invocation.agent?.session?.header?.cwd;
        try {
          const result = await sync(workspaceRoot);
          return `mnemon-bridge sync done: ${JSON.stringify(result)}`;
        } catch (e) {
          return `mnemon-bridge sync failed: ${String(e?.message || e)}`;
        }
      }
      return `mnemon-bridge: unknown arg "${arg}" (use sync|status)`;
    },
  });
}
