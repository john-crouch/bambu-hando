// ABOUTME: Renders the Spools tab's 3DFP sync page at 60x20, 80x24 and 120x36: each state, the answer dialog, exact widths.
// ABOUTME: The body is drawn as the shell gives it (terminal less header and footer), under the tab's page bar.

import { stripVTControlCharacters } from "node:util";
import { ThemeProvider } from "@inkjs/ui";
import { renderToString } from "ink";
import { describe, expect, it } from "vitest";

import { press } from "../src/tui/core/keys.js";
import type { Ctx, TabMsg } from "../src/tui/core/types.js";
import type { FormValues } from "../src/tui/core/values.js";
import { spoolsTab } from "../src/tui/tabs/spools/index.js";
import type { SpoolsModel } from "../src/tui/tabs/spools/model.js";
import { Frame, frameBody, Line, textWidth, theme } from "../src/tui/ui/index.js";
import { filament, link } from "./syncFixtures.js";
import { consoleOf, makeCtx, spool } from "./tabSpoolsFixtures.js";
import { basisOf, CLOSE, planOf, readyMsg, se, td } from "./tabSpoolsSyncFixtures.js";

function ctxAt(columns: number, rows: number, values: Partial<FormValues> = {}): Ctx {
  const body = frameBody(columns, rows);
  return {
    ...makeCtx({ values, resources: { console: consoleOf([spool({ id: "1" })]) } }),
    columns,
    rows,
    bodyColumns: body.columns,
    bodyRows: body.rows,
  };
}

function draw(element: React.ReactElement, columns: number): string[] {
  const out = renderToString(<ThemeProvider theme={theme}>{element}</ThemeProvider>, { columns });
  return stripVTControlCharacters(out).split("\n");
}

/** The page under the tab's page bar, with the tab's dialog (if any) on the layer above; the bar's line is checked. */
function page(model: SpoolsModel, ctx: Ctx): string[] {
  const lines = draw(
    <Frame
      columns={ctx.columns}
      rows={ctx.rows}
      header={<Line segments={[]} width={ctx.columns} />}
      footer={<Line segments={[]} width={ctx.columns} />}
      dialog={spoolsTab.dialog?.(model, ctx) ?? null}
    >
      <spoolsTab.View model={model} ctx={ctx} />
    </Frame>,
    ctx.columns,
  ).slice(1, 1 + ctx.bodyRows);
  expect(lines[0]).toMatch(/Console ─ .*▸ 3DFP sync/);
  return lines.slice(1);
}

/** Fills the area under the page bar exactly: as many lines as rows, each exactly as wide as the terminal. */
function expectExact(lines: string[], ctx: Ctx): void {
  expect(lines).toHaveLength(ctx.bodyRows - 1);
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    expect(textWidth(line), `line ${index}: ${line}`).toBe(ctx.bodyColumns);
  }
}

function keys(model: SpoolsModel, ctx: Ctx, ...what: string[]): SpoolsModel {
  return what.reduce((m, k) => spoolsTab.update(m, { type: "key", key: press(k) }, ctx)[0], model);
}

function opened(ctx: Ctx): SpoolsModel {
  return keys(spoolsTab.init(ctx, { query: "" })[0], ctx, "right");
}

function ready(ctx: Ctx, message: TabMsg = readyMsg(1, basisOf(CLOSE.spoolease, CLOSE.tdfp))) {
  return spoolsTab.update(opened(ctx), message, ctx)[0];
}

const SIZES: [number, number][] = [
  [60, 20],
  [80, 24],
  [120, 36],
];

