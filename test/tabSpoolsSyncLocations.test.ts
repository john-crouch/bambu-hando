// ABOUTME: Tests the 3DFP sync page's location map: the rows it lists, the 3DFP locations it offers, the map it saves,
// ABOUTME: and the dialog's keys, from opening it with m to saving a choice and planning again.

import { describe, expect, it } from "vitest";

import { press } from "../src/tui/core/keys.js";
import type { Ctx, Step } from "../src/tui/core/types.js";
import {
  capturesText,
  hints,
  init,
  type SpoolsModel,
  update,
} from "../src/tui/tabs/spools/model.js";
import { locationRows, mapLocation, tdfpLocations } from "../src/tui/tabs/spools/syncLocations.js";
import { consoleOf, makeCtx, spool } from "./tabSpoolsFixtures.js";
import { basisOf, planOf, readyMsg, se, td } from "./tabSpoolsSyncFixtures.js";

const CTX = makeCtx({ resources: { console: consoleOf([spool({ id: "1" })]) } });

const BASIS = (() => {
  const basis = basisOf(
    [
      se("1", 500, { assignedLocation: "Dry box" }),
      se("2", 500, { assignedLocation: "Shelf 2" }),
      se("3", 500, { assignedLocation: "Rack" }),
      se("4", 500, { assignedLocation: "rack" }),
    ],
    [td("A", 500, { location: "Drybox" }), td("B", 500, { location: "shelf 2" }), td("C", 500)],
  );
  basis.book.locations = [{ spoolease: "Dry box", tdfp: "Drybox" }];
  return basis;
})();

describe("the location map's rows", () => {
  it("lists each SpoolEase assigned location once, with what it stands for on 3DFP", () => {
    expect(locationRows(BASIS)).toEqual([
      { spoolease: "Dry box", tdfp: "Drybox", how: "mapped" },
      { spoolease: "Rack", tdfp: null, how: "unmapped" },
      { spoolease: "Shelf 2", tdfp: "shelf 2", how: "same name" },
    ]);
  });

  it("offers the 3DFP locations its spools are at", () => {
    expect(tdfpLocations(BASIS)).toEqual(["Drybox", "shelf 2"]);
  });

  it("tells names apart in any script", () => {
    const names = ["Полка", "Шкаф", "Regal Ä", "Regal Ö", "★", "☆"];
    const basis = basisOf(
      names.map((name, i) => se(String(i + 1), 500, { assignedLocation: name })),
      [td("A", 500, { location: "шкаф" })],
    );
    const rows = locationRows(basis);
    expect(rows.map((row) => row.spoolease).sort()).toEqual([...names].sort());
    expect(rows.filter((row) => row.tdfp !== null)).toEqual([
      { spoolease: "Шкаф", tdfp: "шкаф", how: "same name" },
    ]);
    expect(mapLocation([{ spoolease: "Полка", tdfp: "A" }], "Шкаф", "B")).toHaveLength(2);
  });

  it("maps a location, replacing what it was, or unmaps it", () => {
    expect(mapLocation(BASIS.book.locations, "dry box", "Cabinet")).toEqual([
      { spoolease: "dry box", tdfp: "Cabinet" },
    ]);
    expect(mapLocation(BASIS.book.locations, "Rack", "Drybox")).toEqual([
      { spoolease: "Dry box", tdfp: "Drybox" },
      { spoolease: "Rack", tdfp: "Drybox" },
    ]);
    expect(mapLocation(BASIS.book.locations, "Dry box", null)).toEqual([]);
  });
});

function key(model: SpoolsModel, what: string, ctx: Ctx = CTX): Step<SpoolsModel> {
  return update(model, { type: "key", key: press(what) }, ctx);
}

function keys(model: SpoolsModel, what: string[]): SpoolsModel {
  return what.reduce((m, k) => key(m, k)[0], model);
}

function readPage(): SpoolsModel {
  const [opened] = key(init(CTX, { query: "" })[0], "right");
  return update(opened, readyMsg(opened.sync.seq, BASIS, planOf(BASIS)), CTX)[0];
}

describe("the location map dialog", () => {
  it("opens with m, and saves a 3DFP location chosen from the list", () => {
    const page = readPage();
    expect(hints(page, CTX).map((hint) => hint.keys)).toContain("m");
    const opened = keys(page, ["m"]);
    expect(opened.dialog).toMatchObject({ kind: "locations", cursor: 0, choosing: null });
    // Rack: Same name, Drybox, shelf 2, Other…
    const choosing = keys(opened, ["down", "enter"]);
    expect(choosing.dialog).toMatchObject({ choosing: { from: "Rack", cursor: 0 } });
    const [saving, cmds] = key(keys(choosing, ["down"]), "enter");
    expect(saving.dialog).toMatchObject({ saving: true });
    expect(cmds).toHaveLength(1);
    const saved = update(
      saving,
      {
        type: "spools/syncLocationsSaved",
        locations: [
          { spoolease: "Dry box", tdfp: "Drybox" },
          { spoolease: "Rack", tdfp: "Drybox" },
        ],
      },
      CTX,
    );
    expect(saved[0].dialog).toMatchObject({ kind: "locations", saving: false, choosing: null });
    expect(saved[0].sync.basis?.book.locations).toHaveLength(2);
    // The map is evidence: the plan is made again with it.
    expect(saved[0].sync.planning).toBe(true);
  });

  it("types a 3DFP location the list doesn't have", () => {
    const other = keys(readPage(), ["m", "enter", "end", "enter"]);
    expect(capturesText(other)).toBe(true);
    const [saving, cmds] = key(keys(other, ["B", "i", "n"]), "enter");
    expect(saving.dialog).toMatchObject({ saving: true });
    expect(cmds).toHaveLength(1);
  });

  it("says why a map wasn't saved, keeping the dialog open", () => {
    const [saving] = key(keys(readPage(), ["m", "enter"]), "enter");
    const [failed] = update(
      saving,
      { type: "spools/syncLocationsFailed", error: "another sync is running" },
      CTX,
    );
    expect(failed.dialog).toMatchObject({
      kind: "locations",
      saving: false,
      error: "another sync is running",
    });
  });
});
