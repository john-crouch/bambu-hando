// ABOUTME: Tests the Spools tab's 3DFP sync page update: opening and reading, answering in the dialog, applying.
// ABOUTME: Reads and applies are messages fed in here; the commands behind them are tested in tabSpoolsSyncCmds.

import { describe, expect, it } from "vitest";

import { press } from "../src/tui/core/keys.js";
import type { AppMsg, Ctx, Step, TabMsg } from "../src/tui/core/types.js";
import {
  busy,
  capturesText,
  hints,
  init,
  modal,
  type SpoolsModel,
  update,
} from "../src/tui/tabs/spools/model.js";
import { syncRows } from "../src/tui/tabs/spools/sync.js";
import { choicesOf } from "../src/tui/tabs/spools/syncRows.js";
import { filament, link, print } from "./syncFixtures.js";
import { consoleOf, makeCtx, runCmds, spool } from "./tabSpoolsFixtures.js";
import { basisOf, CLOSE, planOf, readyMsg, se, td } from "./tabSpoolsSyncFixtures.js";

const CTX = makeCtx({ resources: { console: consoleOf([spool({ id: "1" })]) } });

function start(ctx: Ctx = CTX): SpoolsModel {
  return init(ctx, { query: "" })[0];
}

function key(model: SpoolsModel, what: string, ctx: Ctx = CTX): Step<SpoolsModel> {
  return update(model, { type: "key", key: press(what) }, ctx);
}

function keys(model: SpoolsModel, what: string[], ctx: Ctx = CTX): SpoolsModel {
  return what.reduce((m, k) => key(m, k, ctx)[0], model);
}

const msg = (model: SpoolsModel, message: TabMsg, ctx: Ctx = CTX) => update(model, message, ctx);

/** The page open and read: two spools of one filament on each side, too close to call. */
function readPage(basis = basisOf(CLOSE.spoolease, CLOSE.tdfp), plan = planOf(basis)): SpoolsModel {
  const [opened] = key(start(), "right");
  return msg(opened, readyMsg(opened.sync.seq, basis, plan))[0];
}

const statuses = (model: SpoolsModel) =>
  syncRows(model.sync).map((row) => `${row.key} ${row.row.kind}${row.answered ? " answered" : ""}`);

/**
 * What a step's commands send the shell, leaving out the tab's own messages: those come from commands that plan again
 * (no API call), which are tested in tabSpoolsSyncCmds.
 */
async function sent(step: Step<SpoolsModel>): Promise<AppMsg[]> {
  return (await runCmds(step[1])).filter((message) => message.type !== "tab");
}

