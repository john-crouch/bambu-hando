// ABOUTME: `bambu-hando 3dfp sync`: links SpoolEase spools to 3DFilamentProfiles spools and keeps 3DFP's weights current.
// ABOUTME: Prints the plan, asks before writing (or takes --yes), and keeps the links in a local file. Exit 2 for usage, key or quota trouble.

import { parseArgs } from "node:util";

import { QuotaError, type QuotaState, utcMinute } from "./apiQuota.js";
import { errorMessage } from "./errors.js";
import { FilamentCatalog } from "./filamentCatalog.js";
import { filamentName } from "./filamentCatalogSync.js";
import { FilamentProfilesError, type TdfpSpool } from "./filamentProfiles.js";
import { forgetSpools, mySpools } from "./filamentProfilesCache.js";
import {
  connectFilamentProfiles,
  type FilamentProfilesConnection,
  MissingKeyError,
} from "./filamentProfilesConnect.js";
import { tildePath } from "./paths.js";
import { holdsSecret, InvalidSecretError, KEY_ARGUMENT_ERROR } from "./secrets.js";
import type { Evidence } from "./spoolEvidence.js";
import { SpoolEaseClient, type SpoolEaseConnection, type SpoolRecord } from "./spoolease.js";
import {
  type ConsoleSettings,
  consoleSettings,
  SPOOLEASE_SETTINGS_HINT,
  spooleaseConnectionFrom,
} from "./spooleaseConfig.js";
import { remainingGrams } from "./spoolInventory.js";
import { linksPath, loadBook, NewerLinkBookError, saveBook } from "./spoolLinks.js";
import {
  type AppliedSync,
  applySync,
  planSync,
  type SyncChoices,
  type SyncPlan,
  SyncPlanError,
  type SyncRow,
  type WeightVerdict,
} from "./spoolSync.js";
import { checkKey, KeyCheckError } from "./sync.js";
import { SyncLockedError, withSyncLock } from "./syncLock.js";
import { cachedTags, readTags } from "./tdfpTags.js";

export interface SyncIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Asks a yes/no question; null when there's no terminal to ask on. */
  confirm?: (question: string) => Promise<boolean | null>;
}

export const SYNC_USAGE = `Usage: bambu-hando 3dfp sync [options]

Links your SpoolEase spools to your 3DFilamentProfiles spools and keeps 3DFP's
weights up to date. It shows what it would do and asks before writing anything.

A SpoolEase spool and a 3DFP spool with the same brand, material and color are
linked by themselves; --link pairs others. The links live in a local file, and
a linked spool's SpoolEase tag UID is also written to its 3DFP spool.

Weights: on a new link, SpoolEase's scale wins. After that, the side that
changed since the last sync wins; when both changed, the lower weight wins.
Only SpoolEase's scale can set SpoolEase's weight, so when 3DFP's should win,
the plan says to weigh the spool.

A SpoolEase spool not on 3DFP is offered as a new 3DFP spool when exactly one
filament in the local catalog fits it (see \`bambu-hando 3dfp search --online\`).
A spool whose custom filament is already linked to a 3DFP filament is added as it.

Nothing deleted on one side is brought back on its own. What the plan can't
decide (a spool deleted with filament left, a filament that changed, one name
for two filaments, uneven counts) it asks, naming the options that answer it;
answers are remembered, and asked again only when what they were about changes.

Options:
  --dry-run                  Show the plan, change nothing (the 3DFP tags a plan needs
                             are still read, a call each)
  --yes                      Apply without asking
  --link <id>=<code>         Link SpoolEase spool <id> to 3DFP spool <code> (repeatable)
  --add <id>=<filament>      Add SpoolEase spool <id> to 3DFP as filament <filament> (repeatable)
  --unlink <id>              Forget SpoolEase spool <id>'s link (repeatable)
  --only <id>                Sync SpoolEase spool <id> alone, leaving every other spool as it
                             is (repeatable): to push a spool just added without waiting

Answers to the plan's questions (each repeatable, each named on its question):
  --used-up <id>             Spool <id>, deleted in SpoolEase, was used up: 3DFP's goes to 0 g
  --keep <id>                Spool <id>, deleted in SpoolEase: keep 3DFP's as it is, unlinked;
                             or spool <id>, whose filament changed: keep its link
  --replace <id>             Spool <id>, whose filament changed: a new 3DFP spool of its
                             filament replaces the linked one, which is set to 0 g
  --forget <id>              Spool <id>, whose filament changed: unlink it, as another filament
  --restore <id>             Bring back what was deleted: add spool <id> to 3DFP again, or
                             unlink a spool deleted in SpoolEase by mistake, to import it back
  --local <id>               Keep spool <id> off 3DFP: one deleted on 3DFP stays on
                             SpoolEase only; one not on 3DFP keeps its custom filament
                             (every spool of its CSV code) off 3DFP, until the catalog
                             has another filament that fits it
  --pair-any <id>            Spool <id> and the others of its filament nothing tells apart:
                             pair them any way, the closest weights first
  --distinct <id>=<code>     Spool <id>'s custom filament isn't 3DFP spool <code>'s filament
  --same <id>=<filament>     Spool <id>'s custom filament is 3DFP filament <filament>
  --duplicate <copy>=<kept>  One spool entered twice on one side: two SpoolEase ids, or
                             two 3DFP codes; <copy> is left alone, to delete by hand
  --note <id>=<text>         Notes for the 3DFP spool <id> is added as (with --add)

  --refresh                  Fetch the whole 3DFP spool list, even when the last one is under an hour old
  --spoolease-host <host>    Console host or IP (env: SPOOLEASE_HOST)
  --spoolease-security-key <key>
                             Security key (env: SPOOLEASE_SECURITY_KEY)
  --spoolease-port <port>    Port (default: as saved in Settings with its host, else 80)
  --spoolease-https          Use HTTPS (--no-spoolease-https: don't, even if saved)
  -h, --help                 Show this help

SpoolEase defaults to the console saved in the TUI's Settings (its key kept there
or by bambu-hando key set spoolease), then to the settings saved in BambuStudio.
`;

