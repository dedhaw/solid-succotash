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
});
