// ABOUTME: Tests for the lock around a spool sync's or import's plan and apply: one run at a time per user.
// ABOUTME: Held while running, released after (a throw included), taken over from a dead holder, refused while one lives.

import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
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
    for (const junk of ["not a pid\n", "0\n", "-1\n", "12abc\n"]) {
      await writeFile(path, junk, "utf-8");
      expect(await withSyncLock(async () => "ran", path)).toBe("ran");
    }
  });

  it("refuses while an empty lock is under 10 s old: a run is starting and hasn't written its pid yet", async () => {
    await mkdir(dir, { recursive: true });
    for (const empty of ["", "\n"]) {
      await writeFile(path, empty, "utf-8");
      const taking = withSyncLock(async () => "never", path);
      await expect(taking).rejects.toThrow(SyncLockedError);
      await expect(taking).rejects.toThrow(
        `another bambu-hando sync or import is starting: try again in a moment (if no bambu-hando is running, delete ${tildePath(path)})`,
      );
      expect(await readFile(path, "utf-8")).toBe(empty);
    }
    const nineSecondsAgo = (Date.now() - 9_000) / 1000;
    await utimes(path, nineSecondsAgo, nineSecondsAgo);
    await expect(withSyncLock(async () => "never", path)).rejects.toThrow(/is starting/);
  });

  it("takes over an empty lock 10 s old or more: the run that made it never wrote its pid", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(path, "", "utf-8");
    const elevenSecondsAgo = (Date.now() - 11_000) / 1000;
    await utimes(path, elevenSecondsAgo, elevenSecondsAgo);
    expect(await withSyncLock(async () => readFile(path, "utf-8"), path)).toBe(`${process.pid}\n`);
    await expect(readFile(path, "utf-8")).rejects.toThrow(/ENOENT/);
  });

  it("never lets two runs racing for a dead holder's lock in at once", async () => {
    await mkdir(dir, { recursive: true });
    const dead = deadPid();
    for (let round = 0; round < 40; round += 1) {
      await writeFile(path, `${dead}\n`, "utf-8");
      let inside = 0;
      let most = 0;
      const run = async () => {
        inside += 1;
        most = Math.max(most, inside);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inside -= 1;
        return "ran";
      };
      const results = await Promise.allSettled([withSyncLock(run, path), withSyncLock(run, path)]);
      // Never both inside; the second may also go after the first released it.
      expect(most).toBe(1);
      expect(results.some((r) => r.status === "fulfilled")).toBe(true);
      for (const result of results)
        if (result.status === "rejected") expect(result.reason).toBeInstanceOf(SyncLockedError);
      await expect(readFile(path, "utf-8")).rejects.toThrow(/ENOENT/);
    }
    // No aside or temporary file is left behind.
    expect(await readdir(dir)).toEqual([]);
  });

  it("sweeps a dead run's leftover files when it takes over, leaving a live run's", async () => {
    await mkdir(dir, { recursive: true });
    const dead = deadPid();
    await writeFile(path, `${dead}\n`, "utf-8");
    const leftovers = [`3dfp-sync.lock.${dead}-a1.tmp`, `3dfp-sync.lock.${dead}-b2.stale`];
    const live = `3dfp-sync.lock.${process.ppid}-c3.tmp`;
    const unrelated = "3dfp-links.json";
    for (const name of [...leftovers, live, unrelated]) await writeFile(join(dir, name), "x");
    await withSyncLock(async () => {}, path);
    expect((await readdir(dir)).sort()).toEqual([live, unrelated].sort());
  });

  it("returns the run's result, or its error, when the lock can't be removed after", async () => {
    await mkdir(dir, { recursive: true });
    try {
      const locked = () => chmod(dir, 0o500);
      expect(
        await withSyncLock(async () => {
          await locked();
          return "done";
        }, path),
      ).toBe("done");
      await chmod(dir, 0o700);
      await rm(path);
      await expect(
        withSyncLock(async () => {
          await locked();
          throw new Error("the run's own");
        }, path),
      ).rejects.toThrow("the run's own");
      await chmod(dir, 0o700);
      // The lock it couldn't remove names this process, which holds nothing now: the next run here goes ahead.
      expect(await readFile(path, "utf-8")).toBe(`${process.pid}\n`);
      expect(await withSyncLock(async () => "next", path)).toBe("next");
      await expect(readFile(path, "utf-8")).rejects.toThrow(/ENOENT/);
    } finally {
      await chmod(dir, 0o700);
    }
  });

  it("takes over a lock naming this process when this process holds none (its pid reused)", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(path, `${process.pid}\n`, "utf-8");
    expect(await withSyncLock(async () => readFile(path, "utf-8"), path)).toBe(`${process.pid}\n`);
    await expect(readFile(path, "utf-8")).rejects.toThrow(/ENOENT/);
  });

  it("never lets two runs in at once when the lock left names this process", async () => {
    await mkdir(dir, { recursive: true });
    for (let round = 0; round < 40; round += 1) {
      await writeFile(path, `${process.pid}\n`, "utf-8");
      let inside = 0;
      let most = 0;
      const run = async () => {
        inside += 1;
        most = Math.max(most, inside);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inside -= 1;
      };
      const results = await Promise.allSettled([withSyncLock(run, path), withSyncLock(run, path)]);
      expect(most).toBeLessThanOrEqual(1);
      for (const result of results)
        if (result.status === "rejected") expect(result.reason).toBeInstanceOf(SyncLockedError);
      await rm(path, { force: true });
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
