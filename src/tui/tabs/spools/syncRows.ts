// ABOUTME: The 3DFP sync page's pure pieces: the answers each sync question offers, the planner choices they make, and
// ABOUTME: each plan row as the page lists it (status, name, 3DFP code) and details it (both sides, the question, the answer).

import { filamentName } from "../../../filamentCatalogSync.js";
import type { TdfpSpool } from "../../../filamentProfiles.js";
import type { SpoolRecord } from "../../../spoolease.js";
import type { SyncChoices, SyncPlan, SyncRow } from "../../../spoolSync.js";
import { EVIDENCE_WHY, seName, spoolFacts, tdfpFacts, tdName } from "../../../spoolSyncSession.js";
import type { DetailRow, Tone } from "../../ui/index.js";

/** An answer to one sync question, as the planner's choices take it (`3dfp sync`'s flags). */
export type SyncAnswer =
  | { kind: "link"; code: string }
  | { kind: "pairAny" }
  | { kind: "distinct"; code: string }
  /** The extra record → the one it duplicates: both SpoolEase ids or both 3DFP short codes. */
  | { kind: "duplicate"; extra: string; of: string }
  | { kind: "add"; filamentId: number; note: string }
  | { kind: "same"; filamentId: number }
  | { kind: "local" }
  | { kind: "usedUp" }
  | { kind: "keep" }
  | { kind: "restore" }
  | { kind: "replace" }
  | { kind: "forget" };

/** An answer, with the question as it was asked (so it can be changed once the plan no longer asks it). */
export interface Answered {
  question: SyncRow;
  answer: SyncAnswer;
  /** The option's label, as the row's detail shows it. */
  label: string;
}

export type OptionAction =
  /** note: the answer adds a 3DFP spool, which takes a note next. */
  | { kind: "answer"; answer: SyncAnswer; note?: boolean }
  /** One search on 3DFilamentProfiles for the spool's filament (one API call), then the plan again. */
  | { kind: "search"; words: string }
  | { kind: "undo" };

export interface AnswerOption {
  label: string;
  /** What it does, shown dim beside the label. */
  detail: string;
  action: OptionAction;
}

const QUESTIONS = new Set<SyncRow["kind"]>([
  "ambiguous",
  "suggest",
  "variant",
  "spoolease-deleted",
  "changed",
  "tdfp-deleted",
]);

export function isQuestion(row: SyncRow): boolean {
  return QUESTIONS.has(row.kind);
}

/** The SpoolEase spool a row is about; null for a 3DFP spool alone (a leftover's spool has its linked row). */
export function spoolIdOf(row: SyncRow): string | null {
  switch (row.kind) {
    case "spoolease-deleted":
    case "unlinked":
      return row.link.spoolease;
    case "settled":
      return row.spool?.id ?? null;
    case "zero":
    case "leftover":
    case "tdfp-only":
      return null;
    default:
      return row.spool.id;
  }
}

/** A row's place on the page, stable across plans: its SpoolEase spool, else its 3DFP spool. */
export function rowKey(row: SyncRow): string {
  const id = spoolIdOf(row);
  if (id !== null) return `spool:${id}`;
  if (row.kind === "zero" || row.kind === "leftover" || row.kind === "tdfp-only")
    return `tdfp:${row.tdfp.shortCode}`;
  return `tdfp:${row.kind === "settled" ? (row.tdfp?.shortCode ?? "") : ""}`;
}

/**
 * Each row's key, in the plan's order: rowKey, and for a key already taken (a reused SpoolEase ID's deleted spool
 * and its new one, a link dropped and the one replacing it) the same with `#2`, `#3`. Plans alike key alike.
 */
export function rowKeys(rows: readonly SyncRow[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const key = rowKey(row);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count === 1 ? key : `${key}#${count}`;
  });
}

/**
 * Where the answer about a row's spool is kept. A SpoolEase spool deleted with its ID reused has a question of its
 * own beside the new spool's, so its answers are kept apart ("gone:<id>").
 */
export function answerSlot(row: SyncRow): string | null {
  const id = spoolIdOf(row);
  if (id === null) return null;
  const gone =
    row.kind === "spoolease-deleted" ||
    (row.kind === "unlinked" && row.spool === null && row.reason !== "forgotten");
  return `${gone ? "gone" : "spool"}:${id}`;
}

const answer = (label: string, detail: string, given: SyncAnswer, note = false): AnswerOption => ({
  label,
  detail,
  action: note ? { kind: "answer", answer: given, note } : { kind: "answer", answer: given },
});

