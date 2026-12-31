import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { closeThisWindow } from "./api";

const HOST_ID = "widget-chrome";

/**
 * The compact header of a widget window: the feature's title, a drag region
 * and a close button. It sits above the panel that `App` renders.
 */
export function WidgetChrome({ featureId }: { featureId: string }) {
  const [title, setTitle] = useState(featureId);

  useEffect(() => {
    let cancelled = false;
    import("../registry")
      .then(({ findFeature }) => {
        const found = findFeature(featureId)?.title;
        if (found && !cancelled) setTitle(found);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [featureId]);

  return (
    // "deep": the whole header drags the window, the title included. A bare
    // attribute only counts for clicks on the header's own background. The
    // close button still clicks: Tauri never starts a drag on a button.
    <header className="widget-chrome" data-tauri-drag-region="deep">
      <span className="widget-chrome-title">{title}</span>
      <button
        type="button"
        className="icon-button widget-chrome-close"
        onClick={() => {
          closeThisWindow().catch(() => {});
        }}
      >
        <X size={13} aria-hidden="true" />
        <span className="sr-only">Close widget</span>
      </button>
    </header>
  );
}

/**
 * Adds the widget header when this window was opened as a widget
 * (`?view=<feature>&widget=1`). `App` does not know about the header, so it is
 * mounted in its own root next to the app. Returns true if it mounted.
 */
export function mountWidgetChrome(): boolean {
  if (typeof document === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  const featureId = params.get("view");
  if (!featureId || params.get("widget") !== "1") return false;
  if (document.getElementById(HOST_ID)) return false;

  const host = document.createElement("div");
  host.id = HOST_ID;
  document.body.append(host);
  createRoot(host).render(<WidgetChrome featureId={featureId} />);
  return true;
}
