// ABOUTME: Tests the spool sync planner on spools SpoolEase made from Bambu Lab RFID tags, shaped like a real console's.
// ABOUTME: Brand "Bambu" is 3DFP's "Bambu Lab", a color's Bambu Lab code decides when both sides name it, and a spool's two tags are one spool.

import { describe, expect, it } from "vitest";
import { tagUids } from "../src/spoolEvidence.js";
import type { Cleanup } from "../src/spoolLinks.js";
import { addCandidates, planSync, type SyncRow, spoolsMatch } from "../src/spoolSync.js";
import { rowLines } from "../src/spoolSyncCommand.js";
import { outcomeTarget, planSignature } from "../src/spoolSyncSession.js";
import {
  bambuFilament,
  bambuSpool,
  bambuTdSpool,
  filament,
  kinds,
  link,
  NOW,
  print,
  sePool,
  tdSpool,
} from "./syncFixtures.js";

const plan = (input: Partial<Parameters<typeof planSync>[0]> = {}) =>
  planSync({
    spoolease: [bambuSpool()],
    tdfp: [],
    links: [],
    now: NOW,
    filamentsFor: () => [bambuFilament()],
    ...input,
  });

const pairs = (rows: SyncRow[]) =>
  rows.flatMap((row) => (row.kind === "linked" ? [`${row.spool.id}=${row.tdfp.shortCode}`] : []));

describe("tagUids", () => {
  it("reads one UID, or several joined with ';' (a Bambu spool has a tag on each side)", () => {
    expect(tagUids("99269BFD")).toEqual(["99269BFD"]);
    expect(tagUids("0E8161A3;0E5F2EA3")).toEqual(["0E8161A3", "0E5F2EA3"]);
    expect(tagUids(" 0E8161A3 ; ;0E5F2EA3")).toEqual(["0E8161A3", "0E5F2EA3"]);
  });

  it("leaves out a tag another spool took since (SpoolEase strikes it out with '-')", () => {
    expect(tagUids("-0E8161A3")).toEqual([]);
    expect(tagUids("-0E8161A3;0E5F2EA3")).toEqual(["0E5F2EA3"]);
    expect(tagUids("")).toEqual([]);
  });
});

describe("a spool SpoolEase read from a Bambu Lab tag", () => {
  it("is added to 3DFP as Bambu Lab's filament, with its first tag", () => {
    const result = plan({
      filamentsFor: () => [
        bambuFilament(),
        bambuFilament({ id: 502, color: "Mistletoe Green (10502)", rgb: "#3F8E43" }),
      ],
    });
    expect(result.rows).toMatchObject([
      { kind: "add", spool: { id: "7" }, filamentId: 501, grams: 983, tag: "0E8161A3" },
    ]);
  });

  it("finds Bambu Lab's filaments in the catalog under SpoolEase's brand", () => {
    const same: boolean[] = [];
    plan({
      filamentsFor: (spool, brand) => {
        same.push(brand(spool.brand) === brand("bambu-lab"));
        return [];
      },
    });
    expect(same).toEqual([true]);
  });

  it("fits the color by name without the code when only one side names it, whatever its rgb", () => {
    const result = plan({
      filamentsFor: () => [bambuFilament({ color: "Bambu Green", rgb: "#20C060" })],
    });
    expect(result.rows).toMatchObject([{ kind: "add", filamentId: 501 }]);
    const unnamed = plan({ spoolease: [bambuSpool({ colorName: "Bambu Green" })] });
    expect(unnamed.rows).toMatchObject([{ kind: "add", filamentId: 501 }]);
  });

  it("tells colors of one name apart by Bambu Lab's code, when both sides name it", () => {
    const orange = (id: number, code: string) =>
      bambuFilament({ id, material: "PETG", materialKey: "petg", color: `Orange (${code})` });
    const result = plan({
      spoolease: [bambuSpool({ material: "PETG", colorName: "Orange (30300)" })],
      filamentsFor: () => [orange(601, "30301"), orange(602, "30300")],
    });
    expect(result.rows).toMatchObject([{ kind: "add", filamentId: 602 }]);
  });

  it("fits by the code alone when both sides name it, a renamed color included", () => {
    const result = plan({
      filamentsFor: () => [
        bambuFilament({ color: "Green (10501)" }),
        bambuFilament({ id: 500, color: "Bambu Green (10500)" }),
      ],
    });
    expect(result.rows).toMatchObject([{ kind: "add", filamentId: 501 }]);
  });

  it("never takes another color of the line for it", () => {
    const result = plan({
      filamentsFor: () => [
        bambuFilament({ id: 502, color: "Mistletoe Green (10502)", rgb: "#3F8E43" }),
      ],
    });
    expect(result.rows).toMatchObject([{ kind: "suggest", filaments: [] }]);
  });

  it("is linked to a 3DFP spool of Bambu Lab's that fits, sending its tag", () => {
    const result = plan({ tdfp: [bambuTdSpool()] });
    expect(result.rows).toMatchObject([
      { kind: "linked", how: "matched", tdfp: { shortCode: "BBL001" } },
    ]);
    expect(result.rows[0]).toMatchObject({ patch: { bambuTagId: "0E8161A3" } });
  });

  it("sends no tag another spool took, and the one it still has", () => {
    expect(plan({ spoolease: [bambuSpool({ tagId: "-0E8161A3" })] }).rows).toMatchObject([
      { kind: "add", tag: null },
    ]);
    expect(plan({ spoolease: [bambuSpool({ tagId: "-0E8161A3;0E5F2EA3" })] }).rows).toMatchObject([
      { kind: "add", tag: "0E5F2EA3" },
    ]);
  });

  it("keeps a link whose tag is the spool's other side, in any case, writing nothing", () => {
    for (const tag of ["0E5F2EA3", "0e5f2ea3"]) {
      const result = plan({
        tdfp: [bambuTdSpool({ externalId: "spoolease:7" })],
        links: [
          link({
            spoolease: "7",
            tdfp: "BBL001",
            tag,
            agreed: { spoolease: 983, tdfp: 983 },
          }),
        ],
      });
      expect(result.rows).toMatchObject([{ kind: "linked", how: "kept", patch: null }]);
      expect(result.changes).toBe(0);
    }
  });
});

