// ABOUTME: What `bambu-hando 3dfp sync` and the TUI's 3DFP sync page share: reading both sides and the link book, planning
// ABOUTME: (reading the 3DFP tags a plan needs, a call each), and applying a plan, then saving the links it leaves.

import type { QuotaState } from "./apiQuota.js";
import type { FilamentCatalog } from "./filamentCatalog.js";
import type { TdfpSpool } from "./filamentProfiles.js";
import { forgetSpools, mySpools } from "./filamentProfilesCache.js";
import type { FilamentProfilesConnection } from "./filamentProfilesConnect.js";
import type { Evidence } from "./spoolEvidence.js";
import { SpoolEaseClient, type SpoolEaseConnection, type SpoolRecord } from "./spoolease.js";
import { remainingGrams } from "./spoolInventory.js";
import { type LinkBook, linksPath, loadBook, saveBook } from "./spoolLinks.js";
import {
  type AppliedSync,
  applySync,
  planSync,
  type RowOutcome,
  type SyncChoices,
  type SyncPlan,
  type SyncRow,
} from "./spoolSync.js";
import { checkKey } from "./sync.js";
import { cachedTags, readTags, type TagReads } from "./tdfpTags.js";

/** Catalog filaments looked at for one spool: the planner keeps those that fit. */
const CATALOG_LOOKUP = 1000;

/** What a sync plans from: both sides' spools, the book kept for this account and console, and the tags known. */
export interface SyncBasis {
  account: string;
  /** The console's host: the book is kept per account and host. */
  host: string;
  spoolease: SpoolRecord[];
  tdfp: TdfpSpool[];
  /** The 3DFP list came from the cache: no API call. */
  fromCache: boolean;
  fetchedAt: Date;
  book: LinkBook;
  /** The link file couldn't be read (it's set aside on the next save). */
  linkWarning: string | null;
  linkedElsewhere: Set<string>;
  /** 3DFP spools' tags as read one by one; reading more adds to it. */
  tags: Map<string, string | null>;
}

/** Checks the console's key first (a wrong key reads as no spools), then reads both sides, the book and the tags kept. */
export async function readSyncBasis(
  api: FilamentProfilesConnection,
  connection: SpoolEaseConnection,
  options: { refresh?: boolean } = {},
): Promise<SyncBasis> {
  const client = new SpoolEaseClient(connection);
  await checkKey(client);
  const spoolease = await client.listSpools();
  const listed = await mySpools(api.client, {
    account: api.account,
    refresh: options.refresh ?? false,
  });
  const { book, warning, linkedElsewhere } = await loadBook(
    linksPath(),
    api.account,
    connection.host,
  );
  return {
    account: api.account,
    host: connection.host,
    spoolease,
    tdfp: listed.spools,
    fromCache: listed.fromCache,
    fetchedAt: listed.fetchedAt,
    book,
    linkWarning: warning,
    linkedElsewhere,
    tags: await cachedTags(api.account, listed.spools),
  };
}

/** The plan for these answers, from what's read: no API call. Throws SyncPlanError for an answer that doesn't fit. */
export function planWith(
  basis: SyncBasis,
  choices: SyncChoices,
  catalog: FilamentCatalog,
  now: Date,
): SyncPlan {
  const brandKeys = catalog.brandKeys();
  return planSync({
    spoolease: basis.spoolease,
    tdfp: basis.tdfp,
    links: basis.book.links,
    answers: basis.book.answers,
    filaments: basis.book.filaments,
    brandAliases: basis.book.brandAliases,
    locations: basis.book.locations,
    tags: basis.tags,
    choices,
    // By the brand as SpoolEase spells it, and as the catalog does where an alias makes them one (B6).
    filamentsFor: (spool, brand) => {
      const found = catalog.search({ words: `${spool.brand} ${spool.material}` }, CATALOG_LOOKUP);
      const aliased = brandKeys
        .filter((key) => brand(key) === brand(spool.brand))
        .flatMap((key) => catalog.search({ brand: key, words: spool.material }, CATALOG_LOOKUP));
      return [...new Map([...found, ...aliased].map((f) => [f.id, f])).values()];
    },
    filamentById: (id) => catalog.get(id)?.filament ?? null,
    canonicalFilament: (id) => catalog.get(id)?.filament.id ?? id,
    linkedElsewhere: basis.linkedElsewhere,
    now,
  });
}

/**
 * Plans, and when spools of one filament nothing else tells apart need their 3DFP tags (A2), reads them (a call each,
 * at most MAX_TAG_READS) into the basis and plans again. reads is null when no tag was needed.
 */
