/**
 * What is drawn over the workspace, and who has the keyboard because of it.
 *
 * Whatever covers a view (Settings, the palette, a dialog, a dropped-down
 * menu, the phone's drawer) says so with `useCover`. That does the rest:
 *
 * - the keyboard moves into the cover, unless it has a field that took it;
 * - the shell makes what is behind it `inert` (App.tsx), so no key, press or
 *   `focus()` call reaches it. It stays mounted and goes on updating;
 * - app shortcuts that act on what is behind are off (`Command.over`);
 * - on close the keyboard goes back to what had it, or, when that is gone or
 *   was nothing, to the view in front.
 */
import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { create } from "zustand";

/**
 * - `dialog`: over the whole window. `palette`: that, and it has its own keys.
 * - `settings`: over all but the top bar.
 * - `drawer`, `opening`: over the stage (and the welcome screen).
 * - `menu`: over part of a view, which stays in use: a press there closes it.
 */
export type CoverKind = "dialog" | "palette" | "settings" | "drawer" | "opening" | "menu";

interface Cover {
  id: number;
  kind: CoverKind;
  element: HTMLElement | null;
  /** What had the keyboard when it opened. */
  before: Element | null;
}

interface CoverState {
  /** Open covers, the one on top last. */
  covers: Cover[];
  /** Set when the one on top closed, until the keyboard has been given back. */
  closed: Cover | null;
}

export const useCovers = create<CoverState>(() => ({ covers: [], closed: null }));

/** True while a cover of one of these kinds is open. */
export function useCovered(...kinds: CoverKind[]): boolean {
  return useCovers((state) => state.covers.some((cover) => kinds.includes(cover.kind)));
}

/** The cover on top: the one an Escape is for. */
export function topCover(): CoverKind | null {
  return useCovers.getState().covers.at(-1)?.kind ?? null;
}

let nextId = 0;

/** Says that `element` covers what is behind it while `open`. */
export function useCover(
  kind: CoverKind,
  open: boolean,
  element: RefObject<HTMLElement | null>,
): void {
  // Read while rendering: a field with `autoFocus` has the keyboard before any effect runs.
  const before = useRef<Element | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current) before.current = document.activeElement;
  wasOpen.current = open;

  useLayoutEffect(() => {
    if (!open) return;
    nextId += 1;
    const cover: Cover = {
      id: nextId,
      kind,
      element: element.current,
      before: before.current,
    };
    // The loader is drawn under every other cover, also under one that was open before it.
    const under = kind === "opening" ? useCovers.getState().covers[0] : undefined;
    if (under) cover.before = under.before;
    useCovers.setState(({ covers }) => ({
      covers: under
        ? [cover, { ...under, before: cover.element }, ...covers.slice(1)]
        : [...covers, cover],
      closed: null,
    }));
    // Only while open: a press on a sidebar that can always take the focus would take it from the view.
    const reachable = cover.element?.hasAttribute("tabindex");
    if (!reachable) cover.element?.setAttribute("tabindex", "-1");
    cover.element?.setAttribute("data-cover", kind);
    if (!under && !cover.element?.contains(document.activeElement)) focus(cover.element);
    return () => {
      cover.element?.removeAttribute("data-cover");
      if (!reachable) cover.element?.removeAttribute("tabindex");
      remove(cover.id);
    };
  }, [kind, open, element]);
}

function remove(id: number): void {
  useCovers.setState(({ covers, closed }) => {
    const at = covers.findIndex((cover) => cover.id === id);
    const gone = covers[at];
    if (!gone) return {};
    const left = covers.filter((cover) => cover !== gone);
    const above = left[at];
    if (!above) return { covers: left, closed: gone };
    // It closed under another one, which now returns the keyboard further back.
    left[at] = { ...above, before: gone.before };
    return { covers: left, closed };
  });
}

/** True when `element` has the keyboard afterwards. */
function focus(element: Element | null): boolean {
  if (!(element instanceof HTMLElement) || element === document.body) return false;
  if (!element.isConnected || element.closest("[inert]")) return false;
  element.focus({ preventScroll: true });
  return document.activeElement === element;
}

/** Where typing goes in the view in front: a terminal, an agent's text bar, an editor. */
const TYPING = ".xterm-helper-textarea, .ag-input, .cm-content";

function giveBack({ element, before }: Cover): void {
  const now = document.activeElement;
  const claimed =
    now && now !== document.body && !element?.contains(now) && !now.closest("[inert]");
  // Something else took the keyboard as the cover closed: it keeps it.
  if (claimed || focus(before)) return;
  const under = useCovers.getState().covers.at(-1);
  if (under) {
    focus(under.element);
    return;
  }
  // On a touch screen this would bring up the keyboard unasked.
  if (window.matchMedia?.("(pointer: coarse)").matches) return;
  const front = document.querySelector(".st-panes:not(.st-parked) .st-focused .st-view.st-on");
  focus(front?.querySelector(TYPING) ?? null);
}

/**
 * Gives the keyboard back when a cover closes. Mounted once per window, by the
 * command layer. A layout effect: what was behind is no longer inert by then,
 * and a command picked in the palette has not run yet, so it can still move
 * the keyboard itself.
 */
export function useKeyboardReturn(): void {
  const closed = useCovers((state) => state.closed);
  useLayoutEffect(() => {
    if (!closed) return;
    useCovers.setState({ closed: null });
    giveBack(closed);
  }, [closed]);
  useEffect(() => {
    document.addEventListener("focusout", dropSelection);
    return () => document.removeEventListener("focusout", dropSelection);
  }, []);
}

/**
 * WebKit, and so the Mac app, types into the text that holds the selection
 * even when a button or a menu has the focus. So text that loses the focus
 * loses the selection too. The editor keeps its own and puts it back.
 */
function dropSelection(event: FocusEvent): void {
  const text = event.target;
  if (!(text instanceof HTMLElement) || text.getAttribute("contenteditable") !== "true") return;
  setTimeout(() => {
    // Still the active element when only the window lost the focus.
    if (text.contains(document.activeElement)) return;
    const selection = document.getSelection();
    if (selection?.anchorNode && text.contains(selection.anchorNode)) selection.removeAllRanges();
  }, 0);
}
