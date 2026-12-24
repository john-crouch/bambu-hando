// ABOUTME: The Spools tab's 3DFP sync page: the plan's rows with their questions, answers given in a dialog, then apply.
// ABOUTME: Reading spends 3DFP calls only when the page opens or on r; answering plans again locally, with no call.

import type { SyncPlan } from "../../../spoolSync.js";
import { planSignature, type SyncBasis } from "../../../spoolSyncSession.js";
import { type KeyPress, letter } from "../../core/keys.js";
import { send } from "../../core/program.js";
import {
  type AppMsg,
  type Ctx,
  type Hint,
  type RunSummary,
  type Step,
  toTab,
} from "../../core/types.js";
import { editText, moveCursor, plural, type TextState } from "../../ui/index.js";
import { consoleConnection, consoleUrl } from "./data.js";
import { textState } from "./local.js";
import type { SpoolsModel } from "./model.js";
import {
  linksFile,
  type SyncCmdMsg,
  type SyncOutcome,
  type SyncProblem,
  saveLocationsCmd,
  syncApplyCmd,
  syncPlanCmd,
  syncReadCmd,
  syncSearchCmd,
} from "./syncCmds.js";
import { locationRows, mapLocation, tdfpLocations } from "./syncLocations.js";
import {
  type Answered,
  type AnswerOption,
  answerOptions,
  answerSlot,
  answersOutside,
  choicesOf,
  isChange,
  isQuestion,
  type PageRow,
  pageRows,
  rowStatus,
  rowTitle,
  type SyncAnswer,
  spoolIdOf,
} from "./syncRows.js";

export interface SyncPage {
  state: "idle" | "reading" | "ready" | "failed";
  /** The console the plan was read for: another one reads again. */
  console: string;
  basis: SyncBasis | null;
  plan: SyncPlan | null;
  /** What the plan shown would write: applying re-reads, and applies only a plan that matches. */
  signature: string;
  /** Said above the rows: tag reads, an unreadable link file, answers dropped. */
  notes: string[];
  /** API calls the last read took. */
  calls: number;
  quota: string | null;
  error: string;
  problem: SyncProblem;
  /** Answers given, by SpoolEase id. */
  answers: ReadonlyMap<string, Answered>;
  /** SpoolEase ids whose one online search is spent. */
  searched: ReadonlySet<string>;
  /** Plan only these SpoolEase spools (A5: the ones a run just created); null for every spool. */
  only: string[] | null;
  cursorKey: string | null;
  cursor: number;
  /** The latest read or plan asked for: older replies are dropped. */
  seq: number;
  /** A plan is on its way for the latest answers: nothing is applied meanwhile. */
  planning: boolean;
  applying: boolean;
  /** What applying the plan shown did, by row key; null until it's applied. */
  outcomes: ReadonlyMap<string, SyncOutcome> | null;
  applyError: string;
}

/** The location map: SpoolEase assigned locations, then the 3DFP location the chosen one stands for. */
export interface LocationsDialog {
  kind: "locations";
  cursor: number;
  /** Choosing for one location: same name (null), each 3DFP location read, Other… (a text field). */
  choosing: { from: string; cursor: number; other: TextState | null } | null;
  saving: boolean;
  error: string;
}

/** The answer dialog: the question's answers, then a note for one that adds a 3DFP spool. */
export interface AnswerDialog {
  kind: "answer";
  /** The SpoolEase id it answers for. */
  id: string;
  /** Where its answer is kept (syncRows' answerSlot). */
  slot: string;
  title: string;
  options: AnswerOption[];
  cursor: number;
  /** The answer this question has now, to mark. */
  current: SyncAnswer | null;
  note: { text: TextState; answer: SyncAnswer; label: string } | null;
  searching: boolean;
}

export function syncPage(): SyncPage {
  return {
    state: "idle",
    console: "",
    basis: null,
    plan: null,
    signature: "",
    notes: [],
    calls: 0,
    quota: null,
    error: "",
    problem: "other",
    answers: new Map(),
    searched: new Set(),
    only: null,
    cursorKey: null,
    cursor: 0,
    seq: 0,
    planning: false,
    applying: false,
    outcomes: null,
    applyError: "",
  };
}