export async function planReadingTags(
  api: FilamentProfilesConnection,
  basis: SyncBasis,
  choices: SyncChoices,
  catalog: FilamentCatalog,
  now: Date,
): Promise<{ plan: SyncPlan; reads: TagReads | null }> {
  const plan = planWith(basis, choices, catalog, now);
  if (!plan.tagReads.length) return { plan, reads: null };
  const reads = await readTags(api.client, plan.tagReads, {
    account: api.account,
    spools: basis.tdfp,
  });
  for (const [code, tag] of reads.tags) basis.tags.set(code, tag);
  return { plan: reads.tags.size ? planWith(basis, choices, catalog, now) : plan, reads };
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** What reading tags did, for people: the reads and calls, why they stopped, what's left for the next run. */
export function tagNoteLines(reads: TagReads | null): string[] {
  if (!reads) return [];
  const notes: string[] = [];
  if (reads.calls) {
    const failed = reads.failed ? `, ${reads.failed} failed` : "";
    notes.push(
      `Read the tags of ${plural(reads.read, "3DFP spool")} to tell them apart (${plural(reads.calls, "API call")}${failed}).`,
    );
  }
  if (reads.stopped) notes.push(`Tags not read: ${reads.stopped}. The spools below stay asked.`);
  else if (reads.left) notes.push(`${plural(reads.left, "more tag")} to read on the next run.`);
  if (reads.warning) notes.push(`Warning: ${reads.warning}.`);
  return notes;
}

/**
 * What applying a plan would write, as text: two plans with the same signature make the same changes. A plan re-read
 * before applying is applied only when it matches the one shown.
 */
export function planSignature(plan: SyncPlan): string {
  const rows = plan.rows.map((row) => {
    switch (row.kind) {
      case "linked":
        return [row.kind, row.spool.id, row.tdfp.shortCode, row.before === null, row.patch];
      case "add":
        return [row.kind, row.spool.id, row.filamentId, row.grams, row.tag, row.note ?? null];
      case "replace":
        return [row.kind, row.spool.id, row.old.shortCode, row.filamentId, row.grams, row.note];
      case "unlinked":
        return [row.kind, row.link.spoolease, row.link.tdfp, row.reason, row.patch];
      case "zero":
        return [row.kind, row.tdfp.shortCode, row.patch];
      default:
        return null;
    }
  });
  return JSON.stringify({ rows: rows.filter(Boolean), answers: plan.answers.length });
}

/** The two records a row's change is about, as a failure names them: "#1 ↔ ABC123", "#1", "ABC123". */
export function outcomeTarget(row: SyncRow): string {
  switch (row.kind) {
    case "linked":
      return `#${row.spool.id} ↔ ${row.tdfp.shortCode}`;
    case "add":
      return `#${row.spool.id}`;
    case "replace":
      return `#${row.spool.id} ↔ ${row.old.shortCode}`;
    case "zero":
      return row.tdfp.shortCode;
    case "unlinked":
      return `#${row.link.spoolease} ↔ ${row.link.tdfp}`;
    default:
      return "";
  }
}

/**
 * Applies a plan (after making sure the quota has its calls, when it changes anything), saves the links it leaves and
 * what the plan learned, and marks the 3DFP list stale after a write. setAside is where an unreadable link file went.
 */
export async function applyPlan(
  api: FilamentProfilesConnection,
  basis: SyncBasis,
  plan: SyncPlan,
  onOutcome?: (outcome: RowOutcome) => void,
): Promise<{ applied: AppliedSync; setAside: string | null }> {
  if (plan.changes > 0) await api.ledger.ensure(plan.calls);
  const applied = await applySync(plan, api.client, onOutcome);
  const setAside = await saveBook(linksPath(), basis.account, basis.host, {
    links: applied.links,
    filaments: applied.filaments,
    brandAliases: plan.brandAliases,
    answers: plan.answers,
  });
  if (applied.outcomes.some((outcome) => outcome.ok || outcome.created)) await forgetSpools();
  return { applied, setAside };
}

/** A SpoolEase spool's name: brand, material, type and color. */
export const seName = (spool: SpoolRecord): string =>
  [spool.brand, spool.material, spool.subtype, spool.colorName].filter(Boolean).join(" ");

/** A 3DFP spool's name: brand, material, type and color. */
export const tdName = (spool: TdfpSpool): string =>
  [spool.brand, spool.material, spool.materialType, spool.color].filter(Boolean).join(" ");

/** Why a pair of several spools of one filament was made. */
export const EVIDENCE_WHY: Record<Evidence | "rest" | "any", string> = {
  tag: "same tag",
  location: "same location",
  weight: "closest weight",
  date: "added closest to its purchase date",
  rest: "the only one left once the others were paired",
  any: "paired any way, as answered",
};

/** A Unix time's UTC day; null for one no date can hold. */
const day = (seconds: number): string | null => {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
};

/** What tells a SpoolEase spool apart from others of its filament: "564 g, belongs on Shelf, added 2026-10-30". */
export function spoolFacts(spool: SpoolRecord): string {
  const grams = remainingGrams(spool);
  const added = spool.addedTime === null ? null : day(spool.addedTime);
  return [
    grams === null ? "weight unknown" : `${grams} g`,
    spool.assignedLocation ? `belongs on ${spool.assignedLocation}` : null,
    added ? `added ${added}` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** What tells a 3DFP spool apart from others of its filament: "564 g, on Shelf, bought 2026-10-28". */
export function tdfpFacts(tdfp: TdfpSpool): string {
  const bought = tdfp.spoolProperties?.purchase_date;
  return [
    `${tdfp.remainingGrams} g`,
    tdfp.location ? `on ${tdfp.location}` : null,
    typeof bought === "string" && bought ? `bought ${bought.slice(0, 10)}` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** "898 of 1000 left this month", or null before the first call. */
export function quotaLeft(quota: QuotaState): string | null {
  return quota.remaining === null || quota.limit === null
    ? null
    : `${quota.exact ? "" : "about "}${quota.remaining} of ${quota.limit} left this month`;
}
