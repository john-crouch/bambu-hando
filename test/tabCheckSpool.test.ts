// ABOUTME: Tests the Check tab's "Create spool from this preset": which items offer it, the key and the deep link
// ABOUTME: into Add it sends (the preset's file), and that other sections' items ignore it.

import { describe, expect, it } from "vitest";

import type { SpoolRecord } from "../src/spoolease.js";
import { checkSync, type UserPreset } from "../src/syncCheck.js";
import { helpLines } from "../src/tui/app/help.js";
import type { AppMsg, CheckData, Ctx, Resource } from "../src/tui/core/types.js";
import { type CheckModel, checkLogic } from "../src/tui/tabs/check/model.js";
import { itemViews, sectionRows } from "../src/tui/tabs/check/report.js";
import { ctxOf, Harness } from "./tabSettingsHarness.js";

const CONSOLE = { host: "10.0.0.5", securityKey: "SECRETKEY" };

function spool(overrides: Partial<SpoolRecord>): SpoolRecord {
  return {
    id: "1",
    tagId: "",
    material: "PLA",
    subtype: "",
    colorName: "Red",
    colorCodes: [],
    note: "",
    brand: "Acme",
    labelWeight: null,
    coreWeight: null,
    fullWeight: null,
    currentWeight: null,
    consumedSinceWeighed: 0,
    slicerFilament: "",
    addedTime: null,
    location: "",
    ...overrides,
  };
}

const PRESETS: UserPreset[] = [
  // SpoolEase has its row and a spool: nothing to say.
  { name: "Acme PLA Red", filamentId: "PA000001", printer: "X1C", path: "/p/red.json" },
  // SpoolEase has its row but no spool uses it.
  {
    name: "Acme PLA Blue",
    filamentId: "PA000002",
    printer: "Bambu Lab X1 Carbon 0.4 nozzle",
    path: "/p/base/blue4.json",
  },
  {
    name: "Acme PLA Blue",
    filamentId: "PA000002",
    printer: "Bambu Lab X1 Carbon 0.6 nozzle",
    path: "/p/base/blue6.json",
  },
  // SpoolEase has no row for it.
  { name: "Stone", filamentId: "PB000001", printer: "X1C", path: "/p/base/stone.json" },
  { name: "Rock", filamentId: "", printer: "X1C", path: "/p/rock.json" },
];

function data(presets = PRESETS): CheckData {
  const csv = "PA000001,Acme PLA Red,190,230,PLA\r\nPA000002,Acme PLA Blue,190,230,PLA\r\n";
  const spools = [spool({ id: "3" }), spool({ id: "4", slicerFilament: "PA000001" })];
  return { sections: checkSync({ presets, csv, spools }), warnings: [], presets };
}

const ready = <T>(value: T): Resource<T> => ({ state: "ready", value, at: 1 });

async function loaded(value = data(), ctx: Ctx = ctxOf(CONSOLE, { check: ready(value) })) {
  const h = await Harness.start("check", checkLogic, ctx);
  await h.dispatch({ type: "app/loaded", resource: "check", result: ctx.resources.check });
  return h;
}

async function openSection(h: Harness<CheckModel>, value: CheckData, key: string) {
  await h.press("home");
  const index = sectionRows(value.sections).findIndex((r) => r.key === key);
  for (let i = 0; i < index; i++) await h.press("down");
  await h.press("enter");
  expect(h.model.focus).toBe("items");
}

const hintText = (h: Harness<CheckModel>) =>
  checkLogic.hints(h.model, h.ctx).map((x) => `${x.keys} ${x.label}`);

describe("presets without a spool", () => {
  it("are items with the preset's name, ID and printers", () => {
    const value = data();
    const section = value.sections.find((s) => s.key === "presetsNoSpool")!;
    expect(itemViews(section, value)).toMatchObject([
      {
        name: "Acme PLA Blue",
        code: "PA000002",
        printers: "X1C 0.4, 0.6",
        files: 2,
        preset: "/p/base/blue4.json",
        target: { kind: "preset", path: "/p/base/blue4.json" },
      },
    ]);
  });

  it("enter creates a spool from the preset: Add opens on its file", async () => {
    const value = data();
    const h = await loaded(value);
    await openSection(h, value, "presetsNoSpool");
    // enter is the action here, so s isn't offered beside it.
    expect(hintText(h)).toEqual([
      "↑↓ move",
      "enter create a spool",
      "esc sections",
      "f give 1 preset an ID",
      "r check again",
    ]);
    await h.press("enter");
    expect(h.of("app/switchTab")).toEqual([
      { type: "app/switchTab", tab: "add", focus: "preset:/p/base/blue4.json" },
    ]);
  });

  it("s does the same", async () => {
    const value = data();
    const h = await loaded(value);
    await openSection(h, value, "presetsNoSpool");
    await h.press("s");
    expect(h.of("app/switchTab")).toEqual([
      { type: "app/switchTab", tab: "add", focus: "preset:/p/base/blue4.json" },
    ]);
  });
});

describe("presets SpoolEase lacks", () => {
  it("keep enter for finding them in Add, and s creates a spool from the preset", async () => {
    const value = data();
    const h = await loaded(value);
    await openSection(h, value, "presetsOnly");
    expect(hintText(h)).toEqual([
      "↑↓ move",
      "enter find it in Add",
      "s create a spool",
      "esc sections",
      "f give 1 preset an ID",
      "r check again",
    ]);
    await h.press("s");
    expect(h.of("app/switchTab")).toEqual([
      { type: "app/switchTab", tab: "add", focus: "preset:/p/base/stone.json" },
    ]);
  });
});

