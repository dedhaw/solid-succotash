/**
 * One file's diff in the review tab (`ReviewView.tsx`): a table of old line
 * number, new line number, sign and text, with a band where lines of the file
 * are left out. See docs/features/changes.md, "The review tab".
 */
import {
  type CSSProperties,
  type KeyboardEvent,
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { type DiffRow, SIGNS } from "../environment/diff";
import { colourDiff, type Segment } from "./diffColour";
import { NoteBox } from "./NoteBox";
import { linesLabel, type Note, placeOf, startNote } from "./notes";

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

/** One line of the diff. Memoized: a pick by dragging draws the table again at each line. */
const Line = memo(function Line({
  index,
  row,
  segments,
  picked,
}: {
  index: number;
  row: DiffRow;
  segments: Segment[] | undefined;
  picked: boolean;
}) {
  return (
    <tr className={`rv-row is-${row.kind}`} data-index={index} data-picked={picked || undefined}>
      <td className="rv-num">{row.old}</td>
      <td className="rv-num is-new">{row.new}</td>
      <td className="rv-sign">{SIGNS[row.kind]}</td>
      <td className="rv-code">
        <Text text={row.text} segments={segments} />
      </td>
    </tr>
  );
});

/** A line of the file, which can be commented on: not a band, nor what git says about a line. */
const isLine = (row: DiffRow | undefined): boolean =>
  row !== undefined && row.kind !== "hunk" && row.kind !== "note";

/** Rows picked for a comment, from the one it began on (`from`) to the last one reached (`to`). */
interface Pick {
  from: number;
  to: number;
}

/** As far from `from` towards `to` as the lines go on: a comment stays inside one hunk. */
export function reach(rows: readonly DiffRow[], from: number, to: number): number {
  const step = to < from ? -1 : 1;
  let last = from;
  for (let index = from; index !== to + step; index += step) {
    const row = rows[index];
    if (!row || row.kind === "hunk") break;
    if (isLine(row)) last = index;
  }
  return last;
}

/** The nearest line after (`step` 1) or before (-1) a row, or null. */
function nextLine(rows: readonly DiffRow[], from: number, step: 1 | -1): number | null {
  for (let index = from + step; index >= 0 && index < rows.length; index += step) {
    if (isLine(rows[index])) return index;
  }
  return null;
}

/** The index of the row whose numbers or sign were pressed. */
function pressed(target: EventTarget): number | null {
  const cell = (target as Element).closest(".rv-num, .rv-sign");
  const index = cell?.closest<HTMLElement>("tr[data-index]")?.dataset.index;
  return index === undefined ? null : Number(index);
}

interface DiffTableProps {
  worktree: string;
  path: string;
  rows: DiffRow[];
  /** Long lines wrap; without it the text scrolls sideways beside the numbers. */
  wrap: boolean;
  /** Comments on this file, drawn under their lines when these are here (`placeOf`). */
  notes: readonly Note[];
}

export const DiffTable = memo(function DiffTable({
  worktree,
  path,
  rows,
  wrap,
  notes,
}: DiffTableProps) {
  const bands = useMemo(() => hunkBands(rows), [rows]);
  const colours = useMemo(() => colourDiff(rows, path), [rows, path]);
  const table = useRef<HTMLTableElement>(null);
  const hintId = useId();
  const [pick, setPick] = useState<Pick | null>(null);
  /** The row a drag began on. */
  const drag = useRef<number | null>(null);

  // Other rows: what was picked is not where it was.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only when the rows change
  useEffect(() => {
    drag.current = null;
    setPick(null);
  }, [rows]);

  const low = pick ? Math.min(pick.from, pick.to) : -1;
  const high = pick ? Math.max(pick.from, pick.to) : -1;
  const comment = ({ from, to }: Pick) => {
    const lines = rows.slice(Math.min(from, to), Math.max(from, to) + 1).filter(isLine);
    startNote(worktree, path, lines);
    setPick(null);
  };
  // The button may be let go anywhere on the page.
  const finish = useRef(() => {});
  finish.current = () => {
    if (drag.current === null) return;
    drag.current = null;
    if (pick) comment(pick);
  };
  useEffect(() => {
    const up = () => finish.current();
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  }, []);

  const onKeyDown = (event: KeyboardEvent) => {
    // Not what is typed in a comment.
    if (event.target !== event.currentTarget) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = nextLine(rows, pick ? pick.to : -1, pick ? step : 1);
      event.preventDefault();
      if (next === null) return;
      const to = pick && event.shiftKey ? reach(rows, pick.from, next) : next;
      setPick({ from: pick && event.shiftKey ? pick.from : to, to });
      table.current
        ?.querySelector(`tr[data-index="${to}"]`)
        ?.scrollIntoView?.({ block: "nearest" });
    } else if (event.key === "Enter" && pick) {
      event.preventDefault();
      comment(pick);
    } else if (event.key === "Escape" && pick) {
      event.stopPropagation();
      setPick(null);
    }
  };

  const boxes = new Map<number, Note[]>();
  for (const note of notes) {
    const at = placeOf(note, rows);
    if (at >= 0) boxes.set(at, [...(boxes.get(at) ?? []), note]);
  }

  return (
    <>
      <p className="sr-only" id={hintId}>
        Arrow keys choose a line, with Shift several. Enter writes a comment on them.
      </p>
      <p className="sr-only" role="status">
        {pick ? `${linesLabel(rows.slice(low, high + 1).filter(isLine))} chosen` : ""}
      </p>
      <table
        ref={table}
        className="rv-diff"
        data-wrap={wrap || undefined}
        aria-label={`Diff of ${path}`}
        aria-describedby={hintId}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the keyboard's way to pick lines
        tabIndex={0}
        style={{ "--rv-digits": numberWidth(rows) } as CSSProperties}
        onKeyDown={onKeyDown}
        onMouseDown={(event) => {
          const index = event.button === 0 ? pressed(event.target) : null;
          if (index === null || !isLine(rows[index])) return;
          // No text is selected by the drag.
          event.preventDefault();
          drag.current = index;
          setPick({ from: index, to: index });
        }}
        onMouseMove={(event) => {
          if (drag.current === null) return;
          const row = (event.target as Element).closest<HTMLElement>("tr[data-index]");
          if (!row) return;
          const from = drag.current;
          const to = reach(rows, from, Number(row.dataset.index));
          if (pick?.to !== to) setPick({ from, to });
        }}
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
            const line = (
              <Line
                // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity; the list is replaced whole.
                key={index}
                index={index}
                row={row}
                segments={colours.get(row)}
                picked={index >= low && index <= high}
              />
            );
            const under = boxes.get(index);
            if (!under) return line;
            return [
              line,
              ...under.map((note) => (
                <tr key={`note-${note.id}`} className="rv-note-row">
                  <td colSpan={4}>
                    <NoteBox worktree={worktree} note={note} />
                  </td>
                </tr>
              )),
            ];
          })}
        </tbody>
      </table>
    </>
  );
});
