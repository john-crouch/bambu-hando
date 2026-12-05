// ABOUTME: Render tests for Add's Weights page in "Create spool from this preset": reading the preset, then its
// ABOUTME: brand's empty spool weights, at 80x24 and 120x36, every line within the terminal.

import { stripVTControlCharacters } from "node:util";
import { ThemeProvider } from "@inkjs/ui";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";

import { parseSpoolWeightList } from "../src/spoolWeights.js";
import type { Ctx } from "../src/tui/core/types.js";
import { addTab } from "../src/tui/tabs/add/index.js";
import type { AddModel } from "../src/tui/tabs/add/model.js";
import { textWidth, theme } from "../src/tui/ui/index.js";
import { ctx as baseCtx, profile } from "./tabAddHarness.js";

const SPOOLS = {
  skipSpoolease: false,
  host: "10.0.0.5",
  securityKey: "SECRET",
  createSpools: true,
};
const PATH = "/home/me/.config/BambuStudio/user/default/filament/base/Acme PLA Teal @X1C.json";

function sized(columns: number, rows: number): Ctx {
  return {
    ...baseCtx({ values: SPOOLS }),
    columns,
    rows,
    bodyColumns: columns,
    bodyRows: rows - 2,
  };
}

function screen(model: AddModel, c: Ctx): string[] {
  const out = renderToString(
    <ThemeProvider theme={theme}>
      <addTab.View model={model} ctx={c} />
    </ThemeProvider>,
    { columns: c.columns },
  );
  return stripVTControlCharacters(out).split("\n");
}

function fits(lines: string[], c: Ctx): void {
  expect(lines.length).toBeLessThanOrEqual(c.bodyRows);
  for (const line of lines) expect(textWidth(line)).toBeLessThanOrEqual(c.columns);
}

/** The lane as Check's deep link opens it, before its file is read. */
function opened(c: Ctx): AddModel {
  const [model] = addTab.init(c, { query: "" });
  return addTab.update(model, { type: "app/switchTab", tab: "add", focus: `preset:${PATH}` }, c)[0];
}

describe.each([
  [80, 24],
  [120, 36],
])("Create spool from this preset at %ix%i", (columns, rows) => {
  it("says it's reading the preset, then asks for its brand's empty spool weight", () => {
    const c = sized(columns, rows);
    const reading = opened(c);
    const busy = screen(reading, c);
    fits(busy, c);
    expect(busy.join("\n")).toContain("Reading the BambuStudio preset…");

    const read = addTab.update(
      reading,
      {
        type: "add/presetRead",
        path: PATH,
        profile: profile({
          colorName: "Teal",
          labelWeight: 0,
          coreWeight: 0,
          filamentId: "PT000001",
        }),
      },
      c,
    )[0];
    expect(screen(read, c).join("\n")).toContain("Reading spool weights from SpoolEase…");
    const asked = addTab.update(
      read,
      {
        type: "add/weightsRead",
        signature: read.weights.signature,
        entries: parseSpoolWeightList("Acme - Plastic - 220g,220,Acme - Cardboard - 140g,140"),
        warnings: [],
        spooled: [],
        remembered: {},
      },
      c,
    )[0];
    const lines = screen(asked, c);
    fits(lines, c);
    const text = lines.join("\n");
    expect(text).toContain("Acme PLA Teal");
    expect(text).toContain("As listed in the BambuStudio preset");
    expect(text).toContain("Unspecified");
    // The run takes the preset alone: the bottom line says so, not that Find's ticks go.
    expect(lines.at(-1)).toContain("A spool from a BambuStudio preset  Acme PLA Teal");
    expect(text).not.toContain("ticked");
  });

  it("reviews the preset's own printer with its presets kept, whatever Settings says", () => {
    const c = {
      ...sized(columns, rows),
      values: {
        ...sized(columns, rows).values,
        printerPreset: "Bambu Lab X1 Carbon 0.4 nozzle, Bambu Lab X1 Carbon 0.6 nozzle",
        overwritePresets: true,
      },
    };
    const reading = opened(c);
    const read = addTab.update(
      reading,
      {
        type: "add/presetRead",
        path: PATH,
        profile: profile({
          colorName: "Teal",
          labelWeight: 0,
          coreWeight: 0,
          filamentId: "PT000001",
        }),
        printers: ["Bambu Lab X1 Carbon 0.4 nozzle"],
      },
      c,
    )[0];
    // One row for the brand: no question, straight on to Review.
    const reviewed = addTab.update(
      read,
      {
        type: "add/weightsRead",
        signature: read.weights.signature,
        entries: parseSpoolWeightList("Acme - Plastic - 220g,220"),
        warnings: [],
        spooled: [],
        remembered: {},
      },
      c,
    )[0];
    expect(reviewed.page).toBe("review");
    const lines = screen(reviewed, c);
    fits(lines, c);
    const text = lines.join("\n");
    expect(text).toContain("existing kept");
    expect(text).not.toContain("replaced");
    expect(lines.find((line) => line.includes("Printers"))).toMatch(/X1C 0\.4(?!, )/);
    expect(text).not.toContain("0.6");
    // Find's edits for the same filament aren't the lane's: it writes no preset, so its row isn't marked edited.
    const planned = addTab.update(
      reviewed,
      {
        type: "add/planRead",
        seq: reviewed.review.seq,
        plans: [
          {
            presets: 1,
            existingPresets: 1,
            nozzleRange: { low: 230, high: 250 },
            filament: { state: "same", listed: "", becomes: "" },
            spool: "create",
          },
        ],
        warnings: [],
      },
      c,
    )[0];
    const findEdits = new Map([["PT000001", new Map([["filament_notes", { every: "Find's" }]])]]);
    expect(screen({ ...planned, planEdits: findEdits, preset: null }, c).join("\n")).toContain("✎");
    expect(screen({ ...planned, planEdits: findEdits }, c).join("\n")).not.toContain("✎");
    // The plan's rows say what the card says: the preset is kept, overwrite on in Settings or not.
    const rowsText = screen(planned, c).join("\n");
    fits(screen(planned, c), c);
    expect(rowsText).not.toContain("Settings replaces");
    expect(rowsText).not.toMatch(/↻ replace|\d+ replace/);
    const words = rowsText.replace(/[│╭╮╰╯─▌]/g, " ").replace(/\s+/g, " ");
    expect(words).toContain("a spool from a preset never replaces it");
  });
});
