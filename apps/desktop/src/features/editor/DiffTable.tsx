/**
 * One file's diff in the review tab (`ReviewView.tsx`): a table of old line
 * number, new line number, sign and text, with a band where lines of the file
 * are left out. See docs/features/changes.md, "The review tab".
 */
import { type CSSProperties, memo, useMemo } from "react";
import { type DiffRow, SIGNS } from "../environment/diff";
import { colourDiff, type Segment } from "./diffColour";

/** The band over a hunk: how many lines are left out before it, and what it is in. */
export interface HunkBand {
  /** Unchanged lines between this hunk and the one before it, or the file's start. */
  skipped: number;
  /** The line git names the hunk by ("function a() {"), or "". */
  context: string;
}

/**
 * The band of every hunk row, by its index in `rows`. A hunk that leaves
 * nothing out (a file's first lines, a new file) has none.
 */
export function hunkBands(rows: readonly DiffRow[]): Map<number, HunkBand> {
  const bands = new Map<number, HunkBand>();
  let next = 1;
  rows.forEach((row, index) => {
    if (row.new !== null) next = row.new + 1;
    if (row.kind !== "hunk") return;
    // "-10,3 +12,4  function a() {": a side with no lines names the line before it.
    const place = /^-\d+(?:,\d+)? \+(\d+)(?:,(\d+))?(?: {2}(.*))?$/.exec(row.text);
    if (!place) return;
    const start = Number(place[1]) + (place[2] === "0" ? 1 : 0);
    const skipped = Math.max(0, start - next);
    if (skipped > 0) bands.set(index, { skipped, context: place[3] ?? "" });
    next = Math.max(next, start);
  });
  return bands;
}

/** Digits of the longest line number: how wide the number columns are. At least three, so most files line up. */
export function numberWidth(rows: readonly DiffRow[]): number {
  let most = 0;
  for (const row of rows) most = Math.max(most, row.old ?? 0, row.new ?? 0);
  return Math.max(3, String(most).length);
}

/** A line's text in its colours. */
function Text({ text, segments }: { text: string; segments: Segment[] | undefined }) {
  if (!segments) return text;
  return segments.map((segment, index) => {
    const name = [segment.code, segment.changed ? "rv-changed" : ""].filter(Boolean).join(" ");
    return name ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: segments have no identity; the list is replaced whole.
      <span key={index} className={name}>
        {segment.text}
      </span>
    ) : (
      segment.text
    );
  });
}

interface DiffTableProps {
  path: string;
  rows: DiffRow[];
  /** Long lines wrap; without it the text scrolls sideways beside the numbers. */
  wrap: boolean;
}

export const DiffTable = memo(function DiffTable({ path, rows, wrap }: DiffTableProps) {
  const bands = hunkBands(rows);
  const colours = useMemo(() => colourDiff(rows, path), [rows, path]);
  return (
    <table
      className="rv-diff"
      data-wrap={wrap || undefined}
      aria-label={`Diff of ${path}`}
      style={{ "--rv-digits": numberWidth(rows) } as CSSProperties}
    >
      <colgroup>
        <col className="rv-col-num" />
        <col className="rv-col-num" />
        <col className="rv-col-sign" />
        <col />
      </colgroup>
      <thead className="sr-only">
        <tr>
          <th scope="col">Old line</th>
          <th scope="col">New line</th>
          <th scope="col">Change</th>
          <th scope="col">Text</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => {
          if (row.kind === "hunk") {
            const band = bands.get(index);
            if (!band) return null;
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity; the list is replaced whole.
              <tr key={index} className="rv-row is-hunk">
                <td className="rv-gap" colSpan={3} aria-hidden="true">
                  ⋯
                </td>
                <td className="rv-band">
                  <span className="rv-skipped">
                    {`${band.skipped} unchanged ${band.skipped === 1 ? "line" : "lines"}`}
                  </span>
                  {band.context ? <span className="rv-context">{band.context}</span> : null}
                </td>
              </tr>
            );
          }
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity; the list is replaced whole.
            <tr key={index} className={`rv-row is-${row.kind}`}>
              <td className="rv-num">{row.old}</td>
              <td className="rv-num is-new">{row.new}</td>
              <td className="rv-sign">{SIGNS[row.kind]}</td>
              <td className="rv-code">
                <Text text={row.text} segments={colours.get(row)} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
});
