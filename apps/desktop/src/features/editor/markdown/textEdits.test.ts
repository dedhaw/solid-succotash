/** Edits to the markdown text must keep everything they were not asked to change. */
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorSelection, EditorState, type StateCommand } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import {
  backspaceMark,
  enter,
  indentItem,
  insertBlock,
  outdentItem,
  setLevel,
  setLink,
  toggleCodeBlock,
  toggleInline,
  toggleList,
  toggleQuote,
} from "./commands";
import { frontMatterEnd } from "./frontMatter";
import { renderInline } from "./inline";
import { destination } from "./links";
import { cellChange, editTable, parseTable, type TableEdit } from "./tables";

/** Runs a command on `text`, where `^` is the caret and two of them a selection. */
function run(text: string, command: StateCommand) {
  const [a = "", b = "", c] = text.split("^");
  let state = EditorState.create({
    doc: a + b + (c ?? ""),
    selection: EditorSelection.single(a.length, c === undefined ? a.length : a.length + b.length),
    extensions: [markdown({ base: markdownLanguage, addKeymap: false })],
  });
  // On a busy machine the first parse runs out of time, and commands work with what there is.
  ensureSyntaxTree(state, state.doc.length, 10_000);
  state = state.update({}).state;
  const handled = command({ state, dispatch: (transaction) => (state = transaction.state) });
  return { handled, text: state.doc.toString() };
}
const edited = (text: string, command: StateCommand) => run(text, command).text;

const put = (source: string, row: number, column: number, text: string) => {
  const change = cellChange(source, row, column, text);
  return change ? source.slice(0, change.from) + change.insert + source.slice(change.to) : source;
};

describe("table text", () => {
  const COMPACT = "|a|b|\n|-|-|\n|1|2|";

  it.each(["C:\\", "a|b", "|", "a\\\\|b", "\\", "a||b", "`x|y`"])(
    "keeps the other cells when %j is typed in one",
    (typed) => {
      for (const source of [COMPACT, "| a | b |\n| - | - |\n| 1 | 2 |", "a | b\n- | -\n1 | 2"]) {
        expect(parseTable(put(source, 1, 0, typed)).rows).toEqual([
          ["a", "b"],
          [typed, "2"],
        ]);
      }
    },
  );

  it("keeps backslashes and pipes when a row is rewritten or added", () => {
    const source = "a\\|b | c\\\\\\|d\n:-: | :--\nC:\\\\ | `x\\|y`";
    expect(parseTable(source).rows[0]).toEqual(["a|b", "c\\\\|d"]);
    expect(put(source, 0, 0, "z")).toBe(source.replace("a\\|b | c\\\\\\|d", "| z | c\\\\\\|d |"));
    expect(editTable(source, "rowBelow", 1, 0)).toBe(`${source}\n|  |  |`);
  });

  it("keeps a pasted text with line breaks in its row", () => {
    expect(put(COMPACT, 1, 1, " one\n\ttwo\u00a0three ")).toBe("|a|b|\n|-|-|\n|1|one two three|");
  });

  it("changes nothing for a row that is not there", () => {
    expect(cellChange(COMPACT, 7, 0, "x")).toBeNull();
  });

  it("makes the next row the header when the header is deleted", () => {
    expect(editTable(COMPACT, "deleteRow", 0, 0)).toBe("|1|2|\n|-|-|");
  });

  it("has nothing left without its last row or column", () => {
    const single = "| a |\n| --- |";
    expect(editTable(single, "deleteRow", 0, 0)).toBeNull();
    expect(editTable(single, "deleteColumn", 0, 0)).toBeNull();
  });

  it("keeps each column's alignment when one is added or removed before it", () => {
    const source = "| a | b |\n| :-- | --: |\n| 1 | 2 |";
    const align = (edit: TableEdit) => parseTable(editTable(source, edit, 0, 0) ?? "").align;
    expect(align("columnRight")).toEqual(["left", null, "right"]);
    expect(align("deleteColumn")).toEqual(["right"]);
  });
});

