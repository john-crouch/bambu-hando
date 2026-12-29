// ABOUTME: Pairs SpoolEase spools with 3DFP spools of one filament by evidence (B2): tag, assigned location, weight, dates.
// ABOUTME: A pair is made only when the evidence picks each side for the other; "pair them any way" pairs what's left.

import type { TdfpSpool } from "./filamentProfiles.js";
import { BAMBU_LAB_ORIGIN, type SpoolRecord } from "./spoolease.js";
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

/**
 * A pair, and what made it: null for the only fit either way from the start, "rest" for the only one left once
 * others were paired, "any" for pairing any way.
 */
export interface Pairing {
  tdfp: TdfpSpool;
  by: Evidence | "rest" | "any" | null;
}

/** A location's name as compared: letters and digits of any script, lowercase; a name without any, as it is. */
export function squashLocation(name: string): string {
  const text = name.normalize("NFC").trim().toLowerCase();
  return text.replace(/[^\p{L}\p{M}\p{N}]/gu, "") || text;
}

/** A 3DFP spool's tag: as read, else as its entry has it; undefined while unknown. */
export function tdfpTag(tdfp: TdfpSpool, facts: PairingFacts): string | null | undefined {
  if (facts.tags.has(tdfp.shortCode)) return facts.tags.get(tdfp.shortCode) ?? null;
  return tdfp.bambuTagId;
}

const sameTag = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase();

/**
 * The tag UIDs SpoolEase holds for a spool: one, or several joined with ";" (a Bambu Lab spool has a tag on each side).
 * One struck out as "-<uid>" is left out: SpoolEase does that when another spool takes the tag (store.rs).
 */
export function tagUids(tagId: string): string[] {
  return tagId
    .split(";")
    .map((uid) => uid.trim())
    .filter((uid) => uid && !uid.startsWith("-"));
}

/** The tag written to the 3DFP spool's bambu_tag_id: the spool's first; null when it has none. */
export const tagToWrite = (spool: SpoolRecord): string | null => tagUids(spool.tagId)[0] ?? null;

/** One of the spool's tags is this one. */
export function holdsTag(spool: SpoolRecord, tag: string | null | undefined): boolean {
  return tagsHold(spool.tagId, tag);
}

/** Whether SpoolEase's tag field (`tagId`, every side) holds this tag. */
export function tagsHold(tagId: string, tag: string | null | undefined): boolean {
  return Boolean(tag && tagUids(tagId).some((uid) => sameTag(uid, tag)));
}

/** The tag uid 3DFP's spool list carries in the spool's properties; null when none. */
export function propertiesTag(tdfp: TdfpSpool): string | null {
  const uid = tdfp.spoolProperties?.bambu_tag_uid;
  return typeof uid === "string" && uid ? uid : null;
}

/**
 * The list's properties sometimes carry a tag uid (inferred to be the tag, docs/assumptions.md): taken as a match,
 * never as a mismatch, since the field the sync writes is `bambu_tag_id`.
 */
function uidMatches(spool: SpoolRecord, tdfp: TdfpSpool): boolean {
  return holdsTag(spool, propertiesTag(tdfp));
}

/**
 * Every tag the spool has is known: a Bambu Lab spool has one on each side, and SpoolEase often read only one, so
 * another tag on 3DFP's side may be the other one.
 */
const knowsEveryTag = (spool: SpoolRecord): boolean =>
  spool.dataOrigin !== BAMBU_LAB_ORIGIN || tagUids(spool.tagId).length > 1;

/** Both tags known and different: never the same physical spool. */
export function tagsDiffer(spool: SpoolRecord, tdfp: TdfpSpool, facts: PairingFacts): boolean {
  const tag = tdfpTag(tdfp, facts);
  return Boolean(
    tagUids(spool.tagId).length &&
      tag &&
      knowsEveryTag(spool) &&
      !holdsTag(spool, tag) &&
      !uidMatches(spool, tdfp),
  );
}

