import { useEffect, useState } from "react";
import { Loader } from "../../app/ui/Loader";
import { Lazy, lazySource } from "../../app/ui/lazyView";
import type { DiagramCanvasProps } from "./DiagramCanvas";

/**
 * Excalidraw is large, so it is fetched the first time a diagram is shown.
 * Its fonts are served by this app (see `vite-excalidraw-assets.ts`); without
 * the asset path it would fetch them from a public CDN.
 */
const editor = lazySource<DiagramCanvasProps>("The diagram editor", () => {
  (window as { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH =
    `${import.meta.env.BASE_URL}excalidraw-assets/`;
  return import("./DiagramCanvas").then((module) => module.default);
});

export function Canvas(props: DiagramCanvasProps) {
  return <Lazy source={editor} props={props} fallback={<Loader label="Loading…" fill />} />;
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
