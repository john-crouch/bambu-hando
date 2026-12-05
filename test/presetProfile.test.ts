// ABOUTME: Tests reading a BambuStudio user preset back into the FilamentProfile it describes: identity, color,
// ABOUTME: range and print settings, and refusing presets a run would duplicate or SpoolEase couldn't hold.

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";
import { SystemProfiles } from "../src/bambuProfiles.js";
import { buildPreset, presetJson, presetPath } from "../src/bambuStudio.js";
import type { FilamentProfile } from "../src/models.js";
import { profileFromPreset, readPresetProfile } from "../src/presetProfile.js";
import { readUserPresets } from "../src/syncCheck.js";
import {
  bambuConfigDir,
  baseFilamentDir,
  installBambuStudio,
  X1C_04,
  X1C_06,
} from "./bambuStudioSetup.js";

const PROFILE: FilamentProfile = {
  name: "Acme PLA Matte Red",
  brand: "Acme",
  material: "PLA",
  colorName: "Matte Red",
  colorRgba: "C0392BFF",
  nozzleTempMin: 195,
  nozzleTempMax: 225,
  density: 1.26,
  diameter: 1.75,
  slicerFilamentCode: "PA000001",
  filamentId: "PA000001",
  labelWeight: 0,
  coreWeight: 0,
  settings: { printTemp: 215, bedTemp: 60, flowRatio: 0.97, maxVolumetricSpeed: 18 },
};

let home: string;
let system: SystemProfiles;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "bambu-hando-home-"));
  vi.stubEnv("HOME", home);
  await installBambuStudio(home);
  system = await SystemProfiles.load(bambuConfigDir(home));
});

function built(profile = PROFILE): Record<string, unknown> {
  const template = system.template(profile.material, X1C_04);
  if (!template) throw new Error("no template");
  return buildPreset(profile, X1C_04, template, system.version);
}

