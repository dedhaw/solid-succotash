import type { VerbContext } from "@sageox/attest";
import { repoPath } from "../daemon/api.js";
import { click, clickText, q, read } from "./page.js";
import { selectWorktree, showTab, tabView } from "./shell.js";
import { SCREEN_TEXT } from "./terminal.js";

// An agent that creates a worktree moves to it (docs/ui-shell.md, "When an
// agent creates a worktree"; apps/desktop/src/app/workspace/sync.ts). What a
// person sees of that:
//
// - the sidebar's Workspaces: which one is selected, and under each branch
//   what its agent is doing ("Stand-in agent · working");
// - the agent tab of the stage, which shows a terminal agent's terminal;
// - the Agents tab of the Environment tray: the agents of the selected
//   workspace;
// - a toast, "Stand-in agent opened <branch>", with a Show button when the
//   window did not go there by itself.
//
// The agent is the stand-in of ../daemon/agents.ts (`startWorktreeMaker`),
// one per repository.

const SHELL = ".shell";
const WORKSPACES = `${SHELL} nav[aria-label="Workspace"] section[aria-label="Workspaces"]`;
const TRAY = `${SHELL} aside[aria-label="Environment"]`;
/** Toasts are a status region of their own, over the window. */
const TOASTS = '.ov-toasts[role="status"]';
/** The stand-in provider's name, as ../daemon/agents.ts defines it. */
const AGENT = "Stand-in agent";

/**
 * The worktree watcher's regular look (10 s, when the folder watch missed
 * the change), the window's wait before it follows an agent (1.2 s) and the
 * requests in between.
 */
const MOVE_MS = 25_000;

/** Whether a line of the window names the stand-in (by its name, or its id while names load). */
const NAMES_AGENT = "(text) => /stand-?in/i.test(text)";

interface Row {
  branch: string;
  /** The worktree's path: the first line of the row's tooltip. */
  path: string;
  /** The whole tooltip: an agent's worktree also says who opened it. */
  title: string;
  selected: boolean;
  /** The line under the branch: the workspace's agent and what it is doing. */
  says: string;
}

const ROWS = `(list) => {
  // With no repository open the last list stays in the page, out of reach.
  const reachable = (row) => !row.closest('[inert], [aria-hidden="true"]');
  const tidy = (element) => (element?.textContent ?? "").replace(/\\s+/g, " ").trim();
  return {
    rows: Array.from(list.querySelectorAll("li > button")).filter(reachable).map((row) => ({
      branch: tidy(row.querySelector(".sb-branch")),
      path: (row.getAttribute("title") ?? "").split("\\n")[0],
      title: row.getAttribute("title") ?? "",
      selected: row.getAttribute("aria-current") === "true",
      says: tidy(row.querySelector(".sb-sub")),
    })),
  };
}`;

/** The sidebar's workspaces, once `done` holds (or as they are when time runs out). */
async function rows(
  ctx: VerbContext,
  label: string,
  done?: string,
  waitMs = MOVE_MS,
): Promise<Row[]> {
  const found = await read<{ rows: Row[] }>(
    ctx,
    WORKSPACES,
    ROWS,
    label,
    done ? { done, waitMs } : {},
  );
  return found?.rows ?? [];
}

const selectedBranch = (list: Row[]) => list.find((row) => row.selected)?.branch ?? "";

