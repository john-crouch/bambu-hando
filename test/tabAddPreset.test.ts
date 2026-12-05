// ABOUTME: Tests the Add tab's "Create spool from this preset" lane: Check's preset:<file> deep link opens Weights on
// ABOUTME: the preset's profile, then Review and Run create its spool; Find's own ticks are left alone throughout.

import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SystemProfiles } from "../src/bambuProfiles.js";
import { buildPreset, presetJson } from "../src/bambuStudio.js";
import type { FilamentProfile } from "../src/models.js";
import { press } from "../src/tui/core/keys.js";
import type { Ctx } from "../src/tui/core/types.js";
import type { FormValues } from "../src/tui/core/values.js";
import { type AddModel, init, ticked } from "../src/tui/tabs/add/model.js";
import { presetPlanText } from "../src/tui/tabs/add/plan.js";
import { currentWeightItems, hints, pageBar, update } from "../src/tui/tabs/add/update.js";
import { statusSegments } from "../src/tui/tabs/add/View.js";
import { loadTuiSettings } from "../src/tuiSettings.js";
import {
  bambuConfigDir,
  baseFilamentDir,
  installBambuStudio,
  X1C_04,
  X1C_06,
} from "./bambuStudioSetup.js";
import {
  SPOOLS_CATALOG,
  type SpoolEaseServer,
  startSpoolEaseServer,
  TEST_SECURITY_KEY,
} from "./spooleaseServer.js";
import { ctx, Driver, fixtureCatalog } from "./tabAddHarness.js";

const tab = { update };

let home: string;
let server: SpoolEaseServer;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "bh-add-preset-"));
  await installBambuStudio(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
  server = await startSpoolEaseServer();
  server.spoolsCatalog = SPOOLS_CATALOG;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await server.close();
});

function profile(overrides: Partial<FilamentProfile> = {}): FilamentProfile {
  return {
    name: "Polymaker PETG Galaxy Teal",
    brand: "Polymaker",
    material: "PETG",
    colorName: "Galaxy Teal",
    colorRgba: "1ABC9CFF",
    nozzleTempMin: 230,
    nozzleTempMax: 250,
    density: 1.27,
    diameter: 1.75,
    slicerFilamentCode: "PT000001",
    filamentId: "PT000001",
    labelWeight: 0,
    coreWeight: 0,
    ...overrides,
  };
}

