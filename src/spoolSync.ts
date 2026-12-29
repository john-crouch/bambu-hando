// ABOUTME: Plans and applies a spool sync between SpoolEase and 3DFilamentProfiles: links, weights, tags and new 3DFP spools.
// ABOUTME: SpoolEase's weight can't be written from outside its scale, so 3DFP only ever receives weights; the plan says when to weigh.

import { QuotaError } from "./apiQuota.js";
import { errorMessage } from "./errors.js";
import {
  type AddedSpool,
  type BulkSpoolResult,
  type FilamentProfilesClient,
  MAX_BULK_UPDATES,
  patchProblem,
  type SpoolPatch,
  type TdfpFilament,
  type TdfpSpool,
} from "./filamentProfiles.js";
import {
  type Evidence,
  holdsTag,
  type PairingFacts,
  pairAnyWay,
  pairByEvidence,
  propertiesTag,
  tagsDiffer,
  tagsHold,
  tagsWorthReading,
  tagToWrite,
  tdfpTag,
} from "./spoolEvidence.js";
import type { SpoolRecord } from "./spoolease.js";
import { remainingGrams } from "./spoolInventory.js";
import {
  type Answer,
  type BrandAlias,
  type Cleanup,
  EXTERNAL_ID_PREFIX,
  externalIdFor,
  externalIdIsOurs,
  type FilamentLink,
  knownFilament,
  type LocationMapping,
  recordFilamentLinks,
  type SpoolFingerprint,
  type SpoolLink,
} from "./spoolLinks.js";
import {
  AnswerBook,
  codeKey,
  distinctKey,
  duplicateKey,
  isUsedUp,
  liveAnswers,
  spoolKey,
  tdfpKey,
} from "./syncAnswers.js";

/** Weights closer than this count as the same: scales and rounding wobble by a few grams. */
export const WEIGHT_TOLERANCE_G = 5;
/** The most remaining_grams the 3DFilamentProfiles API takes. */
const MAX_GRAMS = 10_000;

export type WeightVerdict =
  /** Both sides have the same filament left. */
  | { kind: "agree" }
  /** 3DFP gets SpoolEase's weight. */
  | { kind: "push"; grams: number }
  /** 3DFP's weight should win, but only SpoolEase's scale can set its weight. */
  | { kind: "weigh" }
  /** SpoolEase hasn't weighed the spool, so there's nothing to compare. */
  | { kind: "unweighed" };

/**
 * Compares against the weights both sides last agreed on: the side that changed since wins; when both changed,
 * the lower weight wins, since filament only gets used up. Before they ever agreed, SpoolEase's scale wins: lower
 * wins would ask forever for a weigh that can't change a correct reading whenever 3DFP's number is lower.
 */
export function weightVerdict(
  agreed: SpoolLink["agreed"],
  spoolease: number | null,
  tdfp: number,
): WeightVerdict {
  if (spoolease === null) return { kind: "unweighed" };
  const grams = Math.min(MAX_GRAMS, spoolease);
  if (Math.abs(grams - tdfp) < WEIGHT_TOLERANCE_G) return { kind: "agree" };
  const moved = (now: number, then: number) => Math.abs(now - then) >= WEIGHT_TOLERANCE_G;
  if (agreed === null) return { kind: "push", grams };
  const spooleaseMoved = moved(grams, agreed.spoolease);
  const tdfpMoved = moved(tdfp, agreed.tdfp);
  if (!spooleaseMoved) return { kind: "weigh" };
  if (!tdfpMoved || grams < tdfp) return { kind: "push", grams };
  return { kind: "weigh" };
}

/** Letters and digits only, lower case: "Sunlu" = "SUNLU", "2.0 Vivid Yellow" = "20vividyellow". */
const squash = (text: string | null | undefined): string =>
  (text ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** How far apart (per RGB channel, 0-255) two color codes may be and still be the same color. */
export const COLOR_TOLERANCE = 24;

function rgbOf(code: string | null | undefined): number[] | null {
  const hex = (code ?? "").replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(hex)) return null;
  return [0, 2, 4].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
}

/** One of the spool's color codes is within COLOR_TOLERANCE of `rgb`; false when either side has none. */
function codesAgree(spool: SpoolRecord, rgb: string | null): boolean {
  const theirs = rgbOf(rgb);
  if (!theirs) return false;
  return spool.colorCodes.some((code) => {
    const ours = rgbOf(code);
    return (
      ours?.every((channel, i) => Math.abs(channel - (theirs[i] ?? 0)) <= COLOR_TOLERANCE) === true
    );
  });
}

/**
 * The five-digit code after a Bambu Lab color's name ("Bambu Green (10501)"): SpoolEase adds it from its color table
 * (tag_standards.rs), and 3DFP's catalog has it too (seen live), though not every name elsewhere does. Only Bambu Lab's
 * colors are read this way: a number after another brand's color is part of its name.
 */
const COLOR_CODE = /\s*\((\d{5})\)\s*$/;
const withoutColorCode = (name: string): string => name.replace(COLOR_CODE, "");
/** Bambu Lab's code for a color, as SpoolEase and 3DFP both end its name: "Bambu Green (10501)". */
const colorCode = (name: string): string | null => COLOR_CODE.exec(name)?.[1] ?? null;

/**
 * For a Bambu Lab spool (bambu), the same code when both names end with one: it tells "Orange (30300)" from "Orange (30301)", and outlives
 * a renamed color. Else, codes left out, the same color once squashed, with or without each side's type in front
 * ("Vivid Yellow" of type "2.0" fits "2.0 Vivid Yellow"). SpoolEase's name may also have extra words of its own, as
 * SpoolmanDB product names carry the line while 3DFP's spool list often has no type, but only when the rgb codes agree
 * too: names alone can't tell "2.0 Vivid Yellow" from "Matte Black" vs "Black". Extra words on 3DFP's side never fit,
 * so "Black" isn't "Matte Black".
 */
function colorsFit(
  spool: SpoolRecord,
  color: string,
  materialType: string | null,
  rgb: string | null,
  bambu: boolean,
): boolean {
  const named = (name: string): string => (bambu ? withoutColorCode(name) : name);
  if (bambu) {
    const codes = [colorCode(spool.colorName), colorCode(color)];
    if (codes[0] && codes[1]) return codes[0] === codes[1];
  }
  const theirs = squash(named(color));
  const ours = squash(named(spool.colorName));
  if (!theirs || !ours) return false;
  const oursNamed = [ours, squash(`${spool.subtype} ${named(spool.colorName)}`)];
  const theirsNamed = [theirs, squash(`${materialType ?? ""} ${named(color)}`)];
  if (theirsNamed.some((name) => oursNamed.includes(name))) return true;
  return (
    oursNamed.some((name) => theirsNamed.some((other) => name.includes(other))) &&
    codesAgree(spool, rgb)
  );
}

/**
 * Brand spellings known to be one brand before any link teaches it: SpoolEase names every spool it reads from a Bambu
 * Lab tag "Bambu" (tag_standards.rs), and 3DFP the brand "Bambu Lab".
 */
const KNOWN_BRAND_ALIASES: readonly BrandAlias[] = [{ from: "bambu", to: "bambulab" }];
/** 3DFP's name for Bambu Lab, whose colors end with their code (see colorsFit). */
const BAMBU_LAB = "Bambu Lab";

/** A brand's spelling as compared: squashed, then through the brand aliases (see brandsThrough). */
export type BrandOf = (name: string) => string;

/**
 * Brand spellings compared through aliases: each alias makes its two spellings one brand, whichever way round it was
 * learned, and aliases chain ("overture3d" → "overture" → "overture3dfilament" are all one).
 */
export function brandsThrough(aliases: readonly BrandAlias[]): BrandOf {
  const parent = new Map<string, string>();
  const root = (name: string): string => {
    let at = name;
    const seen = new Set<string>();
    while (parent.has(at) && !seen.has(at)) {
      seen.add(at);
      at = parent.get(at) ?? at;
    }
    return at;
  };
  for (const alias of [...KNOWN_BRAND_ALIASES, ...aliases]) {
    const from = root(alias.from);
    const to = root(alias.to);
    if (from !== to) parent.set(from, to);
  }
  return (name) => root(squash(name));
}

/** Same brand, material and color, by name. */
export function spoolsMatch(spool: SpoolRecord, tdfp: TdfpSpool, brand: BrandOf = squash): boolean {
  const ours = brand(spool.brand);
  return (
    ours === brand(tdfp.brand) &&
    squash(spool.material) === squash(tdfp.material) &&
    colorsFit(spool, tdfp.color, tdfp.materialType, tdfp.rgb, ours === brand(BAMBU_LAB))
  );
}

/** The filaments a SpoolEase spool could be added to 3DFP as: same brand, material and color. */
export function addCandidates(
  spool: SpoolRecord,
  filaments: TdfpFilament[],
  brand: BrandOf = squash,
): TdfpFilament[] {
  const ours = brand(spool.brand);
  const bambu = ours === brand(BAMBU_LAB);
  return filaments.filter(
    (f) =>
      ours === brand(f.brandName) &&
      squash(spool.material) === squash(f.material) &&
      colorsFit(spool, f.color, f.materialType, f.rgb, bambu),
  );
}

export type LinkHow = "kept" | "recorded" | "matched" | "chosen";

