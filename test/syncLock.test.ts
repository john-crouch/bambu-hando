// ABOUTME: Tests for the lock around a spool sync's or import's plan and apply: one run at a time per user.
// ABOUTME: Held while running, released after (a throw included), taken over from a dead holder, refused while one lives.

import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { configDir, tildePath } from "../src/paths.js";
import { SyncLockedError, syncLockPath, withSyncLock } from "../src/syncLock.js";

/** The pid of a process that has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  if (!child.pid) throw new Error("couldn't start a child process");
  return child.pid;
}

describe("withSyncLock", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = join(await mkdtemp(join(tmpdir(), "bh-lock-")), "nested");
    path = join(dir, "3dfp-sync.lock");
  });

  it("lives in the config folder", () => {
    expect(syncLockPath()).toBe(join(configDir(), "3dfp-sync.lock"));
  });

  it("holds the lock with this process's pid while running, and releases it after", async () => {
    const seen = await withSyncLock(async () => readFile(path, "utf-8"), path);
    expect(seen).toBe(`${process.pid}\n`);
    await expect(readFile(path, "utf-8")).rejects.toThrow(/ENOENT/);
    // Nothing else left behind.
    expect(await readdir(dir)).toEqual([]);
  });

  it("releases the lock when the run throws, and passes the error on", async () => {
    await expect(
      withSyncLock(async () => {
        throw new Error("boom");
      }, path),
    ).rejects.toThrow("boom");
    await expect(readFile(path, "utf-8")).rejects.toThrow(/ENOENT/);
    expect(await withSyncLock(async () => "again", path)).toBe("again");
  });

  it("refuses while a live process holds it, leaving its lock alone", async () => {
    await withSyncLock(async () => {
      const second = withSyncLock(async () => "never", path);
      await expect(second).rejects.toThrow(SyncLockedError);
      await expect(second).rejects.toThrow(
        `another bambu-hando sync or import is running (pid ${process.pid}): try again once it's done (if no bambu-hando is running, delete ${tildePath(path)})`,
      );
      expect(await readFile(path, "utf-8")).toBe(`${process.pid}\n`);
    }, path);
  });

  it("refuses for another live process too", async () => {
    await withSyncLock(async () => {}, path);
    await writeFile(path, `${process.ppid}\n`, "utf-8");
    await expect(withSyncLock(async () => "never", path)).rejects.toThrow(`(pid ${process.ppid})`);
    expect(await readFile(path, "utf-8")).toBe(`${process.ppid}\n`);
  });

  it("takes over a lock whose holder is gone", async () => {
    await withSyncLock(async () => {}, path);
    await writeFile(path, `${deadPid()}\n`, "utf-8");
    expect(await withSyncLock(async () => readFile(path, "utf-8"), path)).toBe(`${process.pid}\n`);
    await expect(readFile(path, "utf-8")).rejects.toThrow(/ENOENT/);
  });

  it("takes over a lock that names no process", async () => {
    await withSyncLock(async () => {}, path);
    for (const junk of ["", "not a pid\n", "0\n", "-1\n", "12abc\n"]) {
      await writeFile(path, junk, "utf-8");
      expect(await withSyncLock(async () => "ran", path)).toBe("ran");
    }
  });

  it("leaves a lock another run took over in the meantime", async () => {
    const other = `${process.ppid}\n`;
    await withSyncLock(async () => {
      await writeFile(path, other, "utf-8");
    }, path);
    expect(await readFile(path, "utf-8")).toBe(other);
  });
});
