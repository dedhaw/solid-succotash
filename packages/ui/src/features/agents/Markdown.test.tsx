import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileTarget, Markdown, parseBlocks } from "./Markdown";

const openInEditor = vi.fn();
vi.mock("./files", async (original) => ({
  ...(await original<typeof import("./files")>()),
  openInEditor: (...args: unknown[]) => openInEditor(...args),
}));

const item = (text: string, checked: boolean | null = null) => ({
  checked,
  blocks: [{ type: "p", text }],
});

describe("parseBlocks", () => {
  it("splits paragraphs, headings, lists and fenced code", () => {
    const text = [
      "# Plan",
      "First line",
      "second line",
      "",
      "- one",
      "- two",
      "  more of two",
      "",
      "3. three",
      "4. four",
      "```ts",
      "const a = 1;",
      "",
      "# not a heading",
      "```",
      "Done.",
    ].join("\n");
    expect(parseBlocks(text)).toEqual([
      { type: "h", level: 1, text: "Plan" },
      { type: "p", text: "First line\nsecond line" },
      { type: "list", ordered: false, start: 1, items: [item("one"), item("two\nmore of two")] },
      { type: "list", ordered: true, start: 3, items: [item("three"), item("four")] },
      { type: "code", lang: "ts", text: "const a = 1;\n\n# not a heading", closed: true },
      { type: "p", text: "Done." },
    ]);
  });

  it("reads a table: a row of cells over a rule, then rows until a line without a bar", () => {
    const text = [
      "Usage:",
      "| Category | Tokens |",
      "|----------|-------:|",
      "| System prompt | 4.2k |",
      "| a \\| b | 1 | extra |",
      "| short |",
      "After.",
      "",
      "a | b",
      "not a rule | here",
    ].join("\n");
    expect(parseBlocks(text)).toEqual([
      { type: "p", text: "Usage:" },
      {
        type: "table",
        align: [null, "right"],
        head: ["Category", "Tokens"],
        // Every row is as wide as the head.
        rows: [
          ["System prompt", "4.2k"],
          ["a | b", "1"],
          ["short", ""],
        ],
      },
      { type: "p", text: "After." },
      { type: "p", text: "a | b\nnot a rule | here" },
    ]);
    // Still streaming: the head alone is a paragraph until its rule arrives.
    expect(parseBlocks("| Category | Tokens |")).toEqual([
      { type: "p", text: "| Category | Tokens |" },
    ]);
  });

  it("takes the first word of a fence's line as the language, whatever follows it", () => {
    const fences = ['```ts title="x.ts"', "```diff a/b", "```python main.py", "~~~sh {1,3}"];
    for (const open of fences) {
      const close = open.startsWith("~") ? "~~~" : "```";
      const lang = /[a-z]+/.exec(open)?.[0];
      expect(parseBlocks(`Before\n${open}\nx = 1\n${close}\nAfter **all**`)).toEqual([
        { type: "p", text: "Before" },
        { type: "code", lang, text: "x = 1", closed: true },
        { type: "p", text: "After **all**" },
      ]);
    }
    // Code in backticks at the start of a line is not a fence.
    expect(parseBlocks("```a``` and `b`")).toEqual([{ type: "p", text: "```a``` and `b`" }]);
  });

  it("shows a fence that is still streaming as code to the end", () => {
    expect(parseBlocks("Look:\n```\nnpm te")).toEqual([
      { type: "p", text: "Look:" },
      { type: "code", lang: "", text: "npm te", closed: false },
    ]);
  });

  it("nests lists, reads task boxes and keeps a list going over blank lines", () => {
    const text = [
      "- [x] done",
      "- [ ] todo",
      "  - inner one",
      "  - inner two",
      "",
      "- last",
      "",
      "After.",
    ].join("\n");
    expect(parseBlocks(text)).toEqual([
      {
        type: "list",
        ordered: false,
        start: 1,
        items: [
          item("done", true),
          {
            checked: false,
            blocks: [
              { type: "p", text: "todo" },
              {
                type: "list",
                ordered: false,
                start: 1,
                items: [item("inner one"), item("inner two")],
              },
            ],
          },
          item("last"),
        ],
      },
      { type: "p", text: "After." },
    ]);
  });

  it("reads tables, quotes and rules", () => {
    const text = [
      "| Name | Count |",
      "|:-----|------:|",
      "| a \\| b | 1 |",
      "| `x|y` |",
      "",
      "> quoted",
      "> - with a list",
      "",
      "---",
    ].join("\n");
    expect(parseBlocks(text)).toEqual([
      {
        type: "table",
        align: ["left", "right"],
        head: ["Name", "Count"],
        rows: [
          ["a | b", "1"],
          ["`x|y`", ""],
        ],
      },
      {
        type: "quote",
        blocks: [
          { type: "p", text: "quoted" },
          { type: "list", ordered: false, start: 1, items: [item("with a list")] },
        ],
      },
      { type: "hr" },
    ]);
  });

  it("keeps half a table as text until its rule line is there", () => {
    expect(parseBlocks("| a | b |")).toEqual([{ type: "p", text: "| a | b |" }]);
    expect(parseBlocks("| a | b |\n|--")).toEqual([{ type: "p", text: "| a | b |\n|--" }]);
    expect(parseBlocks("| a | b |\n|---|---|")[0]).toMatchObject({ type: "table", rows: [] });
  });

  it("reads details with markdown inside, also while still open", () => {
    const closed = parseBlocks(
      "<details open>\n<summary>Notes</summary>\n\n- one\n\n</details>\nAfter",
    );
    expect(closed).toEqual([
      {
        type: "details",
        summary: "Notes",
        open: true,
        blocks: [{ type: "list", ordered: false, start: 1, items: [item("one")] }],
      },
      { type: "p", text: "After" },
    ]);
    // Still streaming: everything so far is inside it.
    expect(parseBlocks("<details>\n<summary>No")).toEqual([
      { type: "details", summary: "No", open: false, blocks: [] },
    ]);
  });

  it("takes a whole page and a block of tags as what they are, and drops comments", () => {
    expect(
      parseBlocks("<!-- note\nfor later -->\n<!doctype html>\n<html><body>x</body></html>\nEnd"),
    ).toEqual([
      { type: "page", text: "<!doctype html>\n<html><body>x</body></html>", closed: true },
      { type: "p", text: "End" },
    ]);
    // A tag that is never closed ends at the blank line, not at the end of the message.
    expect(parseBlocks("<div> is a tag\nmore\n\n**after**")).toEqual([
      { type: "html", text: "<div> is a tag\nmore" },
      { type: "p", text: "**after**" },
    ]);
    expect(parseBlocks("<div>\n\n<b>x</b>\n</div>\ntail")).toEqual([
      { type: "html", text: "<div>\n\n<b>x</b>\n</div>" },
      { type: "p", text: "tail" },
    ]);
  });

  it("gives blocks for any text, however deeply nested", () => {
    expect(() => parseBlocks(`${"> ".repeat(200)}deep`)).not.toThrow();
    expect(() => parseBlocks(`${"  ".repeat(300)}- deep`)).not.toThrow();
    expect(() => parseBlocks("<details>".repeat(100))).not.toThrow();
    expect(parseBlocks("")).toEqual([]);
  });
});

