// ABOUTME: Tests `only` in the spool sync planner (A5): a sync of chosen SpoolEase spools, touching nothing else.
// ABOUTME: Links and answers about the spools it leaves out are carried through exactly as they were.

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { QuotaLedger } from "../src/apiQuota.js";
import { FilamentProfilesClient } from "../src/filamentProfiles.js";
import { applySync, planSync, SyncPlanError } from "../src/spoolSync.js";
import {
  type FilamentProfilesServer,
  serverFilament,
  serverSpool,
  startFilamentProfilesServer,
  TEST_API_KEY,
} from "./filamentProfilesServer.js";
import { filament, link, NOW, sePool, tdSpool } from "./syncFixtures.js";

/** #1 is linked to ABC123 and has a weight to push; #2 is new, of another color, with one catalog filament. */
const linked = sePool();
const fresh = sePool({
  id: "2",
  colorName: "Black",
  colorCodes: ["000000FF"],
  slicerFilament: "PB",
});
const black = filament({ id: 202, color: "Black", rgb: "#000000" });

const plan = (input: Partial<Parameters<typeof planSync>[0]> = {}) =>
  planSync({
    spoolease: [linked, fresh],
    tdfp: [tdSpool()],
    links: [link()],
    now: NOW,
    filamentsFor: () => [filament(), black],
    ...input,
  });

describe("syncing only some spools (A5)", () => {
  it("plans only the spools given, carrying every other link as it is", () => {
    const result = plan({ choices: { only: new Set(["2"]) } });
    expect(result.rows).toMatchObject([{ kind: "add", spool: fresh, filamentId: 202 }]);
    expect(result.carried).toEqual([link()]);
    expect(result).toMatchObject({ calls: 1, changes: 1 });
    expect(plan().carried).toEqual([]);
  });

  it("gives no answers about the spools it leaves out", () => {
    const result = plan({ tdfp: [], choices: { only: new Set(["2"]) } });
    expect(result.rows).toMatchObject([{ kind: "add", spool: fresh }]);
    expect(result.answers).toEqual([]);
    expect(result.carried).toEqual([link()]);
    expect(plan({ tdfp: [] }).answers).toMatchObject([{ kind: "deleted-on-3dfp" }]);
  });

  it("refuses spools it doesn't know, and choices about spools it leaves out", () => {
    expect(() => plan({ choices: { only: new Set(["9"]) } })).toThrow(
      new SyncPlanError("SpoolEase has no spool #9"),
    );
    expect(() => plan({ choices: { only: new Set(["2"]), unlink: new Set(["1"]) } })).toThrow(
      new SyncPlanError("#1 isn't in --only"),
    );
    expect(() =>
      plan({
        tdfp: [tdSpool(), tdSpool({ shortCode: "DEF456" })],
        choices: { only: new Set(["2"]), duplicate: new Map([["DEF456", "ABC123"]]) },
      }),
    ).toThrow(new SyncPlanError("--duplicate DEF456=ABC123 isn't about a spool in --only"));
  });
});

describe("applying a plan of some spools", () => {
  let server: FilamentProfilesServer;
  let client: FilamentProfilesClient;

  beforeEach(async () => {
    server = await startFilamentProfilesServer();
    server.filaments = [serverFilament(), serverFilament({ id: 202, color: "Black" })];
    server.spools = [serverSpool({ remaining_grams: 1000 })];
    const dir = await mkdtemp(join(tmpdir(), "bh-spool-only-"));
    client = new FilamentProfilesClient({
      key: TEST_API_KEY,
      base: server.url,
      ledger: new QuotaLedger(join(dir, "quota.json"), "acct1"),
    });
  });

  afterEach(async () => {
    await server.close();
  });

  it("keeps the carried links beside the ones it makes, and writes nothing for the rest", async () => {
    const result = await applySync(plan({ choices: { only: new Set(["2"]) } }), client);
    expect(server.requests.map((r) => [r.method, r.body])).toMatchObject([
      ["POST", { filament_id: 202, external_id: "spoolease:2" }],
    ]);
    expect(result.links).toMatchObject([link(), { spoolease: "2", tdfp: "NEW001" }]);
  });
});
