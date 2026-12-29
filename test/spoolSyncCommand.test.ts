// ABOUTME: Integration tests for `bambu-hando 3dfp sync` against local SpoolEase and 3DFilamentProfiles stand-ins.
// ABOUTME: Checks the plan it prints, that it asks before writing, what it sends, and the link file it keeps.

import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { main } from "../src/cli.js";
import { accountId } from "../src/filamentProfilesCache.js";
import { configDir } from "../src/paths.js";
import { removeSecret, SECRETS, storeSecret } from "../src/secrets.js";
import { rememberConsole } from "../src/tuiSettings.js";
import { installSpoolEaseConfig } from "./bambuStudioSetup.js";
import {
  type FilamentProfilesServer,
  serverFilament,
  serverSpool,
  startFilamentProfilesServer,
  TEST_API_KEY,
} from "./filamentProfilesServer.js";
import { type PrivateKeyring, privateKeyringSupported, startPrivateKeyring } from "./keyring.js";
import {
  type SpoolEaseServer,
  startSpoolEaseServer,
  TEST_SECURITY_KEY,
} from "./spooleaseServer.js";

// A private keyring for the whole file, started before any test reads one: the keyring module keeps
// its first D-Bus connection for the process's life.
let keyring: PrivateKeyring | null = null;

beforeAll(async () => {
  if (privateKeyringSupported) keyring = await startPrivateKeyring();
});

afterAll(async () => {
  await keyring?.close();
});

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

