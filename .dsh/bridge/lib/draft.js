// draft.js — deterministic atomicization + composite hash + draft builder.
import { createHash } from "node:crypto";

export function normalizeBody(s) {
  return s.replace(/\r\n/g, "\n").replace(/^\uFEFF/, "").replace(/\s+$/g, "");
}

/** Deterministic single-paragraph fallback from the raw md body, used only when
 * metadata carries no summary at all. The first non-heading line is required;
 * a title-only body is still "no content" and returns null. */
function bodyExcerpt(mdBody) {
  const lines = normalizeBody(mdBody).split("\n").map((line) => line.trim());
  let title = "";
  let first = "";
  for (const line of lines) {
    if (title === "" && /^#{1,6}\s+/.test(line)) title = line.replace(/^#{1,6}\s+/, "").trim();
    else if (first === "" && line !== "" && !/^#{1,6}\s+/.test(line)) first = line;
    if (title !== "" && first !== "") break;
  }
  if (first === "") return null;
  return [title, first].filter(Boolean).join("\n");
}

/** Path relative to the memoryDir root: global/<slug>.md or projects/<pslug>/<slug>.md.
 * Never exposes the absolute base so the memory root can migrate. */
function sourceRel(memory) {
  const dir = memory.scope === "global" ? "global" : "projects/" + memory.scope.slice("project:".length);
  return dir + "/" + memory.slug + ".md";
}

const SOURCE_LABEL = "memory-lifecycle 源文件: ";

function withSource(content, memory) {
  return content + "\n\n" + SOURCE_LABEL + sourceRel(memory);
}

/** content for one memory: description (atomic) or per-## section list. null => metadata pending.
 * Every returned content carries the source-path line, so the hash covers it (A1). */
export function insightContents(memory, contentMode) {
  if (contentMode === "sections") {
    const parts = normalizeBody(memory.mdBody)
      .split(/^(?=#{2,3}\s)/m)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length > 1) return parts.map((p) => withSource(p, memory));
  }
  const desc = memory.entry?.description?.trim();
  if (desc) return [withSource(desc, memory)];
  const imported = memory.entry?.imported_description?.trim();
  if (imported) return [withSource(imported, memory)];
  const excerpt = bodyExcerpt(memory.mdBody);
  return excerpt === null ? null : [withSource(excerpt, memory)];
}

/** Hash only the bytes that actually get imported. insightContents() now includes
 * the source path, so path/scope changes re-import. */
export function compositeHash(memory, contentMode) {
  const contents = insightContents(memory, contentMode);
  if (contents === null) return null;
  const parts = [...contents];
  parts.push(String(memory.entry?.importance ?? 3));
  parts.push((memory.entry?.entities ?? []).join(","));
  parts.push((memory.entry?.tags ?? []).join(","));
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

export function memoryKey(memory) {
  return memory.scope + "\u0000" + memory.slug;
}

const EDGE_TYPES = new Set(["entity", "causal", "temporal", "semantic"]);

export function referenceTargetKey(memory, ref) {
  if (typeof ref === "string") {
    const raw = ref.trim();
    if (raw.startsWith("global:")) return "global\u0000" + raw.slice("global:".length);
    return memory.scope + "\u0000" + raw;
  }
  if (ref && typeof ref === "object") {
    const to = (ref.to ?? "").trim();
    if (to === "") return null;
    if (to.startsWith("global:")) return "global\u0000" + to.slice("global:".length);
    return memory.scope + "\u0000" + to;
  }
  return null;
}

export function edgeFromRef(ref) {
  const type = typeof ref === "object" && ref !== null ? String(ref.type ?? "semantic") : "semantic";
  if (!EDGE_TYPES.has(type)) return null;
  let weight = typeof ref === "object" && ref !== null && typeof ref.weight === "number" ? ref.weight : 0.5;
  if (!Number.isFinite(weight)) weight = 0.5;
  weight = Math.min(1, Math.max(0, weight));
  return { edge_type: type, weight };
}

/** Build a draft for a batch. Returns { draft, keys, pending }. */
export function toDraft(memories, config) {
  const insights = [];
  const keys = [];
  const indexByKey = new Map();
  for (const memory of memories) {
    const contents = insightContents(memory, config.contentMode);
    if (contents === null) continue;
    const key = memoryKey(memory);
    for (const content of contents) {
      if (!indexByKey.has(key)) indexByKey.set(key, insights.length);
      insights.push({
        content,
        category: "fact",
        importance: memory.entry?.importance ?? 3,
        source: memory.entry?.source === "native" ? "agent" : (memory.entry?.source || "agent"),
        tags: buildTags(memory, config),
        entities: (memory.entry?.entities ?? []).slice(0, 50),
      });
      keys.push(key);
    }
  }
  const edges = [];
  const pending = [];
  for (const memory of memories) {
    const srcKey = memoryKey(memory);
    const srcIndex = indexByKey.get(srcKey);
    if (srcIndex === undefined) continue;
    const refs = memory.entry?.references ?? [];
    for (const ref of refs) {
      const edge = edgeFromRef(ref);
      if (edge === null) continue;
      const tgtKey = referenceTargetKey(memory, ref);
      if (tgtKey === null) continue;
      const tgtIndex = indexByKey.get(tgtKey);
      if (tgtIndex === undefined) {
        pending.push({ key: srcKey, targetKey: tgtKey, edge });
        continue;
      }
      edges.push({ source_index: srcIndex, target_index: tgtIndex, ...edge });
    }
  }
  return {
    draft: { schema_version: "1", source: config.cliSource || "memory-lifecycle", insights, edges },
    keys,
    pending,
  };
}

function buildTags(memory, config) {
  return [
    config.bridgeTag,
    "scope:" + memory.scope,
    "slug:" + memory.slug,
    ...(memory.entry?.read_when ?? []).map((p) => "when:" + p),
    ...(memory.entry?.tags ?? []),
  ].filter((v, i, a) => a.indexOf(v) === i).slice(0, 20);
}
