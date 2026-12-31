import type { VerbContext } from "@sageox/attest";
import { verbs as chat } from "./chat.js";
import { click, clickText, fill, press, read, see, textContaining } from "./page.js";
import { SHELL, tabView } from "./shell.js";

// What an agent has to be allowed: the card in its chat
// (apps/desktop/src/features/agents/Approval.tsx) and its row behind the bell
// (features/attention/AttentionList.tsx). The stand-in agent asks when it is
// told "please run <command>" (tests/bdd/fakes/claude.mjs).

const CARD = `${tabView("Agent")} .ag-approval-card[data-approval="pending"]`;
const BELL = `${SHELL} button[aria-label^="Needs your attention"]`;
const LIST = `${SHELL} [role="dialog"][aria-label="Needs your attention"]`;

/** Clicks one of the buttons that answer a request. */
function answer(ctx: VerbContext, within: string, text: string, label: string): Promise<void> {
  return clickText(ctx, { within, candidates: "button", text }, label);
}

/** What the agent has said so far of the commands it was told to run. */
async function ranSoFar(ctx: VerbContext): Promise<string[]> {
  const project = `(view) => ({
    ran: Array.from(view.querySelectorAll(".ag-say"))
      .map((element) => element.textContent ?? "")
      .filter((text) => text.startsWith("Ran")),
  })`;
  const found = await read<{ ran: string[] }>(
    ctx,
    tabView("Agent"),
    project,
    "See what the agent says it has run",
  );
  return found?.ran ?? [];
}

interface Row extends Record<string, unknown> {
  /** The chat that asks; "" when nothing of the repository's waits. */
  session: string;
  buttons: string[];
  text: string;
}

/**
 * The request of the agent of `repo` behind the bell, once `done` holds. The
 * list has those of every scenario on the daemon, and says where each comes
 * from: "repo-53 · main · now".
 */
async function rowOf(ctx: VerbContext, repo: string, label: string, done: string): Promise<Row> {
  const project = `(list) => {
    const rows = Array.from(list.querySelectorAll(".at-item:not([inert])"));
    const row = rows.find(
      (one) =>
        one.querySelector(".at-actions") &&
        one.querySelector(".at-where")?.textContent.includes(${JSON.stringify(repo)}),
    );
    return {
      session: row?.dataset.session ?? "",
      buttons: Array.from(row?.querySelectorAll(".at-actions button") ?? [], (one) => one.textContent),
      text: row?.textContent ?? "",
    };
  }`;
  const found = await read<Row>(ctx, LIST, project, label, {
    done,
    highlight: false,
  });
  return found ?? { session: "", buttons: [], text: "" };
}

/** Opens the bell and finds the request of the agent of `repo` in it. */
async function openBell(ctx: VerbContext, repo: string): Promise<Row & { at: string }> {
  if (
    !(await see(ctx, `${LIST}.at-open`, "The bell is open", {
      optional: true,
      timeoutMs: 500,
    }))
  ) {
    await click(ctx, BELL, "Open the bell");
  }
  const row = await rowOf(
    ctx,
    repo,
    `Find what the agent of ${repo} asks`,
    "(value) => value.session.length > 0",
  );
  if (!row.session) throw new Error(`The bell has no request of the agent of ${repo}.`);
  return { ...row, at: `${LIST} .at-item[data-session="${row.session}"]` };
}