describe("bambu-hando 3dfp sync", () => {
  let tdfp: FilamentProfilesServer;
  let spoolease: SpoolEaseServer;
  let home: string;
  let asked: string[];
  let answer: boolean | null;

  beforeEach(async () => {
    tdfp = await startFilamentProfilesServer();
    tdfp.quota.remaining = 900;
    tdfp.filaments = [serverFilament()];
    tdfp.spools = [serverSpool({ remaining_grams: 1000 })];
    spoolease = await startSpoolEaseServer();
    spoolease.spools = [seSpool()];
    home = await mkdtemp(join(tmpdir(), "bh-3dfp-sync-"));
    asked = [];
    answer = null;
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    vi.stubEnv("XDG_CACHE_HOME", undefined);
    vi.stubEnv("XDG_DATA_HOME", undefined);
    vi.stubEnv("FILAMENTPROFILES_API_KEY", TEST_API_KEY);
    vi.stubEnv("FILAMENTPROFILES_API_URL", tdfp.url);
    vi.stubEnv("SPOOLEASE_HOST", "127.0.0.1");
    vi.stubEnv("SPOOLEASE_SECURITY_KEY", TEST_SECURITY_KEY);
    for (const [name, value] of Object.entries(keyring?.env ?? {})) vi.stubEnv(name, value);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-15T13:00:00Z") });
  });

  afterEach(async () => {
    if (keyring) await removeSecret(SECRETS.spoolease);
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await tdfp.close();
    await spoolease.close();
  });

  async function sync(
    ...args: string[]
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = "";
    let stderr = "";
    const io = {
      stdout: (s: string) => (stdout += s),
      stderr: (s: string) => (stderr += s),
      confirm: async (question: string) => {
        asked.push(question);
        return answer;
      },
    };
    const code = await main(
      ["3dfp", "sync", "--spoolease-port", String(spoolease.port), ...args],
      io,
    );
    expect(stdout + stderr).not.toContain(TEST_API_KEY);
    expect(stdout + stderr).not.toContain(TEST_SECURITY_KEY);
    return { code, stdout, stderr };
  }

  const writes = () =>
    tdfp.requests.filter((r) => r.method !== "GET").map((r) => [r.method, r.path, r.body]);
  const linkFile = () => join(configDir(process.platform, home, {}), "3dfp-links.json");
  const savedBook = async () => JSON.parse(await readFile(linkFile(), "utf-8")).books[0];
  const savedLinks = async () => (await savedBook()).links;

  it("shows the plan on a dry run and changes nothing", async () => {
    const { code, stdout, stderr } = await sync("--dry-run");
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(stdout).toBe(
      [
        "Spool sync: SpoolEase 127.0.0.1 (1 spool) · 3DFilamentProfiles (1 spool, 1 API call)",
        "",
        "Link      #1 Sunlu PETG 2.0 Vivid Yellow ↔ ABC123 Sunlu PETG Vivid Yellow (same brand, material and color)",
        "          weight 1000 → 564 g, from SpoolEase; tag and SpoolEase ID written to 3DFP",
        "",
        "1 change: 1 API call (899 of 1000 left this month). Dry run: nothing changed.",
        "",
      ].join("\n"),
    );
    expect(asked).toEqual([]);
    expect(writes()).toEqual([]);
    await expect(stat(linkFile())).rejects.toThrow();
  });

  it("asks before writing, and writes nothing on a no", async () => {
    answer = false;
    const { code, stdout } = await sync();
    expect(code).toBe(0);
    expect(asked).toEqual(["Apply? [y/N] "]);
    expect(stdout).toMatch(/Nothing changed\.\n$/);
    expect(writes()).toEqual([]);
  });

  it("says how to apply when it can't ask", async () => {
    const { code, stdout } = await sync();
    expect(code).toBe(0);
    expect(stdout).toMatch(/Not applied: pass --yes, or run this in a terminal to be asked\.\n$/);
    expect(writes()).toEqual([]);
  });

  it("links, pushes the weight and tag in one call, and keeps the link privately", async () => {
    spoolease.spools = [seSpool({ added_time: "1731600000" })];
    answer = true;
    const { code, stdout } = await sync();
    expect(code).toBe(0);
    expect(writes()).toEqual([
      [
        "PATCH",
        "/api/v1/my/spools",
        [
          {
            short_code: "ABC123",
            remaining_grams: 564,
            bambu_tag_id: "04A1B2C3D4E5F6",
            external_id: "spoolease:1",
          },
        ],
      ],
    ]);
    expect(stdout).toMatch(
      /\nDone: 1 change applied \(1 API call; 898 of 1000 left this month\)\. Links: ~\/\.config\/bambu-hando\/3dfp-links\.json\n$/,
    );
    expect(await savedLinks()).toEqual([
      {
        spoolease: "1",
        tdfp: "ABC123",
        agreed: { spoolease: 564, tdfp: 564 },
        tag: "04A1B2C3D4E5F6",
        linkedAt: "2026-11-15T13:00:00.000Z",
        fingerprint: {
          slicerFilament: "P4840583",
          addedTime: 1_731_600_000,
          filamentId: 101,
          spooleaseGrams: 564,
          tdfpGrams: 564,
          labelGrams: 1000,
        },
      },
    ]);
    expect((await savedBook()).filaments).toEqual([
      { code: "P4840583", filamentId: 101, how: "linked", at: "2026-11-15T13:00:00.000Z" },
    ]);
    expect((await stat(linkFile())).mode & 0o777).toBe(0o600);

    // The write made the cached list stale, so the next run reads it again; then the pair is in step.
    asked = [];
    const again = await sync();
    expect(again.stdout).toContain("3DFilamentProfiles (1 spool, 1 API call)");
    expect(again.stdout).toContain("In step   #1 Sunlu PETG 2.0 Vivid Yellow ↔ ABC123: 564 g");
    expect(again.stdout).toMatch(/\nNothing to change\.\n$/);
    expect(asked).toEqual([]);
  });

  it("keeps an unreadable link file aside, and says where", async () => {
    await mkdir(dirname(linkFile()), { recursive: true });
    await writeFile(linkFile(), "{not json", "utf-8");
    const { code, stderr } = await sync("--yes");
    expect(code).toBe(0);
    expect(stderr).toMatch(
      /can't be read: starting with no links; it will be set aside, not overwritten\n/,
    );
    expect(stderr).toMatch(
      /The unreadable spool link file was kept as .*3dfp-links\.json\.damaged-/,
    );
    expect(await savedLinks()).toHaveLength(1);
  });

  it("upgrades a version 1 book in place when nothing changes, filling its fingerprints and filament links", async () => {
    tdfp.spools = [serverSpool({ remaining_grams: 564, external_id: "spoolease:1" })];
    await mkdir(dirname(linkFile()), { recursive: true });
    const v1Link = {
      spoolease: "1",
      tdfp: "ABC123",
      agreed: { spoolease: 564, tdfp: 564 },
      tag: "04A1B2C3D4E5F6",
      linkedAt: "2026-11-01T10:00:00.000Z",
    };
    const other = { account: "someone-else", console: "elsewhere", links: [v1Link] };
    const account = accountId(TEST_API_KEY);
    const ours = { account, console: "127.0.0.1", links: [v1Link] };
    await writeFile(linkFile(), JSON.stringify({ version: 1, books: [other, ours] }), "utf-8");

    const { stdout } = await sync();
    expect(stdout).toMatch(/\nNothing to change\.\n$/);
    expect(writes()).toEqual([]);
    const saved = JSON.parse(await readFile(linkFile(), "utf-8"));
    expect(saved.version).toBe(2);
    expect(saved.books[0]).toMatchObject({ account: "someone-else", links: [v1Link] });
    expect(saved.books[1]).toMatchObject({
      account,
      links: [
        {
          ...v1Link,
          fingerprint: {
            slicerFilament: "P4840583",
            addedTime: null,
            filamentId: 101,
            spooleaseGrams: 564,
            tdfpGrams: 564,
          },
        },
      ],
      filaments: [{ code: "P4840583", filamentId: 101, how: "linked" }],
    });
  });

  it("refuses with exit 2 a link file a newer bambu-hando wrote, planning and writing nothing", async () => {
    await mkdir(dirname(linkFile()), { recursive: true });
    const newer = JSON.stringify({ version: 3, books: [] });
    await writeFile(linkFile(), newer, "utf-8");
    const { code, stdout, stderr } = await sync("--yes");
    expect({ code, stdout }).toEqual({ code: 2, stdout: "" });
    expect(stderr).toBe(
      "bambu-hando: error: the spool link file ~/.config/bambu-hando/3dfp-links.json was made by a newer bambu-hando (version 3): update bambu-hando to use it\n",
    );
    expect(writes()).toEqual([]);
    expect(await readFile(linkFile(), "utf-8")).toBe(newer);
  });

  it("refuses with exit 2 while another sync holds the lock, reading and writing nothing", async () => {
    const lock = join(configDir(process.platform, home, {}), "3dfp-sync.lock");
    await mkdir(dirname(lock), { recursive: true });
    // The parent process is alive: it stands for another run holding the lock.
    await writeFile(lock, `${process.ppid}\n`, "utf-8");
    const before = tdfp.requests.length;
    const { code, stdout, stderr } = await sync("--yes");
    expect({ code, stdout }).toEqual({ code: 2, stdout: "" });
    expect(stderr).toBe(
      `bambu-hando: error: another bambu-hando sync or import is running (pid ${process.ppid}): try again once it's done (if no bambu-hando is running, delete ~/.config/bambu-hando/3dfp-sync.lock)\n`,
    );
    expect(tdfp.requests.length).toBe(before);
    expect(spoolease.requests.filter((r) => r.path === "/api/spools")).toEqual([]);
    await expect(stat(linkFile())).rejects.toThrow();
    expect(await readFile(lock, "utf-8")).toBe(`${process.ppid}\n`);
  });

  it("releases the lock when it's done, and when it fails", async () => {
    const lock = join(configDir(process.platform, home, {}), "3dfp-sync.lock");
    expect((await sync("--yes")).code).toBe(0);
    await expect(stat(lock)).rejects.toThrow();
    tdfp.quota.remaining = 0;
    expect((await sync("--yes", "--refresh")).code).toBe(2);
    await expect(stat(lock)).rejects.toThrow();
  });

  it("applies without asking with --yes", async () => {
    expect((await sync("--yes")).code).toBe(0);
    expect(asked).toEqual([]);
    expect(writes()).toHaveLength(1);
  });

  it("takes SpoolEase's weight on a first link, even when 3DFP's is lower", async () => {
    tdfp.spools = [serverSpool({ remaining_grams: 400 })];
    const { stdout } = await sync("--yes");
    expect(stdout).toContain(
      "          weight 400 → 564 g, from SpoolEase; tag and SpoolEase ID written to 3DFP",
    );
    expect(writes()).toEqual([
      [
        "PATCH",
        "/api/v1/my/spools",
        [
          {
            short_code: "ABC123",
            remaining_grams: 564,
            bambu_tag_id: "04A1B2C3D4E5F6",
            external_id: "spoolease:1",
          },
        ],
      ],
    ]);
  });

  it("rebuilds lost links from the SpoolEase IDs 3DFP keeps, and points 3DFP-only spools at import", async () => {
    tdfp.spools.push(
      serverSpool({ short_code: "XYZ789", brand: "eSUN", material: "PLA", color: "Black" }),
    );
    await sync("--yes");
    await writeFile(linkFile(), "{}", "utf-8");
    // A renamed color no longer fits by name; the ID still says whose spool it is.
    const first = tdfp.spools[0];
    if (first) first.color = "Sunflower";
    const { stdout } = await sync("--dry-run");
    expect(stdout).toContain(
      "Link      #1 Sunlu PETG 2.0 Vivid Yellow ↔ ABC123 Sunlu PETG Sunflower (3DFP keeps its SpoolEase ID)",
    );
    expect(stdout).toContain(
      "3DFP only XYZ789 eSUN PLA Black: no SpoolEase spool fits: bring it in with `bambu-hando 3dfp import XYZ789`",
    );
  });

  it("clears the SpoolEase ID on 3DFP when unlinking", async () => {
    await sync("--yes");
    const { stdout } = await sync("--yes", "--unlink", "1");
    expect(stdout).toContain("Unlink    #1 ↔ ABC123: as asked; SpoolEase ID cleared on 3DFP");
    expect(tdfp.spools[0]?.external_id).toBeNull();
  });

  it("clears what a moved link left on the old 3DFP spool when that update didn't go through", async () => {
    await sync("--yes");
    tdfp.spools.push(serverSpool({ short_code: "DEF456", remaining_grams: 1000 }));
    tdfp.replies["PATCH /api/v1/my/spools"] = { status: 500, body: { error: "down" } };
    expect((await sync("--yes", "--refresh", "--link", "1=DEF456")).code).toBe(1);
    delete tdfp.replies["PATCH /api/v1/my/spools"];
    // 3DFP's list names no tag: ABC123's is read first. Another spool's stays.
    const abc = tdfp.spools.find((spool) => spool.short_code === "ABC123");
    if (abc) abc.bambu_tag_id = "0BADBEEF";
    const other = await sync("--dry-run", "--refresh");
    expect(other.stdout).toContain("Read the tags of 1 3DFP spool (1 API call).");
    expect(other.stdout).toContain(
      "Clean up  ABC123 Sunlu PETG Vivid Yellow: SpoolEase ID #1 cleared, #1 is linked to DEF456 now",
    );
    // #1's goes.
    if (abc) {
      abc.bambu_tag_id = "04A1B2C3D4E5F6";
      abc.updated_at = new Date(Date.parse(abc.updated_at) + 1000).toISOString();
    }
    const asked = await sync("--dry-run", "--refresh");
    expect(asked.stdout).toContain("Read the tags of 1 3DFP spool (1 API call).");
    expect(asked.stdout).toContain(
      "Clean up  ABC123 Sunlu PETG Vivid Yellow: SpoolEase ID #1 and its tag cleared, #1 is linked to DEF456 now (an earlier sync's update of it didn't go through)",
    );
    expect(asked.stdout).not.toContain("Duplicate");
    const before = writes().length;
    expect((await sync("--yes")).code).toBe(0);
    // The new link's update, sent again, and the clean-up.
    const [sent] = writes().slice(before);
    expect(sent?.[2]).toEqual([
      expect.objectContaining({ short_code: "DEF456", external_id: "spoolease:1" }),
      { short_code: "ABC123", external_id: null, bambu_tag_id: null },
    ]);
    expect(await savedLinks()).toMatchObject([{ spoolease: "1", tdfp: "DEF456" }]);
    const again = await sync("--dry-run", "--refresh");
    expect(again.stdout).not.toContain("Clean up");
  });

  it("asks for a weigh when only 3DFP's weight moved since they agreed", async () => {
    await sync("--yes");
    tdfp.spools = [
      serverSpool({
        remaining_grams: 400,
        bambu_tag_id: "04A1B2C3D4E5F6",
        external_id: "spoolease:1",
      }),
    ];
    const before = writes().length;
    const { stdout } = await sync("--yes", "--refresh");
    expect(stdout).toContain(
      "SpoolEase 564 g, 3DFP 400 g: put it on SpoolEase's scale (only the scale sets SpoolEase's weight)",
    );
    expect(writes()).toHaveLength(before);
  });

  const searches = () => tdfp.requests.filter((r) => r.path === "/api/v1/filaments");

  it("searches 3DFP for a spool's line when nothing in the catalog fits it, and offers to add it", async () => {
    tdfp.spools = [];
    const first = await sync("--dry-run");
    expect(first.stdout).toContain(
      'Searched 3DFP for "Sunlu PETG", which nothing in the catalog fit (1 API call): 1 filament.\n',
    );
    expect(first.stdout).toContain(
      "Add       #1 Sunlu PETG 2.0 Vivid Yellow to 3DFP as #101 Sunlu PETG Vivid Yellow at 564 g, with its tag",
    );
    const { code } = await sync("--yes");
    expect(code).toBe(0);
    expect(searches()).toHaveLength(1);
    expect(writes()).toEqual([
      [
        "POST",
        "/api/v1/my/spools",
        {
          filament_id: 101,
          remaining_grams: 564,
          bambu_tag_id: "04A1B2C3D4E5F6",
          external_id: "spoolease:1",
        },
      ],
    ]);
  });

  it("offers to add a SpoolEase spool to 3DFP once the catalog knows its filament", async () => {
    tdfp.spools = [];
    tdfp.filaments = [serverFilament({ id: 102, color: "Black", rgb: "#000000" })];
    const first = await sync("--dry-run");
    expect(first.stdout).toContain(
      'Choose    #1 Sunlu PETG 2.0 Vivid Yellow: not on 3DFP, and no catalog filament fits: find it with `bambu-hando 3dfp search --online "Sunlu PETG 2.0 Vivid Yellow"`, then --add 1=<filament>',
    );
    expect((await sync("--dry-run")).stdout).not.toContain("Searched 3DFP");
    expect(searches()).toHaveLength(1);

    tdfp.filaments = [serverFilament()];

    expect(
      (await main(["3dfp", "search", "--online", "Sunlu PETG Vivid Yellow"], {
        stdout: () => {},
        stderr: () => {},
      })) as number,
    ).toBe(0);
    const { code, stdout } = await sync("--yes");
    expect(code).toBe(0);
    expect(stdout).toContain(
      "Add       #1 Sunlu PETG 2.0 Vivid Yellow to 3DFP as #101 Sunlu PETG Vivid Yellow at 564 g, with its tag",
    );
    expect(stdout).toContain("1 change: 1 API call");
    expect(writes()).toEqual([
      [
        "POST",
        "/api/v1/my/spools",
        {
          filament_id: 101,
          remaining_grams: 564,
          bambu_tag_id: "04A1B2C3D4E5F6",
          external_id: "spoolease:1",
        },
      ],
    ]);
    expect(await savedLinks()).toMatchObject([
      { spoolease: "1", tdfp: "NEW001", tag: "04A1B2C3D4E5F6" },
    ]);
    expect((await savedBook()).filaments).toEqual([
      { code: "P4840583", filamentId: 101, how: "added", at: "2026-11-15T13:00:00.000Z" },
    ]);
  });

  it("takes the user's pairing and unlinks on request", async () => {
    tdfp.spools = [
      serverSpool({ remaining_grams: 1000 }),
      serverSpool({ short_code: "DEF456", remaining_grams: 1000 }),
    ];
    const ambiguous = await sync("--dry-run");
    expect(ambiguous.stdout).toContain(
      "Choose    #1 Sunlu PETG 2.0 Vivid Yellow: several 3DFP spools fit (ABC123, DEF456): pick one with --link 1=<code>; the others are then offered to import",
    );

    await sync("--yes", "--link", "1=DEF456");
    expect(await savedLinks()).toMatchObject([{ spoolease: "1", tdfp: "DEF456" }]);

    const unlinked = await sync("--yes", "--unlink", "1");
    expect(unlinked.stdout).toContain("Unlink    #1 ↔ DEF456: as asked");
    expect(await savedLinks()).toEqual([]);
  });

  it("never adds back a spool deleted on 3DFP, asking while filament is left until answered", async () => {
    await sync("--yes");
    tdfp.spools = [];
    const first = await sync("--yes", "--refresh");
    expect(first.stdout).toContain(
      [
        "Unlink    #1 ↔ ABC123: 3DFilamentProfiles has no spool ABC123 any more",
        "Choose    #1 Sunlu PETG 2.0 Vivid Yellow: its 3DFP spool was deleted, with 564 g left here",
        "          --restore 1: add it to 3DFP again; --local 1: keep it on SpoolEase only",
      ].join("\n"),
    );
    const before = writes().length;
    const again = await sync("--yes", "--refresh");
    expect(again.stdout).toContain("its 3DFP spool was deleted, with 564 g left here");
    expect(again.stdout).toMatch(/\nNothing to change\.\n$/);
    expect(writes()).toHaveLength(before);

    const local = await sync("--yes", "--local", "1");
    expect(local.stdout).toContain(
      "Local     #1 Sunlu PETG 2.0 Vivid Yellow: kept off 3DFP, as answered",
    );
    expect(local.stdout).toContain("Done: 1 change applied (0 API calls");
    expect((await savedBook()).answers).toEqual([
      { kind: "deleted-on-3dfp", key: "spool:1@", at: "2026-11-15T13:00:00.000Z" },
      { kind: "local-only", key: "spool:1@", at: "2026-11-15T13:00:00.000Z" },
    ]);
    expect(writes()).toHaveLength(before);
  });

  it("asks about a spool deleted in SpoolEase, keeping its link, and sets 3DFP's to 0 g once used up", async () => {
    await sync("--yes");
    spoolease.spools = [];
    const asked = await sync("--yes");
    expect(asked.stdout).toContain(
      [
        "Choose    #1 ↔ ABC123 Sunlu PETG Vivid Yellow: SpoolEase has no spool #1 any more (564 g left at the last sync)",
        "          --used-up 1: used up or given away (3DFP set to 0 g); --restore 1: deleted by mistake (then `bambu-hando 3dfp import ABC123`); --keep 1: keep 3DFP's as it is",
      ].join("\n"),
    );
    expect(await savedLinks()).toMatchObject([{ spoolease: "1", tdfp: "ABC123" }]);

    const before = writes().length;
    const { stdout } = await sync("--yes", "--used-up", "1");
    expect(stdout).toContain(
      "Unlink    #1 ↔ ABC123: SpoolEase has no spool #1 any more, used up; set to 0 g on 3DFP, SpoolEase ID cleared on 3DFP",
    );
    expect(writes().slice(before)).toEqual([
      [
        "PATCH",
        "/api/v1/my/spools",
        [{ short_code: "ABC123", remaining_grams: 0, external_id: null }],
      ],
    ]);
    expect(await savedLinks()).toEqual([]);
    expect((await savedBook()).answers).toEqual([
      { kind: "used-up", key: "tdfp:ABC123", at: "2026-11-15T13:00:00.000Z" },
    ]);
    const after = await sync("--yes", "--refresh");
    expect(after.stdout).not.toContain("ABC123");
  });

  describe("the Overture case: an old and a new formula under one name, 3DFP knowing only the new", () => {
    const oldFormula = () => seSpool({ id: "2", slicer_filament: "POLD", tag_id: "" });
    const searchCatalog = async () =>
      expect(
        await main(["3dfp", "search", "--online", "Sunlu PETG Vivid Yellow"], {
          stdout: () => {},
          stderr: () => {},
        }),
      ).toBe(0);

    it("tells them apart with --distinct, then keeps the old formula off 3DFP with --local", async () => {
      spoolease.spools = [seSpool({ slicer_filament: "PNEW" }), oldFormula()];
      await searchCatalog();
      const first = await sync("--dry-run");
      expect(first.stdout).toContain(
        [
          "Choose    #2 Sunlu PETG 2.0 Vivid Yellow: 3DFP spool ABC123 fits it and #1: --link 2=ABC123 links this one, and the others are then offered as new 3DFP spools",
          "          or --distinct 2=ABC123 if ABC123 is another filament (a different formula, say); --duplicate 1=2 if #1 is this spool entered twice",
        ].join("\n"),
      );

      const told = await sync("--yes", "--distinct", "2=ABC123");
      expect(told.stdout).toContain("Link      #1 Sunlu PETG 2.0 Vivid Yellow ↔ ABC123");
      expect(told.stdout).toContain(
        "Choose    #2 Sunlu PETG 2.0 Vivid Yellow: not on 3DFP, and no catalog filament fits",
      );
      const local = await sync("--yes", "--local", "2");
      expect(local.stdout).toContain(
        "Local     #2 Sunlu PETG 2.0 Vivid Yellow: kept off 3DFP, as answered",
      );
      expect((await savedBook()).answers).toEqual([
        { kind: "distinct", key: "code:POLD|filament:101", at: "2026-11-15T13:00:00.000Z" },
        { kind: "local-only", key: "code:POLD", at: "2026-11-15T13:00:00.000Z", seen: [] },
      ]);

      // Another spool of the old formula stays off 3DFP too, with nothing asked.
      spoolease.spools = [...spoolease.spools, seSpool({ id: "3", slicer_filament: "POLD" })];
      const later = await sync("--yes");
      expect(later.stdout).toContain("Local     #3 Sunlu PETG 2.0 Vivid Yellow: kept off 3DFP");
      expect(later.stdout).toMatch(/\nNothing to change\.\n$/);
    });

    it("asks about the old formula once the new one is linked, and adds it as the nearest with a note", async () => {
      spoolease.spools = [seSpool({ slicer_filament: "PNEW" })];
      await searchCatalog();
      await sync("--yes");
      spoolease.spools = [...spoolease.spools, oldFormula()];
      const asked = await sync("--dry-run");
      expect(asked.stdout).toContain(
        [
          "Choose    #2 Sunlu PETG 2.0 Vivid Yellow: fits #101 Sunlu PETG Vivid Yellow, which custom filament PNEW already is: the same name for another filament?",
          "          --same 2=101: the same filament; --local 2: keep its custom filament off 3DFP; or --add 2=<filament> --note 2=<text> as the nearest",
        ].join("\n"),
      );
      const before = writes().length;
      const { stdout } = await sync(
        "--yes",
        "--add",
        "2=101",
        "--note",
        "2=old formula, before 2025",
      );
      expect(stdout).toContain(
        'Add       #2 Sunlu PETG 2.0 Vivid Yellow to 3DFP as #101 Sunlu PETG Vivid Yellow at 564 g, notes "old formula, before 2025"',
      );
      expect(writes().slice(before)).toEqual([
        [
          "POST",
          "/api/v1/my/spools",
          {
            filament_id: 101,
            remaining_grams: 564,
            external_id: "spoolease:2",
            notes: "old formula, before 2025",
          },
        ],
      ]);
    });
  });

  it("asks when a linked spool's filament changes, and keeps the link with --keep", async () => {
    await sync("--yes");
    spoolease.spools = [seSpool({ slicer_filament: "P9" })];
    const asked = await sync("--yes");
    expect(asked.stdout).toContain(
      [
        "Choose    #1 Sunlu PETG 2.0 Vivid Yellow ↔ ABC123 Sunlu PETG Vivid Yellow: the filament changed since they were linked (SpoolEase's custom filament P4840583 → P9)",
        "          --keep 1: the link is right; --forget 1: unlink them, they're different filaments",
      ].join("\n"),
    );
    expect(await savedLinks()).toMatchObject([{ spoolease: "1", tdfp: "ABC123" }]);

    await sync("--yes", "--keep", "1");
    expect((await savedBook()).filaments).toEqual([
      { code: "P4840583", filamentId: 101, how: "linked", at: "2026-11-15T13:00:00.000Z" },
      { code: "P9", filamentId: 101, how: "answered", at: "2026-11-15T13:00:00.000Z" },
    ]);
    expect(await savedLinks()).toMatchObject([{ fingerprint: { slicerFilament: "P9" } }]);
    expect((await sync("--yes")).stdout).toMatch(/\nNothing to change\.\n$/);
  });

  it("replaces a 3DFP spool whose filament changed with --replace: a new spool, the old at 0 g", async () => {
    await sync("--yes");
    tdfp.spools = [
      serverSpool({
        filament_id: 202,
        remaining_grams: 564,
        bambu_tag_id: "04A1B2C3D4E5F6",
        external_id: "spoolease:1",
      }),
    ];
    const asked = await sync("--dry-run", "--refresh");
    expect(asked.stdout).toContain(
      "--keep 1: the link is right; --replace 1: a new 3DFP spool of #101 for it, ABC123 set to 0 g (2 API calls); --forget 1: unlink them, they're different filaments",
    );
    const before = writes().length;
    const { code, stdout } = await sync("--yes", "--replace", "1");
    expect(code).toBe(0);
    expect(stdout).toContain(
      "Replace   #1 Sunlu PETG 2.0 Vivid Yellow ↔ ABC123: a new 3DFP spool of filament #101 at 564 g, with its tag; ABC123 set to 0 g",
    );
    expect(writes().slice(before)).toEqual([
      [
        "POST",
        "/api/v1/my/spools",
        {
          filament_id: 101,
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
    expect(await savedLinks()).toMatchObject([{ spoolease: "1", tdfp: "NEW001" }]);
  });

  it("leaves a spool entered twice alone with --duplicate, naming the record to delete", async () => {
    spoolease.spools = [seSpool(), seSpool({ id: "2", tag_id: "" })];
    const { stdout } = await sync("--yes", "--duplicate", "2=1");
    expect(stdout).toContain("Link      #1 Sunlu PETG 2.0 Vivid Yellow ↔ ABC123");
    expect(stdout).toContain(
      "Duplicate #2 Sunlu PETG 2.0 Vivid Yellow: the same spool as #1: delete #2 in SpoolEase by hand",
    );
    expect((await savedBook()).answers).toEqual([
      { kind: "duplicate", key: "spool:2@|spool:1@", at: "2026-11-15T13:00:00.000Z" },
    ]);
  });

  it("syncs only the spools given with --only, leaving the others' links and 3DFP spools alone", async () => {
    await sync("--yes");
    const linked = await savedLinks();
    spoolease.spools = [
      seSpool({ weight_current: "700" }),
      seSpool({
        id: "2",
        tag_id: "",
        color_name: "Black",
        color_code: "000000FF",
        slicer_filament: "PBLACK",
      }),
    ];
    tdfp.filaments = [
      serverFilament(),
      serverFilament({ id: 202, color: "Black", rgb: "#000000" }),
    ];
    expect(
      await main(["3dfp", "search", "--online", "Sunlu PETG Black"], {
        stdout: () => {},
        stderr: () => {},
      }),
    ).toBe(0);
    const before = writes().length;
    const { stdout } = await sync("--yes", "--only", "2");
    expect(stdout).toContain("Only #2: every other spool is left as it is.");
    expect(stdout).not.toContain("#1 ");
    expect(writes().slice(before)).toMatchObject([
      ["POST", "/api/v1/my/spools", { filament_id: 202, external_id: "spoolease:2" }],
    ]);
    expect(await savedLinks()).toMatchObject([linked[0], { spoolease: "2", tdfp: "NEW001" }]);
  });

  describe("several spools of one filament", () => {
    const twins = () => {
      spoolease.spools = [
        seSpool({ id: "1", tag_id: "04AA00000000AA" }),
        seSpool({ id: "2", tag_id: "04BB00000000BB" }),
      ];
      tdfp.spools = [
        serverSpool({ short_code: "ABC123", remaining_grams: 564, bambu_tag_id: "04BB00000000BB" }),
        serverSpool({ short_code: "DEF456", remaining_grams: 564, bambu_tag_id: "04AA00000000AA" }),
      ];
    };
    const tagReads = () =>
      tdfp.requests.filter((r) => r.method === "GET" && /^\/api\/v1\/my\/spools\/./.test(r.path));

    it("reads the 3DFP tags nothing else could stand in for, once, and pairs by them", async () => {
      twins();
      const { code, stdout } = await sync("--dry-run");
      expect(code).toBe(0);
      expect(stdout).toContain("Read the tags of 2 3DFP spools (2 API calls).\n");
      expect(stdout).toContain(
        "Link      #1 Sunlu PETG 2.0 Vivid Yellow ↔ DEF456 Sunlu PETG Vivid Yellow (same tag)",
      );
      expect(stdout).toContain(
        "Link      #2 Sunlu PETG 2.0 Vivid Yellow ↔ ABC123 Sunlu PETG Vivid Yellow (same tag)",
      );
      expect(tagReads().map((r) => r.path)).toEqual([
        "/api/v1/my/spools/ABC123",
        "/api/v1/my/spools/DEF456",
      ]);
      const again = await sync("--dry-run");
      expect(again.stdout).not.toContain("Read the tags");
      expect(again.stdout).toContain("(same tag)");
      expect(tagReads()).toHaveLength(2);
    });

    it("leaves them asked, never guessed, when the quota can't cover the reads", async () => {
      twins();
      tdfp.quota.remaining = 1;
      const { code, stdout } = await sync("--yes");
      expect(code).toBe(0);
      expect(stdout).toContain(
        "Tags not read: the monthly 3DFilamentProfiles API quota is used up until 2026-12-01 00:00 UTC. The spools below stay asked, and a clean-up waiting on one waits.\n",
      );
      expect(stdout).toContain("Choose    #1 Sunlu PETG 2.0 Vivid Yellow: several 3DFP spools fit");
      expect(tagReads()).toEqual([]);
      expect(writes()).toEqual([]);
    });

    it("shows what tells them apart, and pairs them any way with --pair-any", async () => {
      spoolease.spools = [
        seSpool({ id: "1", tag_id: "", assigned_location: "Shelf" }),
        seSpool({ id: "2", tag_id: "", weight_current: "755", added_time: "99999999999999999" }),
      ];
      tdfp.spools = [
        serverSpool({ short_code: "ABC123", remaining_grams: 564, location: "Shelf" }),
        serverSpool({ short_code: "DEF456", remaining_grams: 565, location: "Shelf" }),
      ];
      const asked = await sync("--dry-run");
      expect(asked.stdout).toContain(
        "          #1: 564 g, belongs on Shelf; ABC123: 564 g, on Shelf; DEF456: 565 g, on Shelf\n",
      );
      expect(asked.stdout).toContain("--pair-any 1 pairs them any way");
      const { code, stdout } = await sync("--yes", "--pair-any", "1");
      expect(code).toBe(0);
      expect(stdout).toContain("↔ ABC123 Sunlu PETG Vivid Yellow (paired any way, as answered)");
      expect((await savedLinks()).map((l: { tdfp: string }) => l.tdfp).sort()).toEqual([
        "ABC123",
        "DEF456",
      ]);
    });
  });

  it("refuses an answer no question asks for", async () => {
    expect(await sync("--dry-run", "--used-up", "1")).toMatchObject({
      code: 2,
      stderr: "bambu-hando: error: #1 has no question that --used-up answers\n",
    });
  });

  it("stops before sending anything when the quota can't cover the plan", async () => {
    tdfp.quota.remaining = 1;
    const { code, stderr } = await sync("--yes");
    expect(code).toBe(2);
    expect(stderr).toBe(
      "bambu-hando: error: the monthly 3DFilamentProfiles API quota is used up until 2026-12-01 00:00 UTC\n",
    );
    expect(writes()).toEqual([]);
  });

  it("refuses choices and arguments it can't use", async () => {
    for (const args of [
      ["--link", "1"],
      ["--add", "1=abc"],
      ["--unlink", ""],
      ["--same", "1=x"],
      ["--same", "1=0"],
      ["--add", "1=0"],
      ["--note", "1"],
      ["--note", `1=${"x".repeat(501)}`],
      ["extra"],
    ]) {
      const { code, stderr } = await sync("--dry-run", ...args);
      expect(code).toBe(2);
      expect(stderr).toContain("Usage: bambu-hando 3dfp sync");
    }
    expect(await sync("--dry-run", "--link", "9=ABC123")).toMatchObject({
      code: 2,
      stderr: "bambu-hando: error: SpoolEase has no spool #9\n",
    });
    expect((await sync("--dry-run", "extra")).stderr).not.toContain("extra");
  });

  it("refuses a key typed as an argument, without repeating it", async () => {
    for (const args of [["3dfp_LEAKME"], ["--3dfp_LEAKME"]]) {
      const { code, stderr } = await sync("--dry-run", ...args);
      expect(code).toBe(2);
      expect(stderr).toContain("shell history");
      expect(stderr).not.toContain("LEAKME");
    }
  });

  /** The sync with no console flags at all, so only what was saved can say where the console is. */
  async function bareSync(...args: string[]): Promise<{ code: number; output: string }> {
    let output = "";
    const io = { stdout: (t: string) => (output += t), stderr: (t: string) => (output += t) };
    const code = await main(["3dfp", "sync", "--dry-run", ...args], io);
    expect(output).not.toContain(TEST_SECURITY_KEY);
    return { code, output };
  }

  it("finds the console as every command does: tui.json's address with its port, the key from the environment", async () => {
    vi.stubEnv("SPOOLEASE_HOST", "");
    await installSpoolEaseConfig(home, { address: "192.0.2.1", security_key: "WRONG" });
    await rememberConsole({ host: "127.0.0.1", port: spoolease.port });
    expect(await bareSync()).toMatchObject({ code: 0 });
    expect(spoolease.requests[0]?.path).toBe("/api/test-key");
  });

  it("never sends BambuStudio's key to the console saved in Settings", async () => {
    vi.stubEnv("SPOOLEASE_HOST", "");
    vi.stubEnv("SPOOLEASE_SECURITY_KEY", "");
    await installSpoolEaseConfig(home, { address: "192.0.2.1", security_key: TEST_SECURITY_KEY });
    await rememberConsole({ host: "127.0.0.1", port: spoolease.port });
    expect((await bareSync()).output).toMatch(/SpoolEase host and security key are required/);
    expect(spoolease.requests).toEqual([]);
  });

  it.skipIf(!privateKeyringSupported)(
    "takes the key for BambuStudio's console from the keyring when BambuStudio has none",
    async () => {
      vi.stubEnv("SPOOLEASE_HOST", "");
      vi.stubEnv("SPOOLEASE_SECURITY_KEY", "");
      await installSpoolEaseConfig(home, { address: "127.0.0.1", security_key: "" });
      await storeSecret(SECRETS.spoolease, TEST_SECURITY_KEY);
      expect(await bareSync("--spoolease-port", String(spoolease.port))).toMatchObject({
        code: 0,
      });
    },
  );

  it("lets --no-spoolease-https switch off an HTTPS saved in Settings", async () => {
    vi.stubEnv("SPOOLEASE_HOST", "");
    await rememberConsole({ host: "127.0.0.1", port: spoolease.port, https: true });
    expect((await sync("--dry-run")).code).not.toBe(0);
    expect(await sync("--dry-run", "--no-spoolease-https")).toMatchObject({ code: 0 });
  });

  it("needs the SpoolEase console, and its key to work", async () => {
    vi.stubEnv("SPOOLEASE_HOST", "");
    expect((await sync("--dry-run")).stderr).toMatch(
      /SpoolEase host and security key are required/,
    );
    vi.stubEnv("SPOOLEASE_HOST", "127.0.0.1");
    vi.stubEnv("SPOOLEASE_SECURITY_KEY", "WRONGKEY");
    expect(await sync("--dry-run")).toMatchObject({
      code: 2,
      stderr: "SpoolEase key validation failed\n",
    });
    expect(tdfp.requests).toEqual([]);
  });

  it("prints its help", async () => {
    const { code, stdout } = await sync("--help");
    expect(code).toBe(0);
    expect(stdout).toMatch(/^Usage: bambu-hando 3dfp sync \[options\]/);
  });
});
