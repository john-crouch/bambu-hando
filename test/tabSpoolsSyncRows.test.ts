// ABOUTME: Tests the 3DFP sync page's pure pieces: the answers each question offers, the choices they make, the row order.
// ABOUTME: Plans come from planSync on fixture records, so the questions are the ones `3dfp sync` asks.

import { describe, expect, it } from "vitest";

import type { TdfpSpool } from "../src/filamentProfiles.js";
import type { SpoolRecord } from "../src/spoolease.js";
import { planSync, type SyncRow } from "../src/spoolSync.js";
import {
  type Answered,
  answerOptions,
  choicesOf,
  pageRows,
  rowDetail,
  rowStatus,
} from "../src/tui/tabs/spools/syncRows.js";
import { filament, link, NOW, sePool, tdSpool } from "./syncFixtures.js";

const se = (id: string, grams: number, overrides: Partial<SpoolRecord> = {}) =>
  sePool({ id, tagId: "", currentWeight: 189 + grams, ...overrides });
const td = (shortCode: string, grams: number, overrides: Partial<TdfpSpool> = {}) =>
  tdSpool({ shortCode, remainingGrams: grams, location: null, ...overrides });

const plan = (input: Partial<Parameters<typeof planSync>[0]> = {}) =>
  planSync({
    spoolease: [se("1", 500), se("2", 501)],
    tdfp: [td("A", 503), td("B", 500)],
    links: [],
    now: NOW,
    filamentsFor: () => [filament()],
    ...input,
  });

const labels = (row: SyncRow | undefined) =>
  row ? answerOptions(row, { searched: false }).map((option) => option.label) : [];

describe("the answers a question offers", () => {
  it("offers each candidate, pairing the group any way, and another filament for spools too close to call", () => {
    const [first] = plan().rows;
    expect(first?.kind).toBe("ambiguous");
    expect(labels(first)).toEqual([
      "Link to A",
      "Link to B",
      "Pair them any way",
      "A is another filament",
      "B is another filament",
      "B is A entered twice on 3DFP",
      "A is B entered twice on 3DFP",
    ]);
    expect(answerOptions(first as SyncRow, { searched: false })[0]?.detail).toBe(
      "A: 503 g; #1: 500 g",
    );
  });

  it("doesn't offer pairing any way when the tags rule out every pair", () => {
    const [first] = plan({
      spoolease: [se("1", 500, { tagId: "04AA" }), se("2", 501, { tagId: "04BB" })],
      tdfp: [td("A", 503)],
      tags: new Map([["A", "04CC"]]),
    }).rows;
    expect(first).toMatchObject({ kind: "ambiguous", rivals: ["2"], anyWay: false });
    expect(labels(first)).toContain("Link to A");
    expect(labels(first)).not.toContain("Pair them any way");
  });

  it("offers adding as each fitting filament or keeping it off 3DFP, and one online search when none fits", () => {
    const suggest = plan({ spoolease: [se("1", 500)], tdfp: [], filamentsFor: () => [] }).rows[0];
    expect(suggest?.kind).toBe("suggest");
    expect(labels(suggest)).toEqual(["Search 3DFP online", "Keep its filament off 3DFP"]);
    expect(answerOptions(suggest as SyncRow, { searched: true }).map((o) => o.label)).toEqual([
      "Keep its filament off 3DFP",
    ]);
    const several = plan({
      spoolease: [se("1", 500)],
      tdfp: [],
      filamentsFor: () => [
        filament(),
        filament({ id: 102, materialType: null, materialTypeKey: null }),
      ],
    }).rows[0];
    expect(several?.kind).toBe("suggest");
    expect(answerOptions(several as SyncRow, { searched: false })).toMatchObject([
      { label: "Add as SUNLU PETG 2.0 Vivid Yellow", action: { kind: "answer", note: true } },
      { label: "Add as SUNLU PETG Vivid Yellow" },
      { label: "Keep its filament off 3DFP" },
    ]);
  });

  it("offers used up, restore and keep for a linked spool deleted in SpoolEase", () => {
    const deleted = plan({
      spoolease: [],
      tdfp: [td("ABC123", 500)],
      links: [link({ agreed: { spoolease: 500, tdfp: 500 } })],
    }).rows[0];
    expect(deleted?.kind).toBe("spoolease-deleted");
    expect(labels(deleted)).toEqual([
      "Used up or given away",
      "Deleted by mistake",
      "Keep 3DFP's as it is",
    ]);
  });
});

