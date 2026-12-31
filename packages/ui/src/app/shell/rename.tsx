/**
 * Renaming a tab in place: which tab's name is being typed, where (its tab in
 * the strip, or its row in the sidebar), and the field both draw. A lone agent
 * tab has neither, so its strip shows for as long as its name is typed. The name
 * itself is `tab.name`, set with `renameTab` (docs/ui-shell.md).
 */
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";
import { NARROW_QUERY, revealSidebar } from "../../features/mobile/drawer";
import { findTab, type Tab, tabTitle } from "../workspace/model";
import { everyTab, selectSolo, useWorkspace } from "../workspace/store";

export type RenamePlace = "strip" | "sidebar";

interface RenameState {
  /** The tab whose name is being typed, or null. */
  tabId: string | null;
  place: RenamePlace;
  /** What has been typed so far; null until a key was pressed. */
  draft: string | null;
  /** What the field started with: typed back, nothing changed. */
  initial: string;
}

export const useRenaming = create<RenameState>(() => ({
  tabId: null,
  place: "strip",
  draft: null,
  initial: "",
}));

/** Whether a tab's name can be typed somewhere right now: a strip, or the sidebar. */
export function canRename(): boolean {
  const state = useWorkspace.getState();
  return !selectSolo(state) || state.repo !== null;
}

const isNarrow = () => window.matchMedia?.(NARROW_QUERY).matches ?? false;

/**
 * Starts typing a name for a tab of the stage on screen. Without `place` it is
 * the tab strip, or the sidebar row when the tab's pane is alone and so has no
 * strip (the sidebar, or on a narrow screen its drawer, is opened for it). A
 * wide window's sidebar does not list agents: a lone one is renamed in its
 * strip, which comes out for it (Stage.tsx, `useNamingInStrip`). False when
 * there is nowhere to type.
 */
export function startRename(tabId: string, place?: RenamePlace): boolean {
  const state = useWorkspace.getState();
  const tab = findTab(state, (candidate) => candidate.id === tabId)?.tab;
  if (!tab) return false;
  let where = place;
  if (!where) {
    if (!selectSolo(state)) where = "strip";
    else if (state.repo === null) return false;
    else where = tab.kind === "agent" && !isNarrow() ? "strip" : "sidebar";
  }
  if (where === "sidebar") {
    if (state.repo === null) return false;
    revealSidebar();
  }
  useRenaming.setState({
    tabId,
    place: where,
    draft: null,
    initial: tabTitle(tab) ?? "",
  });
  return true;
}

/**
 * Done typing. `keep`: what was typed becomes the tab's name (an empty name,
 * or the automatic one typed back, clears it, so the tab keeps naming itself).
 */
export function endRename(keep: boolean): void {
  const { tabId, draft, initial } = useRenaming.getState();
  if (tabId === null) return;
  useRenaming.setState({ tabId: null, draft: null });
  // Untouched, or typed back to what it said: the tab's automatic name may
  // have changed meanwhile (a terminal's follows its command), and that old
  // one must not become a name the user gave.
  if (!keep || draft === null || draft.trim() === initial.trim()) return;
  const workspace = useWorkspace.getState();
  const tab = everyTab(workspace).find((candidate) => candidate.id === tabId);
  if (!tab) return;
  const typed = draft.trim();
  const name = typed === "" || (typed === tab.title && !tab.name) ? null : typed;
  if ((tab.name ?? null) !== name) workspace.renameTab(tabId, name);
}

export function stopRename(): void {
  endRename(false);
}

// The field goes with its tab: when another workspace is selected, the tab
// closes, or its pane is left alone and loses its strip, the field is gone
// without a blur. What was typed is kept, and nothing comes back later.
useWorkspace.subscribe((state, previous) => {
  const { tabId, place } = useRenaming.getState();
  if (tabId === null) return;
  if (state.panes === previous.panes && state.workspaceId === previous.workspaceId) return;
  const shown = findTab(state, (tab) => tab.id === tabId) !== undefined;
  // A strip that was out only for the name (a lone agent) is not lost by this change.
  const lostStrip = place === "strip" && selectSolo(state) && !selectSolo(previous);
  if (shown && !lostStrip) return;
  endRename(true);
});

/** True while a name is being typed in a tab strip: a lone pane shows its strip for it. */
export function useNamingInStrip(): boolean {
  return useRenaming((state) => state.tabId !== null && state.place === "strip");
}

/** True while this tab's name is being typed in `place`. */
export function useIsRenaming(tabId: string, place: RenamePlace): boolean {
  return useRenaming((state) => state.tabId === tabId && state.place === place);
}

/**
 * The field a tab's name is typed in. Enter, or leaving the field, keeps the
 * name; Escape leaves it as it was; an empty name goes back to the one the
 * tab gives itself. `onDone` runs once the field is finished with, `byKey`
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
  /** The tab's automatic name: shown while the field is empty, and what the field is called. */
  placeholder: string;
  onDone?: (byKey: boolean) => void;
}) {
  const [value, setValue] = useState(() => useRenaming.getState().initial);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);

  const finish = (keep: boolean, byKey: boolean) => {
    if (useRenaming.getState().tabId !== tab.id) return;
    endRename(keep);
    onDone?.(byKey);
  };

  return (
    <input
      ref={field}
      className={className}
      value={value}
      placeholder={placeholder}
      aria-label={`Name for ${tabTitle(tab) ?? placeholder}`}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      autoComplete="off"
      onChange={(event) => {
        setValue(event.target.value);
        useRenaming.setState({ draft: event.target.value });
      }}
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
