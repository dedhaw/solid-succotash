import type { VerbContext } from "@sageox/attest";
import { verbs as chat } from "./chat.js";
import { clickText, fill, read, see } from "./page.js";
import { tabView } from "./shell.js";

// What an agent asks the person: the card with its questions, their choices
// and a field for an answer in one's own words
// (apps/desktop/src/features/agents/Question.tsx). The stand-in agent asks
// when it is told "please ask ..." (tests/bdd/fakes/claude.mjs).

const CARD = `${tabView("Agent")} form[data-question="pending"]`;

async function pick(ctx: VerbContext, choice: string): Promise<void> {
  await clickText(ctx, { within: CARD, candidates: "label", text: choice }, `Choose "${choice}"`);
}

async function send(ctx: VerbContext): Promise<void> {
  await clickText(ctx, { within: CARD, candidates: "button", text: "Answer" }, "Send the answer");
}

export const verbs = {
  /** Sends a message and waits for the agent to ask something. */
  async ask(ctx: VerbContext, body: { message: string }): Promise<{ waiting: boolean }> {
    await chat.send(ctx, body);
    return { waiting: await see(ctx, CARD, "The agent asks a question") };
  },

  /**
   * Answers two questions, the second with two choices. `early`: the answer
   * to the first could have been sent without one to the second.
   */
  async answerTwo(
    ctx: VerbContext,
    body: { first: string; second: string; third: string },
  ): Promise<{ early: boolean; answered: boolean }> {
    await pick(ctx, body.first);
    const project = `(card) => ({
      picked: card.querySelectorAll("input:checked").length,
      ready: !card.querySelector('button[type="submit"]').disabled,
    })`;
    const half = await read<{ picked: number; ready: boolean }>(
      ctx,
      CARD,
      project,
      "See whether half of the answers can be sent",
      { done: "(value) => value.picked === 1" },
    );
    await pick(ctx, body.second);
    await pick(ctx, body.third);
    await send(ctx);
    return { early: half?.ready ?? true, answered: true };
  },

  async answerInWords(ctx: VerbContext, body: { words: string }): Promise<{ answered: boolean }> {
    await fill(
      ctx,
      `${CARD} input[placeholder="Your own answer"]`,
      body.words,
      "Write an answer of her own",
    );
    await send(ctx);
    return { answered: true };
  },

  async skip(ctx: VerbContext): Promise<{ skipped: boolean }> {
    await clickText(ctx, { within: CARD, candidates: "button", text: "Skip" }, "Skip the question");
    return { skipped: true };
  },
};

export const verbsMeta = {
  ask: { title: "Have the agent ask a question" },
  answerTwo: { title: "Answer two questions of the agent" },
  answerInWords: { title: "Answer the agent in one's own words" },
  skip: { title: "Leave the agent's question unanswered" },
};