/** The 3DFP location a SpoolEase spool's assigned location stands for; null when it has none. */
function assignedAs(spool: SpoolRecord, facts: PairingFacts): string | null {
  const assigned = spool.assignedLocation?.trim();
  if (!assigned) return null;
  const mapped = facts.locations.find(
    (m) => squashLocation(m.spoolease) === squashLocation(assigned),
  );
  return squashLocation(mapped?.tdfp ?? assigned) || null;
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
      return holdsTag(spool, tdfpTag(tdfp, facts)) || uidMatches(spool, tdfp);
    }
    case "location": {
      const at = assignedAs(spool, facts);
      return at !== null && tdfp.location !== null && at === squashLocation(tdfp.location);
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
  // A 3DFP spool with another tag is never this spool, however close the rest.
  const left = new Map(
    spools.map((spool) => [
      spool.id,
      (fits.get(spool.id) ?? []).filter((tdfp) => !tagsDiffer(spool, tdfp, facts)),
    ]),
  );
  const suitors = (tdfp: TdfpSpool) =>
    spools.filter((spool) => left.get(spool.id)?.some((t) => t.shortCode === tdfp.shortCode));
  // Spools with a choice to make from the start: their only fit later on is what tags or other pairs left.
  const fitsOf = (tdfp: TdfpSpool) =>
    spools.filter((spool) => fits.get(spool.id)?.some((t) => t.shortCode === tdfp.shortCode));
  const contested = new Set(
    spools
      .filter((spool) => {
        const candidates = fits.get(spool.id) ?? [];
        return candidates.length > 1 || candidates.some((t) => fitsOf(t).length > 1);
      })
      .map((spool) => spool.id),
  );

  const round = (): [SpoolRecord, TdfpSpool, Pairing["by"]][] => {
    const only: [SpoolRecord, TdfpSpool, "tag" | "rest" | null][] = [];
    for (const spool of spools) {
      const [one, ...more] = left.get(spool.id) ?? [];
      if (one && !more.length && suitors(one).length === 1)
        only.push([
          spool,
          one,
          !contested.has(spool.id) ? null : measure("tag", spool, one, facts) ? "tag" : "rest",
        ]);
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

/**
 * The 3DFP spools whose tags, read, could tell a spool with a tag from its rivals: the candidates of a spool that had
 * a choice to make, whose tag is unknown, unless the spool was paired by its tag.
 */
export function tagsWorthReading(
  spools: readonly SpoolRecord[],
  fits: ReadonlyMap<string, readonly TdfpSpool[]>,
  pairs: ReadonlyMap<string, Pairing>,
  facts: PairingFacts,
): string[] {
  const suitors = new Map<string, number>();
  for (const spool of spools)
    for (const tdfp of fits.get(spool.id) ?? [])
      suitors.set(tdfp.shortCode, (suitors.get(tdfp.shortCode) ?? 0) + 1);
  const codes = spools.flatMap((spool) => {
    const candidates = fits.get(spool.id) ?? [];
    const choice =
      candidates.length > 1 || candidates.some((t) => (suitors.get(t.shortCode) ?? 0) > 1);
    if (!tagUids(spool.tagId).length || !choice || pairs.get(spool.id)?.by === "tag") return [];
    return candidates
      .filter((tdfp) => tdfpTag(tdfp, facts) === undefined && !uidMatches(spool, tdfp))
      .map((tdfp) => tdfp.shortCode);
  });
  return [...new Set(codes)].sort();
}

/** How many of the spools can be paired at once, each with one of its options. */
function mostPairs(options: ReadonlyMap<string, readonly string[]>): number {
  const holder = new Map<string, string>();
  const place = (id: string, tried: Set<string>): boolean => {
    for (const code of options.get(id) ?? []) {
      if (tried.has(code)) continue;
      tried.add(code);
      const held = holder.get(code);
      if (held !== undefined && !place(held, tried)) continue;
      holder.set(code, id);
      return true;
    }
    return false;
  };
  return [...options.keys()].filter((id) => place(id, new Set())).length;
}

/**
 * "Pair them any way": as many as can be, the closest weights first (unknown last), then in the spools' order; extras
 * stay unpaired.
 */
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
  const free = (spool: SpoolRecord): string[] =>
    (fits.get(spool.id) ?? []).map((t) => t.shortCode).filter((code) => !taken.has(code));
  const most = mostPairs(new Map(spools.map((spool) => [spool.id, free(spool)])));
  for (const { spool, tdfp } of options) {
    if (pairs.has(spool.id) || taken.has(tdfp.shortCode)) continue;
    // A pair that would leave another spool without one it could have waits.
    const others = new Map(
      spools
        .filter((other) => other.id !== spool.id && !pairs.has(other.id))
        .map((other) => [other.id, free(other).filter((code) => code !== tdfp.shortCode)]),
    );
    if (pairs.size + 1 + mostPairs(others) < most) continue;
    pairs.set(spool.id, { tdfp, by: "any" });
    taken.add(tdfp.shortCode);
  }
  return pairs;
}
