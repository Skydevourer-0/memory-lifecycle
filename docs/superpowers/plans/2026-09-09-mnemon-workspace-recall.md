# Mnemon Workspace-Scoped Recall Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (- [ ]) syntax for tracking.

**Goal:** Make mnemon recall project-scoped by moving to per-workspace mnemon stores, with the bridge syncing memory-lifecycle memories (global + current workspace) into each workspace store.

**Architecture:** Flip both dsh-mnemon and the bridge to storageScope "workspace". dsh-mnemon already routes every agent turn's recall to <session-cwd>/.mnemon (workspaceId is injected automatically from the session cwd — no DSH-side code needed). The bridge is fixed to resolve its dataDir per session and to import only global/ plus projects/<current-workspace-slug>/ into each store. A curated runtime-memory seed and a one-time store reconcile complete the change.

**Tech Stack:** Node.js (bridge, node builtins only), the mnemon CLI, DSH settings.yaml, bash.

**Spec:** docs/superpowers/specs/2026-09-09-mnemon-workspace-recall.md (this repo; revised after adversarial review round 1).

**Revision note:** Plan v3, revised 2026-09-09 after the user's store-layout decision (Option A: central stores + per-repo symlink + .git/info/exclude). v2 had passed adversarial review round 1 (P1-P8 + spec F1-F11 all closed). v3 adds Task 6b (central-store symlink wiring in the bridge), updates Task 7 with store-layout verification, and updates Rollback. Spec synced: D8 revised, D10 added.

## Global Constraints

- Bridge: no LLM, no assist; drives the mnemon CLI only (subcommand whitelist: store, remember, import, forget, status, recall, show, list); never writes back to memory-lifecycle.
- One-way SSOT: memory-lifecycle .md + metadata.jsonl remain the source of truth.
- English-only prose in committed files (identifiers and paths verbatim).
- Do not modify dsh-mnemon or DSH core packages.
- Repo: ~/.cc-switch/skills/custom/memory-lifecycle (git; bridge under .dsh/bridge). Commit only files this plan touches; leave existing untracked files (dist/, bundle, plans/) alone.
- This host has NO PyYAML module — verification steps must not depend on python yaml.
- The dsh web host process runs with cwd /home/ruanletian/.cc-switch (tmux loop, verified via /proc/<pid>/cwd) — the bridge must never resolve dataDir from the host cwd under workspace scope.
- Store layout (spec D10, verified 2026-09-09 by experiment): dsh-mnemon never realpaths dataDir; symlink-to-directory works for all fs ops and the mnemon CLI; .git/info/exclude pattern `.mnemon` (NO trailing slash) hides both a real dir and a symlink; recursive mkdirSync on a symlink-to-dir is a no-op. All 3 project workspaces are git repos (smoke_xnn, xnnl_lauda, xnnl_franklin).

---

### Task 1: Per-workspace dataDir resolution in the bridge

**Files:**
- Create: .dsh/bridge/scripts/workspace-scope.test.mjs
- Modify: .dsh/bridge/lib/index.js

**Interfaces:**
- Consumes: MnemonCli(config, workspaceRoot) from .dsh/bridge/lib/cli.js; runSync(config, cli, workspaceRoot) from .dsh/bridge/lib/reconcile.js.
- Produces: createSync(config, cli, logger) in lib/index.js returning an object with sync(workspaceRoot). Under storageScope === "workspace" it builds a fresh MnemonCli(config, workspaceRoot) per call and returns { skipped: true, reason: "no-workspace-cwd" } when the cwd is absent; otherwise it reuses the probe cli. apply() uses createSync, skips the startup storeCreate probe under workspace scope, and the /mnemon-bridge status handler resolves dataDir per session cwd.

- [ ] **Step 1: Write the failing test**

Create .dsh/bridge/scripts/workspace-scope.test.mjs:

