import type { ExcalidrawProps } from "@excalidraw/excalidraw/types";
import { act, fireEvent, render } from "@testing-library/react";
import { type ComponentProps, StrictMode, useEffect, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DiagramCanvas, { type CanvasHandle } from "./DiagramCanvas";

interface Shape {
  id: string;
  version: number;
}

/** The parts of Excalidraw's own state that our wrapper reads. */
interface State {
  scrollX: number;
  scrollY: number;
  width: number;
  height: number;
  zoom: { value: number };
  viewBackgroundColor: string;
}

/**
 * A stand-in for Excalidraw, which needs a real canvas. It keeps a scene and
 * an app state, hands over the same few API calls, and reports changes the way
 * the library does: also for its own start-up and for bare pointer moves.
 */
const excalidraw = vi.hoisted(() => ({
  props: null as unknown,
  elements: [] as unknown[],
  state: {} as Record<string, unknown>,
  refresh: vi.fn(),
  scrollToContent: vi.fn(),
  exportToSvg: vi.fn(),
  exportToBlob: vi.fn(),
  /** The scene was torn down, as it is once the library has unmounted. */
  broken: false,
}));

vi.mock("@excalidraw/excalidraw/index.css", () => ({}));
vi.mock("@excalidraw/excalidraw", () => {
  const api = {
    getSceneElements: () => excalidraw.elements,
    getAppState: () => excalidraw.state,
    getFiles: () => ({}),
    refresh: excalidraw.refresh,
    scrollToContent: excalidraw.scrollToContent,
    updateScene({ appState }: { appState: Record<string, unknown> }) {
      Object.assign(excalidraw.state, appState);
      const { scrollX, scrollY, zoom } = excalidraw.state as unknown as State;
      (excalidraw.props as ExcalidrawProps).onScrollChange?.(scrollX, scrollY, zoom as never);
    },
  };
  function Excalidraw(props: ExcalidrawProps) {
    excalidraw.props = props;
    const started = useRef(false);
    useEffect(() => {
      if (started.current) return;
      started.current = true;
      const data = props.initialData as { elements: unknown[]; appState: object };
      excalidraw.elements = data.elements;
      Object.assign(excalidraw.state, data.appState);
      props.excalidrawAPI?.(api as never);
      props.onChange?.(excalidraw.elements as never, excalidraw.state as never, {});
    });
    return <canvas />;
  }
  const Item = () => null;
  return {
    Excalidraw,
    MainMenu: Object.assign(Item, {
      Separator: Item,
      DefaultItems: {
        SearchMenu: Item,
        Help: Item,
        ClearCanvas: Item,
        ChangeCanvasBackground: Item,
      },
    }),
    getSceneVersion: (elements: Shape[]) =>
      elements.reduce((sum, element) => sum + element.version, 0),
    serializeAsJSON: (elements: unknown, state: State, files: unknown) => {
      if (excalidraw.broken) throw new Error("no scene");
      const { viewBackgroundColor } = state;
      return JSON.stringify({ elements, appState: { viewBackgroundColor }, files });
    },
    exportToSvg: excalidraw.exportToSvg,
    exportToBlob: excalidraw.exportToBlob,
  };
});

const box: Shape = { id: "box", version: 1 };
const file = (elements: Shape[], appState: object = {}) =>
  JSON.stringify({ type: "excalidraw", elements, appState });

const state = () => excalidraw.state as unknown as State;
const props = () => excalidraw.props as ExcalidrawProps;

/** Excalidraw reports the drawing as it is now, changed or not. */
function report() {
  act(() => props().onChange?.(excalidraw.elements as never, excalidraw.state as never, {}));
}

/** The user draws: a press on the canvas, then a scene with something more in it. */
function draw(host: HTMLElement, elements: Shape[]) {
  fireEvent.pointerDown(host);
  excalidraw.elements = elements;
  report();
}

async function mount(more: Partial<ComponentProps<typeof DiagramCanvas>> = {}) {
  const onChange = vi.fn<(read: () => string) => void>();
  const onReady = vi.fn<(handle: CanvasHandle | null) => void>();
  const onZoom = vi.fn<(percent: number) => void>();
  const all = {
    initialText: file([box]),
    name: "auth",
    theme: "light" as const,
    onChange,
    onReady,
    onZoom,
    ...more,
  };
  const view = render(<DiagramCanvas {...all} />);
  // The API is handed on a microtask after the library gave it.
  await act(async () => {});
  const host = view.container.querySelector(".diagram-canvas") as HTMLElement;
  const handle = onReady.mock.calls.at(-1)?.[0] as CanvasHandle;
  const again = (next: Partial<typeof all>) =>
    view.rerender(<DiagramCanvas {...all} {...next} />);
  return { ...view, host, handle, onChange, onReady, onZoom, again };
}

/** What a save would write, from the last change that was reported. */
function saved(onChange: { mock: { calls: [() => string][] } }) {
  const read = onChange.mock.calls.at(-1)?.[0];
  if (!read) throw new Error("no change was reported");
  return JSON.parse(read());
}

const textOf = (blob: Blob) =>
  new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsText(blob);
  });

