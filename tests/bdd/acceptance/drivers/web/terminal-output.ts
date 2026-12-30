import type { VerbContext } from "@sageox/attest";
import { click, open, press, read, see, typeKeys } from "./page.js";
import { showMainTab } from "./shell.js";
import { verbs as terminal } from "./terminal.js";

// More of the Terminal tab (apps/desktop/src/features/terminal): what a burst
// of output leaves in the scrollback, how a tab says its process ended, and
// what a reload does to a terminal that is in a background tab. Like
// terminal.ts, these verbs look only at this scenario's own terminals.

const PANE = ".terminal-pane:not([hidden])";
const SCREEN = `${PANE} .xterm-rows`;

/** How the tab in front says its process ended. */
const TAB_STATE = `(tab) => {
  const state = tab.querySelector(".terminal-tab-state");
  return { label: state ? state.textContent.trim() : "", warning: !!state && state.classList.contains("failed") };
}`;

/** The lines on screen, top to bottom. */
const SCREEN_TEXT = `(screen) => ({
  text: Array.from(screen.children).map((row) => row.textContent ?? "").join("\\n").replace(/\\u00a0/g, " "),
})`;

/**
 * Reads everything the terminal in front kept, the way a person would: by
 * scrolling back a screen at a time (Shift+PageUp, xterm's own shortcut) from
 * the newest line to the oldest. xterm only draws the rows in view, so there
 * is no other way to see the scrollback from the page, and the `press` action
 * has no modifiers, so the key is sent from here. Starts once `last` is on
 * screen.
 */
function scrollBackThrough(last: number): string {
  return `async (pane) => {
    const rows = () => Array.from(pane.querySelector(".xterm-rows")?.children ?? [])
      .map((row) => (row.textContent ?? "").replace(/\\u00a0/g, " ").trim());
    const numbers = (lines) => lines.filter((line) => /^\\d+$/.test(line)).map(Number);
    const bottom = numbers(rows());
    if (bottom[bottom.length - 1] !== ${last}) return { scanned: false, last: bottom[bottom.length - 1] ?? 0 };

    const keys = pane.querySelector(".xterm-helper-textarea");
    const seen = new Set();
    let ordered = true;
    for (let pages = 0; pages < 2000; pages++) {
      const before = rows();
      const page = numbers(before);
      for (let index = 1; index < page.length; index++) {
        if (page[index] !== page[index - 1] + 1) ordered = false;
      }
      for (const value of page) seen.add(value);
      keys.dispatchEvent(new KeyboardEvent("keydown", {
        key: "PageUp", code: "PageUp", keyCode: 33, which: 33, shiftKey: true, bubbles: true, cancelable: true,
      }));
      let moved = false;
      for (let waited = 0; waited < 100 && !moved; waited++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        moved = rows().join("\\n") !== before.join("\\n");
      }
      // Nothing above this: the oldest line the terminal kept is on screen.
      if (!moved) break;
    }
    const all = Array.from(seen).sort((a, b) => a - b);
    const first = all[0] ?? 0;
    const newest = all[all.length - 1] ?? 0;
    return {
      scanned: true, ordered, first, last: newest, lines: all.length,
      missing: newest - first + 1 - all.length,
    };
  }`;
}

interface Scrollback extends Record<string, unknown> {
  scanned: boolean;
  ordered?: boolean;
  first?: number;
  last?: number;
  lines?: number;
  missing?: number;
}

/**
 * Clicks "New terminal". Scenarios share one daemon, and the first terminal
 * anyone opens turns the empty panel into the tab row, which replaces the
 * button: a click that lands in that instant finds its button gone. A person
 * would click the one now in front of them, so try once more.
 */
async function clickNewTerminal(ctx: VerbContext, label: string): Promise<void> {
  try {
    await click(ctx, ".terminal-new", label);
  } catch {
    await see(ctx, ".terminal-new", "New terminal is on screen");
    await click(ctx, ".terminal-new", `${label} (second try)`);
  }
}

/** Opens a new terminal and runs one command in it, like `terminal.run`. */
async function runInNewTerminal(ctx: VerbContext, command: string): Promise<void> {
  await showMainTab(ctx, "Terminal");
  await clickNewTerminal(ctx, "Open a new terminal");
  await see(ctx, SCREEN, "The terminal appears");
  await read(ctx, SCREEN, SCREEN_TEXT, "Wait for the shell prompt", {
    done: "(value) => value.text.trim().length > 0",
  });
  await click(ctx, `${PANE} .xterm-screen`, "Click into the terminal");
  await typeKeys(ctx, command, "Type the command");
  await press(ctx, "Enter", "Press Enter");
}

/** A CSS path to the first terminal tab that names `folder` (its working directory). */
async function firstTabIn(ctx: VerbContext, folder: string): Promise<string> {
  const project = `(tabs) => {
    const index = Array.from(tabs.children).findIndex(
      (tab) => (tab.querySelector(".terminal-tab-cwd")?.textContent ?? "") === ${JSON.stringify(folder)},
    );
    return { index };
  }`;
  const found = await read<{ index: number }>(
    ctx,
    ".terminal-tabs",
    project,
    `Find the first terminal tab of ${folder}`,
    { done: "(value) => value.index >= 0", highlight: false },
  );
  if (!found || found.index < 0) throw new Error(`No terminal tab for ${folder}.`);
  return `.terminal-tabs > .terminal-tab:nth-child(${found.index + 1}) [role="tab"]`;
}