describe("other sections", () => {
  it("ignore s on their items and on the sections", async () => {
    const value = data();
    const h = await loaded(value);
    for (const key of ["presetsNoId", "noCode"]) {
      await h.press("esc");
      await openSection(h, value, key);
      expect(hintText(h).some((x) => x.startsWith("s "))).toBe(false);
      await h.press("s");
    }
    await h.press("esc", "s");
    expect(h.of("app/switchTab")).toEqual([]);
    expect(h.model.page).toBe("report");
  });
});

describe("the palette", () => {
  it("offers it on an item that has it, as s does", async () => {
    const value = data();
    const h = await loaded(value);
    const titles = () => (checkLogic.commands?.(h.model, h.ctx) ?? []).map((c) => c.title);
    expect(titles()).not.toContain("Create spool from this preset");
    await openSection(h, value, "presetsNoSpool");
    const command = (checkLogic.commands?.(h.model, h.ctx) ?? []).find(
      (c) => c.title === "Create spool from this preset",
    );
    expect(command).toMatchObject({ keys: "s", detail: "Check" });
    // The shell delivers a tab its own messages unwrapped.
    await h.dispatch((command!.msg as Extract<AppMsg, { type: "tab" }>).msg);
    expect(h.of("app/switchTab")).toEqual([
      { type: "app/switchTab", tab: "add", focus: "preset:/p/base/blue4.json" },
    ]);
  });
});

describe("help", () => {
  it("names the key with the tab's keys, and the paragraph says what it does", async () => {
    const value = data();
    const h = await loaded(value);
    await openSection(h, value, "presetsOnly");
    const lines = helpLines(
      { tab: "check", title: "Check", hints: checkLogic.hints(h.model, h.ctx), typing: false },
      60,
    );
    expect(lines).toContainEqual(
      expect.objectContaining({ kind: "key", keys: "s", label: "create a spool" }),
    );
    const about = lines
      .filter((l) => l.kind === "text")
      .map((l) => (l as { text: string }).text)
      .join(" ");
    expect(about).toContain("Create spool from this preset");
  });
});

describe("presets the lane would refuse", () => {
  it("offer no action: a file outside filament/base/, or a comma in the name", () => {
    const presets: UserPreset[] = [
      {
        name: "Loose PLA",
        filamentId: "PA000002",
        printer: "X1C",
        path: "/c/user/default/filament/Loose PLA @X1C.json",
      },
      {
        name: "Silk, Gold",
        filamentId: "PB000001",
        printer: "X1C",
        path: "/c/user/default/filament/base/Silk, Gold @X1C.json",
      },
    ];
    const value = data(presets);
    const views = value.sections
      .filter((section) => section.key.startsWith("presets"))
      .flatMap((section) => itemViews(section, value));
    expect(views.map((v) => v.note)).toEqual([
      "No spool from this preset: its name has a comma, which SpoolEase's list can't hold",
      "No spool from this preset: its files are outside filament/base/, where a run keeps presets",
    ]);
    expect(views.map((v) => [v.name, v.preset, v.target?.kind])).toEqual([
      ["Silk, Gold", undefined, "add"],
      // The row is there, so enter has nothing else to do.
      ["Loose PLA", undefined, undefined],
    ]);
  });

  it("take the action from a base/ file whose printer the installed BambuStudio lists", () => {
    const X1C = "Bambu Lab X1 Carbon 0.4 nozzle";
    const H2D = "Bambu Lab H2D 0.4 nozzle";
    const file = (printer: string): UserPreset => ({
      name: "Acme PLA Blue",
      filamentId: "PA000002",
      printer,
      path: `/u/filament/base/Acme PLA Blue @${printer}.json`,
    });
    const viewOf = (presets: UserPreset[], knownPrinters?: string[]) => {
      const value = { ...data(presets), ...(knownPrinters ? { knownPrinters } : {}) };
      const section = value.sections.find((s) => s.key === "presetsNoSpool");
      return itemViews(section!, value)[0];
    };
    // H2D's file sorts first; BambuStudio here doesn't know H2D, so the run would stop on it.
    expect(viewOf([file(H2D), file(X1C)], [X1C])).toMatchObject({
      preset: `/u/filament/base/Acme PLA Blue @${X1C}.json`,
      target: { kind: "preset", path: `/u/filament/base/Acme PLA Blue @${X1C}.json` },
    });
    const unknown = viewOf([file(H2D)], [X1C]);
    expect(unknown?.preset).toBeUndefined();
    expect(unknown?.target).toBeNull();
    expect(unknown?.note).toBe(
      "No spool from this preset: the installed BambuStudio doesn't list its printers",
    );
    // Without the bundle's list, any base/ file will do: Add says why if the run can't.
    expect(viewOf([file(H2D), file(X1C)])?.preset).toBe(
      `/u/filament/base/Acme PLA Blue @${H2D}.json`,
    );
  });

  it("take the action from a file of the group that's in filament/base/", () => {
    const presets: UserPreset[] = [
      {
        name: "Acme PLA Blue",
        filamentId: "PA000002",
        printer: "A",
        path: "/u/filament/Acme PLA Blue @A.json",
      },
      {
        name: "Acme PLA Blue",
        filamentId: "PA000002",
        printer: "B",
        path: "/u/filament/base/Acme PLA Blue @B.json",
      },
    ];
    const value = data(presets);
    const section = value.sections.find((s) => s.key === "presetsNoSpool")!;
    expect(itemViews(section, value)[0]).toMatchObject({
      preset: "/u/filament/base/Acme PLA Blue @B.json",
      target: { kind: "preset", path: "/u/filament/base/Acme PLA Blue @B.json" },
    });
  });
});
