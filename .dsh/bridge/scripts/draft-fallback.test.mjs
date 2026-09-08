// draft-fallback.test.mjs — unit tests for insightContents fallback
// Run: node --test scripts/draft-fallback.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { insightContents, compositeHash, memoryKey } from "../lib/draft.js";

const mk = (entry, mdBody) => ({ scope: "project:x", slug: "s", entry, mdBody });

test("description mode: uses non-empty description", () => {
  const m = mk({ description: "  real summary  " }, "# T\n\nbody");
  const out = insightContents(m, "description");
  assert.equal(out.length, 1);
  assert.match(out[0], /^real summary/);
  assert.match(out[0], /memory-lifecycle \u6e90\u6587\u4ef6: /);
});

test("description mode: falls back to imported_description", () => {
  const m = mk({ description: "", imported_description: "imported summary" }, "# T\n\nbody");
  const out = insightContents(m, "description");
  assert.equal(out.length, 1);
  assert.match(out[0], /^imported summary/);
  assert.match(out[0], /memory-lifecycle \u6e90\u6587\u4ef6: /);
});

test("description mode: falls back to md body excerpt when both empty", () => {
  const m = mk(
    { description: "", imported_description: "" },
    "# 00162 concat Memory\n\nScope: chip_verify/00162_concat_verify impl/debug.\n\n## SOLID review fixes\n\n- bullet\n"
  );
  const out = insightContents(m, "description");
  assert.equal(Array.isArray(out), true);
  assert.equal(out.length, 1);
  assert.match(out[0], /00162 concat Memory/);
  assert.match(out[0], /Scope: /);
});

test("description mode: null when no description, no imported_description, no body", () => {
  const m = mk({ description: "", imported_description: "" }, "# T\n\n\n");
  assert.equal(insightContents(m, "description"), null);
});

test("compositeHash non-null for fallback content (no longer pending)", () => {
  const m = mk(
    { description: "", imported_description: "" },
    "# 00162 concat Memory\n\nScope: line here.\n\n## S\n\nbody"
  );
  assert.match(compositeHash(m, "description"), /^[0-9a-f]{64}$/);
});

test("sections mode unchanged", () => {
  const m = mk({ description: "x" }, "## A\n\na\n\n## B\n\nb");
  const out = insightContents(m, "sections");
  assert.equal(out.length, 2);
});

test("memoryKey includes scope and slug", () => {
  assert.equal(memoryKey({ scope: "project:p", slug: "s" }), "project:p\u0000s");
});