export const verbs = {
  /**
   * Whether the terminal kept every numbered line up to `last`, in order.
   * xterm keeps the newest 10,000 lines, so `first` says where that begins.
   */
  async keptEveryLine(
    ctx: VerbContext,
    body: { last: string },
  ): Promise<Scrollback & { complete: boolean }> {
    const last = Number(body.last);
    const found = await read<Scrollback>(
      ctx,
      PANE,
      scrollBackThrough(last),
      "Scroll back through the terminal, reading every line",
      { done: "(value) => value.scanned === true", waitMs: 90_000 },
    );
    const result: Scrollback = found ?? { scanned: false };
    const complete =
      result.scanned &&
      result.ordered === true &&
      result.missing === 0 &&
      result.last === last &&
      // At least most of what xterm can hold was really read.
      (result.lines ?? 0) >= Math.min(last, 9_000);
    return { ...result, complete };
  },

  /** Opens a terminal, runs a command that fails, then leaves the shell with `exit`. */
  async leaveShellAfterFailure(ctx: VerbContext): Promise<{ left: boolean }> {
    await runInNewTerminal(ctx, "false");
    await typeKeys(ctx, "exit", "Type exit");
    await press(ctx, "Enter", "Press Enter");
    return { left: true };
  },

  /** How the tab in front says its shell ended: the label, and whether it is a warning. */
  async endedQuietly(ctx: VerbContext): Promise<{
    quietly: boolean;
    label: string;
    warning: boolean;
    screen: string;
  }> {
    const tab = await read<{ label: string; warning: boolean }>(
      ctx,
      ".terminal-tab.selected",
      TAB_STATE,
      "Read how the terminal's tab says it ended",
      { done: '(value) => value.label !== ""' },
    );
    const shown = await read<{ text: string }>(ctx, SCREEN, SCREEN_TEXT, "Read the terminal", {
      done: '(value) => value.text.includes("ended") || value.text.includes("exited")',
    });
    const label = tab?.label ?? "";
    const warning = tab?.warning ?? false;
    const screen = (shown?.text ?? "").trimEnd();
    return {
      quietly: label === "ended" && !warning && !screen.includes("exited with code"),
      label,
      warning,
      screen,
    };
  },

  /**
   * Runs `command` in a new terminal, waits for it to print "started", then
   * opens a second terminal, which puts the first in a background tab.
   */
  async runThenOpenAnother(
    ctx: VerbContext,
    body: { command: string },
  ): Promise<{ ready: boolean }> {
    await runInNewTerminal(ctx, body.command);
    const first = await terminal.shows(ctx, { text: "started" });
    if (!first.shown) return { ready: false };
    await clickNewTerminal(ctx, "Open a second terminal");
    // The pane in front changes to the new, still empty, terminal.
    const second = await read<{ text: string }>(
      ctx,
      SCREEN,
      SCREEN_TEXT,
      "The second terminal is in front",
      {
        done: '(value) => !value.text.includes("started") && value.text.trim().length > 0',
      },
    );
    return { ready: !!second && !second.text.includes("started") };
  },

  /** Reloads Workspace and waits for the terminals to be listed again. */
  async reloadWithTerminals(ctx: VerbContext): Promise<{ reloaded: boolean }> {
    await open(ctx, "Reload Workspace");
    await showMainTab(ctx, "Terminal");
    await see(ctx, SCREEN, "The terminals are back");
    return { reloaded: true };
  },

  /**
   * Brings the first terminal of a repository to the front and reads whether
   * the program in it was told its terminal changed size ("resized").
   */
  async keptItsSize(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ kept: boolean; screen: string }> {
    await showMainTab(ctx, "Terminal");
    await click(ctx, await firstTabIn(ctx, body.repo), `Show the first terminal of ${body.repo}`);
    const replayed = await read<{ text: string }>(ctx, SCREEN, SCREEN_TEXT, "Read the terminal", {
      done: '(value) => value.text.includes("started")',
    });
    // A resize would already be on screen; give a late one a moment to show.
    const later = await read<{ text: string }>(ctx, SCREEN, SCREEN_TEXT, "Look for a resize", {
      done: '(value) => value.text.includes("resized")',
      waitMs: 2_000,
    });
    const screen = (later?.text ?? replayed?.text ?? "").trimEnd();
    return {
      kept: screen.includes("started") && !screen.includes("resized"),
      screen,
    };
  },
};

export const verbsMeta = {
  keptEveryLine: {
    title: "Scroll back through the terminal and check every line",
  },
  leaveShellAfterFailure: {
    title: "Leave a terminal's shell after a failed command",
  },
  endedQuietly: { title: "Read how the terminal's tab says it ended" },
  runThenOpenAnother: { title: "Run a command, then open a second terminal" },
  reloadWithTerminals: { title: "Reload Workspace with terminals open" },
  keptItsSize: { title: "Check a background terminal was not resized" },
};
