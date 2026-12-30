import type { VerbContext } from "@sageox/attest";
import { daemonFacts } from "../daemon/api.js";
import { click, fill, gone, open, see } from "./page.js";

// The connect screen a device sees when it has no machine to talk to
// (apps/desktop/src/features/mobile/ConnectScreen.tsx).

const SCREEN = ".connect-screen";

export const verbs = {
  /** Workspace on a device that has never been pointed at a machine. */
  async openFresh(ctx: VerbContext): Promise<{ asked: boolean }> {
    await open(ctx, "Open Workspace on a new device");
    await see(ctx, SCREEN, "Workspace asks which machine to connect to");
    return { asked: true };
  },

  /** Types the machine's address and token into the connect screen and submits it. */
  async connect(ctx: VerbContext): Promise<{ accepted: boolean }> {
    const { url, token } = daemonFacts(ctx);
    // What a person types: `host:port`, no scheme.
    const address = url.replace(/^https?:\/\//, "");
    await fill(ctx, `${SCREEN} input[type="text"]`, address, "Type the machine's address");
    await fill(ctx, `${SCREEN} input[type="password"]`, token, "Type the token");
    await click(ctx, `${SCREEN} button[type="submit"]`, "Connect");
    // The screen leaves only once the daemon answered and accepted the token.
    await gone(ctx, SCREEN, "The connect screen goes away");
    return { accepted: true };
  },
};

export const verbsMeta = {
  openFresh: { title: "Open Workspace on a device with no saved machine" },
  connect: { title: "Connect by address and token on the connect screen" },
};
