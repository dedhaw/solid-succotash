/**
 * The model menu of one agent tab: a section for each provider that is
 * installed and not signed out, and in it the provider's default and the
 * models chosen for the menu: three of those its CLI lists, until more are
 * added under Settings > Accounts. The row of the tab's provider and model
 * is checked, and is there whatever was chosen.
 * It opens upwards from the selector on the text bar, and in the pane's
 * top-left corner (under the tab) from the tab's button. An agent with the
 * whole stage under a tab strip has both buttons, and the menu opens beside
 * the one pressed.
 */
import { Check } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useShell } from "../../app/store";
import { Loader } from "../../app/ui/Loader";
import { AgentLogo } from "./AgentLogo";
import { useAgentData } from "./agentData";
import { useMenuRoom } from "./menuRoom";
import { type AgentModel, menuModels, type ProviderModels } from "./types";

/** How long the menu stays in the document to fade out. */
const LEAVE_MS = 130;

export interface ModelMenuProps {
  tabId: string;
  placement: "up" | "down";
  /** The provider in use and its model. A null model is the provider's default. */
  current: { provider: string; model: string | null };
  /**
   * False while a chat is being started and is not there yet. A turn that
   * runs does not count: the model changes under it, and another harness
   * leaves the chat to finish it.
   */
  canChange: boolean;
  /** Another row than the checked one was chosen. A null model is the provider's default. */
  onPick: (provider: ProviderModels, model: AgentModel | null) => void;
  /** A row was chosen (the checked one too): the menu is closing and focus needs a home. */
  onDone?: () => void;
}

export function ModelMenu({
  tabId,
  placement,
  current,
  canChange,
  onPick,
  onDone,
}: ModelMenuProps) {
  const open = useAgentData((state) => state.menu === tabId);
  const models = useAgentData((state) => state.models);
  const closeMenu = useAgentData((state) => state.closeMenu);
  const loadProviders = useAgentData((state) => state.loadProviders);
  const loadModels = useAgentData((state) => state.loadModels);
  const loaded = models !== null;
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
    // Installed and signed-in states change outside the app, and with them
    // the models there are: look again.
    void loadProviders();
    void loadModels();
    const marked = `[data-ag-menu="${tabId}"]`;
    const away = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest?.(marked)) closeMenu();
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const inside = menu.current?.contains(document.activeElement) ?? false;
      // This Escape is the menu's: nothing behind it (the tray) closes with it.
      event.preventDefault();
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
  }, [open, tabId, closeMenu, loadProviders, loadModels]);

  useMenuRoom(menu, shown && placement === "up");

  // Opened, or its rows have come: the keyboard starts on the current model,
  // which a long menu scrolls to.
  useEffect(() => {
    if (!open || !shown || !loaded) return;
    const items = menu.current?.querySelectorAll<HTMLElement>(".ws-menu-item:not(:disabled)");
    const checked = menu.current?.querySelector<HTMLElement>(
      '[aria-checked="true"]:not(:disabled)',
    );
    const first = checked ?? items?.[0];
    first?.focus({ preventScroll: true });
    // Not under a section's header, which stays at the top.
    first?.scrollIntoView?.({ block: "center" });
  }, [open, shown, loaded]);

  if (!open && !shown) return null;

  const inMenu = (section: ProviderModels) =>
    menuModels(section, section.provider === current.provider ? current.model : null);
  const more = models?.some((section) => inMenu(section).length < section.models.length) ?? false;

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

  const row = (section: ProviderModels, model: AgentModel | null) => {
    const on =
      section.provider === current.provider && (model?.id ?? null) === (current.model ?? null);
    return (
      <button
        key={model?.id ?? ""}
        type="button"
        className="ws-menu-item"
        role="menuitemradio"
        aria-checked={on}
        // The note is the default's model: read as one name, not run together.
        aria-label={
          !model && section.default_label ? `Default, ${section.default_label}` : undefined
        }
        title={model?.description ?? undefined}
        disabled={!canChange && !on}
        onClick={() => {
          closeMenu();
          if (!on) onPick(section, model);
          onDone?.();
        }}
      >
        <span className="ag-menu-dot" />
        <span className="ag-menu-name">{model ? model.name : "Default"}</span>
        {!model && section.default_label ? (
          <span className="ag-menu-note">{section.default_label}</span>
        ) : null}
        {on ? <Check size={14} aria-hidden="true" /> : null}
      </button>
    );
  };

  return (
    <div
      ref={menu}
      className={`ws-menu ag-menu ag-menu-${placement}${open ? "" : " ag-closing"}`}
      role="menu"
      aria-label="Agent model"
      data-ag-menu={open ? tabId : undefined}
      onKeyDown={move}
    >
      {models === null ? (
        <div className="ag-menu-empty">
          <Loader size="inline" label="Loading" />
        </div>
      ) : models.length === 0 ? (
        <>
          <div className="ag-menu-empty">No agents available</div>
          <button
            type="button"
            className="ws-menu-item"
            role="menuitem"
            onClick={() => {
              closeMenu();
              useShell.getState().openSettings("accounts");
            }}
          >
            Sign in under Settings &gt; Accounts
          </button>
        </>
      ) : (
        models.map((section) => {
          const head = `ag-menu-${tabId}-${section.provider}`;
          return (
            // biome-ignore lint/a11y/useSemanticElements: a group of menu items, not of form fields
            <div
              key={section.provider}
              className="ag-menu-group"
              role="group"
              aria-labelledby={head}
            >
              <div className="ag-menu-head" id={head}>
                <AgentLogo name={section.name} size={14} />
                <span className="ag-menu-name">{section.name}</span>
              </div>
              {row(section, null)}
              {inMenu(section).map((model) => row(section, model))}
            </div>
          );
        })
      )}
      {more ? (
        <button
          type="button"
          className="ws-menu-item ag-menu-more"
          role="menuitem"
          onClick={() => {
            closeMenu();
            useShell.getState().openSettings("accounts");
          }}
        >
          More models…
        </button>
      ) : null}
    </div>
  );
}
