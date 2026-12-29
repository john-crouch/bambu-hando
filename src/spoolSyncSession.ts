// ABOUTME: What `bambu-hando 3dfp sync` and the TUI's 3DFP sync page share: reading both sides and the link book, planning
// ABOUTME: (reading the 3DFP tags a plan needs, a call each), and applying a plan, then saving the links it leaves.

import { QuotaError, type QuotaState } from "./apiQuota.js";
import { errorMessage } from "./errors.js";
import { type FilamentCatalog, STALE_AFTER_DAYS } from "./filamentCatalog.js";
import { searchOnline } from "./filamentCatalogSync.js";
import { type FilamentPage, FilamentProfilesError, type TdfpSpool } from "./filamentProfiles.js";
import { forgetSpools, mySpools } from "./filamentProfilesCache.js";
import type { FilamentProfilesConnection } from "./filamentProfilesConnect.js";
import type { Evidence } from "./spoolEvidence.js";
import {
  SpoolEaseClient,
  type SpoolEaseConnection,
  type SpoolRecord,
  UNNAMED_COLOR,
} from "./spoolease.js";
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
import { cachedTags, readTags, stopsReading, type TagReads } from "./tdfpTags.js";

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
    cleanups: basis.book.cleanups,
    now,
  });
}

/** Online catalog search calls a sync makes at most, pages included: the rest wait for the next run. */
export const MAX_CATALOG_SEARCHES = 5;

/** The longest q 3DFP's filament search takes, and the most results a page and pages a search give. */
const MAX_QUERY = 100;
const PAGE_SIZE = 50;
const MAX_PAGES = 20;

/** What 3DFP is searched for when nothing in the catalog fits a spool: its brand, material and type, never its color. */
export const catalogQuery = (spool: SpoolRecord): string =>
  [spool.brand, spool.material, spool.subtype]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, MAX_QUERY)
    .trim();

/** A spool a catalog filament could ever fit: it has a brand, a material and a color name (see addCandidates). */
const couldFit = (spool: SpoolRecord): boolean =>
  Boolean(
    spool.brand.trim() &&
      spool.material.trim() &&
      spool.colorName.trim() &&
      spool.colorName.trim() !== UNNAMED_COLOR,
  );

/** The lines (catalogQuery) of the spools nothing in the catalog fits that a filament could. */
const unfittedLines = (plan: SyncPlan): Set<string> =>
  new Set(
    plan.rows.flatMap((row) =>
      row.kind === "suggest" && !row.filaments.length && couldFit(row.spool)
        ? [catalogQuery(row.spool)]
        : [],
    ),
  );

/** 3DFP refusing a search (a 4xx other than those that stop reading): the same search would only be refused again. */
const refused = (err: unknown): boolean =>
  !stopsReading(err) &&
  err instanceof FilamentProfilesError &&
  err.status !== null &&
  err.status >= 400 &&
  err.status < 500;

export interface CatalogSearches {
  /** The words searched, in order. */
  queries: string[];
  /** Calls made, failed ones included. */
  calls: number;
  /** Filaments the searches brought into the catalog. */
  found: number;
  failed: number;
  /** Lines to search on the next run: past the cap, cut short, or after searching stopped. */
  left: number;
  /** Why searching stopped: the quota, the key or access, a server error, or no answer. */
  stopped: string | null;
}

/**
 * Searches 3DFP for each line (brand, material and type) of the spools nothing in the catalog fits, page by page until
 * they fit or the pages end, MAX_CATALOG_SEARCHES calls in all. A line is remembered, and searched again only once
 * STALE_AFTER_DAYS old, when it's done, when 3DFP refuses it (a 4xx would only come again), or when it took a whole
 * run's calls alone; one cut short by other lines, or by a stop, is searched again next run. Null when none is due.
 */
