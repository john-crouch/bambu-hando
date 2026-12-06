// ABOUTME: Tests reading 3DFP spools' tags one by one (a call each) and keeping them while the spool is unchanged.
// ABOUTME: Reads stop at the quota and at a cap per run; a failed read leaves that tag unknown.

import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { QuotaLedger } from "../src/apiQuota.js";
import { FilamentProfilesClient } from "../src/filamentProfiles.js";
import { cachedTags, readTags } from "../src/tdfpTags.js";
import {
  type FilamentProfilesServer,
  serverSpool,
  startFilamentProfilesServer,
  TEST_API_KEY,
} from "./filamentProfilesServer.js";
import { tdSpool } from "./syncFixtures.js";

describe("3DFP tags", () => {
  let server: FilamentProfilesServer;
  let client: FilamentProfilesClient;
  let path: string;
  const spools = [tdSpool(), tdSpool({ shortCode: "DEF456" }), tdSpool({ shortCode: "GHI789" })];

  beforeEach(async () => {
    server = await startFilamentProfilesServer();
    server.spools = [
      serverSpool({ bambu_tag_id: "04AA" }),
      serverSpool({ short_code: "DEF456", bambu_tag_id: null }),
    ];
    const dir = await mkdtemp(join(tmpdir(), "bh-tags-"));
    path = join(dir, "tags.json");
    client = new FilamentProfilesClient({
      key: TEST_API_KEY,
      base: server.url,
      ledger: new QuotaLedger(join(dir, "quota.json"), "acct1"),
    });
  });

  afterEach(async () => {
    await server.close();
  });

  it("reads each spool's tag, keeps it privately, and gives it back while the spool is unchanged", async () => {
    const read = await readTags(client, ["ABC123", "DEF456", "GHI789"], {
      account: "acct1",
      spools,
      path,
    });
    expect(read).toEqual({
      tags: new Map([
        ["ABC123", "04AA"],
        ["DEF456", null],
      ]),
      read: 3,
      failed: 1,
      stopped: null,
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await cachedTags("acct1", spools, path)).toEqual(read.tags);
    const changed = [tdSpool({ updatedAt: "2026-11-20T00:00:00.000Z" }), spools[1]!];
    expect(await cachedTags("acct1", changed, path)).toEqual(new Map([["DEF456", null]]));
    expect(await cachedTags("acct2", spools, path)).toEqual(new Map());
    expect(await readFile(path, "utf-8")).not.toContain(TEST_API_KEY);
  });

  it("reads at most `max` spools", async () => {
    const read = await readTags(client, ["ABC123", "DEF456"], {
      account: "acct1",
      spools,
      path,
      max: 1,
    });
    expect(read).toMatchObject({ read: 1, tags: new Map([["ABC123", "04AA"]]) });
  });

  it("stops at the quota, keeping what it read", async () => {
    server.quota.remaining = 1;
    const read = await readTags(client, ["ABC123", "DEF456"], { account: "acct1", spools, path });
    expect(read.tags).toEqual(new Map([["ABC123", "04AA"]]));
    expect(read.stopped).toMatch(/^the monthly 3DFilamentProfiles API quota is used up until /);
    expect(await cachedTags("acct1", spools, path)).toEqual(read.tags);
  });
});