const searchWords = (spool: SpoolRecord): string =>
  [spool.brand, spool.material, spool.subtype, spool.colorName].filter(Boolean).join(" ");

/** Candidates a duplicate answer is offered for: past three, the pairs are too many to list. */
const DUPLICATE_CANDIDATES = 3;

function ambiguousOptions(
  row: Extract<SyncRow, { kind: "ambiguous" }>,
  only: readonly string[] | null,
): AnswerOption[] {
  const id = row.spool.id;
  const codes = row.candidates.map((tdfp) => tdfp.shortCode);
  // Each pair of candidates both ways round: either may be the one entered twice.
  // Planning some spools alone, the planner takes a duplicate only of a spool among them: none of 3DFP's own.
  const pairs =
    row.candidates.length <= DUPLICATE_CANDIDATES && !only
      ? codes.flatMap((a, i) =>
          codes.slice(i + 1).flatMap((b): [string, string][] => [
            [b, a],
            [a, b],
          ]),
        )
      : [];
  const twice = pairs.map(([extra, of]) =>
    answer(`${extra} is ${of} entered twice on 3DFP`, `leaves ${extra} alone, to delete by hand`, {
      kind: "duplicate",
      extra,
      of,
    }),
  );
  return [
    ...row.candidates.map((tdfp) =>
      answer(
        `Link to ${tdfp.shortCode}`,
        `${tdfp.shortCode}: ${tdfpFacts(tdfp)}; #${id}: ${spoolFacts(row.spool)}`,
        { kind: "link", code: tdfp.shortCode },
      ),
    ),
    ...(row.anyWay
      ? [answer("Pair them any way", "closest weights first", { kind: "pairAny" })]
      : []),
    ...row.candidates.map((tdfp) =>
      answer(`${tdfp.shortCode} is another filament`, "a different formula, say", {
        kind: "distinct",
        code: tdfp.shortCode,
      }),
    ),
    // B3: one 3DFP spool for several SpoolEase ones: maybe one of them is this spool entered twice.
    ...(row.candidates.length === 1
      ? row.rivals
          .filter((rival) => !only || only.includes(rival))
          .map((rival) =>
            answer(`#${rival} is this spool entered twice`, `leaves #${rival} alone`, {
              kind: "duplicate",
              extra: rival,
              of: id,
            }),
          )
      : twice),
  ];
}

const LOCAL = (detail: string): AnswerOption =>
  answer("Keep its filament off 3DFP", detail, { kind: "local" });

/**
 * The answers a question takes, in the order the dialog lists them. searched: its one online search is spent; only:
 * the spools the page plans alone, if it does.
 */
export function answerOptions(
  row: SyncRow,
  { searched, only = null }: { searched: boolean; only?: readonly string[] | null },
): AnswerOption[] {
  switch (row.kind) {
    case "ambiguous":
      return ambiguousOptions(row, only);
    case "suggest":
      return [
        ...row.filaments.map((filament) =>
          answer(
            `Add as ${filamentName(filament)}`,
            `#${filament.id}`,
            { kind: "add", filamentId: filament.id, note: "" },
            true,
          ),
        ),
        ...(row.filaments.length === 0 && !searched
          ? [
              {
                label: "Search 3DFP online",
                detail: "1 API call",
                action: { kind: "search", words: searchWords(row.spool) } as const,
              },
            ]
          : []),
        LOCAL("every spool of its custom filament"),
      ];
    case "variant": {
      // Each filament it could be, once; one alone is named by its CSV codes.
      const fitting = new Map(row.filaments.map((f) => [f.id, filamentName(f)]));
      for (const tdfp of row.candidates)
        if (tdfp.filamentId > 0 && !fitting.has(tdfp.filamentId))
          fitting.set(tdfp.filamentId, tdName(tdfp));
      return [
        ...[...fitting].map(([filamentId, name]) =>
          answer(
            `The same filament as ${fitting.size === 1 ? row.codes.join(", ") : name}`,
            `#${filamentId}`,
            { kind: "same", filamentId },
          ),
        ),
        LOCAL("every spool of its custom filament"),
        ...row.filaments.map((filament) =>
          answer(
            `Add as ${filamentName(filament)}, the nearest`,
            "with a note",
            { kind: "add", filamentId: filament.id, note: "" },
            true,
          ),
        ),
      ];
    }
    case "spoolease-deleted":
      return [
        answer("Used up or given away", "3DFP's set to 0 g", { kind: "usedUp" }),
        answer("Deleted by mistake", "unlinked: import its 3DFP spool again", {
          kind: "restore",
        }),
        answer("Keep 3DFP's as it is", "unlinked", { kind: "keep" }),
      ];
    case "changed":
      return [
        answer("The link is right", "keeps them linked", { kind: "keep" }),
        ...(row.replaceWith === null
          ? []
          : [
              answer(
                "Replace the 3DFP spool",
                `a new one of #${row.replaceWith}, ${row.tdfp.shortCode} set to 0 g (2 API calls)`,
                { kind: "replace" },
              ),
            ]),
        answer("Different filaments", "unlinks them", { kind: "forget" }),
      ];
    case "tdfp-deleted":
      return [
        answer("Add it to 3DFP again", "a new 3DFP spool", { kind: "restore" }),
        answer("Keep it on SpoolEase only", "never added again", { kind: "local" }),
      ];
    default:
      return [];
  }
}

