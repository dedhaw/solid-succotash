import type { VerbContext } from "@sageox/attest";
import { repoPath } from "../daemon/api.js";
import { click, q, read, see, textContaining, textOf } from "./page.js";
import { openRepository, showTab } from "./shell.js";

// The agents list (apps/desktop/src/features/agents), which the Agent tab of
// the stage shows once a repository is open. Each scenario has one agent, in
// its own repository, so a session is found by the group of the worktree it
// runs in.

/** Opens the agent's repository and brings the agents list to the front. */
async function showAgents(ctx: VerbContext, repo: string): Promise<void> {
  await openRepository(ctx, repo);
  await showTab(ctx, "Agent");
}

/** The one agent session of a fixture repository's main worktree. */
function sessionRow(ctx: VerbContext, repo: string): string {
  const group = `.agents-group[aria-label=${q(`Agents in ${repoPath(ctx, repo)}`)}]`;
  return `${group} .agents-session`;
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

/** The agent's tab in the Terminal tab: it carries the session's title. */
async function agentTab(ctx: VerbContext, repo: string): Promise<string> {
  const project = `(tabs) => ({
    index: Array.from(tabs.children).findIndex(
      (tab) => (tab.querySelector(".terminal-tab-title")?.textContent ?? "") === ${JSON.stringify(`Tidy ${repo}`)},
    ),
  })`;
  const found = await read<{ index: number }>(
    ctx,
    ".terminal-tabs",
    project,
    "Find the agent's tab",
    {
      done: "(value) => value.index >= 0",
      highlight: false,
    },
  );
  if (!found || found.index < 0) throw new Error(`No terminal tab for the agent in ${repo}.`);
  return `.terminal-tabs > .terminal-tab:nth-child(${found.index + 1})`;
}

export const verbs = {
  /** Stops the running agent of a repository with the Stop button on its row. */
  async stop(ctx: VerbContext, body: { repo: string }): Promise<{ stopped: boolean; row: string }> {
    await showAgents(ctx, body.repo);
    const row = sessionRow(ctx, body.repo);
    await rowSaying(ctx, body.repo, "Running", "The agent is listed as running");
    // A running session's only icon button is Stop.
    await click(ctx, `${row} > .icon-button`, "Stop the agent");
    const text = await rowSaying(ctx, body.repo, "Stopped", "The agent is listed as stopped");
    return { stopped: text.includes("Stopped"), row: text };
  },

  /** Stops the agent, then closes its tab in the Terminal tab. */
  async stopAndCloseTerminal(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ closed: boolean }> {
    const stopped = await verbs.stop(ctx, body);
    if (!stopped.stopped) return { closed: false };
    // The way a user gets there: the agent's row opens its terminal.
    await click(
      ctx,
      `${sessionRow(ctx, body.repo)} button.agents-session-main`,
      "Open the agent's terminal",
    );
    await see(ctx, ".terminal-pane:not([hidden]) .xterm-rows", "A terminal is in front");
    const tab = await agentTab(ctx, body.repo);
    await click(ctx, `${tab} .terminal-tab-close`, "Close the agent's terminal tab");
    return { closed: true };
  },

  /**
   * Opens a stopped agent's terminal from its row in the agents list and
   * looks for `text` there.
   */
  async outputAfterStop(
    ctx: VerbContext,
    body: { repo: string; text: string },
  ): Promise<{ readable: boolean; row: string; front: string; screen: string }> {
    await showAgents(ctx, body.repo);
    const row = await rowSaying(ctx, body.repo, "Stopped", "The agent is listed as stopped");
    await click(
      ctx,
      `${sessionRow(ctx, body.repo)} button.agents-session-main`,
      "Open the agent's terminal",
    );
    await see(ctx, ".terminal-pane:not([hidden]) .xterm-rows", "A terminal is in front");
    // Which terminal came to the front: the agent's own carries its title.
    const front =
      (await textOf(ctx, ".terminal-tab.selected .terminal-tab-title", "Read the tab in front")) ??
      "";
    // Read the terminal in front here: the shared `shows` verb only knows a
    // terminal the scenario opened itself with the shared `run` verb.
    const found = await read<{ text: string }>(
      ctx,
      ".terminal-pane:not([hidden]) .xterm-rows",
      `(screen) => ({
        text: Array.from(screen.children).map((line) => line.textContent ?? "").join("\\n").replace(/\\u00a0/g, " "),
      })`,
      "Read the terminal in front",
      { done: `(value) => value.text.includes(${JSON.stringify(body.text)})` },
    );
    const screen = (found?.text ?? "").trimEnd();
    const shown = { shown: screen.includes(body.text), screen };
    return {
      readable: row.includes("Stopped") && front === `Tidy ${body.repo}` && shown.shown,
      row,
      front,
      screen: shown.screen,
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
    await showAgents(ctx, body.repo);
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
