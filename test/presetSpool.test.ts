// ABOUTME: Tests creating a spool from a BambuStudio preset no spool uses: the check that lists such presets
// ABOUTME: headless, and the preset's profile through runSync against the SpoolEase stand-in.

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { main } from "../src/cli.js";
import { installBambuStudio } from "./bambuStudioSetup.js";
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
