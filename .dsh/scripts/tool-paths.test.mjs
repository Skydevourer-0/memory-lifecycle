// tool-paths.test.mjs — which completed tool calls reach a memory file.
// Run: node --test .dsh/scripts/tool-paths.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { patchFileEntries, memoryFilesOf, buildPatchPayload } from "../lib/index.js";

const MEMORY_ROOT = join(homedir(), ".cc-switch", "memory");
const GLOBAL_DIR = join(MEMORY_ROOT, "global");

/** Minimal stand-in for the tool execution a `tools/result` listener receives. */
function execOf(name, args, cwd = "/workspace/project") {
  return {
    name,
    arguments: args,
    agent: { session: { header: { cwd } } },
  };
}

test("patchFileEntries: an absolute Update File header becomes one update", () => {
  const patch = ["*** Begin Patch", `*** Update File: ${join(GLOBAL_DIR, "a.md")}`, "@@", " x", "*** End Patch"].join("\n");
  assert.deepEqual(patchFileEntries(patch), [{ path: join(GLOBAL_DIR, "a.md"), op: "update" }]);
});

test("patchFileEntries: Add and Delete headers keep their own op and order", () => {
  const patch = ["*** Begin Patch", `*** Add File: ${join(GLOBAL_DIR, "new.md")}`, "+body", `*** Delete File: ${join(GLOBAL_DIR, "old.md")}`, "*** End Patch"].join("\n");
  assert.deepEqual(patchFileEntries(patch), [
    { path: join(GLOBAL_DIR, "new.md"), op: "add" },
    { path: join(GLOBAL_DIR, "old.md"), op: "delete" },
  ]);
});

test("patchFileEntries: Move to emits a delete of the source and an update of the destination", () => {
  const patch = ["*** Begin Patch", `*** Update File: ${join(GLOBAL_DIR, "src.md")}`, `*** Move to: ${join(GLOBAL_DIR, "dst.md")}`, "*** End Patch"].join("\n");
  assert.deepEqual(patchFileEntries(patch), [
    { path: join(GLOBAL_DIR, "src.md"), op: "delete" },
    { path: join(GLOBAL_DIR, "dst.md"), op: "update" },
  ]);
});

test("patchFileEntries: a header that is part of an added line is not a header", () => {
  const patch = ["*** Begin Patch", `*** Add File: ${join(GLOBAL_DIR, "doc.md")}`, `+*** Delete File: ${join(GLOBAL_DIR, "victim.md")}`, "*** End Patch"].join("\n");
  assert.deepEqual(patchFileEntries(patch), [{ path: join(GLOBAL_DIR, "doc.md"), op: "add" }]);
});

test("memoryFilesOf: write accepts an absolute path under the memory root", () => {
  const file = join(GLOBAL_DIR, "alpha.md");
  assert.deepEqual(memoryFilesOf(execOf("write", { file_path: file })), [{ path: file, op: "write" }]);
});

test("memoryFilesOf: write ignores a relative path (the listener cannot resolve the session cwd faithfully)", () => {
  assert.deepEqual(memoryFilesOf(execOf("write", { file_path: ".cc-switch/memory/global/alpha.md" })), []);
});

test("memoryFilesOf: apply_patch resolves a relative header against the session cwd", () => {
  const patch = "*** Begin Patch\n*** Update File: .cc-switch/memory/global/alpha.md\n*** End Patch";
  const found = memoryFilesOf(execOf("apply_patch", { input: patch }, homedir()));
  assert.deepEqual(found, [{ path: join(GLOBAL_DIR, "alpha.md"), op: "update" }]);
});

test("memoryFilesOf: apply_patch keeps only memory paths and drops infrastructure files", () => {
  const patch = [
    "*** Begin Patch",
    `*** Update File: ${join(GLOBAL_DIR, "alpha.md")}`,
    `*** Update File: ${join(GLOBAL_DIR, "INDEX.md")}`,
    "*** Delete File: /workspace/project/src/main.ts",
    "*** End Patch",
  ].join("\n");
  assert.deepEqual(memoryFilesOf(execOf("apply_patch", { input: patch })), [
    { path: join(GLOBAL_DIR, "alpha.md"), op: "update" },
  ]);
});

test("memoryFilesOf: apply_patch on a patch without file headers yields nothing", () => {
  assert.deepEqual(memoryFilesOf(execOf("apply_patch", { input: "*** Begin Patch\n*** End Patch" })), []);
});

test("memoryFilesOf: other tools are ignored", () => {
  assert.deepEqual(memoryFilesOf(execOf("read", { file_path: join(GLOBAL_DIR, "alpha.md") })), []);
  assert.deepEqual(memoryFilesOf(undefined), []);
});

test("buildPatchPayload: writes become Update headers, deletes stay Delete headers", () => {
  const payload = buildPatchPayload([
    { path: join(GLOBAL_DIR, "a.md"), op: "write" },
    { path: join(GLOBAL_DIR, "b.md"), op: "delete" },
  ], "/workspace/project");
  assert.equal(payload.cwd, "/workspace/project");
  assert.equal(
    payload.tool_input.input,
    ["*** Begin Patch", `*** Update File: ${join(GLOBAL_DIR, "a.md")}`, `*** Delete File: ${join(GLOBAL_DIR, "b.md")}`, "*** End Patch"].join("\n"),
  );
});
test("memoryFilesOf: a native auto-memory path is accepted so the import branch can run", () => {
  const native = join(homedir(), ".claude", "projects", "some-proj", "memory", "native-thing.md");
  assert.deepEqual(memoryFilesOf(execOf("write", { file_path: native })), [{ path: native, op: "write" }]);
});

test("memoryFilesOf: a Claude project file outside memory/ is not a native memory", () => {
  const other = join(homedir(), ".claude", "projects", "some-proj", "notes.md");
  assert.deepEqual(memoryFilesOf(execOf("write", { file_path: other })), []);
});
