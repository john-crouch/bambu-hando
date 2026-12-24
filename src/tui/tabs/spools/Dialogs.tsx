// ABOUTME: The Spools tab's dialogs: how many spools to add (then their results), a barcode scan, and its filament choices.
// ABOUTME: spoolsDialog hands the open one to the shell's dialog layer; each names what it acts on; keys are in the footer.

import { Box, Text } from "ink";
import type { ReactElement, ReactNode } from "react";

import type { CopyableFilament } from "../../../spoolCopies.js";
import type { Ctx } from "../../core/types.js";
import {
  Busy,
  COLORS,
  DIALOG_WIDTH,
  Dialog,
  dialogInner,
  dialogRows,
  dialogWidth,
  Line,
  LinkedText,
  List,
  type ListRow,
  listPosition,
  plural,
  type Segment,
  TextField,
  textWidth,
  truncate,
  wrapText,
} from "../../ui/index.js";
import { segmentsWidth } from "../../ui/text.js";
import { swatchOf } from "./data.js";
import {
  type ChooseDialog,
  type CountDialog,
  type KnownDialog,
  MAX_COPIES,
  type ScanDialog,
  type Dialog as SpoolsDialogState,
  type SpoolsModel,
} from "./model.js";
import {
  type AnswerDialog,
  type LocationsDialog,
  locationChoices,
  OTHER_LOCATION,
} from "./sync.js";
import { locationRows } from "./syncLocations.js";

/** "1000 g on a 189 g spool", leaving out what the spool doesn't know. */
export function weightSummary(labelWeight: number | null, coreWeight: number | null): string {
  const net = labelWeight ? `${labelWeight} g` : "unknown weight";
  return coreWeight ? `${net} on a ${coreWeight} g spool` : `${net}, empty spool unknown`;
}

const blank = (width: number) => <Line segments={[]} width={width} />;

/** Sentences wrapped to the dialog, never cut. */
function Prose({
  text,
  width,
  color = COLORS.muted,
}: {
  text: string;
  width: number;
  color?: string;
}) {
  return (
    <>
      {wrapText(text, width).map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: positional lines of one paragraph.
        <Line key={index} segments={[{ text: line, color }]} width={width} />
      ))}
    </>
  );
}

function chip(colorCodes: string[]): Segment[] {
  const color = swatchOf(colorCodes);
  return color ? [{ text: "  ", backgroundColor: color }, { text: " " }] : [];
}

/** A filament's chip and name, the name wrapped to two lines (under itself, past the chip) rather than cut. */
function FilamentName({ filament, width }: { filament: CopyableFilament; width: number }) {
  const swatch = chip(filament.spool.colorCodes);
  const indent = segmentsWidth(swatch);
  const lines = wrapText(filament.name, width - indent);
  const name =
    lines.length <= 2 ? lines : [lines[0] ?? "", truncate(`${lines[1] ?? ""}…`, width - indent)];
  return (
    <>
      {name.map((line, index) => (
        <Line
          // biome-ignore lint/suspicious/noArrayIndexKey: positional lines of one name.
          key={index}
          segments={[
            ...(index === 0 ? swatch : [{ text: " ".repeat(indent) }]),
            { text: line, bold: true },
          ]}
          width={width}
        />
      ))}
    </>
  );
}

/** The filament a dialog acts on: chip and name, then brand · material · weights · code. */
function FilamentHead({ filament, width }: { filament: CopyableFilament; width: number }) {
  const { spool } = filament;
  return (
    <>
      <FilamentName filament={filament} width={width} />
      <Prose
        text={[
          spool.brand,
          [spool.material, spool.subtype].filter(Boolean).join(" "),
          weightSummary(spool.labelWeight, spool.coreWeight),
          filament.code,
        ]
          .filter(Boolean)
          .join(" · ")}
        width={width}
      />
    </>
  );
}

/** ‹ 2 ›: the arrow at a limit is dim, since that way goes no further. */
function Stepper({ count }: { count: number }): Segment[] {
  return [
    { text: "‹ ", color: count > 1 ? COLORS.accent : COLORS.muted },
    { text: String(count), color: COLORS.accent, bold: true },
    { text: " ›", color: count < MAX_COPIES ? COLORS.accent : COLORS.muted },
  ];
}

