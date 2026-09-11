// sync-test.mjs — self-closed-loop test: add → idempotent → change → delete
// against a scratch store. No DSH restart needed. Run from the plugin root:
//   node scripts/sync-test.mjs
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MnemonCli } from "../lib/cli.js";
import { runSync } from "../lib/reconcile.js";
import { DatabaseSync } from "node:sqlite";

const scratch = mkdtempSync(join(tmpdir(), "mnemon-bridge-e2e-"));
const memDir = join(scratch, "memory", "global");
mkdirSync(memDir, { recursive: true });

const config = {
  memoryDir: join(scratch, "memory"),
  storeId: "bridge-e2e-test",
  bridgeTag: "bridge:memory-lifecycle",
  cliSource: "memory-lifecycle",
  contentMode: "description",
  storageScope: "custom",
  dataDir: join(scratch, "mnemon-data"),
  cliPath: "",
  importBatchSize: 20,
  timeoutMs: 10000,
};

const meta = (description) =>
  `${JSON.stringify({ name: "e2e-slug", description, read_when: [], references: [] })}\n`;

let failures = 0;
const expect = (label, actual, wanted) => {
  const ok = JSON.stringify(actual) === JSON.stringify(wanted);
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}: ${JSON.stringify(actual)}${ok ? "" : ` (wanted ${JSON.stringify(wanted)})`}`);
};

try {
  const cli = new MnemonCli(config);
  if (!cli.commandFound) throw new Error(`mnemon CLI not found (looked for: ${config.cliPath || "auto-detect"})`);

  writeFileSync(join(memDir, "e2e-slug.md"), "# E2E\n\nFirst content.");
  writeFileSync(join(memDir, "metadata.jsonl"), meta("first description"));

  expect("add", await runSync(config, cli), { imported: 1, updated: 0, skipped: 0, forgotten: 0, changed: true });
  expect("idempotent", await runSync(config, cli), { imported: 0, updated: 0, skipped: 0, forgotten: 0, changed: false });

  writeFileSync(join(memDir, "metadata.jsonl"), meta("second description"));
  expect("change", await runSync(config, cli), { imported: 0, updated: 1, skipped: 0, forgotten: 0, changed: true });

  unlinkSync(join(memDir, "e2e-slug.md"));
  writeFileSync(join(memDir, "metadata.jsonl"), "");
  expect("delete", await runSync(config, cli), { imported: 0, updated: 0, skipped: 0, forgotten: 1, changed: true });

  // Plant an orphan insight directly into the store (simulates a historical
  // forget failure that left an untracked duplicate); the GC pass must forget
  // it on the next sync.
  const orphanDir = mkdtempSync(join(tmpdir(), "mnemon-bridge-orphan-"));
  const orphanPath = join(orphanDir, "draft.json");
  const orphanDraft = {
    schema_version: "1",
    source: "memory-lifecycle",
    insights: [{
      content: "orphan plant",
      category: "fact",
      importance: 3,
      source: "agent",
      tags: ["bridge:memory-lifecycle", "scope:global", "slug:orphan-plant"],
      entities: [],
    }],
    edges: [],
  };
  writeFileSync(orphanPath, JSON.stringify(orphanDraft, null, 2) + "\n", "utf8");
  const planted = await cli.importDraft(orphanPath);
  rmSync(orphanDir, { recursive: true, force: true });
  expect("orphan plant", planted.results.length, 1);

  expect("gc", await runSync(config, cli), { imported: 0, updated: 0, skipped: 0, forgotten: 1, changed: true });

  const db = new DatabaseSync(join(config.dataDir, "data", config.storeId, "mnemon.db"), { readOnly: true });
  const left = db.prepare("SELECT COUNT(*) AS c FROM insights WHERE tags LIKE '%bridge:memory-lifecycle%' AND deleted_at IS NULL").get();
  db.close();
  expect("no active bridge insights remain", left.c, 0);

  // Crash-window regression: forget the tracked insight behind the
  // manifest's back (as if a crash hit between forget and manifest write),
  // then edit the memory. The replace must proceed via the CLI's
  // 'not found or already deleted' path instead of wedging forever.
  writeFileSync(join(memDir, "e2e-slug.md"), "# E2E\n\nthird content.");
  writeFileSync(join(memDir, "metadata.jsonl"), meta("v3 description"));
  expect("readd", await runSync(config, cli), { imported: 1, updated: 0, skipped: 0, forgotten: 0, changed: true });
  const manifest = JSON.parse(readFileSync(join(config.dataDir, ".mnemon-bridge-manifest.json"), "utf8"));
  const trackedId = manifest.items["global\u0000e2e-slug"].id;
  await cli.forget(trackedId);
  writeFileSync(join(memDir, "metadata.jsonl"), meta("v4 description"));
  expect("notfound-replace", await runSync(config, cli), { imported: 0, updated: 1, skipped: 0, forgotten: 0, changed: true });

  // Delete-path crash window: forget the tracked insight behind the
  // manifest's back, then delete the memory — the delete must still land
  // (forgotten:1), and an identical recreate must re-import (previously
  // a silent-missing wedge).
  const manifest2 = JSON.parse(readFileSync(join(config.dataDir, ".mnemon-bridge-manifest.json"), "utf8"));
  const tracked2 = manifest2.items["global\u0000e2e-slug"].id;
  await cli.forget(tracked2);
  unlinkSync(join(memDir, "e2e-slug.md"));
  writeFileSync(join(memDir, "metadata.jsonl"), "");
  expect("notfound-delete", await runSync(config, cli), { imported: 0, updated: 0, skipped: 0, forgotten: 1, changed: true });

  writeFileSync(join(memDir, "e2e-slug.md"), "# E2E\n\nthird content.");
  writeFileSync(join(memDir, "metadata.jsonl"), meta("v4 description"));
  expect("recreate-identical", await runSync(config, cli), { imported: 1, updated: 0, skipped: 0, forgotten: 0, changed: true });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