describe("rows and columns of a table written by hand", () => {
  /** Uneven spacing, more cells than the header has, fewer, and no pipes at the ends. */
  const ODD = "| Name |b|\n|:--  | -:|\n|1  | 2 | extra \\| 3 |4|\n| short |\nx | y | z";

  it("adds a row and touches no other", () => {
    const lines = ODD.split("\n");
    expect(editTable(ODD, "rowBelow", 0, 0)).toBe(
      [...lines.slice(0, 2), "|  |  |", ...lines.slice(2)].join("\n"),
    );
    expect(editTable(ODD, "rowBelow", 3, 1)).toBe(`${ODD}\n|  |  |`);
  });

  it("takes a row out and touches no other", () => {
    expect(editTable(ODD, "deleteRow", 2, 0)).toBe(ODD.replace("\n| short |", ""));
  });

  it("adds a column before the cells the header has no column for", () => {
    expect(editTable(ODD, "columnRight", 0, 1)).toBe(
      "| Name |b|  |\n|:--  | -:| --- |\n|1  | 2 |  | extra \\| 3 |4|\n| short |\nx | y |  | z",
    );
    expect(editTable(ODD, "columnRight", 0, 0)).toBe(
      "| Name |  |b|\n|:--  | --- | -:|\n|1  |  | 2 | extra \\| 3 |4|\n| short |  |\nx |  | y | z",
    );
    expect(editTable("a | b\n- | -\n1 | 2", "columnRight", 0, 1)).toBe(
      "a | b |  |\n- | - | --- |\n1 | 2 |  |",
    );
  });

  it("takes out a column and leaves those cells in their row", () => {
    expect(editTable(ODD, "deleteColumn", 0, 1)).toBe(
      "| Name |\n|:--  |\n|1  | extra \\| 3 |4|\n| short |\n| x | z |",
    );
    expect(editTable(ODD, "deleteColumn", 0, 0)).toBe(
      "|b|\n| -:|\n| 2 | extra \\| 3 |4|\n|  |\n| y | z |",
    );
  });

  it("keeps the text of a row that becomes the header, in as many cells as there are columns", () => {
    const next = (row: string) => editTable(`|a|b|\n|-|-|\n${row}\n|5|6|`, "deleteRow", 0, 0);
    expect(next("|1|2| 3 |4|")).toBe("|1|2\\| 3 \\|4|\n|-|-|\n|5|6|");
    expect(next("|1|2| |")).toBe("|1|2|\n|-|-|\n|5|6|");
    expect(next("|1|")).toBe("|1|  |\n|-|-|\n|5|6|");
    expect(next("1 | 2")).toBe("| 1 | 2 |\n|-|-|\n|5|6|");
  });

  it("is still a table after every edit", () => {
    for (const edit of ["rowBelow", "columnRight", "deleteRow", "deleteColumn"] as const) {
      for (const source of [ODD, "a | b\n--|--\n1 | 2 | 3"]) {
        for (let row = 0; row < source.split("\n").length - 1; row += 1) {
          for (const column of [0, 1]) {
            const next = editTable(source, edit, row, column) ?? "";
            const { firstChild } = markdownLanguage.parser.parse(next).topNode;
            expect([firstChild?.name, firstChild?.to]).toEqual(["Table", next.length]);
          }
        }
      }
    }
  });

  it("keeps those cells when a cell of a row without outer pipes is typed in", () => {
    expect(put("a | b\n- | -\n1 | 2 | 3", 1, 0, "x")).toBe("a | b\n- | -\n| x | 2 | 3 |");
  });
});

describe("code blocks", () => {
  it("keeps the code of a fence that was never closed", () => {
    expect(edited("```\nlet a^", toggleCodeBlock)).toBe("let a");
    expect(edited("```js\nlet a^\nlet b", toggleCodeBlock)).toBe("let a\nlet b");
  });
  it("takes an empty fence away whole", () => {
    expect(edited("a\n\n```^\n```\n\nb", toggleCodeBlock)).toBe("a\n\n\n\nb");
  });
  it("fences text that has a fence in it with a longer one", () => {
    expect(edited("^a ```` b^", toggleCodeBlock)).toBe("`````\na ```` b\n`````");
  });
  it("takes a mark in code for code", () => {
    expect(run("```\n- ^a\n```", backspaceMark)).toEqual({
      handled: false,
      text: "```\n- a\n```",
    });
  });
});