/** The console a plan is for: links are kept per console. "" when none is set up. */
function consoleKey(ctx: Ctx): string {
  const connection = consoleConnection(ctx.values);
  return connection ? consoleUrl(connection) : "";
}

/** Body lines the page bar takes above either page. */
export const PAGE_BAR = 1;
/** From this many body columns the detail sits beside the rows; below, under them. */
export const SYNC_WIDE = 90;
/** The detail panel's height under the rows on a narrow terminal, borders included. */
export const SYNC_DETAIL = 9;
/** Below this many body rows a narrow terminal keeps the whole height for the rows. */
const SYNC_STACK_ROWS = 18;
/** Notes shown above the rows at most. */
export const SYNC_NOTES = 2;

export interface SyncLayout {
  wide: boolean;
  /** The detail under the rows (narrow and tall enough). */
  stacked: boolean;
  height: number;
  listHeight: number;
  /** Lines inside the list panel above the rows. */
  head: number;
  /** Rows the list shows. */
  rows: number;
}

export function syncLayout(page: SyncPage, ctx: Ctx): SyncLayout {
  const height = Math.max(3, ctx.bodyRows - PAGE_BAR);
  const wide = ctx.bodyColumns >= SYNC_WIDE;
  const stacked = !wide && height >= SYNC_STACK_ROWS;
  const listHeight = stacked ? height - SYNC_DETAIL : height;
  const head = 1 + Math.min(SYNC_NOTES, page.notes.length) + (page.applyError ? 1 : 0);
  return { wide, stacked, height, listHeight, head, rows: Math.max(1, listHeight - 2 - head) };
}

export function syncRows(page: SyncPage): PageRow[] {
  return page.plan ? pageRows(page.plan, page.answers) : [];
}

export function syncCursor(page: SyncPage, rows: PageRow[] = syncRows(page)): number {
  const found = page.cursorKey ? rows.findIndex((row) => row.key === page.cursorKey) : -1;
  if (found >= 0) return found;
  return Math.max(0, Math.min(rows.length - 1, page.cursor));
}

function settle(page: SyncPage, index = syncCursor(page)): SyncPage {
  const rows = syncRows(page);
  return { ...page, cursor: index, cursorKey: rows[index]?.key ?? null };
}

const withPage = (model: SpoolsModel, sync: SyncPage): SpoolsModel => ({ ...model, sync });

/** Questions still to answer in the plan shown. */
export function questionsLeft(page: SyncPage): number {
  return page.plan?.rows.filter(isQuestion).length ?? 0;
}

/** Whether the page holds another console's plan and answers than the one set up now. */
export const otherConsole = (page: SyncPage, ctx: Ctx): boolean =>
  page.console !== "" && page.console !== consoleKey(ctx);

/**
 * Reads both sides and plans. fresh: asked for (r), so 3DFP's changes since the cached list are read too. Answers name
 * spools by SpoolEase ID, which another console gives to other spools: they go when the console changes.
 */
function read(
  model: SpoolsModel,
  ctx: Ctx,
  given?: string[] | null,
  fresh = false,
): Step<SpoolsModel> {
  const seq = model.sync.seq + 1;
  const moved = otherConsole(model.sync, ctx);
  const only = given === undefined ? (moved ? null : model.sync.only) : given;
  const sync: SyncPage = {
    ...model.sync,
    ...(moved ? { answers: new Map(), searched: new Set() } : {}),
    state: "reading",
    console: consoleKey(ctx),
    only,
    seq,
    planning: false,
    outcomes: null,
    applyError: "",
    error: "",
  };
  return [
    withPage(model, sync),
    [syncReadCmd(ctx.values, choicesOf(sync.answers, only), seq, fresh)],
  ];
}

/**
 * Plans again from what was read, for the answers and spools as they are now. key: the answer just given. Once a plan
 * was applied, what was read is out of date: both sides are read again, as they are while a read is on its way.
 */
function replan(model: SpoolsModel, sync: SyncPage, ctx: Ctx, key = ""): Step<SpoolsModel> {
  if (sync.outcomes || sync.state === "reading") return read(withPage(model, sync), ctx);
  if (!sync.basis) return [withPage(model, sync), []];
  const seq = sync.seq + 1;
  return [
    withPage(model, { ...sync, seq, planning: true, outcomes: null }),
    [syncPlanCmd(sync.basis, choicesOf(sync.answers, sync.only), seq, key)],
  ];
}

