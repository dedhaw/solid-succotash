/**
 * Tables in the rendered view: a real table whose cells are typed in. Each
 * keystroke is written to the markdown behind it, so saving, undo and the
 * unsaved mark work as for any other text.
 */
import { redo, undo } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import {
  type EditorState,
  Prec,
  type Range,
  StateEffect,
  StateField,
  type Transaction,
} from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { isComposing, isMac } from "../../../app/commands";
import { codeMarks, type InlineMark } from "./commands";
import { frontMatterEnd } from "./frontMatter";
import { codeAround, renderInline } from "./inline";
import { cellChange, editTable, parseTable, type TableEdit } from "./tables";

/** The cell with the keyboard: its table's position in the text, and where in the table. */
export interface ActiveCell {
  table: number;
  row: number;
  column: number;
}

const setActiveCell = StateEffect.define<ActiveCell | null>();

export const activeCell = StateField.define<ActiveCell | null>({
  create: () => null,
  update(value, transaction) {
    let next = value && { ...value, table: transaction.changes.mapPos(value.table, -1) };
    for (const effect of transaction.effects) if (effect.is(setActiveCell)) next = effect.value;
    return next;
  },
});

const cellSelector = (row: number, column: number) =>
  `[data-row="${row}"][data-column="${column}"]`;

/** The table at a position, as it is in the text now. */
function tableAt(state: EditorState, from: number): { from: number; to: number } | null {
  let found: { from: number; to: number } | null = null;
  state.field(tables).between(from, from, (start, to) => {
    if (start === from) found = { from: start, to };
  });
  return found;
}

/** Puts the keyboard in a cell, once the table is drawn. */
export function focusCell(view: EditorView, { table, row, column }: ActiveCell): boolean {
  for (const element of view.contentDOM.querySelectorAll<HTMLElement>(".md-table")) {
    if (view.posAtDOM(element) !== table) continue;
    const cell = element.querySelector<HTMLElement>(cellSelector(row, column));
    if (!cell) return false;
    cell.focus();
    caretToEnd(cell);
    return true;
  }
  return false;
}

function caretToEnd(cell: HTMLElement): void {
  const selection = window.getSelection();
  selection?.selectAllChildren(cell);
  if (cell.firstChild) selection?.collapseToEnd();
}

/** Adds or removes a row or column at the cell with the keyboard. */
export function changeTable(view: EditorView, edit: TableEdit): void {
  const active = view.state.field(activeCell, false);
  const range = active && tableAt(view.state, active.table);
  if (!active || !range) return;
  const source = view.state.sliceDoc(range.from, range.to);
  const next = editTable(source, edit, active.row, active.column);
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: next ?? "" },
    userEvent: "input.table",
  });
  if (!next) {
    view.dispatch({ selection: { anchor: range.from }, effects: setActiveCell.of(null) });
    view.focus();
    return;
  }
  const { rows, align } = parseTable(next);
  const row = edit === "rowBelow" ? active.row + 1 : Math.min(active.row, rows.length - 1);
  const column =
    edit === "columnRight" ? active.column + 1 : Math.min(active.column, align.length - 1);
  focusCell(view, { table: range.from, row, column });
}

/** Takes the whole table out. */
export function deleteTable(view: EditorView): void {
  const active = view.state.field(activeCell, false);
  const range = active && tableAt(view.state, active.table);
  if (!range) return;
  view.dispatch({
    changes: { from: range.from, to: range.to },
    selection: { anchor: range.from },
    // Not every browser says that a removed cell lost the focus.
    effects: setActiveCell.of(null),
    userEvent: "delete.table",
  });
  view.focus();
}