describe("opening the 3DFP sync page", () => {
  it("reads both sides once when → opens it, and ← goes back to the console's spools", () => {
    const [opened, cmds] = key(start(), "right");
    expect(opened).toMatchObject({ page: "sync", sync: { state: "reading", seq: 1 } });
    expect(cmds).toHaveLength(1);
    const back = keys(opened, ["left"]);
    expect(back.page).toBe("console");
    const [again, more] = key(back, "right");
    expect(again.page).toBe("sync");
    expect(more).toHaveLength(0);
  });

  it("lists the plan with its questions first, and says how to answer and apply", () => {
    const model = readPage();
    expect(model.sync.state).toBe("ready");
    expect(statuses(model)).toEqual(["spool:1 ambiguous", "spool:2 ambiguous"]);
    expect(hints(model, CTX).map((hint) => hint.keys)).toEqual(["↑↓", "enter", "m", "r", "←"]);
    expect(hints(model, CTX)[1]?.label).toBe("answer");
  });

  it("drops a read that a later one replaced", () => {
    const [opened] = key(start(), "right");
    const [reread] = key(msg(opened, readyMsg(1, basisOf(CLOSE.spoolease, CLOSE.tdfp)))[0], "r");
    expect(reread.sync.seq).toBe(2);
    const stale = msg(reread, readyMsg(1, basisOf([], [])))[0];
    expect(stale.sync.state).toBe("reading");
  });

  it("reads again for a deep link's spools, even when the page was read before (they may be new)", () => {
    const [deep, cmds] = update(
      readPage(),
      { type: "app/switchTab", tab: "spools", focus: "3dfp:12" },
      CTX,
    );
    expect(deep.sync).toMatchObject({ state: "reading", only: ["12"] });
    expect(cmds).toHaveLength(1);
  });

  it("opens on the spools a deep link names, planning them alone, and esc plans every spool", () => {
    const [model, cmds] = update(
      start(),
      { type: "app/switchTab", tab: "spools", focus: "3dfp:1,2" },
      CTX,
    );
    expect(model).toMatchObject({ page: "sync", sync: { only: ["1", "2"], state: "reading" } });
    expect(cmds).toHaveLength(1);
    const read = msg(model, readyMsg(model.sync.seq, basisOf(CLOSE.spoolease, CLOSE.tdfp)))[0];
    expect(hints(read, CTX).map((hint) => hint.keys)).toContain("esc");
    const [all, replans] = key(read, "esc");
    expect(all.sync).toMatchObject({ only: null, planning: true });
    expect(replans).toHaveLength(1);
  });

  it("says what to do without a console or a 3DFP key", () => {
    const unset = makeCtx({ values: { host: "" } });
    const [model, cmds] = key(start(unset), "right", unset);
    expect(cmds).toHaveLength(0);
    expect(hints(model, unset).map((hint) => hint.label)).toEqual(["open Settings", "spools"]);
    const [opened] = key(start(), "right");
    const failed = msg(opened, {
      type: "spools/syncFailed",
      seq: 1,
      error: "no 3DFilamentProfiles API key",
      problem: "noKey",
    })[0];
    expect(hints(failed, CTX).map((hint) => hint.label)).toEqual(["read again", "spools"]);
    expect(key(failed, "r")[0].sync.state).toBe("reading");
  });
});

