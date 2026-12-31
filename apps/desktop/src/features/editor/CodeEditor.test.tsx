import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CodeEditor } from "./CodeEditor";

describe("CodeEditor", () => {
  it("mounts CodeMirror with the text, a label and the language for the path", () => {
    const { container, unmount } = render(
      <CodeEditor path="src/main.rs" initialValue={"fn main() {}\n"} onChange={vi.fn()} />,
    );
    const content = container.querySelector(".cm-content");
    expect(content).not.toBeNull();
    expect(content).toHaveAttribute("aria-label", "Contents of src/main.rs");
    expect(content).toHaveAttribute("data-language", "rust");
    expect(content?.textContent).toContain("fn main() {}");
    unmount();
    expect(container.querySelector(".cm-editor")).toBeNull();
  });

  it("follows a language given by name, whatever the path says", () => {
    const { container, rerender } = render(
      <CodeEditor path="Untitled" language={null} initialValue="" onChange={vi.fn()} />,
    );
    const content = container.querySelector(".cm-content");
    expect(content).not.toHaveAttribute("data-language");
    rerender(<CodeEditor path="Untitled" language="py" initialValue="" onChange={vi.fn()} />);
    expect(content).toHaveAttribute("data-language", "python");
    rerender(<CodeEditor path="Untitled" language="json" initialValue="" onChange={vi.fn()} />);
    expect(content).toHaveAttribute("data-language", "json");
    rerender(<CodeEditor path="Untitled" language={null} initialValue="" onChange={vi.fn()} />);
    expect(content).not.toHaveAttribute("data-language");
  });

  it("takes new text in place when the revision changes, and flashes what changed", () => {
    const onChange = vi.fn();
    const before = "one\ntwo\nthree\n";
    const after = "one\nTWO\nand a half\nthree\n";
    const { container, rerender } = render(
      <CodeEditor
        path="a.txt"
        initialValue={before}
        value={before}
        revision={1}
        onChange={onChange}
      />,
    );
    const editor = container.querySelector(".cm-editor");
    rerender(
      <CodeEditor
        path="a.txt"
        initialValue={before}
        value={after}
        revision={2}
        onChange={onChange}
      />,
    );
    // The same editor, not a new one: scroll, selection and undo history stay.
    expect(container.querySelector(".cm-editor")).toBe(editor);
    const lines = [...container.querySelectorAll(".cm-line")];
    expect(lines.map((line) => line.textContent)).toEqual([
      "one",
      "TWO",
      "and a half",
      "three",
      "",
    ]);
    expect(lines.map((line) => line.classList.contains("ed-flash"))).toEqual([
      false,
      true,
      true,
      false,
      false,
    ]);
    // Text from the disk is not an edit by the user.
    expect(onChange).not.toHaveBeenCalled();
  });

  it("opens CodeMirror's own find bar on Mod+F", () => {
    const { container } = render(
      <CodeEditor path="a.txt" initialValue={"one\ntwo\n"} onChange={vi.fn()} />,
    );
    const content = container.querySelector(".cm-content");
    expect(container.querySelector(".cm-search")).toBeNull();
    // CodeMirror reads Mod as Control here: the test browser is not a Mac.
    content?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true }),
    );
    expect(container.querySelector(".cm-search input[name=search]")).not.toBeNull();
  });
});
