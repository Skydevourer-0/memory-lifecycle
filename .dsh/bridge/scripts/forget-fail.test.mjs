// forget-fail.test.mjs — replace path must not import a duplicate when mnemon
// forget fails: keep the old manifest entry, skip reimport, retry next sync.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSync } from "../lib/reconcile.js";

let idSeq = 0;

function makeFakeCli(scratch, failForget, showImpl) {
  const log = { forgetCalls: [], importCount: 0 };
  return {
    dataDir: join(scratch, "mnemon-data"),
    store: "fake-store",
    commandFound: true,
    storeCreate: async () => {},
    storeActivate: async () => {},
    forget: async (id) => {
      log.forgetCalls.push(id);
      if (failForget.has(id)) {
        const kind = failForget.get(id);
        const error = new Error("forget failed");
        error.stderr = kind === "not-found" ? "forget: insight " + id + " not found or already deleted" : kind;
        throw error;
      }
    },
    show: showImpl ?? (async () => ({ ok: true })),
    importDraft: async (draftPath) => {
      log.importCount += 1;
      const draft = JSON.parse(readFileSync(draftPath, "utf8"));
      return { results: draft.insights.map((_, i) => ({ index: i, id: "id-" + (++idSeq) + "-" + i, action: "added" })) };
    },
    link: async () => {},
    log,
  };
}

function readManifest(cli) {
  return JSON.parse(readFileSync(join(cli.dataDir, ".mnemon-bridge-manifest.json"), "utf8"));
}

