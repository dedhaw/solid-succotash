import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Markdown, parseBlocks } from "./Markdown";

const openInEditor = vi.hoisted(() => vi.fn());
vi.mock("./files", async (original) => ({
  ...(await original<typeof import("./files")>()),
  openInEditor,
}));

const draw = (text: string, streaming = false) =>
  render(<Markdown root="/repo/wt" text={text} streaming={streaming} />).container;

/** The addresses the browser tab was asked to open while `act` ran. */
function opens(act: () => void): string[] {
  const urls: string[] = [];
  const listen = (event: Event) => urls.push((event as CustomEvent<{ url: string }>).detail.url);
  window.addEventListener("workspace:open-url", listen);
  act();
  window.removeEventListener("workspace:open-url", listen);
  return urls;
}

beforeEach(() => openInEditor.mockReset());

describe("links in the agent's text", () => {
  it.each([
    "javascript:alert(1)",
    "JAVASCRIPT:alert`1`",
    "data:text/html,<b>x</b>",
    "vbscript:x",
    "file:///etc/passwd",
    "//evil.example/x",
  ])("shows a link to %s as the text it is", (href) => {
    const container = draw(`Click [here](${href}) now`);
    expect(container.querySelector("a, button")).toBeNull();
    expect(container).toHaveTextContent("[here]");
  });

  it("opens a named link in the browser tab, without leaving the app", () => {
    draw('Read [the **docs**](https://example.com/docs "Docs")');
    const link = screen.getByRole("link", { name: "the docs" });
    expect(opens(() => expect(fireEvent.click(link)).toBe(false))).toEqual([
      "https://example.com/docs",
    ]);
  });

  it("does not take the end of something longer for a file", () => {
    const container = draw("At user@host:src/app/main.rs and ~/src/app/main.rs");
    expect(container.querySelector("button")).toBeNull();
    expect(container).toHaveTextContent("At user@host:src/app/main.rs and ~/src/app/main.rs");
  });

  it("opens an address in angle brackets, whole, without leaving the app", () => {
    draw("See <https://example.com/a.b,c> there");
    const link = screen.getByRole("link", { name: "https://example.com/a.b,c" });
    expect(opens(() => expect(fireEvent.click(link)).toBe(false))).toEqual([
      "https://example.com/a.b,c",
    ]);
  });

  it("ends a bare address before the sentence's punctuation, and keeps brackets of its own", () => {
    draw("(see https://example.com/a), https://en.example.org/wiki/Rust_(language). Fine?");
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "https://example.com/a",
      "https://en.example.org/wiki/Rust_(language)",
    ]);
  });

  it("does not make a link of an address that is too long to be one", () => {
    const address = `https://example.com/${"a".repeat(2100)}`;
    const container = draw(`Go to ${address} or <${address}>`);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toContain(address);
  });

  it("draws an image that may not be loaded as what it is of, or as it was written", () => {
    const container = draw("![A chart](data:image/png;base64,AA) ![](javascript:x)");
    expect(container.querySelector("img")).toBeNull();
    expect(container).toHaveTextContent("A chart ![](javascript:x)");
  });

  it("does nothing for a relative file when there is no worktree to find it in", () => {
    render(<Markdown text="In `lib/auth.ts`" />);
    fireEvent.click(screen.getByRole("button", { name: "lib/auth.ts" }));
    expect(openInEditor).not.toHaveBeenCalled();
  });
});

describe("marks and tags in running text", () => {
  it("takes a backslash before a mark as the mark itself", () => {
    const container = draw("\\*not emphasis\\* and \\`not code\\`");
    expect(container).toHaveTextContent("*not emphasis* and `not code`");
    expect(container.querySelector("em, code")).toBeNull();
  });

  it("closes a tag at its own end when the same tag nests in it", () => {
    const container = draw("<sub>a <sub>b</sub> c</sub> d </b>e");
    expect(container.querySelector("sub")).toHaveTextContent("a b c");
    expect(container.querySelector("sub sub")).toHaveTextContent("b");
    // The closing tag with nothing open leaves no trace.
    expect(container).toHaveTextContent("a b c d e");
  });

  it("shows emphasis nested past any use as text, and loses none of it", () => {
    const container = draw(`${"<b>".repeat(40)}core`);
    expect(container.textContent).toContain("core");
    expect(container.querySelectorAll("b").length).toBeLessThan(20);
  });

  it("does not show a comment that is still being written", () => {
    const container = draw("Done. <!-- note to self", true);
    expect(container).toHaveTextContent("Done.");
    expect(container).not.toHaveTextContent("note");
    // One that has ended hides only itself.
    expect(draw("Done. <!-- x --> Next", true)).toHaveTextContent("Done. Next");
  });

  it("keeps a generic type at the end of a message that still streams", () => {
    expect(draw("It returns a Vec<String", true)).toHaveTextContent("It returns a Vec<String");
  });
});

