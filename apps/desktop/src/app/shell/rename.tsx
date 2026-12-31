/**
 * Renaming a tab in place: which tab's name is being typed, where (its tab in
 * the strip, or its row in the sidebar), and the field both draw. The name
 * itself is `tab.name`, set with `renameTab` (docs/ui-shell.md).
 */
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { findTab, type Tab, tabTitle } from "../workspace/model";
import { selectSolo, useWorkspace } from "../workspace/store";

export type RenamePlace = "strip" | "sidebar";

interface RenameState {
  /** The tab whose name is being typed, or null. */
  tabId: string | null;
  place: RenamePlace;
}

export const useRenaming = create<RenameState>(() => ({ tabId: null, place: "strip" }));

/** Whether a tab's name can be typed somewhere right now: a strip, or the sidebar. */
export function canRename(): boolean {
  const state = useWorkspace.getState();
  return !selectSolo(state) || state.repo !== null;
}

/**
 * Starts typing a name for a tab of the stage on screen. Without `place` it is
 * the tab strip, or the sidebar row when the tab's pane is alone and so has no
 * strip (the sidebar is opened for it). False when there is nowhere to type.
 */
export function startRename(tabId: string, place?: RenamePlace): boolean {
  const state = useWorkspace.getState();
  if (!findTab(state, (tab) => tab.id === tabId)) return false;
  let where = place;
  if (!where) {
    if (!selectSolo(state)) where = "strip";
    else if (state.repo !== null) where = "sidebar";
    else return false;
  }
  if (where === "sidebar") {
    if (state.repo === null) return false;
    state.setSidebarOpen(true);
  }
  useRenaming.setState({ tabId, place: where });
  return true;
}

export function stopRename(): void {
  if (useRenaming.getState().tabId !== null) useRenaming.setState({ tabId: null });
}

/** True while this tab's name is being typed in `place`. */
export function useIsRenaming(tabId: string, place: RenamePlace): boolean {
  return useRenaming((state) => state.tabId === tabId && state.place === place);
}

/**
 * The field a tab's name is typed in. Enter, or leaving the field, keeps the
 * name; Escape leaves it as it was; an empty name goes back to the one the
 * tab gives itself. `onDone` runs once the field is finished with, `kept`
 * saying whether by the keyboard (so the caller can hand the focus back).
 */
export function RenameField({
  tab,
  className,
  placeholder,
  onDone,
}: {
  tab: Tab;
  className: string;
  /** The tab's automatic name, shown while the field is empty. */
  placeholder: string;
  onDone?: (byKey: boolean) => void;
}) {
  const [value, setValue] = useState(() => tabTitle(tab) ?? "");
  const field = useRef<HTMLInputElement>(null);
  const finished = useRef(false);

  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);

  const finish = (keep: boolean, byKey: boolean) => {
    if (finished.current) return;
    finished.current = true;
    if (keep) {
      const typed = value.trim();
      // The automatic name typed back is no name: the tab keeps naming itself.
      const name = typed === "" || (typed === tab.title && !tab.name) ? null : typed;
      if ((tab.name ?? null) !== name) useWorkspace.getState().renameTab(tab.id, name);
    }
    stopRename();
    onDone?.(byKey);
  };

  return (
    <input
      ref={field}
      className={className}
      value={value}
      placeholder={placeholder}
      aria-label="Tab name"
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      autoComplete="off"
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onBlur={() => {
        // Leaving for another app is not done naming.
        if (document.hasFocus()) finish(true, false);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        // The Return that picks a word while typing Japanese or Chinese.
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Enter") {
          event.preventDefault();
          finish(true, true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish(false, true);
        }
      }}
    />
  );
}