/** Prose wrapped to the dialog with a link at its end: on the last line when it fits there, else on its own. */
function ProseLink({ text, url, width }: { text: string; url: string; width: number }) {
  const lines = wrapText(text, width);
  const last = lines.pop() ?? "";
  const together = textWidth(`${last} ${url}`) <= width;
  return (
    <>
      {lines.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: positional lines of one paragraph.
        <Line key={index} segments={[{ text: line, color: COLORS.muted }]} width={width} />
      ))}
      {together ? null : <Line segments={[{ text: last, color: COLORS.muted }]} width={width} />}
      <Text wrap="truncate-end">
        {together ? <Text color={COLORS.muted}>{last} </Text> : null}
        <LinkedText parts={[{ text: url, url }]} />
      </Text>
    </>
  );
}

/** What a finished run did, in one line: every spool added, some, or none and why. */
export function copyOutcome(dialog: CountDialog): {
  text: string;
  tone: "ok" | "warning" | "failed";
} {
  if (dialog.error) return { text: `✗ Nothing added: ${dialog.error}`, tone: "failed" };
  const ids = dialog.results.flatMap((r) => (r.ok && r.id ? [`#${r.id}`] : []));
  const created = dialog.results.filter((r) => r.ok).length;
  const list = ids.length > 0 ? `: ${ids.join(", ")}` : "";
  if (created === dialog.results.length)
    return { text: `✓ ${plural(created, "spool")} added${list}`, tone: "ok" };
  if (created === 0) return { text: "✗ No spools added", tone: "failed" };
  return {
    text: `! ${created} of ${plural(dialog.results.length, "spool")} added${list}`,
    tone: "warning",
  };
}

const TONE_COLOR = { ok: COLORS.ok, warning: COLORS.warning, failed: COLORS.failed } as const;

function CountBody({ dialog, width }: { dialog: CountDialog; width: number }) {
  const { filament } = dialog;
  const outcome = dialog.phase === "done" ? copyOutcome(dialog) : null;
  return (
    <>
      <FilamentHead filament={filament} width={width} />
      {blank(width)}
      {dialog.phase === "choose" ? (
        <>
          <ProseLink
            text={`Copies of spool #${filament.spool.id} (the newest spool of this filament) go to`}
            url={dialog.url}
            width={width}
          />
          <Prose
            text={`The console has ${plural(filament.count, "spool")} of this filament. Only spool records are added.`}
            width={width}
          />
          {blank(width)}
          <Line
            segments={[
              { text: "How many  " },
              ...Stepper({ count: dialog.count }),
              { text: `  new ${dialog.count === 1 ? "spool" : "spools"}` },
            ]}
            width={width}
          />
        </>
      ) : outcome ? (
        <>
          <Prose text={outcome.text} width={width} color={TONE_COLOR[outcome.tone]} />
          {dialog.results.map((result, index) =>
            result.ok ? null : (
              <Prose
                // biome-ignore lint/suspicious/noArrayIndexKey: a failed copy has no ID; its number is its identity.
                key={index}
                text={`✗ spool ${index + 1}: ${result.error}`}
                width={width}
                color={COLORS.failed}
              />
            ),
          )}
        </>
      ) : (
        <Busy
          message={`Adding spool ${Math.min(dialog.results.length + 1, dialog.count)} of ${dialog.count}…`}
        />
      )}
    </>
  );
}

function ScanBody({
  dialog,
  model,
  width,
}: {
  dialog: ScanDialog;
  model: SpoolsModel;
  width: number;
}) {
  const known = model.barcodes?.size ?? 0;
  return (
    <>
      <Box flexDirection="row">
        <Line segments={[{ text: "Barcode  ", color: COLORS.muted }]} width={9} />
        <TextField
          value={dialog.text.value}
          cursor={dialog.text.cursor}
          focused
          placeholder="scan or type it"
          width={width - 9}
        />
      </Box>
      {dialog.error ? (
        <Prose text={dialog.error} width={width} color={COLORS.failed} />
      ) : (
        blank(width)
      )}
      {dialog.pending ? (
        <Busy message={`Looking up ${dialog.pending}…`} />
      ) : (
        <Prose
          text={
            model.barcodes === null
              ? "Reading the barcodes bambu-hando knows…"
              : known > 0
                ? `${plural(known, "barcode")} known; a new one asks which filament it is, once.`
                : "A new barcode asks which filament it is, once."
          }
          width={width}
        />
      )}
    </>
  );
}

function filamentRow(filament: CopyableFilament, label = filament.name): ListRow {
  const swatch = swatchOf(filament.spool.colorCodes);
  return {
    key: filament.code,
    ...(swatch ? { swatch } : {}),
    cells: [
      { text: label, grow: true },
      { text: plural(filament.count, "spool"), align: "right", dim: true, width: 9 },
    ],
  };
}

