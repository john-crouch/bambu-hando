// ABOUTME: Tests pairing SpoolEase and 3DFP spools of one filament by evidence (B2): tag, location, weight, dates.
// ABOUTME: A pair is made only when the evidence picks each side for the other; anything too close stays unpaired.

import { describe, expect, it } from "vitest";

import type { TdfpSpool } from "../src/filamentProfiles.js";
import {
  DATE_MARGIN_DAYS,
  type PairingFacts,
  pairAnyWay,
  pairByEvidence,
  tdfpTag,
} from "../src/spoolEvidence.js";
import type { SpoolRecord } from "../src/spoolease.js";
import { sePool, tdSpool } from "./syncFixtures.js";

const NONE: PairingFacts = { tags: new Map(), locations: [] };

/** SpoolEase spool `id` with `grams` left (the core weighs 189 g) and no tag. */
const se = (id: string, grams: number, overrides: Partial<SpoolRecord> = {}) =>
  sePool({ id, tagId: "", currentWeight: 189 + grams, ...overrides });
const td = (shortCode: string, grams: number, overrides: Partial<TdfpSpool> = {}) =>
  tdSpool({ shortCode, remainingGrams: grams, location: null, ...overrides });

/** Every spool fits every 3DFP spool: one filament. */
const everyFit = (spools: SpoolRecord[], tdfp: TdfpSpool[]) =>
  new Map(spools.map((spool) => [spool.id, tdfp]));

const paired = (result: ReturnType<typeof pairByEvidence>) =>
  Object.fromEntries([...result].map(([id, pair]) => [id, `${pair.tdfp.shortCode} ${pair.by}`]));