describe("a number after another brand's color", () => {
  const acme = { brand: "Acme", material: "PLA", subtype: "" };

  it("never decides a match: Gold (2023) isn't Copper (2023)", () => {
    const gold = sePool({ ...acme, colorName: "Gold (2023)", colorCodes: ["FFD700FF"] });
    const copper = tdSpool({
      brand: "Acme",
      material: "PLA",
      materialType: null,
      color: "Copper (2023)",
      rgb: "#B87333",
    });
    expect(spoolsMatch(gold, copper)).toBe(false);
    // Five digits, like Bambu Lab's codes, still name another brand's color.
    const gold5 = sePool({ ...acme, colorName: "Gold (12345)", colorCodes: ["FFD700FF"] });
    expect(spoolsMatch(gold5, { ...copper, color: "Copper (12345)" })).toBe(false);
    const red = sePool({ ...acme, colorName: "Red (2)" });
    expect(
      addCandidates(red, [
        filament({ brandName: "Acme", material: "PLA", materialType: null, color: "Blue (2)" }),
      ]),
    ).toEqual([]);
    expect(
      addCandidates(sePool({ ...acme, colorName: "Red (12345)" }), [
        filament({ brandName: "Acme", material: "PLA", materialType: null, color: "Blue (12345)" }),
      ]),
    ).toEqual([]);
  });

  it("stays part of the name: Black (1) fits Black only as extra words do, when the rgb agrees", () => {
    const plain = tdSpool({
      brand: "Acme",
      material: "PLA",
      materialType: null,
      color: "Black",
      rgb: "#000000",
    });
    const grey = sePool({ ...acme, colorName: "Black (1)", colorCodes: ["808080FF"] });
    expect(spoolsMatch(grey, plain)).toBe(false);
    const black = sePool({ ...acme, colorName: "Black (1)", colorCodes: ["000000FF"] });
    expect(spoolsMatch(black, plain)).toBe(true);
  });

  it("decides for Bambu Lab only when it's a five-digit code", () => {
    const result = plan({
      spoolease: [bambuSpool({ colorName: "Bambu Green (2023)" })],
      filamentsFor: () => [bambuFilament({ color: "Jade White (2023)", rgb: "#FFFFFF" })],
    });
    expect(result.rows).toMatchObject([{ kind: "suggest", filaments: [] }]);
  });
});