function KnownBody({ dialog, width }: { dialog: KnownDialog; width: number }) {
  const rows: ListRow[] = [
    filamentRow(dialog.filament, "More spools of it"),
    {
      key: "other",
      cells: [
        { text: "A different filament", grow: true },
        { text: "learned wrong?", dim: true, width: 14, align: "right" },
      ],
    },
  ];
  return (
    <>
      <Prose text="You told bambu-hando this barcode is" width={width} />
      <FilamentName filament={dialog.filament} width={width} />
      {blank(width)}
      <List rows={rows} cursor={dialog.cursor} height={2} width={width} />
    </>
  );
}

/** The last row of the filament choices: a filament the console has no spool of yet. */
const OTHER_ROW: ListRow = {
  key: "other",
  cells: [
    { text: "Other…", grow: true },
    { text: "find it in Add", dim: true, width: 14, align: "right" },
  ],
};

function ChooseBody({
  dialog,
  width,
  listHeight,
}: {
  dialog: ChooseDialog;
  width: number;
  listHeight: number;
}) {
  const rows = [...dialog.filaments.map((f) => filamentRow(f)), OTHER_ROW];
  return (
    <>
      <Prose
        text={
          dialog.gone
            ? `It was ${dialog.gone.name}, which no spool on the console is now.`
            : "Asked once, then remembered."
        }
        width={width}
      />
      {blank(width)}
      {dialog.saving ? (
        <Busy message={`Remembering barcode ${dialog.barcode}…`} />
      ) : (
        <List
          rows={rows}
          cursor={dialog.cursor}
          height={Math.max(1, Math.min(rows.length, listHeight))}
          width={width}
        />
      )}
    </>
  );
}

/** A sync question's answers (the one given marked), what the highlighted one does, or its note's field. */
function AnswerBody({
  dialog,
  width,
  listHeight,
}: {
  dialog: AnswerDialog;
  width: number;
  listHeight: number;
}) {
  if (dialog.searching) return <Busy message="Searching 3DFilamentProfiles…" />;
  if (dialog.note)
    return (
      <>
        <Prose text={dialog.note.label} width={width} color={COLORS.accent} />
        {blank(width)}
        <Box flexDirection="row">
          <Line segments={[{ text: "Note  ", color: COLORS.muted }]} width={6} />
          <TextField
            value={dialog.note.text.value}
            cursor={dialog.note.text.cursor}
            focused
            placeholder="optional, e.g. the nearest 3DFP has"
            width={width - 6}
          />
        </Box>
        {blank(width)}
        <Prose text="Kept in the new 3DFP spool's notes." width={width} />
      </>
    );
  const current = dialog.current ? JSON.stringify({ ...dialog.current, note: "" }) : null;
  const rows: ListRow[] = dialog.options.map((option, index) => ({
    key: String(index),
    ticked:
      option.action.kind === "answer" &&
      JSON.stringify({ ...option.action.answer, note: "" }) === current,
    cells: [{ text: option.label, grow: true }],
  }));
  const detail = dialog.options[dialog.cursor]?.detail ?? "";
  return (
    <>
      <List
        rows={rows}
        cursor={dialog.cursor}
        height={Math.max(1, Math.min(rows.length, listHeight))}
        width={width}
        marker="radio"
      />
      {blank(width)}
      <Prose text={detail} width={width} />
    </>
  );
}

