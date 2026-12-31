/**
 * What the review tab's diffs are coloured with: the syntax of the code, as in
 * the editor, and the part of a changed line that changed. Both are worked out
 * from the diff alone, a hunk at a time: the file itself is not read.
 * See docs/features/changes.md, "The review tab".
 */
import { LanguageSupport } from "@codemirror/language";
import { highlightTree } from "@lezer/highlight";
import type { DiffRow } from "../environment/diff";
import { languageFor } from "./language";
import { codeHighlighter } from "./theme";

/** A run of a line's text drawn one way. */
export interface Segment {
  text: string;
  /** Classes of its syntax colour (`code.css`), or "". */
  code: string;
  /** Inside the part of the line that changed. */
  changed: boolean;
}

interface Span {
  from: number;
  to: number;
  code: string;
}

type Range = [from: number, to: number];

/** Past these a line, or a hunk's side, stays plain: generated code, and slow to read. */
const LINE_MAX = 2000;
const SIDE_MAX = 200_000;
/** Words of a line's changed middle compared one by one; a longer middle is marked whole. */
const WORDS_MAX = 200;
/** A pair of lines with less than this in common is two lines, not one edited. */
const ALIKE = 0.4;

/** Syntax spans of each of `rows`, which are lines that follow one another. */
function paint(rows: readonly DiffRow[], support: LanguageSupport, into: Map<DiffRow, Span[]>) {
  const text = rows.map((row) => row.text).join("\n");
  if (text.length > SIDE_MAX || rows.some((row) => row.text.length > LINE_MAX)) return;
  let line = 0;
  let start = 0;
  highlightTree(support.language.parser.parse(text), codeHighlighter, (from, to, code) => {
    // Spans come in order; one can run over several lines (a comment, a string).
    let at = from;
    while (at < to) {
      let row = rows[line];
      while (row && at > start + row.text.length) {
        start += row.text.length + 1;
        line += 1;
        row = rows[line];
      }
      if (!row) return;
      const end = Math.min(to, start + row.text.length);
      if (end > at) {
        const spans = into.get(row) ?? [];
        spans.push({ from: at - start, to: end - start, code });
        into.set(row, spans);
      }
      at = Math.max(end, start + row.text.length) + 1;
    }
  });
}

/** What of `before` and of `after` differs, by whole words; null when they are not one line edited. */
export function changedRanges(before: string, after: string): [Range[], Range[]] | null {
  if (before.length > LINE_MAX || after.length > LINE_MAX) return null;
  const split = (text: string) => text.match(/\w+|\s+|[^\w\s]/gu) ?? [];
  const a = split(before);
  const b = split(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail += 1;
  }
  const keptA = a.map((_, index) => index < head || index >= a.length - tail);
  const keptB = b.map((_, index) => index < head || index >= b.length - tail);
  const rows = a.length - head - tail;
  const columns = b.length - head - tail;
  if (rows > 0 && columns > 0 && rows <= WORDS_MAX && columns <= WORDS_MAX) {
    // The longest run of words the two middles share, in order.
    const width = columns + 1;
    const best = new Uint16Array((rows + 1) * width);
    const at = (row: number, column: number) => best[row * width + column] ?? 0;
    for (let row = rows - 1; row >= 0; row -= 1) {
      for (let column = columns - 1; column >= 0; column -= 1) {
        best[row * width + column] =
          a[head + row] === b[head + column]
            ? at(row + 1, column + 1) + 1
            : Math.max(at(row + 1, column), at(row, column + 1));
      }
    }
    let row = 0;
    let column = 0;
    while (row < rows && column < columns) {
      if (a[head + row] === b[head + column]) {
        keptA[head + row] = true;
        keptB[head + column] = true;
        row += 1;
        column += 1;
      } else if (at(row + 1, column) >= at(row, column + 1)) row += 1;
      else column += 1;
    }
  }
  const letters = (words: string[], kept: boolean[]) =>
    words.reduce((sum, word, index) => sum + (kept[index] ? word.trim().length : 0), 0);
  const all = Math.max(before.replace(/\s/g, "").length, after.replace(/\s/g, "").length);
  if (all === 0 || letters(a, keptA) / all < ALIKE) return null;
  return [ranges(a, keptA), ranges(b, keptB)];
}