/** Why a SpoolEase spool is left as it is: answered local only, deleted on 3DFP, a duplicate, or held for a question. */
export type SettledWhy = "local-only" | "deleted-on-3dfp" | "duplicate" | "held";

export type SyncRow =
  /**
   * A linked pair, already ("kept"), by the SpoolEase ID 3DFP keeps for it ("recorded"), by name ("matched") or as
   * asked ("chosen"); patch is what 3DFP gets.
   */
  | {
      kind: "linked";
      how: LinkHow;
      /** What told a matched pair apart from other spools of its filament; absent when it was the only fit. */
      evidence?: Evidence | "rest" | "any";
      spool: SpoolRecord;
      tdfp: TdfpSpool;
      before: SpoolLink | null;
      after: SpoolLink;
      weight: WeightVerdict;
      patch: SpoolPatch | null;
    }
  /** A new 3DFP spool for a SpoolEase one; grams null leaves it at the filament's own weight. */
  | {
      kind: "add";
      spool: SpoolRecord;
      chosen: boolean;
      filamentId: number;
      filament: TdfpFilament | null;
      grams: number | null;
      tag: string | null;
      /** Notes for the new 3DFP spool, as given with --note. */
      note?: string;
    }
  | {
      kind: "unlinked";
      link: SpoolLink;
      spool: SpoolRecord | null;
      tdfp: TdfpSpool | null;
      /**
       * used-up: SpoolEase's spool is gone with (next to) nothing left, so 3DFP's is set to 0 g; forgotten: answered
       * as two different filaments.
       */
      reason: "asked" | "replaced" | "spoolease-gone" | "tdfp-gone" | "used-up" | "forgotten";
      /** Clears the 3DFP spool's external_id when it still names this SpoolEase spool, so no sync relinks them. */
      patch: SpoolPatch | null;
    }
  /**
   * anyWay: --pair-any can pair it with its rivals (some candidate's tag doesn't rule it out).
   * Several 3DFP spools fit, or the ones that fit fit other SpoolEase spools too (`rivals`, their ids): uneven counts
   * of one filament (B3, B4) or several of it on both sides (B2).
   */
  | {
      kind: "ambiguous";
      spool: SpoolRecord;
      candidates: TdfpSpool[];
      rivals: string[];
      anyWay: boolean;
    }
  /** No 3DFP spool fits, and the catalog has none or several filaments to add it as. */
  | { kind: "suggest"; spool: SpoolRecord; filaments: TdfpFilament[] }
  /**
   * A question: the spool's CSV code has no filament link, and what fits it by name is a filament other CSV codes
   * (`codes`) are already linked to: the same name for another filament, such as an old and a new formula (B5).
   * `filaments` are the catalog's, `candidates` the 3DFP spools; never added or linked until answered.
   */
  | {
      kind: "variant";
      spool: SpoolRecord;
      filaments: TdfpFilament[];
      candidates: TdfpSpool[];
      codes: string[];
    }
  /**
   * A question: SpoolEase no longer has the linked spool (or has another record under its ID, `reused`), and more
   * than a used-up spool's filament was left, or how much is unknown. The link stays until it's answered.
   */
  | {
      kind: "spoolease-deleted";
      link: SpoolLink;
      tdfp: TdfpSpool;
      grams: number | null;
      reused: SpoolRecord | null;
    }
  /**
   * A question: the linked pair's filament changed on one side since the link was made, or disagrees with the CSV
   * code's filament link (`expected`), in a way the filament links don't explain (C5). The link stays until it's
   * answered; `replaceWith` is the filament a replacement 3DFP spool would be, when one is known.
   */
  | {
      kind: "changed";
      spool: SpoolRecord;
      tdfp: TdfpSpool;
      link: SpoolLink;
      /** The sides whose filament changed since the link, merges aside; none when only `expected` disagrees. */
      moved: ("spoolease" | "3dfp")[];
      expected: number | null;
      replaceWith: number | null;
    }
  /**
   * A new 3DFP spool of `filamentId` replacing the linked one (`old`), which is set to 0 g: 3DFP can't change a spool's
   * filament. Two calls.
   */
  | {
      kind: "replace";
      spool: SpoolRecord;
      old: TdfpSpool;
      link: SpoolLink;
      filamentId: number;
      filament: TdfpFilament | null;
      grams: number | null;
      tag: string | null;
      note?: string;
    }
  /**
   * Finishes setting a 3DFP spool answered used up to 0 g, clearing the SpoolEase ID it still holds: an earlier
   * sync's update of it didn't go through (a replacement's old spool, say).
   */
  | { kind: "zero"; tdfp: TdfpSpool; patch: SpoolPatch }
  /**
   * Clears what a 3DFP spool still holds of a SpoolEase spool now linked to another one (`of`), or to none for good
   * (`of` null: gone from SpoolEase, or settled where it is): its ID, and the tag when it's that spool's, as read. An
   * earlier sync's update of it, as the link moved, didn't go through.
   */
  | { kind: "leftover"; tdfp: TdfpSpool; spoolease: string; of: string | null; patch: SpoolPatch }
  /** A question: the 3DFP spool this one was linked to was deleted, with filament left on SpoolEase's. */
  | { kind: "tdfp-deleted"; spool: SpoolRecord; grams: number | null }
  /**
   * Left as it is; `answered` when this run's choices made it so. A duplicate (SpoolEase's spool or 3DFP's) names the
   * record it duplicates in `of`.
   */
  | {
      kind: "settled";
      spool: SpoolRecord | null;
      tdfp: TdfpSpool | null;
      why: SettledWhy;
      answered: boolean;
      of?: string;
    }
  | { kind: "tdfp-only"; tdfp: TdfpSpool };

export interface SyncPlan {
  rows: SyncRow[];
  /** API calls applying it takes. */
  calls: number;
  /** Rows that change something the user would notice: links made or removed, 3DFP writes, answers given. */
  changes: number;
  /** The answers to keep: the live ones given before, and this run's. */
  answers: Answer[];
  /** The filament links to keep: the book's, with the ones this run's answers gave or replaced. */
  filaments: FilamentLink[];
  /** The brand aliases to keep: the book's, and the ones this run's links teach. */
  brandAliases: BrandAlias[];
  /** Links of the spools a plan of some spools (`only`) leaves out, kept exactly as they were. */
  carried: SpoolLink[];
  /**
   * The book's clean-ups still owed, whichever spools the plan is of: its `leftover` rows make those whose 3DFP spool is
   * free now; one asked about, or whose SpoolEase spool's link is, waits for a later run.
   */
  cleanups: Cleanup[];
  /**
   * 3DFP spools whose tag, read one by one (a call each), could tell apart the spools still asked about: candidates
   * of a SpoolEase spool with a tag, while theirs is unknown; and those a recorded clean-up waits on.
   */
  tagReads: string[];
  /** When it was planned: new links are dated with it. */
  now: Date;
}

export interface SyncChoices {
  /** SpoolEase id → 3DFP short code. */
  link?: Map<string, string>;
  /** SpoolEase ids whose group of one filament's spools, too close to tell apart, is paired any way (B2). */
  pairAny?: Set<string>;
  /** SpoolEase id → 3DFP filament id. */
  add?: Map<string, number>;
  /** SpoolEase ids. */
  unlink?: Set<string>;
  /** SpoolEase ids of linked spools deleted in SpoolEase: used up, so 3DFP's goes to 0 g. */
  usedUp?: Set<string>;
  /**
   * SpoolEase ids: a linked spool deleted in SpoolEase whose 3DFP spool is kept as it is, unlinked; or a linked pair
   * whose filament changed that stays linked, the filament link following what both show.
   */
  keep?: Set<string>;
  /** SpoolEase ids of linked pairs whose filament changed: a new 3DFP spool of the right filament replaces the old. */
  replace?: Set<string>;
  /** SpoolEase ids of linked pairs whose filament changed: unlinked, remembered as different filaments. */
  forget?: Set<string>;
  /**
   * SpoolEase ids whose other side was deleted, to bring back: a spool deleted on 3DFP is added again; one deleted in
   * SpoolEase is unlinked, its 3DFP spool offered for `3dfp import`.
   */
  restore?: Set<string>;
  /**
   * SpoolEase ids kept off 3DFP: a spool deleted on 3DFP stays SpoolEase-only; one not on 3DFP keeps its custom
   * filament (every spool of its CSV code) off it, until the catalog has another filament that fits.
   */
  local?: Set<string>;
  /** SpoolEase id → 3DFP short code: the spool's custom filament (CSV code) isn't that spool's filament. */
  distinct?: Map<string, string>;
  /** SpoolEase id → 3DFP filament id: the spool's custom filament (CSV code) is that filament. */
  same?: Map<string, number>;
  /**
   * The extra record → the one it duplicates, both SpoolEase ids or both 3DFP short codes: one physical spool entered
   * twice on one side. The extra is left alone, to delete by hand.
   */
  duplicate?: Map<string, string>;
  /** SpoolEase id → notes for the 3DFP spool it's added as, or replaced with. */
  notes?: Map<string, string>;
  /** SpoolEase ids: plan these spools alone, carrying every other link and answer as it is (A5). */
  only?: Set<string>;
}

