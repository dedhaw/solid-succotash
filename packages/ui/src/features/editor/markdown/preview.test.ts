import { undo } from "@codemirror/commands";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openFile, openFileAt } from "../open";
import { openMarkdown, patchDom } from "./markdown.testing";

vi.mock("../open", async (original) => ({
  ...(await original<typeof import("../open")>()),
  openFile: vi.fn(),
  openFileAt: vi.fn(),
}));

beforeEach(patchDom);

/** Everything the view draws in its own way, spaced as nobody would by default. */
const EVERYTHING = `---
title:   x
---
Setext *title*
===

##   Closed ##

*  star
+ plus
    1) one

       more
  - [X] done
- [ ]  todo

> quote
>> deeper
lazy

***

\`\`\`js  title
let a = "|";
\`\`\`

    indented

| a|b |
|-|:-:|
| 1 |

![pic](p.png "t") and ![](q.png) and \\* <b>raw</b> [ref][r] <https://x.y>

<div onclick="alert(1)"><script>window.hacked = true</script></div>

<!-- note -->

[r]: https://x.y  "T"
\t
no newline at the end  `;

describe("the rendered view", () => {
  it("never changes the text of a file by showing it", () => {
    const { doc, onChange, select } = openMarkdown(EVERYTHING);
    expect(doc()).toBe(EVERYTHING);
    // Nor by going through it.
    for (let at = 0; at <= EVERYTHING.length; at += 7) select(at);
    expect(doc()).toBe(EVERYTHING);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("draws the blocks without their marks", () => {
    const { lines, container } = openMarkdown(EVERYTHING);
    expect(container.querySelector(".md-h1")).toHaveTextContent("Setext title");
    expect(container.querySelectorAll(".md-rule")).toHaveLength(1);
    expect(lines()).toContain("• star");
    expect(lines()).toContain("•plus");
    expect(container.querySelectorAll(".md-quote")).toHaveLength(3);
    expect(lines()).toContain("deeper");
    expect(container.querySelector(".md-code-first")).toHaveTextContent("js title");
    expect([...container.querySelectorAll(".md-image")].map((chip) => chip.textContent)).toEqual([
      "pic",
      "Image",
    ]);
  });

  it("shows HTML as text and loads no picture", () => {
    const html = '<div onclick="alert(1)"><script>window.hacked = true</script></div>';
    const inline = "a <b>raw</b> <img src=x onerror=alert(1)>";
    const { container, lines } = openMarkdown(
      `${html}\n\n${inline} ![pic](https://track.er/p.png)`,
    );
    expect(
      container.querySelector(
        ".cm-content :is(script, img:not(.cm-widgetBuffer), b, iframe, a, [onclick])",
      ),
    ).toBeNull();
    expect(lines()).toEqual([html, "", `${inline} pic`]);
    expect(window).not.toHaveProperty("hacked");
  });

  it("numbers and nests lists as they are written", () => {
    const { container } = openMarkdown("- a\n  - b\n    - c\n      - d\n\n3. x\n");
    const bullets = [...container.querySelectorAll(".md-bullet")].map((mark) => mark.textContent);
    expect(bullets).toEqual(["•", "◦", "▪", "•", "3."]);
    const depths = [...container.querySelectorAll<HTMLElement>(".md-item")].map((line) =>
      line.style.getPropertyValue("--md-depth"),
    );
    expect(depths).toEqual(["1", "2", "3", "4", "1"]);
  });
});

describe("marks at the caret", () => {
  const TEXT = "one **two** three\n\n# Head\n";

  it("shows the marks the caret is in, and hides them after", async () => {
    const { select, lines, view } = openMarkdown(TEXT);
    expect(lines()[0]).toBe("one two three");
    select(TEXT.indexOf("two") + 1);
    expect(lines()[0]).toBe("one **two** three");
    select(0);
    expect(lines()[0]).toBe("one two three");
    select(TEXT.indexOf("two"));
    act(() => view.contentDOM.blur());
    await waitFor(() => expect(lines()[0]).toBe("one two three"));
  });

  it("keeps a heading's marks hidden with the caret in it", () => {
    const { select, lines } = openMarkdown(TEXT);
    select(TEXT.indexOf("Head") + 2);
    expect(lines()).toContain("Head");
  });

  it("shows a mark that has no text yet", () => {
    const { lines, container } = openMarkdown("#\n\n-\n");
    expect(lines()).toEqual(["#", "", "-", ""]);
    expect(container.querySelector(".md-bullet")).toBeNull();
  });
});

describe("boxes", () => {
  it("ticks and unticks its own box and nothing else", () => {
    const text = "* [X]  done [ ]\n  * [ ] sub\n> - [ ] quoted\n";
    const { container, doc, view } = openMarkdown(text);
    const boxes = () => [...container.querySelectorAll<HTMLInputElement>(".md-check")];
    expect(boxes().map((box) => box.checked)).toEqual([true, false, false]);
    fireEvent.click(boxes()[2] as HTMLElement);
    expect(doc()).toBe(text.replace("[ ] quoted", "[x] quoted"));
    fireEvent.click(boxes()[0] as HTMLElement);
    expect(doc()).toBe(text.replace("[ ] quoted", "[x] quoted").replace("[X]", "[ ]"));
    act(() => void undo(view));
    act(() => void undo(view));
    expect(doc()).toBe(text);
  });
});

describe("keys", () => {
  const press = (marked: string, key: string, more: object = {}) => {
    const { view, select, doc } = openMarkdown(marked.replace("^", ""));
    select(marked.indexOf("^"));
    fireEvent.keyDown(view.contentDOM, { key, ...more });
    return doc();
  };

  it("goes on with a list on Enter, and nests with Tab", () => {
    expect(press("- a\n  1. b^", "Enter")).toBe("- a\n  1. b\n  2. ");
    expect(press("- a\n- b^", "Tab")).toBe("- a\n  - b");
    expect(press("- a\n  - b^", "Tab", { shiftKey: true })).toBe("- a\n- b");
  });
  it("takes a hidden mark off with Backspace", () => {
    expect(press("## ^a", "Backspace")).toBe("a");
  });
  it("marks a word with the usual keys", () => {
    expect(press("wo^rd", "b", { ctrlKey: true, keyCode: 66 })).toBe("**word**");
    expect(press("wo^rd", "i", { ctrlKey: true, keyCode: 73 })).toBe("*word*");
    expect(press("wo^rd", "e", { ctrlKey: true, keyCode: 69 })).toBe("`word`");
    expect(press("wo^rd", "X", { ctrlKey: true, shiftKey: true, keyCode: 88 })).toBe("~~word~~");
  });
});

describe("opening links", () => {
  const opened = vi.fn();
  beforeEach(() => {
    vi.mocked(openFile).mockClear();
    vi.mocked(openFileAt).mockClear();
    opened.mockClear();
    const listen = (event: Event) => opened((event as CustomEvent).detail);
    window.addEventListener("workspace:open-url", listen);
    return () => window.removeEventListener("workspace:open-url", listen);
  });

  /** Presses on the link that shows `text`. True when the editor left the press to others. */
  const click = (container: HTMLElement, text: string, more: object = { ctrlKey: true }) => {
    const link = [...container.querySelectorAll("[data-url]")].find(
      (element) => element.textContent === text,
    );
    if (!link) throw new Error(`no link ${text}`);
    let free = true;
    act(() => {
      free = fireEvent.mouseDown(link, { button: 0, ...more });
    });
    return free;
  };
  const nothingOpened = () => {
    expect(opened).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    expect(openFileAt).not.toHaveBeenCalled();
  };

  it("opens web pages and files where they belong", () => {
    const { container, onChange } = openMarkdown(
      "[web](https://x.y/z) <https://b.c> [near](b.md#top) [far](/etc/x.md)\n",
    );
    click(container, "web");
    click(container, "https://b.c");
    expect(opened.mock.calls).toEqual([[{ url: "https://x.y/z" }], [{ url: "https://b.c" }]]);
    click(container, "near");
    expect(openFile).toHaveBeenCalledExactlyOnceWith("/r", "docs/b.md");
    click(container, "far");
    expect(openFileAt).toHaveBeenCalledExactlyOnceWith("/etc/x.md");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("goes to a heading of the same file", () => {
    const text = "[go](#set-up--run) [no](#nowhere)\n\n# Other\n\n## Set up & run ##\n";
    const { container, view } = openMarkdown(text);
    click(container, "no");
    expect(view.state.selection.main.head).toBe(0);
    click(container, "go");
    expect(view.state.selection.main.head).toBe(text.indexOf("## Set"));
    nothingOpened();
  });

  it("does not open a script or data address, in the text or in a table", () => {
    const { container } = openMarkdown(
      "[js](javascript:alert(1)) [data](data:text/html,x) [vb](vbscript:x)\n\n" +
        "| [cell](javascript:alert(1)) | [cell2](data:text/html,x) |\n| - | - |\n",
    );
    for (const text of ["js", "data", "vb", "cell", "cell2"]) click(container, text);
    nothingOpened();
    expect(container.querySelector("a[href]")).toBeNull();
  });

  it("opens a link in a table's cell, but only with the key held", () => {
    const { container } = openMarkdown("| [a](https://x.y) |\n| - |\n");
    expect(click(container, "a", {})).toBe(true);
    expect(click(container, "a", { button: 2, ctrlKey: true })).toBe(true);
    nothingOpened();
    expect(click(container, "a")).toBe(false);
    expect(opened).toHaveBeenCalledExactlyOnceWith({ url: "https://x.y" });
  });
});