async function written(preset: Record<string, unknown>, dir = baseFilamentDir(home)) {
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${String(preset.name)}.json`);
  await writeFile(path, presetJson(preset));
  return path;
}

describe("profileFromPreset", () => {
  it("gives back the profile bambu-hando built the preset from", () => {
    // A preset holds no spool weights: unknown, as SpoolEase takes 0, as PROFILE has them.
    expect(profileFromPreset(built(), "")).toEqual(PROFILE);
  });

  it("names the color by what follows the brand and material", () => {
    const named = (name: string, brand: string, material: string) =>
      profileFromPreset(
        {
          ...built(),
          name: `${name} @${X1C_04}`,
          filament_vendor: [brand],
          filament_type: [material],
        },
        "",
      ).colorName;
    expect(named("Acme PLA Matte Red", "Acme", "PLA")).toBe("Matte Red");
    expect(named("Polymaker PolyLite PLA Galaxy Black", "Polymaker", "PLA")).toBe(
      "PolyLite PLA Galaxy Black",
    );
    expect(named("Mystery", "Acme", "PLA")).toBe("Mystery");
  });

  it("falls back to the file name and the JSON source's defaults for what a preset leaves out", () => {
    const preset = built();
    for (const key of ["name", "filament_density", "filament_diameter", "default_filament_colour"])
      delete preset[key];
    const profile = profileFromPreset(preset, `/x/Acme PLA Matte Red @${X1C_04}.json`);
    expect(profile).toMatchObject({
      name: "Acme PLA Matte Red",
      density: 1.24,
      diameter: 1.75,
      colorRgba: "808080FF",
    });
  });

  it("takes the color from the color name when the preset has no color", () => {
    const preset: Record<string, unknown> = { ...built(), name: `Acme PLA Red @${X1C_04}` };
    delete preset.default_filament_colour;
    expect(profileFromPreset(preset, "").colorRgba).toBe("FF0000FF");
  });

  it("turns pressure advance on only where the preset has it on", () => {
    const preset = { ...built(), enable_pressure_advance: ["1"], pressure_advance: ["0.032"] };
    expect(profileFromPreset(preset, "").settings?.pressureAdvance).toEqual({
      k: 0.032,
      enabled: true,
    });
  });

  it("refuses a preset without what SpoolEase's row needs", () => {
    const without = (key: string, value?: unknown) => {
      const preset = built();
      if (value === undefined) delete preset[key];
      else preset[key] = value;
      return () => profileFromPreset(preset, "");
    };
    expect(without("filament_id")).toThrow(/no filament ID/);
    expect(without("filament_id", "null")).toThrow(/no filament ID/);
    expect(without("filament_type")).toThrow(/no material/);
    expect(without("nozzle_temperature_range_low")).toThrow(/no nozzle temperature range/);
    expect(without("name", `Silk, Gold @${X1C_04}`)).toThrow(/comma/);
    // The name goes into SpoolEase's list as it is: a line break would start a row of its own.
    for (const name of [
      "Acme\nPLA",
      "Acme\rPLA",
      "Acme\u0000PLA",
      "Acme\u001b[2JPLA",
      "Acme\u0085PLA",
      "Acme\u202ePLA",
    ])
      expect(without("name", `${name} @${X1C_04}`)).toThrow(/control character/);
    expect(without("inherits", "Generic PLA @BBL X1C")).toThrow(/inherits/);
  });
});

describe("readPresetProfile", () => {
  it("reads a preset bambu-hando keeps, and the printer it's for", async () => {
    const path = await written(built());
    expect(path).toBe(presetPath(PROFILE, "default", X1C_04));
    const read = await readPresetProfile(path, "default");
    expect(read.printer).toBe(X1C_04);
    expect(read.profile.filamentId).toBe("PA000001");
  });

  it("names every printer the filament has a kept preset for, the read one first", async () => {
    const six = await written({ ...built(), name: `Acme PLA Matte Red @${X1C_06}` });
    await written(built());
    // Same ID, another name: a run for this profile would never keep it.
    await written({ ...built(), name: `Acme PLA Other @${X1C_06}` });
    const read = await readPresetProfile(six, "default");
    expect(read.printer).toBe(X1C_06);
    expect(read.printers).toEqual([X1C_06, X1C_04]);
  });

  it("leaves out a sibling for a printer the installed BambuStudio doesn't list, never the read one", async () => {
    const path = await written(built());
    await written({ ...built(), name: "Acme PLA Matte Red @Bambu Lab Z9 0.4 nozzle" });
    expect((await readPresetProfile(path, "default")).printers).toEqual([X1C_04]);
    const z9 = await written({ ...built(), name: "Acme PLA Matte Red @Bambu Lab Z9 0.8 nozzle" });
    // The read preset's own printer stays, so the run says plainly that BambuStudio doesn't know it.
    expect((await readPresetProfile(z9, "default")).printers).toEqual([
      "Bambu Lab Z9 0.8 nozzle",
      X1C_04,
    ]);
  });

  it("reads a list-form filament ID as Check does, so both see the same filament", async () => {
    const four = await written({ ...built(), filament_id: ["PA000001"] });
    await written({ ...built(), name: `Acme PLA Matte Red @${X1C_06}`, filament_id: ["PA000001"] });
    const { presets } = await readUserPresets("default");
    expect(presets.map((p) => [p.printer, p.filamentId])).toEqual([
      [X1C_04, "PA000001"],
      [X1C_06, "PA000001"],
    ]);
    const read = await readPresetProfile(four, "default");
    expect(read.profile.filamentId).toBe("PA000001");
    expect(read.printers).toEqual([X1C_04, X1C_06]);
  });

  it("refuses a preset outside filament/base/: a run would write a second one of its name", async () => {
    const path = await written(built(), join(baseFilamentDir(home), ".."));
    await expect(readPresetProfile(path, "default")).rejects.toThrow(/filament\/base/);
  });

  it("says so when the file can't be read", async () => {
    await expect(readPresetProfile(join(home, "missing.json"), "default")).rejects.toThrow(
      /Couldn't read/,
    );
  });
});
