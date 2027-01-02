import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCovers } from "../covers";
import { type Command, CommandLayer, useCommands } from "./index";
import { findKeyHints, HOLD_MS } from "./KeyHints";

/** jsdom lays nothing out: every element is given a box on screen. */
function giveBoxes(): void {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ left: 200, top: 100, right: 230, bottom: 130, width: 30, height: 30 }) as DOMRect,
  );
}

function Controls({ commands }: { commands: Command[] }) {
  useCommands(commands);
  return (
    <>
      <button type="button" data-command="test.sidebar">
        Sidebar
      </button>
      <button type="button" data-command="test.off">
        Off
      </button>
      <button type="button" data-command="test.noKeys">
        No keys
      </button>
      <button type="button" data-command="test.other test.close">
        Close
      </button>
      <div inert>
        <button type="button" data-command="test.sidebar">
          Behind
        </button>
      </div>
      <input aria-label="Field" />
    </>
  );
}

const run = () => {};
const commands: Command[] = [
  { id: "test.sidebar", title: "Sidebar", group: "Test", shortcut: "Mod+B", run },
  { id: "test.off", title: "Off", group: "Test", shortcut: "Mod+D", enabled: false, run },
  { id: "test.noKeys", title: "No keys", group: "Test", run },
  { id: "test.close", title: "Close", group: "Test", shortcut: ["Mod+W", "Mod+F4"], run },
];

function hold(key = "Meta"): void {
  fireEvent.keyDown(window, { key, metaKey: key === "Meta" });
  act(() => {
    vi.advanceTimersByTime(HOLD_MS);
  });
}

const shown = () =>
  Array.from(document.querySelectorAll(".key-hint")).map(
    (hint) => `${hint.getAttribute("data-command-hint")} ${hint.textContent}`,
  );

describe("the keys shown while Mod is held", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    giveBoxes();
    render(
      <>
        <Controls commands={commands} />
        <CommandLayer />
      </>,
    );
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    useCovers.setState({ covers: [], closed: null });
  });

  it("marks the controls whose command is on and has keys, with the first of them", () => {
    hold();
    expect(shown()).toEqual(["test.sidebar ⌘B", "test.close ⌘W"]);
  });

  it("shows nothing for a quick press, as in Mod+C", () => {
    fireEvent.keyDown(window, { key: "Meta", metaKey: true });
    act(() => {
      vi.advanceTimersByTime(HOLD_MS - 50);
    });
    fireEvent.keyDown(window, { key: "c", metaKey: true });
    act(() => {
      vi.advanceTimersByTime(HOLD_MS);
    });
    expect(shown()).toEqual([]);
  });

  it("goes when Mod is let go", () => {
    hold();
    fireEvent.keyUp(window, { key: "Meta" });
    expect(shown()).toEqual([]);
  });

  it("goes on another key, on a press of the mouse and when the window loses the keyboard", () => {
    for (const end of [
      () => fireEvent.keyDown(window, { key: "b", metaKey: true }),
      () => fireEvent.pointerDown(window),
      () => fireEvent.blur(window),
    ]) {
      hold();
      expect(shown()).not.toEqual([]);
      end();
      expect(shown()).toEqual([]);
      fireEvent.keyUp(window, { key: "Meta" });
    }
  });

  it("stays while Shift or Alt is added", () => {
    hold();
    fireEvent.keyDown(window, { key: "Shift", metaKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: "Alt", metaKey: true, altKey: true });
    expect(shown()).not.toEqual([]);
  });

  it("is started by Command on a Mac, not by Control", () => {
    hold("Control");
    expect(shown()).toEqual([]);
  });

  it("is started while a field has the focus", () => {
    screen.getByLabelText("Field").focus();
    fireEvent.keyDown(screen.getByLabelText("Field"), { key: "Meta", metaKey: true });
    act(() => {
      vi.advanceTimersByTime(HOLD_MS);
    });
    expect(shown()).not.toEqual([]);
  });

  it("marks nothing a cover keeps the keys from", () => {
    useCovers.setState({
      covers: [{ id: 1, kind: "settings", element: null, before: null }],
      closed: null,
    });
    expect(findKeyHints()).toEqual([]);
  });

  it("leaves out a control that is not drawn, or has something over it", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) as DOMRect,
    );
    expect(findKeyHints()).toEqual([]);
    giveBoxes();
    const over = document.createElement("div");
    document.body.append(over);
    document.elementFromPoint = () => over;
    expect(findKeyHints()).toEqual([]);
    Reflect.deleteProperty(document, "elementFromPoint");
    over.remove();
    expect(findKeyHints().length).toBe(2);
  });

  it("puts the keys at the end of a wide control, and keeps them inside the window", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => ({ left: 8, top: 100, right: 248, bottom: 130, width: 240, height: 30 }) as DOMRect,
    );
    expect(findKeyHints()[0]).toMatchObject({ place: "end", align: "end" });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => ({ left: 4, top: 100, right: 34, bottom: 130, width: 30, height: 30 }) as DOMRect,
    );
    expect(findKeyHints()[0]).toMatchObject({ place: "below", align: "start" });
    const low = window.innerHeight - 4;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () =>
        ({ left: 200, top: low - 30, right: 230, bottom: low, width: 30, height: 30 }) as DOMRect,
    );
    expect(findKeyHints()[0]).toMatchObject({ place: "above", align: "centre" });
  });
});
