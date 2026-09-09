// scan.js — discover memory-lifecycle store: global + projects/* , md + metadata.jsonl.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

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
/** Walk up from root to the git root (a .git FILE counts — worktrees/submodules).
 * Then apply the shared slug algorithm (memory-lifecycle common.project_slug):
 * realpath -> lower -> [^a-z0-9] to - -> fold -+ -> strip leading/trailing -. */
export function projectSlugForRoot(root) {
  let dir = resolve(root);
  for (;;) {
    const git = join(dir, ".git");
    try {
      if (statSync(git).isDirectory() || statSync(git).isFile()) break;
    } catch {
      /* no .git entry here */
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  let real = dir;
  try {
    real = realpathSync(dir);
  } catch {
    /* keep the walked path */
  }
  return real.toLowerCase().replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
}

/** Global memories plus the current workspace's project memories (mirror policy). */
export function scanForWorkspace(memoryDir, workspaceRoot) {
  const memories = [];
  const root = expandHome(memoryDir);
  const globalDir = join(root, "global");
  if (existsSync(globalDir)) scanScope(globalDir, "global", memories);
  if (workspaceRoot === undefined || String(workspaceRoot).trim() === "") return memories;
  const slug = projectSlugForRoot(String(workspaceRoot));
  if (slug === undefined) return memories;
  const projectDir = join(root, "projects", slug);
  if (existsSync(projectDir)) scanScope(projectDir, "project:" + slug, memories);
  return memories;
}
