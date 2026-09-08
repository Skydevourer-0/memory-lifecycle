// draft-v2.test.mjs — A1/A2'/A3/A6 unit tests (post-adversarial-review spec v2)
import test from "node:test";
import assert from "node:assert/strict";
import { insightContents, compositeHash, toDraft } from "../lib/draft.js";

const CFG = { contentMode: "description", bridgeTag: "bridge:ml", cliSource: "memory-lifecycle" };

test("A1: description-mode content appends source path (global)", () => {
  const m = { scope: "global", slug: "foo", entry: { description: "sum" }, mdBody: "# T\n\nbody" };
  const out = insightContents(m, "description");
  assert.equal(out.length, 1);
  assert.match(out[0], /memory-lifecycle 源文件: global\/foo\.md$/);
});

test("A1: project scope path uses project dir", () => {
  const m = { scope: "project:home-ruanletian-proj", slug: "bar", entry: { description: "sum" }, mdBody: "# T\n\nbody" };
  const out = insightContents(m, "description");
  assert.match(out[0], /memory-lifecycle 源文件: projects\/home-ruanletian-proj\/bar\.md$/);
});

test("A1: compositeHash changes when path changes (path is hashed)", () => {
  const a = { scope: "global", slug: "foo", entry: { description: "sum" }, mdBody: "# T\n\nbody" };
  const b = { scope: "global", slug: "bar", entry: { description: "sum" }, mdBody: "# T\n\nbody" };
  assert.notEqual(compositeHash(a, "description"), compositeHash(b, "description"));
});

test("A3: read_when becomes when: tags", () => {
  const m = { scope: "global", slug: "s", entry: { description: "d", read_when: ["debugging kernel", "reviewing"] }, mdBody: "# T\n\nbody" };
  const { draft } = toDraft([m], CFG);
  assert.ok(draft.insights[0].tags.includes("when:debugging kernel"));
  assert.ok(draft.insights[0].tags.includes("when:reviewing"));
});

test("A6: source native -> agent, missing -> agent", () => {
  const n = { scope: "global", slug: "n", entry: { description: "d", source: "native" }, mdBody: "# T\n\nbody" };
  const c = { scope: "global", slug: "c", entry: { description: "d" }, mdBody: "# T\n\nbody" };
  const { draft } = toDraft([n, c], CFG);
  assert.equal(draft.insights[0].source, "agent");
  assert.equal(draft.insights[1].source, "agent");
});

test("A2: same-batch typed reference produces inline edge", () => {
  const a = { scope: "global", slug: "a", entry: { description: "A", references: [{ to: "b", type: "causal", weight: 0.8 }] }, mdBody: "# T\n\nbody" };
  const b = { scope: "global", slug: "b", entry: { description: "B" }, mdBody: "# T\n\nbody" };
  const { draft } = toDraft([a, b], CFG);
  assert.equal(draft.edges.length, 1);
  assert.equal(draft.edges[0].edge_type, "causal");
  assert.equal(draft.edges[0].weight, 0.8);
});

test("A2: legacy string reference -> semantic edge", () => {
  const a = { scope: "global", slug: "a", entry: { description: "A", references: ["b"] }, mdBody: "# T\n\nbody" };
  const b = { scope: "global", slug: "b", entry: { description: "B" }, mdBody: "# T\n\nbody" };
  const { draft } = toDraft([a, b], CFG);
  assert.equal(draft.edges.length, 1);
  assert.equal(draft.edges[0].edge_type, "semantic");
});

test("A2: weight out of range clamped to [0,1]", () => {
  const a = { scope: "global", slug: "a", entry: { description: "A", references: [{ to: "b", type: "semantic", weight: 2 }] }, mdBody: "# T\n\nbody" };
  const b = { scope: "global", slug: "b", entry: { description: "B" }, mdBody: "# T\n\nbody" };
  const { draft } = toDraft([a, b], CFG);
  assert.equal(draft.edges[0].weight, 1);
});

test("A2: unknown edge type dropped (not emitted)", () => {
  const a = { scope: "global", slug: "a", entry: { description: "A", references: [{ to: "b", type: "spatial" }] }, mdBody: "# T\n\nbody" };
  const b = { scope: "global", slug: "b", entry: { description: "B" }, mdBody: "# T\n\nbody" };
  const { draft } = toDraft([a, b], CFG);
  assert.equal(draft.edges.length, 0);
});

test("A2: cross-batch (dangling) reference -> pending, not inline", () => {
  const a = { scope: "global", slug: "a", entry: { description: "A", references: ["zzz"] }, mdBody: "# T\n\nbody" };
  const { draft } = toDraft([a], CFG);
  assert.equal(draft.edges.length, 0);
  assert.equal(draft.insights.length, 1);
});
