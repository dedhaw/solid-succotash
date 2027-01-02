import type { VerbContext } from "@sageox/attest";
import { clickText, fill, press, read, see } from "./page.js";
import { showTab, tabView } from "./shell.js";

// An agent's chat in the agent tab (packages/ui/src/features/agents). The
// agent is a stand-in for the `claude` CLI (tests/bdd/fakes/claude.mjs).

const VIEW = tabView("Agent");
const FIELD = `${VIEW} textarea[aria-label="Message"]`;

/** The messages that wait for the turn to end. */
const QUEUE = `${VIEW} ul[aria-label="Queued messages"]`;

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
    // Others may wait before it.
    const last = `(value) => value.waits.at(-1) === ${JSON.stringify(body.message)}`;
    const now = await queue(ctx, "Read the queue", last);
    return { queued: now.turn && now.waits.at(-1) === body.message, ...now };
  },

  /** Puts a message that waits in the text bar, changes it there and saves it. */
  async change(
    ctx: VerbContext,
    body: { message: string; changed: string },
  ): Promise<Queue & { changedIt: boolean }> {
    const text = `Edit queued message: ${body.message}`;
    await clickText(ctx, { within: QUEUE, candidates: "button", text }, "Take up the message");
    await fill(ctx, FIELD, body.changed, "Change it");
    await press(ctx, "Enter", "Save the change");
    const now = await queue(
      ctx,
      "Read the queue",
      `(value) => value.waits.join() === ${JSON.stringify(body.changed)}`,
    );
    return { changedIt: now.waits.join() === body.changed, ...now };
  },

  /** Takes a message out of the queue. */
  async drop(ctx: VerbContext, body: { message: string }): Promise<Queue & { dropped: boolean }> {
    const text = `Remove queued message: ${body.message}`;
    await clickText(ctx, { within: QUEUE, candidates: "button", text }, "Remove the message");
    const missing = `(value) => !value.waits.includes(${JSON.stringify(body.message)})`;
    const now = await queue(ctx, "Read the queue", missing);
    return { dropped: !now.waits.includes(body.message), ...now };
  },

  /** Has a message that waits sent at once: the agent is stopped for it. */
  async sendNow(ctx: VerbContext, body: { message: string }): Promise<{ pressed: boolean }> {
    const text = `Send queued message now: ${body.message}`;
    await clickText(ctx, { within: QUEUE, candidates: "button", text }, "Send the message now");
    return { pressed: true };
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

  /**
   * Whether a message that waited is now one Dana said in the conversation,
   * and waits no more. Looked at again a moment later: a message the app
   * sends a second time shows only then.
   */
  async saidFromQueue(
    ctx: VerbContext,
    body: { message: string },
  ): Promise<Queue & { said: boolean; mine: string[] }> {
    const wanted = JSON.stringify(body.message);
    const all = await said(
      ctx,
      "Wait for the message among what Dana said",
      `(value) => value.mine.some((one) => one.includes(${wanted}))`,
    );
    const now = await queue(ctx, "See that nothing waits", "(value) => value.waits.length === 0");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const later = await said(ctx, "Read the conversation again", "() => true");
    const times = later.mine.filter((one) => one.includes(body.message)).length;
    return { said: times === 1 && now.waits.length === 0, mine: later.mine, ...now };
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

  /** Whether the agent answered one message before another. */
  async answeredBefore(
    ctx: VerbContext,
    body: { first: string; second: string },
  ): Promise<{ inOrder: boolean; agent: string[] }> {
    const { all } = await agentSays(ctx, `Noted: ${body.second}`);
    const [first, second] = [body.first, body.second].map((one) =>
      all.agent.findIndex((said) => said.includes(`Noted: ${one}`)),
    );
    return {
      inOrder: first !== undefined && first >= 0 && first < (second ?? -1),
      agent: all.agent,
    };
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
  change: { title: "Change a message in the queue" },
  drop: { title: "Take a message out of the queue" },
  sendNow: { title: "Send a message of the queue at once" },
  stop: { title: "Stop the agent's turn" },
  held: { title: "Check that a message is held in the queue" },
  release: { title: "Send what the queue holds" },
  answeredBefore: { title: "Read the order of two answers" },
  mine: { title: "Count a message in the conversation" },
};