describe.each(SIZES)("the 3DFP sync page at %ix%i", (columns, rows) => {
  const ctx = ctxAt(columns, rows);

  it("says it's reading both sides", () => {
    const lines = page(opened(ctx), ctx);
    expectExact(lines, ctx);
    expect(lines.join("\n")).toContain("Reading http://127.0.0.1 and 3DFilamentProfiles…");
  });

  it("explains a missing 3DFP key and how to give one", () => {
    const failed = spoolsTab.update(
      opened(ctx),
      {
        type: "spools/syncFailed",
        seq: 1,
        error: "no 3DFilamentProfiles API key",
        problem: "noKey",
      },
      ctx,
    )[0];
    const lines = page(failed, ctx);
    expectExact(lines, ctx);
    const text = lines.join(" ").replace(/\s+/g, " ");
    expect(text).toContain("No 3DFilamentProfiles API key");
    expect(text).toContain("bambu-hando key set 3dfp");
  });

  it("sends a missing console to Settings", () => {
    const unset = ctxAt(columns, rows, { host: "" });
    const lines = page(opened(unset), unset);
    expectExact(lines, unset);
    expect(lines.join("\n")).toContain("No SpoolEase console set up");
  });

  it("lists the plan with its questions, the highlighted one's evidence in the detail", () => {
    const model = ready(ctx);
    const lines = page(model, ctx);
    expectExact(lines, ctx);
    const text = lines.join("\n");
    expect(lines[0]).toContain("3DFP sync · 900 of 1000 left this month");
    expect(text).toContain("2 spools · 2 to answer · nothing to change");
    expect(text).toMatch(/answer +#1 Sunlu PETG 2\.0 Vivid Yellow +2 fit/);
    // The detail sits beside the rows when wide, under them when tall enough, else not at all.
    if (columns >= 90 || rows >= 24) {
      expect(text).toContain("Question");
      expect(text).toContain("enter to answer");
    }
  });

  it("shows a 3DFP spool a moved link left behind as a change to clean up", () => {
    const basis = basisOf(
      [se("9", 300)],
      [td("Z", 300), td("Y", 300, { externalId: "spoolease:9", bambuTagId: null })],
    );
    basis.book.links = [
      link({ spoolease: "9", tdfp: "Z", tag: null, agreed: { spoolease: 300, tdfp: 300 } }),
    ];
    basis.book.cleanups = [{ tdfp: "Y", spoolease: "9", tag: true }];
    const lines = page(keys(ready(ctx, readyMsg(1, basis)), ctx, "down"), ctx);
    expectExact(lines, ctx);
    const text = lines.join("\n");
    expect(text).toMatch(/clean up +Y SUNLU PETG 2\.0 Vivid Yellow/);
    if (columns >= 90 || rows >= 24) expect(text).toContain("SpoolEase ID #9 cleared");
  });

  it("draws the answer dialog with each answer and what the highlighted one does", () => {
    const model = keys(ready(ctx), ctx, "enter");
    const lines = page(model, ctx);
    for (const line of lines) expect(textWidth(line)).toBeLessThanOrEqual(ctx.bodyColumns);
    const text = lines.join("\n");
    expect(text).toContain("#1 Sunlu PETG 2.0 Vivid Yellow");
    expect(text).toContain("○ Link to A");
    expect(text).toContain("A: 503 g; #1: 500 g");
  });

  it("takes a note for a spool it adds", () => {
    const basis = basisOf([se("1", 500)], []);
    const plan = planOf(basis, {}, [filament(), filament({ id: 102, materialType: null })]);
    const model = keys(ready(ctx, readyMsg(1, basis, plan)), ctx, "enter", "enter", "n", "o");
    const lines = page(model, ctx);
    for (const line of lines) expect(textWidth(line)).toBeLessThanOrEqual(ctx.bodyColumns);
    const text = lines.join("\n");
    expect(text).toContain("Add as SUNLU PETG 2.0 Vivid Yellow");
    expect(text).toContain("Note  no");
  });

  it("draws the location map, then the 3DFP locations for one", () => {
    const basis = basisOf(
      [se("1", 500, { assignedLocation: "Dry box" }), se("2", 500, { assignedLocation: "Rack" })],
      [td("A", 500, { location: "Cabinet" }), td("B", 500, { location: "Rack" })],
    );
    const map = keys(ready(ctx, readyMsg(1, basis)), ctx, "m");
    const lines = page(map, ctx);
    for (const line of lines) expect(textWidth(line)).toBeLessThanOrEqual(ctx.bodyColumns);
    const text = lines.join("\n");
    expect(text).toContain("Locations");
    expect(text).toMatch(/Dry box +unmapped/);
    expect(text).toContain("→ Rack (same name)");
    const choosing = page(keys(map, ctx, "enter"), ctx).join("\n");
    expect(choosing).toContain("Dry box on 3DFP");
    expect(choosing).toContain("● Same name: Dry box");
    expect(choosing).toContain("○ Cabinet");
    expect(choosing).toContain("○ Other…");
  });

  it("marks each change done or failed once applied", () => {
    const basis = basisOf([se("1", 500)], [td("A", 503)]);
    const applied = spoolsTab.update(
      ready(ctx, readyMsg(1, basis)),
      {
        type: "spools/syncApplied",
        outcomes: [{ key: "spool:1", ok: false, error: "boom" }],
        calls: 1,
        quota: null,
        warnings: [],
      },
      ctx,
    )[0];
    const lines = page(applied, ctx);
    expectExact(lines, ctx);
    const text = lines.join("\n");
    expect(text).toContain("✗ failed");
    expect(text).toContain("0 changes applied, 1 failed: r reads again");
  });
});
