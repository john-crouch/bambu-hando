// ABOUTME: The local file linking SpoolEase spools to 3DFilamentProfiles spools, the sync's source of truth.
// ABOUTME: One book per 3DFP account and SpoolEase console: spool links with fingerprints, filament links, aliases, answers.

import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";

import { writeAtomic } from "./atomicWrite.js";
import { configDir, tildePath } from "./paths.js";

/**
 * What each record looked like at the last sync, so a later one can tell a changed record from a different one. Null
 * fields are unknown (a version 1 link, or a value neither side had); the next sync fills them.
 */
export interface SpoolFingerprint {
  /** The SpoolEase spool's slicer_filament (its custom-filaments CSV code). */
  slicerFilament: string | null;
  /** The SpoolEase spool's added_time: with its ID, it names one spool record. */
  addedTime: number | null;
  /** The 3DFP spool's catalog filament_id. */
  filamentId: number | null;
  /** Filament left (grams) SpoolEase showed after the last sync. */
  spooleaseGrams: number | null;
  /** Filament left (grams) 3DFP showed after the last sync. */
  tdfpGrams: number | null;
  /** The SpoolEase spool's label weight (grams of filament when full), to tell a used-up spool once it's deleted. */
  labelGrams: number | null;
}

export const NO_FINGERPRINT: Readonly<SpoolFingerprint> = Object.freeze({
  slicerFilament: null,
  addedTime: null,
  filamentId: null,
  spooleaseGrams: null,
  tdfpGrams: null,
  labelGrams: null,
});

export interface SpoolLink {
  /** The SpoolEase spool's id. */
  spoolease: string;
  /** The 3DFilamentProfiles spool's short code. */
  tdfp: string;
  /** Filament left on each side (grams) the last time they agreed; null until they have. */
  agreed: { spoolease: number; tdfp: number } | null;
  /** The SpoolEase tag UID last written to the 3DFP spool's bambu_tag_id; null when none was. */
  tag: string | null;
  /** ISO 8601. */
  linkedAt: string;
  fingerprint: SpoolFingerprint;
}

/** How a filament link was made: a link of two spools, an add to 3DFP, an import from 3DFP, or the user's answer. */
export type FilamentLinkHow = "linked" | "added" | "imported" | "answered";
const FILAMENT_LINK_HOWS: readonly string[] = ["linked", "added", "imported", "answered"];

/** A SpoolEase custom filament (CSV code) is this 3DFP catalog filament. One per code; codes may share a filament. */
export interface FilamentLink {
  code: string;
  filamentId: number;
  how: FilamentLinkHow;
  /** ISO 8601. */
  at: string;
}

/** A brand spelling (squashed) that means another (squashed): "overture3d" is "overture". */
export interface BrandAlias {
  from: string;
  to: string;
}

/** The decisions a sync remembers instead of asking again. */
export const ANSWER_KINDS = [
  "distinct",
  "local-only",
  "duplicate",
  "deleted-on-3dfp",
  "used-up",
  "keep",
] as const;
export type AnswerKind = (typeof ANSWER_KINDS)[number];

export interface Answer {
  kind: AnswerKind;
  /** What it applies to: a spool id, a short code, a CSV code, or a pair of them. */
  key: string;
  /** ISO 8601: when it was given. */
  at: string;
  /** local-only for a CSV code: the catalog filaments that fitted it then, so one cataloged later reopens it. */
  seen?: number[];
}

/** A SpoolEase location stands for this 3DFP saved location. */
export interface LocationMapping {
  spoolease: string;
  tdfp: string;
}

/**
 * A 3DFP spool a moved link's clear didn't reach: it still names SpoolEase spool `spoolease` in its external_id. Only
 * bambu-hando's own failed write is proof of that; the ID alone may be another console's spool.
 */
