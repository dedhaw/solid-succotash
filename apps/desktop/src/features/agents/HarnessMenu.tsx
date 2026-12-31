/**
 * The harness menu of one agent tab: every provider the daemon knows, the
 * current one checked, the ones that are not installed or signed out marked.
 * It opens upwards from the selector on the text bar when the tab is alone,
 * and in the pane's top-left corner (under the tab) otherwise.
 */
import { Check } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Loader } from "../../app/ui/Loader";
import { useAgentData } from "./agentData";
import type { Provider } from "./types";

/** How long the menu stays in the document to fade out. */
const LEAVE_MS = 130;

/** What a provider's row says after its name, if anything. */
export function providerNote(provider: Provider): string | null {
  if (!provider.installed) return "Not installed";
  if (provider.auth === "signed_out") return "Signed out";
  return null;
}

export interface HarnessMenuProps {
  tabId: string;
  placement: "up" | "down";
  /** Id of the provider in use. */
  current: string;
  /** False while a turn runs: the harness cannot change under it. */
  canChange: boolean;
  onPick: (provider: Provider) => void;
  /** A harness was chosen (the one in use too): the menu is closing and focus needs a home. */
  onDone?: () => void;
}

export function HarnessMenu({
  tabId,
  placement,
  current,
  canChange,
  onPick,
  onDone,
}: HarnessMenuProps) {
  const open = useAgentData((state) => state.menu === tabId);
  const providers = useAgentData((state) => state.providers);
  const closeMenu = useAgentData((state) => state.closeMenu);
  const loadProviders = useAgentData((state) => state.loadProviders);
  const menu = useRef<HTMLDivElement>(null);
  // Kept for a moment after closing, so it can fade out.
  const [shown, setShown] = useState(open);

  useEffect(() => {
    if (open) {
      setShown(true);
      return;
    }
    const timer = setTimeout(() => setShown(false), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    // Installed and signed-in states change outside the app: look again.
    void loadProviders();
    const marked = `[data-ag-menu="${tabId}"]`;
    const away = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest?.(marked)) closeMenu();
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const inside = menu.current?.contains(document.activeElement) ?? false;
      closeMenu();
      // Focus goes back to whatever opened the menu.
      if (!inside) return;
      // The tab's own button, or the selector on the text bar: whichever is in use.
      for (const button of document.querySelectorAll<HTMLElement>(`button${marked}`)) {
        button.focus();
        if (document.activeElement === button) break;
      }
    };
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, tabId, closeMenu, loadProviders]);

  // Opened: the keyboard starts on the current harness.
  useEffect(() => {
    if (!open || !shown) return;
    const items = menu.current?.querySelectorAll<HTMLElement>(".ws-menu-item:not(:disabled)");
    const checked = menu.current?.querySelector<HTMLElement>(
      '[aria-checked="true"]:not(:disabled)',
    );
    (checked ?? items?.[0])?.focus();
  }, [open, shown]);

  if (!open && !shown) return null;

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step =
      event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowUp"
          ? -1
          : event.key === "Home"
            ? 0
            : null;
    if (step === null && event.key !== "End") return;
    const items = [
      ...(menu.current?.querySelectorAll<HTMLElement>(".ws-menu-item:not(:disabled)") ?? []),
    ];
    if (items.length === 0) return;
    event.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      event.key === "End"
        ? items.length - 1
        : step === 0
          ? 0
          : (at + (step ?? 0) + items.length) % items.length;
    items[next]?.focus();
  };

  return (
    <div
      ref={menu}
      className={`ws-menu ag-menu ag-menu-${placement}${open ? "" : " ag-closing"}`}
      role="menu"
      aria-label="Agent harness"
      data-ag-menu={open ? tabId : undefined}
      onKeyDown={move}
    >
      {providers === null ? (
        <div className="ag-menu-empty">
          <Loader size="inline" label="Loading" />
        </div>
      ) : providers.length === 0 ? (
        <div className="ag-menu-empty">No agents found</div>
      ) : (
        providers.map((provider) => {
          const on = provider.id === current;
          const note = providerNote(provider);
          return (
            <button
              key={provider.id}
              type="button"
              className="ws-menu-item"
              role="menuitemradio"
              aria-checked={on}
              disabled={!provider.installed || (!canChange && !on)}
              onClick={() => {
                closeMenu();
                if (!on) onPick(provider);
                onDone?.();
              }}
            >
              <span className="ag-menu-dot" />
              <span className="ag-menu-name">{provider.name}</span>
              {note ? <span className="ag-menu-note">{note}</span> : null}
              {on ? <Check size={14} aria-hidden="true" /> : null}
            </button>
          );
        })
      )}
    </div>
  );
}
