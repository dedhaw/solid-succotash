import type { VerbContext } from "@sageox/attest";
import { click, clickText, fill, press, q, read, see, textContaining } from "./page.js";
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

const diffOf = (file: string) => `${REVIEW} table[aria-label=${q(`Diff of ${file}`)}]`;

/** Opens Review changes for the selected worktree. Returns how many comments it has. */
async function openReview(ctx: VerbContext): Promise<number> {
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
  await see(ctx, `${REVIEW} table.rv-diff`, "The review shows what changed");
  const count = await read<{ count: number }>(
    ctx,
    REVIEW,
    `(view) => ({
      count: parseInt(view.querySelector(".rv-notes-count")?.textContent ?? "0", 10),
    })`,
    "See how many comments there are",
  );
  return count?.count ?? 0;
}

/** The row of a file's changes that says `line`; with null the first row that is a line. */
async function rowOf(
  ctx: VerbContext,
  file: string,
  line: string | null,
): Promise<{ index: string; number: string }> {
  const project = `(table) => {
    const row = Array.from(table.querySelectorAll("tr[data-index]")).find(
      (one) => ${line === null ? "true" : `one.querySelector(".rv-code")?.textContent === ${JSON.stringify(line)}`},
    );
    return { index: row?.dataset.index ?? "", number: row?.querySelector(".is-new").textContent ?? "" };
  }`;
  const row = await read<{ index: string; number: string }>(
    ctx,
    diffOf(file),
    project,
    line === null ? "Find the first line" : `Find the line "${line}"`,
    { done: "(value) => value.index !== ''" },
  );
  if (!row?.index) throw new Error(`The changes of ${file} do not show "${line}".`);
  return row;
}

/** Writes a comment in the box that opened for `lines` and saves it as the `count`th. */
async function write(
  ctx: VerbContext,
  lines: string,
  comment: string,
  count: number,
): Promise<boolean> {
  const box = `${REVIEW} textarea[aria-label=${q(`Comment on ${lines}`)}]`;
  await see(ctx, box, "A box for the comment opens");
  await fill(ctx, box, comment, "Write the comment");
  await clickText(
    ctx,
    { within: REVIEW, candidates: "button", text: "Save comment" },
    "Save the comment",
  );
  const wanted = `${count} ${count === 1 ? "comment" : "comments"}`;
  return (await textContaining(ctx, BAR, wanted, "The review counts the comment")).includes(wanted);
}

/**
 * Shift and Down on what has the focus. The executor's `press` has no
 * modifiers, so the page is handed the key event, as `shortcut` in page.ts
 * does: the other way to choose several lines is to drag, which it cannot
 * either.
 */
async function shiftDown(ctx: VerbContext, label: string): Promise<void> {
  const send = `() => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", {
      key: "ArrowDown", code: "ArrowDown", shiftKey: true, bubbles: true, cancelable: true,
    }));
    return { sent: true };
  }`;
  const sent = await read<{ sent: boolean }>(ctx, "body", send, label, { highlight: false });
  if (!sent?.sent) throw new Error(`${label}: the keys could not be sent.`);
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
    const before = await openReview(ctx);
    const row = await rowOf(ctx, body.file, body.line);
    // The box opens under the line, which draws the line anew: the executor
    // then says that what it pressed is gone. The box is the proof of the press.
    const number = `${diffOf(body.file)} tr[data-index="${row.index}"] .rv-num.is-new`;
    await click(ctx, number, "Press its number").catch(() => {});
    const saved = await write(ctx, `line ${row.number} of ${body.file}`, body.comment, before + 1);
    return { saved, number: row.number };
  },

  /**
   * Comments on the lines of a changed file from the one that says `from` to
   * the one that says `to`, with the keyboard: arrows choose a line, with
   * Shift several, and Enter opens the box.
   */
  async commentLines(
    ctx: VerbContext,
    body: { file: string; from: string; to: string; comment: string },
  ): Promise<{ saved: boolean; lines: string }> {
    const before = await openReview(ctx);
    const first = await rowOf(ctx, body.file, body.from);
    const last = await rowOf(ctx, body.file, body.to);
    const diff = diffOf(body.file);
    const chosen = (number: string, label: string) =>
      read<{ said: string }>(
        ctx,
        `${REVIEW} [role="status"]:has(+ table[aria-label=${q(`Diff of ${body.file}`)}])`,
        '(status) => ({ said: status.textContent ?? "" })',
        label,
        { done: `(value) => value.said === ${JSON.stringify(`${number} chosen`)}` },
      );
    // On the text of a line: a press on a number would choose that line.
    await click(ctx, `${diff} tr[data-index="${first.index}"] .rv-code`, "Go to the changed lines");
    for (
      let at = Number((await rowOf(ctx, body.file, null)).index);
      at <= Number(first.index);
      at++
    ) {
      await press(ctx, "ArrowDown", "Go down a line");
    }
    await chosen(`line ${first.number}`, `Line ${first.number} is chosen`);
    for (let at = Number(first.index); at < Number(last.index); at++) {
      await shiftDown(ctx, "Choose the next line too");
    }
    const lines = `lines ${first.number} to ${last.number}`;
    await chosen(lines, `The ${lines} are chosen`);
    await press(ctx, "Enter", "Comment on them");
    const saved = await write(ctx, `${lines} of ${body.file}`, body.comment, before + 1);
    return { saved, lines };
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

  /**
   * Picks the agent whose chat is called `title` for the comments, adds them
   * to its message and sends it. `before`: the agent that was picked at first.
   */
  async sendTo(
    ctx: VerbContext,
    body: { title: string },
  ): Promise<{ sent: boolean; chosen: boolean; before: string; picked: string }> {
    const select = `${BAR} select[aria-label="Agent for the comments"]`;
    const picked = async (label: string, done = "() => true") => {
      const project = `(select) => ({
        name: select.selectedOptions[0]?.textContent ?? "",
        steps: Array.from(select.options)
          .findIndex((one) => one.textContent.includes(${JSON.stringify(body.title)})) - select.selectedIndex,
      })`;
      const found = await read<{ name: string; steps: number }>(ctx, select, project, label, {
        done,
      });
      return found ?? { name: "", steps: 0 };
    };
    const first = await picked(
      "See which agent gets the comments",
      `(value) => value.name.includes(${JSON.stringify(body.title)}) || value.steps !== 0`,
    );
    await click(ctx, select, "Open the list of agents");
    for (let step = 0; step < Math.abs(first.steps); step++) {
      await press(ctx, first.steps > 0 ? "ArrowDown" : "ArrowUp", "Go to the next agent");
    }
    await press(ctx, "Enter", "Pick this one");
    const now = await picked("See which agent is picked", "(value) => value.steps === 0");
    const { sent } = await verbs.addAndSend(ctx);
    return {
      sent,
      chosen: now.name.includes(body.title) && !first.name.includes(body.title),
      before: first.name,
      picked: now.name,
    };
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
  commentLines: { title: "Comment on several changed lines" },
  sendTo: { title: "Pick an agent for the comments and send them" },
  add: { title: "Add the comments to the agent's message" },
  addAndSend: { title: "Add the comments to the agent's message and send it" },
  refused: { title: "Check that nothing was added to the text bar" },
};
