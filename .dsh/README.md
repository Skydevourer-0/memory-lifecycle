DSH adaptation layer. This directory holds the dsh-side bundles for the
memory-lifecycle skill: a session-start hook and the mnemon sync bridge.

## hook bundle (memory-lifecycle-dsh)

Uses the DSH native Cordis extension points `agent/created` and `tools/result` to
do what the Claude Code / Codex SessionStart and PostToolUse hooks do:

- `agent/created` runs `memory-sync.py session-start` and injects the project
  HOTLIST as context, skipping subagent children and any session whose history
  already ends with an identical copy.
- `tools/post-execute` collects the memory files a completed `write`, `edit`, or
  `apply_patch` call touched — `apply_patch` is parsed from its patch text, so
  `*** Delete File:` and `*** Move to:` reconcile the way the hook does — runs
  `memory-sync.py sync-and-hint`, then transports the script's own
  `hookSpecificOutput.additionalContext` into that call's `additionalContexts`.
  Claude Code's native auto-memory files (`~/.claude/projects/<slug>/memory/*.md`)
  pass the spawn filter too, so the one-way ingest runs on this host as well.
  One spawn per memory-touching call, serialized by the script's cross-process
  lock; the hint text lives only in memory-sync.py, never in this plugin.

No hook-config bridge is involved, and scripts/memory-sync.py keeps its own
contract — the only concession is that `_parse_hook_files` also accepts DSH's
`tool_input.input` key beside Codex's `tool_input.command`.

## bridge bundle (mnemon-lifecycle-bridge, under bridge/)

One-way importer that syncs memory-lifecycle markdown memories into the
dsh-mnemon Memory Space via the native mnemon CLI (no LLM, no assist). The
mnemon CLI must be on PATH, and dsh-mnemon must already be installed in the
target profile. See bridge/README.md for the field mapping and CLI contracts.

## Install (replace <repo> with this repository's clone path)

  dsh plugin --profile web add link:<repo>/.dsh          # hook bundle
  dsh plugin --profile web add link:<repo>/.dsh/bridge   # mnemon sync bridge