async function searchUnfitted(
  api: FilamentProfilesConnection,
  plan: SyncPlan,
  catalog: FilamentCatalog,
  now: Date,
  replan: () => SyncPlan,
): Promise<CatalogSearches | null> {
  const fresh = (query: string): boolean => {
    const at = catalog.searchedAt(query);
    return at !== null && now.getTime() - at.getTime() < STALE_AFTER_DAYS * 86_400_000;
  };
  const due = [...unfittedLines(plan)].filter((query) => query && !fresh(query));
  if (!due.length) return null;
  const searches: CatalogSearches = {
    queries: [],
    calls: 0,
    found: 0,
    failed: 0,
    left: due.length,
    stopped: null,
  };
  for (const query of due) {
    if (searches.calls >= MAX_CATALOG_SEARCHES || searches.stopped) break;
    const wholeRun = searches.calls === 0;
    let done = false;
    for (let page = 1; !done && searches.calls < MAX_CATALOG_SEARCHES; page += 1) {
      let got: FilamentPage;
      try {
        // The quota is checked before the call: a QuotaError makes none.
        got = await searchOnline(
          { client: api.client, catalog, ledger: api.ledger, now: () => now },
          { q: query, limit: PAGE_SIZE, page },
        );
      } catch (err) {
        if (err instanceof QuotaError) {
          searches.stopped = errorMessage(err);
          break;
        }
        searches.calls += 1;
        searches.failed += 1;
        // Anything but a refusal (an answer that isn't 3DFP's, a server error, the key) would meet the rest too.
        if (refused(err)) done = true;
        else searches.stopped = errorMessage(err);
        break;
      }
      searches.calls += 1;
      searches.found += got.filaments.length;
      // Planning again is outside the try: its errors are the caller's, not the search's.
      done =
        got.last ||
        page >= MAX_PAGES ||
        (got.filaments.length > 0 && !unfittedLines(replan()).has(query));
    }
    if (searches.calls > 0 && !searches.queries.includes(query)) searches.queries.push(query);
    if (done || (wholeRun && !searches.stopped && searches.calls >= MAX_CATALOG_SEARCHES)) {
      catalog.saveSearch(query, now);
      searches.left -= 1;
    }
  }
  return searches;
}

/**
 * Plans; searches 3DFP for spools nothing in the catalog fits and plans again; then, when spools of one filament
 * nothing else tells apart need their 3DFP tags (A2), or a recorded clean-up would clear one unread, reads them (a call
 * each, at most MAX_TAG_READS) into the basis and plans again. searches and reads are null when none was needed.
 */
export async function planWithCalls(
  api: FilamentProfilesConnection,
  basis: SyncBasis,
  choices: SyncChoices,
  catalog: FilamentCatalog,
  now: Date,
): Promise<{ plan: SyncPlan; reads: TagReads | null; searches: CatalogSearches | null }> {
  const first = planWith(basis, choices, catalog, now);
  const searches = await searchUnfitted(api, first, catalog, now, () =>
    planWith(basis, choices, catalog, now),
  );
  const plan = searches?.found ? planWith(basis, choices, catalog, now) : first;
  if (!plan.tagReads.length) return { plan, reads: null, searches };
  const reads = await readTags(api.client, plan.tagReads, {
    account: api.account,
    spools: basis.tdfp,
  });
  for (const [code, tag] of reads.tags) basis.tags.set(code, tag);
  return {
    plan: reads.tags.size ? planWith(basis, choices, catalog, now) : plan,
    reads,
    searches,
  };
}

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** What searching 3DFP did, for people: the words and calls, why it stopped, what's left for the next run. */
export function searchNoteLines(searches: CatalogSearches | null): string[] {
  if (!searches) return [];
  const notes: string[] = [];
  if (searches.calls) {
    const failed = searches.failed ? `, ${searches.failed} failed` : "";
    const words = searches.queries.map((query) => `"${query}"`).join(", ");
    notes.push(
      `Searched 3DFP for ${words}, which nothing in the catalog fit (${plural(searches.calls, "API call")}${failed}): ${plural(searches.found, "filament")}.`,
    );
  }
  if (searches.stopped)
    notes.push(`Not searched: ${searches.stopped}. The spools below stay unmatched.`);
  else if (searches.left)
    notes.push(
      `${searches.left} more ${searches.left === 1 ? "search" : "searches"} on the next run.`,
    );
  return notes;
}

/** What reading tags did, for people: the reads and calls, why they stopped, what's left for the next run. */
export function tagNoteLines(reads: TagReads | null): string[] {
  if (!reads) return [];
  const notes: string[] = [];
  if (reads.calls) {
    const failed = reads.failed ? `, ${reads.failed} failed` : "";
    notes.push(
      `Read the tags of ${plural(reads.read, "3DFP spool")} (${plural(reads.calls, "API call")}${failed}).`,
    );
  }
  if (reads.stopped)
    notes.push(
      `Tags not read: ${reads.stopped}. The spools below stay asked, and a clean-up waiting on one waits.`,
    );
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
      case "leftover":
        return [row.kind, row.tdfp.shortCode, row.spoolease, row.patch];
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
    case "leftover":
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
    cleanups: applied.cleanups,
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
