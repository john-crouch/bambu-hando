// ABOUTME: Tests the spool sync planner when a linked spool is deleted on one side (C3, C4) or SpoolEase reuses its ID (C7).
// ABOUTME: Nothing deleted is re-added on its own; used-up spools go to 0 g on 3DFP; the rest is asked once and remembered.

import { describe, expect, it } from "vitest";

import type { Answer } from "../src/spoolLinks.js";
import { planSync, SyncPlanError } from "../src/spoolSync.js";
import { filament, kinds, link, NOW, print, sePool, tdSpool } from "./syncFixtures.js";

const plan = (input: Partial<Parameters<typeof planSync>[0]> = {}) =>
  planSync({
    spoolease: [sePool()],
    tdfp: [tdSpool()],
    links: [],
    now: NOW,
    filamentsFor: () => [filament()],
    ...input,
  });

const answer = (kind: Answer["kind"], key: string): Answer => ({
  kind,
  key,
  at: "2026-11-10T10:00:00.000Z",
});
const given = (kind: Answer["kind"], key: string): Answer => ({ kind, key, at: NOW.toISOString() });

/** sePool with `grams` left (its core weighs 189 g). */
const withLeft = (grams: number, overrides: Parameters<typeof sePool>[0] = {}) =>
  sePool({ currentWeight: 189 + grams, ...overrides });

describe("a 3DFP spool deleted while linked (C4)", () => {
  it("never adds the SpoolEase spool again on its own, and asks when filament was left", () => {
    const result = plan({ tdfp: [], links: [link()] });
    expect(result.rows).toEqual([
      {
        kind: "unlinked",
        link: link(),
        spool: null,
        tdfp: null,
        reason: "tdfp-gone",
        patch: null,
      },
      { kind: "tdfp-deleted", spool: sePool(), grams: 564 },
    ]);
    expect(result.answers).toEqual([given("deleted-on-3dfp", "spool:1@")]);
    expect(result.calls).toBe(0);
  });

  it("asks nothing when the filament was used up", () => {
    const spool = withLeft(30);
    const result = plan({ spoolease: [spool], tdfp: [], links: [link()] });
    expect(result.rows).toMatchObject([
      { kind: "unlinked", reason: "tdfp-gone" },
      { kind: "settled", spool, tdfp: null, why: "deleted-on-3dfp", answered: false },
    ]);
  });

  it("keeps asking on later runs, matching it to nothing", () => {
    const result = plan({ answers: [answer("deleted-on-3dfp", "spool:1@")] });
    expect(result.rows).toEqual([
      { kind: "tdfp-deleted", spool: sePool(), grams: 564 },
      { kind: "tdfp-only", tdfp: tdSpool() },
    ]);
    expect(result.answers).toEqual([answer("deleted-on-3dfp", "spool:1@")]);
    expect(result.changes).toBe(0);
  });

  it("adds it again with --restore, forgetting the answer", () => {
    const later = plan({
      tdfp: [],
      answers: [answer("deleted-on-3dfp", "spool:1@")],
      choices: { restore: new Set(["1"]) },
    });
    expect(kinds(later.rows)).toEqual(["add"]);
    expect(later.answers).toEqual([]);
    const sameRun = plan({ tdfp: [], links: [link()], choices: { restore: new Set(["1"]) } });
    expect(kinds(sameRun.rows)).toEqual(["unlinked", "add"]);
    expect(sameRun.answers).toEqual([]);
  });

  it("keeps it SpoolEase-only with --local, and stops asking", () => {
    const result = plan({
      tdfp: [],
      answers: [answer("deleted-on-3dfp", "spool:1@")],
      choices: { local: new Set(["1"]) },
    });
    expect(result.rows).toEqual([
      { kind: "settled", spool: sePool(), tdfp: null, why: "local-only", answered: true },
    ]);
    expect(result.changes).toBe(1);
    const next = plan({ tdfp: [], answers: result.answers });
    expect(next.rows).toMatchObject([{ kind: "settled", why: "local-only", answered: false }]);
    expect(next.changes).toBe(0);
  });

  it("forgets the answer once the SpoolEase spool is gone or is another record", () => {
    const answers = [answer("deleted-on-3dfp", "spool:1@100"), answer("local-only", "spool:1@100")];
    const other = plan({ spoolease: [sePool({ addedTime: 200 })], answers });
    expect(other.rows).toMatchObject([{ kind: "linked", how: "matched" }]);
    expect(other.answers).toEqual([]);
    expect(plan({ spoolease: [], answers }).answers).toEqual([]);
  });
});

