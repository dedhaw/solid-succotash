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
    const cells = spans(line).map(({ from, to }) => decode(line.slice(from, to)));
    // As GFM does: missing cells are empty, extra ones are not part of the table.
    return align.map((_, column) => cells[column] ?? "");
  });
  return { rows, align };
}

const writeRow = (cells: string[]) =>
  `|${cells.map((cell) => ` ${encodeCell(cell)} `.replace(/^ {2}$/, "  ")).join("|")}|`;

const RULES = { left: ":---", center: ":---:", right: "---:" };

export function writeTable({ rows, align }: TableModel): string {
  const [head = [], ...body] = rows;
  const rule = `| ${align.map((side) => (side ? RULES[side] : "---")).join(" | ")} |`;
  return [writeRow(head), rule, ...body.map(writeRow)].join("\n");
}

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
    const cells = parseTable(source).rows[row];
    if (!cells) return null;
    const next = writeRow(cells.map((old, at) => (at === column ? text : old)));
    return { from: start, to: start + line.length, insert: next };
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

/** A copy of `list` with `count` items at `at` replaced by `items`. */
function splice<T>(list: T[], at: number, count: number, ...items: T[]): T[] {
  return [...list.slice(0, at), ...items, ...list.slice(at + count)];
}

export type TableEdit = "rowBelow" | "columnRight" | "deleteRow" | "deleteColumn";

/** The table after adding or removing a row or column at a cell; null when nothing is left. */
export function editTable(
  { rows, align }: TableModel,
  edit: TableEdit,
  row: number,
  column: number,
): TableModel | null {
  switch (edit) {
    case "rowBelow":
      return {
        align,
        rows: splice(
          rows,
          row + 1,
          0,
          align.map(() => ""),
        ),
      };
    case "columnRight":
      return {
        align: splice(align, column + 1, 0, null),
        rows: rows.map((cells) => splice(cells, column + 1, 0, "")),
      };
    case "deleteRow":
      // Without its header row a table's next row becomes the header.
      return rows.length <= 1 ? null : { align, rows: splice(rows, row, 1) };
    case "deleteColumn":
      return align.length <= 1
        ? null
        : {
            align: splice(align, column, 1),
            rows: rows.map((cells) => splice(cells, column, 1)),
          };
  }
}
