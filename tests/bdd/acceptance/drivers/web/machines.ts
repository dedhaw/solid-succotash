import type { VerbContext } from "@sageox/attest";
import { click, fill, read, see, textContaining } from "./page.js";

// Telling Workspace which machine to use by typing its address: the connect
// screen (apps/desktop/src/features/mobile/ConnectScreen.tsx), whose reading
// of an address is shared with Settings → Machines
// (apps/desktop/src/features/network/address.ts).
//
// Settings → Machines itself is not opened by any verb here: on load it asks
// the daemon to look for, and probe, the machines on the host's mesh VPN.

const SCREEN = ".connect-screen";
const MESSAGE = `${SCREEN} [role="alert"]`;

export const verbs = {
  /** Types an address into the connect screen as given, with no token, and submits it. */
  async enterAddress(ctx: VerbContext, body: { address: string }): Promise<{ answered: boolean }> {
    await fill(ctx, `${SCREEN} input[type="text"]`, body.address, "Type the address");
    await click(ctx, `${SCREEN} button[type="submit"]`, "Connect");
    await see(ctx, MESSAGE, "Workspace answers about the address");
    return { answered: true };
  },

  /** Whether the message says exactly `url` could not be reached. */
  async triedAddress(
    ctx: VerbContext,
    body: { url: string },
  ): Promise<{ told: boolean; message: string }> {
    // The full stop ends the URL, so a port added behind it does not pass.
    const wanted = `Couldn't reach ${body.url}.`;
    const message = await textContaining(ctx, MESSAGE, wanted, "Read what Workspace says");
    return { told: message.includes(wanted), message };
  },

  /** What the connect screen says about VPNs, and whether it treats the daemon as local. */
  async vpnAdvice(
    ctx: VerbContext,
  ): Promise<{ advised: boolean; local: boolean; heading: string; message: string }> {
    const project = `(screen) => {
      const tidy = (element) => (element?.textContent ?? "").replace(/\\s+/g, " ").trim();
      return {
        heading: tidy(screen.querySelector("h1")),
        message: tidy(screen.querySelector('[role="alert"]')),
        reminder: tidy(screen.querySelector(".connect-vpn")),
      };
    }`;
    const found = await read<{ heading: string; message: string; reminder: string }>(
      ctx,
      SCREEN,
      project,
      "Read the connect screen's advice",
    );
    if (!found) throw new Error("The connect screen is not showing.");
    return {
      advised: found.reminder !== "" || /vpn/i.test(found.message),
      local: found.heading.includes("on this machine"),
      heading: found.heading,
      message: found.message,
    };
  },
};

export const verbsMeta = {
  enterAddress: { title: "Type a machine's address on the connect screen" },
  triedAddress: { title: "Read which address Workspace says it could not reach" },
  vpnAdvice: { title: "Look for VPN advice on the connect screen" },
};
