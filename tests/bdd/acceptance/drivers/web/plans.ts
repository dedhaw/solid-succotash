import type { VerbContext } from "@sageox/attest";
import { verbs as chat } from "./chat.js";
import { clickText, fill, press, textContaining } from "./page.js";
import { tabView } from "./shell.js";

// A plan an agent wants to carry out: the card in its chat that shows it
// (apps/desktop/src/features/agents/Approval.tsx). The stand-in agent has one
// when it is told "please plan the move" (tests/bdd/fakes/claude.mjs).

const CARD = `${tabView("Agent")} .ag-approval-card[data-approval="pending"]`;

export const verbs = {
  /** Sends a message and waits for the agent to show a plan that says `text`. */
  async ask(
    ctx: VerbContext,
    body: { message: string; text: string },
  ): Promise<{ waiting: boolean; card: string }> {
    await chat.send(ctx, { message: body.message });
    const card = await textContaining(ctx, CARD, body.text, "The agent shows its plan");
    return {
      waiting: card.includes("wants to carry out this plan") && card.includes(body.text),
      card,
    };
  },

  async approve(ctx: VerbContext): Promise<{ answered: boolean }> {
    await clickText(
      ctx,
      { within: CARD, candidates: "button", text: "Approve" },
      "Approve the plan",
    );
    return { answered: true };
  },

  async keepPlanning(ctx: VerbContext, body: { reason: string }): Promise<{ answered: boolean }> {
    await clickText(
      ctx,
      { within: CARD, candidates: "button", text: "Keep planning" },
      "Have the agent keep planning",
    );
    await fill(
      ctx,
      `${CARD} input[aria-label="Tell the agent what to change in the plan"]`,
      body.reason,
      "Say what to change",
    );
    await press(ctx, "Enter", "Send it");
    return { answered: true };
  },
};

export const verbsMeta = {
  ask: { title: "Have the agent show a plan" },
  approve: { title: "Approve the agent's plan" },
  keepPlanning: { title: "Send the agent back to its plan" },
};
