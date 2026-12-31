import type { VerbContext } from "@sageox/attest";
import { click, open, press, read, see, typeKeys } from "./page.js";
import { connected, stripTab, viewOf } from "./shell.js";
import { openTerminal, runIn, SCREEN_TEXT } from "./terminal.js";

// More of the terminal tabs (apps/desktop/src/features/terminal): what a burst
// of output leaves in the scrollback, how a terminal says its process ended,
// and what a reload does to a terminal in a background tab. Like terminal.ts,
// these verbs keep the id of each tab they open and look only at its view.

/** Where the terminals a scenario opened are kept: the first, and the one opened last. */
const FIRST_KEY = "terminal-output.first";
const LAST_KEY = "terminal-output.last";

function tabFrom(ctx: VerbContext, key: string): string {
  const tab = ctx.state.get(key);
  if (typeof tab !== "string") throw new Error("This scenario has not opened a terminal yet.");
  return tab;
}

/** Opens a new terminal, remembers its tab and runs one command in it. */
async function runInNewTerminal(ctx: VerbContext, command: string): Promise<string> {
  const tab = await openTerminal(ctx);
  if (typeof ctx.state.get(FIRST_KEY) !== "string") ctx.state.set(FIRST_KEY, tab);
  ctx.state.set(LAST_KEY, tab);
  await runIn(ctx, tab, command);
  return tab;
}

/**
 * Reads everything a terminal kept (run on its view), the way a person would: by
 * scrolling back a screen at a time (Shift+PageUp, xterm's own shortcut) from
 * the newest line to the oldest. xterm only draws the rows in view, so there
 * is no other way to see the scrollback from the page, and the `press` action
 * has no modifiers, so the key is sent from here. Starts once `last` is on
 * screen.
 */
function scrollBackThrough(last: number): string {
  return `async (view) => {
    const rows = () => Array.from(view.querySelector(".xterm-rows")?.children ?? [])
      .map((row) => (row.textContent ?? "").replace(/\\u00a0/g, " ").trim());
    const numbers = (lines) => lines.filter((line) => /^\\d+$/.test(line)).map(Number);
    const bottom = numbers(rows());
    if (bottom[bottom.length - 1] !== ${last}) return { scanned: false, last: bottom[bottom.length - 1] ?? 0 };

    const keys = view.querySelector(".xterm-helper-textarea");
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
      viewOf(tabFrom(ctx, LAST_KEY)),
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

  /** Opens a terminal and prints the numbers from 1 to `last` in it, one per line. */
  async printNumbers(ctx: VerbContext, body: { last: string }): Promise<{ ran: boolean }> {
    if (!/^\d+$/.test(body.last)) throw new Error(`"${body.last}" is not a whole number.`);
    await runInNewTerminal(ctx, `seq 1 ${body.last}`);
    return { ran: true };
  },

  /** Opens a terminal, runs a command that fails, then leaves the shell with `exit`. */
  async leaveShellAfterFailure(ctx: VerbContext): Promise<{ left: boolean }> {
    await runInNewTerminal(ctx, "false");
    await typeKeys(ctx, "exit", "Type exit");
    await press(ctx, "Enter", "Press Enter");
    return { left: true };
  },

  /**
   * How the terminal says its shell ended: the words under it ("Ended", or
   * "Exit 1" for a command that failed), and whether they are a warning.
   */
  async endedQuietly(ctx: VerbContext): Promise<{
    quietly: boolean;
    label: string;
    warning: boolean;
    screen: string;
  }> {
    const view = viewOf(tabFrom(ctx, LAST_KEY));
    const state = await read<{ label: string; warning: boolean }>(
      ctx,
      view,
      `(view) => {
        const ended = view.querySelector(".tl-ended");
        const words = ended?.querySelector(".tl-ended-text") ?? null;
        return {
          label: (words?.textContent ?? "").trim(),
          warning: ended?.getAttribute("data-failed") === "true",
        };
      }`,
      "Read how the terminal says it ended",
      { done: '(value) => value.label !== ""' },
    );
    const shown = await read<{ text: string }>(
      ctx,
      `${view} .xterm-rows`,
      SCREEN_TEXT,
      "Read the terminal",
    );
    const label = state?.label ?? "";
    const warning = state?.warning ?? false;
    const screen = (shown?.text ?? "").trimEnd();
    return {
      quietly: label === "Ended" && !warning && !screen.includes("exited with code"),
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
    const first = await runInNewTerminal(ctx, body.command);
    const started = await read<{ text: string }>(
      ctx,
      `${viewOf(first)} .xterm-rows`,
      SCREEN_TEXT,
      "Read the terminal",
      { done: '(value) => value.text.includes("started")' },
    );
    if (!started?.text.includes("started")) return { ready: false };
    const second = await openTerminal(ctx, "Open a second terminal");
    ctx.state.set(LAST_KEY, second);
    // The first one is behind it now.
    const behind = await read<{ hidden: boolean }>(
      ctx,
      viewOf(first),
      '(view) => ({ hidden: view.getAttribute("aria-hidden") === "true" })',
      "The first terminal is in a background tab",
      { done: "(value) => value.hidden" },
    );
    return { ready: behind?.hidden === true };
  },

  /** Reloads Workspace and waits for the terminal tabs to be back. */
  async reloadWithTerminals(ctx: VerbContext): Promise<{ reloaded: boolean }> {
    await open(ctx, "Reload Workspace");
    await connected(ctx, "Workspace reaches the daemon again");
    await see(ctx, `${viewOf(tabFrom(ctx, LAST_KEY))} .xterm-rows`, "The terminals are back");
    return { reloaded: true };
  },

  /**
   * Brings the first terminal this scenario opened to the front and reads
   * whether the program in it was told its terminal changed size ("resized").
   */
  async keptItsSize(ctx: VerbContext): Promise<{ kept: boolean; screen: string }> {
    const first = tabFrom(ctx, FIRST_KEY);
    const screen = `${viewOf(first)} .xterm-rows`;
    await click(ctx, stripTab(first), "Show the first terminal");
    const replayed = await read<{ text: string }>(ctx, screen, SCREEN_TEXT, "Read the terminal", {
      done: '(value) => value.text.includes("started")',
    });
    // A resize would already be on screen; give a late one a moment to show.
    const later = await read<{ text: string }>(ctx, screen, SCREEN_TEXT, "Look for a resize", {
      done: '(value) => value.text.includes("resized")',
      waitMs: 2_000,
    });
    const text = (later?.text ?? replayed?.text ?? "").trimEnd();
    return { kept: text.includes("started") && !text.includes("resized"), screen: text };
  },
};

export const verbsMeta = {
  keptEveryLine: {
    title: "Scroll back through the terminal and check every line",
  },
  printNumbers: { title: "Print a long run of numbered lines in a new terminal" },
  leaveShellAfterFailure: {
    title: "Leave a terminal's shell after a failed command",
  },
  endedQuietly: { title: "Read how the terminal says it ended" },
  runThenOpenAnother: { title: "Run a command, then open a second terminal" },
  reloadWithTerminals: { title: "Reload Workspace with terminals open" },
  keptItsSize: { title: "Check a background terminal was not resized" },
};
