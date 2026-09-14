// orphans.test.mjs — unit tests for the orphan-insight GC (lib/orphans.js).
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { orphanDiff, findOrphanIds } from "../lib/orphans.js";

const TAG = "bridge:memory-lifecycle";

test("orphanDiff: active ids not present in manifest are orphans", () => {
  const items = { "global\u0000a": { id: "id-a", contentHash: "h" } };
  assert.deepEqual(orphanDiff(["id-a", "id-b", "id-c"], items), ["id-b", "id-c"]);
  assert.deepEqual(orphanDiff([], items), []);
});

test("orphanDiff: manifest items without id are ignored", () => {
  assert.deepEqual(orphanDiff(["id-x"], { k: {} }), ["id-x"]);
});

test("findOrphanIds: skips when manifest file does not exist", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-gc-"));
  try {
    const out = findOrphanIds(dir, "memory-lifecycle", join(dir, ".mnemon-bridge-manifest.json"), TAG);
    assert.equal(out.skipped, true);
    assert.equal(out.reason, "no-manifest");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("findOrphanIds: skips when manifest is corrupt", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-gc-"));
  try {
    const manifestPath = join(dir, ".mnemon-bridge-manifest.json");
    writeFileSync(manifestPath, "{ not json");
    const out = findOrphanIds(dir, "memory-lifecycle", manifestPath, TAG);
    assert.equal(out.skipped, true);
    assert.equal(out.reason, "manifest-unreadable");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("findOrphanIds: returns active bridge-tagged ids missing from the manifest", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-gc-"));
  try {
    const storeDir = join(dir, "data", "memory-lifecycle");
    mkdirSync(storeDir, { recursive: true });
    const db = new DatabaseSync(join(storeDir, "mnemon.db"));
    db.exec("CREATE TABLE insights (id TEXT, tags TEXT, deleted_at TEXT)");
    const ins = db.prepare("INSERT INTO insights (id, tags, deleted_at) VALUES (?, ?, ?)");
    ins.run("tracked-active", JSON.stringify([TAG, "scope:global"]), null);
    ins.run("orphan-active", JSON.stringify([TAG, "scope:global"]), null);
    ins.run("bridge-soft-deleted", JSON.stringify([TAG]), "2026-09-09T00:00:00Z");
    ins.run("other-tag-active", JSON.stringify(["not-bridge"]), null);
    db.close();

    const manifestPath = join(dir, ".mnemon-bridge-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ version: 1, items: { "global\u0000a": { id: "tracked-active", contentHash: "h" } } }));
    const out = findOrphanIds(dir, "memory-lifecycle", manifestPath, TAG);
    assert.equal(out.skipped, false);
    assert.deepEqual(out.ids, ["orphan-active"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("findOrphanIds: parseable but wrong-shaped manifests are skipped, never mass-forgotten", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-gc-"));
  try {
    const storeDir = join(dir, "data", "memory-lifecycle");
    mkdirSync(storeDir, { recursive: true });
    const db = new DatabaseSync(join(storeDir, "mnemon.db"));
    db.exec("CREATE TABLE insights (id TEXT, tags TEXT, deleted_at TEXT)");
    db.prepare("INSERT INTO insights (id, tags, deleted_at) VALUES (?, ?, ?)").run("kept-active", JSON.stringify([TAG]), null);
    db.close();
    const manifestPath = join(dir, ".mnemon-bridge-manifest.json");
    const shapes = [
      JSON.stringify({ version: 1 }),
      JSON.stringify({ version: 1, items: null }),
      JSON.stringify({ version: 1, items: [] }),
      "null",
      JSON.stringify("scalar"),
    ];
    for (const shape of shapes) {
      writeFileSync(manifestPath, shape);
      const out = findOrphanIds(dir, "memory-lifecycle", manifestPath, TAG);
      assert.equal(out.skipped, true, "shape " + shape.slice(0, 30));
      assert.equal(out.reason, "manifest-invalid");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("findOrphanIds: scan failure (schema drift) is skipped, not thrown", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-gc-"));
  try {
    const storeDir = join(dir, "data", "memory-lifecycle");
    mkdirSync(storeDir, { recursive: true });
    const db = new DatabaseSync(join(storeDir, "mnemon.db"));
    db.exec("CREATE TABLE insights (id TEXT)");
    db.close();
    const manifestPath = join(dir, ".mnemon-bridge-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ version: 1, items: {} }));
    const out = findOrphanIds(dir, "memory-lifecycle", manifestPath, TAG);
    assert.equal(out.skipped, true);
    assert.equal(out.reason, "db-scan-failed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("findOrphanIds: tag match is exact (quoted element), substring tags excluded", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-gc-"));
  try {
    const storeDir = join(dir, "data", "memory-lifecycle");
    mkdirSync(storeDir, { recursive: true });
    const db = new DatabaseSync(join(storeDir, "mnemon.db"));
    db.exec("CREATE TABLE insights (id TEXT, tags TEXT, deleted_at TEXT)");
    const ins = db.prepare("INSERT INTO insights (id, tags, deleted_at) VALUES (?, ?, ?)");
    ins.run("exact-active", JSON.stringify([TAG, "scope:global"]), null);
    ins.run("archive-substring", JSON.stringify([TAG + "-archive"]), null);
    db.close();
    const manifestPath = join(dir, ".mnemon-bridge-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ version: 1, items: {} }));
    const out = findOrphanIds(dir, "memory-lifecycle", manifestPath, TAG);
    assert.equal(out.skipped, false);
    assert.deepEqual(out.ids, ["exact-active"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("findOrphanIds: extraTracked ids are never reported as orphans", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-gc-"));
  try {
    const storeDir = join(dir, "data", "memory-lifecycle");
    mkdirSync(storeDir, { recursive: true });
    const db = new DatabaseSync(join(storeDir, "mnemon.db"));
    db.exec("CREATE TABLE insights (id TEXT, tags TEXT, deleted_at TEXT)");
    db.prepare("INSERT INTO insights (id, tags, deleted_at) VALUES (?, ?, ?)").run("this-run-id", JSON.stringify([TAG]), null);
    db.close();
    const manifestPath = join(dir, ".mnemon-bridge-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ version: 1, items: {} }));
    const out = findOrphanIds(dir, "memory-lifecycle", manifestPath, TAG, ["this-run-id"]);
    assert.equal(out.skipped, false);
    assert.deepEqual(out.ids, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("findOrphanIds: skips when the store db does not exist", () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-gc-"));
  try {
    const manifestPath = join(dir, ".mnemon-bridge-manifest.json");
    writeFileSync(manifestPath, JSON.stringify({ version: 1, items: {} }));
    const out = findOrphanIds(dir, "memory-lifecycle", manifestPath, TAG);
    assert.equal(out.skipped, true);
    assert.equal(out.reason, "no-db");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
