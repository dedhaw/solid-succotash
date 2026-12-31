import type { VerbContext } from "@sageox/attest";
import { clickText, fill, press, read, see } from "./page.js";
import { showTab, tabView } from "./shell.js";

// An agent's chat in the agent tab (apps/desktop/src/features/agents). The
// agent is a stand-in for the `claude` CLI (tests/bdd/fakes/claude.mjs).

const VIEW = tabView("Agent");
const FIELD = `${VIEW} textarea[aria-label="Message"]`;

/** A message that waits for the turn to end. */
const QUEUED = `${VIEW} ul[aria-label="Queued messages"] .ag-queued-text`;

/** What the agent tab says of its queue. */
interface Queue extends Record<string, unknown> {
  waits: string[];
  /** It is held until the person sends it. */
  paused: boolean;
  /** The agent is in a turn: there is a Stop button. */
  turn: boolean;
}

async function queue(
  ctx: VerbContext,
  label: string,
  done: string,
  waitMs = 10_000,
): Promise<Queue> {
  const project = `(view) => ({
    waits: Array.from(view.querySelectorAll('ul[aria-label="Queued messages"] .ag-queued-text'))
      .map((one) => one.textContent ?? ""),
    paused: view.querySelector('[aria-label="Queue paused"]') !== null,
    turn: view.querySelector('button[aria-label="Stop"]') !== null,
  })`;
  const found = await read<Queue>(ctx, VIEW, project, label, { done, waitMs });
  return found ?? { waits: [], paused: false, turn: false };
}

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

  /** Sends a message while the agent works: it waits for the end of the turn. */
  async queueUp(ctx: VerbContext, body: { message: string }): Promise<Queue & { queued: boolean }> {
    await send(ctx, body.message);
    await see(ctx, QUEUED, "The message waits in the queue");
    const now = await queue(ctx, "Read the queue", "(value) => value.waits.length > 0");
    return { queued: now.turn && now.waits.join() === body.message, ...now };
  },

  async stop(ctx: VerbContext): Promise<{ pressed: boolean }> {
    await clickText(ctx, { within: VIEW, candidates: "button", text: "Stop" }, "Stop the agent");
    return { pressed: true };
  },

  /** Whether the turn is over and the message still waits, held. */
  async held(ctx: VerbContext, body: { message: string }): Promise<Queue & { held: boolean }> {
    await queue(ctx, "The turn ends", "(value) => !value.turn");
    // Watched for a moment, not read once: a queue that is not held goes on
    // by itself a little after the turn.
    const now = await queue(
      ctx,
      "See that the message goes on waiting",
      "(value) => value.turn || value.waits.length === 0",
      2_000,
    );
    return { held: !now.turn && now.paused && now.waits.join() === body.message, ...now };
  },

  /** Sends what the queue holds, with the button beside "Queue paused". */
  async release(ctx: VerbContext, body: { message: string }): Promise<{ answered: boolean }> {
    await clickText(
      ctx,
      { within: `${VIEW} [aria-label="Queue paused"]`, candidates: "button", text: "Send" },
      "Send what waits",
    );
    const { found } = await agentSays(ctx, `Noted: ${body.message}`);
    return { answered: found };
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
  queueUp: { title: "Send a message while the agent works" },
  stop: { title: "Stop the agent's turn" },
  held: { title: "Check that a message is held in the queue" },
  release: { title: "Send what the queue holds" },
  mine: { title: "Count a message in the conversation" },
};
