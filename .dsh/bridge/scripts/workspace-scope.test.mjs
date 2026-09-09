// scripts/workspace-scope.test.mjs — per-workspace dataDir resolution for the bridge.
// Run from the bridge root: node scripts/workspace-scope.test.mjs
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MnemonCli, resolveDataDir } from "../lib/cli.js";
import { createSync } from "../lib/index.js";

const scratch = mkdtempSync(join(tmpdir(), "mnemon-bridge-ws-"));
const workspace = join(scratch, "ws");
const memRoot = join(scratch, "memory");
mkdirSync(join(memRoot, "global"), { recursive: true });

const config = {
  memoryDir: memRoot,
  storeId: "bridge-ws-test",
  bridgeTag: "bridge:memory-lifecycle",
  cliSource: "memory-lifecycle",
  contentMode: "description",
  storageScope: "workspace",
  dataDir: "",
  cliPath: "",
  importBatchSize: 20,
  timeoutMs: 10000,
};

const meta = (description) => JSON.stringify({ name: "ws-slug", description, read_when: [], references: [] }) + "\n";

let failures = 0;
const expect = (label, actual, wanted) => {
  const ok = JSON.stringify(actual) === JSON.stringify(wanted);
  if (!ok) failures += 1;
  console.log((ok ? "PASS " : "FAIL ") + label + ": " + JSON.stringify(actual) + (ok ? "" : " (wanted " + JSON.stringify(wanted) + ")"));
};

const logger = { info() {}, warn() {}, error() {} };

try {
  const cli = new MnemonCli(config);
  if (!cli.commandFound) throw new Error("mnemon CLI not found (looked for: " + (config.cliPath || "auto-detect") + ")");

  expect("dataDir resolves inside workspace", resolveDataDir(config, workspace), join(workspace, ".mnemon"));
  expect("dataDir defaults to process cwd", resolveDataDir(config, undefined), join(process.cwd(), ".mnemon"));

  writeFileSync(join(memRoot, "global", "ws-slug.md"), "# WS\n\nContent.");
  writeFileSync(join(memRoot, "global", "metadata.jsonl"), meta("ws description"));

  const { sync } = createSync(config, cli, logger);
  expect("missing cwd is skipped", await sync(undefined), { skipped: true, reason: "no-workspace-cwd" });
  expect("add to workspace store", await sync(workspace), { imported: 1, updated: 0, skipped: 0, forgotten: 0, changed: true });
  expect("manifest lives under workspace dataDir", existsSync(join(workspace, ".mnemon", ".mnemon-bridge-manifest.json")), true);
  expect("idempotent", await sync(workspace), { imported: 0, updated: 0, skipped: 0, forgotten: 0, changed: false });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(failures === 0 ? "ALL PASS" : failures + " FAILURE(S)");
process.exit(failures === 0 ? 0 : 1);
