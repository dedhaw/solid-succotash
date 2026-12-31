import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Markdown, parseBlocks } from "./Markdown";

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
      { type: "list", ordered: false, start: 1, items: ["one", "two\nmore of two"] },
      { type: "list", ordered: true, start: 3, items: ["three", "four"] },
      { type: "code", lang: "ts", text: "const a = 1;\n\n# not a heading" },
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
        head: ["Category", "Tokens"],
        rows: [["System prompt", "4.2k"], ["a | b", "1", "extra"], ["short"]],
      },
      { type: "p", text: "After." },
      { type: "p", text: "a | b\nnot a rule | here" },
    ]);
    // Still streaming: the head alone is a paragraph until its rule arrives.
    expect(parseBlocks("| Category | Tokens |")).toEqual([
      { type: "p", text: "| Category | Tokens |" },
    ]);
  });

  it("shows a fence that is still streaming as code to the end", () => {
    expect(parseBlocks("Look:\n```\nnpm te")).toEqual([
      { type: "p", text: "Look:" },
      { type: "code", lang: "", text: "npm te" },
    ]);
  });
});

describe("Markdown", () => {
  it("draws inline code, emphasis and web links", () => {
    const { container } = render(
      <Markdown
        text={"Use `npm test`, it is **fast** and *safe*: [docs](https://example.com/a)."}
      />,
    );
    expect(container.querySelector("code")).toHaveTextContent("npm test");
    expect(container.querySelector("strong")).toHaveTextContent("fast");
    expect(container.querySelector("em")).toHaveTextContent("safe");
    expect(screen.getByRole("link", { name: "docs" })).toHaveAttribute(
      "href",
      "https://example.com/a",
    );
  });

  it("never turns the agent's text into markup", () => {
    const { container } = render(
      <Markdown
        text={'<img src=x onerror="alert(1)"> <script>alert(2)</script> [x](javascript:alert(3))'}
      />,
    );
    expect(container.querySelector("img, script, a")).toBeNull();
    expect(container).toHaveTextContent('<img src=x onerror="alert(1)">');
    expect(container).toHaveTextContent("[x](javascript:alert(3))");
  });

  it("leaves emphasis marks inside code alone", () => {
    const { container } = render(<Markdown text={"Run `a **b** c` now"} />);
    expect(container.querySelector("code")).toHaveTextContent("a **b** c");
    expect(container.querySelector("strong")).toBeNull();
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
});