export interface SyncInput {
  spoolease: SpoolRecord[];
  tdfp: TdfpSpool[];
  links: SpoolLink[];
  /** The answers the link book remembers. */
  answers?: Answer[];
  /** The book's filament links: CSV code → 3DFP filament. */
  filaments?: FilamentLink[];
  /** The book's brand aliases. */
  brandAliases?: BrandAlias[];
  /** A 3DFP filament id as the catalog keeps it now: a merged filament's id gives the one it was merged into. */
  canonicalFilament?: (id: number) => number;
  choices?: SyncChoices;
  /** Catalog filaments that might be this spool's (the planner filters them). */
  filamentsFor?: (spool: SpoolRecord, brand: BrandOf) => TdfpFilament[];
  /** A catalog filament by id, for a chosen add. */
  filamentById?: (id: number) => TdfpFilament | null;
  /** 3DFP spools linked to another console's spools: never linked here by the SpoolEase ID they keep. */
  linkedElsewhere?: ReadonlySet<string>;
  /** The book's record of moved links' clears that didn't go through. */
  cleanups?: readonly Cleanup[];
  /** 3DFP spools' tags as read one by one (null: none), to tell spools of one filament apart. */
  tags?: ReadonlyMap<string, string | null>;
  /** The book's location map: SpoolEase assigned location → 3DFP saved location. */
  locations?: readonly LocationMapping[];
  now: Date;
}

/** A choice that doesn't fit the spools; nothing was planned. */
export class SyncPlanError extends Error {}

/** The calls applying these rows takes: their 3DFP updates go up to MAX_BULK_UPDATES a call, each add (tag included) one. */
export function planCalls(rows: SyncRow[]): number {
  const updates = rows.filter(
    (row) =>
      (row.kind === "linked" ||
        row.kind === "unlinked" ||
        row.kind === "zero" ||
        row.kind === "leftover") &&
      row.patch,
  ).length;
  const adds = rows.filter((row) => row.kind === "add").length;
  // A replacement's add, then its own update of the old spool once the add went through.
  const replaces = rows.filter((row) => row.kind === "replace").length;
  return Math.ceil(updates / MAX_BULK_UPDATES) + adds + 2 * replaces;
}

function rowChanges(row: SyncRow): boolean {
  return (
    (row.kind === "linked" && (row.before === null || row.patch !== null)) ||
    row.kind === "add" ||
    row.kind === "replace" ||
    row.kind === "unlinked" ||
    row.kind === "zero" ||
    row.kind === "leftover" ||
    (row.kind === "settled" && row.answered)
  );
}

/** What both records show once the sync is done: 3DFP's grams are SpoolEase's when they're sent. */
function fingerprintOf(
  spool: SpoolRecord,
  filamentId: number,
  spooleaseGrams: number | null,
  tdfpGrams: number | null,
): SpoolFingerprint {
  return {
    slicerFilament: spool.slicerFilament || null,
    addedTime: spool.addedTime,
    filamentId: knownFilament(filamentId),
    spooleaseGrams,
    tdfpGrams,
    labelGrams: spool.labelWeight && spool.labelWeight > 0 ? spool.labelWeight : null,
  };
}

const byId = (a: SpoolRecord, b: SpoolRecord) =>
  Number(a.id) - Number(b.id) || a.id.localeCompare(b.id);

function linkedRow(
  spool: SpoolRecord,
  tdfp: TdfpSpool,
  before: SpoolLink | null,
  how: LinkHow,
  now: Date,
  evidence: Evidence | "rest" | "any" | null = null,
  onTdfp: string | null | undefined = undefined,
): SyncRow {
  const left = remainingGrams(spool);
  const weight = weightVerdict(before?.agreed ?? null, left, tdfp.remainingGrams);
  const patch: SpoolPatch = {};
  let agreed = before?.agreed ?? null;
  let tdfpGrams = tdfp.remainingGrams;
  if (weight.kind === "push") {
    patch.remainingGrams = weight.grams;
    agreed = { spoolease: weight.grams, tdfp: weight.grams };
    tdfpGrams = weight.grams;
  } else if (weight.kind === "agree" && left !== null) {
    agreed = { spoolease: left, tdfp: tdfp.remainingGrams };
  }
  // Either side's tag of a Bambu Lab spool will do: only a spool's tag that isn't on 3DFP yet is sent, judged by the
  // link's last tag, or for a new link by the tag 3DFP's spool has (onTdfp), else, unread, by the one its list names.
  const held = onTdfp === undefined ? propertiesTag(tdfp) : onTdfp;
  let tag = before ? before.tag : holdsTag(spool, held) ? held : null;
  const written = tagToWrite(spool);
  if (written && !holdsTag(spool, tag)) {
    patch.bambuTagId = written;
    tag = written;
  }
  // Unread (undefined) or another app's ID stays as it is.
  const id = externalIdFor(spool.id);
  if (tdfp.externalId !== undefined && externalIdIsOurs(tdfp.externalId) && tdfp.externalId !== id)
    patch.externalId = id;
  const after: SpoolLink = {
    spoolease: spool.id,
    tdfp: tdfp.shortCode,
    agreed,
    tag,
    linkedAt: before?.linkedAt ?? now.toISOString(),
    fingerprint: fingerprintOf(spool, tdfp.filamentId, left, tdfpGrams),
  };
  return {
    kind: "linked",
    how,
    ...(evidence ? { evidence } : {}),
    spool,
    tdfp,
    before,
    after,
    weight,
    patch: Object.keys(patch).length ? patch : null,
  };
}

function addRow(
  spool: SpoolRecord,
  filamentId: number,
  filament: TdfpFilament | null,
  chosen: boolean,
): SyncRow {
  const left = remainingGrams(spool);
  return {
    kind: "add",
    spool,
    chosen,
    filamentId,
    filament,
    grams: left === null ? null : Math.min(MAX_GRAMS, left),
    tag: tagToWrite(spool),
  };
}

/** The SpoolEase spool a row is about; null for 3DFP's spools nothing on SpoolEase fits. */
function rowSpool(row: SyncRow): string | null {
  switch (row.kind) {
    case "unlinked":
    case "spoolease-deleted":
      return row.link.spoolease;
    case "leftover":
      return row.spoolease;
    case "tdfp-only":
    case "zero":
      return null;
    default:
      return row.spool?.id ?? null;
  }
}

/** The link a row has before the sync: what a plan that leaves the row out keeps. */
function rowLink(row: SyncRow): SpoolLink | null {
  switch (row.kind) {
    case "linked":
      return row.before;
    case "unlinked":
    case "spoolease-deleted":
    case "changed":
    case "replace":
      return row.link;
    default:
      return null;
  }
}

/** The choice flags answering questions, by the SyncChoices field each fills. */
const ANSWER_FLAGS = {
  usedUp: "used-up",
  keep: "keep",
  restore: "restore",
  local: "local",
  replace: "replace",
  forget: "forget",
  pairAny: "pair-any",
} as const satisfies Partial<Record<keyof SyncChoices, string>>;

/**
 * The answering choices, each taken once by the question it answers; one no question took is refused, so a flag
 * never goes unheard.
 */
class Answering {
  private readonly taken = new Set<string>();

  constructor(private readonly choices: SyncChoices) {}

  /** True when `id` was given this answer, which counts as heard. */
  take(field: keyof typeof ANSWER_FLAGS, id: string): boolean {
    if (!this.choices[field]?.has(id)) return false;
    this.taken.add(`${field} ${id}`);
    return true;
  }

  /** Throws for an answer no question took. */
  check(): void {
    for (const field of Object.keys(ANSWER_FLAGS) as (keyof typeof ANSWER_FLAGS)[])
      for (const id of this.choices[field] ?? [])
        if (!this.taken.has(`${field} ${id}`))
          throw new SyncPlanError(`#${id} has no question that --${ANSWER_FLAGS[field]} answers`);
  }
}

