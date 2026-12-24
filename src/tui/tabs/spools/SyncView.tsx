// ABOUTME: The Spools tab's 3DFP sync page: the plan's rows (questions first) beside or above the highlighted row's detail.
// ABOUTME: States: no console, reading, failed (with what fixes it), and the plan, with what applying it did.

import { Box } from "ink";
import type { ReactNode } from "react";

import type { Ctx } from "../../core/types.js";
import {
  Busy,
  COLORS,
  Detail,
  type DetailRow,
  Empty,
  ICONS,
  Line,
  List,
  type ListRow,
  labelColumn,
  listPosition,
  Panel,
  panelInner,
  plural,
  type Segment,
  toneColor,
  truncate,
  wrapText,
} from "../../ui/index.js";
import { consoleConnection, consoleUrl } from "./data.js";
import type { SpoolsModel } from "./model.js";
import { questionsLeft, type SyncPage, syncCursor, syncLayout, syncRows } from "./sync.js";
import { isQuestion, type PageRow, rowCode, rowDetail, rowStatus, rowTitle } from "./syncRows.js";

/** The detail panel's width beside the rows. */
function detailWidth(columns: number): number {
  return Math.min(56, Math.max(36, Math.round(columns * 0.4)));
}

const STATUS = 10;
const CODE = 8;

function listRow(row: PageRow, page: SyncPage): ListRow {
  const status = rowStatus(row.row);
  const outcome = page.outcomes?.get(row.key);
  const mark: { text: string; color: string } = outcome
    ? outcome.ok
      ? { text: `${ICONS.ok} done`, color: COLORS.ok }
      : { text: `${ICONS.failed} failed`, color: COLORS.failed }
    : row.answered
      ? { text: `${ICONS.ok} ${status.text}`, color: toneColor(status.tone) }
      : { text: status.text, color: toneColor(status.tone) };
  return {
    key: row.key,
    cells: [
      { text: mark.text, width: STATUS, color: mark.color },
      { text: rowTitle(row.row), grow: true },
      { text: rowCode(row.row), width: CODE, align: "right", dim: true },
    ],
  };
}

/** "12 spools · 3 to answer · 5 changes · 6 API calls", and what applying did once it has. */
function summary(page: SyncPage): string {
  const plan = page.plan;
  if (!plan) return "";
  const spools = page.basis?.spoolease.length ?? 0;
  const left = questionsLeft(page);
  const who = page.only
    ? `only ${page.only.map((id) => `#${id}`).join(", ")}`
    : plural(spools, "spool");
  const asked = left ? [`${left} to answer`] : [];
  if (page.outcomes) {
    // What applying did comes first: it's what a narrow panel keeps.
    const failed = [...page.outcomes.values()].filter((outcome) => !outcome.ok).length;
    const done = `${plural(plan.changes - failed, "change")} applied${failed ? `, ${failed} failed` : ""}`;
    return [`${done}: r reads again`, who, ...asked].join(" · ");
  }
  const parts = [
    who,
    ...asked,
    plan.changes ? plural(plan.changes, "change") : "nothing to change",
    ...(plan.changes ? [plural(plan.calls, "API call")] : []),
  ];
  if (page.applying) parts.unshift("applying…");
  else if (page.planning) parts.unshift("planning…");
  return parts.join(" · ");
}

function ListPanel({
  model,
  ctx,
  width,
  height,
}: {
  model: SpoolsModel;
  ctx: Ctx;
  width: number;
  height: number;
}) {
  const page = model.sync;
  const inner = panelInner(width, height);
  const rows = syncRows(page);
  const cursor = syncCursor(page, rows);
  const layout = syncLayout(page, ctx);
  const head: Segment[][] = [
    [{ text: ` ${summary(page)}`, color: COLORS.muted }],
    ...page.notes
      .slice(0, layout.head - 1 - (page.applyError ? 1 : 0))
      .map((note): Segment[] => [{ text: ` ${note}`, color: COLORS.warning }]),
    ...(page.applyError
      ? [[{ text: ` ${ICONS.failed} Not applied: ${page.applyError}`, color: COLORS.failed }]]
      : []),
  ];
  return (
    <Panel
      title="3DFP sync"
      subtitle={page.quota ?? "3DFilamentProfiles"}
      focused={!model.dialog}
      width={width}
      height={height}
      footerRight={listPosition(cursor, rows.length)}
    >
      {head.map((segments, index) => (
        <Line
          // biome-ignore lint/suspicious/noArrayIndexKey: positional lines above the rows.
          key={index}
          segments={segments.map((segment) => ({
            ...segment,
            text: truncate(segment.text, inner.width),
          }))}
          width={inner.width}
        />
      ))}
      {rows.length === 0 ? (
        <Line
          segments={[{ text: " Neither side has a spool to sync.", color: COLORS.muted }]}
          width={inner.width}
        />
      ) : (
        <List
          rows={rows.map((row) => listRow(row, page))}
          cursor={cursor}
          height={Math.max(0, inner.height - head.length)}
          width={inner.width}
          focused={!model.dialog}
        />
      )}
    </Panel>
  );
}

