// reconcile.js — three-way diff + sync orchestration against the native CLI.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scan, scanForWorkspace } from "./scan.js";
import { compositeHash, memoryKey, toDraft } from "./draft.js";
import { readManifest, writeManifest } from "./manifest.js";
import { findOrphanIds } from "./orphans.js";
import { acquireLock } from "./lock.js";

export function reconcileDiff(store, manifest, config) {
  const current = new Map();
  for (const memory of store) {
    const hash = compositeHash(memory, config.contentMode);
    if (hash === null) continue; // metadata pending
    current.set(memoryKey(memory), { memory, hash });
  }
  const hosted = manifest.items ?? {};
  const toImport = [];
  const toReplace = []; // changed memories: forget old insight, import new one
  for (const [key, item] of current) {
    const prev = hosted[key];
    if (prev === undefined) toImport.push(item.memory);
    else if (prev.contentHash !== item.hash) toReplace.push({ key, prevId: prev.id, memory: item.memory });
  }
  const toForget = [];
  for (const key of Object.keys(hosted)) {
    if (!current.has(key)) toForget.push({ key, id: hosted[key].id });
  }
  return { current, toImport, toForget, toReplace };
}

/** mnemon forget on an already-deleted id exits 1 with "not found or already
 * deleted" — the old insight is gone, so the forget is effectively satisfied
 * (not an infra failure that should block reimport/removal). Fallback for CLI
 * rewording: probe cli.show(id) — an alive insight makes show succeed
 * (infra), a deleted/missing id makes show exit 1 with "sql: no rows in
 * result set" (satisfied). Any other show throw is treated as infra: the
 * toForget path persists its drop, so it must not classify infra as
 * satisfied (the toReplace path self-heals either way). */