```js
// scripts/workspace-scope.test.mjs — per-workspace dataDir resolution for the bridge.
// Run from the bridge root: node scripts/workspace-scope.test.mjs
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MnemonCli, resolveDataDir } from "../lib/cli.js";
import { createSync } from "../lib/index.js";

const scratch = mkdtempSync(join(tmpdir(), "mnemon-bridge-ws-"));
const workspace = join(scratch, "ws");
const memRoot = join(scratch, "memory");
mkdirSync(join(memRoot, "global"), { recursive: true });

const config = {
  memoryDir: memRoot,
  storeId: "bridge-ws-test",
  bridgeTag: "bridge:memory-lifecycle",
  cliSource: "memory-lifecycle",
  contentMode: "description",
  storageScope: "workspace",
  dataDir: "",
  cliPath: "",
  importBatchSize: 20,
  timeoutMs: 10000,
};

const meta = (description) => JSON.stringify({ name: "ws-slug", description, read_when: [], references: [] }) + "\n";

let failures = 0;
const expect = (label, actual, wanted) => {
  const ok = JSON.stringify(actual) === JSON.stringify(wanted);
  if (!ok) failures += 1;
  console.log((ok ? "PASS " : "FAIL ") + label + ": " + JSON.stringify(actual) + (ok ? "" : " (wanted " + JSON.stringify(wanted) + ")"));
};

const logger = { info() {}, warn() {}, error() {} };

try {
  const cli = new MnemonCli(config);
  if (!cli.commandFound) throw new Error("mnemon CLI not found (looked for: " + (config.cliPath || "auto-detect") + ")");

  expect("dataDir resolves inside workspace", resolveDataDir(config, workspace), join(workspace, ".mnemon"));
  expect("dataDir defaults to process cwd", resolveDataDir(config, undefined), join(process.cwd(), ".mnemon"));

  writeFileSync(join(memRoot, "global", "ws-slug.md"), "# WS\n\nContent.");
  writeFileSync(join(memRoot, "global", "metadata.jsonl"), meta("ws description"));

  const { sync } = createSync(config, cli, logger);
  expect("missing cwd is skipped", await sync(undefined), { skipped: true, reason: "no-workspace-cwd" });
  expect("add to workspace store", await sync(workspace), { imported: 1, updated: 0, skipped: 0, forgotten: 0, changed: true });
  expect("manifest lives under workspace dataDir", existsSync(join(workspace, ".mnemon", ".mnemon-bridge-manifest.json")), true);
  expect("idempotent", await sync(workspace), { imported: 0, updated: 0, skipped: 0, forgotten: 0, changed: false });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(failures === 0 ? "ALL PASS" : failures + " FAILURE(S)");
process.exit(failures === 0 ? 0 : 1);
```

- [ ] **Step 2: Run the test to verify it fails**

Run: node .dsh/bridge/scripts/workspace-scope.test.mjs (from the repo root)
Expected: the test crashes at module load with the ESM error about the missing named export createSync.

- [ ] **Step 3: Implement createSync, the probe gate, and the status fix**

In .dsh/bridge/lib/index.js (MnemonCli is already imported), add this helper after resolveConfig:

```js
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
      return runSync(config, workspaceCli, root);
    }
    return runSync(config, cli, workspaceRoot);
  });
  return { sync };
}
```

Then in apply(): delete the OLD inline block as a whole — the two lines at index.js:39-44 (let queue = Promise.resolve(); and the const enqueue = ... assignment) AND the const sync = ... assignment that follows them (index.js:61-67 in the current file) — and replace the sync assignment with:

```js
  const { sync } = createSync(config, cli, ctx.logger);
```

Gate the startup probe (the current cli.storeCreate probe at index.js:53-58) so it never runs under workspace scope:

```js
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
```