describe("answering a question", () => {
  it("opens the question's answers, and linking one plans again with it", async () => {
    const opened = keys(readPage(), ["enter"]);
    expect(modal(opened)).toBe(true);
    expect(opened.dialog).toMatchObject({ kind: "answer", id: "1", cursor: 0 });
    const [answered, cmds] = key(keys(opened, ["down"]), "enter");
    expect(answered.dialog).toBeNull();
    expect(answered.sync).toMatchObject({ planning: true });
    expect(answered.sync.answers.get("spool:1")).toMatchObject({
      answer: { kind: "link", code: "B" },
      label: "Link to B",
    });
    // The plan for the answers comes back from a command; here, the one the planner makes for them.
    const basis = answered.sync.basis;
    if (!basis) throw new Error("no basis");
    const plan = planOf(basis, choicesOf(answered.sync.answers, null));
    expect(cmds).toHaveLength(1);
    const planned = msg(answered, { type: "spools/syncPlanned", seq: answered.sync.seq, plan })[0];
    expect(statuses(planned)).toEqual(["spool:1 linked answered", "spool:2 linked"]);
    expect(hints(planned, CTX).map((hint) => hint.label)).toContain("change the answer");
    expect(hints(planned, CTX).map((hint) => hint.label)).toContain("apply 2 changes");
  });

  it("marks the answer given when it's opened again, and takes it back", () => {
    const answered = keys(readPage(), ["enter", "down", "enter"]);
    const basis = answered.sync.basis;
    if (!basis) throw new Error("no basis");
    const plan = planOf(basis, choicesOf(answered.sync.answers, null));
    const planned = msg(answered, { type: "spools/syncPlanned", seq: answered.sync.seq, plan })[0];
    const again = keys(planned, ["enter"]);
    expect(again.dialog).toMatchObject({ kind: "answer", cursor: 1, current: { kind: "link" } });
    const options = again.dialog?.kind === "answer" ? again.dialog.options : [];
    expect(options.at(-1)?.label).toBe("Undo the answer");
    const [undone] = key(keys(again, ["end"]), "enter");
    expect(undone.sync.answers.size).toBe(0);
  });

  it("takes a note for a 3DFP spool it adds, typed in the dialog", () => {
    const basis = basisOf([se("1", 500)], []);
    const plan = planOf(basis, {}, [filament(), filament({ id: 102, materialType: null })]);
    const model = readPage(basis, plan);
    const noting = keys(model, ["enter", "enter"]);
    expect(capturesText(noting)).toBe(true);
    expect(hints(noting, CTX)[0]?.label).toBe("a note for 3DFP (optional)");
    const typed = keys(noting, ["n", "e", "a", "r", "q"]);
    const [answered] = key(typed, "enter");
    expect(answered.sync.answers.get("spool:1")).toMatchObject({
      answer: { kind: "add", filamentId: 101, note: "nearq" },
      label: 'Add as SUNLU PETG 2.0 Vivid Yellow, notes "nearq"',
    });
    expect(capturesText(answered)).toBe(false);
  });

  it("searches 3DFP online once for a spool no catalog filament fits, then plans again", async () => {
    const model = readPage(basisOf([se("1", 500)], []));
    const opened = keys(model, ["enter"]);
    const options = opened.dialog?.kind === "answer" ? opened.dialog.options : [];
    expect(options.map((option) => option.label)).toEqual([
      "Search 3DFP online",
      "Keep its filament off 3DFP",
    ]);
    const [searching, cmds] = key(opened, "enter");
    expect(searching.dialog).toMatchObject({ searching: true });
    expect(cmds).toHaveLength(1);
    const step = msg(searching, {
      type: "spools/syncSearched",
      key: "1",
      found: 3,
      error: "",
      quota: "899 of 1000 left this month",
    });
    const [found] = step;
    expect(found.dialog).toBeNull();
    expect(found.sync).toMatchObject({ planning: true, quota: "899 of 1000 left this month" });
    expect(await sent(step)).toContainEqual({
      type: "app/toast",
      text: "3 filaments found on 3DFP: answer #1 again",
      tone: "ok",
    });
    const reopened = keys(found, ["enter"]);
    const after = reopened.dialog?.kind === "answer" ? reopened.dialog.options : [];
    expect(after.map((option) => option.label)).toEqual(["Keep its filament off 3DFP"]);
  });

  it("drops an answer the planner refuses, saying why", async () => {
    const answered = keys(readPage(), ["enter", "enter"]);
    const step = msg(answered, {
      type: "spools/syncPlanFailed",
      seq: answered.sync.seq,
      error: "#1: A is linked already",
      key: "spool:1",
    });
    expect(step[0].sync.answers.size).toBe(0);
    expect(await sent(step)).toContainEqual({
      type: "app/toast",
      text: "#1: A is linked already",
      tone: "failed",
    });
  });

  it("imports a 3DFP spool no SpoolEase spool fits from Add", async () => {
    const model = readPage(basisOf([], [td("Z", 300)]));
    expect(hints(model, CTX)[1]).toMatchObject({ keys: "enter", label: "import it" });
    expect(await sent(key(model, "enter"))).toEqual([
      { type: "app/switchTab", tab: "add", focus: "3dfp" },
    ]);
  });
});

