// ABOUTME: Brings spools you already keep on 3DFilamentProfiles into BambuStudio and SpoolEase: presets and the custom
// ABOUTME: filament row through runSync, one SpoolEase spool per 3DFP spool, then a link and its external_id on 3DFP.

import { QuotaError } from "./apiQuota.js";
import { normalizeRgba } from "./colors.js";
import { errorMessage } from "./errors.js";
import {
  type FilamentProfilesClient,
  MAX_BULK_UPDATES,
  type TdfpFilamentDetail,
  type TdfpSpool,
} from "./filamentProfiles.js";
import type { FilamentProfile } from "./models.js";
import {
  checkedSettings,
  layered,
  type PresetSettings,
  settingsFromRecord,
} from "./presetSettings.js";
import { derivedFilamentId } from "./sources.js";
import { SpoolEaseClient, type SpoolEaseConnection, type SpoolRecord } from "./spoolease.js";
import {
  type Cleanup,
  externalIdFor,
  externalIdIsOurs,
  type FilamentLink,
  knownFilament,
  recordFilamentLinks,
  type SpoolLink,
} from "./spoolLinks.js";
import { runSync, type SyncEvent, type SyncOutcome } from "./sync.js";

/** spool_properties keys that aren't calibration: what every spool has. */
const NOT_CALIBRATION = new Set(["purchase_date", "last_dried_date", "bambu_tag_uid"]);
const DEFAULT_TEMPS = [190, 240] as const;

/**
 * Whether the spool carries calibration of its own: anything set in spool_properties besides its dates and tag
 * (inferred: the API names those keys only as "calibrated temperatures", so any other value counts).
 */
export function hasCalibration(spool: TdfpSpool): boolean {
  return Object.entries(spool.spoolProperties ?? {}).some(
    ([key, value]) =>
      !NOT_CALIBRATION.has(key) && value !== null && value !== undefined && value !== "",
  );
}