describe("pairing by evidence", () => {
  it("pairs a 1:1 fit without evidence", () => {
    const spools = [se("1", 500)];
    expect(paired(pairByEvidence(spools, everyFit(spools, [td("A", 900)]), NONE))).toEqual({
      "1": "A null",
    });
  });

  it("pairs by weight when the best beats the second best by more than the tolerance, both ways", () => {
    const spools = [se("1", 800), se("2", 300)];
    const tdfp = [td("A", 310), td("B", 790)];
    expect(paired(pairByEvidence(spools, everyFit(spools, tdfp), NONE))).toEqual({
      "1": "B weight",
      "2": "A weight",
    });
  });

  it("leaves pairs too close to call", () => {
    const spools = [se("1", 500), se("2", 503)];
    const tdfp = [td("A", 501), td("B", 502)];
    expect(paired(pairByEvidence(spools, everyFit(spools, tdfp), NONE))).toEqual({});
  });

  it("needs the pick to hold from the 3DFP side too", () => {
    // #1 is closest to A, but A is closer still to #2, so neither pick is clear for A.
    const spools = [se("1", 500), se("2", 520)];
    const tdfp = [td("A", 518), td("B", 900)];
    expect(paired(pairByEvidence(spools, everyFit(spools, tdfp), NONE))).toEqual({
      "2": "A weight",
      "1": "B rest",
    });
  });

  it("takes a matching tag over any weight", () => {
    const spools = [se("1", 500, { tagId: "04AA" }), se("2", 500, { tagId: "04BB" })];
    const tdfp = [td("A", 500), td("B", 500)];
    const tags = new Map([
      ["A", "04bb"],
      ["B", null],
    ]);
    expect(paired(pairByEvidence(spools, everyFit(spools, tdfp), { ...NONE, tags }))).toEqual({
      "2": "A tag",
      "1": "B rest",
    });
  });

  it("knows a 3DFP spool's tag as read or as its entry has it, never by the properties' uid alone", () => {
    expect(tdfpTag(td("A", 1, { bambuTagId: "04AA" }), NONE)).toBe("04AA");
    expect(tdfpTag(td("A", 1), { ...NONE, tags: new Map([["A", null]]) })).toBeNull();
    expect(
      tdfpTag(td("A", 1, { spoolProperties: { bambu_tag_uid: "04BB" } }), NONE),
    ).toBeUndefined();
    expect(tdfpTag(td("A", 1), NONE)).toBeUndefined();
  });

  it("takes the properties' tag uid as a match, without a read", () => {
    const spools = [se("1", 500, { tagId: "04BB" }), se("2", 500)];
    const tdfp = [td("A", 500), td("B", 500, { spoolProperties: { bambu_tag_uid: "04bb" } })];
    expect(paired(pairByEvidence(spools, everyFit(spools, tdfp), NONE))).toEqual({
      "1": "B tag",
      "2": "A rest",
    });
  });

  it("tells locations apart by letters outside ASCII", () => {
    const spools = [
      se("1", 500, { assignedLocation: "Regal Ä" }),
      se("2", 500, { assignedLocation: "Regal Ö" }),
    ];
    const tdfp = [td("A", 500, { location: "regal ö" }), td("B", 500, { location: "regal ä" })];
    expect(paired(pairByEvidence(spools, everyFit(spools, tdfp), NONE))).toEqual({
      "1": "B location",
      "2": "A location",
    });
  });

  it("never pairs spools whose tags are known to differ, whatever else agrees", () => {
    const spools = [se("1", 505, { tagId: "04AA" }), se("2", 900)];
    const tdfp = [td("A", 500), td("B", 900)];
    const tags = new Map([["A", "04CC"]]);
    expect(paired(pairByEvidence(spools, everyFit(spools, tdfp), { ...NONE, tags }))).toEqual({
      "2": "B weight",
    });
  });

  it("pairs by assigned location, through the location map or the same name", () => {
    const spools = [
      se("1", 500, { assignedLocation: "Dry box" }),
      se("2", 500, { assignedLocation: "Shelf 2" }),
      se("3", 500),
    ];
    const tdfp = [
      td("A", 500, { location: "shelf 2" }),
      td("B", 500, { location: "Drybox" }),
      td("C", 500),
    ];
    const locations = [{ spoolease: "Dry box", tdfp: "Drybox" }];
    expect(paired(pairByEvidence(spools, everyFit(spools, tdfp), { ...NONE, locations }))).toEqual({
      "1": "B location",
      "2": "A location",
      "3": "C rest",
    });
  });

  it("never pairs by where a spool is now, only where it belongs", () => {
    const spools = [se("1", 500, { location: "AMS 1" }), se("2", 500)];
    const tdfp = [td("A", 500, { location: "AMS 1" }), td("B", 500)];
    expect(paired(pairByEvidence(spools, everyFit(spools, tdfp), NONE))).toEqual({});
  });

  it(`pairs by added and purchase dates at least ${DATE_MARGIN_DAYS} days apart`, () => {
    const day = (date: string) => Date.parse(`${date}T15:00:00Z`) / 1000;
    const spools = [
      se("1", 500, { addedTime: day("2026-03-02") }),
      se("2", 500, { addedTime: day("2026-06-10") }),
    ];
    const bought = (date: string) => ({ purchase_date: date });
    const tdfp = [
      td("A", 500, { spoolProperties: bought("2026-06-08") }),
      td("B", 500, { spoolProperties: bought("2026-03-01") }),
    ];
    expect(paired(pairByEvidence(spools, everyFit(spools, tdfp), NONE))).toEqual({
      "1": "B date",
      "2": "A date",
    });
    const close = [
      td("A", 500, { spoolProperties: bought("2026-03-02") }),
      td("B", 500, { spoolProperties: bought("2026-03-03") }),
    ];
    expect(paired(pairByEvidence(spools.slice(0, 1), everyFit(spools, close), NONE))).toEqual({});
  });

  it("leaves a date it can't compare out, never guessing", () => {
    const spools = [
      se("1", 500, { addedTime: Date.parse("2026-03-02T00:00:00Z") / 1000 }),
      se("2", 500),
    ];
    const tdfp = [td("A", 500, { spoolProperties: { purchase_date: "2026-03-01" } }), td("B", 500)];
    expect(paired(pairByEvidence(spools, everyFit(spools, tdfp), NONE))).toEqual({});
  });

  it("pairs an uneven group where the evidence picks one, leaving the rest unpaired", () => {
    const spools = [se("1", 500, { tagId: "04AA" }), se("2", 500)];
    const tdfp = [td("A", 500)];
    const tags = new Map([["A", "04AA"]]);
    expect(paired(pairByEvidence(spools, everyFit(spools, tdfp), { ...NONE, tags }))).toEqual({
      "1": "A tag",
    });
  });

  it("only pairs spools with 3DFP spools that fit them", () => {
    const spools = [se("1", 500), se("2", 900)];
    const fits = new Map([
      ["1", [td("A", 900)]],
      ["2", [td("A", 900), td("B", 500)]],
    ]);
    expect(paired(pairByEvidence(spools, fits, NONE))).toEqual({
      "2": "A weight",
    });
  });
});

describe("pairing any way", () => {
  it("pairs what's left by the closest weight, then by order, leaving the extra unpaired", () => {
    const spools = [se("1", 500), se("2", 503), se("3", 100)];
    const tdfp = [td("A", 502), td("B", 501)];
    expect(paired(pairAnyWay(spools, everyFit(spools, tdfp)))).toEqual({
      "1": "B any",
      "2": "A any",
    });
  });

  it("pairs as many as it can before the closest weights", () => {
    const [b, z] = [td("B", 500), td("Z", 510)];
    // 2 is closest to B, which is all 1 may take.
    const spools = [se("2", 500), se("1", 520)];
    const fits = new Map([
      ["1", [b]],
      ["2", [b, z]],
    ]);
    expect(paired(pairAnyWay(spools, fits))).toEqual({ "1": "B any", "2": "Z any" });
  });
});
