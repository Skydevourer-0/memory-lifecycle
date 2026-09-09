# mnemon-lifecycle-bridge

Deterministic host plugin that syncs **memory-lifecycle** markdown memories (`~/.cc-switch/memory/`)
into **dsh-mnemon** memory-spaces (mnemon-native SQLite) so mnemon's graph recall can surface them.

- **One-way, SSOT-safe**: reads memory-lifecycle `.md` + `metadata.jsonl`, never writes back.
- **No LLM, no assist**: drives the native `mnemon` CLI directly (`import`/`forget`/`store`).
- **Deterministic atomicization**: insight `content` = the memory's `description` (already a condensed summary); optional `##`-section splitting.
- **Reconcile by content-hash**: `slug -> insight id` map (from `import` results) persisted in a manifest; delete → `forget`; change → `forget` old id + re-import (`mnemon import` always adds a new insight, never replaces).

## Install

This bridge is part of the **memory-lifecycle** repository (`.dsh/bridge/`); it
is distributed with that repo, not as a standalone package. Install into the
**web profile** — that is where `dsh-mnemon` (recall/writeback) runs; the
desktop profile has no mnemon stack, so a bridge installed there syncs into a
store nothing reads.

Prerequisites (the installer checks these, failing loudly rather than silently):
- the `mnemon` CLI must be on PATH;
- `dsh-mnemon` must already be installed in the target profile.

```sh
# after cloning the memory-lifecycle repo
dsh plugin --profile web add link:<repo>/.dsh/bridge
```

Equivalently, from the repo root:

```sh
python scripts/install.py --dsh [--profile web]   # installs hook + bridge
```

Then restart the profile. The plugin registers `/mnemon-bridge sync` and `/mnemon-bridge status`.

**Active-store pointer**: dsh-mnemon reads the active store from
`~/.mnemon/active` (falls back to `default`). Under storageScope: workspace
the bridge sets the active pointer automatically in each workspace dataDir
(Task 3); the manual command remains relevant only for global-scope
deployments:

```sh
mnemon store set memory-lifecycle
```

## Config (cordis.patch.yml)

| key | default | notes |
|---|---|---|
| `memoryDir` | `~/.cc-switch/memory` | memory-lifecycle store root |
| `storeId` | `memory-lifecycle` | dedicated mnemon store |
| `contentMode` | `description` | `description` \| `sections` |
| `dataDir` | `""` | mnemon dataDir override (`storageScope=custom` + path) |
| `storageScope` | `global` | `global` \| `workspace` \| `custom` (same rules as dsh-mnemon; see Workspace scope below) |
| `centralRoot` | `~/.cc-switch/mnemon` | central store root for workspace scope (symlink targets) |
| `cliPath` | `""` | auto-detect; set to absolute path if needed |

`dataDir` must match dsh-mnemon's effective dataDir (default global = `~/.mnemon`), otherwise the bridge writes to a store mnemon's recall won't see.

## Test (self-closed-loop, no DSH restart)

```sh
node scripts/sync-test.mjs
```

Runs add → idempotent → change → delete against a scratch store.

## Workspace scope (storageScope: workspace)

- dataDir is resolved per session: <session-cwd>/.mnemon (same rule as dsh-mnemon).
- Real store data lives centrally at <centralRoot>/workspaces/<project-slug>; <cwd>/.mnemon is a symlink into it, and the bridge appends a .mnemon line (no trailing slash) to the repo .git/info/exclude so git status stays clean. The home workspace (cwd == $HOME, no git) keeps ~/.mnemon as a real dir; git-less roots keep an in-tree real dir.
- Imports global memories plus the current workspace's project memories only; the project slug is derived by walking up to the git root and applying the shared slug algorithm.
- Sets the active store in each workspace dataDir on first sync.
- A session without a cwd skips the sync (logged, never crashes); the plugin-startup store probe is also skipped so no stray store appears at the host process cwd.
- Set storageScope: workspace in this plugin's cordis.patch.yml and set dsh-mnemon's storageScope: workspace + runtimeUserScope: global in ~/.dsh/settings.yaml (settings namespace mnemon) so recall and the bridge share the same stores.
