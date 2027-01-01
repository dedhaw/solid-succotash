import { act, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useOptionKey } from "./optionKey";
import { keyOverride, Xterm, type XtermHandle } from "./Xterm";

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
  /** What the component asked xterm to run before it handles a key. */
  keys: null as ((event: KeyboardEvent) => boolean) | null,
  /** The newest terminal, for what xterm itself would do with it. */
  term: null as null | {
    options: {
      macOptionIsMeta?: boolean;
      theme?: { background?: string };
      fontFamily?: string;
      linkHandler?: { activate: (event: unknown, url: string) => void };
    };
    calls: string[];
    selection: string;
    data: ((text: string) => void)[];
    binary: ((text: string) => void)[];
  },
  /** The user clicked an address found in the output. */
  openFound: null as ((event: unknown, url: string) => void) | null,
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {
    constructor(open: (event: unknown, url: string) => void) {
      fake.openFound = open;
    }
  },
}));
vi.mock("@xterm/xterm", () => {
  type Listener = (size: { cols: number; rows: number }) => void;
  const subscription = { dispose: () => {} };
  class Terminal {
    cols = 80;
    rows = 24;
    calls: string[] = [];
    selection = "";
    data: ((text: string) => void)[] = [];
    binary: ((text: string) => void)[] = [];
    constructor(readonly options: Record<string, unknown>) {
      fake.term = this;
    }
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
    onData(listener: (text: string) => void) {
      this.data.push(listener);
      return subscription;
    }
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) {
      fake.keys = handler;
    }
    onBinary(listener: (text: string) => void) {
      this.binary.push(listener);
      return subscription;
    }
    write(data: string) {
      this.calls.push(`write:${data}`);
    }
    onSelectionChange() {
      return subscription;
    }
    focus() {
      this.calls.push("focus");
    }
    paste(text: string) {
      this.calls.push(`paste:${text}`);
    }
    getSelection() {
      return this.selection;
    }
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

  it("passes on what it is told to do, and nothing once it is gone", () => {
    const handle = createRef<XtermHandle>();
    const { unmount } = render(
      <Xterm ref={handle} label="Terminal: zsh" onInput={() => {}} onResize={() => {}} />,
    );
    const xterm = handle.current;
    xterm?.reset();
    xterm?.write("hello");
    xterm?.paste("/tmp/a b.png");
    xterm?.focus();
    const calls = ["write:\x1bc", "write:hello", "paste:/tmp/a b.png", "focus"];
    expect(fake.term?.calls).toEqual(calls);

    unmount();
    // Output that was still on its way when the tab closed.
    xterm?.write("late");
    xterm?.fit();
    expect(fake.term?.calls).toEqual(calls);
    expect(xterm?.size()).toBeNull();
  });

  it("sends typed text as UTF-8 and binary reports a byte for each character", () => {
    const onInput = vi.fn();
    render(<Xterm label="Terminal: zsh" onInput={onInput} onResize={() => {}} />);
    for (const type of fake.term?.data ?? []) type("é");
    // A mouse report past column 95 has characters above 127 in it.
    for (const send of fake.term?.binary ?? []) send("\x1b[M \xe9!");
    expect(onInput.mock.calls.map(([bytes]) => [...bytes])).toEqual([
      [0xc3, 0xa9],
      [0x1b, 0x5b, 0x4d, 0x20, 0xe9, 0x21],
    ]);
  });

  it("opens links it found and links a program marked, through the latest callback", () => {
    const first = vi.fn();
    const latest = vi.fn();
    const view = (onLink: (url: string) => void) => (
      <Xterm label="Terminal: zsh" onInput={() => {}} onResize={() => {}} onLink={onLink} />
    );
    const { rerender } = render(view(first));
    rerender(view(latest));
    fake.openFound?.({}, "http://localhost:3000");
    fake.term?.options.linkHandler?.activate({}, "https://example.com/pr/1");
    expect(latest.mock.calls).toEqual([["http://localhost:3000"], ["https://example.com/pr/1"]]);
    expect(first).not.toHaveBeenCalled();
  });

  it("takes its colours from the page, again when the system's theme changes", () => {
    const system = new EventTarget();
    vi.stubGlobal("matchMedia", () => system);
    document.documentElement.style.setProperty("--surf", "#101010");
    try {
      const { unmount } = render(
        <Xterm label="Terminal: zsh" onInput={() => {}} onResize={() => {}} />,
      );
      expect(fake.term?.options.theme?.background).toBe("#101010");
      document.documentElement.style.setProperty("--surf", "#fafafa");
      system.dispatchEvent(new Event("change"));
      expect(fake.term?.options.theme?.background).toBe("#fafafa");

      unmount();
      document.documentElement.style.setProperty("--surf", "#101010");
      system.dispatchEvent(new Event("change"));
      expect(fake.term?.options.theme?.background).toBe("#fafafa");
    } finally {
      document.documentElement.style.removeProperty("--surf");
    }
  });

  describe("a font that arrives late", () => {
    /** The page's fonts, with "Geist Mono" not fetched yet. */
    function fonts() {
      let arrive = () => {};
      const load = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            arrive = resolve;
          }),
      );
      const set = { status: "loaded", check: () => false, load, ready: Promise.resolve() };
      Object.defineProperty(document, "fonts", { configurable: true, value: set });
      return { load, arrive: () => act(async () => arrive()) };
    }

    beforeEach(() => {
      document.documentElement.style.setProperty("--font-mono", "Geist Mono");
      fake.width = 800;
      fake.height = 480;
    });

    afterEach(() => {
      document.documentElement.style.removeProperty("--font-mono");
      Reflect.deleteProperty(document, "fonts");
    });

    it("measures the cells again and tells the process its new size", async () => {
      const late = fonts();
      const { onResize } = mount();
      expect(late.load).toHaveBeenCalledWith("12.5px Geist Mono");
      expect(onResize.mock.calls).toEqual([[80, 24]]);
      // The real font is narrower than the one that stood in for it.
      fake.proposed = { cols: 96, rows: 24 };
      await late.arrive();
      // Another family name is what makes xterm measure again.
      expect(fake.term?.options.fontFamily).toBe("Geist Mono, monospace");
      expect(onResize.mock.calls).toEqual([
        [80, 24],
        [96, 24],
      ]);
    });

    it("changes nothing when the terminal went away first", async () => {
      const late = fonts();
      const { unmount } = render(
        <Xterm label="Terminal: zsh" onInput={() => {}} onResize={() => {}} />,
      );
      unmount();
      await late.arrive();
      expect(fake.term?.options.fontFamily).toBe("Geist Mono");
    });
  });

  it("puts the selection on the clipboard with Ctrl+Shift+C, and sends nothing", () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", Object.create(navigator, { clipboard: { value: { writeText } } }));
    const onInput = vi.fn();
    render(<Xterm label="Terminal: zsh" onInput={onInput} onResize={() => {}} />);
    const copy = () =>
      fake.keys?.(new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true }));

    // Nothing selected: the clipboard keeps what it has.
    expect(copy()).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    if (fake.term) fake.term.selection = "cargo test";
    expect(copy()).toBe(false);
    expect(writeText.mock.calls).toEqual([["cargo test"]]);
    expect(onInput).not.toHaveBeenCalled();
  });

  it("asks for a clear with Command+K on a Mac, and leaves Control+K to the shell", () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const onClear = vi.fn();
    const onInput = vi.fn();
    const draw = () =>
      render(<Xterm label="t" onInput={onInput} onResize={() => {}} onClear={onClear} />);
    const press = (type: string, init: KeyboardEventInit) =>
      fake.keys?.(new KeyboardEvent(type, { key: "k", code: "KeyK", ...init }));

    const { unmount } = draw();
    // The palette, which has the key elsewhere, leaves it alone here.
    expect(screen.getByRole("group")).toHaveAttribute("data-own-keys", "Mod+K");
    expect(press("keydown", { metaKey: true })).toBe(false);
    expect(press("keydown", { metaKey: true, repeat: true })).toBe(false);
    expect(press("keyup", { metaKey: true })).toBe(false);
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(press("keydown", { ctrlKey: true })).toBe(true);
    unmount();

    platform.mockReturnValue("Linux x86_64");
    draw();
    expect(screen.getByRole("group")).not.toHaveAttribute("data-own-keys");
    expect(press("keydown", { ctrlKey: true })).toBe(true);
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onInput).not.toHaveBeenCalled();
  });

  describe("Shift+Enter", () => {
    function press(type: string, init: KeyboardEventInit) {
      const event = new KeyboardEvent(type, { key: "Enter", cancelable: true, ...init });
      return { event, passed: fake.keys?.(event) };
    }

    function typed() {
      const onInput = vi.fn();
      render(<Xterm label="Terminal: zsh" onInput={onInput} onResize={() => {}} />);
      return () => onInput.mock.calls.map(([bytes]) => new TextDecoder().decode(bytes));
    }

    it("asks for a new line, where a plain Return would send the prompt", () => {
      const sent = typed();
      const down = press("keydown", { shiftKey: true });
      // xterm is kept out of all three events, or it would send its Return too.
      expect(down.passed).toBe(false);
      expect(down.event.defaultPrevented).toBe(true);
      expect(press("keypress", { shiftKey: true }).passed).toBe(false);
      expect(press("keyup", { shiftKey: true }).passed).toBe(false);
      expect(sent()).toEqual(["\x1b\r"]);
    });

    it("sends nothing while a word is being picked in an input method", () => {
      const sent = typed();
      expect(press("keydown", { shiftKey: true, isComposing: true }).passed).toBe(false);
      expect(press("keydown", { shiftKey: true, keyCode: 229 }).passed).toBe(false);
      expect(sent()).toEqual([]);
    });

    it("leaves Return alone, alone or with other keys held", () => {
      const sent = typed();
      expect(press("keydown", {}).passed).toBe(true);
      expect(press("keydown", { shiftKey: true, metaKey: true }).passed).toBe(true);
      expect(press("keydown", { shiftKey: true, key: "A" }).passed).toBe(true);
      expect(sent()).toEqual([]);
    });
  });

  describe("keyOverride", () => {
    const key = (name: string, held: Partial<Record<"shift" | "alt" | "ctrl" | "meta", true>>) => ({
      key: name,
      shiftKey: !!held.shift,
      altKey: !!held.alt,
      ctrlKey: !!held.ctrl,
      metaKey: !!held.meta,
    });

    it("lets Option type characters unless it is set to be Meta, also while it is open", () => {
      render(<Xterm label="t" onInput={vi.fn()} onResize={vi.fn()} />);
      expect(fake.term?.options.macOptionIsMeta).toBe(false);
      act(() => useOptionKey.getState().setMeta(true));
      expect(fake.term?.options.macOptionIsMeta).toBe(true);
      expect(localStorage.getItem("terminal.optionIsMeta")).toBe("true");
      // Turned off in another window.
      localStorage.setItem("terminal.optionIsMeta", "false");
      window.dispatchEvent(new StorageEvent("storage", { key: "terminal.optionIsMeta" }));
      expect(fake.term?.options.macOptionIsMeta).toBe(false);
    });

    it("moves through a line with Command and Option on a Mac", () => {
      expect(keyOverride(key("ArrowLeft", { meta: true }), true)).toBe("\x01");
      expect(keyOverride(key("ArrowRight", { meta: true }), true)).toBe("\x05");
      expect(keyOverride(key("Backspace", { meta: true }), true)).toBe("\x15");
      expect(keyOverride(key("ArrowLeft", { alt: true }), true)).toBe("\x1bb");
      expect(keyOverride(key("ArrowRight", { alt: true }), true)).toBe("\x1bf");
    });

    it("leaves every other key to xterm", () => {
      expect(keyOverride(key("ArrowLeft", {}), true)).toBeNull();
      expect(keyOverride(key("ArrowUp", { meta: true }), true)).toBeNull();
      expect(keyOverride(key("ArrowLeft", { meta: true, shift: true }), true)).toBeNull();
      expect(keyOverride(key("ArrowLeft", { meta: true, alt: true }), true)).toBeNull();
      expect(keyOverride(key("c", { meta: true }), true)).toBeNull();
      // Off the Mac these belong to the program or the window manager.
      expect(keyOverride(key("ArrowLeft", { alt: true }), false)).toBeNull();
      expect(keyOverride(key("ArrowLeft", { meta: true }), false)).toBeNull();
    });

    it("copies with Ctrl+Shift+C off the Mac, where Ctrl+C interrupts", () => {
      expect(keyOverride(key("C", { ctrl: true, shift: true }), false)).toBe("copy");
      expect(keyOverride(key("c", { ctrl: true }), false)).toBeNull();
      expect(keyOverride(key("C", { ctrl: true, shift: true }), true)).toBeNull();
    });
  });
});
