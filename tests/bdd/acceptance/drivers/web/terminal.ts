import type { VerbContext } from "@sageox/attest";
import { click, clickText, press, q, read, see, typeKeys } from "./page.js";
import { showMainTab } from "./shell.js";

// The Terminal tab (apps/desktop/src/features/terminal).
//
// Terminals are shared. Scenarios run at the same time against one daemon,
// and every window lists every terminal on it. Until this window's own new
// terminal exists, the panel shows whichever terminal is last in the list,
// which may belong to another scenario. So nothing here ever addresses "the
// terminal in front": a verb first finds this scenario's own tab, then works
// in that tab's pane only.

const TAB = '.terminal-tabs [role="tab"]';
/** Where `run` leaves the pane it opened, for `shows`. */
const PANE_KEY = "terminal.pane";

/** The ids of every terminal tab the window lists right now. */
async function tabIds(ctx: VerbContext, label: string): Promise<string[]> {
  const found = await read<{ ids: string[] }>(
    ctx,
    ".main",
    `(main) => ({ ids: Array.from(main.querySelectorAll(${JSON.stringify(TAB)})).map((tab) => tab.id) })`,
    label,
    { highlight: false },
  );
  return found?.ids ?? [];
}

/**
 * Opens a new terminal in the selected worktree and returns a selector for
 * its pane, once its shell has printed a prompt. The terminal is recognised
 * as this scenario's own by three things together: its tab did not exist
 * before, it is the selected tab, and it started in the selected worktree.
 */
export async function openTerminal(ctx: VerbContext): Promise<string> {
  await showMainTab(ctx, "Terminal");
  const worktree = await read<{ path: string }>(
    ctx,
    ".topbar-worktree",
    '(label) => ({ path: label.getAttribute("title") ?? "" })',
    "Read the selected worktree",
  );
  if (!worktree?.path) {
    throw new Error(
      "No worktree is selected. Select one first: a terminal in the home folder cannot be told apart from another scenario's.",
    );
  }
  const before = await tabIds(ctx, "Note the terminals that are already open");
  // By its words, not its class: when the list of terminals failed to load,
  // the same spot holds a "Try again" button with the same class.
  const newTerminal = { within: ".terminal", candidates: "button", text: "New terminal" };
  try {
    await clickText(ctx, newTerminal, "Open a new terminal");
  } catch {
    // Either the list failed to load (a dropped request; "Try again" reloads
    // it), or the button was redrawn in the middle of the click because the
    // daemon's first terminal appeared. Neither attempt created a terminal.
    const retry = await read<{ shown: boolean }>(
      ctx,
      ".terminal",
      `(panel) => ({ shown: Array.from(panel.querySelectorAll("button")).some((button) => (button.textContent ?? "").trim() === "Try again") })`,
      "Check whether the terminal list failed to load",
      { highlight: false },
    );
    if (retry?.shown) {
      await clickText(
        ctx,
        { within: ".terminal", candidates: "button", text: "Try again" },
        "Load the terminal list again",
      );
    }
    await clickText(ctx, newTerminal, "Open a new terminal (again)");
  }
  const mine = await read<{ pane: string }>(
    ctx,
    ".main",
    `(main) => {
      const before = new Set(${JSON.stringify(before)});
      const tab = Array.from(main.querySelectorAll(${JSON.stringify(TAB)})).find(
        (candidate) =>
          !before.has(candidate.id) &&
          candidate.getAttribute("aria-selected") === "true" &&
          candidate.getAttribute("title") === ${JSON.stringify(worktree.path)},
      );
      return { pane: tab ? (tab.getAttribute("aria-controls") ?? "") : "" };
    }`,
    "Find this scenario's own new terminal",
    { done: "(value) => value.pane.length > 0", highlight: false },
  );
  if (!mine?.pane) throw new Error("The new terminal never came to the front.");
  const pane = `[id=${q(mine.pane)}]`;
  await see(ctx, `${pane} .xterm-rows`, "The terminal appears");
  // The shell has started once it has printed a prompt.
  await read(
    ctx,
    `${pane} .xterm-rows`,
    '(screen) => ({ text: screen.textContent ?? "" })',
    "Wait for the shell prompt",
    { done: '(value) => value.text.replace(/\\s/g, "").length > 0' },
  );
  return pane;
}

/** Types a command into the terminal in `pane` (from `openTerminal`) and enters it. */
export async function runIn(ctx: VerbContext, pane: string, command: string): Promise<void> {
  await click(ctx, `${pane} .xterm-screen`, "Click into the terminal");
  await typeKeys(ctx, command, "Type the command");
  await press(ctx, "Enter", "Press Enter");
}

/** What the terminal in `pane` shows, after waiting for it to contain `wanted`. */
export async function screenOf(ctx: VerbContext, pane: string, wanted: string): Promise<string> {
  // xterm draws one element per line, so read line by line.
  const project = `(screen) => ({
    text: Array.from(screen.children).map((row) => row.textContent ?? "").join("\\n").replace(/\\u00a0/g, " "),
  })`;
  const found = await read<{ text: string }>(
    ctx,
    `${pane} .xterm-rows`,
    project,
    "Read the terminal",
    {
      done: `(value) => value.text.includes(${JSON.stringify(wanted)})`,
    },
  );
  return plain(found?.text ?? "").trimEnd();
}

/** xterm pads its rows with non-breaking spaces; make them ordinary. */
const plain = (text: string) => text.replace(/\u00a0/g, " ");

export const verbs = {
  /** Opens a new terminal (it starts in the selected worktree) and runs one command in it. */
  async run(ctx: VerbContext, body: { command: string }): Promise<{ ran: boolean }> {
    const pane = await openTerminal(ctx);
    ctx.state.set(PANE_KEY, pane);
    await runIn(ctx, pane, body.command);
    return { ran: true };
  },

  /** Whether the terminal this scenario opened with `run` shows `text`. */
  async shows(
    ctx: VerbContext,
    body: { text: string },
  ): Promise<{ shown: boolean; screen: string }> {
    const pane = ctx.state.get(PANE_KEY);
    if (typeof pane !== "string") {
      throw new Error("This scenario has not opened a terminal yet.");
    }
    const screen = await screenOf(ctx, pane, body.text);
    return { shown: screen.includes(body.text), screen };
  },
};

export const verbsMeta = {
  run: { title: "Open a terminal and run a command" },
  shows: { title: "Look for text in the terminal" },
};