describe("pairing Bambu Lab spools by their tags", () => {
  it("pairs a 3DFP spool holding the side SpoolEase never read", () => {
    const result = plan({
      spoolease: [bambuSpool({ tagId: "0E8161A3" })],
      tdfp: [bambuTdSpool({ bambuTagId: "0E5F2EA3" })],
    });
    expect(pairs(result.rows)).toEqual(["7=BBL001"]);
  });

  it("writes no tag to a 3DFP spool that already holds one of the spool's, and remembers that one", () => {
    const result = plan({ tdfp: [bambuTdSpool({ bambuTagId: "0E5F2EA3" })] });
    expect(result.rows).toMatchObject([
      {
        kind: "linked",
        how: "matched",
        patch: null,
        after: { tag: "0E5F2EA3" },
      },
    ]);
    const read = plan({ tdfp: [bambuTdSpool()], tags: new Map([["BBL001", "0E5F2EA3"]]) });
    expect(read.rows[0]).toMatchObject({ kind: "linked", after: { tag: "0E5F2EA3" } });
    expect(read.rows[0]?.kind === "linked" && read.rows[0].patch?.bambuTagId).toBeFalsy();
  });

  it("writes no tag where 3DFP's list names one of the spool's, though its tag isn't read", () => {
    const result = plan({
      tdfp: [bambuTdSpool({ spoolProperties: { bambu_tag_uid: "0E5F2EA3" } })],
    });
    expect(result.rows).toMatchObject([
      { kind: "linked", how: "matched", patch: null, after: { tag: "0E5F2EA3" } },
    ]);
    // A tag read is 3DFP's own field, so it decides over the list's.
    const read = plan({
      tdfp: [bambuTdSpool({ spoolProperties: { bambu_tag_uid: "0E5F2EA3" } })],
      tags: new Map([["BBL001", "99999999"]]),
    });
    expect(read.rows[0]).toMatchObject({ patch: { bambuTagId: "0E8161A3" } });
  });

  it("writes no tag to a 3DFP spool that names the spool's ID and holds one of its tags", () => {
    const result = plan({
      tdfp: [bambuTdSpool({ externalId: "spoolease:7", bambuTagId: "0E5F2EA3" })],
    });
    expect(result.rows).toMatchObject([
      { kind: "linked", how: "recorded", patch: null, after: { tag: "0E5F2EA3" } },
    ]);
  });

  it("pairs by either side's tag, as 3DFP's spool list names it too", () => {
    const result = plan({
      spoolease: [bambuSpool(), bambuSpool({ id: "8", tagId: "11111111" })],
      tdfp: [
        bambuTdSpool({ shortCode: "BBL002", spoolProperties: { bambu_tag_uid: "0e5f2ea3" } }),
        bambuTdSpool({ shortCode: "BBL003", bambuTagId: "11111111" }),
      ],
    });
    expect(pairs(result.rows)).toEqual(["7=BBL002", "8=BBL003"]);
  });

  it("never pairs a 3DFP spool with another tag when SpoolEase knows both sides: it asks", () => {
    const result = plan({ tdfp: [bambuTdSpool({ bambuTagId: "0AAAAAAA" })] });
    expect(kinds(result.rows)).toEqual(["ambiguous"]);
    expect(result.rows[0]).toMatchObject({ anyWay: false });
  });

  it("pairs one of three spools of one color by its tag and adds the other two", () => {
    const result = plan({
      spoolease: [
        bambuSpool(),
        bambuSpool({ id: "8", tagId: "11111111", currentWeight: 900 }),
        bambuSpool({ id: "9", tagId: "22222222", currentWeight: 600 }),
      ],
      tdfp: [bambuTdSpool({ bambuTagId: "0E5F2EA3" })],
    });
    expect(pairs(result.rows)).toEqual(["7=BBL001"]);
    expect(result.rows).toMatchObject([
      { kind: "linked", evidence: "tag" },
      { kind: "add", spool: { id: "8" }, filamentId: 501, tag: "11111111" },
      { kind: "add", spool: { id: "9" }, filamentId: 501, tag: "22222222" },
    ]);
  });

  it("takes the tag along when a link moves to another 3DFP spool, leaving no duplicate behind", () => {
    const moved = (bambuTagId: string | undefined, tags = new Map<string, string | null>()) =>
      plan({
        tdfp: [
          bambuTdSpool(bambuTagId === undefined ? {} : { bambuTagId }),
          bambuTdSpool({ shortCode: "BBL002", bambuTagId: "0E5F2EA3" }),
        ],
        links: [link({ spoolease: "7", tdfp: "BBL001", tag: "0E8161A3" })],
        tags,
        choices: { link: new Map([["7", "BBL002"]]) },
      });
    const listed = moved("0E8161A3");
    expect(kinds(listed.rows)).toEqual(["unlinked", "linked", "tdfp-only"]);
    expect(listed.rows.slice(0, 2)).toMatchObject([
      { kind: "unlinked", reason: "replaced", patch: { bambuTagId: null } },
      { kind: "linked", tdfp: { shortCode: "BBL002" }, after: { tag: "0E5F2EA3" } },
    ]);
    // Unread, the tag the link last left there is taken as still on it.
    expect(moved(undefined).rows[0]).toMatchObject({
      kind: "unlinked",
      patch: { bambuTagId: null },
    });
    // Read as none, there's nothing to clear.
    expect(moved(undefined, new Map([["BBL001", null]])).rows[0]).toMatchObject({
      kind: "unlinked",
      patch: null,
    });
  });

  describe("a 3DFP spool a moved link left behind, its clear not gone through", () => {
    // What the book kept of the move's failed clear: the tags #7 had then, the ones to take off.
    const CLEANUP: Cleanup = { tdfp: "BBL001", spoolease: "7", tag: "0E8161A3;0E5F2EA3" };
    // The run after the move: #7 is linked to BBL002, and BBL001 still names it and holds its other side's tag.
    const nextRun = (
      oldTag: string | null | "unread" = "0E8161A3",
      input: Partial<Parameters<typeof planSync>[0]> = {},
      listed?: string,
    ) =>
      plan({
        tdfp: [
          bambuTdSpool({
            externalId: "spoolease:7",
            ...(oldTag === "unread" ? {} : { bambuTagId: oldTag }),
            ...(listed === undefined ? {} : { spoolProperties: { bambu_tag_uid: listed } }),
          }),
          bambuTdSpool({ shortCode: "BBL002", bambuTagId: "0E5F2EA3", externalId: "spoolease:7" }),
        ],
        links: [
          link({
            spoolease: "7",
            tdfp: "BBL002",
            tag: "0E5F2EA3",
            agreed: { spoolease: 983, tdfp: 983 },
          }),
        ],
        cleanups: [CLEANUP],
        ...input,
      });

    it("clears its SpoolEase ID and the spool's tag, instead of calling it a duplicate", () => {
      const result = nextRun();
      expect(kinds(result.rows)).toEqual(["linked", "leftover"]);
      expect(result.rows[1]).toEqual({
        kind: "leftover",
        tdfp: expect.objectContaining({ shortCode: "BBL001" }),
        spoolease: "7",
        of: "BBL002",
        patch: { externalId: null, bambuTagId: null },
      });
      expect(result.calls).toBe(1);
    });

    it("waits for an unread tag to be read, whatever the list or the record says", () => {
      // 3DFP's list names no bambu_tag_id, and its bambu_tag_uid only ever tells a match: neither proves what's there.
      for (const listed of [undefined, "0E8161A3", "99999999"]) {
        for (const tag of [CLEANUP.tag, null]) {
          const result = nextRun("unread", { cleanups: [{ ...CLEANUP, tag }] }, listed);
          // Shown as before there was a record (a duplicate when the list names the spool's tag), nothing written.
          expect(result.rows.some((row) => row.kind === "leftover")).toBe(false);
          expect(result.tagReads).toEqual(["BBL001"]);
          expect(result.cleanups).toEqual([{ ...CLEANUP, tag }]);
          expect(result.calls).toBe(0);
        }
      }
    });

    it("takes the tag as read: the spool's own goes, another's stays, whatever the record says", () => {
      const read = (tag: string | null, cleanup = CLEANUP) =>
        nextRun("unread", { tags: new Map([["BBL001", tag]]), cleanups: [cleanup] }, "99999999");
      for (const flag of [CLEANUP.tag, null]) {
        const own = read("0E8161A3", { ...CLEANUP, tag: flag });
        expect(own.rows[1]).toMatchObject({ patch: { externalId: null, bambuTagId: null } });
        expect(own.tagReads).toEqual([]);
        for (const kept of [
          read("99999999", { ...CLEANUP, tag: flag }),
          read(null, { ...CLEANUP, tag: flag }),
        ]) {
          expect(kept.rows[1]).toEqual(
            expect.objectContaining({ kind: "leftover", patch: { externalId: null } }),
          );
          expect(kept.tagReads).toEqual([]);
        }
      }
      // As 3DFP gave it with the spool, too.
      const other = nextRun("99999999").rows[1];
      expect(other).toEqual(
        expect.objectContaining({ kind: "leftover", patch: { externalId: null } }),
      );
      // Under --only, read only for the spools the plan is of.
      expect(
        nextRun("unread", {
          spoolease: [bambuSpool(), bambuSpool({ id: "8", tagId: "11111111", material: "PETG" })],
          choices: { only: new Set(["8"]) },
        }).tagReads,
      ).toEqual([]);
    });

    it("leaves it to another console that links it: the ID is that console's spool", () => {
      const result = nextRun(undefined, { linkedElsewhere: new Set(["BBL001"]) });
      expect(result.rows.some((row) => row.kind === "leftover")).toBe(false);
    });

    it("leaves a used-up one to be finished off", () => {
      const result = nextRun(undefined, {
        answers: [{ kind: "used-up", key: "tdfp:BBL001", at: NOW.toISOString() }],
      });
      expect(kinds(result.rows)).toEqual(["linked", "zero"]);
    });

    it("is about the SpoolEase spool it names, so --only takes it along or leaves it", () => {
      expect(kinds(nextRun(undefined, { choices: { only: new Set(["7"]) } }).rows)).toEqual([
        "linked",
        "leftover",
      ]);
      const elsewhere = nextRun(undefined, {
        // Another filament: one like it would take BBL001 by its name.
        spoolease: [bambuSpool(), bambuSpool({ id: "8", tagId: "11111111", material: "PETG" })],
        choices: { only: new Set(["8"]) },
      });
      expect(elsewhere.rows.some((row) => row.kind === "leftover")).toBe(false);
    });

    it("counts in what a plan writes, so a plan read again without it isn't taken as the one shown", () => {
      const shown = planSignature(nextRun());
      expect(planSignature(nextRun())).toBe(shown);
      expect(planSignature(nextRun(null))).not.toBe(shown);
      expect(planSignature(nextRun(undefined, { linkedElsewhere: new Set(["BBL001"]) }))).not.toBe(
        shown,
      );
    });

    it("needs the book's record of the failed clear: the ID alone may name another console's spool", () => {
      // Same brand, material and ID, beside a link the book holds, and still no proof it's what this link left.
      const result = nextRun(undefined, { cleanups: [] });
      expect(kinds(result.rows)).toEqual(["linked", "settled"]);
      expect(result.calls).toBe(0);
      expect(result.cleanups).toEqual([]);
    });

    it("goes with the update of another spool linked to it, when that one writes no tag over it", () => {
      const taken = (tagId: string, oldTag: string | "unread" = "0E8161A3") =>
        nextRun(oldTag, {
          // #8 is BBL001's filament with no tag (or one of its own), so it's linked there by name.
          spoolease: [bambuSpool(), bambuSpool({ id: "8", tagId })],
        });
      const tagless = taken("");
      expect(pairs(tagless.rows)).toEqual(["7=BBL002", "8=BBL001"]);
      const row8 = tagless.rows.find((row) => row.kind === "linked" && row.spool.id === "8");
      expect(row8).toMatchObject({
        patch: { externalId: "spoolease:8", bambuTagId: null },
      });
      // Said as a clear, not a tag written.
      const said = rowLines(row8 as SyncRow).join("\n");
      expect(said).toContain("SpoolEase ID written to 3DFP, an old tag cleared from it");
      expect(said).not.toContain("tag and");
      // Its own tag replaces the old one on 3DFP anyway.
      expect(
        taken("11111111").rows.find((row) => row.kind === "linked" && row.spool.id === "8"),
      ).toMatchObject({
        patch: { externalId: "spoolease:8", bambuTagId: "11111111" },
      });
      // Another spool's tag stays.
      const other = taken("", "99999999").rows.find(
        (row) => row.kind === "linked" && row.spool.id === "8",
      );
      expect(other?.kind === "linked" && other.patch && "bambuTagId" in other.patch).toBe(false);
      // Unread, it's read first, and the new ID waits for it: written, it would end the record with the tag on.
      const unread = taken("", "unread");
      expect(unread.tagReads).toEqual(["BBL001"]);
      const waiting = unread.rows.find((row) => row.kind === "linked" && row.spool.id === "8");
      expect(waiting).toMatchObject({ kind: "linked", how: "matched" });
      expect(waiting?.kind === "linked" && "externalId" in (waiting.patch ?? {})).toBe(false);
      expect(waiting?.kind === "linked" && "bambuTagId" in (waiting.patch ?? {})).toBe(false);
      // With nothing else to write, no update at all: an empty one would still cost a call.
      expect(waiting).toMatchObject({ patch: null });
      expect(unread.calls).toBe(0);
      expect(unread.cleanups).toEqual([CLEANUP]);
      // The read is for the spool the row is of: under --only, #8's, not the moved one's.
      const scoped = (only: string) =>
        nextRun("unread", {
          spoolease: [bambuSpool(), bambuSpool({ id: "8", tagId: "" })],
          choices: { only: new Set([only]) },
        });
      expect(scoped("8").tagReads).toEqual(["BBL001"]);
      // Its ID cleared some other way, the record says nothing more of it.
      const cleared = nextRun(undefined, {
        spoolease: [bambuSpool(), bambuSpool({ id: "8", tagId: "" })],
        tdfp: [
          bambuTdSpool({ externalId: null, bambuTagId: "0E8161A3" }),
          bambuTdSpool({ shortCode: "BBL002", bambuTagId: "0E5F2EA3", externalId: "spoolease:7" }),
        ],
      }).rows.find((row) => row.kind === "linked" && row.spool.id === "8");
      expect(cleared).toMatchObject({ patch: { externalId: "spoolease:8" } });
      expect(cleared?.kind === "linked" && cleared.patch && "bambuTagId" in cleared.patch).toBe(
        false,
      );
    });

    it("goes by the record when the moved spool is gone from SpoolEase, never over the new link's own tag", () => {
      // #7 deleted on SpoolEase (its link held while that's asked), #8 linked to BBL001 by name.
      const gone = (tagId: string, tag: string | null | "unread", flag = CLEANUP.tag) =>
        nextRun(tag, {
          spoolease: [bambuSpool({ id: "8", tagId })],
          cleanups: [{ ...CLEANUP, tag: flag }],
        });
      const row8 = (result: ReturnType<typeof gone>) =>
        result.rows.find((row) => row.kind === "linked" && row.spool.id === "8");
      expect(kinds(gone("", "0E8161A3").rows)).toEqual(["spoolease-deleted", "linked"]);
      expect(row8(gone("", "0E8161A3"))).toMatchObject({
        patch: { externalId: "spoolease:8", bambuTagId: null },
      });
      const unflagged = row8(gone("", "0E8161A3", null));
      expect(
        unflagged?.kind === "linked" && unflagged.patch && "bambuTagId" in unflagged.patch,
      ).toBe(false);
      const none = row8(gone("", null));
      expect(none?.kind === "linked" && none.patch && "bambuTagId" in none.patch).toBe(false);
      // The tag there is #8's: it stays.
      const own = row8(gone("11111111", "11111111"));
      expect(own?.kind === "linked" && own.patch && "bambuTagId" in own.patch).toBe(false);
      // Nor one the record doesn't name: set on 3DFP by hand since, it's a real tag.
      const unnamed = row8(gone("", "33333333"));
      expect(unnamed?.kind === "linked" && unnamed.patch && "bambuTagId" in unnamed.patch).toBe(
        false,
      );
      // Nor any other SpoolEase spool's: a tag a spool there holds is that spool's, whatever the record says.
      const held = row8(
        nextRun("22222222", {
          cleanups: [{ ...CLEANUP, tag: "22222222" }],
          spoolease: [
            bambuSpool({ id: "8", tagId: "" }),
            bambuSpool({ id: "9", tagId: "22222222", material: "PETG", subtype: "HF" }),
          ],
        }),
      );
      expect(held).toMatchObject({ kind: "linked", patch: { externalId: "spoolease:8" } });
      expect(held?.kind === "linked" && held.patch && "bambuTagId" in held.patch).toBe(false);
      // Unread, read first.
      const unread = gone("", "unread");
      expect(unread.tagReads).toEqual(["BBL001"]);
      const waiting = row8(unread);
      expect(waiting?.kind === "linked" && "externalId" in (waiting.patch ?? {})).toBe(false);
    });

    it("is made by the record alone once the moved spool is gone from SpoolEase and linked nowhere", () => {
      // #7 deleted on SpoolEase and its link gone with it: no run would ever link it to another spool.
      const gone = (tag: string | null | "unread", recorded = CLEANUP.tag) =>
        nextRun(tag, {
          spoolease: [],
          links: [],
          tdfp: [
            bambuTdSpool({
              externalId: "spoolease:7",
              ...(tag === "unread" ? {} : { bambuTagId: tag }),
            }),
          ],
          cleanups: [{ ...CLEANUP, tag: recorded }],
        });
      const left = (result: ReturnType<typeof gone>) =>
        result.rows.find((row) => row.kind === "leftover");
      expect(left(gone("0E8161A3"))).toEqual({
        kind: "leftover",
        tdfp: expect.objectContaining({ shortCode: "BBL001" }),
        spoolease: "7",
        of: null,
        patch: { externalId: null, bambuTagId: null },
      });
      expect(rowLines(left(gone("0E8161A3")) as SyncRow).join("\n")).toContain(
        "SpoolEase ID #7 and its tag cleared, #7 is linked to no 3DFP spool now (an earlier sync's update of it didn't go through)",
      );
      // A tag the record doesn't name stays, and so does every tag when only the ID was to go.
      expect(left(gone("33333333"))).toMatchObject({ patch: { externalId: null } });
      expect(
        left(gone("33333333"))?.kind === "leftover" &&
          "bambuTagId" in (left(gone("33333333"))?.patch ?? {}),
      ).toBe(false);
      const idOnly = gone("unread", null);
      expect(left(idOnly)).toMatchObject({ of: null, patch: { externalId: null } });
      expect(idOnly.tagReads).toEqual([]);
      // Unread, read first, the record kept meanwhile.
      const unread = gone("unread");
      expect(left(unread)).toBeUndefined();
      expect(unread.tagReads).toEqual(["BBL001"]);
      expect(unread.cleanups).toEqual([CLEANUP]);
      // Never a tag a SpoolEase spool holds.
      const holder = nextRun("0E8161A3", {
        spoolease: [bambuSpool({ id: "9", tagId: "0E8161A3", material: "PETG", subtype: "HF" })],
        links: [],
        tdfp: [bambuTdSpool({ externalId: "spoolease:7", bambuTagId: "0E8161A3" })],
      });
      const kept = holder.rows.find((row) => row.kind === "leftover");
      expect(kept).toMatchObject({ patch: { externalId: null } });
      expect(kept?.kind === "leftover" && "bambuTagId" in kept.patch).toBe(false);
    });

    it("waits while a question holds the gone spool's link, and finishes once its link goes on its own", () => {
      // #7 deleted on SpoolEase with 983 g on its 3DFP spool: asked whether it's used up.
      const asked = nextRun(undefined, { spoolease: [] });
      expect(kinds(asked.rows)).toEqual(["spoolease-deleted", "tdfp-only"]);
      expect(asked.cleanups).toEqual([CLEANUP]);
      // A new #7 under the reused ID is held meanwhile, and isn't the moved spool.
      const reused = nextRun(undefined, {
        spoolease: [bambuSpool({ addedTime: 999_999 })],
        links: [
          link({
            spoolease: "7",
            tdfp: "BBL002",
            tag: "0E5F2EA3",
            agreed: { spoolease: 983, tdfp: 983 },
            fingerprint: print({ addedTime: 100, spooleaseGrams: 983, tdfpGrams: 983 }),
          }),
        ],
      });
      expect(kinds(reused.rows)).toEqual(["spoolease-deleted", "settled", "tdfp-only"]);
      expect(reused.rows[1]).toMatchObject({ why: "held" });
      expect(reused.cleanups).toEqual([CLEANUP]);
      // Used up, the link goes without a question, and the record's tag is read first, --only naming #7 by it.
      const usedUp = nextRun("unread", {
        spoolease: [],
        tdfp: [
          bambuTdSpool({ externalId: "spoolease:7" }),
          bambuTdSpool({
            shortCode: "BBL002",
            bambuTagId: "0E5F2EA3",
            externalId: "spoolease:7",
            remainingGrams: 20,
          }),
        ],
        links: [
          link({
            spoolease: "7",
            tdfp: "BBL002",
            tag: "0E5F2EA3",
            agreed: { spoolease: 20, tdfp: 20 },
          }),
        ],
        choices: { only: new Set(["7"]) },
      });
      expect(kinds(usedUp.rows)).toEqual(["unlinked"]);
      expect(usedUp.tagReads).toEqual(["BBL001"]);
    });

    it("is made once the moved spool is settled where it is, kept off 3DFP", () => {
      const local = nextRun(undefined, {
        links: [],
        tdfp: [bambuTdSpool({ externalId: "spoolease:7", bambuTagId: "0E8161A3" })],
        choices: { local: new Set(["7"]) },
      });
      expect(kinds(local.rows)).toEqual(["settled", "leftover"]);
      expect(local.rows[1]).toMatchObject({
        spoolease: "7",
        of: null,
        patch: { externalId: null, bambuTagId: null },
      });
    });

    it("clears the recorded tag though another spool reuses the ID, unless a SpoolEase spool holds it", () => {
      // #7 deleted and its number given to a new spool with its own tag, kept off 3DFP.
      const reused = (tag: string) =>
        nextRun(tag, {
          spoolease: [bambuSpool({ tagId: "44444444", addedTime: 999_999 })],
          links: [],
          tdfp: [bambuTdSpool({ externalId: "spoolease:7", bambuTagId: tag })],
          choices: { local: new Set(["7"]) },
        });
      expect(reused("0E8161A3").rows[1]).toMatchObject({
        kind: "leftover",
        of: null,
        patch: { externalId: null, bambuTagId: null },
      });
      // One the record doesn't name stays.
      const other = reused("33333333").rows[1];
      expect(other).toMatchObject({ kind: "leftover", patch: { externalId: null } });
      expect(other?.kind === "leftover" && "bambuTagId" in other.patch).toBe(false);
      // So does one a SpoolEase spool holds: it's that spool's.
      const held = nextRun("0E8161A3", {
        spoolease: [
          bambuSpool({ tagId: "44444444", addedTime: 999_999 }),
          bambuSpool({ id: "9", tagId: "0E8161A3", material: "PETG", subtype: "HF" }),
        ],
        links: [],
        tdfp: [bambuTdSpool({ externalId: "spoolease:7", bambuTagId: "0E8161A3" })],
        choices: { local: new Set(["7", "9"]) },
      }).rows.find((row) => row.kind === "leftover");
      expect(held).toMatchObject({ patch: { externalId: null } });
      expect(held?.kind === "leftover" && "bambuTagId" in held.patch).toBe(false);
      // The new #7 linked to another 3DFP spool: the same.
      const linked = nextRun("0E8161A3", {
        spoolease: [bambuSpool({ tagId: "44444444", addedTime: 999_999 })],
      }).rows.find((row) => row.kind === "leftover");
      expect(linked).toMatchObject({
        of: "BBL002",
        patch: { externalId: null, bambuTagId: null },
      });
    });

    it("clears the recorded tag in the update of a spool linked to the old one, though another reuses the ID", () => {
      const row8 = nextRun("0E8161A3", {
        spoolease: [
          bambuSpool({ tagId: "44444444", addedTime: 999_999, material: "PETG", subtype: "HF" }),
          bambuSpool({ id: "8", tagId: "" }),
        ],
        links: [],
        tdfp: [bambuTdSpool({ externalId: "spoolease:7", bambuTagId: "0E8161A3" })],
        choices: { local: new Set(["7"]) },
      }).rows.find((row) => row.kind === "linked" && row.spool.id === "8");
      expect(row8).toMatchObject({
        tdfp: { shortCode: "BBL001" },
        patch: { externalId: "spoolease:8", bambuTagId: null },
      });
    });

    it("keeps the record while the spool still names the ID, --only or not, and drops it once it doesn't", () => {
      expect(nextRun().cleanups).toEqual([CLEANUP]);
      const elsewhere = nextRun(undefined, {
        // Another filament: one like it would take BBL001 by its name.
        spoolease: [bambuSpool(), bambuSpool({ id: "8", tagId: "11111111", material: "PETG" })],
        choices: { only: new Set(["8"]) },
      });
      expect(elsewhere.cleanups).toEqual([CLEANUP]);
      const linked = bambuTdSpool({
        shortCode: "BBL002",
        bambuTagId: "0E5F2EA3",
        externalId: "spoolease:7",
      });
      // Cleared some other way, gone from 3DFP, or another console's now.
      for (const tdfp of [[bambuTdSpool({ externalId: null }), linked], [linked]]) {
        const result = nextRun(undefined, { tdfp });
        expect(result.rows.some((row) => row.kind === "leftover")).toBe(false);
        expect(result.cleanups).toEqual([]);
      }
      expect(nextRun(undefined, { linkedElsewhere: new Set(["BBL001"]) }).cleanups).toEqual([]);
      // Linked back to it, the ID is right where it is.
      const back = nextRun(undefined, { choices: { link: new Map([["7", "BBL001"]]) } });
      expect(back.rows.some((row) => row.kind === "leftover")).toBe(false);
      expect(back.cleanups).toEqual([]);
      // And the tag there is its own.
      const relinked = back.rows.find((row) => row.kind === "linked" && row.spool.id === "7");
      expect(relinked?.kind === "linked" && "bambuTagId" in (relinked.patch ?? {})).toBe(false);
    });

    it("keeps the record while its 3DFP spool is asked about", () => {
      // BBL001 fits two other spools of its filament, so it's theirs to ask about first.
      const asked = nextRun(undefined, {
        spoolease: [
          bambuSpool(),
          bambuSpool({ id: "8", tagId: "11111111" }),
          bambuSpool({ id: "9", tagId: "22222222" }),
        ],
      });
      expect(kinds(asked.rows)).toEqual(["linked", "ambiguous", "ambiguous"]);
      expect(asked.cleanups).toEqual([CLEANUP]);
    });

    it("keeps the record while the SpoolEase spool's link is asked about, and clears it once it's kept", () => {
      const held = link({
        spoolease: "7",
        tdfp: "BBL002",
        tag: "0E5F2EA3",
        agreed: { spoolease: 983, tdfp: 983 },
        fingerprint: {
          slicerFilament: bambuSpool().slicerFilament,
          filamentId: bambuTdSpool().filamentId,
          addedTime: null,
          spooleaseGrams: 983,
          tdfpGrams: 983,
          labelGrams: 1000,
        },
      });
      const changed = (input: Partial<Parameters<typeof planSync>[0]> = {}) =>
        nextRun(undefined, {
          links: [held],
          spoolease: [bambuSpool({ slicerFilament: "Pdifferent" })],
          ...input,
        });
      const asked = changed();
      expect(kinds(asked.rows)).toEqual(["changed", "tdfp-only"]);
      expect(asked.cleanups).toEqual([CLEANUP]);
      // 3DFP's spool moved to another filament is asked about the same way.
      const moved = (input: Partial<Parameters<typeof planSync>[0]> = {}) =>
        nextRun(undefined, {
          links: [held],
          tdfp: [
            bambuTdSpool({ externalId: "spoolease:7", bambuTagId: "0E8161A3" }),
            bambuTdSpool({
              shortCode: "BBL002",
              bambuTagId: "0E5F2EA3",
              externalId: "spoolease:7",
              filamentId: 999,
            }),
          ],
          ...input,
        });
      expect(kinds(moved().rows)).toEqual(["changed", "tdfp-only"]);
      expect(moved().cleanups).toEqual([CLEANUP]);
      // Answered, the link is kept or moved to a new spool: BBL001 is still what an old link left.
      const kept = changed({ choices: { keep: new Set(["7"]) } });
      expect(kinds(kept.rows)).toEqual(["linked", "leftover"]);
      expect(kept.cleanups).toEqual([CLEANUP]);
      const replaced = moved({ choices: { replace: new Set(["7"]) } });
      expect(kinds(replaced.rows)).toEqual(["replace", "tdfp-only"]);
      expect(replaced.cleanups).toEqual([CLEANUP]);
    });

    it("isn't planned in the run that moves the link: that run's unlink clears it", () => {
      const result = plan({
        tdfp: [
          bambuTdSpool({ externalId: "spoolease:7", bambuTagId: "0E8161A3" }),
          bambuTdSpool({ shortCode: "BBL002", bambuTagId: "0E5F2EA3" }),
        ],
        links: [link({ spoolease: "7", tdfp: "BBL001", tag: "0E8161A3" })],
        choices: { link: new Map([["7", "BBL002"]]) },
      });
      expect(kinds(result.rows)).toEqual(["unlinked", "linked", "tdfp-only"]);
      expect(result.rows[0]).toMatchObject({
        kind: "unlinked",
        patch: { externalId: null, bambuTagId: null },
      });
    });

    it("names its 3DFP spool when it fails", () => {
      expect(outcomeTarget(nextRun().rows[1] as SyncRow)).toBe("BBL001");
    });

    it("is nothing to clear when its spool isn't linked to another one", () => {
      const unlinked = nextRun(undefined, {
        links: [],
        tdfp: [bambuTdSpool({ externalId: "spoolease:7" })],
      });
      expect(unlinked.rows.some((row) => row.kind === "leftover")).toBe(false);
      expect(unlinked.cleanups).toEqual([]);
    });

    it("keeps the record while its SpoolEase spool is linked nowhere, and never links them by that ID", () => {
      // Unlinked by hand: nothing is linked in its place, and BBL001 still names it.
      const dropped = nextRun(undefined, { choices: { unlink: new Set(["7"]) } });
      expect(dropped.rows.some((row) => row.kind === "linked")).toBe(false);
      expect(dropped.cleanups).toEqual([CLEANUP]);
      // The run after: BBL001 (renamed since, so no name fits) is no proof of #7's, for all the ID it names.
      const after = nextRun(undefined, {
        links: [],
        tdfp: [
          bambuTdSpool({
            externalId: "spoolease:7",
            color: "Mistletoe Green (10502)",
            filamentId: 502,
          }),
          bambuTdSpool({ shortCode: "BBL002", bambuTagId: "0E5F2EA3", externalId: null }),
        ],
      });
      expect(pairs(after.rows)).not.toContain("7=BBL001");
      expect(after.cleanups).toEqual([CLEANUP]);
      // Without the record it's #7's, as any spool naming it is.
      expect(
        pairs(
          nextRun(undefined, {
            links: [],
            cleanups: [],
            tdfp: [
              bambuTdSpool({
                externalId: "spoolease:7",
                color: "Mistletoe Green (10502)",
                filamentId: 502,
              }),
            ],
          }).rows,
        ),
      ).toEqual(["7=BBL001"]);
    });

    it("keeps the record when --only leaves out the spool a match would link back to it", () => {
      const unlinked = {
        links: [],
        tdfp: [bambuTdSpool({ externalId: "spoolease:7", bambuTagId: "0E8161A3" })],
        // Another filament: one like it would take BBL001 by its name.
        spoolease: [bambuSpool(), bambuSpool({ id: "8", tagId: "11111111", material: "PETG" })],
      };
      // Planned in full, #7 is matched to BBL001 again, and the ID is then right where it is.
      const full = nextRun(undefined, unlinked);
      expect(pairs(full.rows)).toEqual(["7=BBL001"]);
      expect(full.cleanups).toEqual([]);
      // Left out, that match isn't applied: #7 stays linked nowhere, and BBL001 still names it.
      const scoped = nextRun(undefined, { ...unlinked, choices: { only: new Set(["8"]) } });
      expect(scoped.carried).toEqual([]);
      expect(scoped.cleanups).toEqual([CLEANUP]);
      // Left out while linked back to BBL001, it stays linked there, and the ID is right where it is.
      const back = nextRun(undefined, {
        ...unlinked,
        links: [link({ spoolease: "7", tdfp: "BBL001", tag: "0E8161A3" })],
        choices: { only: new Set(["8"]) },
      });
      expect(back.carried).toEqual([expect.objectContaining({ spoolease: "7", tdfp: "BBL001" })]);
      expect(back.cleanups).toEqual([]);
    });
  });

  it("names a second 3DFP spool holding a linked spool's other tag as a duplicate", () => {
    const result = plan({
      tdfp: [
        bambuTdSpool({ externalId: "spoolease:7" }),
        bambuTdSpool({ shortCode: "BBL002", spoolProperties: { bambu_tag_uid: "0E5F2EA3" } }),
      ],
      links: [
        link({
          spoolease: "7",
          tdfp: "BBL001",
          tag: "0E8161A3",
          agreed: { spoolease: 983, tdfp: 983 },
        }),
      ],
    });
    expect(result.rows).toMatchObject([
      { kind: "linked", how: "kept" },
      {
        kind: "settled",
        spool: null,
        tdfp: { shortCode: "BBL002" },
        why: "duplicate",
        of: "BBL001",
        answered: false,
      },
    ]);
    expect(result.changes).toBe(0);
  });
});
