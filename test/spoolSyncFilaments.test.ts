// ABOUTME: Tests the spool sync planner's "same filament?" side: filament links (A6), variants (B5), brand aliases (B6).
// ABOUTME: Includes the Overture case: an old and a new formula under one name, where 3DFP's catalog has only the new.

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

const given = (kind: Answer["kind"], key: string, seen?: number[]): Answer => ({
  kind,
  key,
  at: NOW.toISOString(),
  ...(seen ? { seen } : {}),
});

describe("filament links decide before names (A6)", () => {
  it("adds a spool of a linked CSV code as its filament, matching no names", () => {
    const linked = filament({ id: 555, color: "Old Yellow" });
    const result = plan({
      tdfp: [],
      filaments: [filamentLink({ filamentId: 555 })],
      filamentById: (id) => (id === 555 ? linked : null),
    });
    expect(result.rows).toMatchObject([
      { kind: "add", chosen: false, filamentId: 555, filament: linked },
    ]);
  });

  it("links a 3DFP spool of the linked filament whatever its name, and no other", () => {
    const ours = tdSpool({ shortCode: "DEF456", filamentId: 555, color: "Sunshine" });
    const result = plan({
      tdfp: [tdSpool(), ours],
      filaments: [filamentLink({ filamentId: 555 })],
    });
    expect(result.rows).toMatchObject([
      { kind: "linked", how: "matched", tdfp: { shortCode: "DEF456" } },
      { kind: "tdfp-only", tdfp: { shortCode: "ABC123" } },
    ]);
  });

  it("takes a 3DFP filament merged into the linked one as the same", () => {
    const merged = tdSpool({ filamentId: 9101, color: "Renamed" });
    const result = plan({
      tdfp: [merged],
      filaments: [filamentLink()],
      canonicalFilament: (id) => (id === 9101 ? 101 : id),
    });
    expect(result.rows).toMatchObject([{ kind: "linked", how: "matched" }]);
  });
});

describe("variants: one name, two filaments (B5, the Overture case)", () => {
  // The new formula, linked; the old one has its own CSV code and the same name, and 3DFP has only the new.
  const fresh = sePool({ id: "1", slicerFilament: "PNEW" });
  const old = sePool({ id: "2", slicerFilament: "POLD", tagId: "" });
  const newLink = filamentLink({ code: "PNEW" });
  const kept = link({ fingerprint: print({ slicerFilament: "PNEW" }) });
  /** The new formula's 3DFP spool, in step with its SpoolEase spool. */
  const inStep = tdSpool({ remainingGrams: 564 });

  it("never adds the old formula as the new one's filament: it asks", () => {
    const result = plan({
      spoolease: [fresh, old],
      tdfp: [inStep],
      links: [kept],
      filaments: [newLink],
    });
    expect(result.rows).toEqual([
      expect.objectContaining({ kind: "linked", how: "kept" }),
      { kind: "variant", spool: old, filaments: [filament()], candidates: [], codes: ["PNEW"] },
    ]);
    expect(result).toMatchObject({ calls: 0, changes: 0 });
  });

  it("never links the old formula to a free 3DFP spool of the new one either", () => {
    const spare = tdSpool({ shortCode: "DEF456" });
    const result = plan({
      spoolease: [fresh, old],
      tdfp: [tdSpool(), spare],
      links: [kept],
      filaments: [newLink],
    });
    expect(result.rows).toMatchObject([
      { kind: "linked", how: "kept" },
      { kind: "variant", spool: old, candidates: [spare], codes: ["PNEW"] },
      { kind: "tdfp-only", tdfp: spare },
    ]);
  });

  it("with none linked yet, --distinct tells them apart and the new formula links", () => {
    const both = plan({ spoolease: [fresh, old] });
    expect(kinds(both.rows)).toEqual(["ambiguous", "ambiguous"]);

    const told = plan({
      spoolease: [fresh, old],
      choices: { distinct: new Map([["2", "ABC123"]]) },
    });
    expect(told.rows).toMatchObject([
      { kind: "linked", how: "matched", spool: fresh },
      { kind: "suggest", spool: old, filaments: [] },
    ]);
    expect(told.answers).toEqual([given("distinct", "code:POLD|filament:101")]);
    expect(told.changes).toBe(1);

    const next = plan({
      spoolease: [fresh, old],
      links: [kept],
      filaments: [newLink],
      answers: told.answers,
    });
    expect(next.rows).toMatchObject([
      { kind: "linked", how: "kept" },
      { kind: "suggest", spool: old, filaments: [] },
    ]);
  });

  it("keeps the old formula off 3DFP with --local, for every spool of its CSV code", () => {
    const another = sePool({ id: "3", slicerFilament: "POLD", tagId: "" });
    const input = {
      spoolease: [fresh, old, another],
      tdfp: [inStep],
      links: [kept],
      filaments: [newLink],
    };
    const result = plan({ ...input, choices: { local: new Set(["2"]) } });
    expect(result.rows).toMatchObject([
      { kind: "linked" },
      { kind: "settled", spool: old, why: "local-only", answered: true },
      { kind: "settled", spool: another, why: "local-only", answered: false },
    ]);
    expect(result.answers).toEqual([given("local-only", "code:POLD", [101])]);
    expect(plan({ ...input, answers: result.answers }).changes).toBe(0);
  });

  it("reopens a local-only CSV code when a filament cataloged later fits it", () => {
    const answers = [given("local-only", "code:POLD", [101])];
    const later = filament({ id: 777 });
    const result = plan({
      spoolease: [fresh, old],
      links: [kept],
      filaments: [newLink],
      answers,
      filamentsFor: () => [filament(), later],
    });
    expect(result.rows).toMatchObject([
      { kind: "linked" },
      { kind: "add", spool: old, filamentId: 777 },
    ]);
    expect(result.answers).toEqual([]);
  });

  it("links the CSV code to the filament with --same, and adds the spool as it", () => {
    const result = plan({
      spoolease: [fresh, old],
      links: [kept],
      filaments: [newLink],
      choices: { same: new Map([["2", 101]]) },
    });
    expect(result.rows).toMatchObject([
      { kind: "linked" },
      { kind: "add", spool: old, filamentId: 101 },
    ]);
    expect(result.filaments).toEqual([
      newLink,
      { code: "POLD", filamentId: 101, how: "answered", at: NOW.toISOString() },
    ]);
  });

  it("adds it as the nearest filament with a note", () => {
    const result = plan({
      spoolease: [fresh, old],
      links: [kept],
      filaments: [newLink],
      choices: { add: new Map([["2", 101]]), notes: new Map([["2", "old formula"]]) },
    });
    expect(result.rows[1]).toMatchObject({ kind: "add", chosen: true, note: "old formula" });
  });
});