beforeEach(() => {
  excalidraw.elements = [];
  excalidraw.broken = false;
  excalidraw.state = { scrollX: 0, scrollY: 0, width: 800, height: 600, zoom: { value: 1 } };
  for (const spy of [
    excalidraw.refresh,
    excalidraw.scrollToContent,
    excalidraw.exportToSvg,
    excalidraw.exportToBlob,
  ]) {
    spy.mockReset();
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DiagramCanvas", () => {
  it("starts from the file's drawing, brought into view, in the app's theme", async () => {
    const { again } = await mount({ theme: "dark" });
    expect(props()).toMatchObject({ name: "auth", theme: "dark" });
    expect(props().initialData).toMatchObject({ elements: [box], scrollToContent: true });
    again({ theme: "light" });
    expect(props().theme).toBe("light");
  });

  it("does not take opening a file, or moving the pointer over it, for an edit", async () => {
    const { host, onChange } = await mount();
    // Start-up normalises the scene, before anyone touched it.
    excalidraw.elements = [{ ...box, version: 2 }];
    report();
    expect(onChange).not.toHaveBeenCalled();

    // A press that changes nothing, then pointer moves.
    fireEvent.pointerDown(host);
    report();
    report();
    expect(onChange).not.toHaveBeenCalled();

    draw(host, [{ ...box, version: 3 }]);
    expect(onChange).toHaveBeenCalledTimes(1);
    report();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(saved(onChange).elements).toEqual([{ id: "box", version: 3 }]);
  });

  it.each(["#ffffff", "#FFF", undefined])(
    "draws the default background (%s) see-through and saves the one the file had",
    async (viewBackgroundColor) => {
      const { host, onChange } = await mount({
        initialText: file([box], { viewBackgroundColor }),
      });
      expect(state().viewBackgroundColor).toBe("transparent");
      draw(host, [box, { id: "line", version: 1 }]);
      expect(saved(onChange).appState).toEqual({
        viewBackgroundColor: viewBackgroundColor ?? "#ffffff",
      });
    },
  );

  it("draws a background the user chose as it is, and saves a new choice", async () => {
    const { host, onChange } = await mount({
      initialText: file([box], { viewBackgroundColor: "#fdf6e3" }),
    });
    expect(state().viewBackgroundColor).toBe("#fdf6e3");

    // Only the background changes: that is an edit too.
    fireEvent.pointerDown(host);
    state().viewBackgroundColor = "#112233";
    report();
    expect(saved(onChange).appState).toEqual({ viewBackgroundColor: "#112233" });
  });

  it("still gives the last drawing to a save that runs after it has gone", async () => {
    const { host, onChange, onReady, unmount } = await mount();
    draw(host, [{ ...box, version: 7 }]);
    unmount();
    expect(onReady).toHaveBeenLastCalledWith(null);
    // The library has torn its scene down by now.
    excalidraw.elements = [];
    excalidraw.broken = true;
    expect(saved(onChange).elements).toEqual([{ id: "box", version: 7 }]);
  });

  it("refuses to give a drawing it could not keep, rather than an empty one", async () => {
    const { host, onChange, unmount } = await mount();
    draw(host, [{ ...box, version: 7 }]);
    excalidraw.broken = true;
    unmount();
    excalidraw.broken = false;
    excalidraw.elements = [];
    expect(() => saved(onChange)).toThrow("The diagram is no longer open.");
  });

  it("can be driven again after React's double mount in development", async () => {
    const onReady = vi.fn<(handle: CanvasHandle | null) => void>();
    render(
      <StrictMode>
        <DiagramCanvas
          initialText={file([box])}
          name="auth"
          theme="light"
          onChange={vi.fn()}
          onReady={onReady}
        />
      </StrictMode>,
    );
    await act(async () => {});
    onReady.mock.lastCall?.[0]?.zoomBy(2);
    expect(state().zoom.value).toBe(2);
  });

  describe("zoom", () => {
    /** The scene point in the middle of the canvas. */
    const middle = () => ({
      x: state().width / 2 / state().zoom.value - state().scrollX,
      y: state().height / 2 / state().zoom.value - state().scrollY,
    });

    it("keeps the middle of the canvas where it is", async () => {
      const { handle, onZoom } = await mount();
      Object.assign(excalidraw.state, { scrollX: 40, scrollY: -25 });
      const before = middle();
      act(() => handle.zoomBy(1.25));
      expect(state().zoom.value).toBe(1.25);
      expect(middle().x).toBeCloseTo(before.x);
      expect(middle().y).toBeCloseTo(before.y);
      expect(onZoom).toHaveBeenLastCalledWith(125);
    });

    it("stops at 10% and 3000%", async () => {
      const { handle, onZoom } = await mount();
      act(() => handle.zoomBy(0.001));
      expect(state().zoom.value).toBe(0.1);
      act(() => handle.zoomBy(100_000));
      expect(state().zoom.value).toBe(30);
      const scroll = state().scrollX;
      act(() => handle.zoomBy(2));
      expect(state().zoom.value).toBe(30);
      expect(state().scrollX).toBe(scroll);
      expect(onZoom.mock.calls).toEqual([[100], [10], [3000]]);
    });

    it("moves the dotted grid with the drawing, with wider gaps zoomed far out", async () => {
      const { host, onZoom } = await mount();
      expect(host.style.backgroundSize).toBe("22px 22px");
      const move = (x: number, y: number, value: number) =>
        act(() => props().onScrollChange?.(x, y, { value } as never));

      move(10, 20, 2);
      expect(host.style.backgroundSize).toBe("44px 44px");
      expect(host.style.backgroundPosition).toBe("20px 40px");
      move(10, 20, 0.5);
      expect(host.style.backgroundSize).toBe("22px 22px");

      // Scrolling alone is not a change of zoom.
      const told = onZoom.mock.calls.length;
      move(300, 20, 0.5);
      expect(onZoom).toHaveBeenCalledTimes(told);
    });

    it("fits the whole drawing, gliding there unless motion is reduced", async () => {
      const { handle } = await mount();
      handle.fit();
      expect(excalidraw.scrollToContent).toHaveBeenLastCalledWith(undefined, {
        fitToContent: true,
        animate: true,
      });
      vi.stubGlobal("matchMedia", (query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
      }));
      handle.fit();
      expect(excalidraw.scrollToContent).toHaveBeenLastCalledWith(undefined, {
        fitToContent: true,
        animate: false,
      });
    });

    it("goes back to 100% when there is nothing to fit", async () => {
      const { handle } = await mount({ initialText: "" });
      act(() => handle.zoomBy(3));
      act(() => handle.fit());
      expect(state().zoom.value).toBe(1);
      expect(excalidraw.scrollToContent).not.toHaveBeenCalled();
    });
  });

  describe("export", () => {
    it("has nothing to give for an empty drawing", async () => {
      const { handle } = await mount({ initialText: file([]) });
      expect(await handle.exportAs("png")).toBeNull();
      expect(await handle.exportAs("svg")).toBeNull();
      expect(excalidraw.exportToBlob).not.toHaveBeenCalled();
    });

    it("draws a PNG at twice the size, on the file's own background", async () => {
      const { handle } = await mount({ theme: "dark" });
      const png = new Blob(["png"], { type: "image/png" });
      excalidraw.exportToBlob.mockResolvedValue(png);
      expect(await handle.exportAs("png")).toBe(png);

      const options = excalidraw.exportToBlob.mock.lastCall?.[0];
      expect(options).toMatchObject({
        elements: [box],
        mimeType: "image/png",
        appState: {
          exportBackground: true,
          exportWithDarkMode: true,
          // Not the see-through one it is shown on.
          viewBackgroundColor: "#ffffff",
        },
      });
      expect(options.getDimensions(300, 200)).toEqual({ width: 600, height: 400, scale: 2 });
    });

    it("gives an SVG as a file, in the theme shown now", async () => {
      const { handle, again } = await mount({ theme: "dark" });
      again({ theme: "light" });
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("width", "12");
      excalidraw.exportToSvg.mockResolvedValue(svg);

      const blob = await handle.exportAs("svg");
      expect(blob?.type).toBe("image/svg+xml");
      expect(await textOf(blob as Blob)).toBe(svg.outerHTML);
      expect(excalidraw.exportToSvg.mock.lastCall?.[0].appState.exportWithDarkMode).toBe(false);
    });
  });

  it("measures the canvas again when it may have moved, but not while it has no size", async () => {
    let resized: () => void = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const { host, again } = await mount();
    excalidraw.refresh.mockClear();
    // Not laid out (jsdom gives everything a size of 0).
    resized();
    expect(excalidraw.refresh).not.toHaveBeenCalled();

    Object.defineProperties(host, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
    resized();
    expect(excalidraw.refresh).toHaveBeenCalledTimes(1);
    // The pane may have glided elsewhere without a resize: the pointer coming back tells.
    fireEvent(host, new Event("pointerenter"));
    expect(excalidraw.refresh).toHaveBeenCalledTimes(2);

    again({ visible: false });
    expect(excalidraw.refresh).toHaveBeenCalledTimes(2);
    again({ visible: true });
    expect(excalidraw.refresh).toHaveBeenCalledTimes(3);
  });
});
