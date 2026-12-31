import type { VerbContext } from "@sageox/attest";
import { clickText, gone, read, see } from "./page.js";
import { closeSettings, SETTINGS, SHELL } from "./shell.js";

/** What the top bar shows and lets a person reach. */
interface TopBar extends Record<string, unknown> {
  /** The centre says "Settings". */
  settings: boolean;
  /** The repository switcher can be used, and the repository it names. */
  switcher: boolean;
  repo: string;
  sidebarButton: boolean;
  environmentButton: boolean;
}

const TOP_BAR = `(bar) => {
  const reachable = (element) => !!element && !element.closest('[inert], [aria-hidden="true"]');
  const text = (element) => (reachable(element) ? (element.textContent ?? "").trim() : "");
  const repo = text(bar.querySelector('button[aria-label="Switch repository"]'));
  const buttons = Array.from(bar.querySelectorAll("button")).filter(reachable);
  return {
    settings: text(bar.querySelector(".tb-settings-title")) === "Settings",
    switcher: repo !== "",
    repo,
    sidebarButton: buttons.some((button) => button.getAttribute("aria-label") === "Toggle sidebar"),
    environmentButton: buttons.some((button) => (button.textContent ?? "").trim() === "Environment"),
  };
}`;

export const verbs = {
  async open(ctx: VerbContext): Promise<{ opened: boolean }> {
    await clickText(ctx, { within: SHELL, candidates: "button", text: "Settings" }, "Open Settings");
    await see(ctx, SETTINGS, "Settings opens");
    return { opened: true };
  },

  async close(ctx: VerbContext): Promise<{ closed: boolean }> {
    await closeSettings(ctx);
    await gone(ctx, SETTINGS, "Settings closes");
    return { closed: true };
  },

  /**
   * Reads the top bar, once it has settled: with a repository named, as that
   * repository's (`back`); without, as Settings'.
   */
  async topBar(ctx: VerbContext, body: { repo?: string }): Promise<TopBar & { back: boolean }> {
    const settled = body.repo
      ? `(bar) => bar.repo === ${JSON.stringify(body.repo)} && !bar.settings && bar.environmentButton`
      : "(bar) => bar.settings && !bar.switcher";
    const bar = await read<TopBar>(ctx, `${SHELL} header`, TOP_BAR, "Read the top bar", {
      done: settled,
    });
    if (!bar) throw new Error("The top bar is not on screen.");
    return { ...bar, back: !!body.repo && bar.repo === body.repo };
  },
};

export const verbsMeta = {
  open: { title: "Open Settings" },
  close: { title: "Close Settings" },
  topBar: { title: "Read the top bar" },
};