describe("the choices answers make", () => {
  it("turns each answer into the planner's choice for its spool", () => {
    // Each answer is about its question's spool.
    const answered = (id: string, answer: Answered["answer"]): [string, Answered] => [
      `spool:${id}`,
      { question: suggestRow(id), answer, label: "" },
    ];
    const choices = choicesOf(
      new Map([
        answered("1", { kind: "link", code: "A" }),
        answered("2", { kind: "add", filamentId: 101, note: "nearest" }),
        answered("3", { kind: "local" }),
        answered("4", { kind: "duplicate", extra: "B", of: "A" }),
      ]),
      null,
    );
    expect(choices).toEqual({
      link: new Map([["1", "A"]]),
      add: new Map([["2", 101]]),
      notes: new Map([["2", "nearest"]]),
      local: new Set(["3"]),
      duplicate: new Map([["B", "A"]]),
    });
  });

  it("pairs the group any way, answered", () => {
    const question = plan().rows[0] as SyncRow;
    const choices = choicesOf(
      new Map([["spool:1", { question, answer: { kind: "pairAny" }, label: "" }]]),
      null,
    );
    const rows = plan({ choices }).rows;
    expect(rows.map((row) => row.kind)).toEqual(["linked", "linked"]);
    expect(rowStatus(rows[0] as SyncRow)).toEqual({ text: "link", tone: "accent" });
  });
});

describe("the page's rows", () => {
  it("puts questions first, then changes, then what's in step", () => {
    const result = plan({
      spoolease: [se("1", 500), se("2", 501), se("9", 300, { brand: "Other" })],
      tdfp: [td("A", 503), td("B", 500), td("Z", 300, { brand: "Other" })],
      links: [link({ spoolease: "9", tdfp: "Z", agreed: { spoolease: 300, tdfp: 300 } })],
    });
    expect(pageRows(result, new Map()).map((row) => [row.key, rowStatus(row.row).text])).toEqual([
      ["spool:1", "answer"],
      ["spool:2", "answer"],
      ["spool:9", "in step"],
    ]);
  });

  it("shows a 3DFP spool a moved link left behind as its own change, cleared of the spool's ID", () => {
    const result = plan({
      spoolease: [se("9", 300)],
      tdfp: [td("Z", 300), td("Y", 300, { externalId: "spoolease:9", bambuTagId: null })],
      links: [
        link({ spoolease: "9", tdfp: "Z", tag: null, agreed: { spoolease: 300, tdfp: 300 } }),
      ],
      cleanups: [{ tdfp: "Y", spoolease: "9", tag: null }],
    });
    const rows = pageRows(result, new Map());
    expect(rows.map((row) => [row.key, rowStatus(row.row).text])).toEqual([
      ["tdfp:Y", "clean up"],
      ["spool:9", "in step"],
    ]);
    expect(rowDetail(rows[0]?.row as SyncRow, null)).toEqual([
      { label: "3DFP", value: "Y SUNLU PETG 2.0 Vivid Yellow" },
      { label: "", value: "300 g" },
      {
        label: "Change",
        value:
          "SpoolEase ID #9 cleared, #9 is linked to Z now: an earlier sync's update didn't go through",
      },
    ]);
    // #9 gone from SpoolEase since, linked nowhere.
    const gone = pageRows(
      plan({
        spoolease: [],
        tdfp: [td("Y", 300, { externalId: "spoolease:9", bambuTagId: null })],
        links: [],
        cleanups: [{ tdfp: "Y", spoolease: "9", tag: null }],
      }),
      new Map(),
    );
    expect(rowDetail(gone[0]?.row as SyncRow, null).at(-1)).toEqual({
      label: "Change",
      value:
        "SpoolEase ID #9 cleared, #9 is linked to no 3DFP spool now: an earlier sync's update didn't go through",
    });
  });

  it("says a linked spool's update clears an old tag, rather than writes one", () => {
    const linked = plan({
      spoolease: [se("9", 300)],
      tdfp: [td("Z", 300)],
      links: [
        link({ spoolease: "9", tdfp: "Z", tag: null, agreed: { spoolease: 300, tdfp: 300 } }),
      ],
    }).rows[0] as Extract<SyncRow, { kind: "linked" }>;
    const change = (patch: Extract<SyncRow, { kind: "linked" }>["patch"]) =>
      rowDetail({ ...linked, patch }, null).find((line) => line.label === "Change")?.value;
    expect(change({ bambuTagId: null })).toContain("an old tag cleared from its 3DFP spool");
    expect(change({ bambuTagId: null })).not.toContain("its tag written");
    expect(change({ bambuTagId: "0E8161A3" })).toContain("its tag written to 3DFP");
  });

  it("shows a question's evidence and the answer it still needs", () => {
    const [first] = plan().rows;
    expect(rowDetail(first as SyncRow, null)).toEqual([
      { label: "SpoolEase", value: "#1 Sunlu PETG 2.0 Vivid Yellow" },
      { label: "", value: "500 g" },
      {
        label: "Question",
        value: "Several 3DFP spools fit, and they fit #2 too: which is this one?",
      },
      { label: "A", value: "SUNLU PETG 2.0 Vivid Yellow · 503 g" },
      { label: "B", value: "SUNLU PETG 2.0 Vivid Yellow · 500 g" },
      { label: "Answer", value: "enter to answer", tone: "warning" },
    ]);
  });
});

