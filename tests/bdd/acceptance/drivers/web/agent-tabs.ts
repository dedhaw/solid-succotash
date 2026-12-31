import type { VerbContext } from "@sageox/attest";
import { verbs as chat } from "./chat.js";
import { clickText, read } from "./page.js";
import { FOCUSED_PANE, openFileFromTree, SHELL, tabsOf, tabView } from "./shell.js";

// Several agents in one workspace: each is a tab with a conversation of its own.

export const verbs = {
  /** Opens a second agent tab, says something to it and waits for the answer. */
  async second(
    ctx: VerbContext,
    body: { message: string },
  ): Promise<{ answered: boolean; tabs: number }> {
    const before = await tabsOf(ctx, "Agent", "Note the agent tab that is open");
    // A lone tab has no tab strip, and so no way to add one there.
    await openFileFromTree(ctx, "notes.txt");
    const pane = `${SHELL} ${FOCUSED_PANE}`;
    await clickText(ctx, { within: pane, candidates: "button", text: "New tab" }, "Add a tab");
    await clickText(
      ctx,
      { within: `${pane} [role="menu"]`, candidates: '[role="menuitem"]', text: "Agent" },
      "Make it an agent",
    );
    const known = JSON.stringify(before.ids);
    const after = await tabsOf(
      ctx,
      "Agent",
      "The new agent tab is in front",
      `(value) => value.front !== "" && !${known}.includes(value.front)`,
    );
    const { answered } = await chat.ask(ctx, { message: body.message, answer: "Noted: " });
    return { answered, tabs: after.ids.length };
  },

  /** Whether the conversation in front began with `first` and has `text` in its last message. */
  async inChat(
    ctx: VerbContext,
    body: { first: string; text: string },
  ): Promise<{ found: boolean; mine: string[] }> {
    const project = `(view) => ({
      mine: Array.from(view.querySelectorAll(".ag-user")).map((one) => (one.innerText ?? "").trim()),
    })`;
    const found = await read<{ mine: string[] }>(
      ctx,
      tabView("Agent"),
      project,
      "Read the messages in the conversation in front",
      { done: `(value) => value.mine.at(-1)?.includes(${JSON.stringify(body.text)})` },
    );
    const mine = found?.mine ?? [];
    return { found: mine[0] === body.first && (mine.at(-1) ?? "").includes(body.text), mine };
  },
};

export const verbsMeta = {
  second: { title: "Open a second agent and talk to it" },
  inChat: { title: "Look for a message in the right conversation" },
};