describe("brand aliases (B6)", () => {
  const overture = (overrides: Parameters<typeof sePool>[0] = {}) =>
    sePool({ brand: "OVERTURE 3D", slicerFilament: "", ...overrides });

  it("learns one from a link across spellings", () => {
    const result = plan({
      spoolease: [overture()],
      choices: { link: new Map([["1", "ABC123"]]) },
      tdfp: [tdSpool({ brand: "Overture" })],
    });
    expect(result.brandAliases).toEqual([{ from: "overture3d", to: "overture" }]);
  });

  it("matches by it, either way round", () => {
    for (const alias of [
      { from: "overture3d", to: "overture" },
      { from: "overture", to: "overture3d" },
    ]) {
      const result = plan({
        spoolease: [overture()],
        tdfp: [tdSpool({ brand: "Overture" })],
        brandAliases: [alias],
      });
      expect(result.rows).toMatchObject([{ kind: "linked", how: "matched" }]);
      expect(result.brandAliases).toEqual([alias]);
    }
  });
});

describe("filament answers that don't fit", () => {
  it("are refused", () => {
    expect(() => plan({ choices: { distinct: new Map([["1", "NOPE"]]) } })).toThrow(
      new SyncPlanError("3DFilamentProfiles has no spool NOPE"),
    );
    expect(() =>
      plan({ spoolease: [sePool({ slicerFilament: "" })], choices: { same: new Map([["1", 5]]) } }),
    ).toThrow(new SyncPlanError("#1 has no custom filament (CSV code) to answer --same for"));
    expect(() => plan({ links: [link()], choices: { same: new Map([["1", 5]]) } })).toThrow(
      new SyncPlanError("#1 is linked to ABC123: --same answers spools not on 3DFP yet"),
    );
    expect(() => plan({ choices: { notes: new Map([["1", "hi"]]) } })).toThrow(
      new SyncPlanError("#1 isn't added to 3DFP in this plan: --note goes with --add"),
    );
  });
});

describe("a pair the user links by hand", () => {
  const spool = sePool({ slicerFilament: "P1" });
  const other = tdSpool({ shortCode: "XYZ", filamentId: 202, remainingGrams: 564 });
  const chosen = { link: new Map([["1", "XYZ"]]) };

  it("isn't asked about again when its CSV code is linked to another filament", () => {
    const filaments = [filamentLink({ code: "P1", filamentId: 101 })];
    const first = plan({ spoolease: [spool], tdfp: [other], filaments, choices: chosen });
    expect(first.rows).toMatchObject([{ kind: "linked", how: "chosen" }]);
    const row = first.rows[0];
    if (row?.kind !== "linked") throw new Error("not linked");
    const next = plan({
      spoolease: [spool],
      tdfp: [other],
      filaments,
      links: [row.after],
      answers: first.answers,
    });
    expect(next.rows).toMatchObject([{ kind: "linked", how: "kept" }]);
  });

  it("takes back that its CSV code is another filament, when the link makes it that one", () => {
    const answers = [given("distinct", "code:P1|filament:202")];
    const result = plan({ spoolease: [spool], tdfp: [other], answers, choices: chosen });
    expect(result.answers).toEqual([]);
    // Linked to another filament all the same, the code still isn't this one.
    const exception = plan({
      spoolease: [spool],
      tdfp: [other],
      answers,
      filaments: [filamentLink({ code: "P1", filamentId: 101 })],
      choices: chosen,
    });
    expect(exception.answers.map((answer) => answer.kind).sort()).toEqual(["distinct", "keep"]);
  });

  it("takes back that its filament stays off 3DFP, and so does adding it", () => {
    const answers = [given("local-only", "code:P1", [])];
    const linked = plan({ spoolease: [spool], tdfp: [other], answers, choices: chosen });
    expect(linked.answers).toEqual([]);
    const added = plan({
      spoolease: [spool],
      tdfp: [],
      answers: [...answers, given("distinct", "code:P1|filament:555")],
      choices: { add: new Map([["1", 555]]) },
    });
    expect(added.rows).toMatchObject([{ kind: "add", filamentId: 555 }]);
    expect(added.answers).toEqual([]);
  });

  it("keeps the code's other spools off 3DFP when the pair is an exception", () => {
    const result = plan({
      spoolease: [spool, sePool({ id: "2", tagId: "", slicerFilament: "P1" })],
      tdfp: [other],
      filaments: [filamentLink({ code: "P1", filamentId: 101 })],
      answers: [given("local-only", "code:P1", [101])],
      choices: chosen,
    });
    expect(result.rows).toMatchObject([
      { kind: "linked", how: "chosen" },
      { kind: "settled", spool: { id: "2" }, why: "local-only" },
    ]);
  });
});
