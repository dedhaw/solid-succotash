import type { VerbContext } from "@sageox/attest";
import { read, see } from "./page.js";
import { openSettings } from "./shell.js";

// The history list in Settings -> Notifications, one entry at a time
// (apps/desktop/src/features/notifications/Panel.tsx). Scenarios share the
// daemon's history, so every verb here looks only at the entry it was given.

const PANEL = ".notify-panel";

type State = "unread" | "read" | "missing";

/** Reads how the entry with this title is shown, waiting for it to be `wanted`. */
async function stateOf(
  ctx: VerbContext,
  title: string,
  wanted: State,
  label: string,
): Promise<State> {
  const project = `(panel) => {
    const item = Array.from(panel.querySelectorAll(".notify-history .notify-item")).find((entry) => {
      const copy = entry.querySelector(".notify-item-title")?.cloneNode(true);
      if (!copy) return false;
      for (const hidden of copy.querySelectorAll(".sr-only")) hidden.remove();
      return (copy.textContent ?? "").trim() === ${JSON.stringify(title)};
    });
    return {
      state: !item ? "missing" : item.classList.contains("notify-unread") ? "unread" : "read",
    };
  }`;
  const found = await read<{ state: State }>(ctx, PANEL, project, label, {
    done: `(value) => value.state === ${JSON.stringify(wanted)}`,
    highlight: false,
  });
  return found?.state ?? "missing";
}

export const verbs = {
  /** Opens the notification history: Settings, Notifications. */
  async openHistory(ctx: VerbContext): Promise<{ open: boolean }> {
    await openSettings(ctx, "Notifications");
    await see(ctx, `${PANEL} .notify-actions`, "The Notifications panel loads");
    return { open: true };
  },

  /** Waits for the entry to turn up in the open history, listed as unread. */
  async shownAsUnread(ctx: VerbContext, body: { title: string }): Promise<{ state: State }> {
    return { state: await stateOf(ctx, body.title, "unread", "Find the unread notification") };
  },

  /**
   * How the entry is shown in the page as it stands: the verb never reloads
   * or reopens anything, so only the page keeping itself in step gets it to
   * "read".
   */
  async shownAsRead(ctx: VerbContext, body: { title: string }): Promise<{ state: State }> {
    return { state: await stateOf(ctx, body.title, "read", "Wait for it to be shown as read") };
  },
};

export const verbsMeta = {
  openHistory: { title: "Open the notification history" },
  shownAsUnread: { title: "Find a notification listed as unread in the history" },
  shownAsRead: { title: "Look at how a notification is shown in the history" },
};
