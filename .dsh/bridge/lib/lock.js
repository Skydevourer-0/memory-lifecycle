// lock.js — cross-process dataDir lock (O_EXCL + stale timeout + inode-verified release).
import { closeSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const STALE_MS = 30000;
const TIMEOUT_MS = 5000;
const RETRY_MS = 20;

export function acquireLock(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, ".mnemon-bridge.lock");
  const deadline = Date.now() + TIMEOUT_MS;
  let fd;
  while (fd === undefined) {
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(path).mtimeMs > STALE_MS) rmSync(path, { force: true });
      } catch {}
      if (Date.now() >= deadline) throw new Error(`mnemon-bridge: timed out acquiring lock ${path}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
    }
  }
  const identity = statSync(path);
  return () => {
    closeSync(fd);
    try {
      const current = statSync(path);
      if (current.dev === identity.dev && current.ino === identity.ino) rmSync(path, { force: true });
    } catch {}
  };
}
