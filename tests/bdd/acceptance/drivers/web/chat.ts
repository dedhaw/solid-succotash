import type { VerbContext } from "@sageox/attest";
import { fill, press, read, see } from "./page.js";
import { showTab, tabView } from "./shell.js";

// An agent's chat in the agent tab (apps/desktop/src/features/agents). The
// agent is a stand-in for the `claude` CLI (tests/bdd/fakes/claude.mjs), which
// only the spare daemons have: put `works on the machine "spare-N"` first.

const VIEW = tabView("Agent");
const FIELD = `${VIEW} textarea[aria-label="Message"]`;

/** What each side has said in the conversation in front, in order. */
interface Said extends Record<string, unknown> {
  agent: string[];
  mine: string[];
}

const SAID = `(view) => {
  const texts = (selector) => Array.from(view.querySelectorAll(selector)).map((element) =>
    (element.innerText ?? "").replace(/\\s+/g, " ").trim(),
  );
  return { agent: texts(".ag-say"), mine: texts(".ag-user") };
}`;

async function said(ctx: VerbContext, label: string, done: string): Promise<Said> {
  const found = await read<Said>(ctx, VIEW, SAID, label, { done, waitMs: 30_000 });
  return found ?? { agent: [], mine: [] };
}

async function agentSays(ctx: VerbContext, text: string): Promise<{ found: boolean; all: Said }> {
  const all = await said(
    ctx,
    `Wait for the agent to say "${text}"`,
    `(value) => value.agent.some((one) => one.includes(${JSON.stringify(text)}))`,
  );
  return { found: all.agent.some((one) => one.includes(text)), all };
}

async function send(ctx: VerbContext, message: string): Promise<void> {
  await showTab(ctx, "Agent");
  await see(ctx, FIELD, "The agent tab has a field for a message");
  await fill(ctx, FIELD, message, "Type the message");
  await press(ctx, "Enter", "Send it");
}

export const verbs = {
  async send(ctx: VerbContext, body: { message: string }): Promise<{ sent: boolean }> {
    await send(ctx, body.message);
    return { sent: true };
  },

  /** Sends a message and waits for the agent to say `answer`. */
  async ask(
    ctx: VerbContext,
    body: { message: string; answer: string },
  ): Promise<{ answered: boolean; agent: string[] }> {
    await send(ctx, body.message);
    const { found, all } = await agentSays(ctx, body.answer.trim());
    return { answered: found, agent: all.agent };
  },

  async says(
    ctx: VerbContext,
    body: { text: string },
  ): Promise<{ said: boolean; agent: string[] }> {
    const { found, all } = await agentSays(ctx, body.text);
    return { said: found, agent: all.agent };
  },

  /** How often a message of the user's is in the conversation. */
  async mine(
    ctx: VerbContext,
    body: { message: string },
  ): Promise<{ times: number; mine: string[] }> {
    const { mine } = await said(
      ctx,
      "Read the messages the user sent",
      `(value) => value.mine.includes(${JSON.stringify(body.message)})`,
    );
    return { times: mine.filter((one) => one === body.message).length, mine };
  },
};

export const verbsMeta = {
  send: { title: "Send the agent a message" },
  ask: { title: "Send the agent a message and wait for its answer" },
  says: { title: "Look for what the agent said" },
  mine: { title: "Count a message in the conversation" },
};
