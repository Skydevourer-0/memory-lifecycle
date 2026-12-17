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
// a session would never reconcile metadata/INDEX/hot list. The plugin hooks
// `tools/post-execute` instead and runs the same `sync-and-hint` the Claude /
// Codex / ZCode hooks run, then transports the script's own hint envelope into
// `additionalContexts` — the wording and the staleness judgement stay in
// scripts/memory-sync.py, so one edit serves every harness. `tools/post-execute`
// (not `tools/result`) is required: the observer sees a frozen result and cannot
// attach context.
const MEMORY_ROOT = join(homedir(), ".cc-switch", "memory");
// Claude Code's native auto-memory territory. Python imports those files into
// the managed store instead of treating them as managed memories, so the spawn
// filter has to let them through or the import branch is unreachable here.
const NATIVE_PROJECTS_ROOT = join(homedir(), ".claude", "projects");
const MEMORY_INFRA = new Set(["INDEX.md", "HOTLIST.md", "README.md"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const APPLY_PATCH_TOOL = "apply_patch";

/** `~/.claude/projects/<slug>/memory/<file>` — the only native form Python imports. */
function isNativeMemoryPath(absolute) {
  if (!absolute.startsWith(NATIVE_PROJECTS_ROOT + sep)) return false;
  const parts = absolute.slice(NATIVE_PROJECTS_ROOT.length + 1).split(sep);
  return parts.length >= 3 && parts[1] === "memory";
}

// File headers of a patch. DSH's apply_patch takes the text as `input`, Codex's
// takes it as `command`; the headers are identical and memory-sync.py parses
// either key. Anchored at the line start so an added line that merely contains
// such text ("+*** Delete File: x") is not mistaken for a header.
const PATCH_FILE = /^\*\*\*\s*(Update|Add|Delete)\s+File:\s*(.+?)\s*$/;
const PATCH_MOVE = /^\*\*\*\s*Move\s+to:\s*(.+?)\s*$/;

/**
 * File operations declared by one apply_patch text, in order.
 *
 * A `*** Move to:` line follows its `*** Update File:` header and renames that
 * file, so it yields a delete of the old path plus an update of the new one.
 * @param {unknown} patch - raw patch text.
 * @returns {Array<{ path: string, op: "update" | "add" | "delete" }>} operations.
 */
export function patchFileEntries(patch) {
  if (typeof patch !== "string") return [];
  const entries = [];
  let pendingUpdate = -1;
  for (const line of patch.split(/\r?\n/)) {
    const file = PATCH_FILE.exec(line);
    if (file !== null) {
      const path = file[2].trim();
      if (path === "") {
        pendingUpdate = -1;
        continue;
      }
      entries.push({ path, op: file[1].toLowerCase() });
      pendingUpdate = file[1].toLowerCase() === "update" ? entries.length - 1 : -1;
      continue;
    }
    const move = PATCH_MOVE.exec(line);
    if (move !== null && pendingUpdate !== -1) {
      const destination = move[1].trim();
      const source = entries[pendingUpdate].path;
      entries.splice(pendingUpdate, 1, { path: source, op: "delete" }, { path: destination, op: "update" });
      pendingUpdate = -1;
    }
  }
  return entries;
}

/** The memory files a completed tool call touched, absolute and filtered. */
export function memoryFilesOf(exec) {
  if (exec === undefined || exec === null) return [];
  const name = exec.name;
  const args = exec.arguments;
  if (typeof name !== "string" || args === null || typeof args !== "object") return [];

  let candidates;
  if (WRITE_TOOLS.has(name)) {
    const filePath = args.file_path;
    // Only absolute paths: the tool resolves relative paths against the session
    // cwd, which this listener cannot resolve faithfully.
    if (typeof filePath !== "string" || filePath.trim() === "" || !isAbsolute(filePath)) return [];
    candidates = [{ path: filePath, op: "write" }];
  } else if (name === APPLY_PATCH_TOOL) {
    // apply_patch paths are relative to the session working directory.
    const base = exec.agent?.session?.header?.cwd ?? process.cwd();
    candidates = patchFileEntries(args.input).map(({ path, op }) => ({
      path: isAbsolute(path) ? path : resolve(base, path),
      op,
    }));
  } else {
    return [];
  }

  const files = [];
  for (const candidate of candidates) {
    const absolute = resolve(candidate.path);
    if (!absolute.endsWith(".md")) continue;
    if (!absolute.startsWith(MEMORY_ROOT + sep) && !isNativeMemoryPath(absolute)) continue;
    if (MEMORY_INFRA.has(basename(absolute))) continue;
    files.push({ path: absolute, op: candidate.op });
  }
  return files;
}

/**
 * Build the `sync-and-hint` hook payload that carries these operations.
 *
 * Paths are absolute, so `cwd` only anchors the script's scope fallback.
 * @param {Array<{ path: string, op: string }>} entries - operations to carry.
 * @param {string} cwd - session working directory.
 * @returns {{ tool_input: { input: string }, cwd: string }} hook payload.
 */
export function buildPatchPayload(entries, cwd) {
  const lines = ["*** Begin Patch"];
  for (const entry of entries) {
    const header = entry.op === "delete" ? "*** Delete File:" : "*** Update File:";
    lines.push(`${header} ${entry.path}`);
  }
  lines.push("*** End Patch");
  return { tool_input: { input: lines.join("\n") }, cwd };
}

// memory-sync.py drains stdin in a daemon thread, so an inherited open pipe
// never reaches EOF and Python 3.8 aborts at interpreter shutdown before the
// printed JSON is flushed. A pipe we write and end ourselves does reach EOF.
function runWithInput(file, args, cwd, input) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, args, {
      cwd,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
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
      if (code === 0) resolvePromise(stdout.trim());
      else reject(new Error(`exit ${code}: ${stderr.trim().slice(0, 400)}`));
    });
    // The child may exit before consuming stdin; EPIPE is not a sync failure.
    child.stdin.on("error", () => {});
    child.stdin.end(input, "utf8");
  });
}

// Session-start still runs a plain closed-stdin child: it reads no payload.
function run(file, args, cwd) {
  return new Promise((resolvePromise, reject) => {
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
      if (code === 0) resolvePromise(stdout.trim());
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

  // `tools/post-execute` is the documented seam for attaching model-facing
  // context (a `tools/result` observer sees a frozen result and cannot). One
  // spawn per call that touches memory files, exactly like the Claude hook; the
  // script's own cross-process lock serializes concurrent writers, so no
  // in-plugin queue is needed.
  ctx.on("tools/post-execute", async (exec, _result, next) => {
    const files = memoryFilesOf(exec);
    const downstream = await next();
    if (files.length === 0) return downstream;

    const cwd = exec.agent?.session?.header?.cwd ?? process.cwd();
    let hint = "";
    try {
      const raw = await runWithInput(
        "python",
        [MEMORY_SYNC_PY, "sync-and-hint"],
        cwd,
        JSON.stringify(buildPatchPayload(files, cwd)),
      );
      hint = extractContext(raw);
    } catch (error) {
      ctx.logger.warn("memory-lifecycle-dsh: memory sync failed: " + String(error));
      return downstream;
    }
    if (hint === "") return downstream;
    return {
      ...downstream,
      additionalContexts: [userMessage(hint), ...(downstream.additionalContexts ?? [])],
    };
  });
}