const OPTIONS = {
  "dry-run": { type: "boolean", default: false },
  yes: { type: "boolean", default: false },
  link: { type: "string", multiple: true },
  add: { type: "string", multiple: true },
  unlink: { type: "string", multiple: true },
  only: { type: "string", multiple: true },
  "used-up": { type: "string", multiple: true },
  keep: { type: "string", multiple: true },
  restore: { type: "string", multiple: true },
  local: { type: "string", multiple: true },
  replace: { type: "string", multiple: true },
  forget: { type: "string", multiple: true },
  "pair-any": { type: "string", multiple: true },
  distinct: { type: "string", multiple: true },
  same: { type: "string", multiple: true },
  duplicate: { type: "string", multiple: true },
  note: { type: "string", multiple: true },
  refresh: { type: "boolean", default: false },
  "spoolease-host": { type: "string" },
  "spoolease-security-key": { type: "string" },
  "spoolease-port": { type: "string" },
  "spoolease-https": { type: "boolean" },
  help: { type: "boolean", short: "h", default: false },
} as const;

/** Catalog filaments looked at when suggesting what to add a spool as. */
const CATALOG_LOOKUP = 1000;
/** Fitting filaments listed when there are several. */
const SHOWN_FILAMENTS = 5;

class SyncUsageError extends Error {}

