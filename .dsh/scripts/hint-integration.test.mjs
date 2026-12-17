// hint-integration.test.mjs — the post-execute listener must carry the script's
// own hint text through to the model, with no second copy of the wording.
// Run: node --test .dsh/scripts/hint-integration.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// HOME must be redirected before the module resolves MEMORY_ROOT from homedir().
// On Windows os.homedir() reads USERPROFILE first, so redirect both.
const home = mkdtempSync(join(tmpdir(), "mem-hint-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
const memoryDir = join(home, ".cc-switch", "memory", "global");
mkdirSync(memoryDir, { recursive: true });

const mod = await import("../lib/index.js");

function fakeContext() {
  const listeners = new Map();
  return {
    listeners,
    ctx: {
      on(event, handler) {
        listeners.set(event, handler);
      },
      logger: { warn() {} },
      effect(fn) {
        return fn();
      },
    },
  };
}

/** The decision a downstream policy returned; the listener must preserve it. */
const downstream = { kind: "accept" };

test("a memory write attaches the script's hint as additionalContexts", async () => {
  const file = join(memoryDir, "hint-probe.md");
  writeFileSync(file, "# Hint Probe\n\nBody.\n", "utf8");
  const { listeners, ctx } = fakeContext();
  mod.apply(ctx);

  assert.equal(typeof listeners.get("tools/post-execute"), "function", "listener must attach context, not observe");
  assert.equal(listeners.has("tools/result"), false, "the hint cannot be attached from a read-only observer");

  const exec = {
    name: "write",
    arguments: { file_path: file },
    agent: { session: { header: { cwd: home } } },
  };
  const decision = await listeners.get("tools/post-execute")(exec, undefined, async () => downstream);

  assert.equal(decision.kind, "accept");
  assert.equal(decision.additionalContexts?.length, 1);
  const text = decision.additionalContexts[0].content[0].text;
  assert.match(text, /hint-probe\.md/);
  assert.match(text, /元数据待补/);
});

test("an apply_patch touching a memory file surfaces the hint too", async () => {
  const file = join(memoryDir, "patch-probe.md");
  writeFileSync(file, "# Patch Probe\n\nBody.\n", "utf8");
  const { listeners, ctx } = fakeContext();
  mod.apply(ctx);

  const exec = {
    name: "apply_patch",
    arguments: { input: `*** Begin Patch\n*** Update File: .cc-switch/memory/global/patch-probe.md\n*** End Patch` },
    agent: { session: { header: { cwd: home } } },
  };
  const decision = await listeners.get("tools/post-execute")(exec, undefined, async () => downstream);
  assert.match(decision.additionalContexts[0].content[0].text, /patch-probe\.md/);
});

test("a non-memory tool call passes the downstream decision through untouched", async () => {
  const { listeners, ctx } = fakeContext();
  mod.apply(ctx);

  const exec = { name: "read", arguments: { file_path: join(home, "notes.md") } };
  const decision = await listeners.get("tools/post-execute")(exec, undefined, async () => downstream);
  assert.deepEqual(decision, downstream);
  assert.equal(decision.additionalContexts, undefined);
});

test.after(() => rmSync(home, { recursive: true, force: true }));