const suggestRow = (id: string) =>
  plan({ spoolease: [se(id, 500)], tdfp: [], filamentsFor: () => [] }).rows[0] as SyncRow;
const ambiguousRow = () => plan().rows[0] as SyncRow;

describe("answers for a page planning some spools alone", () => {
  it("leaves out answers about spools outside them, so the planner never refuses those", () => {
    const answers = new Map<string, Answered>([
      ["spool:5", { question: suggestRow("5"), answer: { kind: "local" }, label: "local" }],
      ["spool:12", { question: suggestRow("12"), answer: { kind: "local" }, label: "local" }],
    ]);
    expect(choicesOf(answers, ["12"])).toEqual({
      local: new Set(["12"]),
      only: new Set(["12"]),
    });
  });

  it("offers no 3DFP-only duplicate then: the planner can't take one", () => {
    const row = ambiguousRow();
    const labels = (only: string[] | null) =>
      answerOptions(row, { searched: false, only }).map((option) => option.label);
    expect(labels(null).some((label) => label.includes("entered twice"))).toBe(true);
    expect(labels(["1", "2"]).some((label) => label.includes("entered twice"))).toBe(false);
  });
});

describe("a variant of several filaments", () => {
  const spool = sePool();
  const same = (row: SyncRow) =>
    answerOptions(row, { searched: false }).flatMap((option) =>
      option.action.kind === "answer" && option.action.answer.kind === "same"
        ? [[option.label, option.detail, option.action.answer.filamentId]]
        : [],
    );

  it("offers each as the same filament, by its name", () => {
    const row: SyncRow = {
      kind: "variant",
      spool,
      filaments: [filament(), filament({ id: 102, materialType: "Elite" })],
      candidates: [td("A", 500, { filamentId: 102 }), td("B", 500, { filamentId: 103 })],
      codes: ["PA", "PB"],
    };
    expect(same(row)).toEqual([
      ["The same filament as SUNLU PETG 2.0 Vivid Yellow", "#101", 101],
      ["The same filament as SUNLU PETG Elite Vivid Yellow", "#102", 102],
      ["The same filament as SUNLU PETG 2.0 Vivid Yellow", "#103", 103],
    ]);
  });

  it("names the CSV codes when there's one", () => {
    const row: SyncRow = {
      kind: "variant",
      spool,
      filaments: [filament()],
      candidates: [],
      codes: ["PA"],
    };
    expect(same(row)).toEqual([["The same filament as PA", "#101", 101]]);
  });
});
