// ABOUTME: Tests the spool sync planner and applier on a linked pair whose filament changed on one side (C5, B7).
// ABOUTME: Merges and changes the filament links explain pass silently; the rest asks --keep, --replace or --forget.

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { QuotaLedger } from "../src/apiQuota.js";
import { FilamentProfilesClient } from "../src/filamentProfiles.js";
import { NO_FINGERPRINT } from "../src/spoolLinks.js";
import { applySync, planSync, SyncPlanError } from "../src/spoolSync.js";
import {
  type FilamentProfilesServer,
  serverFilament,
  serverSpool,
  startFilamentProfilesServer,
  TEST_API_KEY,
} from "./filamentProfilesServer.js";
import {
  filament,
  filamentLink,
  kinds,
  link,
  NOW,
  print,
  sePool,
  tdSpool,
} from "./syncFixtures.js";

/** A pair in step at 564 g, linked when SpoolEase showed P4840583 and 3DFP filament 101. */
const pair = link({ agreed: { spoolease: 564, tdfp: 564 }, fingerprint: print() });
const inStep = tdSpool({ remainingGrams: 564, externalId: "spoolease:1" });

const plan = (input: Partial<Parameters<typeof planSync>[0]> = {}) =>
  planSync({
    spoolease: [sePool()],
    tdfp: [inStep],
    links: [pair],
    now: NOW,
    filamentsFor: () => [filament()],
    ...input,
  });

describe("a linked pair whose filament changed (C5)", () => {
  it("keeps a pair whose records still fit, asking nothing", () => {
    const result = plan();
    expect(result.rows).toMatchObject([{ kind: "linked", how: "kept", patch: null }]);
    expect(result.changes).toBe(0);
  });

  it("asks when SpoolEase's spool has another custom filament now, keeping the link meanwhile", () => {
    const moved = sePool({ slicerFilament: "P9" });
    const result = plan({ spoolease: [moved] });
    expect(result.rows).toEqual([
      {
        kind: "changed",
        spool: moved,
        tdfp: inStep,
        link: pair,
        moved: ["spoolease"],
        expected: null,
        replaceWith: null,
      },
    ]);
    expect(result).toMatchObject({ calls: 0, changes: 0 });
  });

  it("asks when 3DFP's spool has another filament now", () => {
    const moved = tdSpool({ remainingGrams: 564, filamentId: 202 });
    const result = plan({ tdfp: [moved] });
    expect(result.rows).toMatchObject([{ kind: "changed", tdfp: moved, replaceWith: 101 }]);
  });

  it("updates silently when the change fits the filament links", () => {
    const moved = sePool({ slicerFilament: "P9" });
    const result = plan({ spoolease: [moved], filaments: [filamentLink({ code: "P9" })] });
    expect(result.rows).toMatchObject([
      { kind: "linked", how: "kept", after: { fingerprint: print({ slicerFilament: "P9" }) } },
    ]);
  });

  it("takes a 3DFP filament merged into another as no change", () => {
    const merged = tdSpool({ remainingGrams: 564, filamentId: 9101 });
    const result = plan({ tdfp: [merged], canonicalFilament: (id) => (id === 9101 ? 101 : id) });
    expect(result.rows).toMatchObject([{ kind: "linked", how: "kept" }]);
  });

  it("asks when the CSV code's filament link disagrees with the pair, even with no fingerprint", () => {
    const result = plan({
      links: [link({ agreed: { spoolease: 564, tdfp: 564 }, fingerprint: NO_FINGERPRINT })],
      filaments: [filamentLink({ filamentId: 555 })],
    });
    expect(result.rows).toMatchObject([{ kind: "changed", expected: 555, replaceWith: 555 }]);
  });

  it("keeps the link with --keep, taking what both show now as the filament link", () => {
    const moved = sePool({ slicerFilament: "P9" });
    const result = plan({
      spoolease: [moved],
      filaments: [filamentLink()],
      choices: { keep: new Set(["1"]) },
    });
    expect(result.rows).toMatchObject([
      { kind: "linked", how: "kept", after: { fingerprint: print({ slicerFilament: "P9" }) } },
    ]);
    expect(result.filaments).toEqual([
      filamentLink(),
      { code: "P9", filamentId: 101, how: "answered", at: NOW.toISOString() },
    ]);
    expect(
      plan({
        spoolease: [moved],
        links: [result.rows[0]?.kind === "linked" ? result.rows[0].after : pair],
        filaments: result.filaments,
      }).rows,
    ).toMatchObject([{ kind: "linked", how: "kept" }]);
  });

  it("replaces the 3DFP spool with --replace: a new one of the linked filament, the old set to 0 g", () => {
    const result = plan({
      filaments: [filamentLink({ filamentId: 555 })],
      choices: { replace: new Set(["1"]), notes: new Map([["1", "was the wrong color"]]) },
    });
    expect(result.rows).toEqual([
      {
        kind: "replace",
        spool: sePool(),
        old: inStep,
        link: pair,
        filamentId: 555,
        filament: null,
        grams: 564,
        tag: "04A1B2C3D4E5F6",
        note: "was the wrong color",
      },
    ]);
    expect(result).toMatchObject({ calls: 2, changes: 1 });
    expect(result.answers).toEqual([
      { kind: "used-up", key: "tdfp:ABC123", at: NOW.toISOString() },
    ]);
  });

  it("can't replace without a filament to replace it with", () => {
    expect(() =>
      plan({ spoolease: [sePool({ slicerFilament: "P9" })], choices: { replace: new Set(["1"]) } }),
    ).toThrow(
      new SyncPlanError(
        "#1: no 3DFP filament is known for its custom filament P9: --forget 1, then --add 1=<filament>",
      ),
    );
  });

  it("unlinks with --forget, remembering the two filaments as different", () => {
    const result = plan({
      spoolease: [sePool({ slicerFilament: "P9" })],
      choices: { forget: new Set(["1"]) },
    });
    expect(result.rows).toMatchObject([
      { kind: "unlinked", reason: "forgotten", patch: { externalId: null } },
      { kind: "tdfp-only", tdfp: inStep },
    ]);
    expect(result.answers).toEqual([
      { kind: "distinct", key: "code:P9|filament:101", at: NOW.toISOString() },
    ]);
    const next = plan({
      spoolease: [sePool({ slicerFilament: "P9" })],
      // As 3DFP has it once the ID is cleared.
      tdfp: [tdSpool({ remainingGrams: 564 })],
      links: [],
      answers: result.answers,
      filamentsFor: () => [],
    });
    expect(kinds(next.rows)).toEqual(["suggest", "tdfp-only"]);
  });
});

