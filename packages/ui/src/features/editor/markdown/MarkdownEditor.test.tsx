import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isMarkdown, MarkdownEditor } from "./MarkdownEditor";

const TEXT = `---
title: x
---

# Title

Some **bold** and [a link](docs/b.md).

- [ ] todo
- [x] done

| A | B |
| --- | --- |
| **1** | 2 |
`;

function show(text = TEXT) {
  const onChange = vi.fn();
  const { container } = render(
    <MarkdownEditor root="/r" path="a.md" initialValue={text} onChange={onChange} />,
  );
  const lines = () => [...container.querySelectorAll(".cm-line")].map((line) => line.textContent);
  return { container, onChange, lines };
}

beforeEach(() => {
  localStorage.clear();
  // jsdom has no layout; CodeMirror asks for it once the editor has the focus.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

describe("MarkdownEditor", () => {
  it("opens rendered, without marks, and changes nothing", async () => {
    const { container, onChange, lines } = show();
    // On a busy machine the first parse runs out of time and ends in the background.
    await waitFor(() => expect(container.querySelector("td strong")).toBeInTheDocument());
    expect(lines()).toContain("Title");
    expect(lines()).toContain("Some bold and a link.");
    expect(container.querySelector(".md-h1")).toHaveTextContent("Title");
    expect(container.querySelector(".md-strong")).toHaveTextContent("bold");
    expect(container.querySelectorAll(".md-front")).toHaveLength(3);
    expect(container.querySelector("td strong")).toHaveTextContent("1");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("ticks a box in the text", async () => {
    const { onChange } = show();
    const [first] = await screen.findAllByRole("checkbox", { name: "Done" });
    fireEvent.click(first as HTMLElement);
    expect(onChange).toHaveBeenLastCalledWith(TEXT.replace("[ ] todo", "[x] todo"));
  });

  it("writes what is typed in a cell to the text", async () => {
    const { container, onChange } = show();
    await waitFor(() => expect(container.querySelector("td strong")).toBeInTheDocument());
    const cell = container.querySelector<HTMLElement>('td [data-column="0"]');
    if (!cell) throw new Error("no cell");
    cell.tabIndex = 0;
    cell.focus();
    expect(cell).toHaveTextContent("**1**");
    cell.textContent = "**12**";
    fireEvent.input(cell);
    expect(onChange).toHaveBeenLastCalledWith(TEXT.replace("**1**", "**12**"));
    expect(container.contains(cell)).toBe(true);
    await userEvent.click(await screen.findByRole("button", { name: "Add row" }));
    expect(onChange.mock.lastCall?.[0]).toContain("| **12** | 2 |\n|  |  |");
  });

  it("formats from the bar", async () => {
    const { onChange } = show("word\n");
    await userEvent.click(screen.getByRole("button", { name: "Bold" }));
    expect(onChange).toHaveBeenLastCalledWith("**word**\n");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Bold" })).toHaveAttribute("aria-pressed", "true"),
    );
    await userEvent.selectOptions(screen.getByLabelText("Text style"), "Heading 2");
    expect(onChange).toHaveBeenLastCalledWith("## **word**\n");
    await userEvent.click(screen.getByRole("button", { name: "Undo" }));
    await userEvent.click(screen.getByRole("button", { name: "Link" }));
    await userEvent.type(screen.getByLabelText("Link address"), "b.md{Enter}");
    expect(onChange.mock.lastCall?.[0]).toContain("](b.md)");
  });

  it("switches to the source and remembers it", async () => {
    const { container, lines } = show();
    const editor = container.querySelector(".cm-editor");
    await userEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(lines()).toContain("# Title");
    expect(container.querySelector(".cm-editor")).toBe(editor);
    expect(screen.queryByRole("button", { name: "Bold" })).toBeNull();
    expect(localStorage.getItem("editor.markdownMode")).toBe("source");
  });
});

it("knows a markdown file by its name", () => {
  expect(["a.md", "docs/B.MARKDOWN", "a.mdx", ".md", "md"].map(isMarkdown)).toEqual([
    true,
    true,
    false,
    false,
    false,
  ]);
});
