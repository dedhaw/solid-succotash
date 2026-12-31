/**
 * Whether this window is in macOS fullscreen. The window buttons (close,
 * minimise, zoom) slide away with the menu bar there, so the top bar stops
 * keeping room for them. Always false outside the desktop app.
 */
import { useEffect, useState } from "react";
import { isTauri } from "../../lib/daemon";

export function useFullscreen(): boolean {
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    (async () => {
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const current = getCurrentWindow();
        const read = async () => {
          const next = await current.isFullscreen();
          if (!cancelled) setFullscreen(next);
        };
        await read();
        // Entering and leaving fullscreen both resize the window.
        const stop = await current.onResized(() => {
          read().catch(() => {});
        });
        if (cancelled) stop();
        else unlisten = stop;
      } catch {
        // No window API (a phone, an older shell): keep the room.
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  return fullscreen;
}