describe("applying", () => {
  /** The close pair answered any way: two links to make. */
  function answeredPage(): SpoolsModel {
    const answered = keys(readPage(), ["enter", "down", "down", "enter"]);
    const basis = answered.sync.basis;
    if (!basis) throw new Error("no basis");
    const plan = planOf(basis, choicesOf(answered.sync.answers, null));
    return msg(answered, { type: "spools/syncPlanned", seq: answered.sync.seq, plan })[0];
  }

  it("asks first, naming the console, the changes and the calls", async () => {
    const messages = await sent(key(answeredPage(), "a"));
    expect(messages).toEqual([
      {
        type: "app/confirm",
        request: {
          title: "Sync with 3DFilamentProfiles",
          lines: [
            "SpoolEase http://127.0.0.1 ↔ 3DFilamentProfiles",
            "2 links",
            "1 API call (900 of 1000 left this month)",
            expect.stringMatching(/^Links kept in .*3dfp-links\.json$/),
          ],
          onApply: { type: "tab", tab: "spools", msg: { type: "spools/syncApply" } },
          applyLabel: "apply 2 changes",
        },
      },
    ]);
  });

  it("applies once confirmed, busy meanwhile, then shows what each change did", async () => {
    const [applying, cmds] = msg(answeredPage(), { type: "spools/syncApply" });
    expect(cmds).toHaveLength(1);
    expect(busy(applying)).toBe("Syncing with 3DFilamentProfiles");
    expect(hints(applying, CTX).map((hint) => hint.keys)).not.toContain("a");
    const step = msg(applying, {
      type: "spools/syncApplied",
      outcomes: [
        { key: "spool:1", ok: true, error: "" },
        { key: "spool:2", ok: false, error: "boom" },
      ],
      calls: 1,
      quota: "899 of 1000 left this month",
      warnings: [],
    });
    const [applied] = step;
    expect(busy(applied)).toBeNull();
    expect(applied.sync.outcomes?.get("spool:2")).toEqual({
      key: "spool:2",
      ok: false,
      error: "boom",
    });
    expect(applied.sync.answers.size).toBe(0);
    // The page shows the outcome: no toast, the session summary keeps it.
    expect(await sent(step)).toEqual([
      {
        type: "app/runFinished",
        summary: {
          ok: false,
          lines: [
            "3DFP sync: 1 change applied, 1 failed (1 API call; 899 of 1000 left this month)",
            "#2 Sunlu PETG 2.0 Vivid Yellow: boom",
          ],
          exitCode: 1,
        },
      },
    ]);
    expect(hints(applied, CTX).map((hint) => hint.keys)).not.toContain("a");
  });

  it("shows the new plan instead of applying when either side changed since it was read", async () => {
    const page = answeredPage();
    const [applying] = msg(page, { type: "spools/syncApply" });
    const basis = basisOf([se("1", 500)], [td("A", 503)]);
    const step = msg(applying, {
      type: "spools/syncChanged",
      basis,
      plan: planOf(basis),
      quota: null,
    });
    expect(step[0].sync).toMatchObject({ applying: false, outcomes: null });
    // The answers stand: the new plan is for them too.
    expect(statuses(step[0])).toEqual(["spool:1 linked answered"]);
    expect((await sent(step))[0]).toMatchObject({ type: "app/toast", tone: "warning" });
  });

  it("reports a refused apply in the session summary with its exit code", async () => {
    const [applying] = msg(answeredPage(), { type: "spools/syncApply" });
    const step = msg(applying, {
      type: "spools/syncApplyFailed",
      error: "another sync is running",
      exitCode: 2,
    });
    expect(step[0].sync.applyError).toBe("another sync is running");
    expect(await sent(step)).toEqual([
      {
        type: "app/runFinished",
        summary: {
          ok: false,
          lines: ["3DFP sync not applied: another sync is running"],
          exitCode: 2,
        },
      },
    ]);
  });
});

/** The dialog's option whose label starts with `label`, chosen for the highlighted row; then the plan it makes. */
function choose(model: SpoolsModel, label: string): SpoolsModel {
  const opened = keys(model, ["enter"]);
  const options = opened.dialog?.kind === "answer" ? opened.dialog.options : [];
  const index = options.findIndex((option) => option.label.startsWith(label));
  if (index < 0) throw new Error(`no option ${label}: ${options.map((o) => o.label).join(", ")}`);
  const answered = keys(opened, [...Array(index).fill("down"), "enter"]);
  const basis = answered.sync.basis;
  if (!basis) throw new Error("no basis");
  const plan = planOf(basis, choicesOf(answered.sync.answers, answered.sync.only));
  return msg(answered, { type: "spools/syncPlanned", seq: answered.sync.seq, plan })[0];
}

