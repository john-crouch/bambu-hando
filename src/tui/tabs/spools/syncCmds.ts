// ABOUTME: The 3DFP sync page's side work: reading both sides and planning, planning again for new answers, one online
// ABOUTME: search for a filament, and applying under the sync lock. Errors become messages, and no key is ever in one.

import { QuotaError } from "../../../apiQuota.js";
import { errorMessage } from "../../../errors.js";
import { FilamentCatalog } from "../../../filamentCatalog.js";
import { searchOnline } from "../../../filamentCatalogSync.js";
import { FilamentProfilesError } from "../../../filamentProfiles.js";
import { forgetSpools } from "../../../filamentProfilesCache.js";
import {
  connectFilamentProfiles,
  type FilamentProfilesConnection,
  MissingKeyError,
} from "../../../filamentProfilesConnect.js";
import { tildePath } from "../../../paths.js";
import { KeyringError } from "../../../secrets.js";
import {
  type LocationMapping,
  linksPath,
  NewerLinkBookError,
  saveBook,
} from "../../../spoolLinks.js";
import type { SyncChoices, SyncPlan } from "../../../spoolSync.js";
import { SyncPlanError } from "../../../spoolSync.js";
import {
  applyPlan,
  planSignature,
  planWith,
  planWithCalls,
  quotaLeft,
  readSyncBasis,
  type SyncBasis,
  searchNoteLines,
  tagNoteLines,
} from "../../../spoolSyncSession.js";
import { KeyCheckError } from "../../../sync.js";
import { SyncLockedError, withSyncLock } from "../../../syncLock.js";
import type { Cmd } from "../../core/program.js";
import { type AppMsg, type TabMsg, toTab } from "../../core/types.js";
import type { FormValues } from "../../core/values.js";
import { consoleConnection } from "./data.js";
import { rowKey, rowKeys } from "./syncRows.js";

/** What fixes a failed read: storing a 3DFP key, the SpoolEase settings, or trying again. */
export type SyncProblem = "noKey" | "spoolease" | "other";

/** A change as applying left it, by its row's key. */
export interface SyncOutcome {
  key: string;
  ok: boolean;
  error: string;
}

export type SyncCmdMsg =
  | {
      type: "spools/syncReady";
      seq: number;
      basis: SyncBasis;
      plan: SyncPlan;
      notes: string[];
      /** API calls reading took: the list when it wasn't cached, and tags. */
      calls: number;
      quota: string | null;
      /** The answers given no longer fit what was read, and were dropped. */
      dropped: boolean;
    }
  | { type: "spools/syncFailed"; seq: number; error: string; problem: SyncProblem }
  | { type: "spools/syncPlanned"; seq: number; plan: SyncPlan }
  | { type: "spools/syncPlanFailed"; seq: number; error: string; key: string }
  | { type: "spools/syncSearched"; key: string; found: number; error: string; quota: string | null }
  | {
      type: "spools/syncChanged";
      basis: SyncBasis;
      plan: SyncPlan;
      quota: string | null;
    }
  | {
      type: "spools/syncApplied";
      outcomes: SyncOutcome[];
      calls: number;
      quota: string | null;
      warnings: string[];
    }
  | { type: "spools/syncApplyFailed"; error: string; exitCode: 1 | 2 }
  | { type: "spools/syncLocationsSaved"; locations: LocationMapping[] }
  | { type: "spools/syncLocationsFailed"; error: string };

const toSpools = (msg: SyncCmdMsg): AppMsg => toTab("spools", msg as unknown as TabMsg);

function problemOf(err: unknown): SyncProblem {
  // A keyring that can't be read is fixed the same way: unlock it, or give the key another way.
  if (err instanceof MissingKeyError || err instanceof KeyringError) return "noKey";
  if (err instanceof KeyCheckError) return "spoolease";
  return "other";
}

/** Setup trouble, as the CLI's exit 2: the key, the quota, another run, a newer link file, a choice that doesn't fit. */
function exitCodeOf(err: unknown): 1 | 2 {
  return err instanceof KeyCheckError ||
    err instanceof MissingKeyError ||
    err instanceof KeyringError ||
    err instanceof SyncPlanError ||
    err instanceof SyncLockedError ||
    err instanceof NewerLinkBookError ||
    err instanceof QuotaError ||
    (err instanceof FilamentProfilesError && (err.status === 401 || err.status === 402))
    ? 2
    : 1;
}

const NO_CONSOLE = "SpoolEase isn't set up: syncing pairs its spools with 3DFilamentProfiles'";

/**
 * Reads both sides and the link book, then plans with the answers given (reading the 3DFP tags the plan needs, a call
 * each). Answers that no longer fit what was read are dropped, and the plan made without them.
 */
