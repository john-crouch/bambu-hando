// ABOUTME: The spool sync's remembered answers: what each one is keyed by, when one falls away, and the used-up rule.
// ABOUTME: A key names its subject (a SpoolEase spool record, a 3DFP spool, a CSV code, or a pair), so a changed subject drops it.

import type { TdfpSpool } from "./filamentProfiles.js";
import type { SpoolRecord } from "./spoolease.js";
import type { Answer, AnswerKind } from "./spoolLinks.js";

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
 * spool is (a used-up one only while 3DFP shows it empty), a duplicate's while both records are. A CSV code's stay.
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
      return spool !== undefined && (kind !== "used-up" || spool.remainingGrams === 0);
    }
    return true;
  };
  return answers.filter((answer) =>
    answer.kind === "duplicate"
      ? answer.key.split("|").every((part) => lives(part, answer.kind))
      : lives(answer.key, answer.kind),
  );
}

/** The answers a plan works with: looked up, given and dropped by kind and key, listed in the order given. */
export class AnswerBook {
  private readonly byKey = new Map<string, Answer>();

  constructor(answers: readonly Answer[]) {
    for (const answer of answers) this.byKey.set(`${answer.kind} ${answer.key}`, answer);
  }

  get(kind: AnswerKind, key: string): Answer | undefined {
    return this.byKey.get(`${kind} ${key}`);
  }

  has(kind: AnswerKind, key: string): boolean {
    return this.byKey.has(`${kind} ${key}`);
  }

  give(kind: AnswerKind, key: string, at: Date, seen?: number[]): void {
    this.byKey.set(`${kind} ${key}`, {
      kind,
      key,
      at: at.toISOString(),
      ...(seen ? { seen } : {}),
    });
  }

  drop(kind: AnswerKind, key: string): void {
    this.byKey.delete(`${kind} ${key}`);
  }

  list(): Answer[] {
    return [...this.byKey.values()];
  }
}
