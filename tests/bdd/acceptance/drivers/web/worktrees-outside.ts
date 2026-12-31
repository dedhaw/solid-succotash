import type { VerbContext } from "@sageox/attest";
import { daemonCall, repoPath } from "../daemon/api.js";
import { click, clickText, press, q, read, see, typeKeys } from "./page.js";
import { closeSettings, openSettings, showTab } from "./shell.js";
import { openWorktreesPage } from "./worktrees.js";

const SETTINGS = '[role="dialog"][aria-label="Settings"]';

// Worktrees that change behind the Worktrees panel's back: git run by hand in
// a terminal, which the daemon does not watch, and the panel catching up
// (apps/desktop/src/features/worktrees/Panel.tsx, "Keeping the list current"
// in docs/features/worktrees.md).
//
// The terminal verbs type one key at a time, so every command here is made of
// lowercase letters, digits and spaces. That is why worktrees are added inside
// the repository under a plain name: `git worktree add hotfix`.

interface ListedWorktree {
  path: string;
  branch: string | null;
  prunable: boolean;
  dirty: boolean;
}

/** What git says about one repository, asked through the daemon (which asks git each time). */
async function gitWorktrees(ctx: VerbContext, repo: string): Promise<ListedWorktree[]> {
  const path = repoPath(ctx, repo);
  const answer = await daemonCall(ctx, "GET", "/api/worktrees");
  const entries = Array.isArray(answer.json) ? answer.json : [];
  const entry = entries.find(
    (candidate) => (candidate as { repo?: { path?: string } })?.repo?.path === path,
  ) as { worktrees?: ListedWorktree[] } | undefined;
  return entry?.worktrees ?? [];
}

/**
 * Waits for a command typed into a terminal to have taken effect on disk.
 * Nothing in the window says so (that is the point of these scenarios), so
 * git is asked until `settled` holds.
 */
