// ABOUTME: Reads a BambuStudio user preset back into the FilamentProfile it describes, so a spool can be made from it.
// ABOUTME: Refuses presets a run would duplicate (outside filament/base/) or whose name SpoolEase's CSV can't hold.

import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import { SystemProfiles } from "./bambuProfiles.js";
import { presetPath } from "./bambuStudio.js";
import { normalizeRgba } from "./colors.js";
import { errorMessage } from "./errors.js";
import type { FilamentProfile } from "./models.js";
import { bambuConfigDir } from "./paths.js";
import { nozzleRange, type Preset } from "./presetEdit.js";
import { checkedSettings, type PresetSettings } from "./presetSettings.js";
import { presetIdentity, presetText, readUserPresets } from "./syncCheck.js";

/** A preset's value: its first entry when it's a list (per extruder variant), else itself; "" when absent. */
const first = presetText;

function number(value: unknown): number | undefined {
  const text = first(value);
  const n = Number(text);
  return text !== "" && Number.isFinite(n) ? n : undefined;
}

/** C0 and C1 control characters and bidi overrides: none belongs in a filament's name. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const UNSAFE_NAME = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

/** Whether a name starts with a word, ignoring case: "Acme PLA Red" starts with "acme". */
function startsWithWord(name: string, word: string): boolean {
  return (
    word !== "" &&
    name.toLowerCase().startsWith(word.toLowerCase()) &&
    (name.length === word.length || name[word.length] === " ")
  );
}

/**
 * The color name: what follows the brand and then the material in the filament's name, as SpoolmanDB names them
 * ("<brand> [material] <product>"); the whole name when it starts with neither.
 */
function colorNameOf(name: string, brand: string, material: string): string {
  let rest = name;
  if (startsWithWord(rest, brand)) rest = rest.slice(brand.length).trim();
  if (startsWithWord(rest, material)) rest = rest.slice(material.length).trim();
  return rest || name;
}

/** What the preset sets for printing, as a source's settings: kept presets stay as they are; new ones match them. */
function settingsOf(preset: Preset): PresetSettings {
  const settings: PresetSettings = {};
  const printTemp = number(preset.nozzle_temperature);
  const bedTemp = number(preset.hot_plate_temp) ?? number(preset.textured_plate_temp);
  const flowRatio = number(preset.filament_flow_ratio);
  const maxVolumetricSpeed = number(preset.filament_max_volumetric_speed);
  const k = number(preset.pressure_advance);
  if (printTemp !== undefined) settings.printTemp = printTemp;
  if (bedTemp !== undefined) settings.bedTemp = bedTemp;
  if (flowRatio !== undefined) settings.flowRatio = flowRatio;
  if (maxVolumetricSpeed !== undefined) settings.maxVolumetricSpeed = maxVolumetricSpeed;
  if (k !== undefined)
    settings.pressureAdvance = { k, enabled: first(preset.enable_pressure_advance) === "1" };
  return checkedSettings(settings);
}

/**
 * The profile a user preset describes: its name without " @<printer>" (else the file's), filament ID, vendor,
 * material, color, nozzle range, density, diameter and print settings. A preset holds no spool weights, so both
 * are 0 (unknown); density and diameter fall back to the JSON source's defaults. Throws when SpoolEase's custom
 * filament row couldn't be made from it.
 */
export function profileFromPreset(preset: Preset, path: string): FilamentProfile {
  if (typeof preset.inherits === "string" && preset.inherits)
    throw new Error(`it inherits ${preset.inherits}, so its filament ID is the system preset's`);
  const { name, filamentId } = presetIdentity(preset, basename(path).replace(/\.json$/i, ""));
  if (!filamentId) throw new Error("it has no filament ID: give it one first (f)");
  // SpoolEase splits each custom filament row on every comma (view_model.rs).
  if (name.includes(","))
    throw new Error("its name has a comma, which SpoolEase's list can't hold");
  // The name goes into that list and onto screens as it is: a line break would start a row of its own.
  if (UNSAFE_NAME.test(name))
    throw new Error("its name has a control character, which SpoolEase's list can't hold");
  const material = first(preset.filament_type);
  if (!material) throw new Error("it has no material (filament_type)");
  const range = nozzleRange(preset);
  if (!range) throw new Error("it has no nozzle temperature range");
  const brand = first(preset.filament_vendor);
  const color = first(preset.default_filament_colour) || first(preset.filament_colour);
  const colorName = colorNameOf(name, brand, material);
  return {
    name,
    brand,
    material,
    colorName,
    // Without a color, the name's ("Red") as the JSON source does, else gray.
    colorRgba: normalizeRgba(colorName, color || null),
    nozzleTempMin: range.low,
    nozzleTempMax: range.high,
    density: number(preset.filament_density) ?? 1.24,
    diameter: number(preset.filament_diameter) ?? 1.75,
    slicerFilamentCode: filamentId,
    filamentId,
    labelWeight: 0,
    coreWeight: 0,
    settings: settingsOf(preset),
  };
}

/**
 * Reads a preset file of the preset folder into its profile and printer. Only a preset where a run keeps it
 * (filament/base/, named after its filament and printer) is taken: elsewhere a run would write a second preset of
 * the same name beside it. printers: every printer the filament has such a preset for, this one first, so a run
 * for exactly those keeps them all and writes none.
 */
export async function readPresetProfile(
  path: string,
  presetFolder: string,
): Promise<{ profile: FilamentProfile; printer: string; printers: string[] }> {
  let preset: unknown;
  try {
    preset = JSON.parse(await readFile(path, "utf-8"));
  } catch (err) {
    throw new Error(`Couldn't read BambuStudio preset ${path}: ${errorMessage(err)}`);
  }
  if (typeof preset !== "object" || preset === null || Array.isArray(preset))
    throw new Error(`Couldn't read BambuStudio preset ${path}: not a preset`);
  const fileName = basename(path).replace(/\.json$/i, "");
  let profile: FilamentProfile;
  try {
    profile = profileFromPreset(preset as Preset, path);
  } catch (err) {
    throw new Error(`${fileName} can't make a spool: ${errorMessage(err)}`);
  }
  const { printer } = presetIdentity(preset as Preset, fileName);
  if (!printer || presetPath(profile, presetFolder, printer) !== path)
    throw new Error(
      `${fileName} isn't in ${presetFolder}/filament/base/ under its own name, where a run keeps it: a run would write a second preset of the same name`,
    );
  const { presets } = await readUserPresets(presetFolder);
  // A sibling for a printer the installed bundle doesn't list (kept from a newer BambuStudio, a printer since
  // removed) would stop the whole run before the spool; the read preset's own printer stays, so a run for it
  // says plainly that BambuStudio doesn't know it.
  const known = new Set(
    await SystemProfiles.load(bambuConfigDir()).then(
      (system) => system.printers(),
      () => [] as string[],
    ),
  );
  const others = presets
    .filter(
      (p) =>
        p.filamentId === profile.filamentId &&
        p.printer !== printer &&
        known.has(p.printer) &&
        presetPath(profile, presetFolder, p.printer) === p.path,
    )
    .map((p) => p.printer);
  return { profile, printer, printers: [printer, ...new Set(others)] };
}
