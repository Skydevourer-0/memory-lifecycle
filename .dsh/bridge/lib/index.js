// index.js — bridge assembly: probe + agent/session-start hook + /mnemon-bridge command.
import { MnemonCli } from "./cli.js";
import { runSync } from "./reconcile.js";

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
  if (!Number.isInteger(config.importBatchSize) || config.importBatchSize < 1) throw new Error("mnemon-lifecycle-bridge: importBatchSize must be a positive integer");
  if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 100) throw new Error("mnemon-lifecycle-bridge: timeoutMs too small");
  return config;
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig);
  if (config.enabled === false) return;

  // single-flight: serialize all reconciles within this process.
  let queue = Promise.resolve();
  const enqueue = (task) => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };

  const cli = new MnemonCli(config);
  let probeError = null;

  if (!cli.commandFound) {
    probeError = `mnemon CLI not found; set cliPath or install mnemon (looked via auto-detect)`;
    ctx.logger.error("mnemon-lifecycle-bridge: " + probeError);
  } else {
    cli.storeCreate(cli.store)
      .then((r) => ctx.logger.info(`mnemon-lifecycle-bridge: store "${cli.store}" ready (${r === "exists" ? "existing" : "created"}) at ${cli.dataDir}`))
      .catch((e) => {
        probeError = String(e?.message || e);
        ctx.logger.error("mnemon-lifecycle-bridge: store probe failed: " + probeError);
      });
  }

  const sync = (workspaceRoot) => enqueue(() => {
    if (!cli.commandFound) {
      ctx.logger.warn("mnemon-lifecycle-bridge: sync skipped (CLI not found)");
      return { skipped: true, reason: "cli-not-found" };
    }
    return runSync(config, cli, workspaceRoot);
  });

  ctx.on("agent/session-start", ({ agent, source }) => {
    if (!config.syncOnSessionStart) return;
    if (source !== undefined && source !== "startup" && source !== "resume") return;
    const workspaceRoot = agent?.session?.header?.cwd;
    sync(workspaceRoot).catch((e) => ctx.logger.warn("mnemon-lifecycle-bridge: sync failed: " + String(e?.message || e)));
  });

  ctx.commands.register({
    name: "mnemon-bridge",
    description: "sync memory-lifecycle memories into dsh-mnemon, or show bridge status",
    input: { hint: "[sync|status]" },
    handler: async (invocation) => {
      const arg = (invocation.rawInput || "").trim();
      if (arg === "" || arg === "status") {
        const lines = [
          "mnemon-lifecycle-bridge status:",
          `- cli: ${cli.commandFound ? cli.cliPath : "NOT FOUND"}`,
          ...(probeError ? [`- probe error: ${probeError}`] : []),
          `- dataDir: ${cli.dataDir}`,
          `- store: ${cli.store}`,
          `- memoryDir: ${config.memoryDir}`,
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