Fix the /mnemon-bridge status handler so dataDir reflects the session under workspace scope (the probe cli's dataDir would otherwise show the host process cwd, /home/ruanletian/.cc-switch/.mnemon). Replace the status branch with:

```js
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
```

The agent/session-start hook and the /mnemon-bridge sync command handler keep their existing code — createSync returns the same sync(workspaceRoot) signature.

- [ ] **Step 4: Run the test to verify it passes**

Run: node .dsh/bridge/scripts/workspace-scope.test.mjs
Expected: ALL PASS

- [ ] **Step 5: Commit**

```bash
cd ~/.cc-switch/skills/custom/memory-lifecycle
git add .dsh/bridge/lib/index.js .dsh/bridge/scripts/workspace-scope.test.mjs
git commit -m "feat(bridge): per-workspace dataDir resolution for workspace storageScope"
```

---

### Task 2: Workspace-filtered scan (global + current project only)

**Files:**
- Modify: .dsh/bridge/lib/scan.js
- Modify: .dsh/bridge/lib/reconcile.js
- Test: .dsh/bridge/scripts/workspace-scope.test.mjs (extend)

**Interfaces:**
- Consumes: scan(memoryDir) from lib/scan.js; runSync(config, cli, workspaceRoot) from lib/reconcile.js.
- Produces: projectSlugForRoot(workspaceRoot) → project slug string or undefined (walk up to a .git directory or file, then the shared slug algorithm); scanForWorkspace(memoryDir, workspaceRoot) → global memories plus projects/<slug> memories when that directory exists. runSync picks scanForWorkspace when config.storageScope === "workspace".

- [ ] **Step 1: Write the failing test additions**

Update the import line at the top of scripts/workspace-scope.test.mjs to:

```js
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MnemonCli, resolveDataDir } from "../lib/cli.js";
import { createSync } from "../lib/index.js";
import { projectSlugForRoot } from "../lib/scan.js";
```

Append this block inside the try block, after the "idempotent" expect:

```js
  // Workspace project fixtures: ws is a git repo; foreign-project memories must not leak in.
  const NUL = String.fromCharCode(0);
  mkdirSync(join(workspace, ".git"));
  const slug = projectSlugForRoot(workspace);
  const projA = join(memRoot, "projects", slug);
  const projB = join(memRoot, "projects", "some-other-project");
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  writeFileSync(join(projA, "mem-a.md"), "# A\n\nA body.");
  writeFileSync(join(projA, "metadata.jsonl"), JSON.stringify({ name: "mem-a", description: "workspace memory A", read_when: [], references: [] }) + "\n");
  writeFileSync(join(projB, "mem-b.md"), "# B\n\nB body.");
  writeFileSync(join(projB, "metadata.jsonl"), JSON.stringify({ name: "mem-b", description: "foreign memory B", read_when: [], references: [] }) + "\n");

  expect("subdir cwd resolves to repo-root slug", projectSlugForRoot(join(workspace, "sub", "deep")), slug);
  expect("no git root resolves to undefined", projectSlugForRoot(join(scratch, "plain")), undefined);

  expect("project memories imported", await sync(workspace), { imported: 1, updated: 0, skipped: 0, forgotten: 0, changed: true });
  const manifest = JSON.parse(readFileSync(join(workspace, ".mnemon", ".mnemon-bridge-manifest.json"), "utf8"));
  const keys = Object.keys(manifest.items).sort();
  expect("manifest keys are scoped and filtered", keys, [
    "global" + NUL + "ws-slug",
    "project:" + slug + NUL + "mem-a",
  ].sort());

  // A plain (non-git) cwd imports global memories only.
  const plain = join(scratch, "plain");
  mkdirSync(plain);
  const plainCli = new MnemonCli(config, plain);
  expect("non-git cwd imports global only", await createSync(config, plainCli, logger).sync(plain), { imported: 1, updated: 0, skipped: 0, forgotten: 0, changed: true });
```

Note: the "project memories imported" count is 1 because the global ws-slug memory was already imported and reconciled in Task 1 and is unchanged; mem-b must never appear.

- [ ] **Step 2: Run the test to verify it fails**

Run: node .dsh/bridge/scripts/workspace-scope.test.mjs
Expected: the test crashes at module load with the missing named export projectSlugForRoot (scan.js does not export it yet), so no counted assertion runs.

- [ ] **Step 3: Implement the filtered scan**

In .dsh/bridge/lib/scan.js: extend the node:path import to also pull in dirname and resolve (join is already imported), and extend the node:fs import with realpathSync and statSync. Then append:

```js
/** Walk up from root to the git root (a .git FILE counts — worktrees/submodules).
 * Then apply the shared slug algorithm (memory-lifecycle common.project_slug):
 * realpath -> lower -> [^a-z0-9] to - -> fold -+ -> strip leading/trailing -. */
export function projectSlugForRoot(root) {
  let dir = resolve(root);
  for (;;) {
    const git = join(dir, ".git");
    try {
      if (statSync(git).isDirectory() || statSync(git).isFile()) break;
    } catch {
      /* no .git entry here */
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  let real = dir;
  try {
    real = realpathSync(dir);
  } catch {
    /* keep the walked path */
  }
  return real.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
}

/** Global memories plus the current workspace's project memories (mirror policy). */
export function scanForWorkspace(memoryDir, workspaceRoot) {
  const memories = [];
  const root = expandHome(memoryDir);
  const globalDir = join(root, "global");
  if (existsSync(globalDir)) scanScope(globalDir, "global", memories);
  if (workspaceRoot === undefined || String(workspaceRoot).trim() === "") return memories;
  const slug = projectSlugForRoot(String(workspaceRoot));
  if (slug === undefined) return memories;
  const projectDir = join(root, "projects", slug);
  if (existsSync(projectDir)) scanScope(projectDir, "project:" + slug, memories);
  return memories;
}
```

In .dsh/bridge/lib/reconcile.js, change the scan import to:

```js
import { scan, scanForWorkspace } from "./scan.js";
```

and in runSync replace the line const store = scan(config.memoryDir); with:

```js
  const store = config.storageScope === "workspace" ? scanForWorkspace(config.memoryDir, workspaceRoot) : scan(config.memoryDir);
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: node .dsh/bridge/scripts/workspace-scope.test.mjs
Expected: ALL PASS

- [ ] **Step 5: Commit**

```bash
cd ~/.cc-switch/skills/custom/memory-lifecycle
git add .dsh/bridge/lib/scan.js .dsh/bridge/lib/reconcile.js .dsh/bridge/scripts/workspace-scope.test.mjs
git commit -m "feat(bridge): import only global + current-workspace project memories"
```

---

### Task 3: Per-workspace active-store pointer

**Files:**
- Modify: .dsh/bridge/lib/cli.js
- Modify: .dsh/bridge/lib/reconcile.js
- Test: .dsh/bridge/scripts/workspace-scope.test.mjs (extend)

**Interfaces:**
- Consumes: existing MnemonCli methods; the mnemon CLI stores the active pointer in <dataDir>/active (verified: mnemon store set exists; ~/.mnemon/active contains "memory-lifecycle" + newline; dsh-mnemon persistedStore reads exactly that file and falls back to "default").
- Produces: MnemonCli.storeActivate() → runs mnemon store set <store> against the instance dataDir; runSync calls it after storeCreate when config.storageScope === "workspace".

- [ ] **Step 1: Write the failing assertion**

In scripts/workspace-scope.test.mjs, right after the "add to workspace store" expect add:

```js
  expect("active pointer set in workspace dataDir", readFileSync(join(workspace, ".mnemon", "active"), "utf8").trim(), config.storeId);
```

- [ ] **Step 2: Run the test to verify it fails**

Run: node .dsh/bridge/scripts/workspace-scope.test.mjs
Expected: the test crashes with an uncaught ENOENT (readFileSync on workspace/.mnemon/active finds no file), exit code 1 — a crash, not a counted FAIL, is the expected red signal here.

- [ ] **Step 3: Implement activation**

In .dsh/bridge/lib/cli.js, add to the MnemonCli class after storeCreate:

```js
  async storeActivate() {
    return this.runText("store", ["set", this.store]);
  }
```

In .dsh/bridge/lib/reconcile.js, inside the try block of runSync, directly after await cli.storeCreate(cli.store); add:

```js
    if (config.storageScope === "workspace") await cli.storeActivate();
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: node .dsh/bridge/scripts/workspace-scope.test.mjs
Expected: ALL PASS

- [ ] **Step 5: Commit**

```bash
cd ~/.cc-switch/skills/custom/memory-lifecycle
git add .dsh/bridge/lib/cli.js .dsh/bridge/lib/reconcile.js .dsh/bridge/scripts/workspace-scope.test.mjs
git commit -m "feat(bridge): activate the bridge store in each workspace dataDir"
```

---

### Task 4: Documentation and full regression run

**Files:**
- Modify: .dsh/bridge/README.md

**Interfaces:** none (docs only).

- [ ] **Step 1: Document the workspace-scope behavior**

In .dsh/bridge/README.md, extend the Config table row for storageScope and add a section after the Test section:

```md
## Workspace scope (storageScope: workspace)

- dataDir is resolved per session: <session-cwd>/.mnemon (same rule as dsh-mnemon).
- Imports global memories plus the current workspace's project memories only; the project slug is derived by walking up to the git root and applying the shared slug algorithm.
- Sets the active store in each workspace dataDir on first sync.
- A session without a cwd skips the sync (logged, never crashes); the plugin-startup store probe is also skipped so no stray store appears at the host process cwd.
- Set storageScope: workspace in this plugin's cordis.patch.yml and set dsh-mnemon's storageScope: workspace + runtimeUserScope: global in ~/.dsh/settings.yaml (settings namespace mnemon) so recall and the bridge share the same stores.
```

- [ ] **Step 2: Run every bridge test**

Run:
```bash
cd ~/.cc-switch/skills/custom/memory-lifecycle/.dsh/bridge
node scripts/sync-test.mjs
node scripts/cli-nodiff.test.mjs
node scripts/draft-v2.test.mjs
node scripts/draft-fallback.test.mjs
node scripts/workspace-scope.test.mjs
```

Expected: each script prints its pass marker and exits 0.

- [ ] **Step 3: Commit**

```bash
cd ~/.cc-switch/skills/custom/memory-lifecycle
git add .dsh/bridge/README.md
git commit -m "docs(bridge): document workspace-scope behavior and deployment config"
```

---

### Task 5: Deploy config flip (bridge + dsh-mnemon)

**Files:**
- Modify: .dsh/bridge/cordis.patch.yml (this repo)
- Modify: ~/.dsh/settings.yaml (host config, outside the repo)

**Interfaces:** none (config only). Verified: settings.yaml is read at startup AND hot-watched by @deepseek-ai/dsh-settings-file, and each bundle's cordis.patch.yml is re-read at every dsh start (link: dep symlinked to .dsh/bridge), so a plain dsh web restart applies both edits — no Web UI path and no bundle rebuild needed. Do NOT restart yet — Task 7 restarts once, after the seed in Task 6.

- [ ] **Step 1: Flip the bridge to workspace scope**

In .dsh/bridge/cordis.patch.yml, change the one line storageScope: 'global' to storageScope: 'workspace'. Leave everything else unchanged.

- [ ] **Step 2: Flip dsh-mnemon via user settings**

In ~/.dsh/settings.yaml the existing mnemon: section currently contains only taskAgentModel. Add the two keys so it reads:

```yaml
mnemon:
  taskAgentModel:
    mode: fixed
    provider: mify
    model: xiaomi/mimo-x-flash-preview
  storageScope: workspace
  runtimeUserScope: global
```

(runtimeUserScope: global keeps USER.md in ~/.mnemon/runtime — spec D7; MEMORY.md follows each workspace store, which Task 6 seeds.)

- [ ] **Step 3: Verify the edits without PyYAML**

This host has no PyYAML module — use grep instead:

```bash
grep -n "storageScope: workspace" ~/.dsh/settings.yaml
grep -n "runtimeUserScope: global" ~/.dsh/settings.yaml
grep -n "storageScope: 'workspace'" ~/.cc-switch/skills/custom/memory-lifecycle/.dsh/bridge/cordis.patch.yml
```

Expected: all three greps print a matching line. Then re-open ~/.dsh/settings.yaml and visually confirm the mnemon: block is valid YAML (indent 2, keys at mnemon level).

- [ ] **Step 4: Commit the repo change**

```bash
cd ~/.cc-switch/skills/custom/memory-lifecycle
git add .dsh/bridge/cordis.patch.yml
git commit -m "config(bridge): default this deployment to workspace storageScope"
```

---

### Task 6: Curated runtime-memory seed for registered workspaces

**Files:**
- Create: /tmp/seed-mnemon-workspaces.mjs (scratch, not committed)

**Interfaces:** none (one-off, re-runnable migration — spec D4/D6). Source: ~/.mnemon/runtime/memories.json (runtime fact source; MEMORY.md/USER.md are generated projections). Target: <workspace-path>/.mnemon/runtime/memories.json for every entry in ~/.dsh/storages/workspace.json tables.workspaces. Only the curated allowlist of global memory-target entries (content sha256, spec D4) is written. The home workspace's file keeps its 2 user-target entries because its runtime dir doubles as the global user store (runtimeUserScope: global). Existing files are backed up (.bak-<timestamp>), never overwritten silently; already-correct files are skipped (idempotent, re-runnable for new workspaces per D6).

- [ ] **Step 1: Write the seed script**

Create /tmp/seed-mnemon-workspaces.mjs:

```js
// /tmp/seed-mnemon-workspaces.mjs — curated global runtime-memory seed for DSH workspaces.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Curated allowlist: content hashes of the global, cross-project memory-target entries
// (spec D4). Project-specific and historical entries are deliberately excluded.
const ALLOW = new Set([
  "d8801fb0236148177603dcfe8d09c26b72fd2d4947fa14f59fb432e76ed93c78", // network env / Nexus
  "848e203e1042dda52d3f9a0f22d54cf7a2cf4d4f9e0b7a040405b832e26e0ccd", // workflow-checkpoint distill order
  "e0cb5b0bfc066e19b3985990cebe8ab495fdf2c03f7a7976f16b0645a78417f8", // DSH run_code pitfalls
  "d61010bb2a56ea006032f1bdb9f72df5526fa53ae1445483529fb874d63b0fc5", // probation review prep
  "6481c9affedec161e1c8cc448d3029c6e1e8f31987fd4953099e7901a4e6e763", // English-only discipline
  "6b41dac22594056565f6cfb12b9c9fcbe2770d9304185a1a8305259f65039cc7", // checkpoint englishization wrap-up
  "a23b72bda5b191bb3028af2f095de80faf3c0d4792444e9fce6eeede71d2607e", // DSH skill loading two-sided setup
  "965a3a9f37814f1f22030897733d6812efc2ddb467475a2cd1c79ea4d9ccf008", // Feishu read channel
  "14199b69dfb96926fb1dcde938a23057bed07d19843b710820bc30a20449eb76", // doc convergence discipline
]);
const sha = (s) => createHash("sha256").update(s).digest("hex");

const home = process.env.HOME;
const registry = JSON.parse(readFileSync(join(home, ".dsh", "storages", "workspace.json"), "utf8"));
const src = join(home, ".mnemon", "runtime", "memories.json");
const source = JSON.parse(readFileSync(src, "utf8"));
const all = source.entries ?? [];
const userEntries = all.filter((e) => e.target === "user");
const globalEntries = all.filter((e) => e.target === "memory" && ALLOW.has(sha(e.content)));
if (globalEntries.length !== ALLOW.size) throw new Error("allowlist mismatch: matched " + globalEntries.length + " of " + ALLOW.size);

const homeRuntimeDir = join(home, ".mnemon", "runtime");
for (const w of Object.values(registry.tables.workspaces)) {
  const dir = join(w.path, ".mnemon", "runtime");
  const dst = join(dir, "memories.json");
  const isHome = resolve(dir) === resolve(homeRuntimeDir);
  const entries = isHome ? [...userEntries, ...globalEntries] : [...globalEntries];
  const body = JSON.stringify({ version: 1, entries }, null, 2) + "\n";
  if (existsSync(dst) && readFileSync(dst, "utf8") === body) {
    console.log("up-to-date: " + dst);
    continue;
  }
  if (existsSync(dst)) {
    const bak = dst + ".bak-" + Date.now();
    renameSync(dst, bak);
    console.log("backup: " + bak);
  } else {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(dst, body, "utf8");
  console.log((isHome ? "rewritten (home, user entries kept): " : "seeded: ") + dst);
}
console.log("done; allowlisted entries: " + globalEntries.length);
```

- [ ] **Step 2: Run the seed**

Run: node /tmp/seed-mnemon-workspaces.mjs
Expected: one seeded: line per non-home workspace (smoke_xnn, xnnl_lauda, xnnl_franklin); one rewritten (home, user entries kept) line for the home workspace (~/.mnemon/runtime/memories.json, with a .bak-<ts> backup printed). Re-running prints up-to-date for all four (idempotent).

- [ ] **Step 3: Verify the seed**

Write /tmp/check-seed.mjs and run it:

```js
// /tmp/check-seed.mjs — verify seeded runtime files.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const home = process.env.HOME;
const paths = [home, home + "/projects/tools/smoke_xnn", home + "/projects/workspace/vendor/xring/ai/xnnl", home + "/projects/workspace_f/vendor/xring/ai/xnnl"];
for (const p of paths) {
  const f = p + "/.mnemon/runtime/memories.json";
  if (!existsSync(f)) { console.log("MISSING " + f); continue; }
  const e = JSON.parse(readFileSync(f, "utf8")).entries;
  const users = e.filter((x) => x.target === "user").length;
  console.log(f + " -> " + e.length + " entries (user=" + users + ")");
}
console.log("~/.mnemon/runtime backups: ");
const { readdirSync } = await import("node:fs");
for (const n of readdirSync(join(home, ".mnemon", "runtime"))) if (n.startsWith("memories.json.bak-")) console.log("  " + n);
```

Run: node /tmp/check-seed.mjs
Expected: home file reports 11 entries (user=2); each other workspace reports 9 entries (user=0); at least one .bak- file listed under ~/.mnemon/runtime/.

- [ ] **Step 4: Remove the scratch scripts**

Run: rm /tmp/seed-mnemon-workspaces.mjs /tmp/check-seed.mjs

---


### Task 6b: Central per-workspace stores via symlink (user decision 2026-09-09, spec D10)

**Files:**
- Create: .dsh/bridge/lib/store-link.js
- Modify: .dsh/bridge/lib/index.js
- Test: .dsh/bridge/scripts/workspace-scope.test.mjs (extend)

**Interfaces:**
- Consumes: projectSlugForRoot(workspaceRoot) from .dsh/bridge/lib/scan.js (Task 2); MnemonCli(config, root) from lib/cli.js; the createSync workspace branch from Task 1.
- Produces: ensureStoreLink(config, root, home = homedir()) → boolean (true when the store was created/migrated/rewired, false when already wired or not applicable); ensureGitExclude(root) → boolean (true when the `.mnemon` line was appended to .git/info/exclude). New bridge config key centralRoot (default "~/.cc-switch/mnemon"). createSync wires both fail-open (a failure logs a warning and sync still proceeds against the in-tree dir).

- [ ] **Step 1: Write the failing test additions**

FIRST: add `centralRoot: join(scratch, "mnemon-central"),` to the MAIN config object near the top of scripts/workspace-scope.test.mjs (right after the storageScope line) — every createSync call in the file then uses this scratch central root, so no in-test sync ever touches the production default ~/.cc-switch/mnemon. Then update the node:fs import to add lstatSync and realpathSync; add execSync from node:child_process; add the new import line:

```js
import { ensureGitExclude, ensureStoreLink } from "../lib/store-link.js";
```

Append this block inside the try block, immediately AFTER the Task 2 block (i.e. after the "non-git cwd imports global only" expect, at the end of the Task 2 additions). Ordering note: once Task 6b Step 3 wiring is live, the Task 2 sync at the "project memories imported" expect ALREADY wires workspace (Case C migration + exclude append), because .git and slug exist by then. The block therefore asserts the idempotent path for workspace and uses a fresh workspace2 fixture for the first-wiring migration path. The block uses plain config directly (the main config object now carries centralRoot):

```js
  // Task 6b: central-store symlink wiring.
  const centralRoot = config.centralRoot;
  const fakeHome = join(scratch, "fakehome");
  expect("home workspace is not wired", ensureStoreLink(config, fakeHome, fakeHome), false);
  expect("no git root is not wired", ensureStoreLink(config, join(scratch, "plain"), fakeHome), false);
  // workspace was already wired by the Task 2 sync (createSync wiring): idempotent path.
  expect("already-wired workspace is idempotent", ensureStoreLink(config, workspace, fakeHome), false);
  expect("wired symlink points at central target", realpathSync(join(workspace, ".mnemon")), join(centralRoot, "workspaces", slug));
  expect("store readable through the link", existsSync(join(workspace, ".mnemon", ".mnemon-bridge-manifest.json")), true);
  expect("exclude already present is idempotent", ensureGitExclude(workspace), false);
  // Fresh fixture exercises the first-wiring migration (Case C).
  const workspace2 = join(scratch, "ws2");
  mkdirSync(workspace2, { recursive: true });
  mkdirSync(join(workspace2, ".git"));
  execSync("git init -q", { cwd: workspace2 });
  mkdirSync(join(workspace2, ".mnemon", "runtime"), { recursive: true });
  writeFileSync(join(workspace2, ".mnemon", "runtime", "marker.txt"), "seeded");
  const slug2 = projectSlugForRoot(workspace2);
  expect("first wiring migrates and links", ensureStoreLink(config, workspace2, fakeHome), true);
  expect("migrated content moved to central", existsSync(join(centralRoot, "workspaces", slug2, "runtime", "marker.txt")), true);
  expect("migrated content visible through link", existsSync(join(workspace2, ".mnemon", "runtime", "marker.txt")), true);
  expect("marker content preserved", readFileSync(join(workspace2, ".mnemon", "runtime", "marker.txt"), "utf8").trim(), "seeded");
  expect("git exclude added once", ensureGitExclude(workspace2), true);
  expect("git exclude idempotent", ensureGitExclude(workspace2), false);
  const excludeText = readFileSync(join(workspace2, ".git", "info", "exclude"), "utf8");
  expect("exclude contains .mnemon line", excludeText.split("\n").some((line) => line.trim() === ".mnemon"), true);
  expect("git status is clean for .mnemon", String(execSync("git status --porcelain", { cwd: workspace2 })).includes(".mnemon"), false);
```

- [ ] **Step 2: Run the test to verify it fails**

Run: node .dsh/bridge/scripts/workspace-scope.test.mjs
Expected: the test crashes at module load with the missing named exports ensureStoreLink / ensureGitExclude.

- [ ] **Step 3: Implement store-link.js and wire createSync**

Create .dsh/bridge/lib/store-link.js:

```js
// store-link.js — central-store layout for workspace scope: <cwd>/.mnemon is a
// symlink to <centralRoot>/workspaces/<slug>, keeping stores outside git trees
// and identifiable by project slug (spec D8/D10).
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { projectSlugForRoot } from "./scan.js";

function expandHomePath(path) {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function gitRootFor(root) {
  let dir = resolve(root);
  for (;;) {
    const git = join(dir, ".git");
    try {
      if (statSync(git).isDirectory() || statSync(git).isFile()) return dir;
    } catch {
      /* no .git entry here */
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function dirEmpty(path) {
  return readdirSync(path).length === 0;
}

/** Ensure <root>/.mnemon is a symlink to <centralRoot>/workspaces/<slug>.
 * Home workspace and git-less roots are not wired. Returns true when the
 * store was created, migrated, or rewired; false when already wired. */
export function ensureStoreLink(config, root, home = homedir()) {
  if (config.storageScope !== "workspace") return false;
  if (resolve(root) === resolve(home)) return false;
  const slug = projectSlugForRoot(root);
  if (slug === undefined) return false;
  const link = resolve(root, ".mnemon");
  const target = join(expandHomePath(config.centralRoot || "~/.cc-switch/mnemon"), "workspaces", slug);
  mkdirSync(target, { recursive: true });
  let st;
  try {
    st = lstatSync(link);
  } catch {
    st = undefined;
  }
  if (st === undefined) {
    symlinkSync(target, link, "dir");
    return true;
  }
  if (st.isSymbolicLink()) {
    try {
      if (realpathSync(link) === realpathSync(target)) return false;
    } catch {
      /* dangling link: rewire below */
    }
    rmSync(link, { force: true });
    symlinkSync(target, link, "dir");
    return true;
  }
  if (st.isDirectory()) {
    if (dirEmpty(link)) {
      rmSync(link, { recursive: true, force: true });
      symlinkSync(target, link, "dir");
      return true;
    }
    if (dirEmpty(target)) {
      for (const entry of readdirSync(link)) {
        renameSync(join(link, entry), join(target, entry));
      }
      rmSync(link, { recursive: true, force: true });
      symlinkSync(target, link, "dir");
      return true;
    }
    throw new Error("mnemon-lifecycle-bridge: both " + link + " and " + target + " hold store data; resolve manually");
  }
  throw new Error("mnemon-lifecycle-bridge: unexpected .mnemon entry type at " + link);
}

/** Append `.mnemon` (no trailing slash — matches both a dir and a symlink) to
 * the repo .git/info/exclude once. Local git metadata only; never committed. */
export function ensureGitExclude(root) {
  const gitRoot = gitRootFor(root);
  if (gitRoot === undefined) return false;
  const exclude = join(gitRoot, ".git", "info", "exclude");
  mkdirSync(dirname(exclude), { recursive: true });
  const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (current.split(/\r?\n/).some((line) => line.trim() === ".mnemon")) return false;
  appendFileSync(exclude, (current.endsWith("\n") ? "" : "\n") + ".mnemon\n", "utf8");
  return true;
}
```

In .dsh/bridge/lib/index.js: import both functions at the top; add centralRoot: "~/.cc-switch/mnemon" to DEFAULTS and a resolveConfig guard — keep the raw value only when it is a non-empty string AND starts with "~" or is an absolute path; a relative path must be resolved against homedir() (join(homedir(), value)) so it can never fragment stores against the bridge process cwd; otherwise use the default. Then in createSync's workspace branch, after the workspaceCli commandFound check and before runSync, add fail-open wiring:

```js
      try {
        const relinked = ensureStoreLink(config, root);
        if (relinked) logger.info("mnemon-lifecycle-bridge: workspace store wired to central root (" + workspaceCli.dataDir + ")");
        if (ensureGitExclude(root)) logger.info("mnemon-lifecycle-bridge: added .mnemon to .git/info/exclude of the workspace repo");
      } catch (error) {
        logger.warn("mnemon-lifecycle-bridge: store-link setup failed (sync proceeds against the in-tree dir): " + String(error?.message || error));
      }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: node .dsh/bridge/scripts/workspace-scope.test.mjs
Expected: ALL PASS (prior assertions plus the new ones).

- [ ] **Step 5: Commit**

```bash
cd ~/.cc-switch/skills/custom/memory-lifecycle
git add .dsh/bridge/lib/store-link.js .dsh/bridge/lib/index.js .dsh/bridge/scripts/workspace-scope.test.mjs
git commit -m "feat(bridge): central per-workspace stores via symlink"
```

---
### Task 7: Restart, end-to-end verification, checkpoint close

**Files:** none (verification only).

- [ ] **Step 1: Restart dsh web (user gate)**

Ask the user to restart the dsh web profile process (the running GUI at http://127.0.0.1:3080 is served by it; settings and bundle patches load at startup). The current conversation reconnects after the restart. Do not start a replacement server.

- [ ] **Step 2: Verify in this session (cwd /home/ruanletian)**

Cold-start note: a recall issued before the first bridge sync of a brand-new workspace may search the empty "default" store (active pointer missing). Always run /mnemon-bridge sync before the first recall in a fresh workspace.

1. Run /mnemon-bridge status — expect dataDir: /home/ruanletian/.mnemon (session-resolved after the Task 1 status fix) and store: memory-lifecycle.
2. Run /mnemon-bridge sync — the home store's manifest currently tracks 93 items (33 global + 60 project). The filtered scan now covers only the 33 global memories, so the FIRST sync soft-deletes the 60 project insights from the home store (expected result: forgotten approx 60, imported/updated 0 unless a global memory changed since the last sync, changed: true). If the automatic session-start sync already ran first, the manual sync returns changed: false — both are correct. This pruning is by design (spec D5); all content remains re-importable from the memory-lifecycle SSOT.
3. Run mnemon_recall for a global fact, e.g. query "DSH run_code tool pitfalls" — expect a hit (global memory dsh-run-code-pitfalls).
4. Run mnemon_recall for an xnnl-only fact, e.g. query "xnnl-perftrace-collection" — expect NO xnnl project memory in the results.
5. Runtime check: ~/.mnemon/runtime/memories.json now holds 2 user + 9 allowlisted entries (Task 6); MEMORY.md regenerates from it, so this session's runtime context shows only global entries — an xnnl-only runtime fact is absent.

- [ ] **Step 3: Verify in a project session**

Open a session in the xnnl_franklin workspace (/home/ruanletian/projects/workspace_f/vendor/xring/ai/xnnl):
1. Run /mnemon-bridge sync — the bridge first migrates the seeded in-tree store (Case C): it moves <cwd>/.mnemon into ~/.cc-switch/mnemon/workspaces/home-ruanletian-projects-workspace-f-vendor-xring-ai-xnnl, replaces it with a symlink, and appends .mnemon to <repo>/.git/info/exclude (log lines visible). Then it imports the 33 global memories plus the project memories xnnl-f3-llm-testcases, xnnl-f3-local-sim-env, xnnl-perftrace-collection (imported approx 36 on a fresh store).
2. Verify the layout: ls -la <cwd>/.mnemon shows a symlink; readlink <cwd>/.mnemon resolves into ~/.cc-switch/mnemon/workspaces/<slug>; ls that central dir shows data/, active, .mnemon-bridge-manifest.json, runtime/; git status in the repo shows no .mnemon entry.
3. Run mnemon_recall for "xnnl-perftrace-collection" or "pipeline bubbles" — expect a hit (served through the symlinked dataDir).
4. Run mnemon_recall for a mac-analyzer fact, e.g. "safetensor-to-onnx-workflow" — expect NO mac-analyzer memory.

Repeat steps 1-2 in smoke_xnn (/home/ruanletian/projects/tools/smoke_xnn, central slug home-ruanletian-projects-tools-smoke-xnn) and xnnl_lauda (/home/ruanletian/projects/workspace/vendor/xring/ai/xnnl, central slug home-ruanletian-projects-workspace-vendor-xring-ai-xnnl) — each migrates its own seeded dir; recall in smoke_xnn expects global only.

- [ ] **Step 4: Record evidence and close the checkpoint**

Update the workflow checkpoint .md (task 20260908-130346): write an ## Evidence: initial block at the end (English; theme tooling or architecture; file:/command: evidence with real output), run distill --yes (dry-run first), then archive-stream the initial stream and close per the workflow-checkpoint skill.

---

## Rollback

~/.mnemon is the HOME workspace's store after the switch; its memory-space store was pruned to global-only on the first home sync (60 project insights soft-deleted there by design), and its runtime file was rewritten to the curated allowlist + user entries (backup kept as memories.json.bak-<ts> under ~/.mnemon/runtime/). To revert:

1. Remove storageScope and runtimeUserScope from the mnemon: section of ~/.dsh/settings.yaml.
2. Revert the bridge commits (git revert, newest first: Task 6b commit, 623aa87, 758b45d, 24693da, e907b3d, 81af7f7) so cordis.patch.yml returns to storageScope: 'global', the README documentation is removed with the code it documents, and the bridge returns to its pre-change state.
3. Restart dsh web.
4. Run /mnemon-bridge sync in global mode — it re-imports the full global+projects set from the SSOT into ~/.mnemon (the pruned project insights return).
5. Restore the runtime file from the backup if the full 14-entry MEMORY.md is wanted again: cp ~/.mnemon/runtime/memories.json.bak-<ts> ~/.mnemon/runtime/memories.json.
6. Restore in-tree stores if wanted: for each workspace, delete the .mnemon symlink and move ~/.cc-switch/mnemon/workspaces/<slug> back to <cwd>/.mnemon; optionally remove the .mnemon line from each repo's .git/info/exclude.

Workspace stores created meanwhile are orphaned but not deleted.
