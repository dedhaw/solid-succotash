import type { VerbContext } from "@sageox/attest";
import { verbs as agentTabs } from "./agent-tabs.js";
import { showTrayAgents } from "./agent-worktrees.js";
import { verbs as approvals } from "./approvals.js";
import { verbs as chat } from "./chat.js";
import { verbs as edits } from "./edits.js";
import { click, clickText, q, read, see } from "./page.js";
import { SHELL, showTab, tabsOf, tabView } from "./shell.js";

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

/** How many messages of Dana's are in the conversation in front, once there are `wanted`. */
async function mine(ctx: VerbContext, wanted: number, label: string): Promise<number> {
  const found = await read<{ count: number }>(
    ctx,
    VIEW,
    '(view) => ({ count: view.querySelectorAll(".ag-user").length })',
    label,
    { done: `(value) => value.count === ${wanted}` },
  );
  return found?.count ?? -1;
}

export const verbs = {
  /**
   * Opens another agent tab from the Environment tray, picks a CLI in it, sends
   * a message and waits for the answer. Another tab: the first one shows the
   * agent that runs in a terminal of the workspace, if there is one.
   */
  async startChat(
    ctx: VerbContext,
    body: { harness: string; message: string },
  ): Promise<{ answered: boolean; agent: string[] }> {
    const before = await tabsOf(ctx, "Agent", "Note the agent tabs that are open");
    const agents = await showTrayAgents(ctx);
    await clickText(
      ctx,
      { within: agents, candidates: "button", text: "New agent" },
      "Open another agent tab",
    );
    const known = JSON.stringify(before.ids);
    await tabsOf(
      ctx,
      "Agent",
      "The new agent tab is in front",
      `(value) => value.front !== "" && !${known}.includes(value.front)`,
    );
    await pick(ctx, body.harness);
    const answer = `${body.harness} noted: ${body.message}`;
    return chat.ask(ctx, { message: body.message, answer });
  },

  /** Picks another CLI in the tab of a chat, which leaves that chat for an empty one. */
  async switchTo(ctx: VerbContext, body: { harness: string }): Promise<{ left: boolean }> {
    await pick(ctx, body.harness);
    return { left: (await mine(ctx, 0, "The tab has an empty conversation")) === 0 };
  },

  /** Clicks the row of a chat in the Agents list, by its title and its CLI. */
  async goBack(
    ctx: VerbContext,
    body: { harness: string; message: string },
  ): Promise<{ clicked: boolean }> {
    // As a person sees it: the title, which is the first message, and the CLI.
    const text = `${body.message}, ${body.harness}`;
    await clickText(
      ctx,
      {
        within: await showTrayAgents(ctx),
        candidates: 'button[aria-label]:not([aria-label^="Close "])',
        text,
        contains: true,
      },
      `Go back to the ${body.harness} chat`,
    );
    return { clicked: true };
  },

  /** Whether the conversation that began with `message` is in front, and its CLI still knows it. */
  async goesOn(
    ctx: VerbContext,
    body: { harness: string; message: string },
  ): Promise<{ shown: boolean; knows: boolean; mine: string[]; agent: string[] }> {
    const { found, mine } = await agentTabs.inChat(ctx, {
      first: body.message,
      text: body.message,
    });
    if (!found) return { shown: false, knows: false, mine, agent: [] };
    const answer = `${body.harness} first heard: ${body.message}`;
    const asked = await chat.ask(ctx, { message: "what did i say first", answer });
    return { shown: true, knows: asked.answered, mine, agent: asked.agent };
  },

  /** Has a CLI ask to change a file, and reads the change it shows. */
  async askChange(
    ctx: VerbContext,
    body: { harness: string; message: string; file: string; old: string; new: string },
  ): ReturnType<typeof edits.askChange> {
    await pick(ctx, body.harness);
    return edits.askChange(ctx, body);
  },

  /** Gives a CLI work that ends only when it is stopped, and sees it begin. */
  async setToWork(
    ctx: VerbContext,
    body: { harness: string; message: string },
  ): Promise<{ working: boolean; agent: string[] }> {
    await pick(ctx, body.harness);
    const answer = `${body.harness} is at it`;
    const { answered, agent } = await chat.ask(ctx, { message: body.message, answer });
    return { working: answered, agent };
  },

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
  startChat: { title: "Start a chat with an agent CLI in another tab" },
  switchTo: { title: "Pick another agent CLI in the tab of a chat" },
  goBack: { title: "Go back to a chat from the Agents list" },
  goesOn: { title: "Go on with a conversation" },
  askChange: { title: "Have an agent CLI ask to change a file" },
  setToWork: { title: "Set an agent CLI to work" },
  tell: { title: "Pick an agent CLI and send it a message" },
  tellToRun: { title: "Pick an agent CLI and tell it to run a command" },
};
