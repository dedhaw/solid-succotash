import type { VerbContext } from "@sageox/attest";
import { clickText, read, see } from "./page.js";
import { openSettings } from "./shell.js";

// Settings -> Notifications (apps/desktop/src/features/notifications/Panel.tsx).

const PANEL = ".notify-panel";

export const verbs = {
  async sendTest(ctx: VerbContext): Promise<{ sent: boolean }> {
    await openSettings(ctx, "Notifications");
    await see(ctx, `${PANEL} .notify-actions`, "The Notifications panel loads");
    await clickText(
      ctx,
      { within: `${PANEL} .notify-actions`, candidates: "button", text: "Send test notification" },
      "Send a test notification",
    );
    await see(
      ctx,
      `${PANEL} .notify-actions [role="status"]`,
      "Workspace confirms the test was sent",
    );
    return { sent: true };
  },

  /** Whether the Recent list in Settings -> Notifications shows a notification with this title. */
  async recentShows(
    ctx: VerbContext,
    body: { title: string },
  ): Promise<{ listed: boolean; titles: string[] }> {
    const project = `(panel) => ({
      titles: Array.from(panel.querySelectorAll(".notify-history .notify-item-title")).map((item) => {
        const copy = item.cloneNode(true);
        for (const hidden of copy.querySelectorAll(".sr-only")) hidden.remove();
        return (copy.textContent ?? "").trim();
      }),
    })`;
    const found = await read<{ titles: string[] }>(ctx, PANEL, project, "Read the Recent list", {
      done: `(value) => value.titles.includes(${JSON.stringify(body.title)})`,
    });
    const titles = found?.titles ?? [];
    return { listed: titles.includes(body.title), titles };
  },
};

export const verbsMeta = {
  sendTest: { title: "Send a test notification from Settings" },
  recentShows: { title: "Look for a notification in the Recent list" },
};