export const verbs = {
  /** Sends a message and waits for the agent to ask to be allowed something. */
  async ask(
    ctx: VerbContext,
    body: { message: string },
  ): Promise<{ waiting: boolean; ran: string[] }> {
    await chat.send(ctx, body);
    await see(ctx, CARD, "The agent asks to be allowed a command");
    const ran = await ranSoFar(ctx);
    return { waiting: ran.length === 0, ran };
  },

  async allow(ctx: VerbContext): Promise<{ answered: boolean }> {
    await answer(ctx, CARD, "Allow", "Allow the command");
    return { answered: true };
  },

  async deny(ctx: VerbContext, body: { reason: string }): Promise<{ answered: boolean }> {
    await answer(ctx, CARD, "Deny", "Deny the command");
    await fill(
      ctx,
      `${CARD} input[aria-label="Tell the agent what to do instead"]`,
      body.reason,
      "Say what to do instead",
    );
    await press(ctx, "Enter", "Send the denial");
    return { answered: true };
  },

  /**
   * Has the agent run `command`, allows it for the whole chat, and has it run
   * once more: unasked, or the rule did not take.
   */
  async allowAlways(
    ctx: VerbContext,
    body: { command: string },
  ): Promise<{ unasked: boolean; ran: string[] }> {
    const message = `please run ${body.command}`;
    await verbs.ask(ctx, { message });
    await answer(
      ctx,
      CARD,
      `Always allow ${body.command} in this chat`,
      "Always allow the command in this chat",
    );
    await chat.says(ctx, { text: `Ran: ${body.command}` });
    const again = `Ran without asking: ${body.command}`;
    const { answered, agent } = await chat.ask(ctx, { message, answer: again });
    return { unasked: answered, ran: agent };
  },

  /** Whether the agent asks to run `command` outside the sandbox, and has not run it there. */
  async asksOutside(
    ctx: VerbContext,
    body: { command: string },
  ): Promise<{ asked: boolean; card: string; ran: number }> {
    const card = await textContaining(
      ctx,
      CARD,
      "Runs outside the sandbox",
      "The agent asks to run the command outside the sandbox",
    );
    const { length: ran } = await ranSoFar(ctx);
    return {
      // Twice before: when it was allowed, and unasked.
      asked: card.includes("Runs outside the sandbox") && card.includes(body.command) && ran === 2,
      card,
      ran,
    };
  },

  async allowFromBell(ctx: VerbContext, body: { repo: string }): Promise<{ answered: boolean }> {
    const { at } = await openBell(ctx, body.repo);
    await answer(ctx, at, "Allow", "Allow it from the bell");
    return { answered: true };
  },

  async denyFromBell(ctx: VerbContext, body: { repo: string }): Promise<{ answered: boolean }> {
    const { at } = await openBell(ctx, body.repo);
    await answer(ctx, at, "Deny", "Deny it from the bell");
    return { answered: true };
  },

  async leftBell(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ left: boolean; row: string }> {
    const row = await rowOf(
      ctx,
      body.repo,
      `See that the bell has nothing left of ${body.repo}`,
      "(value) => value.session === ''",
    );
    return { left: row.session === "", row: row.text };
  },

  async openBell(ctx: VerbContext, body: { repo: string }): Promise<{ found: boolean }> {
    const { session } = await openBell(ctx, body.repo);
    return { found: session.length > 0 };
  },

  /** What the bell offers for a request it cannot show whole. */
  async bellOffers(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ allow: boolean; deny: boolean; go: boolean; row: string }> {
    const { buttons, text } = await openBell(ctx, body.repo);
    return {
      allow: buttons.includes("Allow"),
      deny: buttons.includes("Deny"),
      go: buttons.includes("Go to workspace"),
      row: text.slice(0, 300),
    };
  },

  /**
   * Goes from the bell to the chat, has the card show the whole command,
   * reads it to its end and allows it. `early`: Allow was there before that.
   */
  async allowOnceRead(
    ctx: VerbContext,
    body: { repo: string; end: string },
  ): Promise<{ early: boolean; whole: boolean; ran: boolean }> {
    const { at } = await openBell(ctx, body.repo);
    await answer(ctx, at, "Go to workspace", "Go to the agent");
    await see(ctx, CARD, "The request is in the chat");
    const offers = async (label: string) => {
      const project = `(card) => ({
        allow: Array.from(card.querySelectorAll("button")).some((one) => one.textContent === "Allow"),
        whole: card.textContent.includes(${JSON.stringify(body.end)}),
      })`;
      const found = await read<{ allow: boolean; whole: boolean }>(ctx, CARD, project, label);
      return found ?? { allow: true, whole: false };
    };
    const cut = await offers("See what can be done before all of it was shown");
    await answer(ctx, CARD, "Show all of it", "Have all of it shown");
    await textContaining(ctx, CARD, "This is all of it", "All of the command is there");
    const unread = await offers("See what can be done before it was read");
    // The text has the focus once it is there.
    await press(ctx, "End", "Read to the end of it");
    await answer(ctx, CARD, "Allow", "Allow it");
    const { said } = await chat.says(ctx, { text: `Ran: ${body.end}` });
    return { early: cut.allow || unread.allow, whole: unread.whole, ran: said };
  },
};

export const verbsMeta = {
  ask: { title: "Ask the agent for something it has to be allowed" },
  allow: { title: "Allow what the agent asks" },
  deny: { title: "Deny what the agent asks, and say what to do instead" },
  allowAlways: { title: "Always allow a command in this chat" },
  asksOutside: { title: "See the agent ask to leave the sandbox" },
  allowFromBell: { title: "Allow what an agent asks, from the bell" },
  denyFromBell: { title: "Deny what an agent asks, from the bell" },
  leftBell: { title: "Check that the bell has nothing left of a repository" },
  openBell: { title: "Look at an agent's request in the bell" },
  bellOffers: { title: "Read what the bell offers for a request" },
  allowOnceRead: { title: "Read a whole request in the chat and allow it" },
};