async function onDisk(
  ctx: VerbContext,
  repo: string,
  settled: (worktrees: ListedWorktree[]) => boolean,
): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt++) {
    if (settled(await gitWorktrees(ctx, repo))) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

/**
 * Opens a terminal in the selected worktree, whose directory is `cwd`, and
 * runs one command in it.
 *
 * Every window lists every terminal on the daemon, and until its own new one
 * exists the window shows somebody else's. So this waits for the tab in front
 * to be one that started in `cwd` (each scenario has its own repository, so
 * that is this scenario's terminal) and types into exactly that pane.
 */
async function runInTerminal(ctx: VerbContext, cwd: string, command: string): Promise<void> {
  await showTab(ctx, "Terminal");
  try {
    await click(ctx, ".terminal-new", "Open a new terminal");
  } catch {
    // The button is redrawn when the first terminal of the daemon appears,
    // which another scenario can cause in the middle of the click.
    await see(ctx, ".terminal-new", "The new-terminal button is back");
    await click(ctx, ".terminal-new", "Open a new terminal (again)");
  }
  const tab = `.terminal-tab.selected [role="tab"][title=${q(cwd)}]`;
  await see(ctx, tab, "The new terminal is in front");
  const found = await read<{ pane: string }>(
    ctx,
    tab,
    '(tab) => ({ pane: tab.getAttribute("aria-controls") ?? "" })',
    "Find the new terminal's pane",
  );
  if (!found?.pane) throw new Error("The new terminal has no pane.");
  const pane = `[id=${q(found.pane)}]`;
  await see(ctx, `${pane} .xterm-rows`, "The terminal appears");
  // The shell has started once it has printed a prompt.
  await read(
    ctx,
    `${pane} .xterm-rows`,
    '(screen) => ({ text: screen.textContent ?? "" })',
    "Wait for the shell prompt",
    { done: '(value) => value.text.replace(/\\s/g, "").length > 0' },
  );
  await click(ctx, `${pane} .xterm-screen`, "Click into the terminal");
  await typeKeys(ctx, command, "Type the command");
  await press(ctx, "Enter", "Press Enter");
}

/** The row of one worktree on the Worktrees page, found by its branch. */
const ROW = `(repo, branch) =>
  Array.from(repo.querySelectorAll(".wt-list .wt-item")).find(
    (item) => (item.querySelector(".wt-select")?.textContent ?? "").trim() === branch,
  ) ?? null`;

export const verbs = {
  /** Gives a repository a worktree through the daemon, for a `Given`. */
  async seed(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ seeded: boolean }> {
    const root = repoPath(ctx, body.repo);
    const listed = await daemonCall(ctx, "GET", "/api/worktrees");
    const entries = Array.isArray(listed.json) ? listed.json : [];
    const id = (
      entries.find((entry) => (entry as { repo?: { path?: string } })?.repo?.path === root) as
        | { repo?: { id?: string } }
        | undefined
    )?.repo?.id;
    if (!id) return { seeded: false };
    // Inside the repository under the branch's own name, so that git commands
    // typed later can name it without punctuation.
    await daemonCall(ctx, "POST", "/api/worktrees", {
      body: { repo: id, branch: body.branch, path: `${root}/${body.branch}` },
    });
    const worktrees = await gitWorktrees(ctx, body.repo);
    return { seeded: worktrees.some((worktree) => worktree.branch === body.branch) };
  },

  /** Adds a worktree the way people do when they are already in a terminal: with git. */
  async addWithGit(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ added: boolean }> {
    await runInTerminal(ctx, repoPath(ctx, body.repo), `git worktree add ${body.branch}`);
    const added = await onDisk(ctx, body.repo, (worktrees) =>
      worktrees.some((worktree) => worktree.branch === body.branch),
    );
    return { added };
  },

  /** Removes a worktree with git, from a terminal. */
  async removeWithGit(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ removed: boolean }> {
    // Typed in the worktree itself, which is where the selection put the terminal.
    await runInTerminal(
      ctx,
      `${repoPath(ctx, body.repo)}/${body.branch}`,
      `git worktree remove ${body.branch}`,
    );
    const removed = await onDisk(
      ctx,
      body.repo,
      (worktrees) => !worktrees.some((worktree) => worktree.branch === body.branch),
    );
    return { removed };
  },

  /** Leaves an untracked file in the selected worktree, from a terminal. */
  async dirtyFromTerminal(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ dirty: boolean }> {
    await runInTerminal(ctx, repoPath(ctx, body.repo), "touch scratch");
    const dirty = await onDisk(ctx, body.repo, (worktrees) =>
      worktrees.some((worktree) => worktree.branch === body.branch && worktree.dirty),
    );
    return { dirty };
  },

  /**
   * Asks Workspace to read the worktree list again: the Refresh button of the
   * Worktrees page in Settings. Settings is closed again afterwards, so what
   * the rest of the window shows can be looked at.
   */
  async refresh(ctx: VerbContext): Promise<{ refreshed: boolean }> {
    await openSettings(ctx, "Worktrees");
    await clickText(
      ctx,
      { within: SETTINGS, candidates: "button", text: "Refresh worktrees" },
      "Refresh the worktree list",
    );
    await closeSettings(ctx);
    return { refreshed: true };
  },

  /**
   * Whether Workspace marks a worktree as having uncommitted changes. The
   * mark is on the worktree's row on the Worktrees page of Settings.
   */
  async uncommitted(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ marked: boolean; listed: boolean }> {
    const entry = await openWorktreesPage(ctx, body.repo);
    const project = `(repo) => {
      const row = (${ROW})(repo, ${JSON.stringify(body.branch)});
      return { listed: row !== null, marked: row !== null && row.querySelector(".wt-dirty") !== null };
    }`;
    const found = await read<{ listed: boolean; marked: boolean }>(
      ctx,
      entry,
      project,
      `Look for the uncommitted-changes mark on ${body.branch} of ${body.repo}`,
      { done: "(value) => value.marked" },
    );
    await closeSettings(ctx);
    return { marked: found?.marked ?? false, listed: found?.listed ?? false };
  },

  /**
   * Whether Workspace has stopped pointing at a worktree that is gone: the
   * sidebar no longer lists it and does not mark it as the selected one.
   * `selected` says what is selected instead ("" for nothing: no repository
   * is open any more).
   */
  async deselected(
    ctx: VerbContext,
    body: { repo: string; branch: string },
  ): Promise<{ deselected: boolean; selected: string; stillListed: boolean }> {
    const gone = `${repoPath(ctx, body.repo)}/${body.branch}`;
    const project = `(shell) => {
      const rows = Array.from(
        shell.querySelectorAll('nav[aria-label="Workspace"] section[aria-label="Workspaces"] li > button'),
      );
      return {
        stillListed: rows.some((row) => row.getAttribute("title") === ${JSON.stringify(gone)}),
        selected: rows.find((row) => row.getAttribute("aria-current") === "true")?.getAttribute("title") ?? "",
      };
    }`;
    const found = await read<{ stillListed: boolean; selected: string }>(
      ctx,
      ".shell",
      project,
      "Read which worktrees the sidebar lists and which one is selected",
      {
        done: `(value) => !value.stillListed && value.selected !== ${JSON.stringify(gone)}`,
        highlight: false,
      },
    );
    return {
      deselected: found !== null && !found.stillListed && found.selected !== gone,
      selected: found?.selected ?? "",
      stillListed: found?.stillListed ?? true,
    };
  },
};

export const verbsMeta = {
  seed: { title: "Give a repository a worktree through the daemon" },
  addWithGit: { title: "Add a worktree with git in a terminal" },
  removeWithGit: { title: "Remove a worktree with git in a terminal" },
  dirtyFromTerminal: { title: "Leave an uncommitted file from a terminal" },
  refresh: { title: "Refresh the worktree list" },
  uncommitted: { title: "Look for the uncommitted-changes mark" },
  deselected: { title: "Check that no removed worktree is still selected" },
};
