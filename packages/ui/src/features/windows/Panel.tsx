import { useCallback, useEffect, useState } from "react";
import { Loader } from "../../app/ui/Loader";
import { isTauri } from "../../lib/daemon";
import type { FeatureDef } from "../types";
import {
  closeAllWindows,
  closeWindow,
  errorText,
  focusWindow,
  listWindows,
  onWindowsChanged,
  popOut,
  type WindowInfo,
} from "./api";

const KIND_LABEL: Record<WindowInfo["kind"], string> = {
  main: "Main window",
  panel: "Window",
  widget: "Widget",
};

function useFeatures(): FeatureDef[] {
  const [features, setFeatures] = useState<FeatureDef[]>([]);
  useEffect(() => {
    let cancelled = false;
    // On demand: the registry imports this feature, so a static import would be circular.
    import("../registry").then(({ features: all }) => {
      // A background feature (Search) has no panel to show in a window.
      if (!cancelled)
        setFeatures(
          all.filter((feature) => feature.id !== "windows" && feature.area !== "background"),
        );
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return features;
}

/** Settings panel: what is open, and buttons to open any feature on its own. */
export function WindowsPanel() {
  const desktop = isTauri();
  const features = useFeatures();
  const [windows, setWindows] = useState<WindowInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setWindows(await listWindows());
    } catch (cause) {
      setWindows([]);
      setError(errorText(cause));
    }
  }, []);

  useEffect(() => {
    let stop: (() => void) | undefined;
    let cancelled = false;
    refresh();
    onWindowsChanged(refresh)
      .then((unlisten) => {
        if (cancelled) unlisten();
        else stop = unlisten;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [refresh]);

  /** Runs an action, shows its error if it fails, then re-reads the list. */
  const run = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(errorText(cause));
    }
    await refresh();
  };

  const extra = (windows ?? []).filter((item) => item.kind !== "main");

  return (
    <div className="windows-panel">
      <h1>Windows</h1>

      {error ? (
        <p className="windows-error" role="alert">
          {error}
        </p>
      ) : null}

      <section className="windows-section" aria-label="Open windows">
        <div className="windows-section-head">
          <h2>Open windows</h2>
          {extra.length > 0 ? (
            <button type="button" className="windows-button" onClick={() => run(closeAllWindows)}>
              Close all
            </button>
          ) : null}
        </div>
        {!desktop ? (
          <p>Open windows can only be listed in the desktop app.</p>
        ) : windows === null ? (
          <p>
            <Loader size="inline" label="Loading…" />
          </p>
        ) : extra.length === 0 ? (
          <p>No extra windows are open. Open one below.</p>
        ) : (
          <ul className="windows-list">
            {extra.map((item) => (
              <li key={item.label}>
                <span className="windows-name">{item.title || item.feature || item.label}</span>
                <span className="windows-kind">{KIND_LABEL[item.kind]}</span>
                <button
                  type="button"
                  className="windows-button"
                  aria-label={`Focus ${item.title || item.label}`}
                  onClick={() => run(() => focusWindow(item.label))}
                >
                  Focus
                </button>
                <button
                  type="button"
                  className="windows-button"
                  aria-label={`Close ${item.title || item.label}`}
                  onClick={() => run(() => closeWindow(item.label))}
                >
                  Close
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="windows-section" aria-label="Open a panel">
        <h2>Open a panel</h2>
        <p>
          A window is a full-size copy of the panel. A widget is a small window that stays on top of
          other apps.
        </p>
        <ul className="windows-list">
          {features.map((feature) => (
            <li key={feature.id}>
              <span className="windows-name">{feature.title}</span>
              <button
                type="button"
                className="windows-button"
                aria-label={`Open ${feature.title} as a window`}
                onClick={() => run(() => popOut(feature.id))}
              >
                Window
              </button>
              <button
                type="button"
                className="windows-button"
                aria-label={`Open ${feature.title} as a widget`}
                onClick={() => run(() => popOut(feature.id, { widget: true }))}
              >
                Widget
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
