// ABOUTME: The lock around a 3DFP spool sync's or import's plan and apply, so the TUI and the CLI never run one at once.
// ABOUTME: A file in the config folder holding the holder's pid: made exclusively, taken over when that process is gone.

import { randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { configDir, tildePath } from "./paths.js";

export function syncLockPath(): string {
  return join(configDir(), "3dfp-sync.lock");
}

/** Another run holds the lock: a setup error, nothing was planned or written. */
export class SyncLockedError extends Error {
  constructor(
    /** The holder's; null when runs kept taking the lock from under this one, or one is starting. */
    readonly pid: number | null,
    path: string,
    /** The lock is a new empty one: its run is creating it and hasn't written its pid yet. */
    readonly starting = false,
  ) {
    const who = pid === null ? "" : ` (pid ${pid})`;
    const doing = starting
      ? "starting: try again in a moment"
      : `running${who}: try again once it's done`;
    super(
      `another bambu-hando sync or import is ${doing} (if no bambu-hando is running, delete ${tildePath(path)})`,
    );
  }
}

/**
 * How long an empty lock is watched before it's judged. Where the filesystem has no hard links, a lock is created empty
 * and then written (placeExclusively): the same file still empty after this was left by a run that died in between.
 * Judged by waiting, never by the file's mtime: those filesystems (FAT, SMB) keep coarse, shifted or server-set times.
 */
const EMPTY_LOCK_SETTLE_MS = 1_000;

/**
 * Runs in this process taking or holding the lock. A lock naming this process while no other run here takes or holds
 * it is a leftover (a release that failed, or a dead run's pid reused): it's taken over like a dead holder's.
 */
let inProcess = 0;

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
const ignore = () => {};

/** What link() fails with where the filesystem has no hard links. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EXDEV", "ENOSYS"]);

/**
 * Puts `text` (the content of the file at `from`) at `path` unless a file is there already (EEXIST): a hard link of
 * `from`, so the file never exists without its text, or, where the filesystem has no hard links, a file created
 * exclusively and then written. That leaves a moment when it's empty: another run reading it then waits
 * EMPTY_LOCK_SETTLE_MS and reads it again. A failed write removes the file, so no empty lock is left behind.
 */
async function placeExclusively(from: string, path: string, text: string): Promise<void> {
  try {
    await link(from, path);
    return;
  } catch (err) {
    if (!NO_HARD_LINKS.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
  }
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(text, "utf-8");
  } catch (err) {
    await file.close().catch(ignore);
    await unlink(path).catch(ignore);
    throw err;
  }
  await file.close();
}

/** A lock file as read: its text, and which file it was (device and inode). */
interface LockFile {
  text: string;
  dev: number;
  ino: number;
}

const sameFile = (a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean =>
  a.dev === b.dev && a.ino === b.ino;

/** The lock file's text and identity, from one open file; null when there's none. */
async function readLock(path: string): Promise<LockFile | null> {
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(path, "r");
  } catch (err) {
    if (missing(err)) return null;
    throw err;
  }
  try {
    const { dev, ino } = await file.stat();
    return { text: await file.readFile("utf-8"), dev, ino };
  } finally {
    await file.close();
  }
}

/** A file of its own beside the lock, named for this process: `<lock>.<pid>-<uuid>.<kind>`. */
const ownFile = (path: string, kind: "tmp" | "stale") =>
  `${path}.${process.pid}-${randomUUID()}.${kind}`;

/** Removes what runs that died left beside the lock (their own files, by the pid in the name). Best effort. */
async function sweep(path: string): Promise<void> {
  const prefix = `${basename(path)}.`;
  const names = await readdir(dirname(path)).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const pid = /^(\d+)-[^/]+\.(tmp|stale)$/.exec(name.slice(prefix.length))?.[1];
    if (pid && Number(pid) !== process.pid && !isAlive(Number(pid)))
      await unlink(join(dirname(path), name)).catch(ignore);
  }
}

/**
 * Takes a dead holder's lock (`seen`, the file as read) by moving it aside: true when the moved file is still that
 * lock, false to look again when it's gone or no longer that file. When another run took it over between the check
 * and the move, its lock is put back and SyncLockedError names that run.
 *
 * What's left open: a run that takes the lock over and makes its own between this run's check and its move has its
 * lock moved aside here; this run sees a file other than the one it read and puts it back, but for that moment the
 * lock is missing and a third run starting then could take it too (put back fails, EEXIST, and both of those run).
 */
async function takeOver(path: string, seen: LockFile): Promise<boolean> {
  try {
    if (!sameFile(await stat(path), seen)) return false;
  } catch (err) {
    if (missing(err)) return false;
    throw err;
  }
  const aside = ownFile(path, "stale");
  try {
    await rename(path, aside);
  } catch (err) {
    if (missing(err)) return false;
    throw err;
  }
  try {
    const moved = await readLock(aside);
    if (moved === null) return false;
    // A rename keeps the inode; the text guards against an inode reused by a file made after the read.
    if (sameFile(moved, seen) && moved.text === seen.text) return true;
    // EEXIST: yet another run holds it by now. Either way, this one leaves it be.
    await placeExclusively(aside, path, moved.text).catch(ignore);
    throw new SyncLockedError(holderOf(moved.text), path);
  } finally {
    await unlink(aside).catch(ignore);
  }
}

/**
 * Makes the lock file holding this process's pid, or throws SyncLockedError while a live process holds it. The pid is
 * written to a file of its own first and hard-linked into place, so the lock never exists without its pid (where the
 * filesystem has no hard links, it's created exclusively instead: see placeExclusively).
 */
async function acquire(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const mine = ownFile(path, "tmp");
  const text = `${process.pid}\n`;
  await writeFile(mine, text, { encoding: "utf-8", mode: 0o600 });
  try {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      try {
        await placeExclusively(mine, path, text);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      let seen = await readLock(path);
      if (seen === null) continue;
      if (seen.text.trim() === "") {
        // A run making it where there are no hard links writes its pid right after: look again a moment later.
        await delay(EMPTY_LOCK_SETTLE_MS);
        const again = await readLock(path);
        if (again === null) continue;
        if (!sameFile(again, seen)) throw new SyncLockedError(null, path, true);
        seen = again;
      }
      const holder = holderOf(seen.text);
      const leftover = holder === process.pid && inProcess === 1;
      if (holder !== null && !leftover && isAlive(holder)) throw new SyncLockedError(holder, path);
      // The holder is gone, the lock is this process's leftover, or it names none: take it over, then clear what
      // dead runs left.
      if (await takeOver(path, seen)) await sweep(path);
    }
    throw new SyncLockedError(null, path);
  } finally {
    await unlink(mine).catch(ignore);
  }
}

/**
 * Removes the lock, unless another run took it over meanwhile. Never throws, so the run's own result or error stands:
 * a lock it couldn't remove still names this process, and is taken over once the process is gone.
 */
async function release(path: string): Promise<void> {
  try {
    const lock = await readLock(path);
    if (lock !== null && holderOf(lock.text) === process.pid) await unlink(path);
  } catch {
    // Left in place: see above.
  }
}

/** Runs `run` holding the sync lock, releasing it however `run` ends. */
export async function withSyncLock<T>(
  run: () => Promise<T>,
  path: string = syncLockPath(),
): Promise<T> {
  // Counted before the first await, so a run starting beside this one here sees it.
  inProcess += 1;
  try {
    await acquire(path);
    try {
      return await run();
    } finally {
      await release(path);
    }
  } finally {
    inProcess -= 1;
  }
}
