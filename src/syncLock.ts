// ABOUTME: The lock around a 3DFP spool sync's or import's plan and apply, so the TUI and the CLI never run one at once.
// ABOUTME: A file in the config folder holding the holder's pid: made exclusively, taken over when that process is gone.

import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { configDir, tildePath } from "./paths.js";

export function syncLockPath(): string {
  return join(configDir(), "3dfp-sync.lock");
}

/** Another run holds the lock: a setup error, nothing was planned or written. */
export class SyncLockedError extends Error {
  constructor(
    /** The holder's; null when runs kept taking the lock from under this one. */
    readonly pid: number | null,
    path: string,
  ) {
    const who = pid === null ? "" : ` (pid ${pid})`;
    super(
      `another bambu-hando sync or import is running${who}: try again once it's done (if no bambu-hando is running, delete ${tildePath(path)})`,
    );
  }
}

/** Taking over a dead holder's lock races only with another run doing the same; a few tries settle it. */
const ATTEMPTS = 3;

/** The pid a lock file names; null when it names none (a damaged file, which nothing holds). */
function holderOf(text: string): number | null {
  const pid = /^\s*(\d+)\s*$/.exec(text)?.[1];
  return pid && Number(pid) > 0 ? Number(pid) : null;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it lives, as another user's process.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

async function readHolder(path: string): Promise<number | null | "gone"> {
  try {
    return holderOf(await readFile(path, "utf-8"));
  } catch (err) {
    if (missing(err)) return "gone";
    throw err;
  }
}

/**
 * Makes the lock file holding this process's pid, or throws SyncLockedError while a live process holds it. The pid is
 * written to a file of its own first and hard-linked into place, so the lock never exists without its pid.
 */
async function acquire(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const mine = `${path}.${process.pid}-${randomUUID()}.tmp`;
  await writeFile(mine, `${process.pid}\n`, { encoding: "utf-8", mode: 0o600 });
  try {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      try {
        await link(mine, path);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const holder = await readHolder(path);
      if (holder === "gone") continue;
      if (holder !== null && isAlive(holder)) throw new SyncLockedError(holder, path);
      // The holder is gone (or the file names none): take it over.
      await unlink(path).catch((err: unknown) => {
        if (!missing(err)) throw err;
      });
    }
    throw new SyncLockedError(null, path);
  } finally {
    await unlink(mine).catch(() => {});
  }
}

/** Removes the lock, unless another run took it over meanwhile. */
async function release(path: string): Promise<void> {
  if ((await readHolder(path)) !== process.pid) return;
  await unlink(path).catch((err: unknown) => {
    if (!missing(err)) throw err;
  });
}

/** Runs `run` holding the sync lock, releasing it however `run` ends. */
export async function withSyncLock<T>(
  run: () => Promise<T>,
  path: string = syncLockPath(),
): Promise<T> {
  await acquire(path);
  try {
    return await run();
  } finally {
    await release(path);
  }
}