/** Bold and the like in the cell with the keyboard. False when no cell has it. */
export function toggleInCell(view: EditorView, mark: InlineMark): boolean {
  const cell = document.activeElement;
  if (!(cell instanceof HTMLElement) || !cell.matches(".md-cell")) return false;
  if (!view.contentDOM.contains(cell)) return false;
  const text = cell.textContent ?? "";
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  const offset = (node: Node, at: number) => {
    const before = document.createRange();
    before.selectNodeContents(cell);
    before.setEnd(node, at);
    return before.toString().length;
  };
  const inside = range !== null && cell.contains(range.commonAncestorContainer);
  let from = inside ? offset(range.startContainer, range.startOffset) : text.length;
  let to = inside ? offset(range.endContainer, range.endOffset) : text.length;
  if (from === to) {
    while (from > 0 && /[\p{L}\p{N}_]/u.test(text[from - 1] ?? "")) from -= 1;
    while (to < text.length && /[\p{L}\p{N}_]/u.test(text[to] ?? "")) to += 1;
  }
  const size = mark.length;
  const marked = text.slice(from - size, from) === mark && text.slice(to, to + size) === mark;
  // One star next to another is bold, not italic.
  const single = mark !== "*" || text[from - 2] !== "*" || text[from - 3] === "*";
  let start = from + size;
  const span = mark === "`" ? codeAround(text, from, to) : null;
  if (span) {
    const { code } = span;
    cell.textContent =
      text.slice(0, span.from) + text.slice(code.from, code.to) + text.slice(span.to);
    from = Math.min(Math.max(from, code.from), code.to);
    to = Math.max(from, Math.min(to, code.to));
    start = from - (code.from - span.from);
  } else if (from >= size && marked && single) {
    cell.textContent = text.slice(0, from - size) + text.slice(from, to) + text.slice(to + size);
    start = from - size;
  } else {
    const inner = text.slice(from, to);
    const [open, close] = mark === "`" ? codeMarks(inner) : [mark, mark];
    cell.textContent = text.slice(0, from) + open + inner + close + text.slice(to);
    start = from + open.length;
  }
  const node = cell.firstChild;
  if (node) selection?.setBaseAndExtent(node, start, node, start + to - from);
  cell.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

class TableWidget extends WidgetType {
  constructor(readonly source: string) {
    super();
  }

  override eq(other: TableWidget): boolean {
    return other.source === this.source;
  }

  override get estimatedHeight(): number {
    return (this.source.split("\n").length - 1) * 35 + 20;
  }

  /** The cells handle their own keys and clicks. */
  override ignoreEvent(): boolean {
    return true;
  }

  override toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = "md-table";
    box.append(document.createElement("table"));
    this.fill(box);
    listen(box, view);
    return box;
  }

  /** The text changed: the same table, so the cell being typed in keeps the keyboard. */
  override updateDOM(dom: HTMLElement): boolean {
    if (!dom.matches(".md-table")) return false;
    this.fill(dom);
    return true;
  }

  private fill(box: HTMLElement): void {
    const table = box.querySelector("table");
    if (!table) return;
    const { rows, align } = parseTable(this.source);
    const active = document.activeElement;
    // Rows or columns came or went (an undo): the keyboard stays at that place.
    let lost: { row: number; column: number } | null = null;
    const shape = `${rows.length}x${align.length}`;
    if (box.dataset.shape !== shape) {
      box.dataset.shape = shape;
      if (active instanceof HTMLElement && active.matches(".md-cell") && box.contains(active)) {
        lost = {
          row: Math.min(Number(active.dataset.row), rows.length - 1),
          column: Math.min(Number(active.dataset.column), align.length - 1),
        };
      }
      const head = document.createElement("thead");
      const body = document.createElement("tbody");
      rows.forEach((cells, row) => {
        const line = document.createElement("tr");
        cells.forEach((_, column) => {
          const outer = document.createElement(row === 0 ? "th" : "td");
          const cell = document.createElement("div");
          cell.className = "md-cell";
          cell.contentEditable = "plaintext-only";
          cell.dataset.row = String(row);
          cell.dataset.column = String(column);
          cell.setAttribute("role", "textbox");
          cell.setAttribute("aria-label", `Row ${row + 1}, column ${column + 1}`);
          outer.append(cell);
          line.append(outer);
        });
        (row === 0 ? head : body).append(line);
      });
      table.replaceChildren(head, body);
    }
    rows.forEach((cells, row) => {
      cells.forEach((text, column) => {
        const cell = table.querySelector<HTMLElement>(cellSelector(row, column));
        if (!cell) return;
        cell.style.textAlign = align[column] ?? "";
        if (cell === document.activeElement) {
          // Typed here, it is there already. After an undo it is not.
          if (clean(cell.textContent ?? "") !== text) {
            cell.textContent = text;
            caretToEnd(cell);
          }
        } else if (cell.dataset.text !== text || cell.dataset.raw) {
          delete cell.dataset.raw;
          renderInline(cell, text);
        }
        cell.dataset.text = text;
      });
    });
    if (lost) table.querySelector<HTMLElement>(cellSelector(lost.row, lost.column))?.focus();
  }
}