/** The planner's choices for these answers (keyed by SpoolEase id), for every spool or only some (A5). */
export function choicesOf(
  answers: ReadonlyMap<string, Answered>,
  only: readonly string[] | null,
): SyncChoices {
  const choices: SyncChoices = {};
  const set = (
    name: "pairAny" | "local" | "usedUp" | "keep" | "restore" | "replace" | "forget",
    id: string,
  ) => {
    const ids = choices[name] ?? new Set<string>();
    ids.add(id);
    choices[name] = ids;
  };
  const put = <V>(
    name: "link" | "distinct" | "duplicate" | "add" | "same" | "notes",
    key: string,
    value: V,
  ) => {
    const map = (choices[name] ?? new Map()) as Map<string, V>;
    map.set(key, value);
    (choices as Record<string, unknown>)[name] = map;
  };
  for (const { question, answer: given } of answers.values()) {
    const id = spoolIdOf(question);
    // The planner refuses an answer about a spool the page doesn't plan.
    if (id === null || (only && !only.includes(id))) continue;
    switch (given.kind) {
      case "link":
        put("link", id, given.code);
        break;
      case "distinct":
        put("distinct", id, given.code);
        break;
      case "duplicate":
        put("duplicate", given.extra, given.of);
        break;
      case "add":
        put("add", id, given.filamentId);
        if (given.note) put("notes", id, given.note);
        break;
      case "same":
        put("same", id, given.filamentId);
        break;
      default:
        set(given.kind, id);
    }
  }
  if (only) choices.only = new Set(only);
  return choices;
}

/** The answers about spools a plan of only some leaves out: applying or refusing that plan says nothing of them. */
export function answersOutside(
  answers: ReadonlyMap<string, Answered>,
  only: readonly string[] | null,
): Map<string, Answered> {
  return new Map(
    [...answers].filter(([, { question }]) => {
      const id = spoolIdOf(question);
      return only !== null && id !== null && !only.includes(id);
    }),
  );
}

/** A row as the page lists it. answered: the answer given for its spool, when there is one. */
export interface PageRow {
  key: string;
  row: SyncRow;
  answered: Answered | null;
}

/** Whether a row is one of the plan's changes, as the planner counts them (its spool kept off 3DFP is one). */
export function isChange(row: SyncRow): boolean {
  switch (row.kind) {
    case "linked":
      return row.before === null || row.patch !== null;
    case "add":
    case "replace":
    case "unlinked":
    case "zero":
    case "leftover":
      return true;
    case "settled":
      return row.answered;
    default:
      return false;
  }
}

/** The plan's rows: questions first, then changes, then what stays as it is, each in the plan's order. */
export function pageRows(plan: SyncPlan, answers: ReadonlyMap<string, Answered>): PageRow[] {
  const keys = rowKeys(plan.rows);
  const rows = plan.rows.map((row, index) => {
    const slot = answerSlot(row);
    return {
      key: keys[index] ?? rowKey(row),
      row,
      answered: (slot !== null && answers.get(slot)) || null,
    };
  });
  const rank = ({ row }: PageRow) => (isQuestion(row) ? 0 : isChange(row) ? 1 : 2);
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => rank(a.row) - rank(b.row) || a.index - b.index)
    .map(({ row }) => row);
}

/** One word for what a row does, and its tone. */
export function rowStatus(row: SyncRow): { text: string; tone: Tone } {
  if (isQuestion(row)) return { text: "answer", tone: "warning" };
  switch (row.kind) {
    case "linked":
      if (row.before === null) return { text: "link", tone: "accent" };
      if (row.patch) return { text: "update", tone: "accent" };
      if (row.weight.kind === "weigh") return { text: "weigh", tone: "warning" };
      if (row.weight.kind === "unweighed") return { text: "unweighed", tone: "muted" };
      return { text: "in step", tone: "ok" };
    case "add":
      return { text: "add", tone: "accent" };
    case "replace":
      return { text: "replace", tone: "accent" };
    case "unlinked":
      return { text: "unlink", tone: "accent" };
    case "zero":
      return { text: "finish", tone: "accent" };
    case "leftover":
      return { text: "clean up", tone: "accent" };
    case "settled":
      return row.why === "duplicate"
        ? { text: "duplicate", tone: "muted" }
        : row.why === "held"
          ? { text: "waiting", tone: "muted" }
          : { text: "local", tone: "muted" };
    default:
      return { text: "3DFP only", tone: "muted" };
  }
}

