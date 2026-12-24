// ABOUTME: Tests what `3dfp sync` and the TUI's 3DFP sync page share: reading both sides, planning with tag reads, applying.
// ABOUTME: Runs against the SpoolEase and 3DFilamentProfiles stand-ins, with the link book and caches in a temp HOME.

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { QuotaLedger } from "../src/apiQuota.js";
import { FilamentCatalog } from "../src/filamentCatalog.js";
import { FilamentProfilesClient } from "../src/filamentProfiles.js";
import type { FilamentProfilesConnection } from "../src/filamentProfilesConnect.js";
import { linksPath, loadBook } from "../src/spoolLinks.js";
import {
  applyPlan,
  planReadingTags,
  planSignature,
  planWith,
  readSyncBasis,
  tagNoteLines,
} from "../src/spoolSyncSession.js";
import {
  type FilamentProfilesServer,
  serverFilament,
  serverSpool,
  startFilamentProfilesServer,
  TEST_API_KEY,
} from "./filamentProfilesServer.js";
import {
  type SpoolEaseServer,
  startSpoolEaseServer,
  TEST_SECURITY_KEY,
} from "./spooleaseServer.js";
import { filament } from "./syncFixtures.js";

const NOW = new Date("2026-11-15T13:00:00Z");

/** Sunlu PETG 2.0 Vivid Yellow on a 189 g core, weighing 753 g: 564 g left. */
function seSpool(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    id: "1",
    tag_id: "04A1B2C3D4E5F6",
    material_type: "PETG",
    material_subtype: "",
    color_name: "2.0 Vivid Yellow",
    color_code: "FFD700FF",
    brand: "Sunlu",
    weight_advertised: "1000",
    weight_core: "189",
    weight_current: "753",
    slicer_filament: "P4840583",
    ...overrides,
  };
}

describe("the spool sync session", () => {
  let tdfp: FilamentProfilesServer;
  let spoolease: SpoolEaseServer;
  let api: FilamentProfilesConnection;
  let catalog: FilamentCatalog;

  beforeEach(async () => {
    tdfp = await startFilamentProfilesServer();
    tdfp.quota.remaining = 900;
    tdfp.filaments = [serverFilament()];
    tdfp.spools = [serverSpool({ remaining_grams: 1000 })];
    spoolease = await startSpoolEaseServer();
    spoolease.spools = [seSpool()];
    const home = await mkdtemp(join(tmpdir(), "bh-sync-session-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("XDG_CACHE_HOME", undefined);
    vi.stubEnv("XDG_DATA_HOME", undefined);
    const ledger = new QuotaLedger(join(home, "quota.json"), "acct1");
    api = {
      client: new FilamentProfilesClient({ key: TEST_API_KEY, base: tdfp.url, ledger }),
      ledger,
      account: "acct1",
    };
    catalog = FilamentCatalog.open(join(home, "catalog.sqlite"));
  });

  afterEach(async () => {
    catalog.close();
    vi.unstubAllEnvs();
    await tdfp.close();
    await spoolease.close();
  });

  const connection = () => ({
    host: "127.0.0.1",
    port: spoolease.port,
    https: false,
    securityKey: TEST_SECURITY_KEY,
  });

  it("reads both sides and the book, then plans from them without another call", async () => {
    const basis = await readSyncBasis(api, connection());
    expect(basis).toMatchObject({
      account: "acct1",
      host: "127.0.0.1",
      spoolease: [{ id: "1" }],
      tdfp: [{ shortCode: "ABC123" }],
      fromCache: false,
      linkWarning: null,
    });
    const calls = tdfp.requests.length;
    const plan = planWith(basis, {}, catalog, NOW);
    expect(plan.rows).toMatchObject([{ kind: "linked", how: "matched" }]);
    expect(tdfp.requests.length).toBe(calls);
  });

  it("reads the tags a plan needs, then plans again with them", async () => {
    spoolease.spools = [seSpool(), seSpool({ id: "2", tag_id: "04BBBBBBBBBBBB" })];
    tdfp.spools = [
      serverSpool({ short_code: "AAA111", remaining_grams: 564 }),
      serverSpool({ short_code: "BBB222", remaining_grams: 564, bambu_tag_id: "04A1B2C3D4E5F6" }),
    ];
    const basis = await readSyncBasis(api, connection());
    const { plan, reads } = await planReadingTags(api, basis, {}, catalog, NOW);
    expect(reads?.calls).toBe(2);
    expect(tagNoteLines(reads ?? null)).toEqual([
      "Read the tags of 2 3DFP spools to tell them apart (2 API calls).",
    ]);
    expect(
      plan.rows.flatMap((row) =>
        row.kind === "linked" ? [`${row.spool.id}=${row.tdfp.shortCode} ${row.evidence}`] : [],
      ),
    ).toEqual(["1=BBB222 tag", "2=AAA111 rest"]);
  });

  it("finds the catalog filaments of a brand spelled another way, through the brand aliases", async () => {
    spoolease.spools = [seSpool({ brand: "Sunlu 3D" })];
    tdfp.spools = [];
    const basis = await readSyncBasis(api, connection());
    catalog.saveSummaries([filament({ materialType: "2.0" })], NOW);
    expect(planWith(basis, {}, catalog, NOW).rows).toMatchObject([
      { kind: "suggest", filaments: [] },
    ]);
    basis.book.brandAliases = [{ from: "sunlu3d", to: "sunlu" }];
    expect(planWith(basis, {}, catalog, NOW).rows).toMatchObject([
      { kind: "add", filamentId: 101 },
    ]);
  });

  it("applies a plan and saves the links, telling a plan apart by what it writes", async () => {
    const basis = await readSyncBasis(api, connection());
    const plan = planWith(basis, {}, catalog, NOW);
    expect(planSignature(plan)).toBe(planSignature(planWith(basis, {}, catalog, NOW)));
    expect(planSignature(plan)).not.toBe(
      planSignature(planWith(basis, { add: new Map([["1", 101]]) }, catalog, NOW)),
    );
    const { applied, setAside } = await applyPlan(api, basis, plan);
    expect(setAside).toBeNull();
    expect(applied.outcomes).toMatchObject([{ ok: true }]);
    const { book } = await loadBook(linksPath(), "acct1", "127.0.0.1");
    expect(book.links).toMatchObject([{ spoolease: "1", tdfp: "ABC123" }]);
  });
});
