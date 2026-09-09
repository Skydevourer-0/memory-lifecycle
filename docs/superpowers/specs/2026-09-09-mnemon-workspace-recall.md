# Mnemon Workspace-Scoped Recall — Spec

Status: Approved by the user on 2026-09-09 (option A of three compared). Revised 2026-09-09 after adversarial review round 1 (verdict needs_revision, findings F1-F11) — this revision addresses all of them.

## Problem

mnemon recall is global today. One mnemon-native store (`memory-lifecycle` under
`~/.mnemon`) holds every memory-lifecycle memory — global scope plus all project
scopes — imported by the mnemon-lifecycle-bridge. `mnemon_recall` therefore searches
across projects and surfaces other projects' memories in any session.

## Goal / Requirements

- R1: mnemon recall is project/workspace-scoped like memory-lifecycle: a session
  rooted in project X recalls only X's memories plus global memories, never another
  project's.
- R2: Global memories remain recallable in every workspace session.
- R3: No modification of DSH core or dsh-mnemon packages (config only).
- R4: memory-lifecycle stays the single source of truth; the bridge stays one-way,
  no-LLM, deterministic.
- R5: No-cwd session behavior: (a) memory-space recall in a session without a
  workspace cwd raises a tool-level error under workspace scope (dsh-mnemon
  `forAgent` throws "the current DSH session has no workspace for Mnemon",
  index.js:6030) — the session survives and there is NO global fallback; (b) the
  bridge must skip its sync when the session cwd is absent and log a warning
  (new bridge gap 5, delivered by the plan).

## Decision: Option A — per-workspace store

- dsh-mnemon and the bridge both switch to `storageScope: workspace`.
- dsh-mnemon then routes every agent turn's recall to `<session-cwd>/.mnemon` (one
  store per workspace), which delivers R1 by construction.
- The bridge imports `global/` plus `projects/<current-workspace-slug>/` into each
  workspace store, mirroring global memories everywhere (R2).
- A one-time curated seed migrates global runtime-memory entries (D4); `~/.mnemon`
  becomes the home workspace's store after the switch, pruned to global-only on the
  first home sync, and is never deleted (D5).

Rejected alternatives:
- B (keep one store, filter inside retrieval): post-hoc top-N filtering after a
  global search under-recalls; rejected as fallback.
- C (two-tier status quo: memory-lifecycle owns project-scoped recall via
  HOTLIST/INDEX, mnemon stays a cross-project archive): zero cost but leaves the
  user's complaint unresolved.

## How DSH injects scope (investigated and re-verified 2026-09-09, dsh-mnemon lib/index.js)

- Agent turns: `agentMemoryScope()` (src/agent-memory-turn.ts, line 7891) reads
  `agent.session.header.cwd` and sets `scope.workspaceId = resolve(cwd)`
  automatically. No explicit tool parameter is needed.
- Routing: `MnemonRuntime.forAgent()` (line 6021) returns the current graph only when
  `storageScope !== "workspace"`; otherwise it creates/uses a per-workspace graph
  keyed by `resolve(cwd)` whose runner dataDir is `<cwd>/.mnemon` (createRunner,
  line 2893). `mnemon_recall` pins that graph (`requirePinnedView: true`, line 10237),
  and `recallAuthority` (7696-7709) serves the workspace graph's service — even the
  authority-less fallback `serviceFor` (7743-7745) routes through `forAgent`, so there
  is NO fallback to the global store. Global memories must therefore be mirrored (R2).
- `forAgent()` throws when a session has no cwd under workspace scope (6030).
- Config: `storageScope` and `runtimeUserScope` are mutable user-settings fields
  (MUTABLE_FIELDS, lines 9940-9941); the settings service registers the `mnemon`
  namespace with `applies: "live"` (10977) and persists to `<harness-home>/settings.yaml`
  via the dsh-settings-file provider. The deployment sets both fields explicitly (D7).
- Runtime memory: `RuntimeMemoryController` (1515-1523) puts MEMORY.md under
  `<graph-dataDir>/runtime` and reads USER.md from a global runner when
  `runtimeUserScope: global` (5863) — i.e. USER.md stays in `~/.mnemon/runtime` only
  if that setting is set; its default is `"storage"` (index.js:179), which would move
  USER.md per-workspace. `memories.json` is the runtime fact source (1516; 1518 is USER.md).

