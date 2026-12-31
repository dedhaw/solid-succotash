/**
 * Reading a unified diff as `/api/changes/diff` returns it
 * (docs/features/changes.md): the hunks as rows, each with the line numbers it
 * has in the old and the new file. The tray's short preview and the review tab
 * (`features/editor/ReviewView.tsx`) both draw from this.
 */

export type DiffRowKind = "hunk" | "add" | "del" | "ctx" | "note";

export interface DiffRow {
  kind: DiffRowKind;
  /**
   * The line without its sign. A hunk: the place, without the `@@` markers
   * ("-1,4 +1,6  fn main()"). A note: what git says about the line before it.
   */
  text: string;
  /** Line number in the old file; null for an added line, a hunk or a note. */
  old: number | null;
  /** Line number in the new file; null for a removed line, a hunk or a note. */
  new: number | null;
}

/** Every hunk row of a unified diff, in order, without git's file header. */
export function parseDiff(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let inHunk = false;
  let old = 0;
  let next = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("@@")) {
      inHunk = true;
      const place = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      old = place ? Number(place[1]) : 0;
      next = place ? Number(place[2]) : 0;
      // "@@ -1,4 +1,6 @@ fn main()" → the place, without the markers.
      const text = raw.replace(/^@@\s*(.*?)\s*@@\s?/, "$1  ").trimEnd();
      rows.push({ kind: "hunk", text, old: null, new: null });
    } else if (raw.startsWith("diff --git")) {
      inHunk = false;
    } else if (!inHunk) {
      // A header line.
    } else if (raw.startsWith("+")) {
      rows.push({ kind: "add", text: raw.slice(1), old: null, new: next });
      next += 1;
    } else if (raw.startsWith("-")) {
      rows.push({ kind: "del", text: raw.slice(1), old, new: null });
      old += 1;
    } else if (raw.startsWith(" ")) {
      rows.push({ kind: "ctx", text: raw.slice(1), old, new: next });
      old += 1;
      next += 1;
    } else if (raw.startsWith("\\")) {
      // "\ No newline at end of file"
      rows.push({ kind: "note", text: raw.slice(1).trim(), old: null, new: null });
    }
  }
  return rows;
}

/** Lines of a diff shown in the tray before "more". */
export const PEEK_LINES = 60;

export interface DiffLine {
  sign: "+" | "-" | " " | "@";
  text: string;
}

/** The character a row is marked with, beside its colour. */
export const SIGNS = { hunk: "@", add: "+", del: "-", ctx: " ", note: "\\" } as const;

/**
 * The lines of a unified diff worth showing in a narrow column: the hunks,
 * without git's file header or its notes. `more` counts the lines left out
 * past `limit`.
 */
export function diffLines(diff: string, limit = PEEK_LINES): { lines: DiffLine[]; more: number } {
  const all: DiffLine[] = [];
  for (const row of parseDiff(diff)) {
    if (row.kind !== "note") all.push({ sign: SIGNS[row.kind], text: row.text });
  }
  return { lines: all.slice(0, limit), more: Math.max(0, all.length - limit) };
}
