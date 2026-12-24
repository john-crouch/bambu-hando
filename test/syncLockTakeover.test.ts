// ABOUTME: Tests the sync lock where timing or the filesystem decides: another run taking a dead holder's lock first
// ABOUTME: (rename mocked to make it happen every time), and a filesystem without hard links (link mocked to fail).

import type * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SyncLockedError, withSyncLock } from "../src/syncLock.js";

const real = await vi.importActual<typeof fs>("node:fs/promises");

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    rename: vi.fn(actual.rename),
    link: vi.fn(actual.link),
    stat: vi.fn(actual.stat),
    open: vi.fn(actual.open),
  };
});

const { link, open, rename, stat } = await import("node:fs/promises");

/** link failing as it does where the filesystem has no hard links. */
function noHardLinks(code: string): void {
  vi.mocked(link).mockImplementation(async () => {
    throw Object.assign(new Error(`${code}: operation not permitted, link`), { code });
  });
}

describe("taking over a dead holder's lock", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = join(await mkdtemp(join(tmpdir(), "bh-lock-race-")), "nested");
    path = join(dir, "3dfp-sync.lock");
    await mkdir(dir, { recursive: true });
    // No pid is that large on Linux (pid_max ≤ 4194304) or macOS: the holder is gone.
    await writeFile(path, "99999999\n", "utf-8");
  });

  afterEach(() => {
    vi.mocked(rename).mockReset();
    vi.mocked(rename).mockImplementation(real.rename);
    vi.mocked(link).mockReset();
    vi.mocked(link).mockImplementation(real.link);
    vi.mocked(stat).mockReset();
    vi.mocked(stat).mockImplementation(real.stat);
  });

  it("looks again, moving nothing, when the lock was replaced after it was read", async () => {
    const other = `${process.ppid}\n`;
    vi.mocked(stat).mockImplementationOnce(async (target, options) => {
      // Another run took the dead lock over between this one reading it and taking it over. The new file is made
      // before the old one goes, so it can't reuse its inode.
      await writeFile(`${path}.other`, other, "utf-8");
      await real.rename(`${path}.other`, path);
      return real.stat(target, options);
    });
    await expect(withSyncLock(async () => {}, path)).rejects.toThrow(`(pid ${process.ppid})`);
    expect(vi.mocked(rename)).not.toHaveBeenCalled();
    expect(await readFile(path, "utf-8")).toBe(other);
    expect(await readdir(dir)).toEqual(["3dfp-sync.lock"]);
  });

  it("puts back the lock another run took meanwhile, and refuses, naming that run", async () => {
    const other = `${process.ppid}\n`;
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      // Another run took the dead lock over just before this one moves it aside.
      await unlink(from);
      await writeFile(from, other, "utf-8");
      return real.rename(from, to);
    });
    let ran = false;
    const taking = withSyncLock(async () => {
      ran = true;
    }, path);
    await expect(taking).rejects.toThrow(SyncLockedError);
    await expect(taking).rejects.toThrow(`(pid ${process.ppid})`);
    expect(ran).toBe(false);
    expect(await readFile(path, "utf-8")).toBe(other);
    expect(await readdir(dir)).toEqual(["3dfp-sync.lock"]);
  });

  it("takes it over when the moved lock is still the dead holder's", async () => {
    expect(await withSyncLock(async () => readFile(path, "utf-8"), path)).toBe(`${process.pid}\n`);
    expect(vi.mocked(rename)).toHaveBeenCalledTimes(1);
    expect(await readdir(dir)).toEqual([]);
  });

  it("puts back the other run's lock where the filesystem has no hard links", async () => {
    noHardLinks("EPERM");
    const other = `${process.ppid}\n`;
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      await unlink(from);
      await writeFile(from, other, "utf-8");
      return real.rename(from, to);
    });
    await expect(withSyncLock(async () => {}, path)).rejects.toThrow(`(pid ${process.ppid})`);
    expect(await readFile(path, "utf-8")).toBe(other);
    expect(await readdir(dir)).toEqual(["3dfp-sync.lock"]);
  });
});

describe("a filesystem without hard links", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = join(await mkdtemp(join(tmpdir(), "bh-lock-nolink-")), "nested");
    path = join(dir, "3dfp-sync.lock");
  });

  afterEach(() => {
    vi.mocked(link).mockReset();
    vi.mocked(link).mockImplementation(real.link);
  });

  it.each(["EPERM", "ENOTSUP", "EXDEV", "ENOSYS"])(
    "makes the lock exclusively instead when link fails with %s",
    async (code) => {
      noHardLinks(code);
      expect(await withSyncLock(async () => readFile(path, "utf-8"), path)).toBe(
        `${process.pid}\n`,
      );
      await expect(readFile(path, "utf-8")).rejects.toThrow(/ENOENT/);
      expect(await readdir(dir)).toEqual([]);
    },
  );

  it("removes the lock it made when writing its pid fails", async () => {
    noHardLinks("EPERM");
    vi.mocked(open).mockImplementationOnce(async (target, flags, mode) => {
      const file = await real.open(target, flags, mode);
      file.writeFile = async () => {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
        });
      };
      return file;
    });
    await expect(withSyncLock(async () => "never", path)).rejects.toThrow(/ENOSPC/);
    await expect(readFile(path, "utf-8")).rejects.toThrow(/ENOENT/);
    vi.mocked(open).mockImplementation(real.open);
  });

  it("still refuses while a live run holds it", async () => {
    noHardLinks("EPERM");
    await mkdir(dir, { recursive: true });
    await writeFile(path, `${process.ppid}\n`, "utf-8");
    await expect(withSyncLock(async () => {}, path)).rejects.toThrow(SyncLockedError);
    expect(await readFile(path, "utf-8")).toBe(`${process.ppid}\n`);
  });

  it("still takes over a dead holder's lock", async () => {
    noHardLinks("EPERM");
    await mkdir(dir, { recursive: true });
    await writeFile(path, "99999999\n", "utf-8");
    expect(await withSyncLock(async () => "ran", path)).toBe("ran");
  });

  it("passes other link errors on", async () => {
    noHardLinks("EIO");
    await expect(withSyncLock(async () => {}, path)).rejects.toThrow(/EIO/);
  });
});