## Bridge gaps to close (mnemon-lifecycle-bridge, .dsh/bridge)

1. `MnemonCli` resolves `dataDir` once at construction with the host-process cwd;
   `apply()` builds one `cli` (index.js:46) and `runSync` never uses its
   `workspaceRoot` parameter in its body (reconcile.js). Under workspace scope every
   sync would write into one host-cwd `.mnemon`.
2. `scan()` imports ALL scopes (global + every project) into every store
   (scan.js:48-61); no per-workspace filtering exists.
3. The active-store pointer must exist in each workspace dataDir: `persistedStore`
   falls back to the store named `"default"` when `<dataDir>/active` is missing
   (index.js:2897-2903). The bridge only ever calls `store create` (cli.js:207-214),
   never `store set`; whether `store create` auto-activates is unverified, so the
   plan must ensure the pointer exists (use `store set` if create does not suffice).
4. The plugin-startup probe (`storeCreate`) is unconditional (index.js:53-58); under
   workspace scope it creates a stray store at the host process cwd on every boot.
5. The bridge does not skip sync when the session cwd is absent: the session-start
   hook passes `workspaceRoot=undefined` straight into `sync()` (index.js:72) and
   `resolveDataDir` falls back to `process.cwd()` (cli.js:127).

## Design decisions

- D1: The workspace unit is the exact session cwd (matches dsh-mnemon's dataDir).
  Acknowledged consequence: two sessions in different subdirectories of the same git
  repo get two different stores, runtime-memory writes fragment per subdirectory, and
  project memories are mirrored once per distinct cwd. Accepted because it follows
  dsh-mnemon's routing exactly — changing the unit to the git root would require
  dsh-mnemon modifications forbidden by R3 — and in practice the DSH workspaces
  registry keeps one cwd per workspace. D10 supersedes the fragmentation
  consequence for git-backed workspaces: every subdirectory of one repo
  resolves to the same project slug and therefore to the SAME central store
  (the symlinks all point at <centralRoot>/workspaces/<slug>).
- D2: Project lookup walks up from the cwd to the git root (a `.git` file counts —
  worktrees/submodules), then applies the shared slug algorithm:
  `realpath -> lower -> [^a-z0-9] to - -> fold -+ -> strip leading/trailing -`
  (same as memory-lifecycle `common.project_slug`, shared spec with
  workflow-checkpoint). No git root found means global-only import.
- D3: Global memories are mirrored into every workspace store (R2). Staleness window:
  a global memory edited later propagates to each workspace store only at that
  workspace's next bridge sync (session start or `/mnemon-bridge sync`, the refresh
  mechanism).
- D4: Runtime-memory seed is NOT wholesale. It writes only a curated allowlist of
  9 global, cross-project memory-target entries (identified by content sha256 in the
  plan) into each registered workspace's `runtime/`. The 3 project-specific entries
  (xnnl, smoke_xnn, softwaremini) are seeded nowhere; the 2 user-target entries stay
  global via `runtimeUserScope: global` (D7). The home workspace's runtime file
  additionally retains its 2 user-target entries, because its runtime dir doubles as
  the global user store; an existing file is backed up before the rewrite, never
  silently overwritten. Global entries appearing in every workspace are R2 behavior,
  not a leak; project entries never cross workspace boundaries.
- D5: `~/.mnemon` is the HOME workspace's store after the switch (the home session
  cwd is /home/ruanletian), not a frozen archive. Its memory-space store is pruned to
  global-only on the first home sync: the ~60 project insights are soft-deleted there
  by design (every memory remains re-importable from the memory-lifecycle SSOT), and
  its runtime file is rewritten to the curated allowlist plus the 2 user entries.
- D6: New workspaces created after the migration are not seeded automatically; the
  seed script is re-runnable and must be re-run for them. Accepted explicitly.
- D7: Set `mnemon.runtimeUserScope: global` in `~/.dsh/settings.yaml` alongside
  `storageScope: workspace`. Without it USER.md becomes per-workspace (default
  `"storage"`) and the existing `~/.mnemon/runtime/USER.md` is orphaned.
