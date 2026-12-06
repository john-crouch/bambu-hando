// ABOUTME: Pairs SpoolEase spools with 3DFP spools of one filament by evidence (B2): tag, assigned location, weight, dates.
// ABOUTME: A pair is made only when the evidence picks each side for the other; "pair them any way" pairs what's left.

import type { TdfpSpool } from "./filamentProfiles.js";
import type { SpoolRecord } from "./spoolease.js";
import { remainingGrams } from "./spoolInventory.js";
import type { LocationMapping } from "./spoolLinks.js";

/** Evidence that tells physical spools of one filament apart, strongest first. */
export type Evidence = "tag" | "location" | "weight" | "date";
export const EVIDENCE: readonly Evidence[] = ["tag", "location", "weight", "date"];

/** Grams by which the closest weight must beat the next for weight to pair two spools (as WEIGHT_TOLERANCE_G). */
export const WEIGHT_MARGIN_G = 5;
/** Whole days by which the closest purchase date must beat the next: a day either way is a time zone's doing. */
export const DATE_MARGIN_DAYS = 2;

export interface PairingFacts {
  /** 3DFP spools' tags as read one by one: null when the spool has none. */
  tags: ReadonlyMap<string, string | null>;
  /** SpoolEase assigned location → the 3DFP saved location it stands for. */
  locations: readonly LocationMapping[];
}

/** A pair, and the evidence that made it: null for the only fit either way, "any" for pairing any way. */
export interface Pairing {
  tdfp: TdfpSpool;
  by: Evidence | "any" | null;
}

const squash = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");

/** A 3DFP spool's tag: as read, else as its list entry has it; undefined while unknown. */
export function tdfpTag(tdfp: TdfpSpool, facts: PairingFacts): string | null | undefined {
  if (facts.tags.has(tdfp.shortCode)) return facts.tags.get(tdfp.shortCode) ?? null;
  if (tdfp.bambuTagId !== undefined) return tdfp.bambuTagId;
  // Inferred: the list's properties sometimes carry the tag (docs/assumptions.md).
  const uid = tdfp.spoolProperties?.bambu_tag_uid;
  return typeof uid === "string" && uid ? uid : undefined;
}

/** The 3DFP location a SpoolEase spool's assigned location stands for; null when it has none. */
function assignedAs(spool: SpoolRecord, facts: PairingFacts): string | null {
  const assigned = spool.assignedLocation?.trim();
  if (!assigned) return null;
  const mapped = facts.locations.find((m) => squash(m.spoolease) === squash(assigned));
  return squash(mapped?.tdfp ?? assigned) || null;
}