export interface Cleanup {
  tdfp: string;
  spoolease: string;
  /**
   * The SpoolEase spool's tags as SpoolEase had them (`tagId`, every side) when the clear was to take its tag off too,
   * else null: a tag on the 3DFP spool the spool under that ID doesn't hold now (it's gone from SpoolEase, or another
   * spool reuses its ID) is taken off only when it's one of these.
   */
  tag: string | null;
}

/** What bambu-hando keeps for one 3DFP account and SpoolEase console. */
export interface LinkBook {
  links: SpoolLink[];
  filaments: FilamentLink[];
  brandAliases: BrandAlias[];
  answers: Answer[];
  locations: LocationMapping[];
  cleanups: Cleanup[];
}

export function emptyBook(): LinkBook {
  return { links: [], filaments: [], brandAliases: [], answers: [], locations: [], cleanups: [] };
}

/** A 3DFP catalog filament id, or null for none: the API's list reads a missing filament_id as 0. */
export function knownFilament(id: unknown): number | null {
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : null;
}

/** Adds the filament links recorded for codes the book doesn't know yet; a code keeps the link it was first given. */
export function recordFilamentLinks(
  existing: FilamentLink[],
  recorded: FilamentLink[],
): FilamentLink[] {
  const known = new Set(existing.map((link) => link.code));
  const added = recorded.filter((link) => {
    if (!link.code || knownFilament(link.filamentId) === null || known.has(link.code)) return false;
    known.add(link.code);
    return true;
  });
  return [...existing, ...added];
}

/** What bambu-hando puts in a 3DFP spool's external_id to name its SpoolEase spool. */
export const EXTERNAL_ID_PREFIX = "spoolease:";

export function externalIdFor(spooleaseId: string): string {
  return `${EXTERNAL_ID_PREFIX}${spooleaseId}`;
}

/** An external_id bambu-hando may write over: none yet, or one of its own. Another app's ID is never touched. */
export function externalIdIsOurs(externalId: string | null): boolean {
  return !externalId || externalId.startsWith(EXTERNAL_ID_PREFIX);
}

/** The file's version; a newer version's file is refused (NewerLinkBookError), never read or saved without what it added. */
const VERSION = 2;

/** The link file was written by a newer bambu-hando: read as empty it would plan without its links. A setup error. */
export class NewerLinkBookError extends Error {
  constructor(path: string, version: number) {
    super(
      `the spool link file ${tildePath(path)} was made by a newer bambu-hando (version ${version}): update bambu-hando to use it`,
    );
  }
}

interface StoredBook extends LinkBook {
  /** accountId of the 3DFP key. */
  account: string;
  /** The SpoolEase console's host. */
  console: string;
}

export function linksPath(): string {
  return join(configDir(), "3dfp-links.json");
}

const isGrams = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const record = (raw: unknown): Record<string, unknown> | null =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : null;

/** Each field on its own: a damaged one reads as unknown. */
function parseFingerprint(raw: unknown): SpoolFingerprint {
  const print = record(raw);
  if (!print) return { ...NO_FINGERPRINT };
  const grams = (value: unknown) => (isGrams(value) ? value : null);
  return {
    slicerFilament: isText(print.slicerFilament) ? print.slicerFilament : null,
    addedTime: grams(print.addedTime),
    filamentId: knownFilament(print.filamentId),
    spooleaseGrams: grams(print.spooleaseGrams),
    tdfpGrams: grams(print.tdfpGrams),
    labelGrams: grams(print.labelGrams),
  };
}

function parseLink(raw: unknown): SpoolLink | null {
  const link = record(raw);
  if (!link || typeof link.spoolease !== "string" || typeof link.tdfp !== "string") return null;
  const agreed = record(link.agreed);
  return {
    spoolease: link.spoolease,
    tdfp: link.tdfp,
    agreed:
      agreed && isGrams(agreed.spoolease) && isGrams(agreed.tdfp)
        ? { spoolease: agreed.spoolease, tdfp: agreed.tdfp }
        : null,
    tag: isText(link.tag) ? link.tag : null,
    linkedAt: typeof link.linkedAt === "string" ? link.linkedAt : "",
    // Version 1 links have none: unknown until the next sync.
    fingerprint: parseFingerprint(link.fingerprint),
  };
}

