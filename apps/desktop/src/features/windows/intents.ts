/**
 * Carries cross-panel requests from a pop-out or widget to the main window.
 *
 * Features ask for another panel with a `window` CustomEvent (an agent's
 * terminal, a URL in the browser, a file in the editor). A `?view=<feature>`
 * window shows one panel, so nothing there is listening. This bridge forwards
 * such a request to the main window, which shows the panel, raises the event
 * again for it, and comes to the front.
 */
import { useShell, windowRole } from "../../app/store";
import { type WindowChannel, windowChannel } from "../../app/windowChannel";
import { isTauri } from "../../lib/daemon";
import { focusWindow } from "./api";

/** Request events, and the main-area feature that handles each. */
export const INTENTS: Record<string, string> = {
  "workspace:focus-terminal": "terminal",
  "workspace:open-url": "browser",
  "workspace:open-file": "editor",
};

interface IntentMessage {
  type: "intent";
  event: string;
  detail: unknown;
}

/** The feature this window shows on its own, or null in the main window. */
function singleView(): string | null {
  return new URLSearchParams(window.location.search).get("view") || null;
}

function focusMainWindow(): void {
  if (isTauri()) {
    focusWindow("main").catch(() => {});
    return;
  }
  try {
    // Browsers may ignore this; the main window still shows the panel.
    (window.opener as Window | null)?.focus();
  } catch {
    // A cross-origin opener: nothing to focus.
  }
}

/**
 * Starts the bridge in this window. Returns a function that stops it.
 * The view is read when a request arrives, not here.
 */
export function startIntentBridge(channel: WindowChannel = windowChannel): () => void {
  if (typeof window === "undefined") return () => {};

  const forward = (event: Event) => {
    const view = singleView();
    // The main window, and a window showing the wanted panel, handle it themselves.
    if (view === null || view === INTENTS[event.type]) return;
    const detail = (event as CustomEvent<unknown>).detail ?? null;
    channel.post({ type: "intent", event: event.type, detail } as IntentMessage);
    focusMainWindow();
  };
  for (const name of Object.keys(INTENTS)) window.addEventListener(name, forward);

  const unsubscribe = channel.subscribe((message) => {
    const sent = message as Partial<IntentMessage> | null;
    if (sent?.type !== "intent" || typeof sent.event !== "string") return;
    const feature = INTENTS[sent.event];
    // One window answers: the first workspace window, which is the one a
    // pop-out's worktree comes from. (A pop-out does not have the panel, and
    // another workspace window may be in another worktree.)
    if (!feature || singleView() !== null || windowRole() !== "main") return;
    // The panels are behind the welcome screen while no worktree is selected.
    useShell.getState().dismissWelcome();
    useShell.getState().setActiveMain(feature);
    window.dispatchEvent(new CustomEvent(sent.event, { detail: sent.detail }));
  });

  return () => {
    for (const name of Object.keys(INTENTS)) window.removeEventListener(name, forward);
    unsubscribe();
  };
}
