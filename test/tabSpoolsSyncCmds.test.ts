// ABOUTME: Tests the 3DFP sync page's commands against the SpoolEase and 3DFilamentProfiles stand-ins: reading, planning
// ABOUTME: again, the one online search, and applying under the lock (or not, when either side changed since the read).

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FilamentCatalog } from "../src/filamentCatalog.js";
import { accountId } from "../src/filamentProfilesCache.js";
import { linksPath, loadBook } from "../src/spoolLinks.js";
import { planSignature } from "../src/spoolSyncSession.js";
import type { AppMsg } from "../src/tui/core/types.js";
import {
  saveLocationsCmd,
  syncApplyCmd,
  syncPlanCmd,
  syncReadCmd,
  syncSearchCmd,
} from "../src/tui/tabs/spools/syncCmds.js";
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
import { runCmds, VALUES } from "./tabSpoolsFixtures.js";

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

/** The tab's own message a command sent, unwrapped. */
function tabMsg(messages: AppMsg[], type: string): Record<string, unknown> | undefined {
  for (const message of messages)
    if (message.type === "tab" && message.msg.type === type) return message.msg;
  return undefined;
}

describe("the 3DFP sync page's commands", () => {
  let tdfp: FilamentProfilesServer;
  let spoolease: SpoolEaseServer;
  let values: typeof VALUES;

  beforeEach(async () => {
    tdfp = await startFilamentProfilesServer();
    tdfp.quota.remaining = 900;
    tdfp.filaments = [serverFilament()];
    tdfp.spools = [serverSpool({ remaining_grams: 1000 })];
    spoolease = await startSpoolEaseServer();
    spoolease.spools = [seSpool()];
    const home = await mkdtemp(join(tmpdir(), "bh-sync-page-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("XDG_CACHE_HOME", undefined);
    vi.stubEnv("XDG_DATA_HOME", undefined);
    vi.stubEnv("FILAMENTPROFILES_API_KEY", TEST_API_KEY);
    vi.stubEnv("FILAMENTPROFILES_API_URL", tdfp.url);
    values = { ...VALUES, port: String(spoolease.port), securityKey: TEST_SECURITY_KEY };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await tdfp.close();
    await spoolease.close();
  });

  const read = async () => {
    const ready = tabMsg(await runCmds([syncReadCmd(values, {}, 1)]), "spools/syncReady");
    if (!ready) throw new Error("not read");
    return ready as unknown as {
      basis: Parameters<typeof syncPlanCmd>[0];
      plan: Parameters<typeof planSignature>[0];
      calls: number;
      quota: string | null;
    };
  };

  it("reads both sides and plans, counting the list's call", async () => {
    const ready = await read();
    expect(ready.plan.rows).toMatchObject([{ kind: "linked", how: "matched" }]);
    expect(ready.calls).toBe(1);
    expect(ready.quota).toMatch(/left this month$/);
    // The list is cached for an hour: reading again costs nothing.
    expect((await read()).calls).toBe(0);
  });

  it("searches 3DFP for a spool nothing in the catalog fits, counting and noting the search", async () => {
    tdfp.spools = [];
    const ready = (await read()) as Awaited<ReturnType<typeof read>> & { notes: string[] };
    expect(ready.plan.rows).toMatchObject([{ kind: "add", filamentId: 101 }]);
    expect(ready.calls).toBe(2);
    expect(ready.notes).toEqual([
      'Searched 3DFP for "Sunlu PETG", which nothing in the catalog fit (1 API call): 1 filament.',
    ]);
    // Searched once: the catalog now fits it.
    expect((await read()).calls).toBe(0);
  });

  it("reads 3DFP's changes since the cached list when asked to read again (r)", async () => {
    await read();
    const calls = tdfp.requests.length;
    const again = tabMsg(await runCmds([syncReadCmd(values, {}, 2, true)]), "spools/syncReady") as
      | { calls: number }
      | undefined;
    expect(again?.calls).toBe(1);
    expect(tdfp.requests.slice(calls)).toMatchObject([
      { path: "/api/v1/my/spools", query: { updated_since: expect.any(String) } },
    ]);
  });

  it("says what fixes a read: the 3DFP key, or the console's settings", async () => {
    vi.stubEnv("FILAMENTPROFILES_API_KEY", undefined);
    const noKey = tabMsg(await runCmds([syncReadCmd(values, {}, 1)]), "spools/syncFailed");
    expect(noKey).toMatchObject({ seq: 1, problem: "noKey" });
    vi.stubEnv("FILAMENTPROFILES_API_KEY", TEST_API_KEY);
    const wrong = { ...values, securityKey: "WRONGKEY" };
    const refused = tabMsg(await runCmds([syncReadCmd(wrong, {}, 2)]), "spools/syncFailed");
    expect(refused).toMatchObject({ seq: 2, problem: "spoolease" });
    expect(JSON.stringify(refused)).not.toContain("WRONGKEY");
  });

  it("drops answers that no longer fit what was read, planning without them", async () => {
    const ready = tabMsg(
      await runCmds([syncReadCmd(values, { link: new Map([["1", "GONE99"]]) }, 1)]),
      "spools/syncReady",
    );
    expect(ready).toMatchObject({ dropped: true });
  });

  it("applies the plan shown, saving its links", async () => {
    const { plan } = await read();
    const messages = await runCmds([syncApplyCmd(values, {}, planSignature(plan))]);
    expect(tabMsg(messages, "spools/syncApplied")).toMatchObject({
      outcomes: [{ key: "spool:1", ok: true, error: "" }],
      calls: 1,
    });
    expect(tdfp.requests.filter((r) => r.method === "PATCH")).toHaveLength(1);
    const { book } = await loadBook(linksPath(), accountId(TEST_API_KEY), "127.0.0.1");
    expect(book.links).toMatchObject([{ spoolease: "1", tdfp: "ABC123" }]);
  });

  it("applies nothing when either side changed since the plan was read, sending the new plan", async () => {
    const { plan } = await read();
    spoolease.spools = [seSpool({ weight_current: "500" })];
    const messages = await runCmds([syncApplyCmd(values, {}, planSignature(plan))]);
    expect(tabMsg(messages, "spools/syncChanged")).toBeDefined();
    expect(tdfp.requests.filter((r) => r.method === "PATCH")).toHaveLength(0);
  });

  it("plans again for new answers without a call, and names the answer the planner refuses", async () => {
    const { basis } = await read();
    const calls = tdfp.requests.length;
    const planned = await runCmds([syncPlanCmd(basis, { add: new Map([["1", 101]]) }, 5, "1")]);
    expect(tabMsg(planned, "spools/syncPlanned")).toMatchObject({ seq: 5 });
    const refused = await runCmds([syncPlanCmd(basis, { unlink: new Set(["1"]) }, 6, "1")]);
    expect(tabMsg(refused, "spools/syncPlanFailed")).toEqual({
      type: "spools/syncPlanFailed",
      seq: 6,
      error: "#1 isn't linked",
      key: "1",
    });
    expect(tdfp.requests.length).toBe(calls);
  });

  it("saves the location map into the link book", async () => {
    const { basis } = await read();
    const locations = [{ spoolease: "Dry box", tdfp: "Drybox" }];
    const messages = await runCmds([saveLocationsCmd(basis, locations)]);
    expect(tabMsg(messages, "spools/syncLocationsSaved")).toEqual({
      type: "spools/syncLocationsSaved",
      locations,
    });
    const { book } = await loadBook(linksPath(), accountId(TEST_API_KEY), "127.0.0.1");
    expect(book.locations).toEqual(locations);
  });

  it("searches 3DFP once, keeping what it finds in the local catalog", async () => {
    tdfp.filaments = [serverFilament(), serverFilament({ id: 102, color: "Lemon" })];
    const messages = await runCmds([syncSearchCmd("1", "Sunlu PETG")]);
    expect(tabMsg(messages, "spools/syncSearched")).toMatchObject({ key: "1", error: "" });
    const found = tabMsg(messages, "spools/syncSearched")?.found;
    expect(found).toBeGreaterThan(0);
    const catalog = FilamentCatalog.open();
    try {
      expect(catalog.get(101)).not.toBeNull();
    } finally {
      catalog.close();
    }
  });
});