/** Long values wrapped under their label, so a question is read whole; past the panel's height, cut. */
function wrapped(rows: DetailRow[], width: number, height: number): DetailRow[] {
  const valueWidth = Math.max(8, width - 1 - labelColumn(rows) - 2 - 1);
  const lines = rows.flatMap((row) =>
    wrapText(row.value, valueWidth).map((value, index) => ({
      ...row,
      label: index === 0 ? row.label : "",
      value,
    })),
  );
  return lines.length <= height
    ? lines
    : [
        ...lines.slice(0, Math.max(0, height - 1)),
        { label: "", value: "…", tone: "muted" as const },
      ];
}

/** The detail panel's title: a question, or what the row does, in sentence case. */
function detailTitle(row: PageRow): string {
  if (isQuestion(row.row)) return row.answered ? "Answered" : "Question";
  const { text } = rowStatus(row.row);
  return `${text[0]?.toUpperCase() ?? ""}${text.slice(1)}`;
}

function DetailPanel({ page, width, height }: { page: SyncPage; width: number; height: number }) {
  const inner = panelInner(width, height);
  const rows = syncRows(page);
  const row = rows[syncCursor(page, rows)];
  if (!row)
    return (
      <Panel title="Detail" width={width} height={height}>
        <Line segments={[]} width={inner.width} />
      </Panel>
    );
  const outcome = page.outcomes?.get(row.key);
  const detail: DetailRow[] = [
    ...rowDetail(row.row, row.answered),
    ...(outcome && !outcome.ok
      ? [{ label: "Failed", value: outcome.error, tone: "failed" as const }]
      : []),
  ];
  return (
    <Panel title={detailTitle(row)} width={width} height={height}>
      <Detail rows={wrapped(detail, inner.width, inner.height)} width={inner.width} />
    </Panel>
  );
}

function StatePanel({
  model,
  ctx,
  width,
  height,
}: {
  model: SpoolsModel;
  ctx: Ctx;
  width: number;
  height: number;
}) {
  const page = model.sync;
  const inner = panelInner(width, height);
  const conn = consoleConnection(ctx.values);
  const prose = (text: string) => wrapText(text, Math.min(inner.width - 4, 60));
  let body: ReactNode;
  if (!conn)
    body = (
      <Empty
        title="No SpoolEase console set up"
        lines={prose(
          "This page pairs the console's spools with your 3DFilamentProfiles spools and keeps 3DFP's weights current.",
        )}
        action={{ keys: "enter", label: "open Settings" }}
        width={inner.width}
        height={inner.height}
      />
    );
  else if (page.state === "failed")
    body = (
      <Empty
        title={
          page.problem === "noKey"
            ? "No 3DFilamentProfiles API key"
            : page.problem === "spoolease"
              ? "Couldn't read the console"
              : "Couldn't read both sides"
        }
        lines={[
          ...prose(page.error),
          ...(page.problem === "noKey"
            ? ["", ...prose("Store one with `bambu-hando key set 3dfp`, then r.")]
            : []),
        ]}
        action={
          page.problem === "spoolease"
            ? { keys: "enter", label: "open Settings" }
            : { keys: "r", label: "read again" }
        }
        width={inner.width}
        height={inner.height}
      />
    );
  else
    body = (
      <Box width={inner.width} height={inner.height} justifyContent="center" alignItems="center">
        <Busy message={`Reading ${consoleUrl(conn)} and 3DFilamentProfiles…`} />
      </Box>
    );
  return (
    <Panel title="3DFP sync" focused width={width} height={height}>
      {body}
    </Panel>
  );
}

export function SyncView({ model, ctx }: { model: SpoolsModel; ctx: Ctx }) {
  const page = model.sync;
  const layout = syncLayout(page, ctx);
  const width = ctx.bodyColumns;
  if (!consoleConnection(ctx.values) || page.state !== "ready" || !page.plan)
    return <StatePanel model={model} ctx={ctx} width={width} height={layout.height} />;
  if (layout.wide) {
    const side = detailWidth(width);
    return (
      <Box flexDirection="row" width={width} height={layout.height} flexShrink={0}>
        <ListPanel model={model} ctx={ctx} width={width - side} height={layout.height} />
        <DetailPanel page={page} width={side} height={layout.height} />
      </Box>
    );
  }
  return (
    <Box flexDirection="column" width={width} height={layout.height} flexShrink={0}>
      <ListPanel model={model} ctx={ctx} width={width} height={layout.listHeight} />
      {layout.stacked ? (
        <DetailPanel page={page} width={width} height={layout.height - layout.listHeight} />
      ) : null}
    </Box>
  );
}
