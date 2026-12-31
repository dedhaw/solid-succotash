import type { VerbContext } from "@sageox/attest";
import { daemonFacts } from "../daemon/api.js";
import { click, clickText, open, read, see, textOf } from "./page.js";

// The app shell: loading Workspace, the connection status in the top bar, the
// main tabs and the Settings dialog. Feature panels have their own modules.

export const verbs = {
  /**
   * The shared starting point of almost every scenario: Workspace is open in
   * this browser and already talking to the machine.
   *
   * It seeds the connection the way the app itself remembers one (the
   * `workspace.daemon` entry in localStorage, see apps/desktop/src/lib/daemon.ts)
   * instead of clicking through the connect screen, which has its own
   * scenario in connection.feature.
   */
  async openConnected(ctx: VerbContext): Promise<{ connected: boolean }> {
    const { url, token } = daemonFacts(ctx);
    await open(ctx, "Open Workspace");
    const saved = JSON.stringify(JSON.stringify({ url, token }));
    // The one place the suite writes to the page: test setup, not a user action.
    const stored = await read<{ stored: boolean }>(
      ctx,
      "body",
      `() => { localStorage.setItem("workspace.daemon", ${saved}); return { stored: true }; }`,
      "Remember the machine in this browser (seeded connection)",
      { highlight: false },
    );
    if (!stored?.stored) throw new Error("Could not seed the saved connection.");
    await open(ctx, "Load Workspace with the saved connection");
    await see(ctx, ".topbar .status.status-online", "Workspace reaches the daemon");
    return { connected: true };
  },

  /** Reads the connection status the top bar shows ("Connected", "Daemon offline", ...). */
  async connectionStatus(ctx: VerbContext): Promise<{ status: string; connected: boolean }> {
    const online = await see(ctx, ".topbar .status.status-online", "Status turns to connected", {
      optional: true,
    });
    const status = (await textOf(ctx, ".topbar .status", "Read the connection status")) ?? "";
    return { status, connected: online && status === "Connected" };
  },

  /** Brings one of the main tabs (Terminal, Editor, Browser, ...) to the front. */
  async showMainTab(ctx: VerbContext, body: { tab: string }): Promise<{ shown: boolean }> {
    await showMainTab(ctx, body.tab);
    return { shown: true };
  },

  /** Opens Settings on one of its panels (Notifications, Machines, Connection, ...). */
  async openSettings(ctx: VerbContext, body: { panel: string }): Promise<{ opened: boolean }> {
    await openSettings(ctx, body.panel);
    return { opened: true };
  },
};

export async function showMainTab(ctx: VerbContext, tab: string): Promise<void> {
  await clickText(
    ctx,
    { within: ".main .tabs", candidates: '[role="tab"]', text: tab },
    `Switch to the ${tab} tab`,
  );
}

export async function openSettings(ctx: VerbContext, panel: string): Promise<void> {
  await clickText(
    ctx,
    // By its name, wherever the shell puts it: it has lived in the top bar
    // and now sits at the foot of the sidebar.
    { within: ".shell", candidates: "button", text: "Settings" },
    "Open Settings",
  );
  await see(ctx, '[role="dialog"][aria-label="Settings"]', "Settings opens");
  await clickText(
    ctx,
    { within: ".settings-nav", candidates: "button", text: panel },
    `Choose ${panel} in Settings`,
  );
}

export async function closeSettings(ctx: VerbContext): Promise<void> {
  await click(ctx, ".settings-close", "Close Settings");
}

export const verbsMeta = {
  openConnected: { title: "Open Workspace, already connected to the machine" },
  connectionStatus: { title: "Read the connection status in the top bar" },
  showMainTab: { title: "Switch the main area to a tab" },
  openSettings: { title: "Open a Settings panel" },
};
