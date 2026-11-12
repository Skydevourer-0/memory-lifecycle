import { spawn } from "node:child_process";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

export const name = "memory-lifecycle-dsh";
export const inject = [];

// Session format v4 admits only producer-owned source kinds; the retired V3
// wrapper (source kind "plugin" plus a plugin name field) fails durable
// admission with "format v4 message requires a producer-owned source kind".
const SOURCE = { kind: "plugin:memory-lifecycle-dsh" };

function userMessage(text) {
  return { id: randomUUID(), role: "user", content: [{ type: "text", text }], source: SOURCE };
}
// Resolve memory-sync.py relative to THIS plugin file (.dsh/lib), not a hardcoded
// ~/.cc-switch/skills/custom/... path — the repo can be cloned anywhere.
const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url)))); // .dsh/lib -> repo root
const MEMORY_SYNC_PY = join(REPO_ROOT, "scripts", "memory-sync.py");

// No harness-side PostToolUse hook exists on DSH, so a memory file written from
// a session would never reconcile metadata/INDEX/hot list. The plugin watches
// completed write/edit results instead and runs the same `sync` the CLI would,
// debounced and serialized because metadata.jsonl is shared state.
const MEMORY_ROOT = join(homedir(), ".cc-switch", "memory");
const MEMORY_INFRA = new Set(["INDEX.md", "HOTLIST.md", "README.md"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SYNC_DEBOUNCE_MS = 1500;

/** The memory-store file a completed write/edit touched, or undefined. */
function memoryFileOf(exec) {
  if (exec === undefined || exec === null || !WRITE_TOOLS.has(exec.name)) return undefined;
  const filePath = exec.arguments?.file_path;
  if (typeof filePath !== "string" || filePath.trim() === "") return undefined;
  // Only absolute paths: the tool resolves relative paths against the session
  // cwd, which this listener cannot resolve faithfully.
  if (!isAbsolute(filePath)) return undefined;
  if (!filePath.endsWith(".md")) return undefined;
  if (MEMORY_INFRA.has(basename(filePath))) return undefined;
  const absolute = resolve(filePath);
  if (!absolute.startsWith(MEMORY_ROOT + sep)) return undefined;
  return absolute;
}

// memory-sync.py drains stdin in a daemon thread. An inherited open pipe never
// reaches EOF, and Python 3.8 aborts at interpreter shutdown before the printed
// hook JSON is flushed, so the child must start with stdin already closed.
function run(file, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${file} ${args.join(" ")} timed out after 8000ms`));
    }, 8000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`exit ${code}: ${stderr.trim().slice(0, 400)}`));
    });
  });
}

function extractContext(raw) {
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    const ac = parsed?.hookSpecificOutput?.additionalContext;
    if (typeof ac === "string") return ac.trim();
  } catch {}
  return raw.trim();
}

/** True when the visible history already ends with an identical copy of ours. */
function alreadyInjected(agent, text) {
  let messages;
  try {
    messages = agent?.session?.deriveMessages?.() ?? [];
  } catch {
    return false;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.source?.kind !== SOURCE.kind) continue;
    const block = message.content?.find?.((item) => item?.type === "text");
    return (block?.text ?? "") === text;
  }
  return false;
}

export function apply(ctx) {
  // `agent/created` fires for every entered agent: a fresh conversation, a
  // resumed one (including a reused blank Session), a fork, and each subagent
  // child. Gating on the announce source missed reused blank Sessions, so the
  // guard is content identity instead: skip when this session already ends with
  // the same HOTLIST, and refresh it when the list changed or a compaction
  // dropped the earlier copy.
  ctx.on("agent/created", ({ agent }) => {
    const header = agent?.session?.header;
    if (header?.origin === "subagent") return;
    const cwd = header?.cwd ?? process.cwd();
    return run("python", [MEMORY_SYNC_PY, "session-start"], cwd)
      .then((raw) => {
        const text = extractContext(raw);
        if (!text) return;
        if (alreadyInjected(agent, text)) return;
        agent.inject(userMessage(text));
      })
      .catch((error) => {
        ctx.logger.warn("memory-lifecycle-dsh: session-start hook failed: " + String(error));
      });
  });

  // One in-flight sync at a time, with the most recent file coalesced behind it:
  // metadata.jsonl is shared state and a single turn can write several memories.
  let syncTimer;
  let syncRunning = false;
  let syncQueued;

  const startSync = (filePath) => {
    syncRunning = true;
    run("python", [MEMORY_SYNC_PY, "sync", "--scope-from-file", filePath], dirname(filePath))
      .catch((error) => {
        ctx.logger.warn("memory-lifecycle-dsh: memory sync failed: " + String(error));
      })
      .finally(() => {
        syncRunning = false;
        const next = syncQueued;
        syncQueued = undefined;
        if (next !== undefined) startSync(next);
      });
  };

  ctx.on("tools/result", (exec) => {
    const filePath = memoryFileOf(exec);
    if (filePath === undefined) return;
    syncQueued = filePath;
    if (syncRunning || syncTimer !== undefined) return;
    syncTimer = setTimeout(() => {
      syncTimer = undefined;
      const target = syncQueued;
      syncQueued = undefined;
      if (target !== undefined) startSync(target);
    }, SYNC_DEBOUNCE_MS);
  });

  ctx.effect(() => () => {
    if (syncTimer !== undefined) clearTimeout(syncTimer);
    syncTimer = undefined;
  });
}
