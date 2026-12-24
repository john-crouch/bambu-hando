// ABOUTME: Tests the spool sync planner's edge paths: answers that must not loop, leak or contradict another answer.
// ABOUTME: Each case is one way an answer could be undone by the next run or turn into the opposite write.

import { describe, expect, it } from "vitest";

import type { Answer } from "../src/spoolLinks.js";
import { planSync, SyncPlanError } from "../src/spoolSync.js";
import {
  filament,
  filamentLink,
  kinds,
  link,
  NOW,
  print,
  sePool,
  tdSpool,
} from "./syncFixtures.js";

const plan = (input: Partial<Parameters<typeof planSync>[0]> = {}) =>
  planSync({
    spoolease: [sePool()],
    tdfp: [tdSpool()],
    links: [],
    now: NOW,
    filamentsFor: () => [filament()],
    ...input,
  });

describe("--keep on one of several pairs of a CSV code", () => {
  // A and B share code P4840583, linked to filament 101; B's 3DFP spool is filament 202.
  const a = sePool();
  const b = sePool({ id: "2", tagId: "" });
  const tdA = tdSpool({ remainingGrams: 564 });
  const tdB = tdSpool({ shortCode: "DEF456", filamentId: 202, remainingGrams: 564 });
  const links = [
    link({ agreed: { spoolease: 564, tdfp: 564 }, fingerprint: print() }),
    link({
      spoolease: "2",
      tdfp: "DEF456",
      tag: null,
      agreed: { spoolease: 564, tdfp: 564 },
      fingerprint: print({ filamentId: 202 }),
    }),
  ];
  const input = { spoolease: [a, b], tdfp: [tdA, tdB], links, filaments: [filamentLink()] };

  it("keeps that pair alone, so neither pair is asked on the next run", () => {
    expect(kinds(plan(input).rows)).toEqual(["linked", "changed"]);
    const kept = plan({ ...input, choices: { keep: new Set(["2"]) } });
    expect(kinds(kept.rows)).toEqual(["linked", "linked"]);
    expect(kept.filaments).toEqual([filamentLink()]);
    const next = plan({ ...input, answers: kept.answers, filaments: kept.filaments });
    expect(kinds(next.rows)).toEqual(["linked", "linked"]);
  });

  it("asks again once that pair's filament changes again", () => {
    const kept = plan({ ...input, choices: { keep: new Set(["2"]) } });
    const moved = tdSpool({ shortCode: "DEF456", filamentId: 303, remainingGrams: 564 });
    const next = plan({ ...input, tdfp: [tdA, moved], answers: kept.answers });
    expect(kinds(next.rows)).toEqual(["linked", "changed"]);
  });
});

describe("--distinct against the filament a CSV code is linked to", () => {
  it("drops that filament link, so the spool isn't added as the filament it was told apart from", () => {
    const result = plan({
      filaments: [filamentLink()],
      choices: { distinct: new Map([["1", "ABC123"]]) },
    });
    expect(kinds(result.rows)).toEqual(["suggest", "tdfp-only"]);
    expect(result.filaments).toEqual([]);
  });
});

describe("brand aliases", () => {
  it("are never learned from a link whose SpoolEase ID is another spool now, or whose filament changed", () => {
    const reused = plan({
      spoolease: [sePool({ brand: "Overture", addedTime: 200 })],
      links: [link({ fingerprint: print({ addedTime: 100, spooleaseGrams: 30 }) })],
    });
    expect(reused.brandAliases).toEqual([]);
    const changed = plan({
      spoolease: [sePool({ brand: "Overture", slicerFilament: "P9" })],
      tdfp: [tdSpool({ remainingGrams: 564 })],
      links: [link({ fingerprint: print() })],
    });
    expect(kinds(changed.rows)).toEqual(["changed"]);
    expect(changed.brandAliases).toEqual([]);
  });
});

describe("a replacement whose old spool wasn't set to 0 g", () => {
  const usedUp: Answer = { kind: "used-up", key: "tdfp:ABC123", at: NOW.toISOString() };
  const left = tdSpool({ remainingGrams: 800, externalId: "spoolease:1" });
  const replaced = link({ tdfp: "NEW001", fingerprint: print() });

  it("finishes it on the next run, keeping it out of matching meanwhile", () => {
    const result = plan({
      tdfp: [left, tdSpool({ shortCode: "NEW001", remainingGrams: 564 })],
      links: [replaced],
      answers: [usedUp],
    });
    expect(result.rows).toEqual([
      expect.objectContaining({ kind: "linked", how: "kept" }),
      { kind: "zero", tdfp: left, patch: { remainingGrams: 0, externalId: null } },
    ]);
    expect(result).toMatchObject({ calls: 1, answers: [usedUp] });
  });

  it("still lets a used-up spool 3DFP shows filament on again, with no SpoolEase ID, go back to matching", () => {
    const refilled = tdSpool({ remainingGrams: 800, externalId: null });
    expect(plan({ tdfp: [refilled], answers: [usedUp] }).rows).toMatchObject([
      { kind: "linked", how: "matched" },
    ]);
  });
});

describe("--only", () => {
  it("refuses a --link to a 3DFP spool linked to a spool it leaves out", () => {
    expect(() =>
      plan({
        spoolease: [sePool(), sePool({ id: "2" })],
        links: [link()],
        choices: { only: new Set(["2"]), link: new Map([["2", "ABC123"]]) },
      }),
    ).toThrow(new SyncPlanError("3DFP spool ABC123 is linked to #1, which --only leaves out"));
  });

  it("takes the ID of a linked spool deleted in SpoolEase, to answer its question", () => {
    const result = plan({
      spoolease: [sePool({ id: "2", colorName: "Black" })],
      links: [link({ fingerprint: print({ spooleaseGrams: 400 }) })],
      choices: { only: new Set(["1"]), usedUp: new Set(["1"]) },
    });
    expect(result.rows).toMatchObject([{ kind: "unlinked", reason: "used-up" }]);
  });
});

describe("--same", () => {
  it("refuses no filament", () => {
    expect(() => plan({ choices: { same: new Map([["1", 0]]) } })).toThrow(
      new SyncPlanError("--same takes a 3DFP filament number, not 0"),
    );
  });
});

describe("a used-up 3DFP spool another console's spool is linked to since", () => {
  it("keeps its weight and its ID", () => {
    const moved = tdSpool({ remainingGrams: 40, externalId: "spoolease:5" });
    const result = plan({
      spoolease: [],
      tdfp: [moved],
      links: [],
      answers: [{ kind: "used-up", key: "tdfp:ABC123", at: NOW.toISOString() }],
      linkedElsewhere: new Set(["ABC123"]),
    });
    expect(result.rows.filter((row) => row.kind === "zero")).toEqual([]);
    expect(result).toMatchObject({ calls: 0, changes: 0 });
  });
});
