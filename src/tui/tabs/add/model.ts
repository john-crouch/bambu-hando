// ABOUTME: The Add tab's model: pages Find → Weights → Review → Done, the selection, session colors, choices and edits.
// ABOUTME: init and the helpers that read the catalog and import out of the model and the shell's resources.

import type { FilamentProfile, SyncResult } from "../../../models.js";
import type { ConsoleState, ProfilePlan } from "../../../planPreview.js";
import type { EditChange, Edits } from "../../../presetEdit.js";
import type { Catalog } from "../../../spoolmanDb.js";
import type { WeightChoice, WeightGroup } from "../../../spoolWeights.js";
import type { SyncStage } from "../../../sync.js";
import { send } from "../../core/program.js";
import type { AppMsg, Ctx, Resource, StartOptions, Step } from "../../core/types.js";
import type { FormValues } from "../../core/values.js";
import type { TextState } from "../../ui/textField.js";
import type { EditorModel } from "../presets/index.js";
import {
  type Entry,
  type FindRow,
  importName,
  importSourceOf,
  type Level,
  levelRows,
  presetKey,
  type Sources,
  searchRows,
  selectedEntries,
} from "./catalog.js";
import { importCmd } from "./cmds.js";
import type { ColorDialog } from "./color.js";
import type { RowProgress } from "./plan.js";
import { consoleSetup, type PlanBasis } from "./targets.js";
import { emptyTdfp, type TdfpModel, tickedRows } from "./tdfp.js";

export type PageId = "find" | "weights" | "review" | "run";

export const PAGE_ORDER: readonly PageId[] = ["find", "weights", "review", "run"];

export interface FindFrame {
  level: Level;
  cursor: number;
}

/** A name search over the whole catalog: the query being typed, or the results list focused to tick. */
export interface SearchModel {
  text: TextState;
  cursor: number;
  focus: "query" | "list";
}

export interface ImportModel {
  /** The file or URL from the settings; null when the source isn't one. */
  source: string | null;
  state: "none" | "loading" | "ready" | "failed";
  profiles: FilamentProfile[];
  error: string;
}

export interface WeightsModel {
  state: "idle" | "loading" | "ready" | "failed";
  /** The selection (and console) the weights were read for; a different one reads again. */
  signature: string;
  /** The ticked profiles as read, before any weight is applied, with where each comes from. */
  profiles: FilamentProfile[];
  origins: Entry["origin"][];
  groups: WeightGroup[];
  /** The brands that need a choice: SpoolEase's lists have none or several rows for them. */
  prompts: WeightGroup[];
  warnings: string[];
  /** The brand being chosen for, an index into prompts, and the cursor in its items. */
  step: number;
  cursor: number;
  error: string;
  /** The console refused the key or couldn't be reached: the fix is in Settings. */
  keyRejected: boolean;
  /** Filament IDs the console has a spool of already: the run makes no spool for them, so no weight is asked. */
  spooled: ReadonlySet<string>;
}

export interface ReviewModel {
  state: "idle" | "loading" | "ready";
  /** Which plan read is current; a reply for an older one is dropped. */
  seq: number;
  /** The profiles the run gets, with the chosen empty spool weights. */
  profiles: FilamentProfile[];
  plans: ProfilePlan[] | null;
  warnings: string[];
  /** The highlighted row. */
  cursor: number;
  /** Why the run can't start (settings), shown until the next key. */
  error: string;
  /** A row's preset open in the editor, as the run would write it (e); its edits go into planEdits. */
  editing: { filamentId: string; editor: EditorModel } | null;
  /** The settings the plan was read with; when they differ from the session's, the plan is read again. */
  basis: PlanBasis | null;
}

export interface RunModel {
  state: "running" | "done" | "failed";
  profiles: FilamentProfile[];
  plans: ProfilePlan[] | null;
  progress: RowProgress[];
  stage: SyncStage | null;
  warnings: string[];
  results: SyncResult[];
  /** The run's error when it failed before finishing. */
  error: string;
  spoolIds: string[];
  /** Where the profiles came from, for the summary. */
  sourceLabel: string;
}

/** What adding Find's highlighted color would do (peek.ts), cached per settings. */
export interface PeekModel {
  /** The settings these were read with; others start over. */
  basis: PlanBasis | null;
  console: "idle" | "loading" | "ready" | "failed";
  /** The console as read; null when it isn't set up or couldn't be read. */
  state: ConsoleState | null;
  /** Each filament's plan by ID: "loading" while read, null when it couldn't be worked out. */
  plans: ReadonlyMap<string, ProfilePlan | "loading" | null>;
}