/** The SpoolEase spool a row is about by name, else the 3DFP spool's. */
export function rowTitle(row: SyncRow): string {
  switch (row.kind) {
    case "spoolease-deleted":
      return `#${row.link.spoolease} ${tdName(row.tdfp)}`;
    case "unlinked":
      return row.spool
        ? `#${row.spool.id} ${seName(row.spool)}`
        : `#${row.link.spoolease} ${row.tdfp ? tdName(row.tdfp) : ""}`.trim();
    case "settled":
      return row.spool
        ? `#${row.spool.id} ${seName(row.spool)}`
        : row.tdfp
          ? `${row.tdfp.shortCode} ${tdName(row.tdfp)}`
          : "";
    case "zero":
    case "leftover":
    case "tdfp-only":
      return `${row.tdfp.shortCode} ${tdName(row.tdfp)}`;
    default:
      return `#${row.spool.id} ${seName(row.spool)}`;
  }
}

/** The 3DFP side, short: its code, "new", or how many fit. */
export function rowCode(row: SyncRow): string {
  switch (row.kind) {
    case "linked":
    case "changed":
    case "spoolease-deleted":
      return row.tdfp.shortCode;
    case "replace":
      return row.old.shortCode;
    case "add":
      return "new";
    case "unlinked":
      return row.link.tdfp;
    case "ambiguous":
      return `${row.candidates.length} fit`;
    case "variant":
      return row.candidates[0]?.shortCode ?? "";
    default:
      // A 3DFP spool alone (zero, leftover, tdfp-only) has its code in its name already.
      return "";
  }
}

const seRows = (spool: SpoolRecord): DetailRow[] => [
  { label: "SpoolEase", value: `#${spool.id} ${seName(spool)}` },
  { label: "", value: spoolFacts(spool) },
];
const tdRows = (tdfp: TdfpSpool, label = "3DFP"): DetailRow[] => [
  { label, value: `${tdfp.shortCode} ${tdName(tdfp)}` },
  { label: "", value: tdfpFacts(tdfp) },
];

function weightText(row: Extract<SyncRow, { kind: "linked" }>): string {
  const weight = row.weight;
  switch (weight.kind) {
    case "push":
      return `3DFP ${row.tdfp.remainingGrams} → ${weight.grams} g, from SpoolEase`;
    case "weigh":
      return "the two disagree: put it on SpoolEase's scale (only the scale sets SpoolEase's weight)";
    case "unweighed":
      return "SpoolEase hasn't weighed it yet";
    default:
      return "the weights agree";
  }
}

function questionText(row: SyncRow): string {
  switch (row.kind) {
    case "ambiguous": {
      const rivals = row.rivals.map((rival) => `#${rival}`).join(", ");
      const [only] = row.candidates;
      if (row.candidates.length === 1 && only)
        return `3DFP spool ${only.shortCode} fits it and ${rivals}: is it this one?`;
      return row.rivals.length
        ? `Several 3DFP spools fit, and they fit ${rivals} too: which is this one?`
        : "Several 3DFP spools fit: which is this one?";
    }
    case "suggest":
      return row.filaments.length
        ? "Not on 3DFP, and several catalog filaments fit: which is it?"
        : "Not on 3DFP, and no catalog filament fits it";
    case "variant":
      return `It fits a filament custom filament ${row.codes.join(", ")} already is: the same name for another filament?`;
    case "spoolease-deleted": {
      const left =
        row.grams === null
          ? "how much was left is unknown"
          : `${row.grams} g left at the last sync`;
      return row.reused
        ? `SpoolEase's #${row.link.spoolease} is another spool now (${left})`
        : `SpoolEase has no spool #${row.link.spoolease} any more (${left})`;
    }
    case "changed":
      return row.moved.length === 0
        ? `Its custom filament is 3DFP filament #${row.expected}, this 3DFP spool #${row.tdfp.filamentId}`
        : `The filament changed since they were linked (${row.moved.map((side) => (side === "spoolease" ? "SpoolEase" : "3DFP")).join(" and ")})`;
    case "tdfp-deleted":
      return `Its 3DFP spool was deleted${row.grams === null ? "" : `, with ${row.grams} g left here`}`;
    default:
      return "";
  }
}