/** The words not kept, as ranges of the line; a lone space between two of them is taken along. */
function ranges(words: string[], kept: boolean[]): Range[] {
  const found: Range[] = [];
  let at = 0;
  words.forEach((word, index) => {
    const gap =
      kept[index] && word === " " && kept[index - 1] === false && kept[index + 1] === false;
    if (!kept[index] || gap) {
      const last = found[found.length - 1];
      if (last && last[1] === at) last[1] = at + word.length;
      else found.push([at, at + word.length]);
    }
    at += word.length;
  });
  return found;
}

/** Cuts a line where its colour changes or a mark begins or ends. */
function cut(text: string, spans: readonly Span[], marks: readonly Range[]): Segment[] {
  const edges = new Set([0, text.length]);
  for (const span of spans) edges.add(span.from).add(span.to);
  for (const [from, to] of marks) edges.add(from).add(to);
  const points = [...edges].sort((one, other) => one - other);
  const segments: Segment[] = [];
  let span = 0;
  let mark = 0;
  for (let index = 0; index + 1 < points.length; index += 1) {
    const from = points[index] ?? 0;
    const to = points[index + 1] ?? 0;
    while ((spans[span]?.to ?? Number.POSITIVE_INFINITY) <= from) span += 1;
    while ((marks[mark]?.[1] ?? Number.POSITIVE_INFINITY) <= from) mark += 1;
    segments.push({
      text: text.slice(from, to),
      code:
        (spans[span]?.from ?? Number.POSITIVE_INFINITY) <= from ? (spans[span]?.code ?? "") : "",
      changed: (marks[mark]?.[0] ?? Number.POSITIVE_INFINITY) <= from,
    });
  }
  return segments;
}

/** The segments of the rows that are not one plain run, for the diff of the file at `path`. */
export function colourDiff(rows: readonly DiffRow[], path: string): Map<DiffRow, Segment[]> {
  const spans = new Map<DiffRow, Span[]>();
  const marks = new Map<DiffRow, Range[]>();
  const support = languageFor(path);

  let hunk: DiffRow[] = [];
  const endHunk = () => {
    if (support instanceof LanguageSupport && hunk.length > 0) {
      // The old lines and the new ones are two texts. Unchanged lines are coloured by the new.
      if (hunk.some((row) => row.kind === "del")) {
        const old = new Map<DiffRow, Span[]>();
        paint(
          hunk.filter((row) => row.kind !== "add"),
          support,
          old,
        );
        for (const [row, found] of old) if (row.kind === "del") spans.set(row, found);
      }
      paint(
        hunk.filter((row) => row.kind !== "del"),
        support,
        spans,
      );
    }
    hunk = [];
  };

  let gone: DiffRow[] = [];
  let come: DiffRow[] = [];
  const endBlock = () => {
    for (let index = 0; index < Math.min(gone.length, come.length); index += 1) {
      const before = gone[index] as DiffRow;
      const after = come[index] as DiffRow;
      const changed = changedRanges(before.text, after.text);
      if (!changed) continue;
      marks.set(before, changed[0]);
      marks.set(after, changed[1]);
    }
    gone = [];
    come = [];
  };

  for (const row of rows) {
    if (row.kind === "note") continue;
    if (row.kind === "del" && come.length > 0) endBlock();
    if (row.kind === "del") gone.push(row);
    else if (row.kind === "add") come.push(row);
    else endBlock();
    if (row.kind === "hunk") endHunk();
    else hunk.push(row);
  }
  endBlock();
  endHunk();

  const drawn = new Map<DiffRow, Segment[]>();
  for (const row of new Set([...spans.keys(), ...marks.keys()])) {
    drawn.set(row, cut(row.text, spans.get(row) ?? [], marks.get(row) ?? []));
  }
  return drawn;
}
