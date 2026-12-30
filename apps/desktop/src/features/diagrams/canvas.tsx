import { Component, lazy, type ReactNode, Suspense, useEffect, useState } from "react";
import type { DiagramCanvasProps } from "./DiagramCanvas";

/**
 * Excalidraw is large, so it is fetched the first time a diagram is shown.
 * Its fonts are served by this app (see `vite-excalidraw-assets.ts`); without
 * the asset path it would fetch them from a public CDN.
 */
const LazyCanvas = lazy(() => {
  (window as { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH =
    `${import.meta.env.BASE_URL}excalidraw-assets/`;
  return import("./DiagramCanvas");
});

class CanvasBoundary extends Component<{ children: ReactNode }, { message: string | null }> {
  state = { message: null as string | null };

  static getDerivedStateFromError(error: unknown) {
    return { message: error instanceof Error ? error.message : String(error) };
  }

  render() {
    if (this.state.message === null) return this.props.children;
    return (
      <p className="diagrams-message" role="alert">
        <strong>The diagram editor could not start.</strong>
        {this.state.message}
      </p>
    );
  }
}

export function Canvas(props: DiagramCanvasProps) {
  return (
    <CanvasBoundary>
      <Suspense fallback={<p className="diagrams-message">Loading the diagram editor…</p>}>
        <LazyCanvas {...props} />
      </Suspense>
    </CanvasBoundary>
  );
}

const LIGHT = "(prefers-color-scheme: light)";

/** The app's theme: dark unless the system asks for light, as in `app/tokens.css`. */
export function useTheme(): "dark" | "light" {
  const query = typeof window.matchMedia === "function" ? window.matchMedia(LIGHT) : null;
  const [light, setLight] = useState(query?.matches ?? false);
  useEffect(() => {
    if (!query) return;
    const update = () => setLight(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [query]);
  return light ? "light" : "dark";
}

export type SaveState = "saved" | "unsaved" | "saving" | "error" | "conflict";

const LABELS: Record<SaveState, string> = {
  saved: "Saved",
  unsaved: "Edited",
  saving: "Saving…",
  error: "Not saved",
  conflict: "Changed on disk",
};

export function SaveStatus({ state, savedLabel }: { state: SaveState; savedLabel?: string }) {
  return (
    <span className={`diagrams-status diagrams-status-${state}`} role="status">
      {state === "saved" && savedLabel ? savedLabel : LABELS[state]}
    </span>
  );
}
