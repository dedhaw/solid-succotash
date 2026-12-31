import type { VerbContext } from "@sageox/attest";
import { click, fill, read, see } from "./page.js";
import { openSettings } from "./shell.js";

// Settings -> Relay (apps/desktop/src/features/relay/RelayPanel.tsx).

const PANEL = "section.relay";
// On the machine that runs the daemon, which is the one that dials. Nothing
// listens on the discard port.
const ABSENT_RELAY = "http://127.0.0.1:9";
const REASON = "could not reach the relay";

export const verbs = {
  async connectToAbsentRelay(ctx: VerbContext): Promise<{ asked: boolean }> {
    await openSettings(ctx, "Relay");
    await see(ctx, `${PANEL} form`, "The Relay panel loads");
    await fill(ctx, `${PANEL} input[type="url"]`, ABSENT_RELAY, "Enter the relay address");
    await click(ctx, `${PANEL} button[type="submit"]`, "Ask to connect");
    return { asked: true };
  },

  /** What the Relay panel says after a connection attempt that cannot succeed. */
  async explainsUnreachable(
    ctx: VerbContext,
  ): Promise<{ explained: boolean; connected: boolean; offered: boolean; said: string }> {
    const project = `(panel) => ({
      state: panel.querySelector(".relay-state")?.getAttribute("data-state") ?? "",
      said: (panel.querySelector(".relay-state")?.parentElement?.textContent ?? "").trim(),
      offered: panel.querySelector(".relay-card") !== null,
    })`;
    const found = await read<{ state: string; said: string; offered: boolean }>(
      ctx,
      PANEL,
      project,
      "Read what the Relay panel says",
      { done: `(value) => value.said.includes(${JSON.stringify(REASON)})` },
    );
    const said = found?.said ?? "";
    return {
      explained: said.includes(REASON),
      connected: found?.state === "connected",
      offered: found?.offered ?? true,
      said,
    };
  },
};

export const verbsMeta = {
  connectToAbsentRelay: { title: "Connect to a relay address where nothing listens" },
  explainsUnreachable: { title: "Read why the relay is not connected" },
};
