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
import { SyncPlanError } from "../src/spoolSync.js";
import {
  applyPlan,
  MAX_CATALOG_SEARCHES,
  planSignature,
  planWith,
  planWithCalls,
  readSyncBasis,
  searchNoteLines,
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

/** A spool SpoolEase made from a Bambu Lab tag, as a real console keeps it: 983 g of PLA Basic Bambu Green left. */
function bambuSeSpool(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    id: "7",
    tag_id: "0E8161A3;0E5F2EA3",
    material_type: "PLA",
    material_subtype: "Basic",
    color_name: "Bambu Green (10501)",
    color_code: "00AE42FF",
    brand: "Bambu",
    weight_advertised: "1000",
    weight_core: "250",
    weight_new: "1233",
    weight_current: "1233",
    slicer_filament: "GFA00",
    added_time: "1798426415",
    data_origin: "Bambu Lab",
    tag_type: "Bambu Lab",
    ...overrides,
  };
}

/** Bambu Lab's PLA Basic in two colors, as 3DFP lists them. */
const bambuFilaments = () => [
  serverFilament({
    id: 501,
    brand_key: "bambu-lab",
    brand_name: "Bambu Lab",
    material_key: "pla",
    material: "PLA",
    material_type_key: "basic",
    material_type: "Basic",
    color: "Bambu Green (10501)",
    rgb: "#00AE42",
  }),
  serverFilament({
    id: 502,
    brand_key: "bambu-lab",
    brand_name: "Bambu Lab",
    material_key: "pla",
    material: "PLA",
    material_type_key: "basic",
    material_type: "Basic",
    color: "Mistletoe Green (10502)",
    rgb: "#3F8E43",
  }),
];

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
    vi.restoreAllMocks();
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
    const { plan, reads } = await planWithCalls(api, basis, {}, catalog, NOW);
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

  describe("a spool nothing in the catalog fits", () => {
    const searches = () => tdfp.requests.filter((r) => r.path === "/api/v1/filaments");

    beforeEach(() => {
      spoolease.spools = [bambuSeSpool()];
      tdfp.spools = [];
      tdfp.filaments = bambuFilaments();
    });

    it("searches 3DFP once for its brand, material and type, then plans with what it found", async () => {
      spoolease.spools = [bambuSeSpool(), bambuSeSpool({ id: "8", tag_id: "1E729FAE" })];
      const basis = await readSyncBasis(api, connection());
      const { plan, searches: done } = await planWithCalls(api, basis, {}, catalog, NOW);
      expect(searches().map((r) => r.query)).toEqual([
        { q: "Bambu PLA Basic", limit: "50", page: "1" },
      ]);
      expect(done).toMatchObject({ calls: 1, found: 2, left: 0, stopped: null });
      expect(searchNoteLines(done)).toEqual([
        'Searched 3DFP for "Bambu PLA Basic", which nothing in the catalog fit (1 API call): 2 filaments.',
      ]);
      expect(plan.rows).toMatchObject([
        { kind: "add", spool: { id: "7" }, filamentId: 501, tag: "0E8161A3" },
        { kind: "add", spool: { id: "8" }, filamentId: 501, tag: "1E729FAE" },
      ]);
    });

    it("doesn't search again for a line searched lately", async () => {
      const basis = await readSyncBasis(api, connection());
      await planWithCalls(api, basis, {}, catalog, NOW);
      spoolease.spools = [
        bambuSeSpool({ color_name: "Jade White (10100)", color_code: "FFFFFFFF" }),
      ];
      const again = await readSyncBasis(api, connection());
      const { plan, searches: done } = await planWithCalls(api, again, {}, catalog, NOW);
      expect(searches()).toHaveLength(1);
      expect(done).toBeNull();
      expect(plan.rows).toMatchObject([{ kind: "suggest", filaments: [] }]);
    });

    it("searches again once a search is a month old", async () => {
      const basis = await readSyncBasis(api, connection());
      await planWithCalls(api, basis, {}, catalog, NOW);
      spoolease.spools = [
        bambuSeSpool({ color_name: "Jade White (10100)", color_code: "FFFFFFFF" }),
      ];
      const later = new Date(NOW.getTime() + 31 * 86_400_000);
      await planWithCalls(api, await readSyncBasis(api, connection()), {}, catalog, later);
      expect(searches()).toHaveLength(2);
    });

    it(`searches at most ${MAX_CATALOG_SEARCHES} lines a run, leaving the rest for the next`, async () => {
      spoolease.spools = Array.from({ length: MAX_CATALOG_SEARCHES + 2 }, (_, i) =>
        bambuSeSpool({ id: String(i + 1), material_subtype: `Line${i}` }),
      );
      const basis = await readSyncBasis(api, connection());
      const { searches: done } = await planWithCalls(api, basis, {}, catalog, NOW);
      expect(searches()).toHaveLength(MAX_CATALOG_SEARCHES);
      expect(done).toMatchObject({ calls: MAX_CATALOG_SEARCHES, found: 0, left: 2 });
      expect(searchNoteLines(done).at(-1)).toBe("2 more searches on the next run.");
    });

    it("stops searching when the quota is used up, and plans with what's there", async () => {
      // The spool list takes the last call.
      tdfp.quota.remaining = 1;
      const basis = await readSyncBasis(api, connection());
      const { plan, searches: done } = await planWithCalls(api, basis, {}, catalog, NOW);
      expect(done?.calls).toBe(0);
      expect(done?.stopped).toBeTruthy();
      expect(searchNoteLines(done)[0]).toMatch(/^Not searched: /);
      expect(plan.rows).toMatchObject([{ kind: "suggest" }]);
    });

    const fillers = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        serverFilament({
          id: 1000 + i,
          brand_key: "bambu-lab",
          brand_name: "Bambu Lab",
          material_key: "pla",
          material: "PLA",
          material_type_key: "basic",
          material_type: "Basic",
          color: `Filler ${i} (${20000 + i})`,
          rgb: "#123456",
        }),
      );
    const pages = () => searches().map((r) => `${r.query.q}#${r.query.page}`);

    it("pages on until its spools fit, and remembers the line", async () => {
      tdfp.filaments = [...fillers(60), ...bambuFilaments()];
      const basis = await readSyncBasis(api, connection());
      const { plan, searches: done } = await planWithCalls(api, basis, {}, catalog, NOW);
      expect(pages()).toEqual(["Bambu PLA Basic#1", "Bambu PLA Basic#2"]);
      expect(done).toMatchObject({ calls: 2, found: 62, left: 0 });
      expect(plan.rows).toMatchObject([{ kind: "add", filamentId: 501 }]);
      expect(catalog.searchedAt("Bambu PLA Basic")).toEqual(NOW);
    });

    it("stops paging once its spools fit, though more pages are left", async () => {
      tdfp.filaments = [...bambuFilaments(), ...fillers(120)];
      const basis = await readSyncBasis(api, connection());
      const { searches: done } = await planWithCalls(api, basis, {}, catalog, NOW);
      expect(pages()).toEqual(["Bambu PLA Basic#1"]);
      expect(catalog.searchedAt("Bambu PLA Basic")).toEqual(NOW);
      expect(done?.left).toBe(0);
    });

    it("remembers a line longer than a run's searches, and searches again one other lines cut short", async () => {
      tdfp.filaments = fillers(400);
      spoolease.spools = [bambuSeSpool()];
      await planWithCalls(api, await readSyncBasis(api, connection()), {}, catalog, NOW);
      expect(searches()).toHaveLength(MAX_CATALOG_SEARCHES);
      expect(catalog.searchedAt("Bambu PLA Basic")).toEqual(NOW);

      spoolease.spools = [bambuSeSpool({ material_subtype: "Matte" }), bambuSeSpool({ id: "8" })];
      catalog.saveSearch("Bambu PLA Basic", new Date(0));
      tdfp.requests.length = 0;
      const { searches: done } = await planWithCalls(
        api,
        await readSyncBasis(api, connection()),
        {},
        catalog,
        NOW,
      );
      expect(pages()).toEqual([
        "Bambu PLA Matte#1",
        "Bambu PLA Basic#1",
        "Bambu PLA Basic#2",
        "Bambu PLA Basic#3",
        "Bambu PLA Basic#4",
      ]);
      // Matte had no more pages; Basic, cut short by it, is searched again next run.
      expect(done).toMatchObject({ calls: MAX_CATALOG_SEARCHES, left: 1 });
      expect(catalog.searchedAt("Bambu PLA Matte")).toEqual(NOW);
      expect(catalog.searchedAt("Bambu PLA Basic")).toEqual(new Date(0));
    });

    it("remembers a line 3DFP refuses, which would only be refused again", async () => {
      tdfp.replies["/api/v1/filaments"] = {
        status: 400,
        body: { error: { code: "invalid_request", message: "no" } },
      };
      const basis = await readSyncBasis(api, connection());
      const { searches: done } = await planWithCalls(api, basis, {}, catalog, NOW);
      expect(done).toMatchObject({ calls: 1, failed: 1, left: 0, stopped: null });
      const again = await planWithCalls(
        api,
        await readSyncBasis(api, connection()),
        {},
        catalog,
        NOW,
      );
      expect(again.searches).toBeNull();
      expect(searches()).toHaveLength(1);
    });

    it("stops searching at a server error, and searches the line again next run", async () => {
      spoolease.spools = [bambuSeSpool(), bambuSeSpool({ id: "8", material_subtype: "Matte" })];
      tdfp.replies["/api/v1/filaments"] = {
        status: 503,
        body: { error: { code: "unavailable", message: "down" } },
      };
      const basis = await readSyncBasis(api, connection());
      const { searches: done } = await planWithCalls(api, basis, {}, catalog, NOW);
      expect(searches()).toHaveLength(1);
      expect(done).toMatchObject({ calls: 1, failed: 1, left: 2 });
      expect(done?.stopped).toBeTruthy();
      expect(catalog.searchedAt("Bambu PLA Basic")).toBeNull();
    });

    it("stops at an answer that isn't 3DFP's, and searches the line again next run", async () => {
      spoolease.spools = [bambuSeSpool(), bambuSeSpool({ id: "8", material_subtype: "Matte" })];
      tdfp.replies["/api/v1/filaments"] = {
        status: 302,
        body: "",
        headers: { location: "/login" },
      };
      const { searches: done } = await planWithCalls(
        api,
        await readSyncBasis(api, connection()),
        {},
        catalog,
        NOW,
      );
      expect(searches()).toHaveLength(1);
      expect(done).toMatchObject({ calls: 1, failed: 1, left: 2 });
      expect(done?.stopped).toBeTruthy();
      expect(catalog.searchedAt("Bambu PLA Basic")).toBeNull();
    });

    it("lets an error planning again reach the caller, not taking it for a refused search", async () => {
      // More pages than one, so the search plans again to see whether to read on.
      tdfp.filaments = [...bambuFilaments(), ...fillers(60)];
      const basis = await readSyncBasis(api, connection());
      const search = catalog.search.bind(catalog);
      let saved = false;
      vi.spyOn(catalog, "saveSummaries").mockImplementation(() => {
        saved = true;
      });
      vi.spyOn(catalog, "search").mockImplementation((...args) => {
        if (saved) throw new SyncPlanError("#5 has no question that --same answers");
        return search(...args);
      });
      await expect(planWithCalls(api, basis, {}, catalog, NOW)).rejects.toThrow(SyncPlanError);
      expect(searches()).toHaveLength(1);
      expect(catalog.searchedAt("Bambu PLA Basic")).toBeNull();
    });

    it("never searches for a spool nothing could fit: no brand, material or color name, or the placeholder", async () => {
      spoolease.spools = [
        bambuSeSpool({ brand: "" }),
        bambuSeSpool({ id: "8", material_type: "" }),
        bambuSeSpool({ id: "9", color_name: "" }),
        // What SpoolEase writes when its color table has no row for a tag's colors.
        bambuSeSpool({ id: "10", color_name: "(Fill Color-Name Manually)" }),
      ];
      const basis = await readSyncBasis(api, connection());
      const { searches: done } = await planWithCalls(api, basis, {}, catalog, NOW);
      expect(done).toBeNull();
      expect(searches()).toEqual([]);
    });

    it("adds it to 3DFP with one tag and its SpoolEase ID", async () => {
      const basis = await readSyncBasis(api, connection());
      const { plan } = await planWithCalls(api, basis, {}, catalog, NOW);
      const { applied } = await applyPlan(api, basis, plan);
      expect(applied.outcomes).toMatchObject([{ ok: true }]);
      const posts = tdfp.requests.filter((r) => r.method === "POST");
      expect(posts.map((r) => r.body)).toEqual([
        {
          filament_id: 501,
          remaining_grams: 983,
          bambu_tag_id: "0E8161A3",
          external_id: "spoolease:7",
        },
      ]);
    });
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