describe("a SpoolEase ID reused after its spool was deleted (C3)", () => {
  /** #7 was linked to A and deleted with 600 g left; a new spool took its ID. */
  function reused() {
    const basis = basisOf([se("7", 400, { addedTime: 2000 })], [td("A", 600)]);
    basis.book.links = [
      link({
        spoolease: "7",
        tdfp: "A",
        tag: "",
        fingerprint: print({ addedTime: 1000, spooleaseGrams: 600, tdfpGrams: 600 }),
      }),
    ];
    return basis;
  }

  it("lists both of its rows, each reachable", () => {
    const page = readPage(reused(), planOf(reused()));
    const rows = syncRows(page.sync);
    expect(rows.map((row) => row.row.kind)).toEqual(["spoolease-deleted", "settled"]);
    expect(new Set(rows.map((row) => row.key)).size).toBe(2);
    const down = keys(page, ["down"]);
    expect(down.sync.cursorKey).toBe(rows[1]?.key);
  });

  it("holds an answer for the deleted spool and one for the new spool apart", () => {
    const kept = choose(readPage(reused(), planOf(reused())), "Keep 3DFP's");
    expect(syncRows(kept.sync).map((row) => row.row.kind)).toEqual(["suggest", "unlinked"]);
    // The cursor stays on the spool answered for; the new spool's question is first.
    const both = choose(keys(kept, ["home"]), "Keep its filament off 3DFP");
    expect(choicesOf(both.sync.answers, null)).toMatchObject({
      keep: new Set(["7"]),
      local: new Set(["7"]),
    });
  });
});

describe("answers that change nothing on 3DFP", () => {
  it("are still applied, so the link book keeps them (C5 answered 'the link is right')", async () => {
    const basis = basisOf(
      [se("1", 600, { slicerFilament: "PCHANGED" })],
      [td("A", 600, { externalId: "spoolease:1" })],
    );
    basis.book.links = [
      link({
        spoolease: "1",
        tdfp: "A",
        tag: "",
        agreed: { spoolease: 600, tdfp: 600 },
        fingerprint: print({ spooleaseGrams: 600, tdfpGrams: 600 }),
      }),
    ];
    const kept = choose(readPage(basis, planOf(basis)), "The link is right");
    expect(kept.sync.plan?.changes).toBe(0);
    expect(hints(kept, CTX).map((hint) => hint.keys)).toContain("a");
    const [confirm] = await sent(key(kept, "a"));
    expect(confirm).toMatchObject({
      type: "app/confirm",
      request: { applyLabel: "save 1 answer" },
    });
  });
});

describe("the confirm's count", () => {
  it("counts a spool kept off 3DFP among the changes", async () => {
    const basis = basisOf([se("3", 500, { brand: "Mystery", material: "ABS" })], []);
    const local = choose(readPage(basis, planOf(basis)), "Keep its filament off 3DFP");
    const [confirm] = await sent(key(local, "a"));
    expect(confirm).toMatchObject({
      request: { lines: expect.arrayContaining(["1 local"]), applyLabel: "apply 1 change" },
    });
  });
});

describe("a plan that can't be made", () => {
  it("stops after dropping the answer it names, and says why when it names none", async () => {
    const page = readPage();
    const step = msg(page, {
      type: "spools/syncPlanFailed",
      seq: page.sync.seq,
      error: "the catalog can't be opened",
      key: "",
    } as unknown as TabMsg);
    expect(step[0].sync).toMatchObject({ planning: false, seq: page.sync.seq });
    expect(await sent(step)).toEqual([
      { type: "app/toast", text: "the catalog can't be opened", tone: "failed" },
    ]);
  });
});

describe("while applying", () => {
  it("takes no answer, no location map and no new read", () => {
    const answered = choose(readPage(), "Pair them any way");
    const [applying] = msg(answered, { type: "spools/syncApply" });
    expect(keys(applying, ["enter"]).dialog).toBeNull();
    expect(keys(applying, ["m"]).dialog).toBeNull();
    const [deep, cmds] = update(
      applying,
      { type: "app/switchTab", tab: "spools", focus: "3dfp:9" },
      CTX,
    );
    expect(deep.sync).toMatchObject({ applying: true, only: null });
    expect(cmds).toHaveLength(0);
  });
});