/** Selects a workspace of the open repository by its branch, unless it is selected. */
async function selectBranch(ctx: VerbContext, repo: string, branch: string): Promise<void> {
  const wanted = JSON.stringify(branch);
  const list = await rows(
    ctx,
    `Find the ${branch} workspace of ${repo} in the sidebar`,
    `(value) => value.rows.some((row) => row.branch === ${wanted})`,
  );
  const row = list.find((candidate) => candidate.branch === branch);
  if (!row) {
    throw new Error(
      `The sidebar lists no ${branch} workspace; it lists: ${list.map((each) => each.branch).join(", ") || "nothing"}.`,
    );
  }
  if (row.selected) return;
  // A tooltip that also says who opened the worktree has a second line, which
  // a selector cannot spell: such a row is the one whose tooltip starts with
  // the path and is more than the path.
  const path = `${repoPath(ctx, repo)}${branch === "main" ? "" : `/${branch}`}`;
  const button =
    row.title === path
      ? `${WORKSPACES} li > button[title=${q(path)}]`
      : `${WORKSPACES} li > button[title^=${q(path)}]:not([title=${q(path)}])`;
  await click(ctx, button, `Select the ${branch} workspace of ${repo}`);
  await rows(
    ctx,
    `The ${branch} workspace is selected`,
    `(value) => value.rows.some((row) => row.selected && row.branch === ${wanted})`,
    10_000,
  );
}

/**
 * The agents the Environment tray lists for the selected workspace, once
 * `done` holds. The tray is beside a lone pane with the agent (or an editor)
 * in front; the agent tab is brought forward when it has to be.
 */
async function trayAgents(ctx: VerbContext, label: string, done: string): Promise<string[]> {
  const tray = await read<{ shown: boolean }>(
    ctx,
    SHELL,
    '(shell) => ({ shown: shell.dataset.tray === "shown" })',
    "See whether the Environment tray is on screen",
    { highlight: false },
  );
  if (!tray?.shown) await showTab(ctx, "Agent");
  await clickText(
    ctx,
    {
      within: `${TRAY} [role="tablist"]`,
      candidates: '[role="tab"]',
      text: "Agents",
      contains: true,
    },
    "Show the Agents tab of the Environment tray",
  );
  const project = `(tray) => {
    const page = tray.querySelector('[role="tabpanel"][aria-hidden="false"]');
    const names = Array.from(page?.querySelectorAll("button[aria-label]") ?? [])
      .filter((button) => !button.closest('[inert], [aria-hidden="true"]'))
      .map((button) => button.getAttribute("aria-label") ?? "");
    return { names };
  }`;
  const found = await read<{ names: string[] }>(ctx, TRAY, project, label, { done });
  return found?.names ?? [];
}

/** Brings the stand-in's tab to the front from the tray's Agents tab. */
async function showAgent(ctx: VerbContext): Promise<void> {
  const names = await trayAgents(
    ctx,
    "The Environment tray lists the agent",
    `(value) => value.names.some(${NAMES_AGENT})`,
  );
  // By its name, or by its provider's id while the names are still loading
  // (the daemon asks every CLI for its version first, which takes a while
  // on a busy machine).
  const shown = names.find((name) => /stand-?in/i.test(name));
  const text = shown?.includes(AGENT) ? AGENT : shown?.match(/stand-?in/i)?.[0] ?? AGENT;
  await clickText(
    ctx,
    {
      within: `${TRAY} [role="tabpanel"][aria-hidden="false"]`,
      candidates: "button",
      text,
      contains: true,
    },
    "Bring the agent's tab to the front",
  );
}

/** What the agent's terminal shows in the agent tab in front, once it contains `wanted`. */
async function agentScreen(ctx: VerbContext, wanted: string, label: string): Promise<string> {
  const found = await read<{ text: string }>(
    ctx,
    `${tabView("Agent")} .xterm-rows`,
    SCREEN_TEXT,
    label,
    { done: `(value) => value.text.includes(${JSON.stringify(wanted)})` },
  );
  return (found?.text ?? "").trimEnd();
}