export function emptyPeek(): PeekModel {
  return { basis: null, console: "idle", state: null, plans: new Map() };
}

export interface AddModel {
  page: PageId;
  /** The drill-down levels, top last; each keeps its cursor for going back up. */
  stack: FindFrame[];
  search: SearchModel | null;
  /** Ticked profiles by selection key (catalog.ts dbKey/importKey); kept until a run finishes. */
  selected: ReadonlySet<string>;
  /** Colors added this session with "Other color…": part of the catalog until the TUI exits. */
  extra: FilamentProfile[];
  imported: ImportModel;
  dialog: ColorDialog | null;
  weights: WeightsModel;
  /** Empty spool weight per brand key; kept until a run finishes. */
  weightChoices: ReadonlyMap<string, WeightChoice>;
  /** Edits to the presets a run writes, by filament ID; kept until a run finishes. */
  planEdits: ReadonlyMap<string, Edits>;
  /** The same edits as people read them ("Nozzle 245°C → 250°C"), when the editor made them. */
  planChanges: ReadonlyMap<string, EditChange[]>;
  review: ReviewModel;
  run: RunModel | null;
  /** A one-line message for the last key (what it needs first), cleared by the next. */
  notice: string;
  /** The catalog was asked for, so it isn't asked for again while the shell loads it. */
  catalogRequested: boolean;
  /** Letters typed in a row for type-ahead ("3dh"), and when the last one came (ctx.now). */
  typed: { text: string; at: number } | null;
  /** Empty spool weights chosen, by brand key (earlier sessions' from tui.json): preselected next time. */
  weightMemory: ReadonlyMap<string, WeightChoice>;
  /** A filament ID a deep link asked for before the catalog had loaded: opened once it has. */
  focus: string | null;
  /** What adding Find's highlighted color would do, read as Review reads it. */
  peek: PeekModel;
  /** Importing your 3DFilamentProfiles spools: the list, its ticks, review and run (tdfp.ts). */
  tdfp: TdfpModel;
  /**
   * Check's "Create spool from this preset": Weights, Review and Run take this preset's profile alone (profile null
   * while the file is read), leaving Find's ticks as they are. Dropped back on Find and when its run is done.
   */
  preset: PresetLane | null;
}

export interface PresetLane {
  /** The preset's file. */
  path: string;
  profile: FilamentProfile | null;
  /** Every printer the filament has a kept preset for (filament/base/): the lane's run is for these alone. */
  printers: string[];
}

/**
 * The settings a run, plan, preset build or weights read uses. In a preset's lane: that preset's own printers and
 * never overwrite, whatever Settings says, so the run keeps every preset as it is and writes none: only SpoolEase's
 * row and the spool. Otherwise the session's settings.
 */
/**
 * The preset edits a run, plan or peek takes: none for a preset's lane, which keeps every preset and writes none
 * (e is off there), so Find's edits for the same filament stay Find's and the lane never ends them.
 */
export function laneEdits(model: AddModel): ReadonlyMap<string, Edits> {
  return model.preset ? new Map() : model.planEdits;
}

export function laneValues(model: AddModel, values: FormValues): FormValues {
  const { preset } = model;
  if (!preset) return values;
  return { ...values, printerPreset: preset.printers.join(", "), overwritePresets: false };
}

export function emptyWeights(): WeightsModel {
  return {
    state: "idle",
    signature: "",
    profiles: [],
    origins: [],
    groups: [],
    prompts: [],
    warnings: [],
    step: 0,
    cursor: 0,
    error: "",
    keyRejected: false,
    spooled: new Set(),
  };
}

export function emptyReview(seq = 0): ReviewModel {
  return {
    state: "idle",
    seq,
    profiles: [],
    plans: null,
    warnings: [],
    cursor: 0,
    error: "",
    editing: null,
    basis: null,
  };
}

/**
 * The top of Find: the sources on the import when there's one; else SpoolmanDB's brands, with the sources (3DFP's
 * spools beside SpoolmanDB) one esc up.
 */
export function rootStack(hasImport: boolean): FindFrame[] {
  return hasImport
    ? [{ level: { kind: "root" }, cursor: 1 }]
    : [
        { level: { kind: "root" }, cursor: 0 },
        { level: { kind: "brands" }, cursor: 0 },
      ];
}

function catalogOf(resource: Resource<Catalog>): Catalog | null {
  if (resource.state === "ready") return resource.value;
  if (resource.state === "loading" || resource.state === "failed") return resource.previous ?? null;
  return null;
}

const NO_PROFILES: FilamentProfile[] = [];