test("forget failure skips reimport and keeps the old manifest entry", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bridge-forgetfail-"));
  try {
    const memDir = join(scratch, "memory", "global");
    mkdirSync(memDir, { recursive: true });
    const config = {
      memoryDir: join(scratch, "memory"),
      storeId: "fake-store",
      bridgeTag: "bridge:memory-lifecycle",
      cliSource: "memory-lifecycle",
      contentMode: "description",
      storageScope: "custom",
      importBatchSize: 20,
      timeoutMs: 10000,
    };
    const cli = makeFakeCli(scratch, new Map());
    const slugPath = join(memDir, "m.md");
    const meta = (desc) => JSON.stringify({ name: "m", description: desc }) + "\n";

    writeFileSync(slugPath, "# M\n\nbody");
    writeFileSync(join(memDir, "metadata.jsonl"), meta("v1"));
    const first = await runSync(config, cli);
    assert.deepEqual(first, { imported: 1, updated: 0, skipped: 0, forgotten: 0, changed: true });
    const oldId = readManifest(cli).items["global\u0000m"].id;

    // Change the memory; make the next forget fail.
    writeFileSync(join(memDir, "metadata.jsonl"), meta("v2"));
    const failing = makeFakeCli(scratch, new Map([[oldId, "infra-failure"]]));
    const second = await runSync(config, failing);
    assert.equal(failing.log.importCount, 0, "no reimport when forget fails");
    assert.deepEqual(second, { imported: 0, updated: 0, skipped: 0, forgotten: 0, changed: true });
    const afterFail = readManifest(cli).items["global\u0000m"];
    assert.equal(afterFail.id, oldId, "manifest still points at the old insight");

    // Retry with a working forget: the replace finally lands, exactly one new insight.
    const retry = makeFakeCli(scratch, new Map());
    const third = await runSync(config, retry);
    assert.deepEqual(third, { imported: 0, updated: 1, skipped: 0, forgotten: 0, changed: true });
    assert.equal(retry.log.importCount, 1, "exactly one reimport after retry");
    const finalId = readManifest(cli).items["global\u0000m"].id;
    assert.notEqual(finalId, oldId, "manifest moved to the new insight id");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("forget 'not found or already deleted' proceeds with reimport (no wedge)", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bridge-forgetfail-"));
  try {
    const memDir = join(scratch, "memory", "global");
    mkdirSync(memDir, { recursive: true });
    const config = {
      memoryDir: join(scratch, "memory"),
      storeId: "fake-store",
      bridgeTag: "bridge:memory-lifecycle",
      cliSource: "memory-lifecycle",
      contentMode: "description",
      storageScope: "custom",
      importBatchSize: 20,
      timeoutMs: 10000,
    };
    const cli = makeFakeCli(scratch, new Map());
    const meta = (desc) => JSON.stringify({ name: "m", description: desc }) + "\n";
    writeFileSync(join(memDir, "m.md"), "# M\n\nbody");
    writeFileSync(join(memDir, "metadata.jsonl"), meta("v1"));
    await runSync(config, cli);
    const oldId = readManifest(cli).items["global\u0000m"].id;

    // Simulate a crash between a successful forget and the import/manifest
    // write: the old insight is already gone but the manifest still tracks it.
    writeFileSync(join(memDir, "metadata.jsonl"), meta("v2"));
    const notFound = makeFakeCli(scratch, new Map([[oldId, "not-found"]]));
    const second = await runSync(config, notFound);
    assert.equal(notFound.log.importCount, 1, "reimport proceeds when the old insight is already gone");
    assert.deepEqual(second, { imported: 0, updated: 1, skipped: 0, forgotten: 0, changed: true });
    const finalId = readManifest(cli).items["global\u0000m"].id;
    assert.notEqual(finalId, oldId, "manifest moved to the new insight id");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
test("delete path: already-gone forget is success; identical recreate reimports", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bridge-forgetfail-"));
  try {
    const memDir = join(scratch, "memory", "global");
    mkdirSync(memDir, { recursive: true });
    const config = {
      memoryDir: join(scratch, "memory"),
      storeId: "fake-store",
      bridgeTag: "bridge:memory-lifecycle",
      cliSource: "memory-lifecycle",
      contentMode: "description",
      storageScope: "custom",
      importBatchSize: 20,
      timeoutMs: 10000,
    };
    const cli = makeFakeCli(scratch, new Map());
    const meta = (desc) => JSON.stringify({ name: "m", description: desc }) + "\n";
    writeFileSync(join(memDir, "m.md"), "# M\n\nbody");
    writeFileSync(join(memDir, "metadata.jsonl"), meta("v1"));
    await runSync(config, cli);
    const oldId = readManifest(cli).items["global\u0000m"].id;

    // Crash window on the DELETE path: the insight was already forgotten but
    // the manifest still tracks it.
    const { unlinkSync } = await import("node:fs");
    unlinkSync(join(memDir, "m.md"));
    writeFileSync(join(memDir, "metadata.jsonl"), "");
    const notFound = makeFakeCli(scratch, new Map([[oldId, "not-found"]]));
    const second = await runSync(config, notFound);
    assert.deepEqual(second, { imported: 0, updated: 0, skipped: 0, forgotten: 1, changed: true });
    assert.equal(readManifest(cli).items["global\u0000m"], undefined, "dead id removed from manifest");

    // Recreate the SAME content: previously a silent-missing wedge; now imports.
    writeFileSync(join(memDir, "m.md"), "# M\n\nbody");
    writeFileSync(join(memDir, "metadata.jsonl"), meta("v1"));
    const third = await runSync(config, cli);
    assert.deepEqual(third, { imported: 1, updated: 0, skipped: 0, forgotten: 0, changed: true });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("show-probe fallback decides already-gone when forget wording differs", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "bridge-forgetfail-"));
  try {
    const memDir = join(scratch, "memory", "global");
    mkdirSync(memDir, { recursive: true });
    const config = {
      memoryDir: join(scratch, "memory"),
      storeId: "fake-store",
      bridgeTag: "bridge:memory-lifecycle",
      cliSource: "memory-lifecycle",
      contentMode: "description",
      storageScope: "custom",
      importBatchSize: 20,
      timeoutMs: 10000,
    };
    const cli = makeFakeCli(scratch, new Map());
    const meta = (desc) => JSON.stringify({ name: "m", description: desc }) + "\n";
    writeFileSync(join(memDir, "m.md"), "# M\n\nbody");
    writeFileSync(join(memDir, "metadata.jsonl"), meta("v1"));
    await runSync(config, cli);
    const oldId = readManifest(cli).items["global\u0000m"].id;

    // forget fails with UNKNOWN wording, but the insight is actually gone:
    // the show probe must classify it as already-satisfied and reimport.
    writeFileSync(join(memDir, "metadata.jsonl"), meta("v2"));
    const showThrows = async () => { const err = new Error("show failed"); err.stderr = "sql: no rows in result set"; throw err; };
    const odd = makeFakeCli(scratch, new Map([[oldId, "some future wording"]]), showThrows);
    const second = await runSync(config, odd);
    assert.equal(odd.log.importCount, 1, "show-probe fallback reimports");
    assert.deepEqual(second, { imported: 0, updated: 1, skipped: 0, forgotten: 0, changed: true });

    // And when show SUCCEEDS (insight alive), unknown wording = infra: skip.
    const newId = readManifest(cli).items["global\u0000m"].id;
    writeFileSync(join(memDir, "metadata.jsonl"), meta("v3"));
    const alive = makeFakeCli(scratch, new Map([[newId, "some future wording"]]));
    const third = await runSync(config, alive);
    assert.equal(alive.log.importCount, 0, "alive insight + unknown wording skips (retry later)");
    assert.deepEqual(third, { imported: 0, updated: 0, skipped: 0, forgotten: 0, changed: true });

    // Unknown wording + show throwing an INFRA error (not the no-rows wording)
    // must also skip, never commit the drop on an infra-classified probe.
    writeFileSync(join(memDir, "metadata.jsonl"), meta("v4"));
    const infraShow = async () => { const err = new Error("timeout"); err.stderr = "timeout"; throw err; };
    const infra = makeFakeCli(scratch, new Map([[newId, "some future wording"]]), infraShow);
    const fourth = await runSync(config, infra);
    assert.equal(infra.log.importCount, 0, "infra show-throw keeps entry (retry later)");
    assert.deepEqual(fourth, { imported: 0, updated: 0, skipped: 0, forgotten: 0, changed: true });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