function changeText(row: SyncRow): string {
  switch (row.kind) {
    case "linked": {
      const why =
        row.before !== null
          ? null
          : row.how === "chosen"
            ? "linked as answered"
            : row.how === "recorded"
              ? "linked: 3DFP keeps its SpoolEase ID"
              : row.evidence
                ? `linked: ${EVIDENCE_WHY[row.evidence]}`
                : "linked: same brand, material and color";
      // A null tag is a clear: an old tag a moved link's failed clear left there.
      const tag =
        row.patch?.bambuTagId === null
          ? "an old tag cleared from its 3DFP spool"
          : row.patch?.bambuTagId !== undefined
            ? "its tag written to 3DFP"
            : null;
      return [why, weightText(row), tag].filter(Boolean).join("; ");
    }
    case "add": {
      const as = row.filament ? filamentName(row.filament) : `filament #${row.filamentId}`;
      const grams = row.grams === null ? "at the filament's own weight" : `at ${row.grams} g`;
      return `Added to 3DFP as ${as} ${grams}${row.tag ? ", with its tag" : ""}${row.note ? `, notes "${row.note}"` : ""}`;
    }
    case "replace":
      return `A new 3DFP spool of #${row.filamentId} replaces ${row.old.shortCode}, which goes to 0 g`;
    case "unlinked":
      return {
        asked: "Unlinked, as asked",
        replaced: "Unlinked: replaced by another link",
        "spoolease-gone": "Unlinked: SpoolEase has no such spool any more",
        "tdfp-gone": "Unlinked: 3DFilamentProfiles has no such spool any more",
        "used-up": "Unlinked: used up, 3DFP's set to 0 g",
        forgotten: "Unlinked: different filaments, as answered",
      }[row.reason];
    case "zero":
      return "Set to 0 g and its SpoolEase ID cleared: an earlier sync's update didn't go through";
    case "leftover":
      return `SpoolEase ID #${row.spoolease} ${"bambuTagId" in row.patch ? "and its tag cleared" : "cleared"}, #${row.spoolease} is linked to ${row.of ?? "no 3DFP spool"} now: an earlier sync's update didn't go through`;
    case "settled":
      return {
        "local-only": "Kept off 3DFP, as answered",
        "deleted-on-3dfp": "Deleted on 3DFP, used up",
        duplicate: `The same spool as ${row.spool ? "#" : ""}${row.of ?? ""}: delete it by hand`,
        held: "A new spool under a linked spool's ID: answer the question about the old one first",
      }[row.why];
    case "tdfp-only":
      return "No SpoolEase spool fits: enter imports it from Add";
    default:
      return "";
  }
}

/** What the detail panel says about a row: both sides, the question or change, and its answer. */
export function rowDetail(row: SyncRow, answered: Answered | null): DetailRow[] {
  const sides: DetailRow[] = [];
  if ("spool" in row && row.spool) sides.push(...seRows(row.spool));
  if (row.kind === "linked" || row.kind === "changed" || row.kind === "spoolease-deleted")
    sides.push(...tdRows(row.tdfp));
  else if (row.kind === "replace") sides.push(...tdRows(row.old));
  else if ((row.kind === "zero" || row.kind === "leftover" || row.kind === "tdfp-only") && row.tdfp)
    sides.push(...tdRows(row.tdfp));
  else if (row.kind === "settled" && row.tdfp) sides.push(...tdRows(row.tdfp));
  const answerRow: DetailRow[] = answered
    ? [{ label: "Answer", value: answered.label, tone: "accent" }]
    : [];
  if (!isQuestion(row))
    return [...sides, { label: "Change", value: changeText(row) }, ...answerRow];
  const candidates =
    row.kind === "ambiguous" || row.kind === "variant"
      ? row.candidates.map((tdfp) => ({
          label: tdfp.shortCode,
          value: `${tdName(tdfp)} · ${tdfpFacts(tdfp)}`,
        }))
      : [];
  const filaments =
    row.kind === "suggest" || row.kind === "variant"
      ? row.filaments.map((filament) => ({
          label: `#${filament.id}`,
          value: filamentName(filament),
        }))
      : [];
  return [
    ...sides,
    { label: "Question", value: questionText(row) },
    ...candidates,
    ...filaments,
    answered
      ? { label: "Answer", value: answered.label, tone: "accent" }
      : { label: "Answer", value: "enter to answer", tone: "warning" },
  ];
}