/** What a sync would do, row by row: dropped links first, then SpoolEase spools by id, then 3DFP spools nothing fits. */
export function planSync(input: SyncInput): SyncPlan {
  const facts: PairingFacts = { tags: input.tags ?? new Map(), locations: input.locations ?? [] };
  const seById = new Map(input.spoolease.map((spool) => [spool.id, spool]));
  const tdByCode = new Map(input.tdfp.map((spool) => [spool.shortCode, spool]));
  const choices = input.choices ?? {};
  const chosenLinks = choices.link ?? new Map<string, string>();
  const chosenAdds = choices.add ?? new Map<string, number>();
  const unlinks = choices.unlink ?? new Set<string>();
  const answering = new Answering(choices);
  const answers = new AnswerBook(liveAnswers(input.answers ?? [], input.spoolease, input.tdfp));

  const chosenCodes = new Set<string>();
  for (const [id, code] of chosenLinks) {
    if (!seById.has(id)) throw new SyncPlanError(`SpoolEase has no spool #${id}`);
    if (!tdByCode.has(code)) throw new SyncPlanError(`3DFilamentProfiles has no spool ${code}`);
    if (chosenCodes.has(code))
      throw new SyncPlanError(
        `3DFilamentProfiles spool ${code} can't be linked to two SpoolEase spools`,
      );
    chosenCodes.add(code);
  }
  for (const id of chosenAdds.keys()) {
    if (!seById.has(id)) throw new SyncPlanError(`SpoolEase has no spool #${id}`);
    if (chosenLinks.has(id)) throw new SyncPlanError(`#${id} can't be both linked and added`);
    const linked = input.links.find((link) => link.spoolease === id);
    if (linked && !unlinks.has(id))
      throw new SyncPlanError(`#${id} is already linked to ${linked.tdfp}: --unlink ${id} first`);
  }
  for (const id of unlinks)
    if (!input.links.some((link) => link.spoolease === id))
      throw new SyncPlanError(`#${id} isn't linked`);
  const only = choices.only;
  if (only) {
    // A linked spool deleted in SpoolEase is named by its ID, to answer its question.
    for (const id of only)
      if (!seById.has(id) && !input.links.some((link) => link.spoolease === id))
        throw new SyncPlanError(`SpoolEase has no spool #${id}`);
    for (const code of chosenCodes) {
      const holder = input.links.find((link) => link.tdfp === code);
      if (holder && !only.has(holder.spoolease))
        throw new SyncPlanError(
          `3DFP spool ${code} is linked to #${holder.spoolease}, which --only leaves out`,
        );
    }
    const about = [
      ...chosenLinks.keys(),
      ...chosenAdds.keys(),
      ...unlinks,
      ...(Object.keys(ANSWER_FLAGS) as (keyof typeof ANSWER_FLAGS)[]).flatMap((field) => [
        ...(choices[field] ?? []),
      ]),
      ...(choices.distinct?.keys() ?? []),
      ...(choices.same?.keys() ?? []),
      ...(choices.notes?.keys() ?? []),
    ];
    for (const id of about) if (!only.has(id)) throw new SyncPlanError(`#${id} isn't in --only`);
    for (const [copy, kept] of choices.duplicate ?? [])
      if (!only.has(copy) || !seById.has(kept))
        throw new SyncPlanError(`--duplicate ${copy}=${kept} isn't about a spool in --only`);
  }

  // A chosen pair is the user's word on both spools: what was remembered about either no longer stands.
  for (const [id, code] of chosenLinks) {
    const spool = seById.get(id);
    if (spool) {
      answers.drop("deleted-on-3dfp", spoolKey(spool), spool.id);
      answers.drop("local-only", spoolKey(spool), spool.id);
    }
    answers.drop("used-up", tdfpKey(code), id);
    answers.drop("keep", tdfpKey(code), id);
  }
  for (const id of chosenAdds.keys()) {
    const spool = seById.get(id);
    if (spool) answers.drop("deleted-on-3dfp", spoolKey(spool), id);
  }

  // Same filament? The filament links, as the book has them and as this run's answers say.
  const canon = input.canonicalFilament ?? ((id: number) => id);
  const sameFilament = (a: number, b: number) => canon(a) === canon(b);
  const filamentLinks = new Map((input.filaments ?? []).map((link) => [link.code, link]));
  const answerable = (id: string, flag: string): { spool: SpoolRecord; code: string } => {
    const spool = seById.get(id);
    if (!spool) throw new SyncPlanError(`SpoolEase has no spool #${id}`);
    if (!spool.slicerFilament)
      throw new SyncPlanError(`#${id} has no custom filament (CSV code) to answer --${flag} for`);
    return { spool, code: spool.slicerFilament };
  };
  for (const [id, filamentId] of choices.same ?? []) {
    if (knownFilament(filamentId) === null)
      throw new SyncPlanError(`--same takes a 3DFP filament number, not ${filamentId}`);
    const { code } = answerable(id, "same");
    const linked = input.links.find((link) => link.spoolease === id);
    if (linked)
      throw new SyncPlanError(
        `#${id} is linked to ${linked.tdfp}: --same answers spools not on 3DFP yet`,
      );
    filamentLinks.set(code, { code, filamentId, how: "answered", at: input.now.toISOString() });
    answers.drop("distinct", distinctKey(code, canon(filamentId)), id);
    answers.drop("local-only", codeKey(code), id);
  }
  for (const [id, shortCode] of choices.distinct ?? []) {
    const tdfp = tdByCode.get(shortCode);
    if (!tdfp) throw new SyncPlanError(`3DFilamentProfiles has no spool ${shortCode}`);
    const { code } = answerable(id, "distinct");
    const filamentId = knownFilament(tdfp.filamentId);
    if (filamentId === null)
      throw new SyncPlanError(
        `3DFilamentProfiles spool ${shortCode} has no filament to tell apart`,
      );
    if (input.links.some((link) => link.spoolease === id && link.tdfp === shortCode))
      throw new SyncPlanError(`#${id} is linked to ${shortCode}: --forget answers that`);
    answers.give("distinct", distinctKey(code, canon(filamentId)), id, input.now);
    // The code was linked to the very filament it's told apart from: that link was wrong.
    const linkedTo = filamentLinks.get(code)?.filamentId;
    if (linkedTo !== undefined && sameFilament(linkedTo, filamentId)) filamentLinks.delete(code);
  }
  // One physical spool entered twice on one side (B8).
  const givenDuplicates = new Set<string>();
  for (const [extra, kept] of choices.duplicate ?? []) {
    if (extra === kept)
      throw new SyncPlanError(`--duplicate ${extra}=${kept} names one record twice`);
    const spools = [seById.get(extra), seById.get(kept)];
    const codes = [tdByCode.get(extra), tdByCode.get(kept)];
    let key: string;
    // A pair of 3DFP spools is about no SpoolEase spool: --only refuses it.
    let duplicateAbout = "";
    if (spools[0] && spools[1]) {
      duplicateAbout = extra;
      const linked = input.links.find((link) => link.spoolease === extra);
      if (linked)
        throw new SyncPlanError(`#${extra} is linked to ${linked.tdfp}: --unlink ${extra} first`);
      key = duplicateKey(spoolKey(spools[0]), spoolKey(spools[1]));
    } else if (codes[0] && codes[1]) {
      const linked = input.links.find((link) => link.tdfp === extra);
      if (linked)
        throw new SyncPlanError(
          `3DFP spool ${extra} is linked to #${linked.spoolease}: --unlink ${linked.spoolease} first`,
        );
      key = duplicateKey(tdfpKey(extra), tdfpKey(kept));
    } else
      throw new SyncPlanError(
        `--duplicate takes two SpoolEase spool ids or two 3DFP spool codes, not ${extra}=${kept}`,
      );
    answers.give("duplicate", key, duplicateAbout, input.now);
    givenDuplicates.add(key);
  }
  /** Each duplicate's extra record (its key) → the record it duplicates (id or short code) and its answer key. */
  const duplicates = new Map<string, { of: string; key: string }>();
  for (const answer of answers.list()) {
    if (answer.kind !== "duplicate") continue;
    const [extra, kept] = answer.key.split("|");
    if (!extra || !kept) continue;
    const of = kept.startsWith("spool:")
      ? kept.slice("spool:".length, kept.lastIndexOf("@"))
      : kept.slice("tdfp:".length);
    duplicates.set(extra, { of, key: answer.key });
  }

  /** The CSV codes linked to each filament. */
  const owners = new Map<number, Set<string>>();
  for (const link of filamentLinks.values()) {
    const codes = owners.get(canon(link.filamentId)) ?? new Set<string>();
    codes.add(link.code);
    owners.set(canon(link.filamentId), codes);
  }
  /** Other CSV codes already linked to this filament: for `code`, it's a variant's (B5). */
  const othersOf = (code: string, filamentId: number): string[] =>
    [...(owners.get(canon(filamentId)) ?? [])].filter((other) => other !== code);
  const apart = (code: string, filamentId: number) =>
    code !== "" && answers.has("distinct", distinctKey(code, canon(filamentId)));

  /** What a pair kept against its CSV code's filament link is remembered by, while its 3DFP filament stays. */
  const keepKey = (spool: SpoolRecord, tdfp: TdfpSpool, filamentId: number) =>
    `${spoolKey(spool)}|${tdfpKey(tdfp.shortCode)}|filament:${canon(filamentId)}`;
  /**
   * The user puts a spool on 3DFP as this filament: its CSV code isn't kept off 3DFP any more, nor told apart from the
   * filament, unless the code stays linked to another one. True when it does.
   */
  const putOn = (spool: SpoolRecord, filamentId: number | null): boolean => {
    const code = spool.slicerFilament;
    if (!code) return false;
    const linkedTo = filamentLinks.get(code)?.filamentId;
    if (linkedTo !== undefined && filamentId !== null && !sameFilament(linkedTo, filamentId))
      return true;
    answers.drop("local-only", codeKey(code), spool.id);
    if (filamentId === null) return false;
    answers.drop("distinct", distinctKey(code, canon(filamentId)), spool.id);
    return false;
  };

  const dropped: SyncRow[] = [];
  const bySpool = new Map<string, SyncRow>();
  const takenCodes = new Set<string>();
  /** SpoolEase spools left out of matching and adding this run. */
  const skipped = new Set<string>();
  /** New SpoolEase records under a reused ID, waiting for the question about the old one. */
  const held = new Set<string>();

  for (const link of input.links) {
    const spool = seById.get(link.spoolease) ?? null;
    const tdfp = tdByCode.get(link.tdfp) ?? null;
    // A different added_time under the linked ID is another record: the linked one was deleted (C7).
    const reused =
      spool &&
      link.fingerprint.addedTime !== null &&
      spool.addedTime !== null &&
      spool.addedTime !== link.fingerprint.addedTime
        ? spool
        : null;
    const reason = unlinks.has(link.spoolease)
      ? "asked"
      : chosenLinks.has(link.spoolease) || chosenCodes.has(link.tdfp)
        ? "replaced"
        : !spool || reused
          ? "spoolease-gone"
          : !tdfp
            ? "tdfp-gone"
            : null;
    if (reason === null && spool && tdfp) {
      takenCodes.add(tdfp.shortCode);
      // Same filament still? The fingerprint says what each side was; the CSV code's filament link what it should be.
      const code = spool.slicerFilament;
      const print = link.fingerprint;
      const filamentId = knownFilament(tdfp.filamentId);
      const expected = code ? filamentLinks.get(code)?.filamentId : undefined;
      const moved: ("spoolease" | "3dfp")[] = [];
      if (print.slicerFilament !== null && code !== print.slicerFilament) moved.push("spoolease");
      if (
        print.filamentId !== null &&
        filamentId !== null &&
        !sameFilament(print.filamentId, filamentId)
      )
        moved.push("3dfp");
      const changed = moved.length > 0;
      // This pair kept as it is by an earlier answer, while its 3DFP filament stays the one it was kept with.
      const keptKey = filamentId === null ? null : keepKey(spool, tdfp, filamentId);
      const fits =
        (keptKey !== null && answers.has("keep", keptKey)) ||
        (expected !== undefined && filamentId !== null
          ? sameFilament(expected, filamentId)
          : !changed);
      if (fits || answering.take("keep", spool.id)) {
        // A code with no filament link takes this pair's; one with a link keeps it for its other pairs, and this
        // pair is remembered as kept.
        if (!fits && code && filamentId !== null && expected === undefined)
          filamentLinks.set(code, {
            code,
            filamentId,
            how: "answered",
            at: input.now.toISOString(),
          });
        else if (!fits && keptKey !== null) answers.give("keep", keptKey, spool.id, input.now);
        bySpool.set(spool.id, linkedRow(spool, tdfp, link, "kept", input.now));
        continue;
      }
      // A replacement is the code's linked filament, else, while the code is the one linked, the filament it was.
      const was =
        expected ??
        (print.slicerFilament === null || print.slicerFilament === code
          ? (print.filamentId ?? undefined)
          : undefined);
      const replaceWith =
        was !== undefined && (filamentId === null || !sameFilament(was, filamentId)) ? was : null;
      if (answering.take("replace", spool.id)) {
        if (replaceWith === null)
          throw new SyncPlanError(
            `#${spool.id}: no 3DFP filament is known for its custom filament ${code}: --forget ${spool.id}, then --add ${spool.id}=<filament>`,
          );
        const left = remainingGrams(spool);
        bySpool.set(spool.id, {
          kind: "replace",
          spool,
          old: tdfp,
          link,
          filamentId: replaceWith,
          filament: input.filamentById?.(replaceWith) ?? null,
          grams: left === null ? null : Math.min(MAX_GRAMS, left),
          tag: tagToWrite(spool),
        });
        answers.give("used-up", tdfpKey(tdfp.shortCode), spool.id, input.now);
        continue;
      }
      if (answering.take("forget", spool.id)) {
        takenCodes.delete(tdfp.shortCode);
        skipped.add(spool.id);
        dropped.push({
          kind: "unlinked",
          link,
          spool: null,
          tdfp,
          reason: "forgotten",
          patch: null,
        });
        if (code && filamentId !== null)
          answers.give("distinct", distinctKey(code, canon(filamentId)), spool.id, input.now);
        continue;
      }
      bySpool.set(spool.id, {
        kind: "changed",
        spool,
        tdfp,
        link,
        moved,
        expected: expected ?? null,
        replaceWith,
      });
      continue;
    }
    const unlinked = (
      why: Extract<SyncRow, { kind: "unlinked" }>["reason"],
      patch: SpoolPatch | null,
    ) => dropped.push({ kind: "unlinked", link, spool: null, tdfp, reason: why, patch });

    if (reason === "spoolease-gone" && tdfp) {
      // Deleted in SpoolEase (C3): used up goes to 0 g on 3DFP; more left, or unknown, is asked.
      const grams = link.fingerprint.spooleaseGrams ?? link.agreed?.spoolease ?? null;
      const id = link.spoolease;
      if (
        answering.take("usedUp", id) ||
        isUsedUp(grams, link.fingerprint.labelGrams) ||
        tdfp.remainingGrams === 0
      ) {
        unlinked("used-up", tdfp.remainingGrams === 0 ? null : { remainingGrams: 0 });
        answers.give("used-up", tdfpKey(tdfp.shortCode), id, input.now);
      } else if (answering.take("keep", id)) {
        unlinked("spoolease-gone", null);
        answers.give("keep", tdfpKey(tdfp.shortCode), id, input.now);
      } else if (answering.take("restore", id)) {
        unlinked("spoolease-gone", null);
      } else {
        dropped.push({ kind: "spoolease-deleted", link, tdfp, grams, reused });
        takenCodes.add(tdfp.shortCode);
        if (reused) held.add(reused.id);
      }
      continue;
    }
    unlinked(reason ?? "spoolease-gone", null);
    if (reason === "asked") skipped.add(link.spoolease);
    // Deleted on 3DFP (C4): never added again on its own.
    if (reason === "tdfp-gone" && spool && !answering.take("restore", spool.id))
      answers.give("deleted-on-3dfp", spoolKey(spool), spool.id, input.now);
  }
  for (const [id, code] of chosenLinks) {
    const spool = seById.get(id);
    const tdfp = tdByCode.get(code);
    if (!spool || !tdfp) continue;
    // Linked against the code's filament link: the pair is remembered as kept, so it isn't asked about again.
    const filamentId = knownFilament(tdfp.filamentId);
    if (putOn(spool, filamentId) && filamentId !== null)
      answers.give("keep", keepKey(spool, tdfp, filamentId), id, input.now);
    bySpool.set(id, linkedRow(spool, tdfp, null, "chosen", input.now, null, tdfpTag(tdfp, facts)));
    takenCodes.add(code);
  }
  for (const [id, filamentId] of chosenAdds) {
    const spool = seById.get(id);
    if (!spool) continue;
    putOn(spool, knownFilament(filamentId));
    bySpool.set(id, addRow(spool, filamentId, input.filamentById?.(filamentId) ?? null, true));
  }

  // A pair linked across brand spellings teaches that they're one brand (B6): pairs that stay linked as they are, and
  // chosen ones; never a reused ID's or a changed filament's.
  const brandAliases = [...(input.brandAliases ?? [])];
  for (const row of bySpool.values()) {
    if (row.kind !== "linked") continue;
    const known = brandsThrough(brandAliases);
    const from = squash(row.spool.brand);
    const to = squash(row.tdfp.brand);
    if (from && to && known(row.spool.brand) !== known(row.tdfp.brand))
      brandAliases.push({ from, to });
  }
  const brand = brandsThrough(brandAliases);

  // What's remembered about the SpoolEase spools nothing above settled.
  for (const spool of input.spoolease) {
    if (bySpool.has(spool.id) || skipped.has(spool.id)) continue;
    const settled = (why: SettledWhy, answered = false): void => {
      bySpool.set(spool.id, { kind: "settled", spool, tdfp: null, why, answered });
    };
    if (held.has(spool.id)) {
      settled("held");
      continue;
    }
    const key = spoolKey(spool);
    const duplicate = duplicates.get(key);
    if (duplicate) {
      bySpool.set(spool.id, {
        kind: "settled",
        spool,
        tdfp: null,
        why: "duplicate",
        answered: givenDuplicates.has(duplicate.key),
        of: duplicate.of,
      });
      continue;
    }
    if (answers.has("deleted-on-3dfp", key)) {
      if (answering.take("restore", spool.id)) {
        answers.drop("deleted-on-3dfp", key, spool.id);
        continue;
      }
      const local = answering.take("local", spool.id);
      if (local) answers.give("local-only", key, spool.id, input.now);
      const grams = remainingGrams(spool);
      if (answers.has("local-only", key)) settled("local-only", local);
      else if (isUsedUp(grams, spool.labelWeight)) settled("deleted-on-3dfp");
      else bySpool.set(spool.id, { kind: "tdfp-deleted", spool, grams });
    } else if (answers.has("local-only", key)) settled("local-only");
  }

  // A 3DFP spool whose link this run drops is left for import: it may still name the SpoolEase spool (or a new record
  // under its ID) until its clear goes through.
  const unlinkedCodes = new Set(
    dropped.flatMap((row) => (row.kind === "unlinked" ? [row.link.tdfp] : [])),
  );
  // 3DFP spools answered used up, kept apart or duplicates are no SpoolEase spool's until a link names them.
  const answeredApart = (tdfp: TdfpSpool) =>
    answers.has("used-up", tdfpKey(tdfp.shortCode)) ||
    answers.has("keep", tdfpKey(tdfp.shortCode)) ||
    duplicates.has(tdfpKey(tdfp.shortCode));

  // A 3DFP spool that names a SpoolEase spool in its external_id is that spool's, when brand and material agree
  // too (another console's spool #1 is someone else's), unless the book knows the ID is one a moved link's clear left.
  const cleanups = new Map((input.cleanups ?? []).map((cleanup) => [cleanup.tdfp, cleanup]));
  for (const spool of input.spoolease) {
    if (bySpool.has(spool.id) || skipped.has(spool.id)) continue;
    const named = input.tdfp.filter(
      (tdfp) =>
        !takenCodes.has(tdfp.shortCode) &&
        !unlinkedCodes.has(tdfp.shortCode) &&
        !answeredApart(tdfp) &&
        !input.linkedElsewhere?.has(tdfp.shortCode) &&
        tdfp.externalId === externalIdFor(spool.id) &&
        cleanups.get(tdfp.shortCode)?.spoolease !== spool.id &&
        brand(tdfp.brand) === brand(spool.brand) &&
        squash(tdfp.material) === squash(spool.material),
    );
    const only = named[0];
    if (named.length !== 1 || !only) continue;
    bySpool.set(
      spool.id,
      linkedRow(spool, only, null, "recorded", input.now, null, tdfpTag(only, facts)),
    );
    takenCodes.add(only.shortCode);
  }

  const freeTdfp = input.tdfp.filter(
    (spool) => !takenCodes.has(spool.shortCode) && !answeredApart(spool),
  );
  /** The catalog filaments a spool fits by name, but for those answered apart from its CSV code. */
  const named = (spool: SpoolRecord) =>
    addCandidates(spool, input.filamentsFor?.(spool, brand) ?? [], brand).filter(
      (f) => !apart(spool.slicerFilament, f.id),
    );
  /** Of `named`, those no other CSV code is linked to. */
  const clean = (spool: SpoolRecord, filaments: TdfpFilament[]) =>
    filaments.filter((f) => othersOf(spool.slicerFilament, f.id).length === 0);

  // Kept off 3DFP: answered now, or remembered for the spool's CSV code until a filament cataloged since fits it.
  for (const spool of input.spoolease) {
    if (bySpool.has(spool.id) || skipped.has(spool.id)) continue;
    const code = spool.slicerFilament;
    const settled = (answered: boolean): void => {
      bySpool.set(spool.id, { kind: "settled", spool, tdfp: null, why: "local-only", answered });
    };
    if (answering.take("local", spool.id)) {
      if (code)
        answers.give(
          "local-only",
          codeKey(code),
          spool.id,
          input.now,
          named(spool).map((f) => f.id),
        );
      else answers.give("local-only", spoolKey(spool), spool.id, input.now);
      settled(true);
      continue;
    }
    const local = code ? answers.get("local-only", codeKey(code)) : undefined;
    if (!local) continue;
    const seen = new Set(local.seen ?? []);
    if (clean(spool, named(spool)).some((f) => !seen.has(f.id)))
      answers.drop("local-only", codeKey(code), spool.id);
    else settled(false);
  }

  const open = input.spoolease.filter((spool) => !bySpool.has(spool.id) && !skipped.has(spool.id));
  /** The filament a spool's CSV code is linked to: it decides before names (A6). */
  const linkedFilament = (spool: SpoolRecord): number | undefined =>
    spool.slicerFilament ? filamentLinks.get(spool.slicerFilament)?.filamentId : undefined;
  const fits = new Map<string, TdfpSpool[]>();
  const variantSpools = new Map<string, TdfpSpool[]>();
  for (const spool of open) {
    const code = spool.slicerFilament;
    const linkedTo = linkedFilament(spool);
    const fitting = freeTdfp
      .filter((tdfp) => !unlinkedCodes.has(tdfp.shortCode))
      .filter((tdfp) =>
        linkedTo !== undefined
          ? sameFilament(tdfp.filamentId, linkedTo)
          : spoolsMatch(spool, tdfp, brand),
      )
      .filter((tdfp) => !apart(code, tdfp.filamentId));
    // A code with no filament link meeting another code's filament is a variant: never linked by name (B5).
    const variants =
      linkedTo === undefined && code
        ? fitting.filter((tdfp) => othersOf(code, tdfp.filamentId).length > 0)
        : [];
    fits.set(
      spool.id,
      fitting.filter((tdfp) => !variants.includes(tdfp)),
    );
    variantSpools.set(spool.id, variants);
  }
  // Several spools of one filament are paired by what tells them apart; --pair-any pairs the rest of a group (B2).
  const pairings = pairByEvidence(open, fits, facts);
  const unpaired = () => {
    const paired = new Set([...pairings.values()].map((pair) => pair.tdfp.shortCode));
    return new Map(
      open
        .filter((spool) => !pairings.has(spool.id))
        .map((spool) => [
          spool.id,
          (fits.get(spool.id) ?? []).filter((tdfp) => !paired.has(tdfp.shortCode)),
        ]),
    );
  };
  /** What's unpaired, without the 3DFP spools whose tag is known to be another spool's: any way isn't that way. */
  const pairable = () =>
    new Map(
      [...unpaired()].map(([id, candidates]) => {
        const spool = seById.get(id);
        return [id, candidates.filter((tdfp) => !spool || !tagsDiffer(spool, tdfp, facts))];
      }),
    );
  // Asked before any pairing any way, so an answer for each spool of a group is heard, and one evidence paired too.
  const askedBefore = pairable();
  for (const id of choices.pairAny ?? []) {
    const evidenced = (pairings.get(id)?.by ?? null) !== null;
    if (!askedBefore.get(id)?.length && !evidenced) continue;
    answering.take("pairAny", id);
    const rest = pairable();
    if (!rest.get(id)?.length) continue;
    // The spools linked to this one through a 3DFP spool they both fit.
    const group = new Set([id]);
    for (let grown = true; grown; ) {
      grown = false;
      const codes = new Set(
        [...group].flatMap((member) => (rest.get(member) ?? []).map((t) => t.shortCode)),
      );
      for (const [other, candidates] of rest)
        if (!group.has(other) && candidates.some((t) => codes.has(t.shortCode))) {
          group.add(other);
          grown = true;
        }
    }
    const members = open.filter((spool) => group.has(spool.id));
    for (const [member, pair] of pairAnyWay(members, rest)) pairings.set(member, pair);
  }
  const rest = unpaired();
  const pairableRest = pairable();
  const claimed = new Set([...pairings.values()].map((pair) => pair.tdfp.shortCode));
  for (const spool of open) {
    const pairing = pairings.get(spool.id);
    const candidates = rest.get(spool.id) ?? [];
    const linkedTo = linkedFilament(spool);
    if (pairing) {
      bySpool.set(
        spool.id,
        linkedRow(
          spool,
          pairing.tdfp,
          null,
          "matched",
          input.now,
          pairing.by,
          tdfpTag(pairing.tdfp, facts),
        ),
      );
    } else if (candidates.length > 0) {
      const rivals = open
        .filter(
          (other) =>
            other.id !== spool.id &&
            (rest.get(other.id) ?? []).some((tdfp) => candidates.includes(tdfp)),
        )
        .map((other) => other.id);
      bySpool.set(spool.id, {
        kind: "ambiguous",
        spool,
        candidates,
        rivals,
        anyWay: rivals.length > 0 && (pairableRest.get(spool.id) ?? []).length > 0,
      });
      for (const tdfp of candidates) claimed.add(tdfp.shortCode);
    } else if (linkedTo !== undefined) {
      bySpool.set(spool.id, addRow(spool, linkedTo, input.filamentById?.(linkedTo) ?? null, false));
    } else {
      const filaments = named(spool);
      const fitting = spool.slicerFilament ? clean(spool, filaments) : filaments;
      const variantFilaments = filaments.filter((f) => !fitting.includes(f));
      const variantTdfp = variantSpools.get(spool.id) ?? [];
      const one = fitting[0];
      if (fitting.length === 1 && one) bySpool.set(spool.id, addRow(spool, one.id, one, false));
      else if (fitting.length === 0 && (variantFilaments.length || variantTdfp.length)) {
        const codes = new Set(
          [...variantFilaments.map((f) => f.id), ...variantTdfp.map((t) => t.filamentId)].flatMap(
            (id) => othersOf(spool.slicerFilament, id),
          ),
        );
        bySpool.set(spool.id, {
          kind: "variant",
          spool,
          filaments: variantFilaments,
          candidates: variantTdfp,
          codes: [...codes].sort(),
        });
      } else bySpool.set(spool.id, { kind: "suggest", spool, filaments: fitting });
    }
  }

  for (const [id, note] of choices.notes ?? []) {
    const row = bySpool.get(id);
    if (row?.kind !== "add" && row?.kind !== "replace")
      throw new SyncPlanError(`#${id} isn't added to 3DFP in this plan: --note goes with --add`);
    row.note = note;
  }

  const spoolRows = [...input.spoolease]
    .sort(byId)
    .map((spool) => bySpool.get(spool.id))
    .filter((row): row is SyncRow => row !== undefined);
  const linkedRows = spoolRows.filter((row) => row.kind === "linked");
  // Whether the tag a recorded clean-up's 3DFP spool holds goes: the moved spool's does, as read; else (the moved spool
  // gone from SpoolEase, or a spool reusing its ID, which the record can't tell apart) when it's one the record names,
  // but never a tag a SpoolEase spool holds: that's the spool's.
  // Unread, it's undefined, and the spool is worth a read (tagReads, for the SpoolEase spool the row is of): 3DFP's list
  // names no bambu_tag_id, and its bambu_tag_uid only ever tells a match, so neither proves what's there, and clearing a
  // tag that isn't the spool's would undo a real one.
  const unreadCleanups = new Map<string, string>();
  const staleTag = (
    tdfp: TdfpSpool,
    cleanup: Cleanup,
    of: SpoolRecord | undefined,
    moved: SpoolRecord | undefined,
  ): boolean | undefined => {
    // Gone, with only the ID to go: no tag would be, so none is worth a read.
    if (!moved && cleanup.tag === null) return false;
    const onTdfp = tdfpTag(tdfp, facts);
    if (onTdfp === undefined) {
      unreadCleanups.set(tdfp.shortCode, of?.id ?? cleanup.spoolease);
      return undefined;
    }
    if (of && holdsTag(of, onTdfp) && of !== moved) return false;
    if (moved && holdsTag(moved, onTdfp)) return true;
    return (
      cleanup.tag !== null &&
      tagsHold(cleanup.tag, onTdfp) &&
      !input.spoolease.some((spool) => holdsTag(spool, onTdfp))
    );
  };
  // A spool linked to one a moved link's failed clear left its ID on, with no tag of its own to write there: the old
  // tag goes in the same update, else the record would fall away, once the new link's ID is written, with it still on.
  // Unread, the ID waits for the read, and the record with it.
  for (const row of linkedRows) {
    const cleanup = cleanups.get(row.tdfp.shortCode);
    if (
      !cleanup ||
      cleanup.spoolease === row.spool.id ||
      row.tdfp.externalId !== externalIdFor(cleanup.spoolease) ||
      (row.patch && "bambuTagId" in row.patch)
    )
      continue;
    const moved = input.spoolease.find((spool) => spool.id === cleanup.spoolease);
    const stale = staleTag(row.tdfp, cleanup, row.spool, moved);
    if (stale) row.patch = { ...row.patch, bambuTagId: null };
    else if (stale === undefined && row.patch) {
      const { externalId: _, ...rest } = row.patch;
      row.patch = Object.keys(rest).length ? rest : null;
    }
  }
  // One the book recorded a moved link's failed clear of, still naming that SpoolEase spool, now linked to another, or
  // to none for good (gone from SpoolEase with no question keeping its link, or settled where it is): the ID is cleared,
  // and the tag when it's that spool's or one the record names that no spool holds (staleTag), once read. Only that
  // record tells it apart from a spool another console named with the same ID. Not one another console links now, nor
  // a used-up one, which is finished off.
  const leftover = (tdfp: TdfpSpool): Extract<SyncRow, { kind: "leftover" }> | null => {
    const cleanup = cleanups.get(tdfp.shortCode);
    if (!cleanup) return null;
    const linked = linkedRows.find(
      (row) => row.spool.id === cleanup.spoolease && row.tdfp.shortCode !== tdfp.shortCode,
    );
    const present = seById.get(cleanup.spoolease);
    const row = bySpool.get(cleanup.spoolease);
    const free = present
      ? row?.kind === "settled" && row.why !== "held"
      : !dropped.some(
          (each) => each.kind === "spoolease-deleted" && each.link.spoolease === cleanup.spoolease,
        );
    if (
      !(linked || free) ||
      tdfp.externalId !== externalIdFor(cleanup.spoolease) ||
      unlinkedCodes.has(tdfp.shortCode) ||
      input.linkedElsewhere?.has(tdfp.shortCode) ||
      answers.has("used-up", tdfpKey(tdfp.shortCode))
    )
      return null;
    const moved = linked?.spool ?? present;
    const stale = staleTag(tdfp, cleanup, moved, moved);
    if (stale === undefined) return null;
    const patch: SpoolPatch = { externalId: null };
    if (stale) patch.bambuTagId = null;
    return {
      kind: "leftover",
      tdfp,
      spoolease: cleanup.spoolease,
      of: linked?.tdfp.shortCode ?? null,
      patch,
    };
  };
  // A 3DFP spool alone holding a linked spool's tag is that spool entered twice: either side's tag of a Bambu Lab spool.
  // One whose link this run drops isn't: the tag it holds may be one that link left there.
  const tdfpOnly: SyncRow[] = freeTdfp
    .filter((tdfp) => !claimed.has(tdfp.shortCode))
    .map((tdfp): SyncRow => {
      const left = leftover(tdfp);
      if (left) return left;
      const twin = linkedRows.find(
        (row) =>
          !unlinkedCodes.has(tdfp.shortCode) &&
          row.tdfp.shortCode !== tdfp.shortCode &&
          (holdsTag(row.spool, tdfpTag(tdfp, facts)) || holdsTag(row.spool, propertiesTag(tdfp))),
      );
      return twin
        ? {
            kind: "settled",
            spool: null,
            tdfp,
            why: "duplicate",
            answered: false,
            of: twin.tdfp.shortCode,
          }
        : { kind: "tdfp-only", tdfp };
    });
  // A used-up spool still holding its ID is finished off, unless another console's spool is linked to it since: the
  // weight and ID are that one's.
  for (const tdfp of input.tdfp)
    if (
      answers.has("used-up", tdfpKey(tdfp.shortCode)) &&
      !input.linkedElsewhere?.has(tdfp.shortCode) &&
      tdfp.remainingGrams > 0 &&
      tdfp.externalId?.startsWith(EXTERNAL_ID_PREFIX) &&
      !takenCodes.has(tdfp.shortCode) &&
      !unlinkedCodes.has(tdfp.shortCode)
    )
      tdfpOnly.push({ kind: "zero", tdfp, patch: { remainingGrams: 0, externalId: null } });
  for (const tdfp of input.tdfp) {
    const duplicate = duplicates.get(tdfpKey(tdfp.shortCode));
    if (duplicate && !takenCodes.has(tdfp.shortCode))
      tdfpOnly.push({
        kind: "settled",
        spool: null,
        tdfp,
        why: "duplicate",
        answered: givenDuplicates.has(duplicate.key),
        of: duplicate.of,
      });
  }
  // A link that goes clears the ID it left on 3DFP, unless that spool is linked to the same SpoolEase spool again.
  const relinked = new Set(
    spoolRows.flatMap((row) =>
      row.kind === "linked" ? [`${row.spool.id} ${row.tdfp.shortCode}`] : [],
    ),
  );
  for (const row of dropped)
    if (
      row.kind === "unlinked" &&
      row.tdfp?.externalId === externalIdFor(row.link.spoolease) &&
      !relinked.has(`${row.link.spoolease} ${row.tdfp.shortCode}`)
    )
      row.patch = { ...row.patch, externalId: null };
  // A link that moves to another 3DFP spool takes its tag along: left on the old spool, it would make that one look the
  // new one's duplicate. 3DFP clears it itself when the new spool's tag is written, but not when that one already held
  // the spool's other side. Unread, the tag the link last left there is taken as still on it.
  const linkedSpools = new Map(
    spoolRows.flatMap((row) => (row.kind === "linked" ? [[row.spool.id, row] as const] : [])),
  );
  for (const row of dropped) {
    if (row.kind !== "unlinked" || !row.tdfp) continue;
    const moved = linkedSpools.get(row.link.spoolease);
    if (!moved || moved.tdfp.shortCode === row.tdfp.shortCode) continue;
    const onTdfp = tdfpTag(row.tdfp, facts);
    if (holdsTag(moved.spool, onTdfp === undefined ? row.link.tag : onTdfp))
      row.patch = { ...row.patch, bambuTagId: null };
  }
  answering.check();
  const planned = [...dropped, ...spoolRows, ...tdfpOnly];
  // A plan of some spools keeps their rows; every other link stays as it was, every other answer too.
  const rows = only ? planned.filter((row) => only.has(rowSpool(row) ?? "")) : planned;
  const carried = only
    ? planned.flatMap((row) => {
        if (only.has(rowSpool(row) ?? "")) return [];
        const link = rowLink(row);
        return link ? [link] : [];
      })
    : [];
  // Where each SpoolEase spool is linked once the plan is applied, a link kept while its question is open included, and
  // a spool --only leaves out where it was: a clean-up is owed while its spool still names the ID and isn't linked to
  // it, though no row can make it yet.
  const linkedTo = new Map([
    ...rows.flatMap((row): [string, string][] => {
      if (row.kind === "linked") return [[row.spool.id, row.tdfp.shortCode]];
      if (row.kind === "changed" || row.kind === "spoolease-deleted" || row.kind === "replace")
        return [[row.link.spoolease, row.link.tdfp]];
      return [];
    }),
    ...carried.map((link): [string, string] => [link.spoolease, link.tdfp]),
  ]);
  const tdfpByCode = new Map(input.tdfp.map((tdfp) => [tdfp.shortCode, tdfp]));
  return {
    rows,
    calls: planCalls(rows),
    changes: rows.filter(rowChanges).length,
    answers: only ? answers.scoped(only) : answers.list(),
    filaments: [...filamentLinks.values()],
    brandAliases,
    carried,
    cleanups: [...cleanups.values()].filter((cleanup) => {
      const to = linkedTo.get(cleanup.spoolease);
      return (
        tdfpByCode.get(cleanup.tdfp)?.externalId === externalIdFor(cleanup.spoolease) &&
        to !== cleanup.tdfp &&
        !input.linkedElsewhere?.has(cleanup.tdfp)
      );
    }),
    tagReads: [
      ...new Set([
        ...tagsWorthReading(
          open.filter((spool) => !only || only.has(spool.id)),
          fits,
          pairings,
          facts,
        ),
        ...[...unreadCleanups]
          .filter(([, spoolId]) => !only || only.has(spoolId))
          .map(([code]) => code),
      ]),
    ].sort(),
    now: input.now,
  };
}

