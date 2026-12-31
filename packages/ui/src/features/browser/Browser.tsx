/**
 * The Browser panel of a pop-out window (`?view=browser`): one page, with the
 * same address row as a browser tab. In a workspace window browser pages are
 * pane tabs (tab.tsx) and this is not used.
 */
import { useEffect, useRef, useState } from "react";
import { BrowserView, type BrowserViewHandle } from "./BrowserView";

export function Browser() {
  // Webview names are app-wide; there can be several pop-outs.
  const [id] = useState(
    () => `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
  );
  const view = useRef<BrowserViewHandle>(null);

  // Other features ask for a page with `workspace:open-url`.
  useEffect(() => {
    const onOpen = (event: Event) => {
      const url = (event as CustomEvent<{ url?: unknown }>).detail?.url;
      if (typeof url === "string") view.current?.open(url);
    };
    window.addEventListener("workspace:open-url", onOpen);
    return () => window.removeEventListener("workspace:open-url", onOpen);
  }, []);

  return (
    <BrowserView
      ref={view}
      id={id}
      initialUrl=""
      visible
      focused
      // A window holds one page: a link that asks for a new one opens here.
      onOpen={(url) => view.current?.open(url)}
    />
  );
}
