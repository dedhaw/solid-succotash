import type { VerbContext } from "@sageox/attest";
import { verbs as approvals } from "./approvals.js";
import { verbs as chat } from "./chat.js";
import { clickText, read } from "./page.js";
import { tabView } from "./shell.js";

// A change to a file that an agent has to be allowed: the card in its chat
// shows the lines that go and come, or all of a new file
// (apps/desktop/src/features/agents/Approval.tsx).

const CARD = `${tabView("Agent")} .ag-approval-card[data-approval="pending"]`;

interface Card extends Record<string, unknown> {
  title: string;
  path: string;
  removed: string[];
  added: string[];
  text: string;
}

async function cardOf(ctx: VerbContext, label: string): Promise<Card> {
  const project = `(card) => {
    const lines = (kind) => Array.from(card.querySelectorAll(".ag-diff-" + kind))
      .map((line) => line.textContent ?? "");
    return {
      title: card.querySelector(".ag-approval-title")?.textContent ?? "",
      path: card.querySelector(".ag-approval-cmd, .ag-diff-path")?.textContent ?? "",
      removed: lines("del"),
      added: lines("add"),
      text: card.querySelector(".ag-approval-block")?.textContent ?? "",
    };
  }`;
  const found = await read<Card>(ctx, CARD, project, label, {
    done: "(value) => value.title !== ''",
  });
  return found ?? { title: "", path: "", removed: [], added: [], text: "" };
}

export const verbs = {
  /** Sends a message and reads the change to a file the agent then asks to make. */
  async askChange(
    ctx: VerbContext,
    body: { message: string; file: string; old: string; new: string },
  ): Promise<{ waiting: boolean; shown: boolean; card: Card }> {
    await chat.send(ctx, { message: body.message });
    const card = await cardOf(ctx, "The agent asks to change a file");
    return {
      waiting: card.title.endsWith("wants to edit a file"),
      shown:
        card.path === body.file &&
        card.removed.join() === `-${body.old}` &&
        card.added.join() === `+${body.new}`,
      card,
    };
  },

  /** Sends a message and reads the new file the agent then asks to write. */
  async askWrite(
    ctx: VerbContext,
    body: { message: string; file: string; text: string },
  ): Promise<{ waiting: boolean; shown: boolean; card: Card }> {
    await chat.send(ctx, { message: body.message });
    const card = await cardOf(ctx, "The agent asks to write a file");
    return {
      waiting: card.title.endsWith("wants to write a file"),
      shown: card.path === body.file && card.text.trim() === body.text,
      card,
    };
  },

  /** Has the agent make a change, and allows this and every other one in the chat. */
  async allowAlways(ctx: VerbContext, body: { message: string }): Promise<{ changed: boolean }> {
    await approvals.ask(ctx, body);
    await clickText(
      ctx,
      { within: CARD, candidates: "button", text: "Always allow edits in this chat" },
      "Always allow edits in this chat",
    );
    const { said } = await chat.says(ctx, { text: "Changed greeting" });
    return { changed: said };
  },
};

export const verbsMeta = {
  askChange: { title: "Have the agent ask to change a file" },
  askWrite: { title: "Have the agent ask to write a file" },
  allowAlways: { title: "Always allow the agent's edits in this chat" },
};