/** A preset bambu-hando keeps, as BambuStudio's Create filament leaves it. */
async function presetFile(of = profile()): Promise<string> {
  const system = await SystemProfiles.load(bambuConfigDir(home));
  const template = system.template(of.material, X1C_04);
  if (!template) throw new Error("no template");
  const preset = buildPreset(of, X1C_04, template, system.version);
  const dir = baseFilamentDir(home);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${String(preset.name)}.json`);
  await writeFile(path, presetJson(preset));
  return path;
}

function context(values: Partial<FormValues> = {}): Ctx {
  return ctx({
    values: {
      printerPreset: X1C_04,
      skipSpoolease: false,
      host: "127.0.0.1",
      port: String(server.port),
      securityKey: TEST_SECURITY_KEY,
      ...values,
    },
    resources: { catalog: { state: "ready", value: fixtureCatalog(), at: 0 } },
  });
}

function start(values: Partial<FormValues> = {}): Driver<AddModel> {
  const c = context(values);
  const [model, cmds] = init(c, { query: "" });
  return new Driver(tab, model, c, cmds);
}

const link = (path: string) =>
  ({ type: "app/switchTab", tab: "add", focus: `preset:${path}` }) as const;

const names = (d: Driver<AddModel>) => ticked(d.model, d.context).map((e) => e.profile.name);

describe("a spool from a preset", () => {
  it("opens Weights on the preset's profile alone, then Review, then creates its spool", async () => {
    const path = await presetFile();
    const before = await readFile(path);
    // Other rows, a Bambu Lab one too, must come through the run exactly as they were.
    const csv = [
      "PA000009,Acme PLA Other,200,220,PLA",
      "PT000001,Polymaker PETG Galaxy Teal,230,250,PETG",
      "GFL99,Generic PLA,190,240,PLA",
    ].join("\r\n");
    server.customFilaments = csv;
    const d = start();
    // Something ticked in Find beforehand stays ticked there, out of this run.
    d.key(press("/"), press("punkfil"), press("a", { ctrl: true }), press("esc"));
    const findTicks = d.model.selected;
    expect(findTicks.size).toBeGreaterThan(0);

    d.msg(link(path));
    expect(d.model.page).toBe("weights");
    await d.settle();
    expect(names(d)).toEqual(["Polymaker PETG Galaxy Teal"]);
    expect(d.model.weights.profiles[0]).toMatchObject({
      filamentId: "PT000001",
      brand: "Polymaker",
      material: "PETG",
      colorName: "Galaxy Teal",
      colorRgba: "1ABC9CFF",
      nozzleTempMin: 230,
      nozzleTempMax: 250,
    });
    expect(d.model.weights.prompts.map((g) => g.brand)).toEqual(["Polymaker"]);
    expect(currentWeightItems(d.model).at(-2)?.label).toBe("As listed in the BambuStudio preset");

    d.key(press("home"), press("enter"));
    expect(d.model.page).toBe("review");
    await d.settle();
    expect(d.model.review.plans).toEqual([
      {
        presets: 1,
        existingPresets: 1,
        nozzleRange: { low: 230, high: 250 },
        filament: { state: "same", listed: "", becomes: "" },
        spool: "create",
      },
    ]);

    d.key(press("a"));
    await d.settle();
    expect(d.model.run?.state).toBe("done");
    expect(server.spools).toHaveLength(1);
    expect(server.spools[0]).toMatchObject({
      slicer_filament: "PT000001",
      color_name: "Galaxy Teal",
    });
    expect(await readFile(path)).toEqual(before);
    expect(server.customFilaments).toBe(csv);
    expect(d.sent).toContainEqual(
      expect.objectContaining({
        type: "app/runFinished",
        summary: expect.objectContaining({ ok: true }),
      }),
    );
    // The run was the preset's: Find's ticks are still there for the next one.
    expect(d.model.preset).toBeNull();
    expect(d.model.selected).toEqual(findTicks);
    expect(
      statusSegments(d.model, d.context)
        .map((x) => x.text)
        .join(""),
    ).toContain("Find's ticks are kept");
  });

  it("goes straight to Review when SpoolEase settles the brand's weight", async () => {
    const path = await presetFile(
      profile({
        name: "RatRig PETG Teal",
        brand: "RatRig",
        colorName: "Teal",
        filamentId: "PT000002",
      }),
    );
    const d = start();
    d.msg(link(path));
    await d.settle();
    expect(d.model.page).toBe("review");
    expect(pageBar(d.model, d.context)[1]?.state).toBe("disabled");
    expect(d.model.review.profiles.map((p) => [p.name, p.coreWeight])).toEqual([
      ["RatRig PETG Teal", 220],
    ]);
  });

  it("drops the preset going back to Find, where the earlier ticks are untouched", async () => {
    const path = await presetFile();
    const d = start();
    d.key(press("/"), press("punkfil"), press("a", { ctrl: true }), press("esc"));
    const findTicks = names(d);
    d.msg(link(path));
    await d.settle();
    expect(d.model.page).toBe("weights");
    d.key(press("esc"));
    expect(d.model.page).toBe("find");
    expect(d.model.preset).toBeNull();
    expect(names(d)).toEqual(findTicks);
  });

  it("says why on Find when the preset can't make a spool", async () => {
    const d = start();
    d.msg(link(join(home, "gone.json")));
    await d.settle();
    expect(d.model.page).toBe("find");
    expect(d.model.preset).toBeNull();
    expect(d.model.notice).toMatch(/Couldn't read BambuStudio preset .*gone\.json/);
  });

  it("offers no preset editing on Review: the run keeps every preset, so there's none it writes", async () => {
    const path = await presetFile();
    const d = start();
    d.msg(link(path));
    await d.settle();
    d.key(press("home"), press("enter"));
    await d.settle();
    expect(d.model.page).toBe("review");
    const keys = hints(d.model, d.context).map((x) => x.keys);
    expect(keys).not.toContain("e");
    expect(keys).toContain("a");
    // Nor does e do anything there: no preset to open, nothing to say.
    const before = d.model;
    d.key(press("e"));
    expect(d.model).toEqual(before);
    await d.settle();
    expect(d.model.review.editing).toBeFalsy();
    expect(d.model.review.error).toBeFalsy();
    expect(d.model.notice).toBeFalsy();
  });

  it("leaves Find's preset edits for the same filament alone, and takes none of them", async () => {
    const path = await presetFile();
    const d = start();
    const edits = new Map([["filament_notes", { every: "tuned in Find's review" }]]);
    d.msg({ type: "add/planEdits", filamentId: "PT000001", edits });
    d.msg(link(path));
    await d.settle();
    d.key(press("home"), press("enter"));
    await d.settle();
    expect(d.model.page).toBe("review");
    d.key(press("a"));
    await d.settle();
    expect(d.model.run?.state).toBe("done");
    expect(server.spools).toHaveLength(1);
    expect(d.model.planEdits.get("PT000001")).toEqual(edits);
  });

  it("keeps the preset with overwrite on in Settings: the run never replaces it", async () => {
    const path = await presetFile();
    const before = await readFile(path);
    const d = start({ overwritePresets: true });
    d.msg(link(path));
    await d.settle();
    d.key(press("home"), press("enter"));
    await d.settle();
    expect(d.model.review.plans?.[0]).toMatchObject({ presets: 1, existingPresets: 1 });
    expect(presetPlanText(d.model.review.plans![0]!, false).tone).toBe("same");
    d.key(press("a"));
    await d.settle();
    expect(d.model.run?.state).toBe("done");
    expect(d.model.run?.results[0]?.bambuStatus).toBe("skipped");
    expect(await readFile(path)).toEqual(before);
  });

  it("runs for the preset's own printers only: no preset for another printer in Settings, none remembered", async () => {
    const path = await presetFile();
    const d = start({ printerPreset: `${X1C_04}, ${X1C_06}` });
    d.msg(link(path));
    await d.settle();
    d.key(press("home"), press("enter"));
    await d.settle();
    expect(d.model.review.plans?.[0]).toMatchObject({ presets: 1, existingPresets: 1 });
    d.key(press("a"));
    await d.settle();
    expect(d.model.run?.state).toBe("done");
    expect(server.spools).toHaveLength(1);
    expect(await readdir(baseFilamentDir(home))).toEqual([basename(path)]);
    // The printers a run remembers are Settings' choice for the next one, not the preset's.
    expect((await loadTuiSettings()).printers).toEqual([]);
  });

  it("runs for the printer BambuStudio knows when a sibling names one it doesn't, and creates the spool", async () => {
    const path = await presetFile();
    const h2d = join(
      baseFilamentDir(home),
      "Polymaker PETG Galaxy Teal @Bambu Lab H2D 0.4 nozzle.json",
    );
    const sibling = JSON.parse(await readFile(path, "utf-8"));
    await writeFile(
      h2d,
      presetJson({ ...sibling, name: "Polymaker PETG Galaxy Teal @Bambu Lab H2D 0.4 nozzle" }),
    );
    const before = await readFile(h2d);
    const d = start();
    d.msg(link(path));
    await d.settle();
    expect(d.model.preset?.printers).toEqual([X1C_04]);
    d.key(press("home"), press("enter"));
    await d.settle();
    d.key(press("a"));
    await d.settle();
    expect(d.model.run?.state).toBe("done");
    expect(server.spools).toHaveLength(1);
    expect(await readFile(h2d)).toEqual(before);
    expect((await readdir(baseFilamentDir(home))).sort()).toEqual(
      [basename(h2d), basename(path)].sort(),
    );
  });

  it.each([
    [{ skipSpoolease: true }, /SpoolEase is skipped/],
    [{ host: "" }, /SpoolEase needs a host/],
  ])(
    "goes back to Find saying why when there's no console for the spool (%o)",
    async (values, why) => {
      const path = await presetFile();
      const d = start(values);
      d.msg(link(path));
      await d.settle();
      expect(d.model.page).toBe("find");
      expect(d.model.preset).toBeNull();
      expect(d.model.notice).toMatch(why);
      expect(d.model.notice).not.toMatch(/Create spools is off/);
    },
  );

  it("says so when spools aren't created, and reviews the custom filament alone", async () => {
    const path = await presetFile();
    const d = start({ createSpools: false });
    d.msg(link(path));
    await d.settle();
    expect(d.model.page).toBe("review");
    expect(d.model.notice).toMatch(/Create spools is off/);
  });

  it("waits for a run in progress instead of starting another", async () => {
    const path = await presetFile();
    const d = start();
    d.key(press("/"), press("punkfil"), press("a", { ctrl: true }), press("esc"), press("right"));
    await d.settle();
    d.key(press("a"));
    expect(d.model.run?.state).toBe("running");
    d.msg(link(path));
    expect(d.model.preset).toBeNull();
    expect(d.model.notice).toMatch(/run/);
    await d.settle();
  });
});