describe("another console set up while the page has answers", () => {
  const OTHER = makeCtx({
    values: { host: "192.0.2.77" },
    resources: { console: consoleOf([spool({ id: "1" })]) },
  });
  const answered = () => {
    const model = keys(readPage(), ["enter", "enter"]);
    expect(model.sync.answers.size).toBe(1);
    const basis = model.sync.basis;
    if (!basis) throw new Error("no basis");
    const plan = planOf(basis, choicesOf(model.sync.answers, null));
    return msg(model, { type: "spools/syncPlanned", seq: model.sync.seq, plan })[0];
  };
  const fresh = { state: "reading", answers: new Map(), searched: new Set(), only: null };

  it("reads that one without them, opened again or shown again", () => {
    const back = keys(answered(), ["left"]);
    expect(key(back, "right", OTHER)[0].sync).toMatchObject(fresh);
    const [shown] = update(answered(), { type: "app/switchTab", tab: "spools" }, OTHER);
    expect(shown.sync).toMatchObject(fresh);
  });

  it("never applies them there", async () => {
    const step = key(answered(), "a", OTHER);
    expect(step[0].sync).toMatchObject(fresh);
  });
});

describe("after applying", () => {
  const applied = (model: SpoolsModel) =>
    msg(msg(model, { type: "spools/syncApply" })[0], {
      type: "spools/syncApplied",
      outcomes: [{ key: "spool:1", ok: true, error: "" }],
      calls: 1,
      quota: null,
      warnings: [],
    })[0];

  it("reads again instead of planning from what was read before", () => {
    const deep = { ...readPage(), sync: { ...readPage().sync, only: ["1"] } };
    const [all, cmds] = key(applied(deep), "esc");
    expect(all.sync).toMatchObject({ state: "reading", only: null, outcomes: null });
    expect(cmds).toHaveLength(1);
    const [answered] = key(keys(applied(readPage()), ["enter"]), "enter");
    expect(answered.sync.state).toBe("reading");
    expect(answered.sync.answers.size).toBe(1);
  });

  it("reads again for a second location saved while the first one's read is on its way", () => {
    const saved = (model: SpoolsModel) =>
      msg(model, {
        type: "spools/syncLocationsSaved",
        locations: [{ spoolease: "Rack", tdfp: "Shelf" }],
      } as unknown as TabMsg)[0];
    const twice = saved(saved(keys(applied(readPage()), ["m"])));
    expect(twice.sync).toMatchObject({ state: "reading", planning: false });
    const basis = basisOf(CLOSE.spoolease, CLOSE.tdfp);
    expect(msg(twice, readyMsg(twice.sync.seq, basis))[0].sync.state).toBe("ready");
  });

  it("keeps the answers for spools the plan left out", () => {
    const both = keys(readPage(), ["enter", "enter"]);
    const question = both.sync.answers.get("spool:1");
    if (!question) throw new Error("no answer");
    const deep = { ...both, sync: { ...both.sync, planning: false, only: ["2"] } };
    expect([...applied(deep).sync.answers.keys()]).toEqual(["spool:1"]);
    const own = { ...both, sync: { ...both.sync, planning: false, only: ["1"] } };
    expect(applied(own).sync.answers.size).toBe(0);
    const [opened] = update(both, { type: "app/switchTab", tab: "spools", focus: "3dfp:2" }, CTX);
    const dropped = msg(
      opened,
      readyMsg(opened.sync.seq, basisOf(CLOSE.spoolease, CLOSE.tdfp), undefined, { dropped: true }),
    )[0];
    expect([...dropped.sync.answers.keys()]).toEqual(["spool:1"]);
  });
});

describe("an online search that failed", () => {
  it("can be tried again", () => {
    const searching = keys(readPage(basisOf([se("1", 500)], [])), ["enter", "enter"]);
    const [failed] = msg(searching, {
      type: "spools/syncSearched",
      key: "1",
      found: 0,
      error: "offline",
      quota: null,
    });
    const reopened = keys(failed, ["enter"]);
    const options = reopened.dialog?.kind === "answer" ? reopened.dialog.options : [];
    expect(options[0]?.label).toBe("Search 3DFP online");
  });
});