let lastDb: {
  listed: FilamentProfile[];
  extra: FilamentProfile[];
  profiles: FilamentProfile[];
} | null = null;

/**
 * The catalog's profiles plus the session's own colors (unless the catalog has them by now). The same
 * catalog and colors give the same array, which catalog.ts indexes once.
 */
export function dbProfiles(model: AddModel, ctx: Ctx): FilamentProfile[] {
  const listed = catalogOf(ctx.resources.catalog)?.profiles ?? NO_PROFILES;
  if (model.extra.length === 0) return listed;
  if (lastDb && lastDb.listed === listed && lastDb.extra === model.extra) return lastDb.profiles;
  const ids = new Set(listed.map((p) => p.filamentId));
  const profiles = [...listed, ...model.extra.filter((p) => !ids.has(p.filamentId))];
  lastDb = { listed, extra: model.extra, profiles };
  return profiles;
}

export function catalogWarnings(ctx: Ctx): string[] {
  return catalogOf(ctx.resources.catalog)?.warnings ?? [];
}

export function sourcesOf(model: AddModel, ctx: Ctx): Sources {
  return {
    db: dbProfiles(model, ctx),
    imported: model.imported.profiles,
    importName: model.imported.source === null ? null : importName(model.imported.source),
    tdfp: {
      count: model.tdfp.list.state === "ready" ? model.tdfp.list.rows.length : null,
      ticked: tickedRows(model).length,
    },
  };
}

/** The rows Find lists now: the search's matches, else the drill-down's current level. */
export function findRows(model: AddModel, ctx: Ctx): FindRow[] {
  const sources = sourcesOf(model, ctx);
  if (model.search) return searchRows(sources, model.search.text.value);
  return levelRows(model.stack.at(-1)?.level ?? { kind: "brands" }, sources, model.selected);
}

/** Find's highlighted row, as the list draws it. */
export function findRow(model: AddModel, ctx: Ctx): FindRow | undefined {
  const rows = findRows(model, ctx);
  const cursor = model.search ? model.search.cursor : (model.stack.at(-1)?.cursor ?? 0);
  return rows[Math.max(0, Math.min(cursor, rows.length - 1))];
}

export function ticked(model: AddModel, ctx: Ctx): Entry[] {
  const { preset } = model;
  if (preset)
    return preset.profile
      ? [{ key: presetKey(preset.path), profile: preset.profile, origin: "preset" }]
      : [];
  return selectedEntries(sourcesOf(model, ctx), model.selected);
}

/** Asks the shell for the catalog the first time Add needs it. */
export function requestCatalog(model: AddModel, ctx: Ctx): Step<AddModel> {
  if (model.catalogRequested || ctx.resources.catalog.state !== "idle") return [model, []];
  return [
    { ...model, catalogRequested: true },
    [send<AppMsg>({ type: "app/load", resource: "catalog" })],
  ];
}

export function importModel(source: string | null): ImportModel {
  return { source, state: source === null ? "none" : "loading", profiles: [], error: "" };
}

/**
 * Whether the app opens on Add: something to add was given, or there's no console to show (the shell's
 * landing rule). Only then is SpoolmanDB loaded right away; elsewhere, on Add's first visit
 * (the shell sends no app/switchTab for the tab it lands on).
 */
export function landsOnAdd(values: FormValues, start: StartOptions): boolean {
  return (
    start.query.trim() !== "" || values.source.trim() !== "" || consoleSetup(values) !== "ready"
  );
}

export function init(ctx: Ctx, start: StartOptions): Step<AddModel> {
  const source = importSourceOf(ctx.values);
  const query = start.query.trim();
  const model: AddModel = {
    page: "find",
    stack: rootStack(source !== null),
    search: query
      ? { text: { value: query, cursor: query.length }, cursor: 0, focus: "list" }
      : null,
    selected: new Set(),
    extra: [],
    imported: importModel(source),
    dialog: null,
    weights: emptyWeights(),
    weightChoices: new Map(),
    planEdits: new Map(),
    planChanges: new Map(),
    review: emptyReview(),
    run: null,
    notice: "",
    catalogRequested: false,
    typed: null,
    weightMemory: new Map(),
    focus: null,
    peek: emptyPeek(),
    tdfp: emptyTdfp(),
    preset: null,
  };
  // SpoolmanDB is a download: fetched now only when the app opens on Add, else on Add's first visit.
  const [requested, cmds] = landsOnAdd(ctx.values, start)
    ? requestCatalog(model, ctx)
    : [model, []];
  return [requested, [...cmds, ...(source === null ? [] : [importCmd(source)])]];
}