- D8: Store location & git hygiene (revised after user decision 2026-09-09).
  dsh-mnemon hardcodes the workspace dataDir to `<cwd>/.mnemon` (createRunner,
  line 2893) and never realpaths it (realpathSync appears only at 9083/9093/9167
  for package/CLI detection), so the physical backend can be relocated with a
  symlink. Per D10 the real store lives centrally; the bridge creates
  `<cwd>/.mnemon` as a symlink and appends `.mnemon` (no trailing slash — that
  pattern matches both a directory and a symlink) to each workspace repo's
  `.git/info/exclude` (local git metadata, never committed; shared trees
  untouched). Verified 2026-09-09 by experiment: recursive `mkdirSync` on a
  symlink-to-directory is a no-op; all fs writes follow the symlink; a
  `.git/info/exclude` line `.mnemon` clears `git status`. Repo deletion no
  longer destroys stores (they are central); deleting the central root destroys
  every workspace store — back up `~/.cc-switch/mnemon`.
- D9: Concurrency: the bridge's cross-process lock (lock.js) and the runtime
  `.memories.lock` are per dataDir; after the bridge fixes, lock/manifest/
  active-pointer all follow the per-workspace dataDir, so two sessions of one
  workspace serialize safely.
- D10: Central store layout (user decision 2026-09-09, replaces the in-tree
  default). Real data lives at `<centralRoot>/workspaces/<project-slug>` (default
  centralRoot `~/.cc-switch/mnemon`, a new bridge config key), identifiable by the
  shared slug algorithm. Home workspace (cwd == $HOME, no git) keeps `~/.mnemon`
  as the real dir; workspaces without a git root keep an in-tree real dir (no git,
  no pollution). Migration of the already-seeded real dirs (Task 6) happens
  automatically on the first post-deploy sync: the bridge moves the contents into
  the central dir and creates the symlink (Case C). A dangling or mispointing
  symlink is repaired; a real dir colliding with a non-empty central dir raises a
  clear error and the sync fails open (warns, still writes through the in-tree dir).

## Non-goals

- No dsh-mnemon / DSH core source patches.
- No UI code changes. The Web Mnemon tab's behavior change is intended scoping: it
  resolves to the selected workspace's graph (`route()`, index.js:6040-6056); with
  nothing selected it falls back to a graph whose dataDir is the host process cwd
  (2893). A workspace first visited via the Web tab before any bridge sync has no
  store and no active pointer, so `persistedStore` falls back to `"default"` (empty
  store); populate it by starting a session there (bridge session-start sync) or by
  visiting the tab after a session start.
- No automatic per-workspace pruning of runtime-memory entries beyond the curated
  allowlist.
- No automatic first-visit seeding for workspaces created after migration (D6).
- The Mnemon Documents feature becomes workspace-scoped by this change with no
  migration or seed: existing managed documents under ~/.mnemon/documents surface
  only in home sessions, and workspace documents/ stores start empty. Accepted
  as R1-consistent; a later doc-mirror/seed is a separate piece of work.

## Rollback

Reverting `storageScope` to global restores in-session recall of `~/.mnemon`, whose
memory-space store was pruned to global-only by the switch; the project insights were
soft-deleted there, so after the revert run `/mnemon-bridge sync` in global mode to
re-import the full set from the SSOT. The runtime file can be restored from its
memories.json.bak-<ts> backup. Workspace stores created meanwhile are orphaned but
not deleted.

## Verification criteria

- In a `/home/ruanletian` session: `mnemon_recall` returns a global memory-space
  memory; an xnnl-only memory-space memory is absent. This criterion is scoped to
  `mnemon_recall` results; runtime MEMORY.md there contains only the curated global
  allowlist.
- In the xnnl_franklin workspace session: an xnnl memory is present; a mac-analyzer
  memory is absent.
- All bridge test scripts pass.
- `/mnemon-bridge status` shows a per-session dataDir after the restart.
- Seed check: every seeded workspace `runtime/memories.json` contains only
  allowlisted entries; project-specific entries are absent from every seeded
  workspace.
- Store layout check: in each git-backed workspace, `<cwd>/.mnemon` is a symlink
  into `~/.cc-switch/mnemon/workspaces/<slug>` (readlink resolves), `git status`
  shows no `.mnemon` entry, and the central dir holds data/, active, manifest, and
  runtime/.
