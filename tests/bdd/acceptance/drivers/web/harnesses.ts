import type { VerbContext } from "@sageox/attest";
import { verbs as approvals } from "./approvals.js";
import { verbs as chat } from "./chat.js";
import { click, clickText, q, read, see } from "./page.js";
import { SHELL, showTab, tabView } from "./shell.js";

// Which agent CLI an agent tab talks to: the model menu has a section for each
// (apps/desktop/src/features/agents/ModelMenu.tsx). A new conversation is one
// with the CLI that was picked. Codex and Antigravity are stand-ins
// (tests/bdd/fakes), which name themselves in what they say.

const VIEW = tabView("Agent");
const MENU = `${SHELL} [role="menu"][aria-label="Agent model"]`;

/** The ids behind the names in the menu. */
const PROVIDERS: Record<string, string> = {
  "Claude Code": "claude",
  Codex: "codex",
  Antigravity: "agy",
};

/** Picks the default model of a CLI in the menu of the agent tab in front. */
async function pick(ctx: VerbContext, harness: string): Promise<void> {
  const provider = PROVIDERS[harness];
  if (!provider) throw new Error(`"${harness}" is not a CLI the suite has a stand-in for.`);
  await showTab(ctx, "Agent");
  // A lone tab has the menu's button on its text bar, one of several in the strip.
  const tab = await read<{ id: string; solo: boolean }>(
    ctx,
    VIEW,
    `(view) => ({
      id: view.dataset.tab ?? "",
      solo: view.querySelector("[data-solo]")?.dataset.solo === "true",
    })`,
    "See where the tab has its model menu",
    { highlight: false },
  );
  if (!tab?.id) throw new Error("No agent tab is in front.");
  const button = `button[data-ag-menu=${q(tab.id)}]`;
  const place = tab.solo ? VIEW : `${SHELL} .st-tab[data-tab=${q(tab.id)}]`;
  await click(ctx, `${place} ${button}`, "Open the model menu");
  const group = `${MENU} [role="group"][aria-labelledby$=${q(`-${provider}`)}]`;
  await see(ctx, group, `${harness} is in the menu`);
  await clickText(
    ctx,
    { within: group, candidates: ".ag-menu-name", text: "Default" },
    `Pick ${harness}`,
  );
}

export const verbs = {
  /** Picks a CLI for the agent tab and sends it a message: the first of a new conversation. */
  async tell(
    ctx: VerbContext,
    body: { harness: string; message: string },
  ): Promise<{ sent: boolean }> {
    await pick(ctx, body.harness);
    return chat.send(ctx, { message: body.message });
  },

  /** The same with a command it has to be allowed; `silent`: it has said nothing yet. */
  async tellToRun(
    ctx: VerbContext,
    body: { harness: string; message: string },
  ): Promise<{ silent: boolean; said: string[] }> {
    await pick(ctx, body.harness);
    await approvals.ask(ctx, { message: body.message });
    const project = `(view) => ({
      said: Array.from(view.querySelectorAll(".ag-say")).map((one) => one.textContent ?? ""),
    })`;
    const found = await read<{ said: string[] }>(ctx, VIEW, project, "Read what it has said");
    const said = found?.said ?? [];
    return { silent: found !== null && said.length === 0, said };
  },
};

export const verbsMeta = {
  tell: { title: "Pick an agent CLI and send it a message" },
  tellToRun: { title: "Pick an agent CLI and tell it to run a command" },
};
