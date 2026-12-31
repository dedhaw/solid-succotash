import type { VerbContext } from "@sageox/attest";
import { repoPath } from "../daemon/api.js";
import { click, clickText, q, read, see, textContaining } from "./page.js";
import { closeSettings, FOCUSED_PANE, frontTabTitle, openSettings, tabView } from "./shell.js";
import { SCREEN_TEXT } from "./terminal.js";

// Agents that run in a terminal (apps/desktop/src/features/agents/AgentsPanel.tsx):
// the "Terminal agents" page of Settings lists them, by worktree. Each
// scenario has one agent, in its own repository, so a session is found by the
// group of the worktree it runs in. An agent's terminal opens as a terminal
// tab of the stage, which carries the session's title.

const SETTINGS = '[role="dialog"][aria-label="Settings"]';

/** The one agent session of a fixture repository's main worktree. */
function sessionRow(ctx: VerbContext, repo: string): string {
  const group = `${SETTINGS} section[aria-label=${q(`Agents in ${repoPath(ctx, repo)}`)}]`;
  return `${group} .agents-session`;
}

/** Opens the Terminal agents page of Settings, unless it is open already. */
async function showAgents(ctx: VerbContext): Promise<void> {
  const open = await see(
    ctx,
    `${SETTINGS} section[aria-label="Agent providers"]`,
    "The agents list is open",
    {
      optional: true,
      timeoutMs: 1_000,
    },
  );
  if (!open) await openSettings(ctx, "Terminal agents");
}

/** The text of an agent's row, once it contains `wanted`. */
async function rowSaying(
  ctx: VerbContext,
  repo: string,
  wanted: string,
  label: string,
): Promise<string> {
  return textContaining(ctx, `${sessionRow(ctx, repo)} .agents-session-meta`, wanted, label);
}

/**
 * Opens a stopped agent's terminal from its row and leaves Settings, which
 * covers the stage. Returns the name of the tab that came to the front.
 */
async function openTerminalOf(ctx: VerbContext, repo: string): Promise<string> {
  await showAgents(ctx);
  await click(
    ctx,
    `${sessionRow(ctx, repo)} button.agents-session-main`,
    "Open the agent's terminal",
  );
  await closeSettings(ctx);
  await see(ctx, `${tabView("Terminal")} .xterm-rows`, "A terminal is in front");
  return frontTabTitle(ctx);
}

export const verbs = {
  /** Stops the running agent of a repository with the Stop button on its row. */
  async stop(ctx: VerbContext, body: { repo: string }): Promise<{ stopped: boolean; row: string }> {
    await showAgents(ctx);
    await rowSaying(ctx, body.repo, "Running", "The agent is listed as running");
    await clickText(
      ctx,
      { within: sessionRow(ctx, body.repo), candidates: "button", text: `Stop Tidy ${body.repo}` },
      "Stop the agent",
    );
    const text = await rowSaying(ctx, body.repo, "Stopped", "The agent is listed as stopped");
    return { stopped: text.includes("Stopped"), row: text };
  },

  /** Stops the agent, opens its terminal from the list, and closes that terminal's tab. */
  async stopAndCloseTerminal(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ closed: boolean; front: string }> {
    const stopped = await verbs.stop(ctx, body);
    if (!stopped.stopped) return { closed: false, front: "" };
    const front = await openTerminalOf(ctx, body.repo);
    if (front !== `Tidy ${body.repo}`) return { closed: false, front };
    await clickText(
      ctx,
      { within: `.shell ${FOCUSED_PANE}`, candidates: "button", text: `Close ${front} tab` },
      "Close the agent's terminal tab",
    );
    return { closed: true, front };
  },

  /**
   * Opens a stopped agent's terminal from its row in the agents list and
   * looks for `text` there.
   */
  async outputAfterStop(
    ctx: VerbContext,
    body: { repo: string; text: string },
  ): Promise<{ readable: boolean; row: string; front: string; screen: string }> {
    await showAgents(ctx);
    const row = await rowSaying(ctx, body.repo, "Stopped", "The agent is listed as stopped");
    // Which terminal came to the front: the agent's own carries its title.
    const front = await openTerminalOf(ctx, body.repo);
    const found = await read<{ text: string }>(
      ctx,
      `${tabView("Terminal")} .xterm-rows`,
      SCREEN_TEXT,
      "Read the terminal in front",
      { done: `(value) => value.text.includes(${JSON.stringify(body.text)})` },
    );
    const screen = (found?.text ?? "").trimEnd();
    return {
      readable:
        row.includes("Stopped") && front === `Tidy ${body.repo}` && screen.includes(body.text),
      row,
      front,
      screen,
    };
  },

  /**
   * Looks for a stopped agent's terminal from its row: clicks the row if it
   * still offers to open one, then reads what the row says.
   */
  async terminalClosed(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ closed: boolean; link: boolean; row: string }> {
    await showAgents(ctx);
    const row = sessionRow(ctx, body.repo);
    const link = `${row} button.agents-session-main`;
    if (
      await see(ctx, link, "The agent's row offers its terminal", {
        optional: true,
        timeoutMs: 2_000,
      })
    ) {
      await click(ctx, link, "Ask for the agent's terminal");
    }
    const text = await rowSaying(ctx, body.repo, "Terminal closed", "Read the agent's row");
    const state = await read<{ link: boolean }>(
      ctx,
      row,
      '(item) => ({ link: !!item.querySelector("button.agents-session-main") })',
      "See whether the row is still a link",
    );
    const stillLink = state?.link ?? true;
    return { closed: text.includes("Terminal closed") && !stillLink, link: stillLink, row: text };
  },
};

export const verbsMeta = {
  stop: { title: "Stop an agent from the agents list" },
  stopAndCloseTerminal: { title: "Stop an agent and close its terminal tab" },
  outputAfterStop: { title: "Open a stopped agent's terminal and read it" },
  terminalClosed: { title: "Check the agents list says a terminal was closed" },
};