describe("a SpoolEase spool deleted while linked (C3)", () => {
  const gone = (grams: number | null, labelGrams = 1000) =>
    link({
      agreed: grams === null ? null : { spoolease: grams, tdfp: grams },
      fingerprint: print({ spooleaseGrams: grams, tdfpGrams: grams, labelGrams }),
    });
  const named = tdSpool({ externalId: "spoolease:1", remainingGrams: 40 });

  it("sets a used-up spool to 0 g on 3DFP, clears its ID and keeps it out of matching", () => {
    const result = plan({ spoolease: [], tdfp: [named], links: [gone(40)] });
    expect(result.rows).toEqual([
      {
        kind: "unlinked",
        link: gone(40),
        spool: null,
        tdfp: named,
        reason: "used-up",
        patch: { remainingGrams: 0, externalId: null },
      },
    ]);
    expect(result.answers).toEqual([given("used-up", "tdfp:ABC123")]);
    expect(result.calls).toBe(1);
  });

  it("counts under 5% of the label weight as used up", () => {
    const result = plan({ spoolease: [], tdfp: [named], links: [gone(120, 3000)] });
    expect(result.rows).toMatchObject([{ kind: "unlinked", reason: "used-up" }]);
  });

  it("asks when more was left, or it's unknown, keeping the link and the 3DFP spool out of matching", () => {
    const newSpool = sePool({ id: "2", tagId: "" });
    for (const grams of [400, null]) {
      const result = plan({
        spoolease: [newSpool],
        tdfp: [tdSpool({ externalId: "spoolease:1" })],
        links: [gone(grams)],
        filamentsFor: () => [],
      });
      expect(result.rows).toEqual([
        {
          kind: "spoolease-deleted",
          link: gone(grams),
          tdfp: tdSpool({ externalId: "spoolease:1" }),
          grams,
          reused: null,
        },
        { kind: "suggest", spool: newSpool, filaments: [] },
      ]);
      expect(result).toMatchObject({ calls: 0, changes: 0, answers: [] });
    }
  });

  it("takes --used-up, --keep or --restore for its answer", () => {
    const input = {
      spoolease: [],
      tdfp: [tdSpool({ externalId: "spoolease:1" })],
      links: [gone(400)],
    };
    const usedUp = plan({ ...input, choices: { usedUp: new Set(["1"]) } });
    expect(usedUp.rows).toMatchObject([
      { kind: "unlinked", reason: "used-up", patch: { remainingGrams: 0, externalId: null } },
    ]);
    expect(usedUp.answers).toEqual([given("used-up", "tdfp:ABC123")]);

    const kept = plan({ ...input, choices: { keep: new Set(["1"]) } });
    expect(kept.rows).toMatchObject([
      { kind: "unlinked", reason: "spoolease-gone", patch: { externalId: null } },
    ]);
    expect(kept.answers).toEqual([given("keep", "tdfp:ABC123")]);

    const restored = plan({ ...input, choices: { restore: new Set(["1"]) } });
    expect(kinds(restored.rows)).toEqual(["unlinked", "tdfp-only"]);
    expect(restored.rows[0]).toMatchObject({
      reason: "spoolease-gone",
      patch: { externalId: null },
    });
    expect(restored.answers).toEqual([]);
  });

  it("leaves a used-up or kept 3DFP spool out of matching and the 3DFP-only list until a link names it", () => {
    for (const kind of ["used-up", "keep"] as const) {
      const answers = [answer(kind, "tdfp:ABC123")];
      const tdfp = [tdSpool({ remainingGrams: 0 })];
      const result = plan({ tdfp, answers, filamentsFor: () => [] });
      expect(kinds(result.rows)).toEqual(["suggest"]);
      expect(result.answers).toEqual(answers);
      const linked = plan({ tdfp, answers, choices: { link: new Map([["1", "ABC123"]]) } });
      expect(linked.rows).toMatchObject([{ kind: "linked", how: "chosen" }]);
      expect(linked.answers).toEqual([]);
    }
  });

  it("forgets a used-up answer once 3DFP shows filament on the spool again, or the spool is gone", () => {
    const answers = [answer("used-up", "tdfp:ABC123")];
    expect(plan({ answers }).rows).toMatchObject([{ kind: "linked", how: "matched" }]);
    expect(plan({ answers }).answers).toEqual([]);
    expect(plan({ tdfp: [], answers: [answer("keep", "tdfp:ABC123")] }).answers).toEqual([]);
  });
});

describe("SpoolEase reusing a deleted spool's ID (C7)", () => {
  const old = (grams: number) =>
    link({
      agreed: { spoolease: grams, tdfp: grams },
      fingerprint: print({ addedTime: 100, spooleaseGrams: grams, tdfpGrams: grams }),
    });
  const twins = [
    tdSpool({ externalId: "spoolease:1", remainingGrams: 30 }),
    tdSpool({ shortCode: "DEF456" }),
  ];

  it("treats the old record as deleted and matches the new one as a new spool", () => {
    const fresh = sePool({ addedTime: 200 });
    const result = plan({ spoolease: [fresh], tdfp: twins, links: [old(30)] });
    expect(result.rows).toMatchObject([
      { kind: "unlinked", reason: "used-up", link: old(30) },
      { kind: "linked", how: "matched", spool: fresh, tdfp: { shortCode: "DEF456" } },
    ]);
  });

  it("holds the new record while the old one's question is open", () => {
    const fresh = sePool({ addedTime: 200 });
    const result = plan({ spoolease: [fresh], tdfp: twins, links: [old(400)] });
    expect(result.rows).toEqual([
      { kind: "spoolease-deleted", link: old(400), tdfp: twins[0], grams: 400, reused: fresh },
      { kind: "settled", spool: fresh, tdfp: null, why: "held", answered: false },
      { kind: "tdfp-only", tdfp: twins[1] },
    ]);
  });
});

describe("a link dropped this run", () => {
  it("leaves its 3DFP spool for import, never relinked by the ID it keeps (--restore on a reused ID)", () => {
    const old = link({ fingerprint: print({ addedTime: 100, spooleaseGrams: 400 }) });
    const result = plan({
      spoolease: [sePool({ addedTime: 200 })],
      tdfp: [tdSpool({ externalId: "spoolease:1" })],
      links: [old],
      filamentsFor: () => [],
      choices: { restore: new Set(["1"]) },
    });
    expect(kinds(result.rows)).toEqual(["unlinked", "suggest", "tdfp-only"]);
  });
});

describe("answers that fit no question", () => {
  it("are refused, naming the flag", () => {
    expect(() => plan({ choices: { usedUp: new Set(["1"]) } })).toThrow(
      new SyncPlanError("#1 has no question that --used-up answers"),
    );
    expect(() => plan({ choices: { restore: new Set(["9"]) } })).toThrow(
      new SyncPlanError("#9 has no question that --restore answers"),
    );
  });
});