export async function isForgetSatisfied(cli, error, id) {
  if (error && typeof error.stderr === "string" && error.stderr.includes("not found or already deleted")) return true;
  if (cli && typeof cli.show === "function") {
    try {
      await cli.show(id);
      return false; // insight still exists -> genuine infra failure
    } catch (showError) {
      const detail = String(showError?.stderr ?? "") + " " + String(showError?.message ?? "");
      return detail.includes("no rows in result set"); // deleted/missing -> satisfied
    }
  }
  return false;
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Run one full reconcile. Returns a summary object. Throws only on infra failure. */
export async function runSync(config, cli, workspaceRoot) {
  const manifestPath = config.manifestPath || join(cli.dataDir, ".mnemon-bridge-manifest.json");
  const store = config.storageScope === "workspace" ? scanForWorkspace(config.memoryDir, workspaceRoot) : scan(config.memoryDir);
  const manifest = readManifest(manifestPath);
  const diff = reconcileDiff(store, manifest, config);
  const gcEligible = config.contentMode === "description";

  if (diff.toImport.length === 0 && diff.toForget.length === 0 && diff.toReplace.length === 0 && !gcEligible) {
    return { imported: 0, updated: 0, skipped: 0, forgotten: 0, changed: false };
  }

  const release = acquireLock(cli.dataDir);
  try {
    await cli.storeCreate(cli.store);
    if (config.storageScope === "workspace") await cli.storeActivate();

    const items = { ...manifest.items };
    let imported = 0;
    let updated = 0;
    let skipped = 0;
    let forgotten = 0;
    let changed = diff.toImport.length > 0 || diff.toForget.length > 0 || diff.toReplace.length > 0;
    const replacedKeys = new Set(diff.toReplace.map((r) => r.key));

    // Changed memories: `mnemon import` always creates a NEW insight (it never
    // replaces by our slug), so forget the old insight first, then import the
    // new content — otherwise every edit leaks a stale duplicate insight.
    // Forget-fail guard: if the forget fails, skip the reimport and keep the
    // manifest entry (old id + old hash); the next sync retries. Importing
    // anyway would create an untracked duplicate insight (orphan).
    const reimport = [];
    for (const r of diff.toReplace) {
      if (r.prevId) {
        try {
          await cli.forget(r.prevId);
        } catch (error) {
          // "not found or already deleted" = the old insight is already gone
          // (e.g. crash between a successful forget and the manifest write):
          // treat as success and reimport. Any other failure is transient
          // infra — skip this memory and retry next sync so no duplicate
          // insight is ever created.
          if (!(await isForgetSatisfied(cli, error, r.prevId))) continue;
        }
      }
      delete items[r.key];
      reimport.push(r.memory);
    }

    const pendingEdges = [];
    for (const batch of chunk([...diff.toImport, ...reimport], config.importBatchSize || 20)) {
      const { draft, keys, pending } = toDraft(batch, config);
      if (draft.insights.length === 0) continue;
      pendingEdges.push(...pending);
      const dir = mkdtempSync(join(tmpdir(), "mnemon-bridge-"));
      const draftPath = join(dir, "draft.json");
      writeFileSync(draftPath, `${JSON.stringify(draft, null, 2)}\n`, "utf8");
      try {
        const result = await cli.importDraft(draftPath);
        for (const row of result.results ?? []) {
          const key = keys[row.index];
          if (key === undefined) continue;
          const hash = diff.current.get(key)?.hash;
          if (hash === undefined) continue;
          items[key] = { id: row.id, contentHash: hash };
          if (replacedKeys.has(key)) continue; // counted once as updated below
          if (row.action === "added") imported += 1;
          else if (row.action === "updated") updated += 1;
          else skipped += 1;
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // Cross-batch references: resolve via the in-memory items map (holds every id
    // imported this run), then link. link is upsert, so re-running is idempotent.
    let linked = 0;
    for (const p of pendingEdges) {
      const srcId = items[p.key]?.id;
      const tgtId = items[p.targetKey]?.id;
      if (srcId === undefined || tgtId === undefined) continue; // dangling -> skip
      try {
        await cli.link(srcId, tgtId, p.edge.edge_type, p.edge.weight);
        linked += 1;
      } catch {
        /* per-edge fail-open */
      }
    }

    for (const f of diff.toForget) {
      if (f.id) {
        try {
          await cli.forget(f.id);
          forgotten += 1;
        } catch (error) {
          // Already-gone forgets (bridge crash window: forget succeeded but the
          // manifest write never happened) count as success: drop the dead id
          // so an identical recreate later re-imports instead of silently
          // missing from recall. Genuine infra failures keep the entry.
          if (!(await isForgetSatisfied(cli, error, f.id))) {
            items[f.key] = manifest.items[f.key];
            continue;
          }
          forgotten += 1;
        }
      }
      delete items[f.key];
    }

    // Count replaced memories (old insight forgotten + new imported) as updated.
    for (const key of replacedKeys) {
      if (items[key] && items[key].contentHash === diff.current.get(key)?.hash) updated += 1;
    }

    if (imported > 0 || updated > 0 || forgotten > 0) {
      writeManifest(manifestPath, { version: 1, items });
    }

    // Orphan GC pass (description mode only — sections mode maps one memory to
    // many insights and would false-positive): forget active bridge-tagged
    // insights the manifest no longer tracks (historical forget failures).
    // Runs after the manifest write so ids imported this run are tracked.
    let gcForgotten = 0;
    if (gcEligible) {
      const trackedThisRun = Object.values(items).map((v) => (v && v.id ? v.id : "")).filter(Boolean);
      const gc = findOrphanIds(cli.dataDir, cli.store, manifestPath, config.bridgeTag, trackedThisRun);
      for (const id of gc.ids ?? []) {
        try {
          await cli.forget(id);
          gcForgotten += 1;
        } catch {
          /* per-orphan fail-open */
        }
      }
    }
    forgotten += gcForgotten;
    if (gcForgotten > 0) changed = true;
    return { imported, updated, skipped, forgotten, changed };
  } finally {
    release();
  }
}
