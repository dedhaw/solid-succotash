import { completionStatus, startCompletion } from "@codemirror/autocomplete";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodeEditor, type CodeEditorProps } from "./CodeEditor";
import type { LineMark } from "./marks";

// jsdom lays nothing out. CodeMirror measures text in an animation frame, which
// may come while a test runs.
beforeEach(() => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] });
});

afterEach(() => {
  vi.useRealTimers();
});

function mount(more: Partial<CodeEditorProps> = {}) {
  const onChange = vi.fn();
  const all = { path: "a.txt", initialValue: "one\ntwo\nthree", onChange, ...more };
  const result = render(<CodeEditor {...all} />);
  const { container } = result;
  const view = EditorView.findFromDOM(container.querySelector(".cm-editor") as HTMLElement);
  if (!view) throw new Error("no editor");
  const again = (next: Partial<CodeEditorProps>) =>
    result.rerender(<CodeEditor {...all} {...next} />);
  /** The numbers of the lines with a change bar, by kind. */
  const bars = (kind: LineMark) =>
    [...container.querySelectorAll(`.cm-lineNumbers .ed-mark-${kind}`)].map(
      (cell) => cell.textContent,
    );
  const content = container.querySelector(".cm-content") as HTMLElement;
  return { container, view, onChange, again, bars, content };
}

describe("CodeEditor changes", () => {
  it("reports what the user types", () => {
    const { view, onChange } = mount();
    act(() => view.dispatch({ changes: { from: 3, insert: "!" } }));
    expect(onChange.mock.calls).toEqual([["one!\ntwo\nthree"]]);
    // Moving the cursor is not a change.
    act(() => view.dispatch({ selection: { anchor: 5 } }));
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("tells the callback it has now, not the one it was mounted with", () => {
    const { view, onChange, again } = mount();
    const latest = vi.fn();
    again({ onChange: latest });
    act(() => view.dispatch({ changes: { from: 0, insert: "x" } }));
    expect(latest).toHaveBeenCalledWith("xone\ntwo\nthree");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("marks added and changed lines in the gutter, and moves the marks with the text", () => {
    const marks = new Map<number, LineMark>([
      // The diff may be of a longer version of the file than the one open.
      [40, "a"],
      [3, "a"],
      [2, "m"],
      [0, "a"],
    ]);
    const { view, bars, again } = mount({ marks });
    expect(bars("m")).toEqual(["2"]);
    expect(bars("a")).toEqual(["3"]);

    act(() => view.dispatch({ changes: { from: 0, insert: "zero\n" } }));
    expect(bars("m")).toEqual(["3"]);
    expect(bars("a")).toEqual(["4"]);

    // Committed: nothing differs any more.
    again({ marks: null });
    expect([...bars("m"), ...bars("a")]).toEqual([]);
  });

  it("lets the wash on lines written by something else fade", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { container, again } = mount({ value: "one\ntwo\nthree", revision: 1 });
    again({ value: "one\nTWO\nthree", revision: 2 });
    expect(container.querySelector(".ed-flash")?.textContent).toBe("TWO");
    act(() => vi.advanceTimersByTime(2000));
    expect(container.querySelector(".ed-flash")).toBeNull();
    expect(container.querySelector(".cm-content")?.textContent).toBe("oneTWOthree");
  });

  it("takes the keyboard when its tab comes to the front, unless someone is typing", () => {
    const field = document.createElement("input");
    document.body.append(field);
    try {
      field.focus();
      const { content, again } = mount({ visible: false, takeFocus: true });
      again({ visible: true, takeFocus: true });
      expect(field).toHaveFocus();

      field.blur();
      again({ visible: false, takeFocus: true });
      expect(content).not.toHaveFocus();
      again({ visible: true, takeFocus: true });
      expect(content).toHaveFocus();
    } finally {
      field.remove();
    }
  });
});

describe("CodeEditor and the Tab key", () => {
  const tab = (view: EditorView) =>
    act(() => {
      runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Tab", keyCode: 9 }), "editor");
    });

  it("takes the completion that is offered", async () => {
    const { view } = mount({ path: "a.js", initialValue: "const alphabet = 1;\nalp" });
    act(() => view.dispatch({ selection: { anchor: view.state.doc.length } }));
    act(() => {
      startCompletion(view);
    });
    await vi.waitFor(() => expect(completionStatus(view.state)).toBe("active"));
    // The list does not take a key in its first moments, so that one typed
    // just before it showed is not taken for a choice.
    // What Tab will write is shown ahead of the cursor, and is not text yet.
    expect(view.dom.querySelector(".cm-ghost")?.textContent).toBe("habet");
    expect(view.state.doc.toString()).toBe("const alphabet = 1;\nalp");
    await new Promise((resolve) => setTimeout(resolve, 120));
    tab(view);
    expect(view.dom.querySelector(".cm-ghost")).toBeNull();
    expect(view.state.doc.toString()).toBe("const alphabet = 1;\nalphabet");
  });

  it("indents when nothing is offered", () => {
    const { view } = mount({ path: "a.js", initialValue: "one" });
    tab(view);
    expect(view.state.doc.toString()).toBe("  one");
  });
});
