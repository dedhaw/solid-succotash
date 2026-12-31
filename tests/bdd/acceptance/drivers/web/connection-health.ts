import { createServer } from "node:net";
import type { VerbContext } from "@sageox/attest";
import { open, read, see } from "./page.js";
import { connected } from "./shell.js";

// What the top bar says about the machine when the machine is not there:
// the status next to the worktree name (apps/desktop/src/app/App.tsx).
//
// "Not there" is played by a listener inside the session, next to the browser:
// it accepts a connection and then says nothing, which is what a mesh address
// does with the VPN off. No other machine is involved.

const STATUS = ".topbar .status";
const CONNECT_SCREEN = ".connect-screen";

/** How long the status is watched for a relapse. Longer than two health checks. */
const WATCH_MS = 13_000;
/** A machine that "answers too late" drops each connection after this long. */
const LATE_MS = 8_000;

/**
 * Starts a machine that never answers. With `dropAfterMs` every connection is
 * cut after that long, so a request to it fails late instead of never.
 */
function silentMachine(dropAfterMs?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => {
      socket.on("error", () => {});
      if (dropAfterMs !== undefined) setTimeout(() => socket.destroy(), dropAfterMs).unref();
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      // The session ends with the scenario; do not hold it open for this.
      server.unref();
      if (address && typeof address === "object") resolve(`http://127.0.0.1:${address.port}`);
      else reject(new Error("The silent machine got no port."));
    });
  });
}

/** Opens Workspace in a browser that remembers `url` as its machine. */
async function openRemembering(ctx: VerbContext, url: string): Promise<void> {
  await open(ctx, "Open Workspace");
  const saved = JSON.stringify(JSON.stringify({ url }));
  // Test setup, not a user action: the same entry the app itself writes.
  const stored = await read<{ stored: boolean }>(
    ctx,
    "body",
    `() => { localStorage.setItem("workspace.daemon", ${saved}); return { stored: true }; }`,
    "Remember a machine in this browser (seeded connection)",
    { highlight: false },
  );
  if (!stored?.stored) throw new Error("Could not seed the remembered machine.");
  await open(ctx, "Load Workspace with the remembered machine");
}

export const verbs = {
  /** A device whose remembered machine accepts the connection and never says a word. */
  async openWithSilentMachine(ctx: VerbContext): Promise<{ opened: boolean }> {
    await openRemembering(ctx, await silentMachine());
    await see(ctx, STATUS, "The top bar shows a connection status");
    return { opened: true };
  },

  /**
   * A device whose remembered machine fails each request only after a long
   * wait, so checks of it are still under way when the user gives up on it.
   */
  async openWithLateMachine(ctx: VerbContext): Promise<{ asked: boolean }> {
    await openRemembering(ctx, await silentMachine(LATE_MS));
    await see(ctx, CONNECT_SCREEN, "Workspace says it cannot reach the machine");
    return { asked: true };
  },

  /** Waits for the top bar to give up on the machine. */
  async reportsOffline(ctx: VerbContext): Promise<{ offline: boolean; status: string }> {
    const found = await read<{ text: string }>(
      ctx,
      STATUS,
      `(element) => ({ text: (element.textContent ?? "").trim() })`,
      "Read the connection status",
      { done: `(value) => value.text === "Daemon offline"`, waitMs: 12_000 },
    );
    const status = found?.text ?? "";
    return { offline: status === "Daemon offline", status };
  },

  /**
   * Watches the status for a while after it turned to connected and reports
   * everything it said in that time: a late answer about the machine the user
   * left must not show up as "Daemon offline".
   */
  async staysConnected(ctx: VerbContext): Promise<{ steady: boolean; statuses: string[] }> {
    // Connected, the status draws nothing: it is read, not waited to be seen.
    await connected(ctx, "Status turns to connected");
    const watch = `async () => {
      const said = [];
      const until = Date.now() + ${WATCH_MS};
      while (Date.now() < until) {
        const text = (document.querySelector(${JSON.stringify(STATUS)})?.textContent ?? "").trim();
        if (said[said.length - 1] !== text) said.push(text);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return { said };
    }`;
    const watched = await read<{ said: string[] }>(
      ctx,
      STATUS,
      watch,
      "Watch the connection status for a while",
      { done: "() => true", waitMs: WATCH_MS + 5_000 },
    );
    const statuses = watched?.said ?? [];
    return { steady: statuses.length === 1 && statuses[0] === "Connected", statuses };
  },
};

export const verbsMeta = {
  openWithSilentMachine: { title: "Open Workspace remembering a machine that never answers" },
  openWithLateMachine: { title: "Open Workspace remembering a machine that answers too late" },
  reportsOffline: { title: "Wait for the status to say the machine is offline" },
  staysConnected: { title: "Watch that the status stays connected" },
};
