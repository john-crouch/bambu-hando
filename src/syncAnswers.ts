// ABOUTME: The spool sync's remembered answers: what each one is keyed by, when one falls away, and the used-up rule.
// ABOUTME: A key names its subject (a SpoolEase spool record, a 3DFP spool, a CSV code, or a pair), so a changed subject drops it.

import type { TdfpSpool } from "./filamentProfiles.js";
import type { SpoolRecord } from "./spoolease.js";
import { type Answer, type AnswerKind, EXTERNAL_ID_PREFIX } from "./spoolLinks.js";

/** Grams left at or under which a spool counts as used up. */
export const USED_UP_G = 50;
/** The share of its label weight under which a spool counts as used up. */
export const USED_UP_SHARE = 0.05;

/** Used up by what's known: at most USED_UP_G left, or under USED_UP_SHARE of the label weight; unknown isn't. */
export function isUsedUp(grams: number | null, labelGrams: number | null): boolean {
  if (grams === null) return false;
  return grams <= USED_UP_G || (labelGrams !== null && grams < labelGrams * USED_UP_SHARE);
}

/** One SpoolEase spool record: its ID with its added_time, so a reused ID is another record. */
export const spoolKey = (spool: Pick<SpoolRecord, "id" | "addedTime">): string =>
  `spool:${spool.id}@${spool.addedTime ?? ""}`;
export const tdfpKey = (shortCode: string): string => `tdfp:${shortCode}`;
export const codeKey = (code: string): string => `code:${code}`;
/** A SpoolEase custom filament (CSV code) that isn't this 3DFP filament. */
export const distinctKey = (code: string, filamentId: number): string =>
  `code:${code}|filament:${filamentId}`;
/** `extra` is the same physical spool as `kept`, entered twice on one side: both spool or both tdfp keys. */
export const duplicateKey = (extra: string, kept: string): string => `${extra}|${kept}`;

/**
 * The answers whose subjects are still there: a SpoolEase record's while that record is, a 3DFP spool's while that
 * spool is (a used-up one while 3DFP shows it empty, or it still holds a SpoolEase ID whose clear is unfinished), a
 * pair's while both records are. A CSV code's and a filament's stay.
 */
export function liveAnswers(
  answers: readonly Answer[],
  spoolease: readonly SpoolRecord[],
  tdfp: readonly TdfpSpool[],
): Answer[] {
  const records = new Set(spoolease.map(spoolKey));
  const spools = new Map(tdfp.map((spool) => [tdfpKey(spool.shortCode), spool]));
  const lives = (key: string, kind: AnswerKind): boolean => {
    if (key.startsWith("spool:")) return records.has(key);
    if (key.startsWith("tdfp:")) {
      const spool = spools.get(key);
      return (
        spool !== undefined &&
        (kind !== "used-up" ||
          spool.remainingGrams === 0 ||
          spool.externalId?.startsWith(EXTERNAL_ID_PREFIX) === true)
      );
    }
    return true;
  };
  return answers.filter((answer) =>
    answer.key.split("|").every((part) => lives(part, answer.kind)),
  );
}

/** An answer given or dropped while planning, and the SpoolEase spool it was about. */
interface AnswerChange {
  answer: Answer;
  given: boolean;
  about: string;
}

/**
 * The answers a plan works with: looked up, given and dropped by kind and key, listed in the order given. Each change
 * names the SpoolEase spool it's about, so a plan of some spools keeps only the changes about them (`scoped`).
 */
export class AnswerBook {
  private readonly byKey = new Map<string, Answer>();
  private readonly changes: AnswerChange[] = [];

  constructor(private readonly before: readonly Answer[]) {
    for (const answer of before) this.byKey.set(`${answer.kind} ${answer.key}`, answer);
  }

  get(kind: AnswerKind, key: string): Answer | undefined {
    return this.byKey.get(`${kind} ${key}`);
  }

  has(kind: AnswerKind, key: string): boolean {
    return this.byKey.has(`${kind} ${key}`);
  }

  /** Gives an answer about SpoolEase spool `about`. */
  give(kind: AnswerKind, key: string, about: string, at: Date, seen?: number[]): void {
    const answer = { kind, key, at: at.toISOString(), ...(seen ? { seen } : {}) };
    this.byKey.set(`${kind} ${key}`, answer);
    this.changes.push({ answer, given: true, about });
  }

  /** Drops an answer, if there is one, about SpoolEase spool `about`. */
  drop(kind: AnswerKind, key: string, about: string): void {
    const answer = this.byKey.get(`${kind} ${key}`);
    if (!answer) return;
    this.byKey.delete(`${kind} ${key}`);
    this.changes.push({ answer, given: false, about });
  }

  list(): Answer[] {
    return [...this.byKey.values()];
  }

  /** The answers as they were, with only the changes about the spools in `only`. */
  scoped(only: ReadonlySet<string>): Answer[] {
    const book = new Map(this.before.map((answer) => [`${answer.kind} ${answer.key}`, answer]));
    for (const change of this.changes) {
      if (!only.has(change.about)) continue;
      const key = `${change.answer.kind} ${change.answer.key}`;
      if (change.given) book.set(key, change.answer);
      else book.delete(key);
    }
    return [...book.values()];
  }
}
