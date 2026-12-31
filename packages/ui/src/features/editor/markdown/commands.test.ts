import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorSelection, EditorState, type StateCommand } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import {
  backspaceMark,
  enter,
  formatAt,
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

/** `|` in the text is the caret; two of them are a selection. */
function stateOf(text: string): EditorState {
  const [a = "", b, c] = text.split("|");
  const selection =
    c === undefined
      ? EditorSelection.single(a.length)
      : EditorSelection.single(a.length, a.length + (b ?? "").length);
  return EditorState.create({
    doc: a + (b ?? "") + (c ?? ""),
    selection,
    extensions: [markdown({ base: markdownLanguage, addKeymap: false })],
  });
}

function run(text: string, ...commands: StateCommand[]): string {
  let state = stateOf(text);
  for (const command of commands) {
    command({ state, dispatch: (transaction) => (state = transaction.state) });
  }
  const { from, to } = state.selection.main;
  const doc = state.doc.toString();
  return from === to
    ? `${doc.slice(0, from)}|${doc.slice(from)}`
    : `${doc.slice(0, from)}|${doc.slice(from, to)}|${doc.slice(to)}`;
}

/** The text alone, where the selection does not matter. */
const text = (...args: Parameters<typeof run>) => run(...args).replaceAll("|", "");

describe("inline marks", () => {
  it("wraps the selection and unwraps it again", () => {
    expect(run("a |big| dog", toggleInline("**"))).toBe("a **|big|** dog");
    expect(run("a |big| dog", toggleInline("**"), toggleInline("**"))).toBe("a |big| dog");
  });
  it("takes the word at the caret", () => {
    expect(run("a bi|g dog", toggleInline("*"))).toBe("a *bi|g* dog");
    expect(run("a *bi|g* dog", toggleInline("*"))).toBe("a bi|g dog");
  });
  it("opens an empty pair, and closes it again", () => {
    expect(run("a |", toggleInline("**"))).toBe("a **|**");
    expect(run("a |", toggleInline("**"), toggleInline("**"))).toBe("a |");
  });
  it("leaves bold at its end", () => {
    expect(run("**big|** dog", toggleInline("**"))).toBe("**big**| dog");
  });
  it("marks each line on its own, without list marks or outer spaces", () => {
    expect(text("|- one \n- two|", toggleInline("**"))).toBe("- **one** \n- **two**");
  });
  it("takes in bold that is partly selected", () => {
    expect(run("**one** |two **three**|", toggleInline("**"))).toBe("**one** **|two three|**");
  });
});

describe("text style", () => {
  it("makes a heading, changes its level and takes it off", () => {
    expect(run("Ti|tle", setLevel(2))).toBe("## Ti|tle");
    expect(run("## Ti|tle", setLevel(1))).toBe("# Ti|tle");
    expect(run("above\n## Ti|tle\nbelow", setLevel(0))).toBe("above\n\nTi|tle\n\nbelow");
  });
  it("joins a wrapped paragraph and drops an underline", () => {
    expect(run("one\ntw|o", setLevel(1))).toBe("# one tw|o");
    expect(run("Ti|tle\n=====\n\ntext", setLevel(2))).toBe("## Ti|tle\n\ntext");
  });
  it("works on an empty line", () => {
    expect(run("|", setLevel(1))).toBe("# |");
  });
});

describe("lists and quotes", () => {
  it("makes, changes and removes a list", () => {
    expect(text("|one\ntwo|", toggleList("bullet"))).toBe("- one\n  two");
    expect(text("|one\n\ntwo|", toggleList("ordered"))).toBe("1. one\n\n2. two");
    expect(run("- o|ne", toggleList("task"))).toBe("- [ ] o|ne");
    expect(run("- [x] o|ne", toggleList("task"))).toBe("o|ne");
  });
  it("nests an item and takes it out again", () => {
    expect(run("1. a\n2. b|", indentItem)).toBe("1. a\n   2. b|");
    expect(run("- a\n  - b|\n    - c", outdentItem)).toBe("- a\n- b|\n  - c");
    expect(run("- a|", indentItem)).toBe("- a|");
  });
  it("continues a list on Enter and leaves it from an empty item", () => {
    expect(run("- a|", enter)).toBe("- a\n- |");
    expect(run("- a\n- |", enter)).toBe("- a\n|");
    expect(run("- a\n  - |", enter)).toBe("- a\n- |");
  });
  it("takes one hidden mark off on Backspace", () => {
    expect(run("- |a", backspaceMark)).toBe("|a");
    expect(run("## |a", backspaceMark)).toBe("|a");
    expect(run("> > |a", backspaceMark)).toBe("> |a");
    expect(run("- a|", backspaceMark)).toBe("- a|");
  });
  it("quotes whole paragraphs", () => {
    expect(run("one\ntw|o", toggleQuote)).toBe("> one\n> tw|o");
    expect(run("> one\n> tw|o", toggleQuote)).toBe("one\ntw|o");
  });
});

describe("blocks and links", () => {
  it("fences and unfences code", () => {
    expect(run("let a|", toggleCodeBlock)).toBe("```\nlet a|\n```");
    expect(run("```js\nlet a|\n```", toggleCodeBlock)).toBe("let a|");
  });
  it("puts a block after the paragraph, with room around it", () => {
    expect(run("o|ne\ntwo\n\nthree", insertBlock("---"))).toBe("one\ntwo\n\n---|\n\nthree");
    expect(run("|", insertBlock("---"))).toBe("---\n\n|");
  });
  it("links, changes and unlinks", () => {
    expect(run("see |this| now", setLink("https://a.b"))).toBe("see [this](https://a.b)| now");
    expect(run("[th|is](https://a.b)", setLink("c d.md"))).toBe("[this](<c d.md>)|");
    expect(run("[th|is](https://a.b)", setLink(""))).toBe("this|");
  });
});

it("says what is on at the caret", () => {
  expect(formatAt(stateOf("## a **b|c** d"))).toMatchObject({ level: 2, bold: true, list: null });
  expect(formatAt(stateOf("> 1. a|"))).toMatchObject({ quote: true, list: "ordered", level: 0 });
  expect(formatAt(stateOf("```\n# a|\n```"))).toMatchObject({ codeBlock: true, level: 0 });
  expect(formatAt(stateOf("[a|](b.md)"))).toMatchObject({ link: "b.md" });
});