function plural(count: number, noun: string, many = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : many}`;
}

/** "898 of 1000 left this month", or null before the first call. */
function quotaLeft(quota: QuotaState): string | null {
  return quota.remaining === null || quota.limit === null
    ? null
    : `${quota.exact ? "" : "about "}${quota.remaining} of ${quota.limit} left this month`;
}

/** What each pair option takes after its `<SpoolEase id>=`. */
const PAIR_VALUES: Record<string, string> = {
  link: "3DFP spool code",
  add: "filament number",
  distinct: "3DFP spool code",
  same: "filament number",
};

function parsePairs(values: string[], option: string, value: RegExp): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const text of values) {
    const [id, other, extra] = text.split("=");
    if (extra !== undefined || !id || !/^\S+$/.test(id) || !other || !value.test(other)) {
      throw new SyncUsageError(
        `--${option} takes <SpoolEase id>=<${PAIR_VALUES[option]}>, not "${text}"`,
      );
    }
    pairs.set(id.trim(), other.trim());
  }
  return pairs;
}

/** The most characters 3DFP takes in a spool's notes. */
const MAX_NOTE = 500;

/** --note's `<id>=<text>`: the text runs to the end, = included. */
function parseNotes(values: string[]): Map<string, string> {
  const notes = new Map<string, string>();
  for (const text of values) {
    const at = text.indexOf("=");
    const id = at > 0 ? text.slice(0, at) : "";
    const note = text.slice(at + 1).trim();
    // Not quoted: a note may hold anything.
    if (!/^\S+$/.test(id) || !note) throw new SyncUsageError("--note takes <SpoolEase id>=<text>");
    if (note.length > MAX_NOTE)
      throw new SyncUsageError(`--note takes at most ${MAX_NOTE} characters`);
    notes.set(id, note);
  }
  return notes;
}

/** --duplicate's `<copy>=<kept>`: which side they're on, the planner tells. */
function parseDuplicates(values: string[]): Map<string, string> {
  const pairs = new Map<string, string>();
  for (const text of values) {
    const [copy, kept, more] = text.split("=");
    if (more !== undefined || !copy || !kept || !/^\S+$/.test(copy) || !/^\S+$/.test(kept))
      throw new SyncUsageError(`--duplicate takes <copy>=<kept>, not "${text}"`);
    pairs.set(copy, kept);
  }
  return pairs;
}

const numbered = (pairs: Map<string, string>): Map<string, number> =>
  new Map([...pairs].map(([id, number]) => [id, Number(number)]));

/** The SpoolEase ids an id-only option was given. */
function ids(values: string[] | undefined, option: string): Set<string> {
  for (const id of values ?? [])
    if (!/^\S+$/.test(id)) throw new SyncUsageError(`--${option} takes a SpoolEase spool id`);
  return new Set(values ?? []);
}

function parseChoices(values: SyncValues): SyncChoices {
  return {
    link: parsePairs(values.link ?? [], "link", /^\S+$/),
    add: numbered(parsePairs(values.add ?? [], "add", /^[1-9]\d*$/)),
    distinct: parsePairs(values.distinct ?? [], "distinct", /^\S+$/),
    same: numbered(parsePairs(values.same ?? [], "same", /^[1-9]\d*$/)),
    notes: parseNotes(values.note ?? []),
    duplicate: parseDuplicates(values.duplicate ?? []),
    ...(values.only?.length ? { only: ids(values.only, "only") } : {}),
    unlink: ids(values.unlink, "unlink"),
    usedUp: ids(values["used-up"], "used-up"),
    keep: ids(values.keep, "keep"),
    restore: ids(values.restore, "restore"),
    local: ids(values.local, "local"),
    replace: ids(values.replace, "replace"),
    forget: ids(values.forget, "forget"),
    pairAny: ids(values["pair-any"], "pair-any"),
  };
}

const seName = (spool: SpoolRecord): string =>
  [spool.brand, spool.material, spool.subtype, spool.colorName].filter(Boolean).join(" ");
const tdName = (spool: TdfpSpool): string =>
  [spool.brand, spool.material, spool.materialType, spool.color].filter(Boolean).join(" ");
const se = (spool: SpoolRecord): string => `#${spool.id} ${seName(spool)}`;

function weightText(weight: WeightVerdict, tdfp: TdfpSpool, left: number | null): string {
  if (weight.kind === "push")
    return `weight ${tdfp.remainingGrams} → ${weight.grams} g, from SpoolEase`;
  if (weight.kind === "weigh")
    return `SpoolEase ${left} g, 3DFP ${tdfp.remainingGrams} g: put it on SpoolEase's scale (only the scale sets SpoolEase's weight)`;
  if (weight.kind === "unweighed") return "SpoolEase hasn't weighed it yet";
  return `weights agree (${left} g)`;
}

const LABEL = 10;
const labelled = (label: string, text: string): string => `${label.padEnd(LABEL)}${text}`;
const indented = (text: string): string => " ".repeat(LABEL) + text;

/** Why a pair of several spools of one filament was made. */
const EVIDENCE_WHY: Record<Evidence | "rest" | "any", string> = {
  tag: "same tag",
  location: "same location",
  weight: "closest weight",
  date: "added closest to its purchase date",
  rest: "the only one left once the others were paired",
  any: "paired any way, as answered",
};

/** A Unix time's UTC day; null for one no date can hold. */
const day = (seconds: number): string | null => {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
};