describe("blocks", () => {
  it("shows a page written without a fence in a frame, and its source until it is whole", () => {
    const page = "<!doctype html>\n<html><body>Hi</body>";
    const { container, rerender } = render(<Markdown streaming text={page} />);
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector(".ag-codeblock-lang")).toHaveTextContent("html");
    expect(container.querySelector("pre")).toHaveTextContent("<body>Hi</body>");
    rerender(<Markdown text={`${page}</html>`} />);
    expect(container.querySelector("iframe")).toHaveAttribute("sandbox", "");
    expect(container.querySelector("iframe")?.getAttribute("srcdoc")).toContain("Hi");
  });

  it("draws a rule, a quote with blocks in it, and details that start open", () => {
    const container = draw(
      "one\n\n---\n\n> quoted\n> - item\n\n<details open>\n<summary>**Why**</summary>\n\nBecause\n</details>",
    );
    expect(container.querySelector("hr")).not.toBeNull();
    expect(container.querySelector("blockquote")).toHaveTextContent("quoted");
    expect(container.querySelector("blockquote li")).toHaveTextContent("item");
    const details = container.querySelector("details");
    expect(details).toHaveAttribute("open");
    expect(details?.querySelector("summary strong")).toHaveTextContent("Why");
  });

  it("names details that have no summary, and starts them closed", () => {
    const container = draw("<details>\n\nMore\n</details>");
    expect(container.querySelector("summary")).toHaveTextContent("Details");
    expect(container.querySelector("details")).not.toHaveAttribute("open");
  });

  it("reads on after a comment that ends in the middle of a line", () => {
    expect(parseBlocks("<!-- a\nb --># Title\ntext")).toEqual([
      { type: "h", level: 1, text: "Title" },
      { type: "p", text: "text" },
    ]);
  });

  it("ends a block of HTML that is never closed at the next blank line", () => {
    expect(parseBlocks("<div>open\nstill\n\n# Next")).toEqual([
      { type: "html", text: "<div>open\nstill" },
      { type: "h", level: 1, text: "Next" },
    ]);
    expect(parseBlocks("<hr>\nafter")).toEqual([
      { type: "html", text: "<hr>" },
      { type: "p", text: "after" },
    ]);
  });

  it("aligns a table's columns, and keeps a bar that is escaped or in code in its cell", () => {
    expect(parseBlocks("a | b | c\n:-- | :-: | --:\nx \\| y | `p | q` | z")).toEqual([
      {
        type: "table",
        align: ["left", "center", "right"],
        head: ["a", "b", "c"],
        rows: [["x | y", "`p | q`", "z"]],
      },
    ]);
  });

  it("does not make a table when the rule has another number of columns than the head", () => {
    expect(parseBlocks("a | b\n--- | --- | ---")).toEqual([
      { type: "p", text: "a | b\n--- | --- | ---" },
    ]);
  });

  it("reads lines that end as Windows ends them, and lists indented with tabs", () => {
    expect(parseBlocks("- a\r\n\t- b\r\n")).toEqual([
      {
        type: "list",
        ordered: false,
        start: 1,
        items: [
          {
            checked: null,
            blocks: [
              { type: "p", text: "a" },
              {
                type: "list",
                ordered: false,
                start: 1,
                items: [{ checked: null, blocks: [{ type: "p", text: "b" }] }],
              },
            ],
          },
        ],
      },
    ]);
  });

  it("draws an item that begins with a block under its mark, not as text", () => {
    const container = draw("- # Heading\n- ```\n  code\n  ```");
    const items = container.querySelectorAll("li");
    expect(items[0]?.querySelector("h3")).toHaveTextContent("Heading");
    expect(items[1]?.querySelector("pre")).toHaveTextContent("code");
  });
});
