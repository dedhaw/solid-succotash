import type { VerbContext } from "@sageox/attest";
import { click, press, read, see, typeKeys } from "./page.js";
import { showMainTab } from "./shell.js";

// The Terminal tab (apps/desktop/src/features/terminal). Scenarios share one
// daemon, and the tab lists every terminal on it, so these verbs only ever
// look at the terminal in front: the one this scenario just opened.

const PANE = ".terminal-pane:not([hidden])";
/** xterm.js draws the screen as DOM rows, one element per line. */
const SCREEN = `${PANE} .xterm-rows`;

/** xterm pads its rows with non-breaking spaces; make them ordinary. */
const plain = (text: string) => text.replace(/\u00a0/g, " ");

export const verbs = {
  /** Opens a new terminal (it starts in the selected worktree) and runs one command in it. */
  async run(ctx: VerbContext, body: { command: string }): Promise<{ ran: boolean }> {
    await showMainTab(ctx, "Terminal");
    await click(ctx, ".terminal-new", "Open a new terminal");
    await see(ctx, SCREEN, "The terminal appears");
    // The shell has started once it has printed a prompt.
    await read(
      ctx,
      SCREEN,
      '(screen) => ({ text: screen.textContent ?? "" })',
      "Wait for the shell prompt",
      { done: '(value) => value.text.replace(/\\s/g, "").length > 0' },
    );
    await click(ctx, `${PANE} .xterm-screen`, "Click into the terminal");
    await typeKeys(ctx, body.command, "Type the command");
    await press(ctx, "Enter", "Press Enter");
    return { ran: true };
  },

  /** Whether the terminal in front shows `text`. */
  async shows(
    ctx: VerbContext,
    body: { text: string },
  ): Promise<{ shown: boolean; screen: string }> {
    // xterm draws one element per line, so read line by line.
    const project = `(screen) => ({
      text: Array.from(screen.children).map((row) => row.textContent ?? "").join("\\n").replace(/\\u00a0/g, " "),
    })`;
    const found = await read<{ text: string }>(ctx, SCREEN, project, "Read the terminal", {
      done: `(value) => value.text.includes(${JSON.stringify(body.text)})`,
    });
    const screen = plain(found?.text ?? "").trimEnd();
    return { shown: screen.includes(body.text), screen };
  },
};

export const verbsMeta = {
  run: { title: "Open a terminal and run a command" },
  shows: { title: "Look for text in the terminal" },
};
