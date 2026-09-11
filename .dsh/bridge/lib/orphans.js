// orphans.js — orphan-insight GC: forget active bridge-tagged insights the
// manifest no longer tracks (historical forget failures left duplicates that
// the reconcile prune cannot remove because the manifest only records the
// latest id per memory). Description mode only: sections mode maps one memory
// to many insights (1:N), which would false-positive as orphans.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Active insight ids minus every id tracked by the manifest (plus extraTracked). */
export function orphanDiff(activeIds, manifestItems, extraTracked = []) {
  const tracked = new Set();
  for (const value of Object.values(manifestItems ?? {})) {
    if (value && typeof value.id === "string" && value.id !== "") tracked.add(value.id);
  }
  for (const id of extraTracked ?? []) {
    if (typeof id === "string" && id !== "") tracked.add(id);
  }
  return activeIds.filter((id) => !tracked.has(id));
}

function escapeLike(value) {
  return String(value).replace(/[%_\\]/g, (c) => "\\" + c);
}

/** Read-only scan of the store db for active bridge-tagged insights whose id
 * is missing from the on-disk manifest and not in extraTracked. Returns
 * { skipped, reason } whenever the pass cannot run safely — a wrong-shaped or
 * unreadable manifest must SKIP, never mass-forget. */
export function findOrphanIds(dataDir, store, manifestPath, bridgeTag = "bridge:memory-lifecycle", extraTracked = []) {
  if (!existsSync(manifestPath)) return { skipped: true, reason: "no-manifest" };
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return { skipped: true, reason: "manifest-unreadable" };
  }
  if (
    !manifest || typeof manifest !== "object" || Array.isArray(manifest) ||
    !manifest.items || typeof manifest.items !== "object" || Array.isArray(manifest.items)
  ) {
    return { skipped: true, reason: "manifest-invalid" };
  }
  const dbPath = join(dataDir, "data", store, "mnemon.db");
  if (!existsSync(dbPath)) return { skipped: true, reason: "no-db" };
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return { skipped: true, reason: "db-open-failed" };
  }
  try {
    // Exact JSON array-element match (quoted) so tags that merely CONTAIN the
    // bridge tag (e.g. "bridge:memory-lifecycle-archive") are not classified
    // as this bridge's insights.
    const pattern = "%\"" + escapeLike(bridgeTag) + "\"%";
    const rows = db
      .prepare("SELECT id FROM insights WHERE tags LIKE ? ESCAPE '\\' AND deleted_at IS NULL")
      .all(pattern);
    return { skipped: false, ids: orphanDiff(rows.map((r) => r.id), manifest.items, extraTracked) };
  } catch {
    return { skipped: true, reason: "db-scan-failed" };
  } finally {
    db.close();
  }
}
