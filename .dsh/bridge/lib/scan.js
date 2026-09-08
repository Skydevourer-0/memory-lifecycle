// scan.js — discover memory-lifecycle store: global + projects/* , md + metadata.jsonl.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// memoryDir config accepts "~" or "~/..." — expand before use (readdirSync on
// a literal "~" dir fails open; existsSync then false and scan silently
// returns zero memories).
function expandHome(path) {
  if (path === "~") return homedir();
  return path.startsWith("~/") || path.startsWith("~\\") ? join(homedir(), path.slice(2)) : path;
}

const INFRA_FILES = new Set(["index.md", "hotlist.md", "readme.md", "memory.md", "mem.md"]);

function readMetadataJsonl(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const entry = JSON.parse(t);
      if (entry && typeof entry.name === "string") out[entry.name] = entry;
    } catch {
      /* skip malformed line */
    }
  }
  return out;
}

function scanScope(dir, scope, out) {
  const meta = readMetadataJsonl(join(dir, "metadata.jsonl"));
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith(".md")) continue;
    if (INFRA_FILES.has(e.name.toLowerCase())) continue;
    const slug = e.name.slice(0, -3);
    out.push({
      scope,
      slug,
      mdPath: join(dir, e.name),
      mdBody: readFileSync(join(dir, e.name), "utf8"),
      entry: meta[slug],
    });
  }
}

export function scan(memoryDir) {
  const memories = [];
  const root = expandHome(memoryDir);
  const globalDir = join(root, "global");
  const projectsDir = join(root, "projects");
  if (existsSync(globalDir)) scanScope(globalDir, "global", memories);
  if (existsSync(projectsDir)) {
    for (const p of readdirSync(projectsDir, { withFileTypes: true })) {
      if (!p.isDirectory()) continue;
      scanScope(join(projectsDir, p.name), `project:${p.name}`, memories);
    }
  }
  return memories;
}
