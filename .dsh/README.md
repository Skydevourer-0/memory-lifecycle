DSH adaptation layer. This directory holds the dsh-side bundles for the
memory-lifecycle skill: a session-start hook and the mnemon sync bridge.

## hook bundle (memory-lifecycle-dsh)

Uses the DSH native Cordis extension point agent/created (the 0.1.6+ replacement
for the retired agent/session-start) to do what the
Claude Code / Codex SessionStart hook does: run memory-sync.py session-start on
session start and inject the project HOTLIST as context.

Does NOT use a hook bridge and does NOT change scripts/memory-sync.py.

## bridge bundle (mnemon-lifecycle-bridge, under bridge/)

One-way importer that syncs memory-lifecycle markdown memories into the
dsh-mnemon Memory Space via the native mnemon CLI (no LLM, no assist). The
mnemon CLI must be on PATH, and dsh-mnemon must already be installed in the
target profile. See bridge/README.md for the field mapping and CLI contracts.

## Install (replace <repo> with this repository's clone path)

  dsh plugin --profile web add link:<repo>/.dsh          # hook bundle
  dsh plugin --profile web add link:<repo>/.dsh/bridge   # mnemon sync bridge
