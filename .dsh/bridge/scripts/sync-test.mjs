// sync-test.mjs — self-closed-loop test: add → idempotent → change → delete
// against a scratch store. No DSH restart needed. Run from the plugin root:
//   node scripts/sync-test.mjs
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MnemonCli } from "../lib/cli.js";
import { runSync } from "../lib/reconcile.js";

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
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
