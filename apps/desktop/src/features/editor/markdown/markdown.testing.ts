/** The markdown editor on screen, for tests: with its first parse done, and the text it would save. */
import { forceParsing } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { act, render } from "@testing-library/react";
import { createElement } from "react";
import { vi } from "vitest";
import { MarkdownEditor } from "./MarkdownEditor";

/**
 * A machine too busy to finish a parse in the time the editor gives it: each
 * look at the clock finds it 30 ms on, so a parse stops after one block and
 * the rest is left for the background.
 */
export function slowParsing(): void {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => (now += 30));
}

/** What the editor needs that jsdom lacks. Call it before each test. */
export function patchDom(): void {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  // jsdom does not know `contentEditable`, so a cell would not take the focus.
  const focus = HTMLElement.prototype.focus;
  vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
    this: HTMLElement,
    options,
  ) {
    if (this.matches(".md-cell")) this.tabIndex = 0;
    focus.call(this, options);
  });
}

export function openMarkdown(text: string, path = "docs/a.md") {
  const onChange = vi.fn<(value: string) => void>();
  const { container } = render(
    createElement(MarkdownEditor, { root: "/r", path, initialValue: text, onChange }),
  );
  const view = EditorView.findFromDOM(
    container.querySelector<HTMLElement>(".cm-editor") as HTMLElement,
  );
  if (!view) throw new Error("no editor");
  /** Finishes the parse, which on a busy machine would end in the background. */
  const settle = () => act(() => void forceParsing(view, view.state.doc.length, 10_000));
  settle();

  const cell = (row: number, column: number, table = 0) => {
    const box = container.querySelectorAll(".md-table")[table];
    const found = box?.querySelector<HTMLElement>(`[data-row="${row}"][data-column="${column}"]`);
    if (!found) throw new Error(`no cell ${row},${column}`);
    return found;
  };
  /** Puts the keyboard in a cell, and waits until the editor knows. */
  const enterCell = async (row: number, column: number, table = 0) => {
    const found = cell(row, column, table);
    await act(async () => {
      found.focus();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return found;
  };
  /** Puts the caret, or a selection, in the text as a person would. */
  const select = (from: number, to = from) =>
    act(() => {
      view.focus();
      view.dispatch({ selection: { anchor: from, head: to }, userEvent: "select" });
    });
  return {
    container,
    view,
    onChange,
    settle,
    cell,
    enterCell,
    select,
    doc: () => view.state.doc.toString(),
    lines: () => [...container.querySelectorAll(".cm-line")].map((line) => line.textContent),
  };
}

/** Types in a cell: `text` becomes what it holds. */
export function typeIn(cell: HTMLElement, text: string): void {
  cell.textContent = text;
  act(() => {
    cell.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
  });
}