describe("Markdown", () => {
  afterEach(() => vi.restoreAllMocks());

  it("draws inline code, emphasis and web links", () => {
    const { container } = render(
      <Markdown
        text={"Use `npm test`, it is **fast** and *safe*, ~~slow~~: [docs](https://example.com/a)."}
      />,
    );
    expect(container.querySelector("code")).toHaveTextContent("npm test");
    expect(container.querySelector("strong")).toHaveTextContent("fast");
    expect(container.querySelector("em")).toHaveTextContent("safe");
    expect(container.querySelector("del")).toHaveTextContent("slow");
    expect(screen.getByRole("link", { name: "docs" })).toHaveAttribute(
      "href",
      "https://example.com/a",
    );
  });

  it("draws emphasis written with underscores and with three stars", () => {
    const { container } = render(
      <Markdown text={"_one_ and __two__ and ***three*** and _four words_, (__five__)."} />,
    );
    const texts = (selector: string) =>
      [...container.querySelectorAll(selector)].map((node) => node.textContent);
    expect(texts("em")).toEqual(["one", "three", "four words"]);
    expect(texts("strong")).toEqual(["two", "three", "five"]);
    expect(container.querySelector("strong > em")).toHaveTextContent("three");
    expect(container).toHaveTextContent("one and two and three and four words, (five).");
  });

  it("leaves underscores inside names and paths alone", () => {
    const text =
      "Set snake_case_name and other_name_ in pkg/__init__.py, __init__.py, _private.ts, a_b and MAX_RETRY_COUNT or 2_000 * 3_000.";
    const { container } = render(<Markdown text={text} />);
    expect(container.querySelector("em, strong")).toBeNull();
    expect(container).toHaveTextContent(text);
  });

  it("hides a comment only when it is closed", () => {
    const { container, rerender } = render(
      <Markdown text={"Use <!-- to open a comment. This stays.\n\nSo does this."} />,
    );
    expect(container).toHaveTextContent("Use <!-- to open a comment. This stays.");
    expect(container).toHaveTextContent("So does this.");
    rerender(<Markdown text={"<!-- never closed\nstill here"} />);
    expect(container).toHaveTextContent("<!-- never closed still here");
    rerender(<Markdown text={"Kept <!-- a note --> too.\n\n<!-- gone\n-->\nEnd"} />);
    expect(container).toHaveTextContent("Kept too.End");
    expect(container).not.toHaveTextContent("note");
    // One that is still being written is not shown half done.
    rerender(<Markdown streaming text={"Kept <!-- a no"} />);
    expect(container).toHaveTextContent("Kept");
    expect(container).not.toHaveTextContent("a no");
  });

  it("opens web links in the browser tab, bare addresses too", () => {
    const opened: string[] = [];
    const listen = (event: Event) => opened.push((event as CustomEvent).detail.url);
    window.addEventListener("workspace:open-url", listen);
    render(<Markdown text={"See http://localhost:3000/a_b. Or <https://example.com/x>"} />);
    fireEvent.click(screen.getByRole("link", { name: "http://localhost:3000/a_b" }));
    fireEvent.click(screen.getByRole("link", { name: "https://example.com/x" }));
    window.removeEventListener("workspace:open-url", listen);
    expect(opened).toEqual(["http://localhost:3000/a_b", "https://example.com/x"]);
  });

  it("shows markup it does not draw as the text it is", () => {
    const { container } = render(
      <Markdown
        text={
          '<img src=x onerror="alert(1)"> <script>alert(2)</script> [x](javascript:alert(3)) Vec<String> a<b && c>d'
        }
      />,
    );
    expect(container.querySelector("script, a, b, iframe")).toBeNull();
    expect(container.querySelector("[onerror]")).toBeNull();
    expect(container).toHaveTextContent("<script>alert(2)</script>");
    expect(container).toHaveTextContent("[x](javascript:alert(3))");
    expect(container).toHaveTextContent("Vec<String> a<b && c>d");
  });

  it("leaves emphasis marks inside code alone", () => {
    const { container } = render(<Markdown text={"Run `a **b** c &amp; <b>d</b>` now"} />);
    expect(container.querySelector("code")).toHaveTextContent("a **b** c &amp; <b>d</b>");
    expect(container.querySelector("strong, b")).toBeNull();
  });

  it("draws the tags agents mix into their text", () => {
    const { container } = render(
      <Markdown
        text={
          'Press <kbd>Ctrl</kbd>+<kbd>C</kbd>, H<sub>2</sub>O,<br>a&nbsp;b &#39;q&#39; &middot; <a href="https://example.com">site</a> <b>bold *both*</b>'
        }
      />,
    );
    expect(container.querySelectorAll("kbd")).toHaveLength(2);
    expect(container.querySelector("sub")).toHaveTextContent("2");
    expect(container.querySelector("br")).not.toBeNull();
    expect(container.textContent).toContain("a\u00a0b 'q' ·");
    expect(screen.getByRole("link", { name: "site" })).toHaveAttribute(
      "href",
      "https://example.com",
    );
    expect(container.querySelector("b em")).toHaveTextContent("both");
  });

  it("draws the SageOx header of a pull request", () => {
    const text = [
      "<!-- sageox:pr-header v2 -->",
      '> guided&nbsp;by&nbsp;<picture><source media="(prefers-color-scheme: dark)" srcset="https://i.example.com/dark.svg"><img alt="SageOx" height="21" align="middle" src="https://i.example.com/light.svg"></picture>&nbsp;/&nbsp;<b>Dev&#39;s&nbsp;Team</b>&nbsp;&middot;&nbsp;<a href="https://sageox.ai/c/ses_1">Session</a>',
      "<!-- /sageox:pr-header -->",
    ].join("\n");
    const { container } = render(<Markdown text={text} />);
    expect(container).not.toHaveTextContent("sageox:pr-header");
    const quote = container.querySelector("blockquote");
    expect(quote?.textContent).toContain("guided\u00a0by\u00a0");
    expect(quote?.querySelector("picture source")).toHaveAttribute(
      "srcset",
      "https://i.example.com/dark.svg",
    );
    const image = screen.getByAltText("SageOx");
    expect(image).toHaveAttribute("src", "https://i.example.com/light.svg");
    expect(image).toHaveAttribute("height", "21");
    expect(image).toHaveAttribute("referrerpolicy", "no-referrer");
    expect(quote?.querySelector("b")?.textContent).toBe("Dev's\u00a0Team");
    expect(screen.getByRole("link", { name: "Session" })).toBeInTheDocument();
  });

  it("draws tables, task lists, images and nested lists", () => {
    const text = [
      "| File | Lines |",
      "|------|------:|",
      "| `a.ts` | **12** |",
      "",
      "- [x] shipped",
      "  1. nested",
      "",
      "![a chart](https://example.com/chart.png)",
    ].join("\n");
    const { container } = render(<Markdown text={text} />);
    const cells = container.querySelectorAll("td");
    expect(cells[0]?.querySelector("code")).toHaveTextContent("a.ts");
    expect(cells[1]).toHaveStyle({ textAlign: "right" });
    expect(cells[1]?.querySelector("strong")).toHaveTextContent("12");
    expect(container.querySelector(".ag-table-wrap table")).not.toBeNull();
    const box = container.querySelector("input[type=checkbox]") as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(true);
    expect(container.querySelector("ul ol li")).toHaveTextContent("nested");
    expect(screen.getByAltText("a chart")).toHaveAttribute("src", "https://example.com/chart.png");
  });

  it("does not show half a tag while the text is still arriving", () => {
    const { container, rerender } = render(
      <Markdown streaming text={'See <a href="https://exam'} />,
    );
    expect(container).toHaveTextContent("See");
    expect(container).not.toHaveTextContent("href");
    // A tag that is open is drawn to the end of what there is.
    rerender(<Markdown streaming text={'See <a href="https://example.com">the si'} />);
    expect(screen.getByRole("link", { name: "the si" })).toBeInTheDocument();
    rerender(<Markdown text={'See <a href="https://example.com">the site</a>.'} />);
    expect(screen.getByRole("link", { name: "the site" })).toBeInTheDocument();
    expect(container).toHaveTextContent("See the site.");
  });

  it("shows a page in a frame once it is whole, and its source until then", () => {
    const page = "```html\n<!doctype html>\n<html><body><h1>Plan</h1></body></html>";
    const { container, rerender } = render(<Markdown streaming text={page} />);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("pre")).toHaveTextContent("<h1>Plan</h1>");
    rerender(<Markdown text={`${page}\n\`\`\``} />);
    const frame = container.querySelector("iframe");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(frame?.getAttribute("srcdoc")).toContain("<h1>Plan</h1>");
  });

  it("opens a page the agent names as a preview, and other files in the editor", async () => {
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/api/fs/file");
      expect(url.searchParams.get("root")).toBe("/repo/wt");
      expect(url.searchParams.get("path")).toBe("docs/plan.html");
      return new Response(
        JSON.stringify({ path: "docs/plan.html", content: "<html><body>The plan</body></html>" }),
      );
    });
    const { container } = render(
      <Markdown
        root="/repo/wt"
        text={"Saved to `docs/plan.html` and [the plan](./docs/plan.html)."}
      />,
    );
    expect(container.querySelector("iframe")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "docs/plan.html" }));
    await screen.findByRole("button", { name: "Source" });
    const frame = container.querySelector("iframe");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(frame?.getAttribute("srcdoc")).toContain("The plan");
    // The same page again does not open twice.
    fireEvent.click(screen.getByRole("button", { name: "the plan" }));
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
    expect(fetched).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    expect(container.querySelector("iframe")).toBeNull();
  });

  it("draws a table with as many cells in each row as its head has", () => {
    render(<Markdown text={"| Name | Size |\n|---|---|\n| **a** | 1 | 9 |\n| b |"} />);
    expect(screen.getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual([
      "Name",
      "Size",
    ]);
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual([
      "a",
      "1",
      "b",
      "",
    ]);
    expect(screen.getByText("a").tagName).toBe("STRONG");
  });

  it("gives a code block a bar with its language and a Copy button", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { container } = render(
      <Markdown text={'```ts title="a.ts"\nconst a = 1;\n```\n\n```\nplain\n```'} />,
    );
    const names = [...container.querySelectorAll(".ag-codeblock-lang")].map((n) => n.textContent);
    expect(names).toEqual(["ts", "text"]);
    const [copy] = screen.getAllByRole("button", { name: "Copy code" });
    fireEvent.click(copy as HTMLElement);
    expect(writeText).toHaveBeenCalledWith("const a = 1;");
    expect(await screen.findByText("Copied")).toBeInTheDocument();
    // The code's own text is the code alone.
    expect(container.querySelector("pre")?.textContent).toBe("const a = 1;");
  });

  it("says so when the clipboard cannot be written", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    render(<Markdown text={"```\nx\n```"} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    expect(await screen.findByText("Could not copy")).toBeInTheDocument();
  });

  it("opens the files the agent names, at the line it gives", () => {
    openInEditor.mockClear();
    render(
      <Markdown
        root="/repo/wt"
        text={
          "Fixed `lib/auth.ts:42` and src/app/main.rs:10:4, see ./docs/notes.md and `/repo/wt/a/b.py`."
        }
      />,
    );
    for (const name of [
      "lib/auth.ts:42",
      "src/app/main.rs:10:4",
      "./docs/notes.md",
      "/repo/wt/a/b.py",
    ]) {
      fireEvent.click(screen.getByRole("button", { name }));
    }
    expect(openInEditor.mock.calls).toEqual([
      ["/repo/wt", "lib/auth.ts", { line: 42 }],
      ["/repo/wt", "src/app/main.rs", { line: 10, column: 4 }],
      ["/repo/wt", "docs/notes.md", undefined],
      ["/repo/wt", "a/b.py", undefined],
    ]);
  });

  it("does not take words with a slash for files", () => {
    const text =
      "Use and/or, 1/2, v1.2/3.4, node/v18.x, example.com/docs/a.html, w/o.it, `and/or`, `origin/main` and `text/plain`.";
    const { container } = render(<Markdown root="/repo/wt" text={text} />);
    expect(container.querySelector("button")).toBeNull();
  });
});

describe("fileTarget", () => {
  it("reads a path with its line and column", () => {
    expect(fileTarget("lib/auth.ts")).toEqual({ path: "lib/auth.ts" });
    expect(fileTarget("./a/b.rs:12")).toEqual({ path: "./a/b.rs", position: { line: 12 } });
    expect(fileTarget("/abs/a/b.rs:12:5")).toEqual({
      path: "/abs/a/b.rs",
      position: { line: 12, column: 5 },
    });
    expect(fileTarget("src/.env.local")).toEqual({ path: "src/.env.local" });
  });

  it("wants a folder and an extension, and no scheme or domain", () => {
    for (const not of [
      "auth.ts",
      "and/or",
      "1/2",
      "a/b.",
      "github.com/a/b.md",
      "www.x.y/a.md",
      "a b/c.ts",
      "https://x.y/a.ts",
      "a/b.ts:x",
    ]) {
      expect(fileTarget(not)).toBeNull();
    }
    // Text that is not marked as code needs an ending that is known.
    expect(fileTarget("node/v18.x")).not.toBeNull();
    expect(fileTarget("node/v18.x", true)).toBeNull();
    expect(fileTarget("crates/core/Cargo.toml", true)).not.toBeNull();
  });
});
