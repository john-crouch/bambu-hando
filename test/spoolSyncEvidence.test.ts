// ABOUTME: Tests the spool sync planner pairing several spools of one filament by evidence (B2) and tags (A2).
// ABOUTME: Pairs follow the evidence; what's too close is asked, names the tags worth reading, and --pair-any settles it.

import { describe, expect, it } from "vitest";

import type { TdfpSpool } from "../src/filamentProfiles.js";
import type { SpoolRecord } from "../src/spoolease.js";
import { planSync, SyncPlanError } from "../src/spoolSync.js";
import { filament, kinds, NOW, sePool, tdSpool } from "./syncFixtures.js";

/** SpoolEase spool `id` with `grams` left (its core weighs 189 g), no tag. */
const se = (id: string, grams: number, overrides: Partial<SpoolRecord> = {}) =>
  sePool({ id, tagId: "", currentWeight: 189 + grams, ...overrides });
const td = (shortCode: string, grams: number, overrides: Partial<TdfpSpool> = {}) =>
  tdSpool({ shortCode, remainingGrams: grams, location: null, ...overrides });

const plan = (input: Partial<Parameters<typeof planSync>[0]> = {}) =>
  planSync({
    spoolease: [se("1", 800), se("2", 300)],
    tdfp: [td("A", 310), td("B", 790)],
    links: [],
    now: NOW,
    filamentsFor: () => [filament()],
    ...input,
  });

const pairs = (result: ReturnType<typeof planSync>) =>
  result.rows.flatMap((row) =>
    row.kind === "linked" ? [`${row.spool.id}=${row.tdfp.shortCode} ${row.evidence ?? "-"}`] : [],
  );

describe("several spools of one filament on both sides (B2)", () => {
  it("pairs them by the evidence that tells them apart", () => {
    const result = plan();
    expect(pairs(result)).toEqual(["1=B weight", "2=A weight"]);
    expect(result.rows).toMatchObject([{ how: "matched" }, { how: "matched" }]);
    expect(result.tagReads).toEqual([]);
  });

  it("pairs by assigned location through the book's location map", () => {
    const result = plan({
      spoolease: [
        se("1", 500, { assignedLocation: "Dry box" }),
        se("2", 500, { assignedLocation: "Rack" }),
      ],
      tdfp: [td("A", 500, { location: "Drybox" }), td("B", 500, { location: "Rack" })],
      locations: [{ spoolease: "Dry box", tdfp: "Drybox" }],
    });
    expect(pairs(result)).toEqual(["1=A location", "2=B location"]);
  });

  it("asks when nothing tells them apart, naming the 3DFP tags worth a read", () => {
    const result = plan({
      spoolease: [se("1", 500, { tagId: "04AA" }), se("2", 500)],
      tdfp: [td("A", 500), td("B", 501, { bambuTagId: null }), td("C", 502)],
    });
    expect(kinds(result.rows)).toEqual(["ambiguous", "ambiguous"]);
    expect(result.tagReads).toEqual(["A", "C"]);
  });

  it("pairs by the tags read", () => {
    const result = plan({
      spoolease: [se("1", 500, { tagId: "04AA" }), se("2", 500, { tagId: "04BB" })],
      tdfp: [td("A", 500), td("B", 500)],
      tags: new Map([
        ["A", "04BB"],
        ["B", "04AA"],
      ]),
    });
    expect(pairs(result)).toEqual(["1=B tag", "2=A tag"]);
    expect(result.tagReads).toEqual([]);
  });

  it("links the spool the evidence picks out of an uneven count and adds the other (B3)", () => {
    const result = plan({
      spoolease: [se("1", 500, { tagId: "04AA" }), se("2", 500)],
      tdfp: [td("A", 500)],
      tags: new Map([["A", "04AA"]]),
    });
    expect(result.rows).toMatchObject([
      { kind: "linked", evidence: "tag", spool: { id: "1" } },
      { kind: "add", spool: { id: "2" }, filamentId: 101 },
    ]);
  });

  it("pairs a whole group any way with --pair-any, leaving other groups asked", () => {
    const black = { colorName: "Black", colorCodes: ["000000FF"], slicerFilament: "PB" };
    const blackTd = { color: "Black", rgb: "#000000", filamentId: 202 };
    const result = plan({
      spoolease: [se("1", 500), se("2", 501), se("3", 500, black), se("4", 500, black)],
      tdfp: [td("A", 503), td("B", 500), td("C", 500, blackTd), td("D", 500, blackTd)],
      choices: { pairAny: new Set(["2"]) },
    });
    expect(pairs(result)).toEqual(["1=B any", "2=A any"]);
    expect(kinds(result.rows)).toEqual(["linked", "linked", "ambiguous", "ambiguous"]);
  });

  it("takes --pair-any for every spool of a group, and for one the evidence paired after all", () => {
    const result = plan({
      spoolease: [se("1", 500), se("2", 501)],
      tdfp: [td("A", 503), td("B", 500)],
      choices: { pairAny: new Set(["1", "2"]) },
    });
    expect(pairs(result)).toEqual(["1=B any", "2=A any"]);
    expect(pairs(plan({ choices: { pairAny: new Set(["1"]) } }))).toEqual([
      "1=B weight",
      "2=A weight",
    ]);
  });

  it("reads the tags of a tagged spool's candidates before trusting weaker evidence", () => {
    const result = plan({ spoolease: [se("1", 800, { tagId: "04AA" }), se("2", 300)] });
    expect(pairs(result)).toEqual(["1=B weight", "2=A weight"]);
    expect(result.tagReads).toEqual(["A", "B"]);
    const known = plan({
      spoolease: [se("1", 800, { tagId: "04AA" }), se("2", 300)],
      tags: new Map([
        ["A", null],
        ["B", null],
      ]),
    });
    expect(known.tagReads).toEqual([]);
  });

  it("never pairs spools any way when their tags are known to differ", () => {
    const input = {
      spoolease: [se("1", 500, { tagId: "04AA" }), se("2", 690), se("3", 710)],
      tdfp: [td("A", 500), td("B", 700, { bambuTagId: null }), td("C", 700, { bambuTagId: null })],
      tags: new Map([["A", "04CC"]]),
    };
    const result = plan({ ...input, choices: { pairAny: new Set(["1"]) } });
    expect(pairs(result).some((pair) => pair.startsWith("1=A"))).toBe(false);
    expect(() =>
      plan({
        spoolease: [se("1", 500, { tagId: "04AA" })],
        tdfp: [td("A", 500)],
        tags: input.tags,
        choices: { pairAny: new Set(["1"]) },
      }),
    ).toThrow(new SyncPlanError("#1 has no question that --pair-any answers"));
  });

  it("refuses --pair-any for a spool with nothing to pair", () => {
    expect(() =>
      plan({
        spoolease: [se("1", 800)],
        tdfp: [td("A", 800)],
        choices: { pairAny: new Set(["1"]) },
      }),
    ).toThrow(new SyncPlanError("#1 has no question that --pair-any answers"));
  });
});
