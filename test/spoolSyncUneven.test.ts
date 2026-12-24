// ABOUTME: Tests the spool sync planner on uneven counts of one filament (B3, B4) and spools entered twice (B8).
// ABOUTME: One --link settles an uneven pair; --duplicate names the extra record and remembers the pair.

import { describe, expect, it } from "vitest";

import { planSync, SyncPlanError } from "../src/spoolSync.js";
import { filament, kinds, link, NOW, sePool, tdSpool } from "./syncFixtures.js";

const plan = (input: Partial<Parameters<typeof planSync>[0]> = {}) =>
  planSync({
    spoolease: [sePool()],
    tdfp: [tdSpool()],
    links: [],
    now: NOW,
    filamentsFor: () => [filament()],
    ...input,
  });

const second = sePool({ id: "2", tagId: "" });
const spare = tdSpool({ shortCode: "DEF456" });

describe("uneven counts of one filament", () => {
  it("names the other SpoolEase spools a 3DFP spool fits (B3), and one link adds the other", () => {
    const result = plan({ spoolease: [sePool(), second] });
    expect(result.rows).toEqual([
      { kind: "ambiguous", spool: sePool(), candidates: [tdSpool()], rivals: ["2"], anyWay: true },
      { kind: "ambiguous", spool: second, candidates: [tdSpool()], rivals: ["1"], anyWay: true },
    ]);
    const linked = plan({
      spoolease: [sePool(), second],
      choices: { link: new Map([["1", "ABC123"]]) },
    });
    expect(linked.rows).toMatchObject([
      { kind: "linked", how: "chosen" },
      { kind: "add", spool: second, filamentId: 101 },
    ]);
  });

  it("leaves the other 3DFP spool for import once one is linked (B4)", () => {
    const result = plan({ tdfp: [tdSpool(), spare] });
    expect(result.rows).toEqual([
      {
        kind: "ambiguous",
        spool: sePool(),
        candidates: [tdSpool(), spare],
        rivals: [],
        anyWay: false,
      },
    ]);
    const linked = plan({
      tdfp: [tdSpool(), spare],
      choices: { link: new Map([["1", "DEF456"]]) },
    });
    expect(kinds(linked.rows)).toEqual(["linked", "tdfp-only"]);
  });
});

describe("a spool entered twice on one side (B8)", () => {
  it("settles SpoolEase's extra record with --duplicate and remembers the pair", () => {
    const result = plan({
      spoolease: [sePool(), second],
      choices: { duplicate: new Map([["2", "1"]]) },
    });
    expect(result.rows).toMatchObject([
      { kind: "linked", how: "matched", spool: sePool() },
      { kind: "settled", spool: second, tdfp: null, why: "duplicate", of: "1", answered: true },
    ]);
    expect(result.answers).toEqual([
      { kind: "duplicate", key: "spool:2@|spool:1@", at: NOW.toISOString() },
    ]);
    const next = plan({ spoolease: [sePool(), second], answers: result.answers });
    expect(next.rows[1]).toMatchObject({ kind: "settled", why: "duplicate", answered: false });
    expect(plan({ spoolease: [sePool()], answers: result.answers }).answers).toEqual([]);
  });

  it("settles 3DFP's extra spool with --duplicate, out of matching and the 3DFP-only list", () => {
    const result = plan({
      tdfp: [tdSpool(), spare],
      choices: { duplicate: new Map([["DEF456", "ABC123"]]) },
    });
    expect(result.rows).toEqual([
      expect.objectContaining({ kind: "linked", how: "matched", tdfp: tdSpool() }),
      { kind: "settled", spool: null, tdfp: spare, why: "duplicate", of: "ABC123", answered: true },
    ]);
    expect(result.answers).toEqual([
      { kind: "duplicate", key: "tdfp:DEF456|tdfp:ABC123", at: NOW.toISOString() },
    ]);
  });

  it("refuses a duplicate that names no pair on one side, or a linked record", () => {
    const refused = (pair: [string, string], links = [] as ReturnType<typeof link>[]) =>
      expect(() =>
        plan({
          spoolease: [sePool(), second],
          tdfp: [tdSpool(), spare],
          links,
          choices: { duplicate: new Map([pair]) },
        }),
      );
    refused(["1", "1"]).toThrow(new SyncPlanError("--duplicate 1=1 names one record twice"));
    refused(["1", "ABC123"]).toThrow(
      new SyncPlanError(
        "--duplicate takes two SpoolEase spool ids or two 3DFP spool codes, not 1=ABC123",
      ),
    );
    refused(["1", "2"], [link()]).toThrow(
      new SyncPlanError("#1 is linked to ABC123: --unlink 1 first"),
    );
    refused(["ABC123", "DEF456"], [link()]).toThrow(
      new SyncPlanError("3DFP spool ABC123 is linked to #1: --unlink 1 first"),
    );
  });
});