export interface RowOutcome {
  row: SyncRow;
  ok: boolean;
  error: string | null;
  /** add: the new 3DFP spool's short code. */
  created?: string;
}

export interface AppliedSync {
  /** The links to keep, in the plan's order: what was sent, or what was already there for rows whose calls failed. */
  links: SpoolLink[];
  /**
   * The filament links to keep: the plan's, then the filament each kept link and successful add shows a CSV code the
   * plan has none for is, one per code, in the plan's order.
   */
  filaments: FilamentLink[];
  /** The clean-ups to keep: the plan's, but those made, and each moved link's clear that didn't go through. */
  cleanups: Cleanup[];
  /** One per row that needed API calls, in the plan's order. */
  outcomes: RowOutcome[];
  /** Requests sent: what the quota was charged. */
  calls: number;
}

type LinkedRow = Extract<SyncRow, { kind: "linked" }>;
type UpdateRow = Extract<SyncRow, { kind: "linked" | "unlinked" | "zero" | "leftover" }> & {
  patch: SpoolPatch;
};
type AddRow = Extract<SyncRow, { kind: "add" | "replace" }>;

/** The 3DFP spool an update goes to. */
const updateCode = (row: UpdateRow): string =>
  row.kind === "unlinked" ? row.link.tdfp : row.tdfp.shortCode;