/** The location map: each SpoolEase location and what it stands for on 3DFP, then the choices for one. */
function LocationsBody({
  dialog,
  model,
  width,
  listHeight,
}: {
  dialog: LocationsDialog;
  model: SpoolsModel;
  width: number;
  listHeight: number;
}) {
  const basis = model.sync.basis;
  if (!basis) return null;
  if (dialog.saving) return <Busy message="Saving the location map…" />;
  const error = dialog.error ? (
    <Prose text={`✗ ${dialog.error}`} width={width} color={COLORS.failed} />
  ) : null;
  const choosing = dialog.choosing;
  if (choosing?.other)
    return (
      <>
        <Box flexDirection="row">
          <Line segments={[{ text: "3DFP  ", color: COLORS.muted }]} width={6} />
          <TextField
            value={choosing.other.value}
            cursor={choosing.other.cursor}
            focused
            placeholder="the location's name on 3DFP"
            width={width - 6}
          />
        </Box>
        {blank(width)}
        <Prose
          text={`Spools that belong on ${choosing.from} pair with 3DFP spools there.`}
          width={width}
        />
        {error}
      </>
    );
  if (choosing) {
    const row = locationRows(basis).find((r) => r.spoolease === choosing.from);
    const rows: ListRow[] = locationChoices(model.sync).map((choice, index) => ({
      key: String(index),
      ticked:
        choice === null ? row?.how !== "mapped" : row?.how === "mapped" && row.tdfp === choice,
      cells: [
        {
          text:
            choice === null
              ? `Same name: ${choosing.from}`
              : choice === OTHER_LOCATION
                ? "Other…"
                : choice,
          grow: true,
        },
      ],
    }));
    return (
      <>
        <List
          rows={rows}
          cursor={choosing.cursor}
          height={Math.max(1, Math.min(rows.length, listHeight))}
          width={width}
          marker="radio"
        />
        {blank(width)}
        <Prose text="The list is the 3DFP locations your spools are at." width={width} />
        {error}
      </>
    );
  }
  const rows: ListRow[] = locationRows(basis).map((row) => ({
    key: row.spoolease,
    cells: [
      { text: row.spoolease, grow: true },
      {
        text:
          row.tdfp === null
            ? "unmapped"
            : `→ ${row.tdfp}${row.how === "same name" ? " (same name)" : ""}`,
        width: Math.min(28, Math.floor(width / 2)),
        ...(row.tdfp === null ? { dim: true } : {}),
      },
    ],
  }));
  return (
    <>
      {rows.length ? (
        <List
          rows={rows}
          cursor={dialog.cursor}
          height={Math.max(1, Math.min(rows.length, listHeight))}
          width={width}
        />
      ) : (
        <Prose
          text="No SpoolEase spool has an assigned location: give them one on the console, then r reads again."
          width={width}
        />
      )}
      {blank(width)}
      <Prose
        text="Spools pair by where they belong: a SpoolEase location stands for the 3DFP one of the same name, unless mapped here."
        width={width}
      />
      {error}
    </>
  );
}

function title(dialog: SpoolsDialogState): string {
  switch (dialog.kind) {
    case "count":
      // The body says what's happening and what happened; the title stays what the dialog is.
      return "More spools like this one";
    case "scan":
      return "Scan a barcode";
    case "known":
      return `Barcode ${dialog.barcode}`;
    case "choose":
      return `Which filament is ${dialog.barcode}?`;
    case "answer":
      return dialog.title;
    case "locations":
      return dialog.choosing ? `${dialog.choosing.from} on 3DFP` : "Locations";
  }
}

/** Dialog rows other than the content: borders and padding. */
const DIALOG_CHROME = 4;

export function SpoolsDialog({
  dialog,
  model,
  ctx,
}: {
  dialog: SpoolsDialogState;
  model: SpoolsModel;
  ctx: Ctx;
}) {
  const width = dialogWidth(ctx.bodyColumns, DIALOG_WIDTH + 8);
  const inner = dialogInner(width);
  let body: ReactNode;
  // Where the cursor is, when the choices scroll.
  let note = "";
  switch (dialog.kind) {
    case "count":
      body = <CountBody dialog={dialog} width={inner} />;
      break;
    case "scan":
      body = <ScanBody dialog={dialog} model={model} width={inner} />;
      break;
    case "known":
      body = <KnownBody dialog={dialog} width={inner} />;
      break;
    case "choose": {
      // Above the list: the line of prose (two when wrapped) and a blank.
      const prose = 3;
      const rows = dialog.filaments.length + 1;
      if (rows > dialogRows(ctx.bodyRows) - DIALOG_CHROME - prose)
        note = listPosition(dialog.cursor, rows);
      body = (
        <ChooseBody
          dialog={dialog}
          width={inner}
          listHeight={dialogRows(ctx.bodyRows) - DIALOG_CHROME - prose}
        />
      );
      break;
    }
    case "answer": {
      // Under the list: a blank and the highlighted answer's detail (two lines when wrapped).
      const below = 3;
      const room = dialogRows(ctx.bodyRows) - DIALOG_CHROME - below;
      if (dialog.options.length > room && !dialog.note)
        note = listPosition(dialog.cursor, dialog.options.length);
      body = <AnswerBody dialog={dialog} width={inner} listHeight={room} />;
      break;
    }
    case "locations": {
      // Under the list: a blank, two lines of prose and an error.
      const room = dialogRows(ctx.bodyRows) - DIALOG_CHROME - 4;
      body = <LocationsBody dialog={dialog} model={model} width={inner} listHeight={room} />;
      break;
    }
  }
  // The footer shows the dialog's keys (the tab is modal), so the dialog doesn't repeat them.
  return (
    <Dialog title={title(dialog)} width={width} {...(note ? { note } : {})}>
      {body}
    </Dialog>
  );
}

/** The tab's open dialog for the shell to draw over the dimmed body, else null. */
export function spoolsDialog(model: SpoolsModel, ctx: Ctx): ReactElement | null {
  return model.dialog ? <SpoolsDialog dialog={model.dialog} model={model} ctx={ctx} /> : null;
}
