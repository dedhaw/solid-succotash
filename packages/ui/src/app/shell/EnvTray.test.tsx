import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLayer } from "../commands";
import { resetWorkspace, useWorkspace } from "../workspace/store";
import { ENV_MENU_BUTTON, EnvTray } from "./EnvTray";
import { FakeResizeObserver } from "./testing";

// Stand-in pages: the tray's own behaviour does not depend on what they show.
vi.mock("../../features/environment", () => ({
  useEnvFeed: () => {},
  trayTabs: ["Files", "Agents", "Changes"].map((label) => ({
    id: label.toLowerCase(),
    label,
    Body: ({ active }: { active: boolean }) => (
      <button type="button" data-active={active}>{`${label} page`}</button>
    ),
  })),
}));

const store = () => useWorkspace.getState();
const tab = (name: string) => screen.getByRole("tab", { name });
const panel = () => document.querySelector<HTMLElement>(".env-panel") as HTMLElement;

beforeEach(() => {
  resetWorkspace();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the tray's tabs", () => {
  it("step with the arrow keys, round and round, and take the focus along", async () => {
    render(<EnvTray shown />);
    tab("Files").focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(tab("Agents")).toHaveFocus();
    expect(tab("Agents")).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
    expect(tab("Changes")).toHaveFocus();
    expect(store().trayTab).toBe("changes");
    await userEvent.keyboard("{ArrowRight}");
    expect(tab("Files")).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}x");
    expect(store().trayTab).toBe("files");
  });

  it("show the first page for a remembered tab that no longer exists", () => {
    act(() => store().setTrayTab("notes"));
    render(<EnvTray shown />);
    expect(tab("Files")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "Files page" })).toHaveAttribute(
      "data-active",
      "true",
    );
  });

  it("keep the mark under the selected tab when a tab changes width", () => {
    FakeResizeObserver.reset();
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    let width = 40;
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(() => width);
    const { unmount } = render(<EnvTray shown />);
    const mark = document.querySelector<HTMLElement>(".env-ind");
    expect(mark?.style.width).toBe("40px");
    // The webfont arrived.
    width = 52;
    const files = tab("Files");
    act(() => FakeResizeObserver.resize(files));
    expect(mark?.style.width).toBe("52px");
    unmount();
    expect(FakeResizeObserver.watches(files)).toBe(false);
  });
});

describe("the tray's height", () => {
  const heights: Record<string, number> = { files: 300, agents: 120, changes: 220 };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (!this.classList.contains("env-panel")) return 0;
      const page = this.querySelector<HTMLElement>(".env-page.is-on")?.dataset.page ?? "";
      return heights[page] ?? 0;
    });
  });

  it("goes to the new page's, then is left to the page again", () => {
    render(<EnvTray shown />);
    expect(panel().style.height).toBe("");
    fireEvent.click(tab("Agents"));
    expect(panel()).toHaveClass("is-sizing");
    expect(panel().style.height).toBe("120px");
    act(() => vi.advanceTimersByTime(1000));
    // Held on to, it would cut off a page that grows.
    expect(panel()).not.toHaveClass("is-sizing");
    expect(panel().style.height).toBe("");
  });

  it("a second change on the way there is not cut short by the first", () => {
    render(<EnvTray shown />);
    fireEvent.click(tab("Agents"));
    act(() => vi.advanceTimersByTime(300));
    fireEvent.click(tab("Changes"));
    act(() => vi.advanceTimersByTime(300));
    expect(panel()).toHaveClass("is-sizing");
    expect(panel().style.height).toBe("220px");
    act(() => vi.advanceTimersByTime(300));
    expect(panel()).not.toHaveClass("is-sizing");
  });

  it("changes at once for someone who asked for less motion", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({ matches: query.includes("reduced-motion") })),
    );
    render(<EnvTray shown />);
    fireEvent.click(tab("Agents"));
    expect(panel()).not.toHaveClass("is-sizing");
    expect(panel().style.height).toBe("");
  });
});

/** The tray under the button that drops it down. */
function Bar() {
  const [shown, setShown] = useState(false);
  return (
    <>
      <button type="button" id={ENV_MENU_BUTTON} onClick={() => setShown(true)}>
        Environment
      </button>
      <EnvTray shown={shown} menu onToggle={() => setShown(false)} />
      <CommandLayer />
    </>
  );
}

describe("the tray as a menu over split panes", () => {
  function setup(extra?: React.ReactNode, shown = true) {
    const toggle = vi.fn();
    render(
      <>
        <CommandLayer />
        <button type="button" id={ENV_MENU_BUTTON}>
          Environment
        </button>
        <textarea aria-label="terminal" />
        {extra}
        <EnvTray shown={shown} menu onToggle={toggle} />
      </>,
    );
    return toggle;
  }

  it("takes the keyboard when it drops down, and gives it back on Escape", async () => {
    render(<Bar />);
    const button = screen.getByRole("button", { name: "Environment" });
    await userEvent.click(button);
    expect(screen.getByRole("complementary", { name: "Environment" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(button).toHaveFocus();
  });

  it("leaves the keyboard with whoever is typing elsewhere", async () => {
    const toggle = setup();
    screen.getByLabelText("terminal").focus();
    await userEvent.keyboard("{Escape}");
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("terminal")).toHaveFocus();
  });

  it("stays when Escape is for something open over it, or was already used", () => {
    const toggle = setup(<div role="menu">Discard changes</div>);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(toggle).not.toHaveBeenCalled();
    // Closing, it is still drawn for a moment but no longer takes keys.
    screen.getByRole("menu").setAttribute("inert", "");
    const used = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    used.preventDefault();
    window.dispatchEvent(used);
    fireEvent.keyDown(window, { key: "Enter" });
    expect(toggle).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it("closes on a press outside, not on one in itself or on what it put over the window", () => {
    const toggle = setup(<div role="menu">Discard changes</div>);
    fireEvent.pointerDown(screen.getByRole("button", { name: "Files page" }));
    fireEvent.pointerDown(screen.getByRole("menu"));
    // The button closes it itself: closing here too would open it again.
    fireEvent.pointerDown(screen.getByRole("button", { name: "Environment" }));
    expect(toggle).not.toHaveBeenCalled();
    fireEvent.pointerDown(screen.getByLabelText("terminal"));
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it("closed, answers neither", () => {
    const toggle = setup(undefined, false);
    fireEvent.pointerDown(screen.getByLabelText("terminal"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(toggle).not.toHaveBeenCalled();
  });
});
