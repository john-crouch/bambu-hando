// ABOUTME: Tests the sync lock's takeover when another run takes a dead holder's lock first, in the narrow window
// ABOUTME: between reading it and moving it aside: rename is mocked once to make that happen every time.

import type * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SyncLockedError, withSyncLock } from "../src/syncLock.js";

const real = await vi.importActual<typeof fs>("node:fs/promises");

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

const { rename } = await import("node:fs/promises");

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
});