const clean = (text: string) => text.replace(/[\s\u00a0]+/g, " ").trim();

const cellOf = (target: EventTarget | null) =>
  target instanceof Element ? target.closest<HTMLElement>(".md-cell") : null;

function listen(box: HTMLElement, view: EditorView): void {
  const place = (cell: HTMLElement): ActiveCell => ({
    table: view.posAtDOM(box),
    row: Number(cell.dataset.row),
    column: Number(cell.dataset.column),
  });
  /** Focus moves while the editor redraws too, when it must not be changed: tell it after. */
  const tell = () =>
    setTimeout(() => {
      if (!view.dom.isConnected) return;
      const cell = box.isConnected ? cellOf(document.activeElement) : null;
      if (cell && box.contains(cell)) view.dispatch({ effects: setActiveCell.of(place(cell)) });
      else if (!cellOf(document.activeElement) && view.state.field(activeCell, false)) {
        view.dispatch({ effects: setActiveCell.of(null) });
      }
    }, 0);

  box.addEventListener("focusin", (event) => {
    const cell = cellOf(event.target);
    if (!cell) return;
    const text = cell.dataset.text ?? "";
    // The cell being typed in shows its markdown, the others what it means.
    if (cell.textContent !== text) {
      cell.textContent = text;
      caretToEnd(cell);
    }
    cell.dataset.raw = "yes";
    tell();
  });

  box.addEventListener("focusout", (event) => {
    const cell = cellOf(event.target);
    if (!cell) return;
    delete cell.dataset.raw;
    renderInline(cell, cell.dataset.text ?? "");
    tell();
  });

  box.addEventListener("input", (event) => {
    const cell = cellOf(event.target);
    if (!cell) return;
    const { table, row, column } = place(cell);
    const range = tableAt(view.state, table);
    if (!range) return;
    const source = view.state.sliceDoc(range.from, range.to);
    const change = cellChange(source, row, column, cell.textContent ?? "");
    if (!change) return;
    view.dispatch({
      changes: {
        from: range.from + change.from,
        to: range.from + change.to,
        insert: change.insert,
      },
      // Formatting is a step of its own to undo; typing is joined up.
      userEvent: /^(?:insert|delete)/.test((event as InputEvent).inputType)
        ? "input.type"
        : "input.format",
    });
  });

  box.addEventListener("keydown", (event) => {
    const cell = cellOf(event.target);
    if (!cell || isComposing(event)) return;
    const at = place(cell);
    const range = tableAt(view.state, at.table);
    if (!range) return;
    const source = view.state.sliceDoc(range.from, range.to);
    const { rows, align } = parseTable(source);
    const mod = isMac() ? event.metaKey : event.ctrlKey;
    const go = (row: number, column: number) => focusCell(view, { table: range.from, row, column });
    /** Back to the text above or below the table. `line`: make one below if there is none. */
    const leave = (side: -1 | 1, line = false) => {
      if (line && range.to === view.state.doc.length) {
        view.dispatch({ changes: { from: range.to, insert: "\n" }, userEvent: "input" });
      }
      const below = Math.min(range.to + 1, view.state.doc.length);
      const anchor = side > 0 ? below : Math.max(0, range.from - 1);
      view.dispatch({ selection: { anchor }, scrollIntoView: true, userEvent: "select" });
      view.focus();
    };
    const marks: Record<string, InlineMark> = { b: "**", i: "*", e: "`" };
    const mark =
      mod && !event.altKey
        ? event.shiftKey
          ? event.key.toLowerCase() === "x"
            ? "~~"
            : undefined
          : marks[event.key.toLowerCase()]
        : undefined;
    if (mark) toggleInCell(view, mark);
    else if (mod && event.key.toLowerCase() === "z") (event.shiftKey ? redo : undo)(view);
    else if (mod && event.key.toLowerCase() === "y" && !isMac()) redo(view);
    else if (event.key === "Tab") {
      const next = at.row * align.length + at.column + (event.shiftKey ? -1 : 1);
      if (next < 0) leave(-1);
      else if (next < rows.length * align.length) {
        go(Math.floor(next / align.length), next % align.length);
      } else {
        const longer = editTable(source, "rowBelow", rows.length - 1, 0) ?? source;
        view.dispatch({
          changes: { from: range.from, to: range.to, insert: longer },
          userEvent: "input.table",
        });
        go(rows.length, 0);
      }
    } else if (event.key === "Enter" || event.key === "ArrowDown") {
      if (at.row + 1 < rows.length) go(at.row + 1, at.column);
      else leave(1, true);
    } else if (event.key === "ArrowUp") {
      if (at.row > 0) go(at.row - 1, at.column);
      else leave(-1);
    } else if (event.key === "Escape") leave(1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
}

function build(state: EditorState): DecorationSet {
  const start = frontMatterEnd(state);
  const found = [];
  for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) {
    if (node.name !== "Table" || node.from < start) continue;
    const from = state.doc.lineAt(node.from).from;
    const to = state.doc.lineAt(node.to).to;
    const widget = new TableWidget(state.sliceDoc(from, to));
    found.push(Decoration.replace({ widget, block: true }).range(from, to));
  }
  return Decoration.set(found);
}

/**
 * The editor gives the parse after a change 20 ms and ends it in the
 * background. Until then the tables further on are not in the tree, but they
 * are still there: they stay drawn, or the cell being typed in would be gone
 * and the next letters with it.
 */
function keepUnparsed(before: DecorationSet, now: DecorationSet, transaction: Transaction) {
  const { changes, state } = transaction;
  const { doc } = state;
  const parsed = syntaxTree(state).length;
  if (parsed >= doc.length) return now;
  const kept: Range<Decoration>[] = [];
  before.between(0, transaction.startState.doc.length, (a, b) => {
    const [start, end] = [changes.mapPos(a, 1), changes.mapPos(b, -1)];
    if (start >= end || end < parsed) return;
    const [from, to] = [doc.lineAt(start).from, doc.lineAt(end).to];
    // Two that a change ran together are left for the parser.
    if (from <= (kept.at(-1)?.to ?? -1)) return;
    const widget = new TableWidget(state.sliceDoc(from, to));
    kept.push(Decoration.replace({ widget, block: true }).range(from, to));
  });
  // The parse may have stopped inside one of them, and seen only its first rows.
  return now.update({
    filter: (from, to) => !kept.some((table) => from <= table.to && to >= table.from),
    add: kept,
    sort: true,
  });
}

/** The tables of the document. Only those that stand by themselves, not in a list or quote. */
export const tables = StateField.define<DecorationSet>({
  create: build,
  update(value, transaction) {
    const { startState, state } = transaction;
    const same = !transaction.docChanged && syntaxTree(startState) === syntaxTree(state);
    return same ? value : keepUnparsed(value, build(state), transaction);
  },
  provide: (field) => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.of((view) => view.state.field(field)),
  ],
});

/**
 * Typing right after a table, or on the line under it, would be a cell of it.
 * The blank line that ends the table is written with the first letter, not by
 * going there. A `|` there is meant as a row.
 */
export const typeAfterTable = Prec.highest(
  EditorView.inputHandler.of((view, from, to, text) => {
    if (from !== to || view.composing || text.startsWith("|") || !text.trim()) return false;
    const { doc } = view.state;
    const line = doc.lineAt(from);
    const end = line.length === 0 ? from - 1 : from;
    let after = false;
    view.state.field(tables).between(end, end, (_start, tableEnd) => {
      if (tableEnd === end) after = true;
    });
    if (!after) return false;
    const insert = (end === from ? "\n\n" : "\n") + text;
    view.dispatch({
      changes: { from, insert },
      selection: { anchor: from + insert.length },
      scrollIntoView: true,
      userEvent: "input.type",
    });
    return true;
  }),
);

/** Up or down out of the text and into a table's row next to it. */
export function enterTable(view: EditorView, side: -1 | 1): boolean {
  const { main } = view.state.selection;
  if (!main.empty) return false;
  const line = view.state.doc.lineAt(main.head);
  const edge = side > 0 ? line.to : line.from;
  const here = view.coordsAtPos(main.head);
  const there = view.coordsAtPos(edge);
  // A wrapped line: the caret still has rows of it to go through.
  if (here && there && Math.abs(here.top - there.top) > 4) return false;
  let target: ActiveCell | null = null;
  view.state.field(tables).between(edge + side, edge + side, (from, to) => {
    const { rows } = parseTable(view.state.sliceDoc(from, to));
    target = { table: from, row: side > 0 ? 0 : rows.length - 1, column: 0 };
  });
  return target !== null && focusCell(view, target);
}