/** Whether `branch` is the selected workspace with the agent's terminal in front, saying it opened it. */
async function workingIn(
  ctx: VerbContext,
  repo: string,
  branch: string,
): Promise<{ selected: string; screen: string; there: boolean }> {
  const wanted = JSON.stringify(branch);
  const list = await rows(
    ctx,
    `Wait for ${branch} to be the selected workspace of ${repo}`,
    `(value) => value.rows.some((row) => row.selected && row.branch === ${wanted})`,
  );
  const selected = selectedBranch(list);
  if (selected !== branch) return { selected, screen: "", there: false };
  const line = `standin agent opened ${branch}`;
  const screen = await agentScreen(ctx, line, "Read the agent's terminal in the tab in front");
  return { selected, screen, there: screen.includes(line) };
}

export const verbs = {
  /**
   * The user is watching the agent: its repository's main workspace is
   * selected and the agent's tab is in front, showing its terminal.
   */
  async watch(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ watching: boolean; screen: string }> {
    await selectWorktree(ctx, body.repo, "main");
    await showAgent(ctx);
    const line = `standin agent tidied ${body.repo}`;
    const screen = await agentScreen(ctx, line, "Read the agent's terminal in its tab");
    return { watching: screen.includes(line), screen };
  },

  /**
   * Whether the window went to the agent's new workspace by itself: `branch`
   * is the selected workspace, and the tab in front is the agent's, with the
   * terminal in which it says it opened the branch.
   */
  async followed(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ followed: boolean; selected: string; screen: string }> {
    const now = await workingIn(ctx, body.repo, body.branch);
    return { followed: now.there, selected: now.selected, screen: now.screen };
  },

  /**
   * Whether the window stayed where the user was, and offers the new
   * workspace instead: a toast says who opened which branch ("Stand-in agent
   * opened scout") and has a Show button, and `stayed` is still the selected workspace a moment later (the
   * window follows an agent after 1.2 s, when it does).
   */
  async offered(
    ctx: VerbContext,
    body: { repo: string; branch: string; stayed: string },
  ): Promise<{
    offered: boolean;
    named: boolean;
    stayed: boolean;
    notice: string;
    selected: string;
  }> {
    const project = `(toasts) => {
      const tidy = (element) => (element?.textContent ?? "").replace(/\\s+/g, " ").trim();
      const all = Array.from(toasts.querySelectorAll(".ov-toast")).filter((toast) => !toast.closest("[inert]"));
      const mine = all.find((toast) => tidy(toast).includes(${JSON.stringify(`opened ${body.branch}`)}));
      return {
        notice: tidy(mine?.querySelector(".ov-toast-text") ?? mine),
        show: Array.from(mine?.querySelectorAll("button") ?? []).some((button) => tidy(button) === "Show"),
      };
    }`;
    const toast = await read<{ notice: string; show: boolean }>(
      ctx,
      TOASTS,
      project,
      `Wait for the notice that the agent opened ${body.branch}`,
      { done: "(value) => value.notice.length > 0", waitMs: MOVE_MS },
    );
    // Watched for a moment, not read once: a window that follows the agent
    // does so a little after the worktree appears.
    const list = await rows(
      ctx,
      `See that ${body.stayed} stays the selected workspace`,
      `(value) => !value.rows.some((row) => row.selected && row.branch === ${JSON.stringify(body.stayed)})`,
      1_500,
    );
    const selected = selectedBranch(list);
    const notice = toast?.notice ?? "";
    return {
      offered: notice.endsWith(` opened ${body.branch}`) && toast?.show === true,
      // By the name the rest of the window gives the agent, not its provider's id.
      named: notice === `${AGENT} opened ${body.branch}`,
      stayed: selected === body.stayed,
      notice,
      selected,
    };
  },

  /** Presses Show on the notice, and looks for the agent at work in the workspace it leads to. */
  async showFromNotice(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ shown: boolean; selected: string; screen: string }> {
    // Other scenarios' agents open worktrees on the same machine, and this
    // window is told of each: the button is the one in this branch's notice,
    // and its place among the notices can change before it is pressed.
    const label = `Show the ${body.branch} workspace from the notice`;
    const project = `(toasts) => {
      const tidy = (element) => (element?.textContent ?? "").replace(/\\s+/g, " ").trim();
      const mine = Array.from(toasts.querySelectorAll(".ov-toast")).find(
        (toast) => !toast.closest("[inert]") && tidy(toast).includes(${JSON.stringify(`opened ${body.branch}`)}),
      );
      const button = Array.from(mine?.querySelectorAll("button") ?? []).find((each) => tidy(each) === "Show");
      if (!button) return { path: "" };
      const steps = [];
      for (let node = button; node && node !== document.body; node = node.parentElement) {
        const index = Array.prototype.indexOf.call(node.parentElement.children, node) + 1;
        steps.unshift(node.tagName.toLowerCase() + ":nth-child(" + index + ")");
      }
      return { path: ["body", ...steps].join(" > ") };
    }`;
    for (let attempt = 1; ; attempt++) {
      const found = await read<{ path: string }>(ctx, TOASTS, project, label, {
        done: "(value) => value.path.length > 0",
        highlight: false,
      });
      if (!found?.path) throw new Error(`${label}: the notice has no Show button.`);
      try {
        await click(ctx, found.path, label);
        break;
      } catch (failure) {
        if (attempt === 3) throw failure;
      }
    }
    const now = await workingIn(ctx, body.repo, body.branch);
    return { shown: now.there, selected: now.selected, screen: now.screen };
  },

  /**
   * Where the agent is listed: in the workspace of `branch`, and not in the
   * main one it started in. Both are read twice, the way a person can: on the
   * sidebar, where each workspace says what its agent is doing, and in the
   * Agents tab of the Environment tray, which lists the selected workspace's
   * agents. Main is looked at last and stays selected.
   */
  async listedOnlyIn(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{
    there: boolean;
    inMain: boolean;
    agentsThere: string[];
    agentsInMain: string[];
    sidebar: string[];
  }> {
    const wanted = JSON.stringify(body.branch);
    const named = `(row) => row !== undefined && (${NAMES_AGENT})(row.says)`;
    await selectBranch(ctx, body.repo, body.branch);
    const agentsThere = await trayAgents(
      ctx,
      `Read the agents of the ${body.branch} workspace`,
      `(value) => value.names.some(${NAMES_AGENT})`,
    );
    const list = await rows(
      ctx,
      "Read what each workspace says about its agent",
      `(value) => {
        const named = ${named};
        return named(value.rows.find((row) => row.branch === ${wanted})) &&
          !named(value.rows.find((row) => row.branch === "main"));
      }`,
      10_000,
    );
    const names = (text: string) => /stand-?in/i.test(text);
    const says = (branch: string) => list.find((row) => row.branch === branch)?.says ?? "";

    await selectBranch(ctx, body.repo, "main");
    // The tray stands beside an agent tab. When the agent's tab left main
    // with it and a file is in front, main has no agent tab to bring forward,
    // so the tray (which lists the agents of open tabs) has nobody of main to
    // show: then the sidebar, which goes by where each agent lives, says it.
    let agentsInMain: string[] = [];
    try {
      agentsInMain = await trayAgents(
        ctx,
        "Read the agents of the main workspace",
        `(value) => !value.names.some(${NAMES_AGENT})`,
      );
    } catch {
      agentsInMain = [];
    }
    return {
      there: agentsThere.some(names) && names(says(body.branch)),
      inMain: agentsInMain.some(names) || names(says("main")),
      agentsThere,
      agentsInMain,
      sidebar: list.map((row) => `${row.branch}: ${row.says}`),
    };
  },
};

export const verbsMeta = {
  watch: { title: "Watch an agent in its repository's main workspace" },
  followed: { title: "Check the window followed the agent to its new workspace" },
  offered: { title: "Check the window stayed and offers the agent's new workspace" },
  showFromNotice: { title: "Show the agent's new workspace from the notice" },
  listedOnlyIn: { title: "Check which workspace lists the agent" },
};