/** SpoolEase parses its custom-filaments CSV with a plain split(","), so names carry no commas. */
const words = (...parts: Array<string | null | undefined>): string =>
  parts
    .filter(Boolean)
    .join(" ")
    .replace(/[,\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const squash = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, "");

/** The profile a 3DFP spool's filament becomes: 3DFP's record for its presets, the spool's own calibration first. */
export function importProfile(
  spool: TdfpSpool,
  record: TdfpFilamentDetail,
  calibration: PresetSettings,
): FilamentProfile {
  const material = (record.material || spool.material).toUpperCase();
  const name = words(spool.brand, material, spool.materialType, spool.color);
  const colorName = words(spool.materialType, spool.color);
  const low = record.tempMin ?? record.tempMax;
  const high = record.tempMax ?? record.tempMin;
  const settings = layered(calibration, settingsFromRecord(record));
  const own = checkedSettings(calibration);
  const [recordMin, recordMax] =
    low !== null && high !== null ? [Math.round(low), Math.round(high)] : DEFAULT_TEMPS;
  // The spool's own calibrated temperature widens the range rather than being clamped into it.
  const ownTemp = calibration.printTemp;
  const nozzleTempMin =
    ownTemp === undefined ? recordMin : Math.min(recordMin, Math.round(ownTemp));
  const nozzleTempMax =
    ownTemp === undefined ? recordMax : Math.max(recordMax, Math.round(ownTemp));
  return {
    name,
    brand: spool.brand,
    material,
    colorName,
    colorRgba: normalizeRgba(colorName, spool.rgb ?? record.rgb),
    nozzleTempMin,
    nozzleTempMax,
    // 3DFP gives density in mg/cm³ and diameter in µm.
    density: record.density ? Math.round(record.density) / 1000 : 1.24,
    diameter: record.diameter ? Math.round(record.diameter) / 1000 : 1.75,
    slicerFilamentCode: "",
    filamentId: derivedFilamentId(name),
    labelWeight: Math.round(record.nominalWeight ?? 0),
    // The list's empty weight is the spool's own when it has one, else the filament's.
    coreWeight: Math.round(spool.emptySpoolWeight ?? record.spoolWeight ?? 0),
    ...(Object.keys(settings).length ? { settings } : {}),
    ...(Object.keys(own).length ? { calibration: own } : {}),
    sourceIds: { tdfp: spool.filamentId },
  };
}

export interface ImportItem {
  spool: TdfpSpool;
  profile: FilamentProfile;
  /** The spool's own calibration was read (one call). */
  calibrated: boolean;
}

export interface ImportRefusal {
  code: string;
  reason: string;
}

export interface PreparedImport {
  items: ImportItem[];
  refused: ImportRefusal[];
}

export interface ImportInput {
  /** 3DFP short codes to bring in. */
  codes: string[];
  tdfp: TdfpSpool[];
  links: SpoolLink[];
  /** The link book's clean-ups: a 3DFP spool one waits on isn't brought in. */
  cleanups?: Cleanup[];
  spoolease: SpoolRecord[];
  /** The filament's full 3DFP record (the catalog's, or one call). */
  record: (filamentId: number) => Promise<TdfpFilamentDetail>;
  /** The spool's own calibration (one call); asked only for spools that have some. */
  calibration: (shortCode: string) => Promise<PresetSettings>;
}

const linkedReason = (spooleaseId: string): string =>
  `already linked to SpoolEase spool #${spooleaseId}`;

/**
 * A 3DFP spool a moved link's failed clear left the SpoolEase ID on, while it still names it: the reason it's refused,
 * else null. Imported, its external ID would be written over, and the record that clears the moved spool's tag from it
 * with it. `externalId` undefined is a spool known only from an older read: the record alone refuses it, since a sync
 * keeps one only while its spool names the ID.
 */
function cleanupReason(
  code: string,
  externalId: string | null | undefined,
  cleanups: readonly Cleanup[],
): string | null {
  const cleanup = cleanups.find(
    (each) =>
      each.tdfp === code &&
      (externalId === undefined || externalId === externalIdFor(each.spoolease)),
  );
  return cleanup
    ? `it still names SpoolEase spool #${cleanup.spoolease} from a link an earlier sync moved: \`bambu-hando 3dfp sync\` clears that first`
    : null;
}

/**
 * A SpoolEase spool of this filament that no link claims is likely this very spool, named apart: the reason it's
 * refused, else null.
 */
function twinReason(
  code: string,
  filamentId: string,
  spoolease: SpoolRecord[],
  claimed: ReadonlySet<string>,
): string | null {
  const twin = spoolease.find((se) => se.slicerFilament === filamentId && !claimed.has(se.id));
  return twin
    ? `SpoolEase spool #${twin.id} is already this filament (${filamentId}): link it with \`bambu-hando 3dfp sync --link ${twin.id}=${code}\``
    : null;
}

/** What each code becomes, or why it isn't brought in. Reads each filament's record once. */
export async function prepareImport(input: ImportInput): Promise<PreparedImport> {
  const byCode = new Map(input.tdfp.map((spool) => [spool.shortCode, spool]));
  const linkedTo = new Map(input.links.map((link) => [link.tdfp, link.spoolease]));
  const claimed = new Set(input.links.map((link) => link.spoolease));
  const records = new Map<number, Promise<TdfpFilamentDetail>>();
  const items: ImportItem[] = [];
  const refused: ImportRefusal[] = [];

  for (const code of [...new Set(input.codes)]) {
    const spool = byCode.get(code);
    if (!spool) {
      refused.push({ code, reason: `3DFilamentProfiles has no spool ${code}` });
      continue;
    }
    const linked = linkedTo.get(code);
    if (linked) {
      refused.push({ code, reason: linkedReason(linked) });
      continue;
    }
    const waiting = cleanupReason(spool.shortCode, spool.externalId, input.cleanups ?? []);
    if (waiting) {
      refused.push({ code, reason: waiting });
      continue;
    }
    if (squash(spool.brand) === "bambulab") {
      refused.push({
        code,
        reason:
          "a Bambu Lab filament: BambuStudio has its own presets for it, so add the spool on SpoolEase directly",
      });
      continue;
    }
    let record = records.get(spool.filamentId);
    if (!record) {
      record = input.record(spool.filamentId);
      records.set(spool.filamentId, record);
    }
    const uncalibrated = importProfile(spool, await record, {});
    // Checked before the calibration read, so a spool refused here costs no call (the filament ID is the name's).
    const twin = twinReason(code, uncalibrated.filamentId, input.spoolease, claimed);
    if (twin) {
      refused.push({ code, reason: twin });
      continue;
    }
    const calibrated = hasCalibration(spool);
    let calibration: PresetSettings = {};
    if (calibrated) {
      try {
        calibration = await input.calibration(code);
      } catch (err) {
        // A used-up quota stops every read; anything else costs only this spool.
        if (err instanceof QuotaError) throw err;
        refused.push({
          code,
          reason: `its own calibration couldn't be read: ${errorMessage(err)}`,
        });
        continue;
      }
    }
    items.push({
      spool,
      profile: calibrated ? importProfile(spool, await record, calibration) : uncalibrated,
      calibrated,
    });
  }
  return { items, refused };
}

/** An item a re-check took out of an import, and why. */
export interface DroppedItem {
  item: ImportItem;
  reason: string;
}

/**
 * An import prepared earlier, checked again against the links, clean-ups and SpoolEase spools as they are now (another
 * run may have linked a spool, made one of its filament, or left a clean-up on it since): what prepareImport would
 * refuse is dropped. The 3DFP spools aren't read again, so a clean-up record refuses its spool whatever the copy here
 * names.
 */
export function recheckImport(
  prepared: PreparedImport,
  links: SpoolLink[],
  spoolease: SpoolRecord[],
  cleanups: Cleanup[],
): { prepared: PreparedImport; dropped: DroppedItem[] } {
  const linkedTo = new Map(links.map((link) => [link.tdfp, link.spoolease]));
  const claimed = new Set(links.map((link) => link.spoolease));
  const items: ImportItem[] = [];
  const dropped: DroppedItem[] = [];
  for (const item of prepared.items) {
    const code = item.spool.shortCode;
    const linked = linkedTo.get(code);
    const reason = linked
      ? linkedReason(linked)
      : (cleanupReason(code, undefined, cleanups) ??
        twinReason(code, item.profile.filamentId, spoolease, claimed));
    if (reason) dropped.push({ item, reason });
    else items.push(item);
  }
  if (dropped.length === 0) return { prepared, dropped };
  return {
    prepared: {
      items,
      refused: [
        ...prepared.refused,
        ...dropped.map(({ item, reason }) => ({ code: item.spool.shortCode, reason })),
      ],
    },
    dropped,
  };
}

export interface ImportOutcome {
  code: string;
  item: ImportItem;
  /** The SpoolEase spool created for it; null on a dry run or a failure. */
  spoolId: string | null;
  error: string | null;
  /** Linked, but something after the spool didn't go through (its external_id on 3DFP). */
  warning: string | null;
}

export interface AppliedImport {
  outcomes: ImportOutcome[];
  /** New links to add to the link book. */
  links: SpoolLink[];
  /** The 3DFP filament each imported custom filament (CSV code) is, one per code. */
  filaments: FilamentLink[];
  sync: SyncOutcome;
  /** 3DFP calls applying it took (the external_id updates). */
  calls: number;
}

export interface ImportDeps {
  sync: { presetFolder: string; printers: string[]; dryRun: boolean; overwritePresets?: boolean };
  connection: SpoolEaseConnection;
  tdfp: FilamentProfilesClient;
  now: Date;
  onEvent?: (event: SyncEvent) => void;
}

/**
 * Writes each filament's presets and custom-filament row once (runSync, no spools), then adds one SpoolEase spool
 * per 3DFP spool (several 3DFP spools of a filament are several physical spools), links each pair and writes the
 * SpoolEase IDs into the 3DFP spools' external_id, MAX_BULK_UPDATES to a call.
 */
export async function applyImport(
  prepared: PreparedImport,
  deps: ImportDeps,
): Promise<AppliedImport> {
  const profiles = [
    ...new Map(prepared.items.map((item) => [item.profile.filamentId, item.profile])).values(),
  ];
  const sync = await runSync(
    { ...deps.sync, profiles, spoolease: deps.connection, createSpools: false },
    deps.onEvent,
  );
  const failures = new Map<string, string>();
  for (const result of sync.results) {
    if (result.spooleaseStatus === "failed") failures.set(result.filamentId, result.detail);
    else if (result.bambuStatus === "failed")
      failures.set(result.filamentId, `BambuStudio presets: ${result.detail}`);
  }

  const client = new SpoolEaseClient(deps.connection);
  const outcomes: ImportOutcome[] = [];
  for (const item of prepared.items) {
    const outcome: ImportOutcome = {
      code: item.spool.shortCode,
      item,
      spoolId: null,
      error: failures.get(item.profile.filamentId) ?? null,
      warning: null,
    };
    outcomes.push(outcome);
    if (deps.sync.dryRun || outcome.error) continue;
    try {
      const created = await client.addSpool(item.profile);
      if (!created.ok) outcome.error = `SpoolEase refused the spool: ${created.error}`;
      else if (!created.id)
        outcome.error = "SpoolEase answered with no spool ID, so it can't be linked";
      else outcome.spoolId = created.id;
    } catch (err) {
      outcome.error = `adding the SpoolEase spool failed: ${errorMessage(err)}`;
    }
  }

  const made = outcomes.filter((outcome) => outcome.spoolId !== null);
  const links: SpoolLink[] = made.map((outcome) => ({
    spoolease: outcome.spoolId as string,
    tdfp: outcome.code,
    // Not weighed on SpoolEase yet: the next sync asks for a weigh before comparing weights.
    agreed: null,
    tag: null,
    linkedAt: deps.now.toISOString(),
    // SpoolEase's added_time and label weight aren't read back and it hasn't weighed the spool: the next sync fills
    // them in.
    fingerprint: {
      slicerFilament: outcome.item.profile.filamentId,
      addedTime: null,
      filamentId: knownFilament(outcome.item.spool.filamentId),
      spooleaseGrams: null,
      tdfpGrams: outcome.item.spool.remainingGrams,
      labelGrams: null,
    },
  }));
  const filaments = recordFilamentLinks(
    [],
    made.map((outcome) => ({
      code: outcome.item.profile.filamentId,
      filamentId: outcome.item.spool.filamentId,
      how: "imported",
      at: deps.now.toISOString(),
    })),
  );

  // An ID another app keeps is never written over; one that wasn't read (an older cached list) is left to the sync.
  const writable = made.filter((outcome) => {
    const current = outcome.item.spool.externalId;
    if (current === undefined)
      outcome.warning =
        "its external ID on 3DFP wasn't read, so the SpoolEase ID wasn't written there yet: `bambu-hando 3dfp sync --refresh` writes it";
    else if (!externalIdIsOurs(current))
      outcome.warning = `its external ID on 3DFP is another app's (${current}), so the SpoolEase ID wasn't written there`;
    return current !== undefined && externalIdIsOurs(current);
  });
  let calls = 0;
  for (let start = 0; start < writable.length; start += MAX_BULK_UPDATES) {
    const batch = writable.slice(start, start + MAX_BULK_UPDATES);
    try {
      const results = await deps.tdfp.updateSpools(
        batch.map((outcome) => ({
          shortCode: outcome.code,
          externalId: externalIdFor(outcome.spoolId as string),
        })),
      );
      calls += 1;
      results.forEach((result, index) => {
        const outcome = batch[index];
        if (outcome && !result.ok)
          outcome.warning = `its SpoolEase ID wasn't written to 3DFP: ${result.error}`;
      });
    } catch (err) {
      // The quota stopping it means nothing was sent.
      if (!(err instanceof QuotaError)) calls += 1;
      for (const outcome of batch)
        outcome.warning = `its SpoolEase ID wasn't written to 3DFP: ${errorMessage(err)}`;
    }
  }
  return { outcomes, links, filaments, sync, calls };
}
