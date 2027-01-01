import { type RefObject, useEffect } from "react";
import { useNarrow } from "../features/mobile/drawer";

/**
 * Brings a problem into view when it is reported. A page of Settings is longer
 * than a phone's screen, and says what went wrong below its controls: out of
 * sight, a press on a button would seem to do nothing.
 */
export function useAlertsInView(page: RefObject<HTMLElement | null>, open: boolean): void {
  const narrow = useNarrow();
  useEffect(() => {
    if (!open || !narrow || !page.current) return;
    const observer = new MutationObserver((changes) => {
      for (const change of changes) {
        const nodes = change.type === "characterData" ? [change.target] : [...change.addedNodes];
        for (const node of nodes) {
          const element = node instanceof Element ? node : node.parentElement;
          const alert = element?.closest("[role=alert]") ?? element?.querySelector("[role=alert]");
          if (!alert) continue;
          alert.scrollIntoView({ block: "nearest" });
          return;
        }
      }
    });
    observer.observe(page.current, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, [open, narrow, page]);
}
