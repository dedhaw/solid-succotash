/** A markdown (GFM) table as text: reading it into cells and writing it back. */

export type Align = "left" | "center" | "right" | null;

export interface TableModel {
  /** The first row is the header. Cells are markdown, with `\|` read as `|`. */
  rows: string[][];
  align: Align[];
}

interface Span {
  /** Between the pipes, spaces included. Offsets in the line. */
  from: number;
  to: number;
}

/** Where each cell of a row is. A pipe after a backslash is text, not an edge. */
function spans(line: string): Span[] {
  const cells: Span[] = [];
  const end = line.trimEnd().length;
  let start = line.length - line.trimStart().length;
  if (line[start] === "|") start += 1;
  let from = start;
  for (let at = start; at < end; at += 1) {
    if (line[at] === "\\") at += 1;
    else if (line[at] === "|") {
      cells.push({ from, to: at });
      from = at + 1;
    }
  }
  if (from < end) cells.push({ from, to: end });
  return cells;
}

const decode = (raw: string) => raw.trim().replace(/\\\|/g, "|");

/** Text for a cell: one line, with its pipes escaped: an odd number of backslashes before each. */
export function encodeCell(text: string): string {
  return text
    .replace(/[\s\u00a0]+/g, " ")
    .trim()
    .replace(/(\\*)\|/g, (pipe, slashes: string) => (slashes.length % 2 ? pipe : `${slashes}\\|`));
}

const cellsOf = (line: string) => spans(line).map(({ from, to }) => decode(line.slice(from, to)));

/** A table as it is shown. Cells beyond the header's columns are in the text only. */
export function parseTable(source: string): TableModel {
  const [head = "", rule = "", ...body] = source.split("\n");
  const align = spans(rule).map(({ from, to }): Align => {
    const dashes = rule.slice(from, to).trim();
    const left = dashes.startsWith(":");
    const right = dashes.endsWith(":");
    if (left && right) return "center";
    return right ? "right" : left ? "left" : null;
  });
  const rows = [head, ...body].map((line) => {
    const cells = cellsOf(line);
    // As GFM does: missing cells are empty, extra ones are not part of the table.
    return align.map((_, column) => cells[column] ?? "");
  });
  return { rows, align };
}

const writeRow = (cells: string[]) =>
  `|${cells.map((cell) => ` ${encodeCell(cell)} `.replace(/^ {2}$/, "  ")).join("|")}|`;

/**
 * The smallest change that puts `text` in a cell: offsets in `source`. The
 * rest of the table keeps its spacing, so the diff is that one row.
 */
export function cellChange(
  source: string,
  row: number,
  column: number,
  text: string,
): { from: number; to: number; insert: string } | null {
  const lines = source.split("\n");
  const index = row === 0 ? 0 : row + 1;
  const line = lines[index];
  if (line === undefined) return null;
  const start = lines.slice(0, index).reduce((sum, before) => sum + before.length + 1, 0);
  const cell = spans(line)[column];
  const insert = encodeCell(text);
  if (!cell || !line.trimStart().startsWith("|")) {
    // All of the row's cells, those the table does not show too.
    const cells = cellsOf(line);
    while (cells.length < spans(lines[1] ?? "").length) cells.push("");
    cells[column] = text;
    return { from: start, to: start + line.length, insert: writeRow(cells) };
  }
  const raw = line.slice(cell.from, cell.to);
  const old = raw.trim();
  if (old === insert) return null;
  if (!old || !insert) {
    return { from: start + cell.from, to: start + cell.to, insert: insert ? ` ${insert} ` : "  " };
  }
  const from = start + cell.from + raw.indexOf(old);
  const to = from + old.length;
  // A backslash right before the cell's edge would make that pipe text.
  const open = source[to] === "|" && insert.endsWith("\\");
  return { from, to, insert: open ? `${insert} ` : insert };
}

export type TableEdit = "rowBelow" | "columnRight" | "deleteRow" | "deleteColumn";

const cut = (text: string, from: number, to: number, insert = "") =>
  text.slice(0, from) + insert + text.slice(to);

/** The row with a pipe at both its ends. */
function fenced(line: string): string {
  const text = line.trim();
  if (!text) return "|  |";
  const open = text.startsWith("|") ? "" : "| ";
  const close = spans(text).at(-1)?.to === text.length ? " |" : "";
  return open + text + close;
}

function addCell(line: string, column: number, cell: string): string {
  const before = spans(line)[column];
  // A short row: its missing cells are empty as it is.
  if (!before) return line;
  if (line[before.to] === "|") return cut(line, before.to + 1, before.to + 1, `${cell}|`);
  return cut(line, before.to, line.length, ` |${cell}|`);
}

function removeCell(line: string, column: number): string {
  if (!spans(line)[column]) return line;
  const row = fenced(line);
  const cell = spans(row)[column];
  const next = cell ? cut(row, cell.from, cell.to + 1) : row;
  return next === "|" ? "|  |" : next;
}

/** A row as the header, which must have as many cells as the table has columns. */
function asHeader(line: string, columns: number): string {
  let row = fenced(line);
  const cells = spans(row);
  if (cells.length < columns) return row + "  |".repeat(columns - cells.length);
  const last = cells[columns - 1];
  const extra = cells.slice(columns);
  if (!last || extra.length === 0) return row;
  if (!cellsOf(row).slice(columns).some(Boolean)) return row.slice(0, last.to + 1);
  // More than that would end the table: what is over becomes text of the last cell.
  for (const { from } of extra.reverse()) row = cut(row, from - 1, from, "\\|");
  return row;
}

/**
 * The table's text after adding or removing a row or column at a cell; null
 * when nothing is left. The rest stays as it was written: the spacing, and
 * the cells a row has beyond the header's columns.
 */
export function editTable(
  source: string,
  edit: TableEdit,
  row: number,
  column: number,
): string | null {
  const [head = "", rule = "", ...body] = source.split("\n");
  const columns = spans(rule).length;
  switch (edit) {
    case "rowBelow":
      body.splice(row, 0, `|${"  |".repeat(columns)}`);
      return [head, rule, ...body].join("\n");
    case "columnRight":
      return [
        addCell(head, column, "  "),
        addCell(rule, column, " --- "),
        ...body.map((line) => addCell(line, column, "  ")),
      ].join("\n");
    case "deleteRow": {
      if (body.length === 0) return null;
      if (row > 0) return [head, rule, ...body.filter((_, at) => at !== row - 1)].join("\n");
      // Without its header row a table's next row becomes the header.
      const [first = "", ...others] = body;
      return [asHeader(first, columns), rule, ...others].join("\n");
    }
    case "deleteColumn":
      if (columns <= 1) return null;
      return [head, rule, ...body].map((line) => removeCell(line, column)).join("\n");
  }
}
