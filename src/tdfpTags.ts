// ABOUTME: Reads 3DFP spools' tags one by one (only GET /my/spools/{short_code} has them, a call each) for pairing.
// ABOUTME: Keeps each tag with the spool's updated_at, so it's read again only once the spool changes on 3DFP.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { QuotaError } from "./apiQuota.js";
import { writeAtomic } from "./atomicWrite.js";
import type { FilamentProfilesClient, TdfpSpool } from "./filamentProfiles.js";
import { cacheDir } from "./paths.js";

/** Tag reads a sync makes at most: the rest wait for the next run, the reads so far being kept. */
export const MAX_TAG_READS = 25;

export function tagsCachePath(): string {
  return join(cacheDir(), "3dfp", "tags.json");
}

interface SavedTag {
  tag: string | null;
  updatedAt: string;
}

async function readSaved(path: string, account: string): Promise<Map<string, SavedTag>> {
  try {
    const saved = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>;
    if (saved.account !== account || typeof saved.tags !== "object" || saved.tags === null)
      return new Map();
    return new Map(
      Object.entries(saved.tags as Record<string, unknown>).flatMap(([code, raw]) => {
        const entry = raw as Partial<SavedTag> | null;
        const tag = entry?.tag;
        return entry &&
          typeof entry.updatedAt === "string" &&
          (tag === null || typeof tag === "string")
          ? [[code, { tag, updatedAt: entry.updatedAt }]]
          : [];
      }),
    );
  } catch {
    return new Map();
  }
}

/** The tags kept for spools still as they were when read. */
export async function cachedTags(
  account: string,
  spools: readonly TdfpSpool[],
  path = tagsCachePath(),
): Promise<Map<string, string | null>> {
  const saved = await readSaved(path, account);
  return new Map(
    spools.flatMap((spool) => {
      const entry = saved.get(spool.shortCode);
      return entry && entry.updatedAt === spool.updatedAt ? [[spool.shortCode, entry.tag]] : [];
    }),
  );
}

export interface TagReads {
  /** The tags read (null: the spool has none). */
  tags: Map<string, string | null>;
  /** Calls made, failed ones included. */
  read: number;
  failed: number;
  /** Why reading stopped early: the quota. */
  stopped: string | null;
}

/** Reads the tags of `codes` (at most `max`), keeping each with its spool's updated_at from `spools`. */
export async function readTags(
  client: FilamentProfilesClient,
  codes: readonly string[],
  options: { account: string; spools: readonly TdfpSpool[]; path?: string; max?: number },
): Promise<TagReads> {
  const path = options.path ?? tagsCachePath();
  const listed = new Map(options.spools.map((spool) => [spool.shortCode, spool]));
  const result: TagReads = { tags: new Map(), read: 0, failed: 0, stopped: null };
  for (const code of codes.slice(0, options.max ?? MAX_TAG_READS)) {
    try {
      result.read += 1;
      const spool = await client.getSpool(code);
      result.tags.set(code, spool.bambuTagId ?? null);
    } catch (err) {
      if (err instanceof QuotaError) {
        result.read -= 1;
        result.stopped = err.message;
        break;
      }
      result.failed += 1;
    }
  }
  if (result.tags.size) {
    const saved = await readSaved(path, options.account);
    for (const [code, tag] of result.tags) {
      const updatedAt = listed.get(code)?.updatedAt;
      if (updatedAt) saved.set(code, { tag, updatedAt });
    }
    const tags = Object.fromEntries(saved);
    await writeAtomic(path, `${JSON.stringify({ account: options.account, tags }, null, 2)}\n`, {
      mode: 0o600,
    });
  }
  return result;
}
