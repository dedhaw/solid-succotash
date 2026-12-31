import { act, render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Xterm, type XtermHandle } from "./Xterm";

/**
 * Stand-ins for xterm.js, which cannot lay out or draw in jsdom. They keep the
 * two behaviours this file depends on: a new terminal claims to be 80 x 24
 * before it has been fitted, and it only reports a resize that changes its size.
 */
const fake = vi.hoisted(() => ({
  /** What the fit addon would resize to; undefined while it cannot measure. */
  proposed: { cols: 80, rows: 24 } as { cols: number; rows: number } | undefined,
  /** Size of the container, as the browser would report it. Zero when hidden. */
  width: 0,
  height: 0,
  /** Tells the component that its container changed size. */
  observers: [] as (() => void)[],
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/xterm", () => {
  type Listener = (size: { cols: number; rows: number }) => void;
  const subscription = { dispose: () => {} };
  class Terminal {
    cols = 80;
    rows = 24;
    options = {};
    private listeners: Listener[] = [];
    loadAddon(addon: { activate?: (terminal: Terminal) => void }) {
      addon.activate?.(this);
    }
    onResize(listener: Listener) {
      this.listeners.push(listener);
      return subscription;
    }
    resize(cols: number, rows: number) {
      if (cols === this.cols && rows === this.rows) return;
      this.cols = cols;
      this.rows = rows;
      for (const listener of this.listeners) listener({ cols, rows });
    }
    onData = () => subscription;
    onBinary = () => subscription;
    open() {}
    dispose() {}
  }
  return { Terminal };
});
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    private terminal: { resize(cols: number, rows: number): void } | null = null;
    activate(terminal: { resize(cols: number, rows: number): void }) {
      this.terminal = terminal;
    }
    proposeDimensions() {
      return fake.proposed;
    }
    fit() {
      if (fake.proposed) this.terminal?.resize(fake.proposed.cols, fake.proposed.rows);
    }
  },
}));

/** The container changed size, with room for this many cells. Nothing has settled yet. */
function resizing(cols: number, rows: number) {
  fake.proposed = { cols, rows };
  fake.width = cols * 8;
  fake.height = rows * 16;
  act(() => {
    for (const notify of fake.observers) notify();
  });
}

/**
 * The panel became visible, or changed size, with room for this many cells,
 * and stayed that size. The first size is taken at once; a later one once the
 * container has stopped changing (a pane glides to its new size).
 */
function layout(cols: number, rows: number) {
  resizing(cols, rows);
  act(() => {
    vi.advanceTimersByTime(200);
  });
}

function mount() {
  const handle = createRef<XtermHandle>();
  const onResize = vi.fn();
  render(<Xterm ref={handle} label="Terminal: zsh" onInput={() => {}} onResize={onResize} />);
  const size = () => handle.current?.size();
  return { size, onResize, handle };
}

const original = {
  width: Object.getOwnPropertyDescriptor(Element.prototype, "clientWidth"),
  height: Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight"),
};

beforeEach(() => {
  vi.useFakeTimers();
  fake.proposed = { cols: 80, rows: 24 };
  fake.width = 0;
  fake.height = 0;
  fake.observers = [];
  Object.defineProperty(Element.prototype, "clientWidth", {
    configurable: true,
    get: () => fake.width,
  });
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get: () => fake.height,
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        fake.observers.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  if (original.width) Object.defineProperty(Element.prototype, "clientWidth", original.width);
  if (original.height) Object.defineProperty(Element.prototype, "clientHeight", original.height);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Xterm", () => {
  it("has no size while its panel has never been visible", () => {
    // A tab in the background: the container is hidden, so it has no size.
    const { size, onResize } = mount();
    // Not xterm's 80 x 24 placeholder: sending that would resize the process.
    expect(size()).toBeNull();
    expect(onResize).not.toHaveBeenCalled();
  });

  it("reports its real size when first shown, even if that is 80 x 24", () => {
    const { size, onResize } = mount();
    // xterm reports no change here, because it already claimed to be 80 x 24.
    layout(80, 24);
    expect(onResize.mock.calls).toEqual([[80, 24]]);
    expect(size()).toEqual({ cols: 80, rows: 24 });
  });

  it("reports the first size once and every later change once", () => {
    const { size, onResize } = mount();
    layout(100, 30);
    expect(onResize.mock.calls).toEqual([[100, 30]]);

    layout(100, 30);
    layout(132, 50);
    expect(onResize.mock.calls).toEqual([
      [100, 30],
      [132, 50],
    ]);
    expect(size()).toEqual({ cols: 132, rows: 50 });
  });

  it("tells the process once when its pane glides to a new size", () => {
    const { size, onResize } = mount();
    layout(100, 30);
    // A split is animating: the container changes size on every frame.
    resizing(96, 30);
    resizing(90, 30);
    resizing(84, 30);
    expect(onResize.mock.calls).toEqual([[100, 30]]);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onResize.mock.calls).toEqual([
      [100, 30],
      [84, 30],
    ]);
    expect(size()).toEqual({ cols: 84, rows: 30 });
  });

  it("fits at once when asked to, as when its tab comes to the front", () => {
    const { size, onResize, handle } = mount();
    layout(100, 30);
    resizing(120, 40);
    act(() => handle.current?.fit());
    expect(size()).toEqual({ cols: 120, rows: 40 });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onResize.mock.calls).toEqual([
      [100, 30],
      [120, 40],
    ]);
  });

  it("waits while the renderer cannot measure a cell yet", () => {
    const { size, onResize } = mount();
    fake.proposed = undefined;
    fake.width = 800;
    fake.height = 400;
    act(() => {
      for (const notify of fake.observers) notify();
    });
    expect(size()).toBeNull();
    expect(onResize).not.toHaveBeenCalled();
  });

  it("sizes itself straight away when it is mounted in a visible panel", () => {
    fake.proposed = { cols: 120, rows: 40 };
    fake.width = 960;
    fake.height = 640;
    const { size, onResize } = mount();
    expect(onResize.mock.calls).toEqual([[120, 40]]);
    expect(size()).toEqual({ cols: 120, rows: 40 });
  });
});