describe("links", () => {
  it("keeps the link's title when its address changes", () => {
    expect(edited('[a^b](c.md "The title")', setLink("d.md"))).toBe('[ab](d.md "The title")');
  });
  it("does nothing without an address and without a link", () => {
    expect(run("a w^ord", setLink("  "))).toEqual({ handled: false, text: "a word" });
  });
  it("uses the address as the text when there is none, and completes www", () => {
    expect(edited("a ^", setLink("www.x.y"))).toBe("a [https://www.x.y](https://www.x.y)");
  });
});

describe("lists, quotes and headings", () => {
  it("moves an item with everything under it, and nothing else", () => {
    const text = "- a\n- ^b\n  - c\n\n  more\n- d";
    const nested = "- a\n  - b\n    - c\n\n    more\n- d";
    expect(edited(text, indentItem)).toBe(nested);
    expect(edited(nested.replace("- b", "- ^b"), outdentItem)).toBe(text.replace("^", ""));
  });
  it("moves every selected item, the nested ones once", () => {
    expect(edited("- a\n- ^b\n  - c\n- d^\n- e", indentItem)).toBe(
      "- a\n  - b\n    - c\n  - d\n- e",
    );
  });
  it("nests an item of a list in a quote", () => {
    expect(edited("> - a\n> - ^b", indentItem)).toBe("> - a\n>   - b");
    expect(edited("> - a\n>   - ^b", outdentItem)).toBe("> - a\n> - b");
  });
  it("leaves Tab to others outside a list", () => {
    expect(run("te^xt", indentItem)).toEqual({ handled: false, text: "text" });
    expect(run("te^xt", outdentItem)).toEqual({ handled: false, text: "text" });
  });
  it("cannot move an item of the outer list further out", () => {
    expect(run("- ^a\n- b", outdentItem)).toEqual({ handled: true, text: "- a\n- b" });
  });
  it("keeps the blank lines of a quote in the quote", () => {
    expect(edited("^one\n\ntwo^\n\nthree", toggleQuote)).toBe("> one\n>\n> two\n\nthree");
    expect(edited("^> one\n>\n> two^\n\nthree", toggleQuote)).toBe("one\n\ntwo\n\nthree");
  });
  it("quotes a heading with its underline", () => {
    expect(edited("Ti^tle\n===\n\ntext", toggleQuote)).toBe("> Title\n> ===\n\ntext");
  });
  it("makes an underlined heading a list item without the underline", () => {
    expect(edited("Ti^tle\n---\n\ntext", toggleList("bullet"))).toBe("- Title\n\ntext");
  });
  it("makes a heading in a quote normal text of the quote", () => {
    expect(edited("> above\n>\n> # Ti^tle", setLevel(0))).toBe("> above\n>\n> Title");
  });
  it("ends a quote on Enter in its empty line", () => {
    expect(edited("> a\n> ^", enter)).toBe("> a\n");
  });
  it("puts a block between two paragraphs from the empty line there", () => {
    expect(edited("one\n^\ntwo", insertBlock("---"))).toBe("one\n\n---\n\ntwo");
  });
});

describe("inline marks", () => {
  it("takes the marks off on every line of the selection", () => {
    expect(edited("^**one**\n**two**^", toggleInline("**"))).toBe("one\ntwo");
  });
  it.each([
    ["`a^b`", "ab"],
    ["x ``a^`b`` y", "x a`b y"],
    ["^``a`b``^", "a`b"],
    ["``^a`b^``", "a`b"],
    ["`` `a^` ``", "`a`"],
    ["```` a```b^c ````", "a```bc"],
    ["` ^a`", " a"],
  ])("takes the whole fence off the code in %j", (text, plain) => {
    expect(edited(text, toggleInline("`"))).toBe(plain);
  });
  it.each([
    ["^a`b^", "``a`b``"],
    ["^`a^", "`` `a ``"],
    ["^a``^", "``` a`` ```"],
    ["^one ``a`b``^", "``one a`b``"],
  ])("puts a fence around %j that its backticks do not end", (text, code) => {
    expect(edited(text, toggleInline("`"))).toBe(code);
  });
  it("leaves code at its end, however long its fence", () => {
    expect(run("``a`b^`` c", toggleInline("`"))).toEqual({ handled: true, text: "``a`b`` c" });
  });
  it("takes code partly in the selection into the new code", () => {
    expect(edited("^one ``two``^ three", toggleInline("`"))).toBe("`one two` three");
  });
  it("changes nothing for a selection of spaces", () => {
    expect(edited("a^   ^b", toggleInline("*"))).toBe("a   b");
  });
});

