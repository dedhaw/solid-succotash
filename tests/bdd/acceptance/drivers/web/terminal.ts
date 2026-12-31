import type { VerbContext } from "@sageox/attest";
import { click, press, q, read, see, typeKeys } from "./page.js";
import { selectedWorktree, tabsOf, viewOf } from "./shell.js";

// Terminal tabs (apps/desktop/src/features/terminal). One tab of the stage is
// one terminal on the machine: a new tab starts a shell in the selected
// worktree, and closing the tab ends it.
//
// The daemon is shared by every scenario of a run, but a window only shows
// the terminals of its own tabs. A verb still never addresses "the terminal
// in front": it keeps the id of the tab it opened and works in that tab's
// view only, so a second terminal or a reload cannot confuse it.

/** Where `run` leaves the tab it opened, for `shows`. */
const TAB_KEY = "terminal.tab";

/** The lines a terminal shows, top to bottom. xterm draws one element per line. */
export const SCREEN_TEXT = `(screen) => ({
  text: Array.from(screen.children).map((row) => row.textContent ?? "").join("\\n").replace(/\\u00a0/g, " "),
})`;

/**
 * Opens a new terminal in the selected worktree, with the sidebar's "New
 * terminal", and returns the id of its tab once its shell has printed a
 * prompt. `viewOf(tab)` is then the selector of its view.
 */
export async function openTerminal(
  ctx: VerbContext,
  label = "Open a new terminal",
): Promise<string> {
  if (!(await selectedWorktree(ctx))) {
    throw new Error("No worktree is selected. Select one first: the terminal starts there.");
  }
  const before = await tabsOf(ctx, "Terminal", "Note the terminals that are already open");
  await click(
    ctx,
    '.shell nav[aria-label="Workspace"] section[aria-label="Terminals"] button[aria-label="New terminal"]',
    label,
  );
  const known = JSON.stringify(before.ids);
  const after = await tabsOf(
    ctx,
    "Terminal",
    "Find the new terminal's tab",
    `(value) => value.front !== "" && !${known}.includes(value.front)`,
  );
  if (!after.front || before.ids.includes(after.front)) {
    throw new Error("The new terminal never came to the front.");
  }
  const view = viewOf(after.front);
  await see(ctx, `${view} .xterm-rows`, "The terminal appears");
  // The shell has started once it has printed a prompt.
  await read(
    ctx,
    `${view} .xterm-rows`,
    '(screen) => ({ text: screen.textContent ?? "" })',
    "Wait for the shell prompt",
    { done: '(value) => value.text.replace(/\\s/g, "").length > 0' },
  );
  return after.front;
}

/** Types a command into the terminal of `tab` (from `openTerminal`) and enters it. */
export async function runIn(ctx: VerbContext, tab: string, command: string): Promise<void> {
  await click(ctx, `${viewOf(tab)} .xterm-screen`, "Click into the terminal");
  await typeKeys(ctx, command, "Type the command");
  await press(ctx, "Enter", "Press Enter");
}

/** What the terminal of `tab` shows, after waiting for it to contain `wanted`. */
export async function screenOf(ctx: VerbContext, tab: string, wanted: string): Promise<string> {
  const found = await read<{ text: string }>(
    ctx,
    `${viewOf(tab)} .xterm-rows`,
    SCREEN_TEXT,
    "Read the terminal",
    { done: `(value) => value.text.includes(${JSON.stringify(wanted)})` },
  );
  return (found?.text ?? "").trimEnd();
}

export const verbs = {
  /** Opens a new terminal (it starts in the selected worktree) and runs one command in it. */
  async run(ctx: VerbContext, body: { command: string }): Promise<{ ran: boolean }> {
    const tab = await openTerminal(ctx);
    ctx.state.set(TAB_KEY, tab);
    await runIn(ctx, tab, body.command);
    return { ran: true };
  },

  /** Whether the terminal this scenario opened with `run` shows `text`. */
  async shows(
    ctx: VerbContext,
    body: { text: string },
  ): Promise<{ shown: boolean; screen: string }> {
    const tab = ctx.state.get(TAB_KEY);
    if (typeof tab !== "string") {
      throw new Error("This scenario has not opened a terminal yet.");
    }
    const screen = await screenOf(ctx, tab, body.text);
    return { shown: screen.includes(body.text), screen };
  },

  /** Types a command into the terminal this scenario opened and looks for `text`. */
  async answers(
    ctx: VerbContext,
    body: { command: string; text: string },
  ): Promise<{ shown: boolean; screen: string }> {
    const tab = ctx.state.get(TAB_KEY);
    if (typeof tab !== "string") {
      throw new Error("This scenario has not opened a terminal yet.");
    }
    await runIn(ctx, tab, body.command);
    const screen = await screenOf(ctx, tab, body.text);
    return { shown: screen.includes(body.text), screen };
  },
};

export const verbsMeta = {
  run: { title: "Open a terminal and run a command" },
  shows: { title: "Look for text in the terminal" },
  answers: { title: "Run a command in the terminal that is open" },
};