/**
 * Shows the sync page, reading when it hasn't been read for this console yet. only: plan these spools alone (a deep
 * link from Add's Done), read again since they may be newer than the last read; undefined keeps the page's. An apply
 * running keeps its page as it is.
 */
export function openSync(model: SpoolsModel, ctx: Ctx, only?: string[]): Step<SpoolsModel> {
  const shown: SpoolsModel = { ...model, page: "sync" };
  if (!consoleConnection(ctx.values) || model.sync.applying) return [shown, []];
  if (only !== undefined)
    return read(
      { ...shown, sync: settle({ ...model.sync, cursor: 0, cursorKey: null }) },
      ctx,
      only,
    );
  if (model.sync.state === "idle" || model.sync.state === "failed" || otherConsole(model.sync, ctx))
    return read(shown, ctx);
  return [shown, []];
}

function openAnswer(model: SpoolsModel, row: PageRow): Step<SpoolsModel> {
  const id = spoolIdOf(row.row);
  const slot = answerSlot(row.row);
  if (id === null || slot === null) return [model, []];
  const question = row.answered?.question ?? row.row;
  if (!isQuestion(question)) return [model, []];
  const options = [
    ...answerOptions(question, { searched: model.sync.searched.has(id), only: model.sync.only }),
    ...(row.answered
      ? [{ label: "Undo the answer", detail: "ask again", action: { kind: "undo" } as const }]
      : []),
  ];
  const current = row.answered?.answer ?? null;
  const chosen = current
    ? options.findIndex(
        (option) =>
          option.action.kind === "answer" &&
          JSON.stringify({ ...option.action.answer, note: "" }) ===
            JSON.stringify({ ...current, note: "" }),
      )
    : -1;
  return [
    {
      ...model,
      dialog: {
        kind: "answer",
        id,
        slot,
        title: rowTitle(question),
        options,
        cursor: Math.max(0, chosen),
        current,
        note: null,
        searching: false,
      },
    },
    [],
  ];
}

