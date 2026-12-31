import type { VerbContext } from "@sageox/attest";
import { click, clickText, fill, q, read, see, textContaining } from "./page.js";
import { SHELL, showTab, tabView } from "./shell.js";

// Comments on the lines of a change: Review changes
// (apps/desktop/src/features/editor/ReviewView.tsx) opens as an editor tab
// from the Changes tab of the Environment tray. A press on a line's number
// opens a box for a comment, and the bar under the page puts the comments in
// an agent's text bar, where the person sends them.

const TRAY = `${SHELL} aside[aria-label="Environment"]`;
const REVIEW = tabView("Editor");
const BAR = `${REVIEW} section[aria-label="Comments"]`;
const FIELD = `${tabView("Agent")} textarea[aria-label="Message"]`;

/** Opens Review changes for the selected worktree. */
async function openReview(ctx: VerbContext): Promise<void> {
  await showTab(ctx, "Agent");
  await clickText(
    ctx,
    {
      within: `${TRAY} [role="tablist"]`,
      candidates: '[role="tab"]',
      text: "Changes",
      contains: true,
    },
    "Show the Changes tab of the Environment tray",
  );
  await clickText(
    ctx,
    { within: TRAY, candidates: "button", text: "Review changes" },
    "Review the changes",
  );
}

/** What the agent's text bar holds, once it is right by `done`. */
async function inTextBar(ctx: VerbContext, label: string, done: string): Promise<string> {
  const found = await read<{ text: string }>(
    ctx,
    FIELD,
    "(field) => ({ text: field.value })",
    label,
    {
      done,
    },
  );
  return found?.text ?? "";
}

export const verbs = {
  /** Leaves something typed, and not sent, in the agent's text bar. */
  async typed(ctx: VerbContext, body: { text: string }): Promise<{ typed: boolean }> {
    await showTab(ctx, "Agent");
    await see(ctx, FIELD, "The agent tab has a field for a message");
    await fill(ctx, FIELD, body.text, "Type it and leave it there");
    return { typed: true };
  },

  /** Comments on the line of a changed file that says `line`. */
  async comment(
    ctx: VerbContext,
    body: { file: string; line: string; comment: string },
  ): Promise<{ saved: boolean; number: string }> {
    await openReview(ctx);
    const diff = `${REVIEW} table[aria-label=${q(`Diff of ${body.file}`)}]`;
    const project = `(table) => {
      const row = Array.from(table.querySelectorAll("tr[data-index]")).find(
        (one) => one.querySelector(".rv-code")?.textContent === ${JSON.stringify(body.line)},
      );
      return { index: row?.dataset.index ?? "", number: row?.querySelector(".is-new").textContent ?? "" };
    }`;
    const row = await read<{ index: string; number: string }>(
      ctx,
      diff,
      project,
      `Find the line "${body.line}"`,
      { done: "(value) => value.index !== ''" },
    );
    if (!row?.index) throw new Error(`The changes of ${body.file} do not show "${body.line}".`);
    // The box opens under the line, which draws the line anew: the executor
    // then says that what it pressed is gone. The box is the proof of the press.
    const number = `${diff} tr[data-index="${row.index}"] .rv-num.is-new`;
    await click(ctx, number, "Press its number").catch(() => {});
    const box = `${REVIEW} textarea[aria-label=${q(`Comment on line ${row.number} of ${body.file}`)}]`;
    await see(ctx, box, "A box for the comment opens");
    await fill(ctx, box, body.comment, "Write the comment");
    await clickText(
      ctx,
      { within: REVIEW, candidates: "button", text: "Save comment" },
      "Save the comment",
    );
    const bar = await textContaining(ctx, BAR, "1 comment", "The review counts the comment");
    return { saved: bar.includes("1 comment"), number: row.number };
  },

  /** Asks for the comments to be put in the agent's text bar. */
  async add(ctx: VerbContext): Promise<{ asked: boolean }> {
    await clickText(
      ctx,
      { within: BAR, candidates: "button", text: "Add to message" },
      "Add the comments to the message",
    );
    return { asked: true };
  },

  /** Adds the comments to the agent's message and sends it with the Send button. */
  async addAndSend(ctx: VerbContext): Promise<{ sent: boolean; left: string }> {
    await verbs.add(ctx);
    await inTextBar(ctx, "The comments are in the text bar", "(value) => value.text.length > 0");
    await clickText(
      ctx,
      { within: tabView("Agent"), candidates: "button", text: "Send" },
      "Send the message",
    );
    const left = await inTextBar(ctx, "The message has left", "(value) => value.text === ''");
    return { sent: left === "", left };
  },

  /** Whether the comments stayed in the review, which says why, and the text bar is as it was. */
  async refused(
    ctx: VerbContext,
    body: { text: string },
  ): Promise<{ told: boolean; kept: boolean; untouched: boolean; bar: string; field: string }> {
    const bar = await textContaining(
      ctx,
      BAR,
      "The comments are still here.",
      "The review says why nothing was added",
    );
    await showTab(ctx, "Agent");
    const field = await inTextBar(ctx, "Read the agent's text bar", "() => true");
    return {
      told: bar.includes("A command is being typed in that agent's text bar"),
      kept: bar.includes("1 comment"),
      untouched: field === body.text,
      bar,
      field,
    };
  },
};

export const verbsMeta = {
  typed: { title: "Leave something typed in the agent's text bar" },
  comment: { title: "Comment on a changed line" },
  add: { title: "Add the comments to the agent's message" },
  addAndSend: { title: "Add the comments to the agent's message and send it" },
  refused: { title: "Check that nothing was added to the text bar" },
};