/** What could tell a spool and the 3DFP spools that fit it apart: weights, locations, dates. */
function evidenceLine(spool: SpoolRecord, candidates: readonly TdfpSpool[]): string {
  const grams = remainingGrams(spool);
  const own = [
    grams === null ? "weight unknown" : `${grams} g`,
    spool.assignedLocation ? `belongs on ${spool.assignedLocation}` : null,
    spool.addedTime !== null && day(spool.addedTime) ? `added ${day(spool.addedTime)}` : null,
  ];
  const theirs = candidates.map((tdfp) => {
    const bought = tdfp.spoolProperties?.purchase_date;
    return `${tdfp.shortCode}: ${[
      `${tdfp.remainingGrams} g`,
      tdfp.location ? `on ${tdfp.location}` : null,
      typeof bought === "string" && bought ? `bought ${bought.slice(0, 10)}` : null,
    ]
      .filter(Boolean)
      .join(", ")}`;
  });
  return [`#${spool.id}: ${own.filter(Boolean).join(", ")}`, ...theirs].join("; ");
}

function rowLines(row: SyncRow): string[] {
  if (row.kind === "linked") {
    const left = remainingGrams(row.spool);
    const weight = weightText(row.weight, row.tdfp, left);
    const written = [
      row.patch?.bambuTagId !== undefined ? "tag" : null,
      row.patch?.externalId !== undefined ? "SpoolEase ID" : null,
    ].filter(Boolean);
    const tag = written.length ? `${written.join(" and ")} written to 3DFP` : null;
    if (row.before === null) {
      const why =
        row.how === "chosen"
          ? "as asked"
          : row.how === "recorded"
            ? "3DFP keeps its SpoolEase ID"
            : row.evidence
              ? EVIDENCE_WHY[row.evidence]
              : "same brand, material and color";
      return [
        labelled("Link", `${se(row.spool)} ↔ ${row.tdfp.shortCode} ${tdName(row.tdfp)} (${why})`),
        " ".repeat(LABEL) + [weight, tag].filter(Boolean).join("; "),
      ];
    }
    const pair = `${se(row.spool)} ↔ ${row.tdfp.shortCode}`;
    if (row.patch) {
      const parts = [
        row.weight.kind === "push" || row.weight.kind === "weigh" ? weight : null,
        tag,
      ].filter(Boolean);
      return [labelled("Update", `${pair}: ${parts.join("; ")}`)];
    }
    if (row.weight.kind === "weigh") return [labelled("Weigh", `${pair}: ${weight}`)];
    if (row.weight.kind === "unweighed") return [labelled("Unweighed", `${pair}: ${weight}`)];
    return [labelled("In step", `${pair}: ${left} g`)];
  }
  if (row.kind === "add") {
    const as = row.filament
      ? `#${row.filament.id} ${filamentName(row.filament)}`
      : `filament #${row.filamentId}`;
    const grams = row.grams === null ? "at the filament's own weight" : `at ${row.grams} g`;
    const note = row.note ? `, notes "${row.note}"` : "";
    return [
      labelled(
        "Add",
        `${se(row.spool)} to 3DFP as ${as} ${grams}${row.tag ? ", with its tag" : ""}${note}`,
      ),
    ];
  }
  if (row.kind === "unlinked") {
    const why = {
      asked: "as asked",
      replaced: "replaced by --link",
      "spoolease-gone": `SpoolEase has no spool #${row.link.spoolease} any more`,
      "tdfp-gone": `3DFilamentProfiles has no spool ${row.link.tdfp} any more`,
      "used-up": `SpoolEase has no spool #${row.link.spoolease} any more, used up`,
      forgotten: "different filaments, as answered",
    }[row.reason];
    const written = [
      row.patch?.remainingGrams === 0 ? "set to 0 g on 3DFP" : null,
      row.patch?.externalId === null ? "SpoolEase ID cleared on 3DFP" : null,
    ].filter(Boolean);
    const cleared = written.length ? `; ${written.join(", ")}` : "";
    return [labelled("Unlink", `#${row.link.spoolease} ↔ ${row.link.tdfp}: ${why}${cleared}`)];
  }
  if (row.kind === "spoolease-deleted") {
    const id = row.link.spoolease;
    const what = row.reused
      ? `SpoolEase's #${id} is another spool now`
      : `SpoolEase has no spool #${id} any more`;
    const left =
      row.grams === null ? "how much was left is unknown" : `${row.grams} g left at the last sync`;
    return [
      labelled("Choose", `#${id} ↔ ${row.tdfp.shortCode} ${tdName(row.tdfp)}: ${what} (${left})`),
      indented(
        `--used-up ${id}: used up or given away (3DFP set to 0 g); --restore ${id}: deleted by mistake (then \`bambu-hando 3dfp import ${row.tdfp.shortCode}\`); --keep ${id}: keep 3DFP's as it is`,
      ),
    ];
  }
  if (row.kind === "changed") {
    const id = row.spool.id;
    const print = row.link.fingerprint;
    const code = row.spool.slicerFilament || "none";
    const changes = [
      row.moved.includes("spoolease")
        ? `SpoolEase's custom filament ${print.slicerFilament} → ${code}`
        : null,
      row.moved.includes("3dfp")
        ? `3DFP's filament #${print.filamentId} → #${row.tdfp.filamentId}`
        : null,
    ].filter(Boolean);
    const why =
      row.moved.length === 0
        ? `custom filament ${code} is 3DFP filament #${row.expected}, this 3DFP spool #${row.tdfp.filamentId}`
        : `the filament changed since they were linked (${changes.join("; ")})`;
    const replace =
      row.replaceWith === null
        ? ""
        : `; --replace ${id}: a new 3DFP spool of #${row.replaceWith} for it, ${row.tdfp.shortCode} set to 0 g (2 API calls)`;
    return [
      labelled("Choose", `${se(row.spool)} ↔ ${row.tdfp.shortCode} ${tdName(row.tdfp)}: ${why}`),
      indented(
        `--keep ${id}: the link is right${replace}; --forget ${id}: unlink them, they're different filaments`,
      ),
    ];
  }
  if (row.kind === "replace") {
    const as = row.filament
      ? `#${row.filament.id} ${filamentName(row.filament)}`
      : `filament #${row.filamentId}`;
    const grams = row.grams === null ? "at the filament's own weight" : `at ${row.grams} g`;
    const note = row.note ? `, notes "${row.note}"` : "";
    return [
      labelled(
        "Replace",
        `${se(row.spool)} ↔ ${row.old.shortCode}: a new 3DFP spool of ${as} ${grams}${row.tag ? ", with its tag" : ""}${note}; ${row.old.shortCode} set to 0 g`,
      ),
    ];
  }
  if (row.kind === "tdfp-deleted") {
    const id = row.spool.id;
    const left = row.grams === null ? "" : `, with ${row.grams} g left here`;
    return [
      labelled("Choose", `${se(row.spool)}: its 3DFP spool was deleted${left}`),
      indented(`--restore ${id}: add it to 3DFP again; --local ${id}: keep it on SpoolEase only`),
    ];
  }
  if (row.kind === "settled" && row.why === "duplicate") {
    const [record, deleteIt] = row.spool
      ? [se(row.spool), `delete #${row.spool.id} in SpoolEase by hand`]
      : row.tdfp
        ? [
            `${row.tdfp.shortCode} ${tdName(row.tdfp)}`,
            `delete ${row.tdfp.shortCode} on 3DFP by hand`,
          ]
        : ["", ""];
    const of = row.spool ? `#${row.of}` : row.of;
    return [labelled("Duplicate", `${record}: the same spool as ${of}: ${deleteIt}`)];
  }
  if (row.kind === "settled") {
    const spool = row.spool ? se(row.spool) : "";
    const why = {
      "local-only": ["Local", "kept off 3DFP, as answered"],
      "deleted-on-3dfp": ["Local", "deleted on 3DFP, used up"],
      duplicate: ["Duplicate", "a duplicate"],
      held: [
        "Waiting",
        "a new spool under a linked spool's ID: answer the question about the old one first",
      ],
    }[row.why];
    return [labelled(why[0] ?? "", `${spool}: ${why[1]}`)];
  }
  if (row.kind === "ambiguous") {
    const id = row.spool.id;
    const codes = row.candidates.map((c) => c.shortCode).join(", ");
    const rivals = row.rivals.map((rival) => `#${rival}`).join(", ");
    const only = row.candidates.length === 1 ? row.candidates[0]?.shortCode : undefined;
    if (only && row.rivals.length)
      // B3: more SpoolEase spools than 3DFP ones.
      return [
        labelled(
          "Choose",
          `${se(row.spool)}: 3DFP spool ${only} fits it and ${rivals}: --link ${id}=${only} links this one, and the others are then offered as new 3DFP spools`,
        ),
        indented(
          `or --distinct ${id}=${only} if ${only} is another filament (a different formula, say); --duplicate ${row.rivals[0]}=${id} if ${row.rivals[0] ? `#${row.rivals[0]}` : ""} is this spool entered twice`,
        ),
        indented(evidenceLine(row.spool, row.candidates)),
      ];
    const others = row.rivals.length ? ` (and ${rivals})` : "";
    const after = row.rivals.length ? "" : "; the others are then offered to import";
    return [
      labelled(
        "Choose",
        `${se(row.spool)}: several 3DFP spools fit (${codes})${others}: pick one with --link ${id}=<code>${after}`,
      ),
      indented(
        `or --distinct ${id}=<code> for one that's another filament (a different formula, say); --duplicate <code>=<code> for a spool entered twice on 3DFP${row.rivals.length ? `; --pair-any ${id} pairs them any way` : ""}`,
      ),
      indented(evidenceLine(row.spool, row.candidates)),
    ];
  }
  if (row.kind === "variant") {
    const id = row.spool.id;
    const fits = [
      ...row.filaments.map((f) => `#${f.id} ${filamentName(f)}`),
      ...row.candidates.map((tdfp) => `3DFP spool ${tdfp.shortCode}`),
    ].join(", ");
    const filament = row.filaments[0]?.id ?? row.candidates[0]?.filamentId;
    const codes = row.codes.join(", ");
    return [
      labelled(
        "Choose",
        `${se(row.spool)}: fits ${fits}, which custom filament ${codes} already is: the same name for another filament?`,
      ),
      indented(
        `--same ${id}=${filament}: the same filament; --local ${id}: keep its custom filament off 3DFP; or --add ${id}=<filament> --note ${id}=<text> as the nearest`,
      ),
    ];
  }
  if (row.kind === "suggest") {
    if (row.filaments.length === 0) {
      const words = [row.spool.brand, row.spool.material, row.spool.subtype, row.spool.colorName]
        .filter(Boolean)
        .join(" ");
      return [
        labelled(
          "Choose",
          `${se(row.spool)}: not on 3DFP, and no catalog filament fits: find it with \`bambu-hando 3dfp search --online "${words}"\`, then --add ${row.spool.id}=<filament>`,
        ),
        indented(
          `or --local ${row.spool.id}: keep its custom filament off 3DFP; --note ${row.spool.id}=<text> with --add to say it's the nearest`,
        ),
      ];
    }
    const shown = row.filaments.slice(0, SHOWN_FILAMENTS).map((f) => `#${f.id} ${filamentName(f)}`);
    const more =
      row.filaments.length > SHOWN_FILAMENTS
        ? ` and ${row.filaments.length - SHOWN_FILAMENTS} more`
        : "";
    return [
      labelled(
        "Choose",
        `${se(row.spool)}: not on 3DFP; catalog filaments that fit: ${shown.join(", ")}${more}: pick one with --add ${row.spool.id}=<filament>`,
      ),
      indented(`or --local ${row.spool.id}: keep its custom filament off 3DFP`),
    ];
  }
  if (row.kind === "zero")
    return [
      labelled(
        "Finish",
        `${row.tdfp.shortCode} ${tdName(row.tdfp)}: set to 0 g and its SpoolEase ID cleared (an earlier sync's update of it didn't go through)`,
      ),
    ];
  return [
    labelled(
      "3DFP only",
      `${row.tdfp.shortCode} ${tdName(row.tdfp)}: no SpoolEase spool fits: bring it in with \`bambu-hando 3dfp import ${row.tdfp.shortCode}\``,
    ),
  ];
}

