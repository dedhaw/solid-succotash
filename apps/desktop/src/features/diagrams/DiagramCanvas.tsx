/**
 * The only file that touches Excalidraw. It is loaded lazily (see
 * `DiagramsPanel.tsx`) so the library stays out of the main bundle, and it is
 * replaced by a textarea in the panel tests.
 */
import { Excalidraw, getSceneVersion, MainMenu, serializeAsJSON } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import type {
  ExcalidrawImperativeAPI,
  ExcalidrawInitialDataState,
} from "@excalidraw/excalidraw/types";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { parseDiagram } from "./format";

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
}

const UI_OPTIONS = {
  canvasActions: {
    // The panel owns files: no "open", "save to..." or theme switch in the menu.
    loadScene: false,
    saveToActiveFile: false,
    export: false,
    toggleTheme: false,
    saveAsImage: true,
    clearCanvas: true,
    changeViewBackgroundColor: true,
  },
} as const;

function serialize(api: ExcalidrawImperativeAPI): string {
  return serializeAsJSON(api.getSceneElements(), api.getAppState(), api.getFiles(), "local");
}

export default function DiagramCanvas({ initialText, name, theme, onChange }: DiagramCanvasProps) {
  const host = useRef<HTMLDivElement>(null);
  const api = useRef<ExcalidrawImperativeAPI | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the text is the starting point only; later edits live in Excalidraw.
  const initialData = useMemo<ExcalidrawInitialDataState>(() => {
    const data = parseDiagram(initialText);
    return { ...data, scrollToContent: true } as ExcalidrawInitialDataState;
  }, []);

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
  }, []);

  // A layout effect: its cleanup runs before Excalidraw tears its scene down.
  useLayoutEffect(() => {
    closed.current = false;
    finalText.current = null;
    return () => {
      closed.current = true;
      if (!edited.current || !api.current) return;
      try {
        finalText.current = serialize(api.current);
      } catch {
        finalText.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const touch = () => {
      touched.current = true;
    };
    const events = ["pointerdown", "keydown", "paste", "drop", "wheel"] as const;
    for (const event of events) element.addEventListener(event, touch, true);

    // The panel is hidden with `hidden`, which gives the canvas no size. When
    // it is shown again Excalidraw must re-measure, or pointer positions are off.
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (element.clientWidth > 0 && element.clientHeight > 0) api.current?.refresh();
          });
    observer?.observe(element);

    return () => {
      for (const event of events) element.removeEventListener(event, touch, true);
      observer?.disconnect();
    };
  }, []);

  return (
    <div className="diagram-canvas" ref={host}>
      <Excalidraw
        excalidrawAPI={(value) => {
          api.current = value;
        }}
        initialData={initialData}
        name={name}
        theme={theme}
        UIOptions={UI_OPTIONS}
        aiEnabled={false}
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
          <MainMenu.DefaultItems.SaveAsImage />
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