function parseFilamentLink(raw: unknown): FilamentLink | null {
  const link = record(raw);
  if (
    !link ||
    !isText(link.code) ||
    knownFilament(link.filamentId) === null ||
    typeof link.how !== "string" ||
    !FILAMENT_LINK_HOWS.includes(link.how)
  )
    return null;
  return {
    code: link.code,
    filamentId: link.filamentId as number,
    how: link.how as FilamentLinkHow,
    at: typeof link.at === "string" ? link.at : "",
  };
}

function parseAlias(raw: unknown): BrandAlias | null {
  const alias = record(raw);
  return alias && isText(alias.from) && isText(alias.to)
    ? { from: alias.from, to: alias.to }
    : null;
}

function parseAnswer(raw: unknown): Answer | null {
  const answer = record(raw);
  if (
    !answer ||
    typeof answer.kind !== "string" ||
    !(ANSWER_KINDS as readonly string[]).includes(answer.kind) ||
    !isText(answer.key)
  )
    return null;
  const seen = Array.isArray(answer.seen)
    ? answer.seen.filter((id): id is number => knownFilament(id) !== null)
    : null;
  return {
    kind: answer.kind as AnswerKind,
    key: answer.key,
    at: typeof answer.at === "string" ? answer.at : "",
    ...(seen ? { seen } : {}),
  };
}

function parseLocation(raw: unknown): LocationMapping | null {
  const location = record(raw);
  return location && isText(location.spoolease) && isText(location.tdfp)
    ? { spoolease: location.spoolease, tdfp: location.tdfp }
    : null;
}

function parseCleanup(raw: unknown): Cleanup | null {
  const cleanup = record(raw);
  return cleanup &&
    isText(cleanup.tdfp) &&
    isText(cleanup.spoolease) &&
    (cleanup.tag === null || isText(cleanup.tag))
    ? { tdfp: cleanup.tdfp, spoolease: cleanup.spoolease, tag: cleanup.tag }
    : null;
}

/** A list's entries that parse, each damaged one dropped alone; a second entry for the same `key` counts as damaged. */
function entries<T>(
  raw: unknown,
  parse: (raw: unknown) => T | null,
  key?: (entry: T) => string,
): T[] {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const entry = parse(item);
    if (entry === null) continue;
    if (key) {
      if (seen.has(key(entry))) continue;
      seen.add(key(entry));
    }
    kept.push(entry);
  }
  return kept;
}

function parseBook(book: Record<string, unknown>): StoredBook {
  return {
    account: String(book.account),
    console: String(book.console),
    links: entries(book.links, parseLink),
    filaments: entries(book.filaments, parseFilamentLink, (link) => link.code),
    brandAliases: entries(book.brandAliases, parseAlias, (alias) => alias.from),
    answers: entries(book.answers, parseAnswer),
    locations: entries(book.locations, parseLocation, (location) => location.spoolease),
    cleanups: entries(book.cleanups, parseCleanup, (cleanup) => cleanup.tdfp),
  };
}

const sameBook = (book: StoredBook, account: string, console: string): boolean =>
  book.account === account && book.console === console;

/**
 * The file's books, the first of several for one account and console (saving leaves one): none when there's no
 * file; null when it can't be opened or parsed. Throws NewerLinkBookError for a newer version's file.
 */