export function syncReadCmd(
  values: FormValues,
  choices: SyncChoices,
  seq: number,
  fresh = false,
): Cmd<AppMsg> {
  return async (dispatch) => {
    const connection = consoleConnection(values);
    if (!connection) {
      dispatch(
        toSpools({ type: "spools/syncFailed", seq, error: NO_CONSOLE, problem: "spoolease" }),
      );
      return;
    }
    try {
      const api = await connectFilamentProfiles();
      // Asked to read again: the cached list is marked stale, so 3DFP's changes since it are read (one call).
      if (fresh) await forgetSpools();
      const basis = await readSyncBasis(api, connection);
      const catalog = FilamentCatalog.open();
      try {
        let dropped = false;
        let planned: Awaited<ReturnType<typeof planWithCalls>>;
        try {
          planned = await planWithCalls(api, basis, choices, catalog, new Date());
        } catch (err) {
          if (!(err instanceof SyncPlanError)) throw err;
          dropped = true;
          const only: SyncChoices = choices.only ? { only: choices.only } : {};
          planned = await planWithCalls(api, basis, only, catalog, new Date());
        }
        dispatch(
          toSpools({
            type: "spools/syncReady",
            seq,
            basis,
            plan: planned.plan,
            notes: [
              ...(basis.linkWarning ? [basis.linkWarning] : []),
              ...searchNoteLines(planned.searches),
              ...tagNoteLines(planned.reads),
            ],
            calls:
              (basis.fromCache ? 0 : 1) +
              (planned.searches?.calls ?? 0) +
              (planned.reads?.calls ?? 0),
            quota: quotaLeft(await api.ledger.current()),
            dropped,
          }),
        );
      } finally {
        catalog.close();
      }
    } catch (err) {
      dispatch(
        toSpools({
          type: "spools/syncFailed",
          seq,
          error: errorMessage(err),
          problem: problemOf(err),
        }),
      );
    }
  };
}

/** Plans again from what was read, for the answers as they are now: no API call. key: the answer just given. */
export function syncPlanCmd(
  basis: SyncBasis,
  choices: SyncChoices,
  seq: number,
  key: string,
): Cmd<AppMsg> {
  return async (dispatch) => {
    try {
      const catalog = FilamentCatalog.open();
      try {
        const plan = planWith(basis, choices, catalog, new Date());
        dispatch(toSpools({ type: "spools/syncPlanned", seq, plan }));
      } finally {
        catalog.close();
      }
    } catch (err) {
      dispatch(toSpools({ type: "spools/syncPlanFailed", seq, error: errorMessage(err), key }));
    }
  };
}

/** Filaments found online kept at most: the search's first page. */
const SEARCH_LIMIT = 50;

/** One search on 3DFilamentProfiles (one API call) for a spool's filament; what it finds goes into the local catalog. */
export function syncSearchCmd(key: string, words: string): Cmd<AppMsg> {
  return async (dispatch) => {
    let api: FilamentProfilesConnection | null = null;
    let catalog: FilamentCatalog | null = null;
    try {
      api = await connectFilamentProfiles();
      catalog = FilamentCatalog.open();
      const page = await searchOnline(
        { client: api.client, ledger: api.ledger, catalog },
        { q: words, limit: SEARCH_LIMIT },
      );
      dispatch(
        toSpools({
          type: "spools/syncSearched",
          key,
          found: page.filaments.length,
          error: "",
          quota: quotaLeft(await api.ledger.current()),
        }),
      );
    } catch (err) {
      dispatch(
        toSpools({
          type: "spools/syncSearched",
          key,
          found: 0,
          error: errorMessage(err),
          quota: api ? quotaLeft(await api.ledger.current()) : null,
        }),
      );
    } finally {
      catalog?.close();
    }
  };
}

/**
 * Under the sync lock: reads both sides again and plans with the same answers. A plan that would write something other
 * than the one shown isn't applied (syncChanged shows it instead); the one shown is, and its links are saved.
 */
export function syncApplyCmd(
  values: FormValues,
  choices: SyncChoices,
  signature: string,
): Cmd<AppMsg> {
  return async (dispatch) => {
    const connection = consoleConnection(values);
    try {
      if (!connection) throw new Error(NO_CONSOLE);
      await withSyncLock(async () => {
        const api = await connectFilamentProfiles();
        const basis = await readSyncBasis(api, connection);
        const catalog = FilamentCatalog.open();
        let plan: SyncPlan;
        try {
          plan = planWith(basis, choices, catalog, new Date());
        } finally {
          catalog.close();
        }
        if (planSignature(plan) !== signature) {
          dispatch(
            toSpools({
              type: "spools/syncChanged",
              basis,
              plan,
              quota: quotaLeft(await api.ledger.current()),
            }),
          );
          return;
        }
        const outcomes: SyncOutcome[] = [];
        // Keyed as the page keys the plan shown: the same plan, so the same keys.
        const keys = rowKeys(plan.rows);
        const { applied, setAside } = await applyPlan(api, basis, plan, (outcome) =>
          outcomes.push({
            key: keys[plan.rows.indexOf(outcome.row)] ?? rowKey(outcome.row),
            ok: outcome.ok,
            error: outcome.error ?? "",
          }),
        );
        dispatch(
          toSpools({
            type: "spools/syncApplied",
            outcomes,
            calls: applied.calls,
            quota: quotaLeft(await api.ledger.current()),
            warnings: setAside
              ? [`The unreadable spool link file was kept as ${tildePath(setAside)}`]
              : [],
          }),
        );
      });
    } catch (err) {
      dispatch(
        toSpools({
          type: "spools/syncApplyFailed",
          error: errorMessage(err),
          exitCode: exitCodeOf(err),
        }),
      );
    }
  };
}

/** Saves the location map into the link book (under the sync lock, so no sync's save crosses it). */
export function saveLocationsCmd(basis: SyncBasis, locations: LocationMapping[]): Cmd<AppMsg> {
  return async (dispatch) => {
    try {
      await withSyncLock(() => saveBook(linksPath(), basis.account, basis.host, { locations }));
      dispatch(toSpools({ type: "spools/syncLocationsSaved", locations }));
    } catch (err) {
      dispatch(toSpools({ type: "spools/syncLocationsFailed", error: errorMessage(err) }));
    }
  };
}

/** Where the links are kept, for the confirm dialog. */
export function linksFile(): string {
  return tildePath(linksPath());
}