const DAY_S = 86_400;
const purchaseDay = (tdfp: TdfpSpool): number | null => {
  const date = tdfp.spoolProperties?.purchase_date;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(date)) return null;
  const at = Date.parse(`${date.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(at) ? null : at / 1000 / DAY_S;
};
const addedDay = (spool: SpoolRecord): number | null =>
  spool.addedTime === null ? null : Math.floor(spool.addedTime / DAY_S);

/** Whether a pair matches (tag, location) or how far apart it is (weight, date); null when unknown. */
function measure(kind: Evidence, spool: SpoolRecord, tdfp: TdfpSpool, facts: PairingFacts) {
  switch (kind) {
    case "tag": {
      const tag = tdfpTag(tdfp, facts);
      return Boolean(spool.tagId && tag && spool.tagId.toUpperCase() === tag.toUpperCase());
    }
    case "location": {
      const at = assignedAs(spool, facts);
      return at !== null && tdfp.location !== null && at === squash(tdfp.location);
    }
    case "weight": {
      const grams = remainingGrams(spool);
      return grams === null ? null : Math.abs(grams - tdfp.remainingGrams);
    }
    case "date": {
      const added = addedDay(spool);
      const bought = purchaseDay(tdfp);
      return added === null || bought === null ? null : Math.abs(added - bought);
    }
  }
}

/**
 * The one item the evidence picks: the only one matching, or the closest by more than the margin with every
 * distance known. A lone item is picked as it is: the other side decides.
 */
function pick<T>(kind: Evidence, items: readonly T[], of: (item: T) => boolean | number | null) {
  if (items.length === 1) return items[0] ?? null;
  const values = items.map(of);
  if (kind === "tag" || kind === "location") {
    const matching = items.filter((_, i) => values[i] === true);
    return matching.length === 1 ? (matching[0] ?? null) : null;
  }
  if (values.some((value) => typeof value !== "number")) return null;
  const order = items
    .map((item, i) => ({ item, at: values[i] as number }))
    .sort((a, b) => a.at - b.at);
  const [best, next] = order;
  if (!best || !next) return null;
  const margin = next.at - best.at;
  return (kind === "weight" ? margin > WEIGHT_MARGIN_G : margin >= DATE_MARGIN_DAYS)
    ? best.item
    : null;
}

/**
 * Pairs spools with the 3DFP spools that fit them (`fits`, by SpoolEase ID) while something tells them apart: the
 * only fit either way, else the strongest evidence that picks each side for the other. What's left stays unpaired.
 */
export function pairByEvidence(
  spools: readonly SpoolRecord[],
  fits: ReadonlyMap<string, readonly TdfpSpool[]>,
  facts: PairingFacts,
): Map<string, Pairing> {
  const pairs = new Map<string, Pairing>();
  const left = new Map(spools.map((spool) => [spool.id, [...(fits.get(spool.id) ?? [])]]));
  const suitors = (tdfp: TdfpSpool) =>
    spools.filter((spool) => left.get(spool.id)?.some((t) => t.shortCode === tdfp.shortCode));

  const round = (): [SpoolRecord, TdfpSpool, Pairing["by"]][] => {
    const only: [SpoolRecord, TdfpSpool, null][] = [];
    for (const spool of spools) {
      const [one, ...more] = left.get(spool.id) ?? [];
      if (one && !more.length && suitors(one).length === 1) only.push([spool, one, null]);
    }
    if (only.length) return only;
    for (const kind of EVIDENCE) {
      const found: [SpoolRecord, TdfpSpool, Evidence][] = [];
      for (const spool of spools) {
        const candidates = left.get(spool.id) ?? [];
        if (!candidates.length) continue;
        const tdfp = pick(kind, candidates, (t) => measure(kind, spool, t, facts));
        if (!tdfp) continue;
        const back = pick(kind, suitors(tdfp), (s) => measure(kind, s, tdfp, facts));
        if (back?.id === spool.id) found.push([spool, tdfp, kind]);
      }
      if (found.length) return found;
    }
    return [];
  };

  for (let found = round(); found.length; found = round())
    for (const [spool, tdfp, by] of found) {
      pairs.set(spool.id, { tdfp, by });
      left.delete(spool.id);
      for (const [id, candidates] of left)
        left.set(
          id,
          candidates.filter((t) => t.shortCode !== tdfp.shortCode),
        );
    }
  return pairs;
}

/** "Pair them any way": the closest weights first (unknown last), then in the spools' order; extras stay unpaired. */
export function pairAnyWay(
  spools: readonly SpoolRecord[],
  fits: ReadonlyMap<string, readonly TdfpSpool[]>,
): Map<string, Pairing> {
  const options = spools.flatMap((spool, index) =>
    (fits.get(spool.id) ?? []).map((tdfp) => {
      const grams = remainingGrams(spool);
      const apart =
        grams === null ? Number.POSITIVE_INFINITY : Math.abs(grams - tdfp.remainingGrams);
      return { spool, tdfp, apart, index };
    }),
  );
  options.sort(
    (a, b) =>
      a.apart - b.apart || a.index - b.index || a.tdfp.shortCode.localeCompare(b.tdfp.shortCode),
  );
  const pairs = new Map<string, Pairing>();
  const taken = new Set<string>();
  for (const { spool, tdfp } of options) {
    if (pairs.has(spool.id) || taken.has(tdfp.shortCode)) continue;
    pairs.set(spool.id, { tdfp, by: "any" });
    taken.add(tdfp.shortCode);
  }
  return pairs;
}