describe("applying a forget whose ID clear fails", () => {
  let server: FilamentProfilesServer;
  let client: FilamentProfilesClient;

  beforeEach(async () => {
    server = await startFilamentProfilesServer();
    server.spools = [serverSpool({ remaining_grams: 564, external_id: "spoolease:1" })];
    server.replies["PATCH /api/v1/my/spools"] = { status: 500, body: { error: "boom" } };
    const dir = await mkdtemp(join(tmpdir(), "bh-spool-forget-"));
    client = new FilamentProfilesClient({
      key: TEST_API_KEY,
      base: server.url,
      ledger: new QuotaLedger(join(dir, "quota.json"), "acct1"),
    });
  });

  afterEach(async () => {
    await server.close();
  });

  it("keeps the link, so the next sync asks again instead of relinking by the ID", async () => {
    const result = await applySync(
      plan({ spoolease: [sePool({ slicerFilament: "P9" })], choices: { forget: new Set(["1"]) } }),
      client,
    );
    expect(result.outcomes).toMatchObject([{ ok: false }]);
    expect(result.links).toEqual([pair]);
  });
});

describe("applying a replacement", () => {
  let server: FilamentProfilesServer;
  let client: FilamentProfilesClient;

  beforeEach(async () => {
    server = await startFilamentProfilesServer();
    server.filaments = [serverFilament(), serverFilament({ id: 555, color: "Lemon" })];
    server.spools = [serverSpool({ remaining_grams: 564, external_id: "spoolease:1" })];
    const dir = await mkdtemp(join(tmpdir(), "bh-spool-replace-"));
    client = new FilamentProfilesClient({
      key: TEST_API_KEY,
      base: server.url,
      ledger: new QuotaLedger(join(dir, "quota.json"), "acct1"),
    });
  });

  afterEach(async () => {
    await server.close();
  });

  const replacing = () =>
    plan({
      tdfp: [inStep],
      filaments: [filamentLink({ filamentId: 555 })],
      choices: { replace: new Set(["1"]) },
    });

  it("adds the new spool, then sets the old to 0 g and clears its ID, linking the new one", async () => {
    const result = await applySync(replacing(), client);
    expect(server.requests.map((r) => [r.method, r.path, r.body])).toEqual([
      [
        "POST",
        "/api/v1/my/spools",
        {
          filament_id: 555,
          remaining_grams: 564,
          bambu_tag_id: "04A1B2C3D4E5F6",
          external_id: "spoolease:1",
          notes: "replaces ABC123",
        },
      ],
      [
        "PATCH",
        "/api/v1/my/spools",
        [{ short_code: "ABC123", remaining_grams: 0, external_id: null }],
      ],
    ]);
    expect(result).toMatchObject({
      calls: 2,
      outcomes: [{ ok: true, created: "NEW001" }],
      links: [{ spoolease: "1", tdfp: "NEW001", fingerprint: print({ filamentId: 555 }) }],
    });
  });

  it("keeps the old link when the new spool can't be added, and touches nothing else", async () => {
    server.replies["POST /api/v1/my/spools"] = { status: 500, body: { error: "boom" } };
    const result = await applySync(replacing(), client);
    expect(server.requests.map((r) => r.method)).toEqual(["POST"]);
    expect(result).toMatchObject({ outcomes: [{ ok: false }], links: [pair] });
  });

  it("links the new spool but says so when the old one couldn't be set to 0 g", async () => {
    server.replies["PATCH /api/v1/my/spools"] = { status: 500, body: { error: "boom" } };
    const result = await applySync(replacing(), client);
    expect(result.links).toMatchObject([{ tdfp: "NEW001" }]);
    expect(result.outcomes).toMatchObject([
      {
        ok: false,
        created: "NEW001",
        error: expect.stringMatching(/^the old spool ABC123 wasn't set to 0 g: /),
      },
    ]);
  });
});