function confirmApply(model: SpoolsModel, ctx: Ctx): Step<SpoolsModel> {
  const page = model.sync;
  const plan = page.plan;
  if (!plan || page.state !== "ready" || page.planning || page.applying || page.outcomes)
    return [model, []];
  if (!applicable(page)) return [model, []];
  const counts = new Map<string, number>();
  for (const { row } of syncRows(page)) {
    if (!isChange(row)) continue;
    const { text } = rowStatus(row);
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  const left = questionsLeft(page);
  const lines = [
    `SpoolEase ${consoleKey(ctx)} ↔ 3DFilamentProfiles`,
    counts.size
      ? [...counts].map(([text, count]) => plural(count, text)).join(" · ")
      : "Nothing changes on 3DFP: the answers are kept for the next sync",
    ...(left ? [`${plural(left, "question")} left unanswered: asked again next time`] : []),
    `${plural(plan.calls, "API call")}${page.quota ? ` (${page.quota})` : ""}`,
    `Links kept in ${linksFile()}`,
  ];
  return [
    model,
    [
      send<AppMsg>({
        type: "app/confirm",
        request: {
          title: "Sync with 3DFilamentProfiles",
          lines,
          onApply: toTab("spools", { type: "spools/syncApply" }),
          applyLabel: applyLabel(page),
        },
      }),
    ],
  ];
}

/** Whether a is offered: changes to make, or answers that change nothing on 3DFP but go into the link book. */
function applicable(page: SyncPage): boolean {
  if (!page.plan || page.outcomes || page.planning || page.applying) return false;
  return page.plan.changes > 0 || page.answers.size > 0;
}

function applyLabel(page: SyncPage): string {
  const changes = page.plan?.changes ?? 0;
  return changes > 0
    ? `apply ${plural(changes, "change")}`
    : `save ${plural(page.answers.size, "answer")}`;
}

export function syncKey(model: SpoolsModel, key: KeyPress, ctx: Ctx): Step<SpoolsModel> {
  const page = model.sync;
  if (key.name === "left") return [{ ...model, page: "console" }, []];
  if (!consoleConnection(ctx.values)) {
    if (key.name === "enter")
      return [
        model,
        [send<AppMsg>({ type: "app/switchTab", tab: "settings", focus: "spoolease.host" })],
      ];
    return [model, []];
  }
  if (page.state === "failed") {
    if (letter(key) === "r") return read(model, ctx, undefined, true);
    if (key.name === "enter" && page.problem === "spoolease")
      return [
        model,
        [send<AppMsg>({ type: "app/switchTab", tab: "settings", focus: "spoolease.host" })],
      ];
    return [model, []];
  }
  if (page.state !== "ready") return [model, []];
  // The console was changed in Settings: nothing here is about the one set up now.
  if (otherConsole(page, ctx) && !page.applying) return read(model, ctx);
  const rows = syncRows(page);
  const index = syncCursor(page, rows);
  const moved = moveCursor(index, key, rows.length, syncLayout(page, ctx).rows);
  if (moved !== null) return [withPage(model, settle(page, moved)), []];
  // The plan being applied stays the one shown: nothing answers or plans again meanwhile.
  if (page.applying) return [model, []];
  if (key.name === "esc" && page.only)
    return replan(model, settle({ ...page, only: null, cursor: 0, cursorKey: null }), ctx);
  if (key.name === "enter") {
    const row = rows[index];
    if (!row) return [model, []];
    if (row.row.kind === "tdfp-only")
      return [model, [send<AppMsg>({ type: "app/switchTab", tab: "add", focus: "3dfp" })]];
    return openAnswer(model, row);
  }
  switch (letter(key)) {
    case "a":
      return confirmApply(model, ctx);
    case "m":
      return [
        {
          ...model,
          dialog: { kind: "locations", cursor: 0, choosing: null, saving: false, error: "" },
        },
        [],
      ];
    case "r":
      return read(model, ctx, undefined, true);
    default:
      return [model, []];
  }
}

function giveAnswer(
  model: SpoolsModel,
  slot: string,
  answered: Answered | null,
  ctx: Ctx,
): Step<SpoolsModel> {
  const answers = new Map(model.sync.answers);
  if (answered) answers.set(slot, answered);
  else answers.delete(slot);
  return replan({ ...model, dialog: null }, { ...model.sync, answers }, ctx, slot);
}

export function answerKey(
  model: SpoolsModel,
  dialog: AnswerDialog,
  key: KeyPress,
  ctx: Ctx,
): Step<SpoolsModel> {
  if (dialog.searching) return [model, []];
  const question = model.sync.answers.get(dialog.slot)?.question ?? questionRow(model, dialog.slot);
  if (dialog.note) {
    if (key.name === "esc") return [{ ...model, dialog: { ...dialog, note: null } }, []];
    if (key.name === "enter") {
      const note = dialog.note.text.value.trim();
      const answer =
        dialog.note.answer.kind === "add" ? { ...dialog.note.answer, note } : dialog.note.answer;
      const label = note ? `${dialog.note.label}, notes "${note}"` : dialog.note.label;
      return question
        ? giveAnswer(model, dialog.slot, { question, answer, label }, ctx)
        : [{ ...model, dialog: null }, []];
    }
    const edit = editText(dialog.note.text, key);
    if (!edit) return [model, []];
    return [
      {
        ...model,
        dialog: {
          ...dialog,
          note: { ...dialog.note, text: { value: edit.value, cursor: edit.cursor } },
        },
      },
      [],
    ];
  }
  if (key.name === "esc") return [{ ...model, dialog: null }, []];
  const moved = moveCursor(dialog.cursor, key, dialog.options.length, 8);
  if (moved !== null) return [{ ...model, dialog: { ...dialog, cursor: moved } }, []];
  if (key.name !== "enter") return [model, []];
  const option = dialog.options[dialog.cursor];
  if (!option) return [model, []];
  switch (option.action.kind) {
    case "undo":
      return giveAnswer(model, dialog.slot, null, ctx);
    case "search":
      return [
        { ...model, dialog: { ...dialog, searching: true } },
        [syncSearchCmd(dialog.id, option.action.words)],
      ];
    case "answer": {
      const given = option.action.answer;
      if (option.action.note) {
        const note =
          given.kind === "add" && dialog.current?.kind === "add" ? dialog.current.note : "";
        return [
          {
            ...model,
            dialog: {
              ...dialog,
              note: { text: textState(note), answer: given, label: option.label },
            },
          },
          [],
        ];
      }
      return question
        ? giveAnswer(model, dialog.slot, { question, answer: given, label: option.label }, ctx)
        : [{ ...model, dialog: null }, []];
    }
  }
}

/** What a location can stand for on 3DFP: its own name (null), each 3DFP location read, or one typed (OTHER). */
export const OTHER_LOCATION = "\u0000other";

export function locationChoices(page: SyncPage): (string | null)[] {
  return page.basis ? [null, ...tdfpLocations(page.basis), OTHER_LOCATION] : [];
}

function saveLocation(
  model: SpoolsModel,
  dialog: LocationsDialog,
  from: string,
  to: string | null,
): Step<SpoolsModel> {
  const basis = model.sync.basis;
  if (!basis) return [model, []];
  return [
    { ...model, dialog: { ...dialog, saving: true, error: "" } },
    [saveLocationsCmd(basis, mapLocation(basis.book.locations, from, to))],
  ];
}

export function locationsKey(
  model: SpoolsModel,
  dialog: LocationsDialog,
  key: KeyPress,
): Step<SpoolsModel> {
  if (dialog.saving || !model.sync.basis) return [model, []];
  const withDialog = (next: LocationsDialog): Step<SpoolsModel> => [{ ...model, dialog: next }, []];
  const choosing = dialog.choosing;
  if (choosing?.other) {
    if (key.name === "esc")
      return withDialog({ ...dialog, choosing: { ...choosing, other: null } });
    if (key.name === "enter") {
      const typed = choosing.other.value.trim();
      return typed ? saveLocation(model, dialog, choosing.from, typed) : [model, []];
    }
    const edit = editText(choosing.other, key);
    if (!edit) return [model, []];
    return withDialog({
      ...dialog,
      choosing: { ...choosing, other: { value: edit.value, cursor: edit.cursor } },
    });
  }
  if (choosing) {
    if (key.name === "esc") return withDialog({ ...dialog, choosing: null, error: "" });
    const choices = locationChoices(model.sync);
    const moved = moveCursor(choosing.cursor, key, choices.length, 8);
    if (moved !== null) return withDialog({ ...dialog, choosing: { ...choosing, cursor: moved } });
    if (key.name !== "enter") return [model, []];
    const choice = choices[choosing.cursor];
    if (choice === OTHER_LOCATION)
      return withDialog({ ...dialog, choosing: { ...choosing, other: textState("") } });
    return saveLocation(model, dialog, choosing.from, choice ?? null);
  }
  if (key.name === "esc") return [{ ...model, dialog: null }, []];
  const rows = locationRows(model.sync.basis);
  const moved = moveCursor(dialog.cursor, key, rows.length, 8);
  if (moved !== null) return withDialog({ ...dialog, cursor: moved });
  const row = rows[dialog.cursor];
  if (key.name !== "enter" || !row) return [model, []];
  const choices = locationChoices(model.sync);
  const current = row.how === "mapped" ? choices.indexOf(row.tdfp) : 0;
  return withDialog({
    ...dialog,
    error: "",
    choosing: { from: row.spoolease, cursor: Math.max(0, current), other: null },
  });
}

/** The question the plan asks about a SpoolEase spool now, if it asks one. */
function questionRow(model: SpoolsModel, slot: string) {
  return model.sync.plan?.rows.find((row) => isQuestion(row) && answerSlot(row) === slot) ?? null;
}

const toast = (text: string, tone: "ok" | "warning" | "failed"): AppMsg => ({
  type: "app/toast",
  text,
  tone,
});

function appliedSummary(
  page: SyncPage,
  msg: Extract<SyncCmdMsg, { type: "spools/syncApplied" }>,
): RunSummary {
  const failed = msg.outcomes.filter((outcome) => !outcome.ok);
  const titles = new Map(syncRows(page).map((row) => [row.key, rowTitle(row.row)]));
  const done = (page.plan?.changes ?? 0) - failed.length;
  const lines = [
    `3DFP sync: ${plural(done, "change")} applied${failed.length ? `, ${failed.length} failed` : ""} (${plural(msg.calls, "API call")}${msg.quota ? `; ${msg.quota}` : ""})`,
    ...failed.map((outcome) => `${titles.get(outcome.key) ?? outcome.key}: ${outcome.error}`),
    ...msg.warnings,
  ];
  return failed.length ? { ok: false, lines, exitCode: 1 } : { ok: true, lines };
}

/** Whether the page's result is on screen: the Spools tab is shown, on this page (tests may leave activeTab out). */
const onScreen = (model: SpoolsModel, ctx: Ctx) =>
  (ctx.activeTab ?? "spools") === "spools" && model.page === "sync";

export function onSyncMsg(
  model: SpoolsModel,
  msg: SyncCmdMsg | { type: "spools/syncApply" },
  ctx: Ctx,
): Step<SpoolsModel> {
  const page = model.sync;
  switch (msg.type) {
    case "spools/syncReady": {
      if (msg.seq !== page.seq) return [model, []];
      const sync = settle({
        ...page,
        state: "ready",
        basis: msg.basis,
        plan: msg.plan,
        signature: planSignature(msg.plan),
        notes: [
          ...(msg.dropped ? ["The answers given no longer fit what was read: answer again."] : []),
          ...msg.notes,
        ],
        calls: msg.calls,
        quota: msg.quota,
        answers: msg.dropped ? answersOutside(page.answers, page.only) : page.answers,
      });
      return [withPage(model, sync), []];
    }
    case "spools/syncFailed":
      if (msg.seq !== page.seq) return [model, []];
      return [
        withPage(model, { ...page, state: "failed", error: msg.error, problem: msg.problem }),
        [],
      ];
    case "spools/syncPlanned":
      if (msg.seq !== page.seq) return [model, []];
      return [
        withPage(
          model,
          settle({ ...page, plan: msg.plan, signature: planSignature(msg.plan), planning: false }),
        ),
        [],
      ];
    case "spools/syncPlanFailed": {
      if (msg.seq !== page.seq) return [model, []];
      // Without the answer just given the plan was made before: plan without it. Otherwise planning again would
      // only fail again, so the plan shown stays.
      if (!msg.key || !page.answers.has(msg.key))
        return [withPage(model, { ...page, planning: false }), [send(toast(msg.error, "failed"))]];
      const answers = new Map(page.answers);
      answers.delete(msg.key);
      const [next, cmds] = replan(model, { ...page, answers }, ctx);
      return [next, [...cmds, send(toast(msg.error, "failed"))]];
    }
    case "spools/syncSearched": {
      // A search that failed can be tried again.
      const searched = msg.error ? page.searched : new Set(page.searched).add(msg.key);
      const closed =
        model.dialog?.kind === "answer" && model.dialog.id === msg.key
          ? { ...model, dialog: null }
          : model;
      const note = msg.error
        ? toast(`Couldn't search 3DFilamentProfiles: ${msg.error}`, "failed")
        : msg.found
          ? toast(`${plural(msg.found, "filament")} found on 3DFP: answer #${msg.key} again`, "ok")
          : toast("No filament found on 3DFP: keep it off 3DFP, or add it there first", "warning");
      const [next, cmds] = replan(
        closed,
        { ...page, searched, quota: msg.quota ?? page.quota },
        ctx,
      );
      return [next, [...cmds, send(note)]];
    }
    case "spools/syncApply":
      if (!page.plan || page.applying) return [model, []];
      return [
        withPage(model, { ...page, applying: true, applyError: "" }),
        [syncApplyCmd(ctx.values, choicesOf(page.answers, page.only), page.signature)],
      ];
    case "spools/syncChanged": {
      const sync = settle({
        ...page,
        applying: false,
        basis: msg.basis,
        plan: msg.plan,
        signature: planSignature(msg.plan),
        quota: msg.quota,
      });
      const note = toast(
        "SpoolEase or 3DFP changed since the plan was read: here's the new plan, nothing was applied",
        "warning",
      );
      return [withPage(model, sync), [send(note)]];
    }
    case "spools/syncApplied": {
      const summary = appliedSummary(page, msg);
      const sync: SyncPage = {
        ...page,
        applying: false,
        outcomes: new Map(msg.outcomes.map((outcome) => [outcome.key, outcome])),
        quota: msg.quota,
        // Remembered in the link book now: the next read plans with them. Those the plan left out are still to apply.
        answers: answersOutside(page.answers, page.only),
      };
      const shown = onScreen(model, ctx);
      const note = summary.ok
        ? toast("3DFP sync applied", "ok")
        : toast(summary.lines[0] ?? "3DFP sync failed", "failed");
      return [
        withPage(model, sync),
        [send<AppMsg>({ type: "app/runFinished", summary }, ...(shown ? [] : [note]))],
      ];
    }
    case "spools/syncLocationsSaved": {
      const basis = page.basis && {
        ...page.basis,
        book: { ...page.basis.book, locations: msg.locations },
      };
      const dialog =
        model.dialog?.kind === "locations"
          ? { ...model.dialog, saving: false, choosing: null, error: "" }
          : model.dialog;
      // Where a spool belongs is evidence for pairing: the plan is made again with the map.
      return replan({ ...model, dialog }, { ...page, basis }, ctx);
    }
    case "spools/syncLocationsFailed": {
      const dialog =
        model.dialog?.kind === "locations"
          ? { ...model.dialog, saving: false, error: msg.error }
          : model.dialog;
      return [
        { ...model, dialog },
        model.dialog?.kind === "locations" ? [] : [send(toast(msg.error, "failed"))],
      ];
    }
    case "spools/syncApplyFailed": {
      const sync = { ...page, applying: false, applyError: msg.error };
      const summary: RunSummary = {
        ok: false,
        lines: [`3DFP sync not applied: ${msg.error}`],
        exitCode: msg.exitCode,
      };
      return [
        withPage(model, sync),
        [
          send<AppMsg>(
            { type: "app/runFinished", summary },
            ...(onScreen(model, ctx)
              ? []
              : [toast(`3DFP sync not applied: ${msg.error}`, "failed")]),
          ),
        ],
      ];
    }
  }
}

export function syncHints(model: SpoolsModel, ctx: Ctx): Hint[] {
  const page = model.sync;
  const back: Hint = { keys: "←", label: "spools", primary: true };
  if (!consoleConnection(ctx.values))
    return [{ keys: "enter", label: "open Settings", primary: true }, back];
  if (page.state === "failed")
    return [
      { keys: "r", label: "read again", primary: true },
      ...(page.problem === "spoolease"
        ? [{ keys: "enter", label: "open Settings", primary: true }]
        : []),
      back,
    ];
  if (page.state !== "ready") return [back];
  const rows = syncRows(page);
  const row = rows[syncCursor(page, rows)];
  const enter: Hint[] = !row
    ? []
    : row.row.kind === "tdfp-only"
      ? [{ keys: "enter", label: "import it", primary: true }]
      : row.answered
        ? [{ keys: "enter", label: "change the answer", primary: true }]
        : isQuestion(row.row)
          ? [{ keys: "enter", label: "answer", primary: true }]
          : [];
  const apply: Hint[] = applicable(page)
    ? [{ keys: "a", label: applyLabel(page), primary: true }]
    : [];
  if (page.applying) return [{ keys: "↑↓", label: "move", primary: true }, back];
  return [
    { keys: "↑↓", label: "move", primary: true },
    ...enter,
    ...apply,
    ...(page.only ? [{ keys: "esc", label: "every spool", primary: true }] : []),
    { keys: "m", label: "locations" },
    { keys: "r", label: "read again" },
    back,
  ];
}

export function locationsHints(dialog: LocationsDialog, page: SyncPage): Hint[] {
  if (dialog.saving) return [];
  if (!dialog.choosing && page.basis && locationRows(page.basis).length === 0)
    return [{ keys: "esc", label: "close", primary: true }];
  if (dialog.choosing?.other)
    return [
      { keys: "type", label: "the 3DFP location", primary: true },
      { keys: "enter", label: "save", primary: true },
      { keys: "esc", label: "back", primary: true },
    ];
  return [
    { keys: "↑↓", label: "move", primary: true },
    { keys: "enter", label: dialog.choosing ? "save" : "change", primary: true },
    { keys: "esc", label: dialog.choosing ? "back" : "close", primary: true },
  ];
}

export function answerHints(dialog: AnswerDialog): Hint[] {
  if (dialog.searching) return [];
  if (dialog.note)
    return [
      { keys: "type", label: "a note for 3DFP (optional)", primary: true },
      { keys: "enter", label: "done", primary: true },
      { keys: "esc", label: "back", primary: true },
    ];
  return [
    { keys: "↑↓", label: "move", primary: true },
    { keys: "enter", label: "choose", primary: true },
    { keys: "esc", label: "close", primary: true },
  ];
}
