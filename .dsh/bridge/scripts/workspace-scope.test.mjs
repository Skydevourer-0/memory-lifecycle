// scripts/workspace-scope.test.mjs — per-workspace dataDir resolution for the bridge.
// Run from the bridge root: node scripts/workspace-scope.test.mjs
import { execSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MnemonCli, resolveDataDir } from "../lib/cli.js";
import { createSync } from "../lib/index.js";
import { projectSlugForRoot } from "../lib/scan.js";
import { ensureGitExclude, ensureStoreLink } from "../lib/store-link.js";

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
  centralRoot: join(scratch, "mnemon-central"),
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
  expect("active pointer set in workspace dataDir", readFileSync(join(workspace, ".mnemon", "active"), "utf8").trim(), config.storeId);
  expect("manifest lives under workspace dataDir", existsSync(join(workspace, ".mnemon", ".mnemon-bridge-manifest.json")), true);
  expect("idempotent", await sync(workspace), { imported: 0, updated: 0, skipped: 0, forgotten: 0, changed: false });
  // Workspace project fixtures: ws is a git repo; foreign-project memories must not leak in.
  const NUL = String.fromCharCode(0);
  mkdirSync(join(workspace, ".git"));
  const slug = projectSlugForRoot(workspace);
  const projA = join(memRoot, "projects", slug);
  const projB = join(memRoot, "projects", "some-other-project");
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  writeFileSync(join(projA, "mem-a.md"), "# A\n\nA body.");
  writeFileSync(join(projA, "metadata.jsonl"), JSON.stringify({ name: "mem-a", description: "workspace memory A", read_when: [], references: [] }) + "\n");
  writeFileSync(join(projB, "mem-b.md"), "# B\n\nB body.");
  writeFileSync(join(projB, "metadata.jsonl"), JSON.stringify({ name: "mem-b", description: "foreign memory B", read_when: [], references: [] }) + "\n");

  expect("subdir cwd resolves to repo-root slug", projectSlugForRoot(join(workspace, "sub", "deep")), slug);
  expect("no git root resolves to undefined", projectSlugForRoot(join(scratch, "plain")), undefined);

  expect("project memories imported", await sync(workspace), { imported: 1, updated: 0, skipped: 0, forgotten: 0, changed: true });
  const manifest = JSON.parse(readFileSync(join(workspace, ".mnemon", ".mnemon-bridge-manifest.json"), "utf8"));
  const keys = Object.keys(manifest.items).sort();
  expect("manifest keys are scoped and filtered", keys, [
    "global" + NUL + "ws-slug",
    "project:" + slug + NUL + "mem-a",
  ].sort());

  // A plain (non-git) cwd imports global memories only.
  const plain = join(scratch, "plain");
  mkdirSync(plain);
  const plainCli = new MnemonCli(config, plain);
  expect("non-git cwd imports global only", await createSync(config, plainCli, logger).sync(plain), { imported: 1, updated: 0, skipped: 0, forgotten: 0, changed: true });
  // Task 6b: central-store symlink wiring.
  const centralRoot = config.centralRoot;
  const fakeHome = join(scratch, "fakehome");
  expect("home workspace is not wired", ensureStoreLink(config, fakeHome, fakeHome), false);
  expect("no git root is not wired", ensureStoreLink(config, join(scratch, "plain"), fakeHome), false);
  // workspace was already wired by the Task 2 sync (createSync wiring): idempotent path.
  expect("already-wired workspace is idempotent", ensureStoreLink(config, workspace, fakeHome), false);
  expect("wired symlink points at central target", realpathSync(join(workspace, ".mnemon")), join(centralRoot, "workspaces", slug));
  expect("store readable through the link", existsSync(join(workspace, ".mnemon", ".mnemon-bridge-manifest.json")), true);
  expect("exclude already present is idempotent", ensureGitExclude(workspace), false);
  // Fresh fixture exercises the first-wiring migration (Case C).
  const workspace2 = join(scratch, "ws2");
  mkdirSync(workspace2, { recursive: true });
  mkdirSync(join(workspace2, ".git"));
  execSync("git init -q", { cwd: workspace2 });
  mkdirSync(join(workspace2, ".mnemon", "runtime"), { recursive: true });
  writeFileSync(join(workspace2, ".mnemon", "runtime", "marker.txt"), "seeded");
  const slug2 = projectSlugForRoot(workspace2);
  expect("first wiring migrates and links", ensureStoreLink(config, workspace2, fakeHome), true);
  expect("migrated content moved to central", existsSync(join(centralRoot, "workspaces", slug2, "runtime", "marker.txt")), true);
  expect("migrated content visible through link", existsSync(join(workspace2, ".mnemon", "runtime", "marker.txt")), true);
  expect("marker content preserved", readFileSync(join(workspace2, ".mnemon", "runtime", "marker.txt"), "utf8").trim(), "seeded");
  expect("git exclude added once", ensureGitExclude(workspace2), true);
  expect("git exclude idempotent", ensureGitExclude(workspace2), false);
  const excludeText = readFileSync(join(workspace2, ".git", "info", "exclude"), "utf8");
  expect("exclude contains .mnemon line", excludeText.split("\n").some((line) => line.trim() === ".mnemon"), true);
  expect("git status is clean for .mnemon", String(execSync("git status --porcelain", { cwd: workspace2 })).includes(".mnemon"), false);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(failures === 0 ? "ALL PASS" : failures + " FAILURE(S)");
process.exit(failures === 0 ? 0 : 1);
