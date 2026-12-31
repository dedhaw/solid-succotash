/**
 * The only file that touches Excalidraw. It is loaded lazily (see
 * `canvas.tsx`) so the library stays out of the main bundle, and it is
 * replaced by a textarea in the panel tests.
 */
import {
  Excalidraw,
  exportToBlob,
  exportToSvg,
  getSceneVersion,
  MainMenu,
  serializeAsJSON,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import type {
  ExcalidrawImperativeAPI,
  ExcalidrawInitialDataState,
} from "@excalidraw/excalidraw/types";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { parseDiagram } from "./format";

export type ExportKind = "png" | "svg";

/** What the frame around the canvas can ask of it: the zoom strip and Export. */
export interface CanvasHandle {
  /** Multiplies the zoom, keeping the middle of the canvas where it is. */
  zoomBy: (factor: number) => void;
  /** Zooms and scrolls so the whole drawing shows; 100% when there is nothing drawn. */
  fit: () => void;
  /** The drawing as an image. Null when there is nothing to export. */
  exportAs: (kind: ExportKind) => Promise<Blob | null>;
}

export interface DiagramCanvasProps {
  /** Text of a `.excalidraw` file, already checked with `parseDiagram`. Read once, on mount. */
  initialText: string;
  /** Used as the file name when exporting an image. */
  name: string;
  theme: "dark" | "light";
  /**
   * Called after the user changes the drawing. `read()` returns the drawing as
   * `.excalidraw` text; it keeps working after the canvas has unmounted, when
   * it returns the drawing as it was at that moment.
   */
  onChange: (read: () => string) => void;
  /** Called once the canvas can be driven, and with null when it goes away. */
  onReady?: (handle: CanvasHandle | null) => void;
  /** The zoom, in percent, whenever it changes. */
  onZoom?: (percent: number) => void;
  /** False while the tab is behind another one. Shown again, the canvas re-measures itself. */
  visible?: boolean;
}

const UI_OPTIONS = {
  canvasActions: {
    // The frame owns files and Export: no "open", "save to...", image export
    // or theme switch in Excalidraw's own menu.
    loadScene: false,
    saveToActiveFile: false,
    export: false,
    toggleTheme: false,
    saveAsImage: false,
    clearCanvas: true,
    changeViewBackgroundColor: true,
  },
} as const;

/** What a new diagram file has, and what Excalidraw assumes when a file names none. */
const DEFAULT_BACKGROUND = "#ffffff";
const TRANSPARENT = "transparent";
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 30;
/** Spacing of the dotted grid behind the drawing at 100%, as in the design. */
const GRID = 22;

function reducedMotion(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export default function DiagramCanvas({
  initialText,
  name,
  theme,
  onChange,
  onReady,
  onZoom,
  visible = true,
}: DiagramCanvasProps) {
  const host = useRef<HTMLDivElement>(null);
  const api = useRef<ExcalidrawImperativeAPI | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const onZoomRef = useRef(onZoom);
  onZoomRef.current = onZoom;
  const themeRef = useRef(theme);
  themeRef.current = theme;

  /**
   * A file with the default (white) background is drawn on a see-through
   * canvas, so the frame's own canvas colour and dotted grid show: the
   * palette's, not Excalidraw's. The file keeps the background it had. A
   * background the user chose is theirs and is drawn as it is.
   */
  const fileBackground = useRef(DEFAULT_BACKGROUND);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the text is the starting point only; later edits live in Excalidraw.
  const initialData = useMemo<ExcalidrawInitialDataState>(() => {
    const data = parseDiagram(initialText);
    const stored = data.appState.viewBackgroundColor;
    const background = typeof stored === "string" && stored ? stored : DEFAULT_BACKGROUND;
    fileBackground.current = background;
    const seeThrough = ["#ffffff", "#fff"].includes(background.toLowerCase());
    return {
      ...data,
      appState: {
        ...data.appState,
        viewBackgroundColor: seeThrough ? TRANSPARENT : background,
      },
      scrollToContent: true,
    } as ExcalidrawInitialDataState;
  }, []);

  /** The background to write to the file and to export with. */
  const background = useCallback((shown: string) => {
    return shown === TRANSPARENT ? fileBackground.current : shown;
  }, []);

  const serialize = useCallback(
    (value: ExcalidrawImperativeAPI): string => {
      const state = value.getAppState();
      return serializeAsJSON(
        value.getSceneElements(),
        { ...state, viewBackgroundColor: background(state.viewBackgroundColor) },
        value.getFiles(),
        "local",
      );
    },
    [background],
  );

  // Excalidraw reports every pointer move and its own start-up as a change.
  // Only a change to the drawing that follows real input counts as an edit,
  // so opening a file never rewrites it.
  const touched = useRef(false);
  const edited = useRef(false);
  const lastSeen = useRef("");
  /** The drawing at unmount, so a pending save can still be written. */
  const finalText = useRef<string | null>(null);
  const closed = useRef(false);

  const read = useCallback(() => {
    if (finalText.current !== null) return finalText.current;
    if (closed.current || !api.current) throw new Error("The diagram is no longer open.");
    return serialize(api.current);
  }, [serialize]);

  /** Moves the dotted grid with the drawing, and reports the zoom. */
  const lastPercent = useRef(0);
  const follow = useCallback((scrollX: number, scrollY: number, zoom: number) => {
    const element = host.current;
    if (element) {
      // Fewer, larger gaps when zoomed far out, so the dots do not merge.
      const gap = GRID * zoom * (zoom < 0.55 ? 2 : 1);
      element.style.backgroundSize = `${gap}px ${gap}px`;
      element.style.backgroundPosition = `${scrollX * zoom}px ${scrollY * zoom}px`;
    }
    const percent = Math.round(zoom * 100);
    if (percent === lastPercent.current) return;
    lastPercent.current = percent;
    onZoomRef.current?.(percent);
  }, []);

  const handle = useMemo<CanvasHandle>(
    () => ({
      zoomBy(factor) {
        const value = api.current;
        if (!value) return;
        const state = value.getAppState();
        const from = state.zoom.value;
        const to = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, from * factor));
        if (to === from) return;
        // The scene point in the middle of the canvas stays in the middle.
        value.updateScene({
          appState: {
            zoom: { value: to } as typeof state.zoom,
            scrollX: state.scrollX + (state.width / 2) * (1 / to - 1 / from),
            scrollY: state.scrollY + (state.height / 2) * (1 / to - 1 / from),
          },
        });
      },
      fit() {
        const value = api.current;
        if (!value) return;
        if (value.getSceneElements().length === 0) {
          const state = value.getAppState();
          value.updateScene({ appState: { zoom: { value: 1 } as typeof state.zoom } });
          return;
        }
        value.scrollToContent(undefined, { fitToContent: true, animate: !reducedMotion() });
      },
      async exportAs(kind) {
        const value = api.current;
        if (!value) return null;
        const elements = value.getSceneElements();
        if (elements.length === 0) return null;
        const state = value.getAppState();
        const options = {
          elements,
          files: value.getFiles(),
          exportPadding: 16,
          appState: {
            ...state,
            exportBackground: true,
            exportWithDarkMode: themeRef.current === "dark",
            viewBackgroundColor: background(state.viewBackgroundColor),
          },
        };
        if (kind === "svg") {
          const svg = await exportToSvg(options);
          return new Blob([svg.outerHTML], { type: "image/svg+xml" });
        }
        return exportToBlob({
          ...options,
          mimeType: "image/png",
          // Twice the drawn size, so the image stays sharp when it is scaled up.
          getDimensions: (width: number, height: number) => ({
            width: width * 2,
            height: height * 2,
            scale: 2,
          }),
        });
      },
    }),
    [background],
  );

  // A layout effect: its cleanup runs before Excalidraw tears its scene down.
  useLayoutEffect(() => {
    closed.current = false;
    finalText.current = null;
    // Mounted a second time (React's development double mount): hand the canvas over again.
    if (api.current) onReadyRef.current?.(handle);
    return () => {
      closed.current = true;
      onReadyRef.current?.(null);
      if (!edited.current || !api.current) return;
      try {
        finalText.current = serialize(api.current);
      } catch {
        finalText.current = null;
      }
    };
  }, [serialize, handle]);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const touch = () => {
      touched.current = true;
    };
    const events = ["pointerdown", "keydown", "paste", "drop", "wheel"] as const;
    for (const event of events) element.addEventListener(event, touch, true);

    // Excalidraw turns pointer positions into drawing positions with the
    // canvas offsets it measured last. A split dragged, a pane that glided to
    // a new place or the sidebar opening all move the canvas, some of them
    // without resizing it, so it measures again on a resize and whenever the
    // pointer comes back.
    const measure = () => {
      if (element.clientWidth > 0 && element.clientHeight > 0) api.current?.refresh();
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    element.addEventListener("pointerenter", measure);

    return () => {
      for (const event of events) element.removeEventListener(event, touch, true);
      element.removeEventListener("pointerenter", measure);
      observer?.disconnect();
    };
  }, []);

  // A hidden tab keeps its size (it is hidden with `visibility`), but the pane
  // it is in may have moved meanwhile.
  useEffect(() => {
    if (visible) api.current?.refresh();
  }, [visible]);

  return (
    <div className="diagram-canvas" ref={host}>
      <Excalidraw
        excalidrawAPI={(value) => {
          api.current = value;
          // Excalidraw hands this over while it renders; the frame's state is
          // set a moment later, outside that render.
          queueMicrotask(() => {
            if (closed.current || api.current !== value) return;
            const state = value.getAppState();
            follow(state.scrollX, state.scrollY, state.zoom.value);
            onReadyRef.current?.(handle);
          });
        }}
        initialData={initialData}
        name={name}
        theme={theme}
        UIOptions={UI_OPTIONS}
        aiEnabled={false}
        onScrollChange={(scrollX, scrollY, zoom) => follow(scrollX, scrollY, zoom.value)}
        onChange={(elements, appState) => {
          const seen = `${getSceneVersion(elements)}:${appState.viewBackgroundColor}`;
          const changed = seen !== lastSeen.current;
          lastSeen.current = seen;
          if (!changed || !touched.current) return;
          edited.current = true;
          onChangeRef.current(read);
        }}
      >
        {/* A menu of our own: the default one links out to hosted services. */}
        <MainMenu>
          <MainMenu.DefaultItems.SearchMenu />
          <MainMenu.DefaultItems.Help />
          <MainMenu.DefaultItems.ClearCanvas />
          <MainMenu.Separator />
          <MainMenu.DefaultItems.ChangeCanvasBackground />
        </MainMenu>
      </Excalidraw>
    </div>
  );
}
