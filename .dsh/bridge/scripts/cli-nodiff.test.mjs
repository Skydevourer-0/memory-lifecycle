// cli-nodiff.test.mjs — importDraft must pass --no-diff so mnemon does not
// dedup/replace (which corrupts the bridge's index->key mapping).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MnemonCli } from "../lib/cli.js";

function draft(contents) {
  return { schema_version: "1", source: "test", insights: contents.map((c, i) => ({
    content: c, category: "fact", importance: 3, tags: ["bridge:test", "slug:m" + i], entities: []
  })), edges: [] };
}

test("importDraft passes --no-diff (identical content re-imports as added, not updated)", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "mnemon-nodiff-test-"));
  const store = "nodiff-test";
  const cli = new MnemonCli({ storeId: store, storageScope: "custom", dataDir: scratch, cliPath: "", timeoutMs: 10000 });
  if (!cli.commandFound) {
    rmSync(scratch, { recursive: true, force: true });
    assert.fail("mnemon CLI not found");
  }
  await cli.storeCreate(store);
  const d = draft(["00164 depth_to_space memory scope falconv100 chip_verify", "00165 reshape memory scope falconv100 chip_verify"]);
  const dp = join(scratch, "d.json");
  writeFileSync(dp, JSON.stringify(d));

  const r1 = await cli.importDraft(dp);
  const r2 = await cli.importDraft(dp);
  const actions = (r2.results ?? []).map((r) => r.action).sort();
  const want = ["added", "added"];
  assert.deepEqual(actions, want, "expected both added (--no-diff), got " + JSON.stringify(actions));

  rmSync(scratch, { recursive: true, force: true });
});
