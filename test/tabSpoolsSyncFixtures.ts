// ABOUTME: Fixtures for the Spools tab's 3DFP sync page tests: a basis as read, its plan, and the page as it shows them.
// ABOUTME: Plans come from planWith on fixture records, so the page's questions are the ones `3dfp sync` asks.

import type { TdfpFilament, TdfpSpool } from "../src/filamentProfiles.js";
import type { SpoolRecord } from "../src/spoolease.js";
import { emptyBook } from "../src/spoolLinks.js";
import { planSync, type SyncChoices, type SyncPlan } from "../src/spoolSync.js";
import type { SyncBasis } from "../src/spoolSyncSession.js";
import type { TabMsg } from "../src/tui/core/types.js";
import { NOW, sePool, tdSpool } from "./syncFixtures.js";

/** SpoolEase spool `id` with `grams` left (its core weighs 189 g), no tag. */
export const se = (id: string, grams: number, overrides: Partial<SpoolRecord> = {}) =>
  sePool({ id, tagId: "", currentWeight: 189 + grams, ...overrides });
export const td = (shortCode: string, grams: number, overrides: Partial<TdfpSpool> = {}) =>
  tdSpool({ shortCode, remainingGrams: grams, location: null, externalId: null, ...overrides });

/** Two SpoolEase spools and two 3DFP spools of one filament, too close to tell apart. */
export const CLOSE = {
  spoolease: [se("1", 500), se("2", 501)],
  tdfp: [td("A", 503), td("B", 500)],
};

export function basisOf(spoolease: SpoolRecord[], tdfp: TdfpSpool[]): SyncBasis {
  return {
    account: "acct1",
    host: "127.0.0.1",
    spoolease,
    tdfp,
    fromCache: true,
    fetchedAt: NOW,
    book: emptyBook(),
    linkWarning: null,
    linkedElsewhere: new Set(),
    tags: new Map(),
  };
}

export function planOf(
  basis: SyncBasis,
  choices: SyncChoices = {},
  filaments: TdfpFilament[] = [],
): SyncPlan {
  return planSync({
    spoolease: basis.spoolease,
    tdfp: basis.tdfp,
    links: basis.book.links,
    cleanups: basis.book.cleanups,
    choices,
    filamentsFor: () => filaments,
    now: NOW,
  });
}

/** What reading both sides sends the tab (as the shell delivers it, unwrapped), for the read numbered seq. */
export function readyMsg(
  seq: number,
  basis: SyncBasis,
  plan: SyncPlan = planOf(basis),
  extra: Partial<{ notes: string[]; calls: number; quota: string | null; dropped: boolean }> = {},
): TabMsg {
  return {
    type: "spools/syncReady",
    seq,
    basis,
    plan,
    notes: [],
    calls: 0,
    quota: "900 of 1000 left this month",
    dropped: false,
    ...extra,
  } as unknown as TabMsg;
}