async function readBooks(path: string): Promise<StoredBook[] | null> {
  let text: string;
  try {
    text = await readFile(path, "utf-8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  let saved: { version?: unknown; books?: unknown };
  try {
    saved = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof saved !== "object" || saved === null) return null;
  // Before the shape: a newer version may have another one, and it's refused, never set aside as damaged.
  if (typeof saved.version === "number" && saved.version > VERSION)
    throw new NewerLinkBookError(path, saved.version);
  if (!Array.isArray(saved.books)) return null;
  const books: StoredBook[] = [];
  for (const raw of saved.books) {
    const book = record(raw);
    if (!book || typeof book.account !== "string" || typeof book.console !== "string") continue;
    if (books.some((kept) => sameBook(kept, String(book.account), String(book.console)))) continue;
    books.push(parseBook(book));
  }
  return books;
}

export interface LoadedBook {
  book: LinkBook;
  /** The file couldn't be read: the book starts empty, and the file is set aside on the next save. */
  warning: string | null;
  /** 3DFP spools this account links to other consoles' spools. */
  linkedElsewhere: Set<string>;
}

/** The book of one 3DFP account and SpoolEase console; a damaged file reads as an empty book, with a warning. */
export async function loadBook(
  path: string,
  account: string,
  console: string,
): Promise<LoadedBook> {
  const books = await readBooks(path);
  if (books === null)
    return {
      book: emptyBook(),
      warning: `the spool link file ${tildePath(path)} can't be read: starting with no links; it will be set aside, not overwritten`,
      linkedElsewhere: new Set(),
    };
  const found = books.find((book) => sameBook(book, account, console));
  return {
    book: found
      ? {
          links: found.links,
          filaments: found.filaments,
          brandAliases: found.brandAliases,
          answers: found.answers,
          locations: found.locations,
          cleanups: found.cleanups,
        }
      : emptyBook(),
    warning: null,
    // 3DFP spools this account links to another console's spools: their "spoolease:<id>" names that console's.
    linkedElsewhere: new Set(
      books
        .filter((book) => book.account === account && book.console !== console)
        .flatMap((book) => book.links.map((link) => link.tdfp)),
    ),
  };
}

/**
 * The links of one 3DFP account and SpoolEase console, with its clean-ups; a damaged file reads as none, with a
 * warning.
 */
export async function loadLinks(
  path: string,
  account: string,
  console: string,
): Promise<{
  links: SpoolLink[];
  cleanups: Cleanup[];
  warning: string | null;
  linkedElsewhere: Set<string>;
}> {
  const { book, warning, linkedElsewhere } = await loadBook(path, account, console);
  return { links: book.links, cleanups: book.cleanups, warning, linkedElsewhere };
}

/**
 * Replaces the given parts of one account and console's book, keeping its other parts as the file has them and
 * every other book in the file. A file that can't be read is renamed aside first, since it may hold other books;
 * returns that copy's path, else null.
 */
export async function saveBook(
  path: string,
  account: string,
  console: string,
  parts: { [Part in keyof LinkBook]?: LinkBook[Part] | undefined },
): Promise<string | null> {
  const read = await readBooks(path);
  let setAside: string | null = null;
  if (read === null) {
    setAside = `${path}.damaged-${new Date().toISOString().replaceAll(":", "-")}`;
    await rename(path, setAside);
  }
  const books = read ?? [];
  const current = books.find((book) => sameBook(book, account, console));
  const others = books.filter((book) => !sameBook(book, account, console));
  // A part left out, or given as undefined, stays as the file has it.
  const saved: StoredBook = {
    account,
    console,
    links: parts.links ?? current?.links ?? [],
    filaments: parts.filaments ?? current?.filaments ?? [],
    brandAliases: parts.brandAliases ?? current?.brandAliases ?? [],
    answers: parts.answers ?? current?.answers ?? [],
    locations: parts.locations ?? current?.locations ?? [],
    cleanups: parts.cleanups ?? current?.cleanups ?? [],
  };
  await writeAtomic(
    path,
    `${JSON.stringify({ version: VERSION, books: [...others, saved] }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return setAside;
}

/** Replaces one account and console's links, keeping the rest of its book and every other book in the file. */
export function saveLinks(
  path: string,
  account: string,
  console: string,
  links: SpoolLink[],
): Promise<string | null> {
  return saveBook(path, account, console, { links });
}
