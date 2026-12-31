import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openMarkdown, patchDom } from "./markdown.testing";

beforeEach(patchDom);

const button = (name: string) => screen.getByRole("button", { name });
const press = (name: string) => userEvent.click(button(name));
const address = () => screen.getByLabelText<HTMLInputElement>("Link address");

describe("the formatting bar", () => {
  it.each([
    ["Italic", "*word*\n"],
    ["Strikethrough", "~~word~~\n"],
    ["Code", "`word`\n"],
    ["Bulleted list", "- word\n"],
    ["Numbered list", "1. word\n"],
    ["Checklist", "- [ ] word\n"],
    ["Quote", "> word\n"],
    ["Code block", "```\nword\n```\n"],
  ])("%s is put on, shown as on, and taken off again", async (name, text) => {
    const { doc, view } = openMarkdown("word\n");
    expect(button(name)).toHaveAttribute("aria-pressed", "false");
    await press(name);
    expect(doc()).toBe(text);
    expect(document.activeElement).toBe(view.contentDOM);
    await waitFor(() => expect(button(name)).toHaveAttribute("aria-pressed", "true"));
    await press(name);
    expect(doc()).toBe("word\n");
  });

  it("undoes and redoes one step at a time", async () => {
    const { doc } = openMarkdown("word\n");
    expect(button("Undo")).toBeDisabled();
    expect(button("Redo")).toBeDisabled();
    await press("Bold");
    await press("Quote");
    await press("Undo");
    expect(doc()).toBe("**word**\n");
    await press("Undo");
    expect(doc()).toBe("word\n");
    expect(button("Undo")).toBeDisabled();
    await press("Redo");
    expect(doc()).toBe("**word**\n");
  });

  it("puts in a divider and a table that can be typed in", async () => {
    const { doc, container, settle } = openMarkdown("word\n\nend\n");
    await press("Insert divider");
    expect(doc()).toBe("word\n\n---\n\nend\n");
    await press("Undo");
    await press("Insert table");
    expect(doc()).toBe("word\n\n| Column 1 | Column 2 |\n| --- | --- |\n|  |  |\n\nend\n");
    settle();
    expect(container.querySelectorAll(".md-cell")).toHaveLength(4);
  });

  it("formats the cell with the keyboard instead of the text", async () => {
    const { doc, enterCell } = openMarkdown("word\n\n| a | b |\n| - | - |\n");
    await enterCell(0, 1);
    await press("Bold");
    expect(doc()).toBe("word\n\n| a | **b** |\n| - | - |\n");
  });

  it("does not take the keyboard from the text when it is pressed", () => {
    openMarkdown("word\n");
    expect(fireEvent.mouseDown(button("Bold"))).toBe(false);
    // The list of styles must open.
    expect(fireEvent.mouseDown(screen.getByLabelText("Text style"))).toBe(true);
  });
});

describe("the link form", () => {
  const TEXT = 'see [this](b.md "T") now\n';

  it("shows the link's address and changes only that", async () => {
    const { select, doc } = openMarkdown(TEXT);
    select(TEXT.indexOf("this") + 1);
    await press("Link");
    expect(address()).toHaveValue("b.md");
    await userEvent.clear(address());
    await userEvent.type(address(), "c.md");
    await press("Apply");
    expect(doc()).toBe('see [this](c.md "T") now\n');
    expect(screen.queryByLabelText("Link address")).toBeNull();
  });

  it("takes the link off, from its button or with an empty address", async () => {
    const { select, doc } = openMarkdown(TEXT);
    select(TEXT.indexOf("this") + 1);
    await press("Link");
    await press("Remove link");
    expect(doc()).toBe("see this now\n");
    await press("Undo");
    select(TEXT.indexOf("this") + 1);
    await press("Link");
    await userEvent.clear(address());
    await press("Remove link");
    expect(doc()).toBe("see this now\n");
  });

  it("changes nothing when it is left with Escape or the button", async () => {
    const { doc, view } = openMarkdown(TEXT);
    await press("Link");
    await userEvent.type(address(), "x{Escape}");
    expect(screen.queryByLabelText("Link address")).toBeNull();
    expect(document.activeElement).toBe(view.contentDOM);
    await press("Link");
    await press("Link");
    expect(screen.queryByLabelText("Link address")).toBeNull();
    expect(doc()).toBe(TEXT);
  });
});

describe("rendered or source", () => {
  it("shows every character in the source, and goes back without a change", async () => {
    const text = "# A\n\n| **a** |\n|-|\n";
    const { lines, container, onChange, settle } = openMarkdown(text);
    await press("Source");
    expect(lines().join("\n")).toBe(text);
    await press("Rendered");
    settle();
    expect(container.querySelector("th strong")).toHaveTextContent("a");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("opens the next file the way the last one was left", async () => {
    localStorage.setItem("editor.markdownMode", "source");
    const { lines } = openMarkdown("# A\n");
    expect(lines()).toEqual(["# A", ""]);
  });

  it("works without storage", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const { lines } = openMarkdown("# A\n");
    expect(lines()[0]).toBe("A");
    await act(() => press("Source"));
    expect(lines()[0]).toBe("# A");
  });
});
