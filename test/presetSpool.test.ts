// ABOUTME: Tests creating a spool from a BambuStudio preset no spool uses: the check that lists such presets
// ABOUTME: headless, and the preset's profile through runSync against the SpoolEase stand-in.

import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SystemProfiles } from "../src/bambuProfiles.js";
import { buildPreset, presetJson } from "../src/bambuStudio.js";
import { main } from "../src/cli.js";
import type { FilamentProfile } from "../src/models.js";
import { readPresetProfile } from "../src/presetProfile.js";
import { runSync } from "../src/sync.js";
import {
  bambuConfigDir,
  baseFilamentDir,
  installBambuStudio,
  X1C_04,
  X1C_06,
} from "./bambuStudioSetup.js";
import { SOURCE_FIXTURE } from "./parity.js";
import {
  type SpoolEaseServer,
  startSpoolEaseServer,
  TEST_SECURITY_KEY,
} from "./spooleaseServer.js";

async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, { stdout: (s) => (stdout += s), stderr: (s) => (stderr += s) });
  return { code, stdout, stderr };
}

let server: SpoolEaseServer;
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "bambu-hando-home-"));
  vi.stubEnv("HOME", home);
  await installBambuStudio(home, { presetFolder: "1234567890" });
  vi.stubEnv("SPOOLEASE_HOST", undefined);
  vi.stubEnv("SPOOLEASE_SECURITY_KEY", undefined);
  server = await startSpoolEaseServer();
});

afterEach(async () => {
  await server.close();
});

const spooleaseArgs = (): string[] => [
  "--spoolease-host",
  "127.0.0.1",
  "--spoolease-port",
  String(server.port),
  "--spoolease-security-key",
  TEST_SECURITY_KEY,
];

describe("bambu-hando check", () => {
  // A sync without spools leaves presets and custom filaments that line up, and no spool of any.
  async function syncedWithoutSpools(): Promise<void> {
    const { code } = await run(["--source", SOURCE_FIXTURE, "--skip-spools", ...spooleaseArgs()]);
    expect(code).toBe(0);
  }

  it("lists presets no spool uses as notes, once per filament, and exits 0", async () => {
    await syncedWithoutSpools();
    server.spools.push({
      id: "1",
      brand: "Acme",
      material_type: "PLA",
      color_name: "Red",
      slicer_filament: (server.customFilaments ?? "").split(/\r?\n/)[0]?.split(",")[0] ?? "",
    });

    const { code, stdout } = await run(["check", ...spooleaseArgs()]);

    expect(code).toBe(0);
    expect(stdout).toContain("! BambuStudio presets without a spool:");
    expect(stdout).toContain("fine for filaments you don't own");
    expect(stdout).toContain("✓ BambuStudio presets SpoolEase doesn't know: none");
    const listed = stdout.split("\n").filter((line) => line.startsWith("    "));
    // One line per filament, every printer's preset on it.
    expect(new Set(listed).size).toBe(listed.length);
  });

  it("puts them in the JSON report under presets_no_spool", async () => {
    await syncedWithoutSpools();

    const { code, stdout } = await run(["check", "--json", ...spooleaseArgs()]);

    expect(code).toBe(0);
    const report = JSON.parse(stdout);
    const section = report.sections.find((s: { key: string }) => s.key === "presets_no_spool");
    expect(section).toMatchObject({ title: "BambuStudio presets without a spool", problem: false });
    expect(section.items.length).toBeGreaterThan(0);
    expect(report.summary).toEqual({ problems: 0, notes: section.items.length });
  });
});

describe("a spool from a preset", () => {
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
  };

  /** The filament's presets for both printers, one tuned in BambuStudio afterwards. */
  async function presets(printers = [X1C_04, X1C_06]): Promise<string[]> {
    const system = await SystemProfiles.load(bambuConfigDir(home));
    const dir = baseFilamentDir(home, "1234567890");
    await mkdir(dir, { recursive: true });
    const paths: string[] = [];
    for (const printer of printers) {
      const template = system.template("PLA", printer);
      if (!template) throw new Error("no template");
      const preset = buildPreset(PROFILE, printer, template, system.version);
      if (printer === X1C_04) {
        preset.nozzle_temperature_range_low = ["205"];
        preset.filament_notes = "tuned in BambuStudio";
      }
      const path = join(dir, `${String(preset.name)}.json`);
      await writeFile(path, presetJson(preset));
      paths.push(path);
    }
    return paths;
  }

  it("writes SpoolEase's row and one spool, and leaves every preset file as it was", async () => {
    const paths = await presets();
    const dir = baseFilamentDir(home, "1234567890");
    const before = await Promise.all(paths.map((p) => readFile(p)));
    // Another filament's row and a Bambu Lab one stay exactly as they are.
    const others = "PB000002,Acme PETG Blue,230,250,PETG\r\nGFL99,Generic PLA,190,240,PLA";
    server.customFilaments = others;
    const { profile, printers } = await readPresetProfile(paths[0]!, "1234567890");
    expect(printers).toEqual([X1C_04, X1C_06]);

    const { results } = await runSync({
      profiles: [profile],
      presetFolder: "1234567890",
      printers,
      dryRun: false,
      spoolease: {
        host: "127.0.0.1",
        port: server.port,
        https: false,
        securityKey: TEST_SECURITY_KEY,
      },
      createSpools: true,
    });

    expect(results).toEqual([
      expect.objectContaining({
        filamentId: "PA000001",
        bambuStatus: "skipped",
        spooleaseStatus: "written",
        spoolId: expect.any(String),
      }),
    ]);
    // The row's range is the kept preset's, tuned or not.
    expect(server.customFilaments).toBe(`${others}\r\nPA000001,Acme PLA Matte Red,205,225,PLA`);
    expect(server.spools).toHaveLength(1);
    expect(server.spools[0]).toMatchObject({
      brand: "Acme",
      material_type: "PLA",
      color_name: "Matte Red",
      slicer_filament: "PA000001",
    });
    const after = await Promise.all(paths.map((p) => readFile(p)));
    expect(after).toEqual(before);
    expect((await readdir(dir)).sort()).toEqual(paths.map((p) => p.slice(dir.length + 1)).sort());
  });

  it("runs for the preset's own printers: a Settings printer without one gets no new preset", async () => {
    const [path] = await presets([X1C_04]);
    const dir = baseFilamentDir(home, "1234567890");
    const before = await readFile(path!);
    // Settings would say X1C 0.4 and 0.6; the preset's printers are what the run gets.
    const settings = [X1C_04, X1C_06];
    const { profile, printers } = await readPresetProfile(path!, "1234567890");
    expect(printers).toEqual([X1C_04]);
    expect(settings).toContain(X1C_06);

    const { results } = await runSync({
      profiles: [profile],
      presetFolder: "1234567890",
      printers,
      dryRun: false,
      spoolease: {
        host: "127.0.0.1",
        port: server.port,
        https: false,
        securityKey: TEST_SECURITY_KEY,
      },
      createSpools: true,
    });

    expect(results[0]).toMatchObject({ bambuStatus: "skipped", spooleaseStatus: "written" });
    expect(server.spools).toHaveLength(1);
    expect(await readdir(dir)).toEqual([basename(path!)]);
    expect(await readFile(path!)).toEqual(before);
  });
});
