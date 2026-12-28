// ABOUTME: Reads 3DFP spools' tags one by one (only GET /my/spools/{short_code} has them, a call each) for pairing.
// ABOUTME: Keeps each tag with the spool's updated_at, so it's read again only once the spool changes on 3DFP.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { QuotaError } from "./apiQuota.js";
import { writeAtomic } from "./atomicWrite.js";
import { errorMessage } from "./errors.js";
import {
  type FilamentProfilesClient,
  FilamentProfilesError,
  type TdfpSpool,
} from "./filamentProfiles.js";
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
  /** Spools whose tag was read. */
  read: number;
  /** Calls made, failed ones included. */
  calls: number;
  failed: number;
  /** Spools not read this run: past the cap, or after reading stopped. */
  left: number;
  /** Why reading stopped: the quota, the key or access, or no answer. */
  stopped: string | null;
  /** Why the tags read couldn't be kept for the next run. */
  warning: string | null;
}

/** Errors about the account or the connection, which every other read would meet too. */
export const stopsReading = (err: unknown): boolean =>
  err instanceof QuotaError ||
  (err instanceof FilamentProfilesError &&
    (err.status === null || [401, 402, 408, 429].includes(err.status)));

/**
 * Reads the tags of `codes` (at most `max`), keeping each with its spool's updated_at from `spools`, which are also
 * the only spools kept.
 */
export async function readTags(
  client: FilamentProfilesClient,
  codes: readonly string[],
  options: { account: string; spools: readonly TdfpSpool[]; path?: string; max?: number },
): Promise<TagReads> {
  const path = options.path ?? tagsCachePath();
  const listed = new Map(options.spools.map((spool) => [spool.shortCode, spool]));
  const result: TagReads = {
    tags: new Map(),
    read: 0,
    calls: 0,
    failed: 0,
    left: codes.length,
    stopped: null,
    warning: null,
  };
  for (const code of codes.slice(0, options.max ?? MAX_TAG_READS)) {
    try {
      // The quota is checked before the call: a QuotaError makes none.
      const spool = await client.getSpool(code);
      result.calls += 1;
      result.left -= 1;
      result.read += 1;
      result.tags.set(code, spool.bambuTagId ?? null);
    } catch (err) {
      if (!(err instanceof QuotaError)) {
        result.calls += 1;
        result.left -= 1;
      }
      if (stopsReading(err)) {
        result.stopped = errorMessage(err);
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
    const tags = Object.fromEntries([...saved].filter(([code]) => listed.has(code)));
    try {
      await writeAtomic(path, `${JSON.stringify({ account: options.account, tags }, null, 2)}\n`, {
        mode: 0o600,
      });
    } catch (err) {
      result.warning = `the tags read couldn't be kept: ${errorMessage(err)}`;
    }
  }
  return result;
}
