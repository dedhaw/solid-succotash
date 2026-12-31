import { act, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetWorkspace, useWorkspace } from "../workspace/store";
import { FakeResizeObserver } from "./testing";
import { useUnderTray } from "./useUnderTray";

const store = () => useWorkspace.getState();

/** Where things are drawn: the tray on the right, the text bar at the window's bottom. */
const boxes = {
  tray: { left: 700, top: 50, right: 960, bottom: 300 },
  bar: { left: 100, top: 500, right: 900, bottom: 580 },
};

/** The tray, and a view whose text bar asks whether the tray is over it. */
function Window({ tray = true }: { tray?: boolean }) {
  const bar = useRef<HTMLDivElement>(null);
  const under = useUnderTray(bar);
  return (
    <>
      {tray ? (
        <div id="tray">
          <aside className="env-tray" data-testid="tray" />
        </div>
      ) : null}
      <div ref={bar} data-testid="bar">
        {under ? "under" : "clear"}
      </div>
    </>
  );
}

const bar = () => screen.getByTestId("bar");
const resize = (name: "tray" | "bar") =>
  act(() => FakeResizeObserver.resize(screen.getByTestId(name)));

beforeEach(() => {
  FakeResizeObserver.reset();
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  boxes.tray = { left: 700, top: 50, right: 960, bottom: 300 };
  boxes.bar = { left: 100, top: 500, right: 900, bottom: 580 };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    // The region is where the tray is; the card may be on its way there.
    const box = this.id === "tray" ? boxes.tray : boxes.bar;
    return { ...box, height: box.bottom - box.top, width: box.right - box.left } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
    () => boxes.tray.bottom - boxes.tray.top,
  );
  resetWorkspace();
  // A lone agent pane with a repository open: the tray is over it.
  useWorkspace.setState({ repo: { id: "r1", name: "app", path: "/code/app" } });
});

describe("a view under the Environment tray", () => {
  it("makes room once the tray has grown down to it, and takes it back", () => {
    render(<Window />);
    expect(bar()).toHaveTextContent("clear");
    boxes.tray.bottom = 495;
    resize("tray");
    // Not touching yet, but closer than the gap kept between them.
    expect(bar()).toHaveTextContent("under");
    boxes.tray.bottom = 400;
    resize("tray");
    expect(bar()).toHaveTextContent("clear");
  });

  it("measures again when the view or the window changes size", () => {
    render(<Window />);
    boxes.bar.top = 250;
    resize("bar");
    expect(bar()).toHaveTextContent("under");
    // The window got wider: the tray is beside the bar now.
    boxes.tray.left = 1000;
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(bar()).toHaveTextContent("clear");
  });

  it("keeps its answer while its tab is hidden", () => {
    boxes.tray.bottom = 560;
    render(<Window />);
    expect(bar()).toHaveTextContent("under");
    boxes.bar = { left: 0, top: 0, right: 0, bottom: 0 };
    boxes.tray.bottom = 0;
    boxes.tray.top = -10;
    resize("bar");
    expect(bar()).toHaveTextContent("under");
  });

  it("needs no room for a tray that is not drawn, pushed away, or a menu over split panes", () => {
    boxes.tray.bottom = 560;
    render(<Window />);
    expect(bar()).toHaveTextContent("under");
    // The narrow layout takes the tray off the screen.
    const shown = { ...boxes.tray };
    boxes.tray = { left: 0, top: 0, right: 0, bottom: 0 };
    resize("tray");
    expect(bar()).toHaveTextContent("clear");
    boxes.tray = shown;
    resize("tray");
    expect(bar()).toHaveTextContent("under");

    act(() => store().setTrayOpen(false));
    expect(bar()).toHaveTextContent("clear");
    act(() => store().setTrayOpen(true));
    expect(bar()).toHaveTextContent("under");
    act(() => {
      store().setLayout("cols2");
      store().setTrayMenuOpen(true);
    });
    expect(bar()).toHaveTextContent("clear");
  });

  it("is clear where there is no tray at all", () => {
    render(<Window tray={false} />);
    expect(bar()).toHaveTextContent("clear");
  });

  it("stops watching when the view goes", () => {
    const { unmount } = render(<Window />);
    const tray = screen.getByTestId("tray");
    expect(FakeResizeObserver.watches(tray)).toBe(true);
    unmount();
    expect(FakeResizeObserver.watches(tray)).toBe(false);
  });
});
