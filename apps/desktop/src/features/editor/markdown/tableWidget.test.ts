import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { openMarkdown, patchDom, slowParsing, typeIn } from "./markdown.testing";

/** Written by hand: uneven spacing, an escaped pipe, alignment, text on both sides. */
const TABLE = "| Name   | Use |\n| :----- | --: |\n| a \\| b | 1   |\n|c|2|";
const TEXT = `Above  \n\n${TABLE}\n\n* Below\n`;

const focused = () => {
  const cell = document.activeElement;
  return cell instanceof HTMLElement && cell.matches(".md-cell")
    ? [Number(cell.dataset.row), Number(cell.dataset.column)]
    : null;
};
const press = (key: string, more: object = {}) =>
  fireEvent.keyDown(document.activeElement as Element, { key, ...more });
const button = (name: string) => screen.findByRole("button", { name });

beforeEach(patchDom);

describe("typing in a table", () => {
  it("shows a cell's markdown while it has the keyboard, and writes nothing for a visit", async () => {
    const { cell, enterCell, onChange } = openMarkdown("| **a** | b |\n| - | - |\n");
    expect(cell(0, 0).innerHTML).toBe("<strong>a</strong>");
    await enterCell(0, 0);
    expect(cell(0, 0).textContent).toBe("**a**");
    await enterCell(0, 1);
    expect(cell(0, 0).innerHTML).toBe("<strong>a</strong>");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("changes that cell only, pipes escaped", async () => {
    const { doc, enterCell, cell } = openMarkdown(TEXT);
    typeIn(await enterCell(1, 1), "x|y");
    expect(doc()).toBe(TEXT.replace("| 1   |", "| x\\|y   |"));
    await enterCell(1, 0);
    expect(cell(1, 1).textContent).toBe("x|y");
    expect(cell(1, 0).textContent).toBe("a | b");
  });

  it("goes on from what was typed when the cell is entered again", async () => {
    const { doc, enterCell } = openMarkdown(TEXT);
    typeIn(await enterCell(1, 1), "new");
    await enterCell(0, 0);
    expect((await enterCell(1, 1)).textContent).toBe("new");
    expect(doc()).toBe(TEXT.replace("| 1   |", "| new   |"));
  });

  it("writes HTML typed in a cell as text", async () => {
    const { enterCell, container, cell } = openMarkdown(TEXT);
    typeIn(await enterCell(1, 1), "<img src=x onerror=alert(1)>");
    await enterCell(0, 0);
    expect(container.querySelector(".md-table img")).toBeNull();
    expect(cell(1, 1).textContent).toBe("<img src=x onerror=alert(1)>");
  });

  it("changes the table the cell is in when there are two", async () => {
    const two = `${TABLE}\n\ntext\n\n${TABLE}\n`;
    const { doc, enterCell } = openMarkdown(two);
    typeIn(await enterCell(2, 0, 1), "z");
    expect(doc()).toBe(`${TABLE}\n\ntext\n\n${TABLE.replace("|c|", "|z|")}\n`);
  });

  it("undoes formatting before the typing it was done to", async () => {
    const { doc, enterCell } = openMarkdown(TEXT);
    const cell = await enterCell(2, 0);
    typeIn(cell, "cd");
    press("b", { ctrlKey: true });
    expect(doc()).toBe(TEXT.replace("|c|", "|**cd**|"));
    press("z", { ctrlKey: true });
    expect(doc()).toBe(TEXT.replace("|c|", "|cd|"));
    expect(cell.textContent).toBe("cd");
    press("z", { ctrlKey: true });
    expect(doc()).toBe(TEXT);
    press("z", { ctrlKey: true, shiftKey: true });
    press("y", { ctrlKey: true });
    expect(doc()).toBe(TEXT.replace("|c|", "|**cd**|"));
    expect(cell.textContent).toBe("**cd**");
  });

  it("follows its table when text above it changes", async () => {
    const { view, doc, enterCell } = openMarkdown(TEXT);
    const cell = await enterCell(2, 1);
    act(() => view.dispatch({ changes: { from: 0, insert: "New\n\n" } }));
    typeIn(cell, "3");
    await userEvent.click(await button("Delete row"));
    expect(doc()).toBe(`New\n\n${TEXT.replace("\n|c|2|", "")}`);
  });
});

describe("while the parse after a change is not done", () => {
  const TWO = `Above\n\n${TABLE}\n\ntext\n\n| z |\n| - |\n`;
  beforeEach(slowParsing);

  it("keeps the table, and the keyboard in the cell being typed in", async () => {
    const { container, doc, enterCell } = openMarkdown(TWO);
    const cell = await enterCell(2, 0);
    typeIn(cell, "cd");
    typeIn(cell, "cde");
    expect(cell.isConnected).toBe(true);
    expect(focused()).toEqual([2, 0]);
    expect(container.querySelectorAll(".md-table")).toHaveLength(2);
    expect(doc()).toBe(TWO.replace("|c|", "|cde|"));
  });

  it("takes each undo and redo typed in the cell", async () => {
    const { doc, enterCell } = openMarkdown(TWO);
    const cell = await enterCell(2, 0);
    typeIn(cell, "cd");
    press("b", { ctrlKey: true });
    const redone = { ctrlKey: true, shiftKey: true };
    for (const [keys, text] of [
      [{ ctrlKey: true }, "cd"],
      [{ ctrlKey: true }, "c"],
      [redone, "cd"],
      [redone, "**cd**"],
    ] as const) {
      press("z", keys);
      expect(cell.isConnected).toBe(true);
      expect(cell.textContent).toBe(text);
      expect(doc()).toBe(TWO.replace("|c|", `|${text}|`));
    }
  });

  it("shows a table's new text at its new place", async () => {
    const { cell, doc, enterCell, settle, view } = openMarkdown(TWO);
    const at = TWO.indexOf("|c|") + 1;
    act(() => view.dispatch({ changes: [{ from: 0, insert: "New\n\n" }] }));
    act(() => view.dispatch({ changes: { from: at + 5, to: at + 6, insert: "d" } }));
    expect(cell(2, 0).textContent).toBe("d");
    typeIn(await enterCell(0, 0, 1), "y");
    const after = `New\n\n${TWO.replace("|c|", "|d|").replace("| z |", "| y |")}`;
    expect(doc()).toBe(after);
    settle();
    expect(cell(0, 0, 1).textContent).toBe("y");
  });

  it("does not keep a table that was taken out", () => {
    const { container, view } = openMarkdown(TWO);
    const from = TWO.indexOf(TABLE);
    act(() => view.dispatch({ changes: { from, to: from + TABLE.length } }));
    expect(container.querySelectorAll(".md-table")).toHaveLength(1);
  });

  it("draws what the parser says once it is done", () => {
    const { container, settle, view } = openMarkdown(TWO);
    // Without its second line it is no table.
    const from = TWO.indexOf("| :-----");
    act(() => view.dispatch({ changes: { from, to: TWO.indexOf("| a ") } }));
    settle();
    expect(container.querySelectorAll(".md-table")).toHaveLength(1);
  });
});

describe("marks in a cell", () => {
  const format = async (text: string, key: string, from: number, to: number, shiftKey = false) => {
    const { doc, enterCell } = openMarkdown(`| ${text} | x |\n| - | - |\n`);
    const cell = await enterCell(0, 0);
    const node = cell.firstChild as Node;
    window.getSelection()?.setBaseAndExtent(node, from, node, to);
    press(key, { ctrlKey: true, shiftKey });
    return { row: doc().split("\n")[0], selected: window.getSelection()?.toString() };
  };

  it("marks the selection and keeps it selected", async () => {
    expect(await format("one two", "i", 4, 7)).toEqual({
      row: "| one *two* | x |",
      selected: "two",
    });
  });
  it("takes the word at the caret", async () => {
    expect((await format("one two", "e", 1, 1)).row).toBe("| `one` two | x |");
  });
  it("takes marks off again", async () => {
    expect((await format("~~one~~ two", "X", 2, 5, true)).row).toBe("| one two | x |");
  });
  it("takes the whole fence off code", async () => {
    expect((await format("``a`b`` c", "e", 2, 5)).row).toBe("| a`b c | x |");
    expect((await format("x `` `ab` ``", "e", 7, 7)).row).toBe("| x `ab` | x |");
    expect(await format("`one two`", "e", 5, 8)).toEqual({
      row: "| one two | x |",
      selected: "two",
    });
  });
  it("puts a longer fence around code with a backtick in it", async () => {
    expect(await format("a`b c", "e", 0, 3)).toEqual({ row: "| ``a`b`` c | x |", selected: "a`b" });
  });
  it("makes bold text italic too, and takes only the italic off", async () => {
    expect((await format("**one**", "i", 2, 5)).row).toBe("| ***one*** | x |");
    expect((await format("***one***", "i", 3, 6)).row).toBe("| **one** | x |");
  });
  it("leaves other keys with Ctrl alone", async () => {
    const { doc, enterCell } = openMarkdown(TEXT);
    await enterCell(1, 1);
    expect(press("X", { ctrlKey: true, altKey: true })).toBe(true);
    expect(press("s", { ctrlKey: true })).toBe(true);
    expect(doc()).toBe(TEXT);
  });
});

describe("keys in a table", () => {
  it("goes through the cells with Tab, and back", async () => {
    const { enterCell, doc } = openMarkdown(TEXT);
    await enterCell(0, 1);
    press("Tab");
    expect(focused()).toEqual([1, 0]);
    press("Tab", { shiftKey: true });
    expect(focused()).toEqual([0, 1]);
    expect(doc()).toBe(TEXT);
  });

  it("adds a row with Tab in the last cell, which one undo takes away", async () => {
    const { enterCell, doc, view } = openMarkdown(TEXT);
    await enterCell(2, 1);
    press("Tab");
    expect(focused()).toEqual([3, 0]);
    expect(doc()).toBe(TEXT.replace("|c|2|", "|c|2|\n|  |  |"));
    act(() => void undo(view));
    expect(doc()).toBe(TEXT);
    // The row with the keyboard is gone: the one before it has it.
    expect(focused()).toEqual([2, 0]);
  });

  it("goes up and down a column, and out of the table at its ends", async () => {
    const { enterCell, view, doc } = openMarkdown(TEXT);
    await enterCell(0, 1);
    press("Enter");
    press("ArrowDown");
    expect(focused()).toEqual([2, 1]);
    press("ArrowUp");
    expect(focused()).toEqual([1, 1]);
    press("ArrowDown");
    press("ArrowDown");
    expect(document.activeElement).toBe(view.contentDOM);
    expect(view.state.selection.main.head).toBe(TEXT.indexOf("\n* Below"));
    await enterCell(0, 0);
    press("ArrowUp");
    expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(2);
    await enterCell(0, 0);
    press("Tab", { shiftKey: true });
    expect(focused()).toBeNull();
    await enterCell(0, 0);
    press("Escape");
    expect(view.state.selection.main.head).toBe(TEXT.indexOf("\n* Below"));
    expect(doc()).toBe(TEXT);
  });

  it("is entered from the text next to it", () => {
    const { select, view, doc } = openMarkdown(TEXT);
    select(TEXT.indexOf("| Name") - 1);
    fireEvent.keyDown(view.contentDOM, { key: "ArrowDown" });
    expect(focused()).toEqual([0, 0]);
    select(TEXT.indexOf("\n* Below"));
    fireEvent.keyDown(view.contentDOM, { key: "ArrowUp" });
    expect(focused()).toEqual([2, 0]);
    expect(doc()).toBe(TEXT);
  });

  it("does not act on Enter that ends a composition", async () => {
    const { enterCell } = openMarkdown(TEXT);
    await enterCell(1, 0);
    press("Enter", { isComposing: true });
    press("Enter", { keyCode: 229 });
    expect(focused()).toEqual([1, 0]);
  });
});

describe("leaving a table at the end of the file", () => {
  const LAST = "| a |\n| - |\n| 1 |";
  const leave = async (text: string, key: string) => {
    const editor = openMarkdown(text);
    await editor.enterCell(1, 0);
    press(key);
    expect(document.activeElement).toBe(editor.view.contentDOM);
    return editor;
  };
  /** What CodeMirror does with a letter typed at the caret. */
  const type = (view: EditorView, text: string) =>
    act(() => {
      const { head } = view.state.selection.main;
      const insert = () => view.state.update(view.state.replaceSelection(text));
      const handlers = view.state.facet(EditorView.inputHandler);
      if (!handlers.some((handle) => handle(view, head, head, text, insert))) {
        view.dispatch(insert());
      }
    });

  it("changes nothing on Escape", async () => {
    const { doc, onChange } = await leave(LAST, "Escape");
    expect(doc()).toBe(LAST);
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each(["Enter", "ArrowDown"])("adds the one line the caret needs on %s", async (key) => {
    const { doc, view } = await leave(LAST, key);
    expect(doc()).toBe(`${LAST}\n`);
    expect(view.state.selection.main.head).toBe(LAST.length + 1);
  });

  it.each(["Enter", "ArrowDown", "Escape"])(
    "adds nothing on %s when a line is there",
    async (key) => {
      const { onChange, view } = await leave(`${LAST}\n`, key);
      expect(onChange).not.toHaveBeenCalled();
      expect(view.state.selection.main.head).toBe(LAST.length + 1);
    },
  );

  it.each([
    [LAST, "Escape"],
    [LAST, "Enter"],
    [`${LAST}\n`, "Enter"],
  ])("keeps what is typed next out of the table: %j, %s", async (text, key) => {
    const { doc, view, container } = await leave(text, key);
    type(view, "x");
    type(view, "y");
    expect(doc()).toBe(`${LAST}\n\nxy`);
    expect(view.state.selection.main.head).toBe(doc().length);
    expect(container.querySelectorAll(".md-table tr")).toHaveLength(2);
  });

  it("takes a pipe typed under the table as its next row", async () => {
    const { doc, view } = await leave(`${LAST}\n`, "Enter");
    type(view, "|");
    expect(doc()).toBe(`${LAST}\n|`);
  });
});

describe("cells beyond the header's columns", () => {
  const LONG = "| a | b |\n|-|-|\n|1|2| hidden |\n";

  it("stay in the file and out of sight through every edit", async () => {
    const { doc, enterCell, container } = openMarkdown(LONG);
    const shown = () => container.querySelector(".md-table")?.textContent;
    await enterCell(1, 1);
    press("Tab");
    expect(doc()).toBe(`${LONG}|  |  |\n`);
    await enterCell(1, 1);
    await userEvent.click(await button("Add column"));
    expect(doc()).toBe("| a | b |  |\n|-|-| --- |\n|1|2|  | hidden |\n|  |  |  |\n");
    await userEvent.click(await button("Delete column"));
    expect(doc()).toBe(`${LONG}|  |  |\n`);
    expect(shown()).not.toContain("hidden");
  });
});

describe("the table's bar", () => {
  const small = "a\n\n| a | b |\n| --- | :---: |\n| 1 | 2 |\n\nb\n";
  const table = (rows: string) => `a\n\n${rows}\n\nb\n`;

  it.each([
    ["Add row", "| a | b |\n| --- | :---: |\n| 1 | 2 |\n|  |  |", [2, 0]],
    ["Add column", "| a |  | b |\n| --- | --- | :---: |\n| 1 |  | 2 |", [1, 1]],
    ["Delete row", "| a | b |\n| --- | :---: |", [0, 0]],
    ["Delete column", "| b |\n| :---: |\n| 2 |", [1, 0]],
  ])("%s changes the table and keeps the keyboard in it", async (name, rows, place) => {
    const { enterCell, doc, view } = openMarkdown(small);
    await enterCell(1, 0);
    await userEvent.click(await button(name));
    expect(doc()).toBe(table(rows));
    expect(focused()).toEqual(place);
    act(() => void undo(view));
    expect(doc()).toBe(small);
  });

  it("takes the table out, and goes when it is gone", async () => {
    const { enterCell, doc, container } = openMarkdown(small);
    await enterCell(1, 0);
    await userEvent.click(await button("Delete table"));
    expect(doc()).toBe(table(""));
    expect(container.querySelector(".md-table")).toBeNull();
    await waitFor(() => expect(screen.queryByRole("toolbar", { name: "Table" })).toBeNull());
  });

  it("takes the table out with its last column", async () => {
    const { enterCell, doc, view } = openMarkdown(table("| a |\n| --- |\n| 1 |"));
    await enterCell(0, 0);
    await userEvent.click(await button("Delete column"));
    expect(doc()).toBe(table(""));
    expect(document.activeElement).toBe(view.contentDOM);
    await waitFor(() => expect(screen.queryByRole("toolbar", { name: "Table" })).toBeNull());
  });

  it("is there only while a cell has the keyboard", async () => {
    const { enterCell, select } = openMarkdown(small);
    expect(screen.queryByRole("toolbar", { name: "Table" })).toBeNull();
    await enterCell(0, 0);
    expect(await screen.findByRole("toolbar", { name: "Table" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bulleted list" })).toBeDisabled();
    select(0);
    await waitFor(() => expect(screen.queryByRole("toolbar", { name: "Table" })).toBeNull());
  });
});

describe("which tables are drawn", () => {
  it("leaves one in a quote, a list or the front matter as text", () => {
    const text = `---\n| a |\n| - |\n---\n\n> | q |\n> | - |\n\n- | l |\n  | - |\n`;
    const { container, onChange } = openMarkdown(text);
    expect(container.querySelector(".md-table")).toBeNull();
    expect(container.querySelectorAll(".md-raw")).toHaveLength(4);
    expect(onChange).not.toHaveBeenCalled();
  });
});
