// manifest.js — durable slug->id / contentHash record (the "hosted set" H). Atomic write.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export function readManifest(path) {
  if (!existsSync(path)) return { version: 1, items: {} };
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (data && typeof data.items === "object" && data.items !== null) return data;
  } catch {
    /* corrupt -> rebuild from empty */
  }
  return { version: 1, items: {} };
}

export function writeManifest(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmp, path);
}