describe("where links lead", () => {
  const to = (target: string) => destination(target, "/r/app/", "docs/a.md");

  it.each([
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:x",
    "file:///etc/passwd",
    "mailto:a@b.c",
    "//evil.example/x",
    "",
    "?q",
  ])("does not open %j", (target) => {
    expect(to(target)).toBeNull();
  });

  it("never makes a web address of a disguised script", () => {
    for (const target of [" javascript:alert(1)", "java\nscript:alert(1)", "%6aavascript:x"]) {
      expect(to(target)?.kind).toBe("file");
    }
  });
  it("completes a www address", () => {
    expect(to("www.x.y/z")).toEqual({ kind: "web", url: "https://www.x.y/z" });
  });
  it("says when a file is outside the root, also when the way out is encoded", () => {
    expect(to("%2e%2e/../secret")).toEqual({ kind: "file", path: "/r/secret", outside: true });
    expect(to("../../app-two/x")).toEqual({ kind: "file", path: "/r/app-two/x", outside: true });
    expect(to("/r/app/b.md")).toEqual({ kind: "file", path: "b.md", outside: false });
  });
  it("tells a hash in a file's name from an anchor", () => {
    expect(to("C%23.md#use")).toEqual({ kind: "file", path: "docs/C#.md", outside: false });
    expect(to("%23x.md")).toEqual({ kind: "file", path: "docs/#x.md", outside: false });
  });
  it("takes a stray percent sign as written", () => {
    expect(to("100%.md")).toEqual({ kind: "file", path: "docs/100%.md", outside: false });
    expect(to("#100%")).toEqual({ kind: "heading", slug: "100%" });
  });
});

describe("front matter", () => {
  const end = (doc: string) => frontMatterEnd(EditorState.create({ doc }));
  it("ends at the closing line", () => {
    expect(end("---\na: 1\n---\n# b")).toBe("---\na: 1\n---".length);
  });
  it("is not there when it is not closed or not at the top", () => {
    expect(end("---\na: 1\n")).toBe(0);
    expect(end("\n---\na: 1\n---")).toBe(0);
    expect(end("")).toBe(0);
  });
});

describe("a cell's markdown", () => {
  const draw = (text: string) => {
    const cell = document.createElement("div");
    renderInline(cell, text);
    return cell;
  };
  it("draws marks, nested ones too", () => {
    expect(draw("a **b *c*** ~~d~~ `e*f*`").innerHTML).toBe(
      "a <strong>b <em>c</em></strong> <del>d</del> <code>e*f*</code>",
    );
  });
  it("draws a link as its text, and an address as itself", () => {
    const [named, bare] = draw("[a **b**](<c d.md>) https://x.y").querySelectorAll("[data-url]");
    expect(named).toHaveTextContent("a b");
    expect(named).toHaveAttribute("data-url", "c d.md");
    expect(bare).toHaveTextContent("https://x.y");
    expect(bare).toHaveAttribute("data-url", "https://x.y");
  });
  it("shows an escaped mark without its backslash", () => {
    expect(draw("\\*a\\*").textContent).toBe("*a*");
  });
  it.each(["- a", "# a", "> a", "1. a", "---"])("does not read %j as a block", (text) => {
    expect(draw(text).innerHTML).toBe(text.replace(">", "&gt;"));
  });
  it("shows HTML and pictures as text", () => {
    for (const text of [
      "<img src=x onerror=alert(1)>",
      "a <script>alert(1)</script> b",
      "![x](https://track.er/p.png)",
      "<a href='javascript:alert(1)'>x</a>",
    ]) {
      const cell = draw(text);
      expect(cell.querySelector("img, script, a")).toBeNull();
      expect(cell.textContent).toBe(text);
    }
  });
});
