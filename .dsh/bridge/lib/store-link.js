// store-link.js — central-store layout for workspace scope: <cwd>/.mnemon is a
// symlink to <centralRoot>/workspaces/<slug>, keeping stores outside git trees
// and identifiable by project slug (spec D8/D10).
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, statSync, symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { projectSlugForRoot } from "./scan.js";

function expandHomePath(path) {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function gitRootFor(root) {
  let dir = resolve(root);
  for (;;) {
    const git = join(dir, ".git");
    try {
      if (statSync(git).isDirectory() || statSync(git).isFile()) return dir;
    } catch {
      /* no .git entry here */
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function dirEmpty(path) {
  return readdirSync(path).length === 0;
}

/** Ensure <root>/.mnemon is a symlink to <centralRoot>/workspaces/<slug>.
 * Home workspace and git-less roots are not wired. Returns true when the
 * store was created, migrated, or rewired; false when already wired. */
export function ensureStoreLink(config, root, home = homedir()) {
  if (config.storageScope !== "workspace") return false;
  if (resolve(root) === resolve(home)) return false;
  const slug = projectSlugForRoot(root);
  if (slug === undefined) return false;
  const link = resolve(root, ".mnemon");
  const target = join(expandHomePath(config.centralRoot || "~/.cc-switch/mnemon"), "workspaces", slug);
  mkdirSync(target, { recursive: true });
  let st;
  try {
    st = lstatSync(link);
  } catch {
    st = undefined;
  }
  if (st === undefined) {
    symlinkSync(target, link, "dir");
    return true;
  }
  if (st.isSymbolicLink()) {
    try {
      if (realpathSync(link) === realpathSync(target)) return false;
    } catch {
      /* dangling link: rewire below */
    }
    rmSync(link, { force: true });
    symlinkSync(target, link, "dir");
    return true;
  }
  if (st.isDirectory()) {
    if (dirEmpty(link)) {
      rmSync(link, { recursive: true, force: true });
      symlinkSync(target, link, "dir");
      return true;
    }
    if (dirEmpty(target)) {
      for (const entry of readdirSync(link)) {
        renameSync(join(link, entry), join(target, entry));
      }
      if (readdirSync(link).length > 0) {
        throw new Error("mnemon-lifecycle-bridge: store dir changed during migration; retry next sync: " + link);
      }
      rmSync(link, { recursive: true, force: true });
      symlinkSync(target, link, "dir");
      return true;
    }
    throw new Error("mnemon-lifecycle-bridge: both " + link + " and " + target + " hold store data; resolve manually");
  }
  throw new Error("mnemon-lifecycle-bridge: unexpected .mnemon entry type at " + link);
}

/** Append `.mnemon` (no trailing slash — matches both a dir and a symlink) to
 * the repo .git/info/exclude once. Local git metadata only; never committed. */
export function ensureGitExclude(root) {
  const gitRoot = gitRootFor(root);
  if (gitRoot === undefined) return false;
  const exclude = join(gitRoot, ".git", "info", "exclude");
  mkdirSync(dirname(exclude), { recursive: true });
  const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  if (current.split(/\r?\n/).some((line) => line.trim() === ".mnemon")) return false;
  appendFileSync(exclude, (current.endsWith("\n") ? "" : "\n") + ".mnemon\n", "utf8");
  return true;
}
