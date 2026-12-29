// ABOUTME: Tests for the local file linking SpoolEase spools to 3DFilamentProfiles spools.
// ABOUTME: One book of links per 3DFP account and SpoolEase console; others in the file are kept untouched.

import { chmod, copyFile, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import {
  type FilamentLink,
  type LinkBook,
  loadBook,
  loadLinks,
  NewerLinkBookError,
  NO_FINGERPRINT,
  recordFilamentLinks,
  type SpoolLink,
  saveBook,
  saveLinks,
} from "../src/spoolLinks.js";

const link = (overrides: Partial<SpoolLink> = {}): SpoolLink => ({
  spoolease: "1",
  tdfp: "ABC123",
  agreed: { spoolease: 564, tdfp: 564 },
  tag: "04A1B2C3D4E5F6",
  linkedAt: "2026-11-15T13:00:00.000Z",
  fingerprint: NO_FINGERPRINT,
  ...overrides,
});

describe("spool links", () => {
  let path: string;

  beforeEach(async () => {
    path = join(await mkdtemp(join(tmpdir(), "bh-links-")), "nested", "3dfp-links.json");
  });

  it("starts with no links when there's no file", async () => {
    expect(await loadLinks(path, "acct1", "console-a")).toEqual({
      links: [],
      cleanups: [],
      warning: null,
      linkedElsewhere: new Set(),
    });
  });

  it("saves the links and reads them back, readable only by the owner", async () => {
    expect(await saveLinks(path, "acct1", "console-a", [link()])).toBeNull();
    expect(await loadLinks(path, "acct1", "console-a")).toEqual({
      links: [link()],
      cleanups: [],
      warning: null,
      linkedElsewhere: new Set(),
    });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  it("keeps each account and console's links apart", async () => {
    await saveLinks(path, "acct1", "console-a", [link()]);
    await saveLinks(path, "acct2", "console-a", [link({ tdfp: "XYZ789" })]);
    await saveLinks(path, "acct1", "console-b", [link({ spoolease: "7" })]);
    expect((await loadLinks(path, "acct1", "console-a")).links).toEqual([link()]);
    expect((await loadLinks(path, "acct2", "console-a")).links).toEqual([link({ tdfp: "XYZ789" })]);
    expect((await loadLinks(path, "acct1", "console-b")).links).toEqual([link({ spoolease: "7" })]);
  });

  it("names the 3DFP spools the account links to other consoles' spools", async () => {
    await saveLinks(path, "acct1", "console-a", [link()]);
    await saveLinks(path, "acct1", "console-b", [link({ tdfp: "BBB222" })]);
    await saveLinks(path, "acct2", "console-c", [link({ tdfp: "CCC333" })]);
    expect((await loadLinks(path, "acct1", "console-a")).linkedElsewhere).toEqual(
      new Set(["BBB222"]),
    );
  });

  it("replaces a book's links when saved again", async () => {
    await saveLinks(path, "acct1", "console-a", [link(), link({ spoolease: "2", tdfp: "DEF456" })]);
    await saveLinks(path, "acct1", "console-a", [link({ agreed: null })]);
    expect((await loadLinks(path, "acct1", "console-a")).links).toEqual([link({ agreed: null })]);
    expect(JSON.parse(await readFile(path, "utf-8")).books).toHaveLength(1);
  });

  it("warns and starts over from a damaged file", async () => {
    await saveLinks(path, "acct1", "console-a", [link()]);
    await writeFile(path, "{not json", "utf-8");
    const loaded = await loadLinks(path, "acct1", "console-a");
    expect(loaded.links).toEqual([]);
    expect(loaded.warning).toMatch(
      /^the spool link file .* can't be read: starting with no links; it will be set aside, not overwritten$/,
    );
  });

  it("sets a damaged file aside instead of overwriting the other books in it", async () => {
    await saveLinks(path, "acct2", "console-a", [link()]);
    await writeFile(
      path,
      '{"books": [{"account": "acct2", "console": "console-a", "links": [',
      "utf-8",
    );
    const kept = await saveLinks(path, "acct1", "console-a", [link({ tdfp: "XYZ789" })]);
    expect(kept).toMatch(/3dfp-links\.json\.damaged-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d/);
    expect(await readFile(kept ?? "", "utf-8")).toContain('"account": "acct2"');
    expect(await loadLinks(path, "acct1", "console-a")).toEqual({
      links: [link({ tdfp: "XYZ789" })],
      cleanups: [],
      warning: null,
      linkedElsewhere: new Set(),
    });
  });

  it("treats a file it can't open as damaged, not as missing", async () => {
    await saveLinks(path, "acct2", "console-a", [link()]);
    await chmod(path, 0o000);
    expect((await loadLinks(path, "acct1", "console-a")).warning).toMatch(/can't be read/);
    const kept = await saveLinks(path, "acct1", "console-a", []);
    expect(kept).not.toBeNull();
    await chmod(kept ?? "", 0o600);
    expect(JSON.parse(await readFile(kept ?? "", "utf-8")).books).toEqual([
      {
        account: "acct2",
        console: "console-a",
        links: [link()],
        filaments: [],
        brandAliases: [],
        answers: [],
        locations: [],
        cleanups: [],
      },
    ]);
  });

  it("drops entries that aren't links", async () => {
    const book = {
      account: "acct1",
      console: "console-a",
      links: [
        link(),
        { spoolease: 3 },
        null,
        link({ spoolease: "2", agreed: { spoolease: "x" } as never }),
      ],
    };
    await saveLinks(path, "acct1", "console-a", []);
    await writeFile(path, JSON.stringify({ version: 1, books: [book] }), "utf-8");
    expect((await loadLinks(path, "acct1", "console-a")).links).toEqual([
      link(),
      link({ spoolease: "2", agreed: null }),
    ]);
  });
});

const FIXTURES = join(import.meta.dirname, "fixtures");

const filamentLink = (overrides: Partial<FilamentLink> = {}): FilamentLink => ({
  code: "P4840583",
  filamentId: 101,
  how: "linked",
  at: "2026-11-15T13:00:00.000Z",
  ...overrides,
});

/** A book using every part of version 2. */
const fullBook = (): LinkBook => ({
  links: [
    link({
      fingerprint: {
        slicerFilament: "P4840583",
        addedTime: 1_731_600_000,
        filamentId: 101,
        spooleaseGrams: 564,
        tdfpGrams: 564,
        labelGrams: 1000,
      },
    }),
    link({ spoolease: "2", tdfp: "DEF456", agreed: null, tag: null }),
  ],
  filaments: [
    filamentLink(),
    filamentLink({ code: "P1234567", how: "imported" }),
    filamentLink({ code: "GFA00", filamentId: 7, how: "added" }),
    filamentLink({ code: "P2222222", filamentId: 8, how: "answered" }),
  ],
  brandAliases: [{ from: "overture3d", to: "overture" }],
  answers: [
    { kind: "distinct", key: "code:P9999999|filament:3", at: "2026-11-20T10:00:00.000Z" },
    {
      kind: "local-only",
      key: "code:P9999999",
      at: "2026-11-20T10:00:00.000Z",
      seen: [3, 4],
    },
    { kind: "duplicate", key: "spool:4@|spool:5@", at: "2026-11-20T10:00:00.000Z" },
    { kind: "deleted-on-3dfp", key: "spool:7@1731600000", at: "2026-11-20T10:00:00.000Z" },
    { kind: "used-up", key: "tdfp:XYZ789", at: "2026-11-20T10:00:00.000Z" },
    { kind: "keep", key: "tdfp:UVW456", at: "2026-11-20T10:00:00.000Z" },
  ],
  locations: [{ spoolease: "Shelf A", tdfp: "Rack 1" }],
  cleanups: [
    { tdfp: "OLD001", spoolease: "1", tag: "0E8161A3;0E5F2EA3" },
    { tdfp: "OLD002", spoolease: "2", tag: null },
  ],
});

describe("link book version 2", () => {
  let path: string;

  beforeEach(async () => {
    path = join(await mkdtemp(join(tmpdir(), "bh-links-")), "3dfp-links.json");
  });

  it("migrates a version 1 book with every link, weight and tag kept", async () => {
    await copyFile(join(FIXTURES, "links-v1.json"), path);
    const a = await loadBook(path, "acct1", "console-a");
    expect(a.warning).toBeNull();
    expect(a.book).toEqual({
      links: [
        link(),
        link({
          spoolease: "2",
          tdfp: "DEF456",
          agreed: null,
          tag: null,
          linkedAt: "2026-11-16T09:30:00.000Z",
        }),
      ],
      filaments: [],
      brandAliases: [],
      answers: [],
      locations: [],
      cleanups: [],
    });
    expect(a.linkedElsewhere).toEqual(new Set(["GHI789"]));
    const b = await loadBook(path, "acct1", "console-b");
    expect(b.book.links).toEqual([
      link({
        spoolease: "7",
        tdfp: "GHI789",
        agreed: { spoolease: 120, tdfp: 118 },
        tag: "04FFFFFFFFFFFF",
        linkedAt: "2026-11-20T08:00:00.000Z",
      }),
    ]);
  });

  it("writes version 2 on the next save, keeping the other version 1 books", async () => {
    await copyFile(join(FIXTURES, "links-v1.json"), path);
    const { book } = await loadBook(path, "acct1", "console-a");
    expect(await saveBook(path, "acct1", "console-a", book)).toBeNull();
    const saved = JSON.parse(await readFile(path, "utf-8"));
    expect(saved.version).toBe(2);
    expect((await loadBook(path, "acct1", "console-a")).book).toEqual(book);
    expect((await loadBook(path, "acct1", "console-b")).book.links).toEqual([
      link({
        spoolease: "7",
        tdfp: "GHI789",
        agreed: { spoolease: 120, tdfp: 118 },
        tag: "04FFFFFFFFFFFF",
        linkedAt: "2026-11-20T08:00:00.000Z",
      }),
    ]);
  });

  it("round-trips a version 2 book exactly", async () => {
    await saveBook(path, "acct1", "console-a", fullBook());
    const first = await readFile(path, "utf-8");
    const loaded = await loadBook(path, "acct1", "console-a");
    expect(loaded.book).toEqual(fullBook());
    await saveBook(path, "acct1", "console-a", loaded.book);
    expect(await readFile(path, "utf-8")).toBe(first);
  });

  it("keeps the rest of the book when only the links are saved", async () => {
    await saveBook(path, "acct1", "console-a", fullBook());
    await saveLinks(path, "acct1", "console-a", [link()]);
    expect((await loadBook(path, "acct1", "console-a")).book).toEqual({
      ...fullBook(),
      links: [link()],
    });
  });

  it("starts a book it doesn't have empty", async () => {
    expect((await loadBook(path, "acct1", "console-a")).book).toEqual({
      links: [],
      filaments: [],
      brandAliases: [],
      answers: [],
      locations: [],
      cleanups: [],
    });
  });

  it("drops each damaged entry alone, keeping everything else", async () => {
    const good = fullBook();
    const book = {
      account: "acct1",
      console: "console-a",
      links: [
        ...good.links,
        { spoolease: "9" },
        link({
          spoolease: "10",
          fingerprint: {
            slicerFilament: 5,
            addedTime: "soon",
            filamentId: 101,
            spooleaseGrams: null,
            tdfpGrams: Number.NaN,
            labelGrams: "1 kg",
          } as never,
        }),
      ],
      filaments: [
        ...good.filaments,
        { code: "P7777777", filamentId: "101", how: "linked", at: "x" },
        { code: "", filamentId: 3, how: "linked", at: "x" },
        { code: "P6666666", filamentId: 3, how: "guessed", at: "x" },
        // One filament per code: a second entry for a code is damage.
        filamentLink({ filamentId: 202 }),
        null,
      ],
      brandAliases: [...good.brandAliases, { from: "sunlu" }, { from: "", to: "x" }, 3],
      answers: [
        ...good.answers,
        { kind: "maybe", key: "1", at: "x" },
        { kind: "keep", key: "", at: "x" },
        { kind: "keep", at: "x" },
      ],
      locations: [...good.locations, { spoolease: "Shelf B", tdfp: 4 }, "Shelf C"],
      cleanups: [
        ...good.cleanups,
        { tdfp: "OLD003" },
        { tdfp: "", spoolease: "1", tag: "0E8161A3" },
        { tdfp: "OLD004", spoolease: "1", tag: true },
        // One per 3DFP spool: a second entry for one is damage.
        { tdfp: "OLD001", spoolease: "9", tag: null },
      ],
    };
    await writeFile(path, JSON.stringify({ version: 2, books: [book] }), "utf-8");
    const loaded = await loadBook(path, "acct1", "console-a");
    expect(loaded.warning).toBeNull();
    expect(loaded.book).toEqual({
      ...good,
      links: [
        ...good.links,
        link({
          spoolease: "10",
          fingerprint: { ...NO_FINGERPRINT, filamentId: 101 },
        }),
      ],
    });
  });

  it("keeps only the filament ids of a local-only answer's list", async () => {
    const answer = { kind: "local-only", key: "code:P1", at: "x", seen: [3, "4", 0, null] };
    const book = { account: "acct1", console: "console-a", answers: [answer] };
    await writeFile(path, JSON.stringify({ version: 2, books: [book] }), "utf-8");
    expect((await loadBook(path, "acct1", "console-a")).book.answers).toEqual([
      { kind: "local-only", key: "code:P1", at: "x", seen: [3] },
    ]);
  });

  it("reads a part that isn't a list as empty", async () => {
    const book = { account: "acct1", console: "console-a", links: [link()], filaments: {} };
    await writeFile(path, JSON.stringify({ version: 2, books: [book] }), "utf-8");
    expect((await loadBook(path, "acct1", "console-a")).book).toEqual({
      links: [link()],
      filaments: [],
      brandAliases: [],
      answers: [],
      locations: [],
      cleanups: [],
    });
  });

  it("refuses a file from a newer bambu-hando, reading and writing nothing", async () => {
    const newer = JSON.stringify({ version: 3, books: [] });
    await writeFile(path, newer, "utf-8");
    await expect(loadBook(path, "acct1", "console-a")).rejects.toThrow(NewerLinkBookError);
    await expect(loadBook(path, "acct1", "console-a")).rejects.toThrow(
      /^the spool link file .*3dfp-links\.json was made by a newer bambu-hando \(version 3\): update bambu-hando to use it$/,
    );
    await expect(saveBook(path, "acct1", "console-a", fullBook())).rejects.toThrow(
      NewerLinkBookError,
    );
    await expect(saveLinks(path, "acct1", "console-a", [])).rejects.toThrow(NewerLinkBookError);
    expect(await readFile(path, "utf-8")).toBe(newer);
    expect(await readdir(dirname(path))).toEqual(["3dfp-links.json"]);
  });

  it("refuses a newer bambu-hando's file even when its shape is new too", async () => {
    const newer = JSON.stringify({ version: 3, accounts: [] });
    await writeFile(path, newer, "utf-8");
    await expect(loadBook(path, "acct1", "console-a")).rejects.toThrow(NewerLinkBookError);
    await expect(saveLinks(path, "acct1", "console-a", [])).rejects.toThrow(NewerLinkBookError);
    expect(await readFile(path, "utf-8")).toBe(newer);
    expect(await readdir(dirname(path))).toEqual(["3dfp-links.json"]);
  });

  it("reads the first of two books for one account and console, and saving leaves one", async () => {
    const book = (links: SpoolLink[]) => ({ account: "acct1", console: "console-a", links });
    const elsewhere = { account: "acct1", console: "console-b", links: [link({ tdfp: "BBB" })] };
    await writeFile(
      path,
      JSON.stringify({
        version: 2,
        books: [book([link()]), elsewhere, book([link({ spoolease: "2" })])],
      }),
      "utf-8",
    );
    expect((await loadBook(path, "acct1", "console-a")).book.links).toEqual([link()]);
    await saveLinks(path, "acct1", "console-a", [link({ spoolease: "3" })]);
    expect((await loadBook(path, "acct1", "console-a")).book.links).toEqual([
      link({ spoolease: "3" }),
    ]);
    const saved = JSON.parse(await readFile(path, "utf-8")).books;
    expect(saved.map((b: { console: string }) => b.console)).toEqual(["console-b", "console-a"]);
  });

  it("keeps a part given as undefined", async () => {
    await saveBook(path, "acct1", "console-a", fullBook());
    await saveBook(path, "acct1", "console-a", { links: undefined, filaments: [] });
    expect((await loadBook(path, "acct1", "console-a")).book).toEqual({
      ...fullBook(),
      filaments: [],
    });
  });

  it("drops a filament link to no filament, and reads a fingerprint's as unknown", async () => {
    const book = {
      account: "acct1",
      console: "console-a",
      links: [link({ fingerprint: { ...NO_FINGERPRINT, filamentId: 0 } })],
      filaments: [
        filamentLink({ filamentId: 0 }),
        filamentLink({ code: "P2", filamentId: -4 }),
        filamentLink({ code: "P3", filamentId: 1.5 }),
        filamentLink({ code: "P4" }),
      ],
    };
    await writeFile(path, JSON.stringify({ version: 2, books: [book] }), "utf-8");
    const loaded = (await loadBook(path, "acct1", "console-a")).book;
    expect(loaded.links).toEqual([link()]);
    expect(loaded.filaments).toEqual([filamentLink({ code: "P4" })]);
  });
});

describe("recordFilamentLinks", () => {
  it("adds codes it doesn't know, in order", () => {
    expect(
      recordFilamentLinks(
        [filamentLink()],
        [filamentLink({ code: "P1234567", filamentId: 5, how: "added" })],
      ),
    ).toEqual([filamentLink(), filamentLink({ code: "P1234567", filamentId: 5, how: "added" })]);
  });

  it("keeps a code's filament link as it was first made", () => {
    expect(
      recordFilamentLinks(
        [filamentLink()],
        [filamentLink({ filamentId: 202, at: "2026-12-01T00:00:00.000Z" }), filamentLink()],
      ),
    ).toEqual([filamentLink()]);
  });

  it("lets several codes share a filament, one link per code", () => {
    expect(
      recordFilamentLinks(
        [],
        [
          filamentLink(),
          filamentLink({ code: "P1234567", how: "imported" }),
          filamentLink({ filamentId: 202 }),
        ],
      ),
    ).toEqual([filamentLink(), filamentLink({ code: "P1234567", how: "imported" })]);
  });

  it("skips an empty code", () => {
    expect(recordFilamentLinks([], [filamentLink({ code: "" })])).toEqual([]);
  });

  it("skips a link to no filament, so a later real one isn't shut out", () => {
    expect(
      recordFilamentLinks([], [filamentLink({ filamentId: 0 }), filamentLink({ filamentId: 101 })]),
    ).toEqual([filamentLink({ filamentId: 101 })]);
  });
});