function reportSetAside(setAside: string | null, io: SyncIo): void {
  if (setAside) io.stderr(`The unreadable spool link file was kept as ${tildePath(setAside)}.\n`);
}

const parse = (argv: string[]) =>
  parseArgs({
    args: argv,
    options: OPTIONS,
    allowPositionals: true,
    allowNegative: true,
    strict: true,
  });
type SyncValues = ReturnType<typeof parse>["values"];

async function run(argv: string[], io: SyncIo): Promise<number> {
  // Before parsing: parseArgs quotes an unknown option, and a key typed there would be printed back.
  if (argv.some(holdsSecret)) throw new SyncUsageError(KEY_ARGUMENT_ERROR);
  const { values, positionals } = parse(argv);
  if (values.help) {
    io.stdout(SYNC_USAGE);
    return 0;
  }
  // Not quoted: a pasted key without its prefix would be printed back.
  if (positionals.length > 0)
    throw new SyncUsageError("sync takes options only, no other arguments");
  const choices = parseChoices(values);
  let settings: ConsoleSettings;
  try {
    settings = await consoleSettings(values);
  } catch (err) {
    // Says where the key came from, never what it is.
    throw err instanceof InvalidSecretError ? new SyncUsageError(err.message) : err;
  }
  const port = Number(settings.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw new SyncUsageError("--spoolease-port must be a port number");
  const connection = spooleaseConnectionFrom(settings, port);
  if (!connection)
    throw new SyncUsageError(
      `SpoolEase host and security key are required: ${SPOOLEASE_SETTINGS_HINT}`,
    );

  let api: FilamentProfilesConnection;
  try {
    api = await connectFilamentProfiles();
  } catch (err) {
    throw err instanceof MissingKeyError ? new SyncUsageError(err.message) : err;
  }
  return withSyncLock(() => planAndApply(io, values, choices, api, connection));
}

/** Reads both sides and the links, plans, asks and applies: under the sync lock, so no other run changes them meanwhile. */
async function planAndApply(
  io: SyncIo,
  values: SyncValues,
  choices: SyncChoices,
  api: FilamentProfilesConnection,
  connection: SpoolEaseConnection,
): Promise<number> {
  const spoolease = new SpoolEaseClient(connection);
  await checkKey(spoolease);
  const seSpools = await spoolease.listSpools();
  const listed = await mySpools(api.client, { account: api.account, refresh: values.refresh });
  const { book, warning, linkedElsewhere } = await loadBook(
    linksPath(),
    api.account,
    connection.host,
  );
  if (warning) io.stderr(`${warning}\n`);
  // The links as applied, and each filament they show a CSV code is, kept beside the ones the book has.
  const saveApplied = (applied: AppliedSync) =>
    saveBook(linksPath(), api.account, connection.host, {
      links: applied.links,
      filaments: applied.filaments,
      brandAliases: plan.brandAliases,
      answers: plan.answers,
    });

  const catalog = FilamentCatalog.open();
  const now = new Date();
  const tags = await cachedTags(api.account, listed.spools);
  const planWith = () =>
    planSync({
      spoolease: seSpools,
      tdfp: listed.spools,
      links: book.links,
      answers: book.answers,
      filaments: book.filaments,
      brandAliases: book.brandAliases,
      locations: book.locations,
      tags,
      choices,
      filamentsFor: (spool) =>
        catalog.search({ words: `${spool.brand} ${spool.material}` }, CATALOG_LOOKUP),
      filamentById: (id) => catalog.get(id)?.filament ?? null,
      canonicalFilament: (id) => catalog.get(id)?.filament.id ?? id,
      linkedElsewhere,
      now,
    });
  let plan: SyncPlan;
  // Spools of one filament nothing else tells apart: their 3DFP tags are read (a call each), then planned again (A2).
  const tagNotes: string[] = [];
  try {
    plan = planWith();
    if (plan.tagReads.length) {
      const reads = await readTags(api.client, plan.tagReads, {
        account: api.account,
        spools: listed.spools,
      });
      for (const [code, tag] of reads.tags) tags.set(code, tag);
      if (reads.calls) {
        const failed = reads.failed ? `, ${reads.failed} failed` : "";
        tagNotes.push(
          `Read the tags of ${plural(reads.read, "3DFP spool")} to tell them apart (${plural(reads.calls, "API call")}${failed}).`,
        );
      }
      if (reads.stopped)
        tagNotes.push(`Tags not read: ${reads.stopped}. The spools below stay asked.`);
      else if (reads.left)
        tagNotes.push(`${plural(reads.left, "more tag")} to read on the next run.`);
      if (reads.warning) tagNotes.push(`Warning: ${reads.warning}.`);
      if (reads.tags.size) plan = planWith();
    }
  } finally {
    catalog.close();
  }

  const fetched = listed.fromCache
    ? `list from ${utcMinute(listed.fetchedAt)}: no API call`
    : "1 API call";
  io.stdout(
    `Spool sync: SpoolEase ${connection.host} (${plural(seSpools.length, "spool")}) · 3DFilamentProfiles (${plural(listed.spools.length, "spool")}, ${fetched})\n\n`,
  );
  if (tagNotes.length) io.stdout(`${tagNotes.join("\n")}\n\n`);
  if (choices.only) {
    const spools = [...choices.only].map((id) => `#${id}`).join(", ");
    io.stdout(`Only ${spools}: every other spool is left as it is.\n\n`);
  }
  const lines = plan.rows.flatMap(rowLines);
  if (lines.length) io.stdout(`${lines.join("\n")}\n\n`);

  if (plan.changes === 0) {
    if (!values["dry-run"])
      reportSetAside(await saveApplied(await applySync(plan, api.client)), io);
    io.stdout("Nothing to change.\n");
    return 0;
  }
  const before = quotaLeft(await api.ledger.current());
  const summary = `${plural(plan.changes, "change")}: ${plural(plan.calls, "API call")}${before ? ` (${before})` : ""}.`;
  if (values["dry-run"]) {
    io.stdout(`${summary} Dry run: nothing changed.\n`);
    return 0;
  }
  io.stdout(`${summary}\n`);
  if (!values.yes) {
    const yes = (await io.confirm?.("Apply? [y/N] ")) ?? null;
    if (yes === null) {
      io.stdout("Not applied: pass --yes, or run this in a terminal to be asked.\n");
      return 0;
    }
    if (!yes) {
      io.stdout("Nothing changed.\n");
      return 0;
    }
  }

  await api.ledger.ensure(plan.calls);
  const failures: string[] = [];
  const applied = await applySync(plan, api.client, (outcome) => {
    if (outcome.ok) return;
    const row = outcome.row;
    const what =
      row.kind === "linked"
        ? `#${row.spool.id} ↔ ${row.tdfp.shortCode}`
        : row.kind === "add"
          ? `#${row.spool.id}`
          : row.kind === "replace"
            ? `#${row.spool.id} ↔ ${row.old.shortCode}`
            : row.kind === "zero"
              ? row.tdfp.shortCode
              : row.kind === "unlinked"
                ? `#${row.link.spoolease} ↔ ${row.link.tdfp}`
                : "";
    failures.push(labelled("Failed", `${what}: ${outcome.error}`));
  });
  reportSetAside(await saveApplied(applied), io);
  if (applied.outcomes.some((outcome) => outcome.ok || outcome.created)) await forgetSpools();

  const calls = applied.calls;
  const done = plan.changes - failures.length;
  if (failures.length) io.stdout(`${failures.join("\n")}\n`);
  const after = quotaLeft(await api.ledger.current());
  const failed = failures.length ? `, ${failures.length} failed` : "";
  io.stdout(
    `Done: ${plural(done, "change")} applied${failed} (${plural(calls, "API call")}${after ? `; ${after}` : ""}). Links: ${tildePath(linksPath())}\n`,
  );
  return failures.length ? 1 : 0;
}

export async function spoolSyncCommand(argv: string[], io: SyncIo): Promise<number> {
  try {
    return await run(argv, io);
  } catch (err) {
    if (
      err instanceof SyncUsageError ||
      (err instanceof TypeError && "code" in err && String(err.code).startsWith("ERR_PARSE_ARGS"))
    ) {
      io.stderr(`bambu-hando: error: ${err.message}\n\n${SYNC_USAGE}`);
      return 2;
    }
    if (err instanceof KeyCheckError) {
      io.stderr(`${err.message}\n`);
      return 2;
    }
    io.stderr(`bambu-hando: error: ${errorMessage(err)}\n`);
    // Setup: a choice that doesn't fit, another run or a newer link file in the way, the 3DFP key or quota.
    const setupError =
      err instanceof SyncPlanError ||
      err instanceof SyncLockedError ||
      err instanceof NewerLinkBookError ||
      err instanceof QuotaError ||
      (err instanceof FilamentProfilesError && (err.status === 401 || err.status === 402));
    return setupError ? 2 : 1;
  }
}