/** A linked row whose update didn't go through keeps the link, without what wasn't sent. */
const unsentLink = (row: LinkedRow): SpoolLink => ({
  ...row.after,
  agreed: row.before?.agreed ?? null,
  tag: row.before?.tag ?? null,
  fingerprint: { ...row.after.fingerprint, tdfpGrams: row.tdfp.remainingGrams },
});

/**
 * Sends the plan's 3DFP writes: the linked and unlinked spools' updates in bulk, MAX_BULK_UPDATES a call, then each
 * add with its tag and SpoolEase ID. A failed update or add doesn't stop the others; a used-up quota stops all calls.
 */
export async function applySync(
  plan: SyncPlan,
  client: FilamentProfilesClient,
  onRow: (outcome: RowOutcome) => void = () => {},
): Promise<AppliedSync> {
  const results = new Map<SyncRow, { link: SpoolLink | null; outcome: RowOutcome }>();
  let calls = 0;
  let quotaGone: string | null = null;
  const settle = (row: SyncRow, link: SpoolLink | null, outcome: RowOutcome) => {
    results.set(row, { link, outcome });
    onRow(outcome);
  };
  // A request that failed still cost a call, unless the quota stopped it before it was sent.
  const failed = (err: unknown): string => {
    if (err instanceof QuotaError) quotaGone = err.message;
    else calls += 1;
    return errorMessage(err);
  };

  // A link that goes but whose ID couldn't be cleared stays, so the next sync clears it instead of relinking.
  const keptOnFailure = (row: UpdateRow): SpoolLink | null =>
    row.kind === "linked"
      ? unsentLink(row)
      : row.kind === "zero" || row.kind === "leftover"
        ? null
        : row.reason === "asked" ||
            row.reason === "spoolease-gone" ||
            row.reason === "used-up" ||
            row.reason === "forgotten"
          ? row.link
          : null;
  const pending = plan.rows.filter(
    (row): row is UpdateRow =>
      (row.kind === "linked" ||
        row.kind === "unlinked" ||
        row.kind === "zero" ||
        row.kind === "leftover") &&
      row.patch !== null,
  );
  // An update the API would refuse fails alone, without a call, instead of failing its whole batch.
  const updates: UpdateRow[] = [];
  for (const row of pending) {
    const problem = patchProblem(row.patch);
    if (problem) settle(row, keptOnFailure(row), { row, ok: false, error: problem });
    else updates.push(row);
  }
  for (let start = 0; start < updates.length; start += MAX_BULK_UPDATES) {
    const batch = updates.slice(start, start + MAX_BULK_UPDATES);
    let answers: BulkSpoolResult[] | null = null;
    let error: string | null = quotaGone;
    if (!error) {
      try {
        answers = await client.updateSpools(
          batch.map((row) => ({ shortCode: updateCode(row), ...row.patch })),
        );
        calls += 1;
      } catch (err) {
        error = failed(err);
      }
    }
    batch.forEach((row, index) => {
      const answer = answers?.[index];
      // A link that goes is gone once its ID is cleared.
      if (answer?.ok)
        settle(row, row.kind === "linked" ? row.after : null, { row, ok: true, error: null });
      else
        settle(row, keptOnFailure(row), {
          row,
          ok: false,
          error: answer && !answer.ok ? answer.error : (error ?? "not sent"),
        });
    });
  }

  for (const row of plan.rows.filter(
    (row): row is AddRow => row.kind === "add" || row.kind === "replace",
  )) {
    // A replacement that didn't go through keeps the link it was to replace.
    const unchanged = row.kind === "replace" ? row.link : null;
    if (quotaGone) {
      settle(row, unchanged, { row, ok: false, error: quotaGone });
      continue;
    }
    const note = row.note ?? (row.kind === "replace" ? `replaces ${row.old.shortCode}` : null);
    let added: AddedSpool;
    try {
      added = await client.addSpool({
        filamentId: row.filamentId,
        ...(row.grams === null ? {} : { remainingGrams: row.grams }),
        ...(row.tag ? { bambuTagId: row.tag } : {}),
        externalId: externalIdFor(row.spool.id),
        ...(note ? { notes: note } : {}),
      });
    } catch (err) {
      settle(row, unchanged, { row, ok: false, error: failed(err) });
      continue;
    }
    calls += 1;
    if (!added.created) {
      settle(row, unchanged, { row, ok: false, error: "3DFilamentProfiles created no spool" });
      continue;
    }
    const code = added.spool.shortCode;
    const link: SpoolLink = {
      spoolease: row.spool.id,
      tdfp: code,
      agreed: row.grams === null ? null : { spoolease: row.grams, tdfp: row.grams },
      tag: row.tag,
      linkedAt: plan.now.toISOString(),
      fingerprint: fingerprintOf(row.spool, row.filamentId, remainingGrams(row.spool), row.grams),
    };
    if (row.kind === "replace") {
      // The old spool goes to 0 g, and stops naming this SpoolEase spool.
      const old: SpoolPatch & { shortCode: string } = {
        shortCode: row.old.shortCode,
        remainingGrams: 0,
        ...(row.old.externalId === externalIdFor(row.spool.id) ? { externalId: null } : {}),
      };
      let error: string | null = quotaGone;
      if (!error) {
        try {
          const [answer] = await client.updateSpools([old]);
          calls += 1;
          if (answer && !answer.ok) error = answer.error;
        } catch (err) {
          error = failed(err);
        }
      }
      settle(row, link, {
        row,
        ok: error === null,
        error: error && `the old spool ${row.old.shortCode} wasn't set to 0 g: ${error}`,
        created: code,
      });
      continue;
    }
    settle(row, link, { row, ok: true, error: null, created: code });
  }

  const links: SpoolLink[] = [...plan.carried];
  const outcomes: RowOutcome[] = [];
  const filaments = new Map<string, FilamentLink>();
  // A pair stands even when its update failed; an add counts once 3DFP made the spool.
  const record = (spool: SpoolRecord, filamentId: number, how: FilamentLink["how"]) => {
    if (
      spool.slicerFilament &&
      knownFilament(filamentId) !== null &&
      !filaments.has(spool.slicerFilament)
    )
      filaments.set(spool.slicerFilament, {
        code: spool.slicerFilament,
        filamentId,
        how,
        at: plan.now.toISOString(),
      });
  };
  for (const row of plan.rows) {
    const result = results.get(row);
    if (result) {
      if (result.link) links.push(result.link);
      outcomes.push(result.outcome);
    } else if (row.kind === "linked") links.push(row.after);
    // An open question about a linked pair keeps its link until it's answered.
    else if (row.kind === "spoolease-deleted" || row.kind === "changed") links.push(row.link);
    if (row.kind === "linked") record(row.spool, row.tdfp.filamentId, "linked");
    else if (row.kind === "add" && result?.link) record(row.spool, row.filamentId, "added");
    else if (
      row.kind === "replace" &&
      result?.outcome.created &&
      result.link?.tdfp === result.outcome.created
    )
      record(row.spool, row.filamentId, "added");
  }
  // A moved link whose clear failed leaves its ID on the old spool: recorded, the next sync finishes the clear.
  const cleanups = plan.cleanups.filter(
    (cleanup) =>
      !outcomes.some(
        (outcome) =>
          outcome.ok &&
          outcome.row.kind === "leftover" &&
          outcome.row.tdfp.shortCode === cleanup.tdfp,
      ),
  );
  for (const { row, ok } of outcomes)
    if (
      !ok &&
      row.kind === "unlinked" &&
      row.reason === "replaced" &&
      row.patch?.externalId === null
    ) {
      // The tags the moved spool has, the ones the clear was to take off.
      const moved = plan.rows.find(
        (each) => each.kind === "linked" && each.spool.id === row.link.spoolease,
      );
      cleanups.push({
        tdfp: row.link.tdfp,
        spoolease: row.link.spoolease,
        tag: "bambuTagId" in row.patch && moved?.kind === "linked" ? moved.spool.tagId : null,
      });
    }
  return {
    links,
    filaments: recordFilamentLinks(plan.filaments, [...filaments.values()]),
    cleanups,
    outcomes,
    calls,
  };
}
