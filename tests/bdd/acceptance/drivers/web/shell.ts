import type { VerbContext } from "@sageox/attest";
import { daemonFacts, repoPath } from "../daemon/api.js";
import { click, clickText, fill, open, press, q, read, see } from "./page.js";

// The app shell (packages/ui/src/app, docs/ui-shell.md): loading Workspace,
// the connection status, opening a repository, the workspaces in the sidebar,
// the tabs of the stage and the Settings dialog. Feature panels have their
// own modules and come here for all of that.
//
// Controls are found by role and name inside `.shell`, so that a control
// moving from one bar to another does not break the suite. The few hooks that
// are not names are the ones docs/ui-shell.md gives as the shell's contract:
// `.shell[data-repo]` and `[data-tray]`, the regions' `aria-label`s, and the
// stage's `.st-view[data-tab][data-kind]` (a tab's view, with the kind's label
// as its `aria-label`) and `.st-tab[data-tab]` (the tab in the strip).

export const SHELL = ".shell";
/** The connection status of the top bar. Its class says which: `status-online` while connected. */
const STATUS = `${SHELL} [role="status"].status`;
const WELCOME = `${SHELL} [aria-label="Welcome"]`;
export const SWITCHER = `${SHELL} button[aria-label="Switch repository"]`;
export const REPO_MENU = `${SHELL} [role="menu"][aria-label="Repositories"]`;
/** The sidebar's list of the open repository's workspaces. */
export const WORKSPACES = `${SHELL} nav[aria-label="Workspace"] section[aria-label="Workspaces"]`;
export const SETTINGS = '[role="dialog"][aria-label="Settings"]';

/**
 * The rows under Workspaces, wherever the list nests them. A workspace's own
 * row is a button that holds its name; a workspace of several worktrees also
 * lists each of them under its row, in a list called "Worktrees of <name>".
 */
const NESTED_LIST = '[aria-label^="Worktrees of "]';
export const WORKSPACE_ROW = `button[title]:has(.sb-branch):not(${NESTED_LIST} *)`;
export const WORKTREE_ROW = `${NESTED_LIST} button[title]:has(.sb-branch)`;

/**
 * The pane that has the focus, on the selected workspace's stage. The stages
 * of the other workspaces stay in the page, parked, each with a pane of its own.
 */
export const FOCUSED_PANE = ".st-panes:not(.st-parked) .st-pane.st-focused";

/** A tab kind's view on the stage, while it is the one in front of its pane. */
export function tabView(kind: string): string {
  return `${SHELL} .st-view[aria-label=${q(kind)}][aria-hidden="false"]`;
}

/** The last segment of a path: what the shell calls a repository. */
function nameOf(path: string): string {
  return path.replace(/\/+$/, "").split("/").pop() ?? path;
}

interface ShellState {
  /** A repository is open (otherwise the welcome screen shows). */
  open: boolean;
  /** The open repository's name, as the top bar's switcher shows it. */
  name: string;
  /** The welcome screen is showing its path field and the known repositories. */
  asking: boolean;
  /** Settings is open: the top bar is its own, with no repository switcher. */
  settings: boolean;
}

const SHELL_STATE = `(shell) => {
  const reachable = (element) => element && !element.closest('[inert], [aria-hidden="true"]');
  const switcher = shell.querySelector('button[aria-label="Switch repository"]');
  const field = shell.querySelector('[aria-label="Welcome"] input');
  return {
    open: shell.dataset.repo === "open",
    name: reachable(switcher) ? (switcher.textContent ?? "").trim() : "",
    asking: !!reachable(field),
    settings: !!shell.querySelector('[role="dialog"][aria-label="Settings"]'),
  };
}`;

async function shellState(ctx: VerbContext, label: string, done?: string): Promise<ShellState> {
  const state = await read<ShellState>(ctx, SHELL, SHELL_STATE, label, {
    highlight: false,
    ...(done ? { done } : {}),
  });
  if (!state) throw new Error(`${label}: Workspace's window is not on screen.`);
  return state;
}

/** Waits until the top bar names `name` as the open repository. */
export async function repositoryOpen(ctx: VerbContext, name: string): Promise<void> {
  const state = await shellState(
    ctx,
    `Wait for ${name} to be the open repository`,
    `(value) => value.open && value.name === ${JSON.stringify(name)}`,
  );
  if (!state.open || state.name !== name) {
    throw new Error(`${name} did not open: the top bar says "${state.name || "no repository"}".`);
  }
}

/**
 * Opens a repository by typing its path, the way a person does on a machine
 * with no folder dialog: on the welcome screen ("Open a repository"), or in
 * the top bar's repository switcher when another repository is open. Does
 * nothing when it is the open one already. A repository the machine does not
 * know yet is added by this; one it knows is simply opened.
 *
 * The lists of known repositories are not used: every scenario of a run adds
 * to them, so a row's position changes under the click.
 */
export async function openRepository(ctx: VerbContext, repo: string): Promise<void> {
  const path = repoPath(ctx, repo);
  const name = nameOf(path);
  let state = await shellState(ctx, "See which repository is open");
  if (state.settings) {
    await closeSettings(ctx);
    state = await shellState(ctx, "See which repository is open", "(value) => !value.settings");
  }
  if (state.open && state.name === name) return;
  if (state.open) {
    await click(ctx, SWITCHER, "Open the repository switcher");
    const field = `${REPO_MENU} input[aria-label="Path of the repository to open"]`;
    await see(ctx, field, "The switcher offers a path field");
    await fill(ctx, field, path, "Type the repository's path");
    await press(ctx, "Enter", "Open it");
  } else {
    const field = `${WELCOME} input[aria-label="Path of the repository to open"]`;
    const ask = () =>
      clickText(
        ctx,
        { within: WELCOME, candidates: "button", text: "Open a repository", contains: true },
        "Ask to open a repository",
      );
    if (!state.asking) {
      // The welcome screen is centred and its list of known repositories
      // grows while other scenarios run, so the button can move under the
      // pointer once. Ask again if the first click went astray.
      const asked = await ask().then(
        () => see(ctx, field, "The path field is ready", { optional: true, timeoutMs: 5_000 }),
        () => false,
      );
      if (!asked) await ask();
    }
    await see(ctx, field, "The path field is ready");
    await fill(ctx, field, path, "Type the repository's path");
    // Enter, not the Open button: the list of known repositories beside the
    // form grows while other scenarios run, and a button that moves under the
    // pointer is a click on something else.
    await press(ctx, "Enter", "Open it");
  }
  await repositoryOpen(ctx, name);
}

interface Listed {
  /** Workspace names and the branches of the worktrees nested under them, as listed. */
  branches: string[];
  /** The path of the worktree looked for; "" when it is not listed. */
  path: string;
  /** The path of the worktree the sidebar marks as selected; "" for none. */
  selected: string;
  /** The worktree looked for has a row of its own under a workspace of several. */
  nested: boolean;
}

/**
 * The row whose first tooltip line is `path`: a workspace's own row (the path
 * is its current worktree's) or the row of one worktree in a workspace of
 * several. More lines may follow the path ("Opened by …", its pull request,
 * "Double-click to rename").
 */
export function rowAt(path: string, rows: string = WORKSPACE_ROW): string {
  const quoted = q(path);
  // `\a ` is a line feed in a CSS string.
  return `${WORKSPACES} ${rows}:is([title=${quoted}], [title^=${quoted.slice(0, -1)}\\a "])`;
}

/**
 * What the sidebar lists under Workspaces, and where `branch` is in it. A
 * workspace of one worktree is a row named after its branch; one of several
 * lists a row per worktree under its own.
 */
export async function workspaces(
  ctx: VerbContext,
  branch: string,
  label: string,
  done?: string,
): Promise<Listed> {
  const project = `(list) => {
    // With no repository open the last list stays in the page, out of reach.
    const reachable = (row) => !row.closest('[inert], [aria-hidden="true"]');
    const rows = Array.from(
      list.querySelectorAll(${JSON.stringify(`${WORKSPACE_ROW}, ${WORKTREE_ROW}`)}),
    ).filter(reachable).map((row) => ({
      // A workspace's row shows a title read from its branch, and says the branch in data-branch.
      branch: (row.dataset.branch ?? row.querySelector(".sb-branch")?.textContent ?? "").trim(),
      path: (row.getAttribute("title") ?? "").split("\\n")[0],
      nested: row.matches(${JSON.stringify(WORKTREE_ROW)}),
      current: row.getAttribute("aria-current") === "true",
    }));
    // A worktree's own row says more than that of a workspace called the same.
    const named = rows.filter((row) => row.branch === ${JSON.stringify(branch)});
    const found = named.find((row) => row.nested) ?? named[0];
    return {
      branches: rows.map((row) => row.branch),
      path: found?.path ?? "",
      nested: found?.nested ?? false,
      // Every workspace of several marks its current worktree; only the
      // selected workspace's own row is marked.
      selected: rows.find((row) => row.current && !row.nested)?.path ?? "",
    };
  }`;
  const found = await read<Listed>(ctx, WORKSPACES, project, label, done ? { done } : {});
  return found ?? { branches: [], path: "", selected: "", nested: false };
}

/** The path of the worktree the sidebar marks as selected; "" when there is none. */
export async function selectedWorktree(ctx: VerbContext): Promise<string> {
  return (await workspaces(ctx, "", "Read the selected worktree in the sidebar")).selected;
}

/**
 * Selects a worktree of a repository by its branch: opens the repository if
 * it is not the open one, then clicks the worktree under Workspaces in the
 * sidebar. Returns the worktree's path.
 */
export async function selectWorktree(
  ctx: VerbContext,
  repo: string,
  branch: string,
): Promise<string> {
  await openRepository(ctx, repo);
  const listed = await workspaces(
    ctx,
    branch,
    `Find the ${branch} worktree of ${repo} in the sidebar`,
    "(value) => value.path.length > 0",
  );
  if (!listed.path) {
    throw new Error(
      `The sidebar does not list a ${branch} worktree of ${repo}; it lists: ${listed.branches.join(", ") || "nothing"}.`,
    );
  }
  if (listed.selected !== listed.path) {
    const row = rowAt(listed.path, listed.nested ? WORKTREE_ROW : WORKSPACE_ROW);
    await click(ctx, row, `Select the ${branch} worktree of ${repo}`);
  }
  await see(ctx, `${rowAt(listed.path)}[aria-current="true"]`, "The worktree is marked as selected");
  return listed.path;
}

/** The tab kinds by the name people see, and the `data-kind` the stage gives their tabs. */
const KINDS: Record<string, string> = {
  Terminal: "term",
  Editor: "editor",
  Agent: "agent",
  Browser: "browser",
  Diagrams: "draw",
};

/** The view of one tab of the stage, by the tab's id (`data-tab`), in front or not. */
export function viewOf(tab: string): string {
  return `${SHELL} .st-view[data-tab=${q(tab)}]`;
}

/** The tab of the strip with this id: what a person clicks to bring it to the front. */
export function stripTab(tab: string): string {
  return `${SHELL} .st-tab[data-tab=${q(tab)}] > [role="tab"]`;
}

/** The ids of the selected workspace's tabs of one kind (Terminal, Editor, ...), and the one in front. */
export async function tabsOf(
  ctx: VerbContext,
  kind: string,
  label: string,
  done?: string,
): Promise<{ ids: string[]; front: string }> {
  const dataKind = KINDS[kind];
  if (!dataKind) throw new Error(`"${kind}" is not a kind of tab.`);
  const project = `(shell) => {
    // Each workspace has its own stage; those not on screen stay in the page, parked.
    const views = Array.from(
      shell.querySelectorAll(${JSON.stringify(`.st-view[data-kind=${q(dataKind)}]`)}),
    ).filter((view) => !view.closest(".st-parked"));
    const front = views.find(
      (view) => view.getAttribute("aria-hidden") === "false" && !view.closest("[inert]"),
    );
    return { ids: views.map((view) => view.dataset.tab ?? ""), front: front?.dataset.tab ?? "" };
  }`;
  const found = await read<{ ids: string[]; front: string }>(ctx, SHELL, project, label, {
    highlight: false,
    ...(done ? { done } : {}),
  });
  return found ?? { ids: [], front: "" };
}

/**
 * Brings the first open tab of one kind (Agent, Terminal, ...) to the front,
 * by clicking it in its pane's tab strip. Does nothing when a tab of that
 * kind is in front already. To open a new terminal or a file, use
 * `openTerminal` (./terminal.ts) and `openFileFromTree`: a tab is one
 * terminal or one file.
 */
export async function showTab(ctx: VerbContext, kind: string): Promise<void> {
  const open = await tabsOf(ctx, kind, `See whether the ${kind} tab is in front`);
  if (open.front) return;
  const first = open.ids[0];
  if (!first) throw new Error(`No ${kind} tab is open.`);
  await click(ctx, stripTab(first), `Switch to the ${kind} tab`);
  await see(ctx, tabView(kind), `The ${kind} tab is in front`);
}

/**
 * Opens a file of the selected worktree from the Files tab of the Environment
 * tray and returns a selector for the editor view that shows it. The tray is
 * beside a lone pane whose tab in front is the agent or an editor; with
 * something else in front (a terminal) the agent tab is brought forward
 * first, which is what a person has to do to get the tray back.
 */
export async function openFileFromTree(ctx: VerbContext, file: string): Promise<string> {
  const root = await selectedWorktree(ctx);
  if (!root) throw new Error("No worktree is selected, so there are no files to open.");
  const tray = await read<{ shown: boolean }>(
    ctx,
    SHELL,
    '(shell) => ({ shown: shell.dataset.tray === "shown" })',
    "See whether the Environment tray is on screen",
    { highlight: false },
  );
  if (!tray?.shown) await showTab(ctx, "Agent");
  const environment = `${SHELL} aside[aria-label="Environment"]`;
  await clickText(
    ctx,
    { within: `${environment} [role="tablist"]`, candidates: '[role="tab"]', text: "Files" },
    "Show the Files tab of the Environment tray",
  );
  const entry = `${environment} nav[aria-label="Files"] button[title=${q(file)}]`;
  await see(ctx, entry, `${file} is in the file tree`);
  await click(ctx, entry, `Open ${file} from the file tree`);
  // The editor's header carries the file's full path.
  const view = `${tabView("Editor")}:has([title=${q(`${root}/${file}`)}])`;
  await see(ctx, `${view} .cm-content`, `${file} opens in the editor`);
  return view;
}

/** The name of the tab in front of the focused pane, as its tab strip shows it; "" with no strip. */
export async function frontTabTitle(ctx: VerbContext): Promise<string> {
  const project = `(shell) => {
    const pane = shell.querySelector(${JSON.stringify(FOCUSED_PANE)}) ?? shell.querySelector(".st-pane");
    const tab = pane?.querySelector('[role="tab"][aria-selected="true"]');
    const title = tab && !tab.closest("[inert]") ? tab.querySelector(".st-tab-title") ?? tab : null;
    return { title: (title?.textContent ?? "").replace(/\\s+/g, " ").trim() };
  }`;
  const found = await read<{ title: string }>(ctx, SHELL, project, "Read the tab in front", {
    highlight: false,
  });
  return found?.title ?? "";
}

/** Which kind of tab is in front of the focused pane ("Editor", "Terminal", ...); "" for none. */
export async function tabInFront(ctx: VerbContext): Promise<string> {
  const project = `(shell) => {
    const pane = shell.querySelector(${JSON.stringify(FOCUSED_PANE)}) ?? shell.querySelector(".st-pane");
    const view = pane?.querySelector('.st-view[aria-hidden="false"]');
    return { kind: view && !view.closest("[inert]") ? (view.getAttribute("aria-label") ?? "") : "" };
  }`;
  const found = await read<{ kind: string }>(ctx, SHELL, project, "Read which tab is in front", {
    done: "(value) => value.kind.length > 0",
    highlight: false,
  });
  return found?.kind ?? "";
}

/** Opens Settings on one of its pages (Notifications, Machines, Worktrees, ...). */
export async function openSettings(ctx: VerbContext, panel: string): Promise<void> {
  // By role and name, wherever the shell puts it: it has lived in the top
  // bar, at the foot of the sidebar, and is now an icon with only a label.
  await clickText(ctx, { within: SHELL, candidates: "button", text: "Settings" }, "Open Settings");
  await see(ctx, SETTINGS, "Settings opens");
  await clickText(
    ctx,
    { within: `${SETTINGS} nav`, candidates: "button", text: panel },
    `Choose ${panel} in Settings`,
  );
}

export async function closeSettings(ctx: VerbContext): Promise<void> {
  await clickText(
    ctx,
    { within: SETTINGS, candidates: "button", text: "Close settings" },
    "Close Settings",
  );
}

/** Waits until the top bar's status says Workspace reaches the daemon. */
export async function connected(ctx: VerbContext, label: string): Promise<void> {
  if (!(await online(ctx, label))) throw new Error(`${label}: it never did.`);
}

/**
 * Whether the top bar's status turns to connected. While connected it draws
 * nothing (only words for a screen reader), so there is nothing to wait to
 * see: the status is read until it says so.
 */
export async function online(ctx: VerbContext, label: string, waitMs = 20_000): Promise<boolean> {
  const found = await read<{ online: boolean }>(
    ctx,
    STATUS,
    '(status) => ({ online: status.classList.contains("status-online") })',
    label,
    { done: "(value) => value.online", waitMs, highlight: false },
  );
  return found?.online === true;
}

export const verbs = {
  /**
   * The shared starting point of almost every scenario: Workspace is open in
   * this browser and already talking to the machine.
   *
   * It seeds the connection the way the app itself remembers one (the
   * `workspace.daemon` entry in localStorage, see packages/ui/src/lib/daemon.ts)
   * instead of clicking through the connect screen, which has its own
   * scenario in connection.feature.
   */
  async openConnected(ctx: VerbContext): Promise<{ connected: boolean }> {
    const { url, token } = daemonFacts(ctx);
    await open(ctx, "Open Workspace");
    const saved = JSON.stringify(JSON.stringify({ url, token }));
    // The one place the suite writes to the page: test setup, not a user action.
    const stored = await read<{ stored: boolean }>(
      ctx,
      "body",
      `() => { localStorage.setItem("workspace.daemon", ${saved}); return { stored: true }; }`,
      "Remember the machine in this browser (seeded connection)",
      { highlight: false },
    );
    if (!stored?.stored) throw new Error("Could not seed the saved connection.");
    await open(ctx, "Load Workspace with the saved connection");
    await connected(ctx, "Workspace reaches the daemon");
    return { connected: true };
  },

  /**
   * Reads the connection status of the top bar ("Connected", "Daemon
   * offline", ...). While connected the bar shows only a dot; the word is
   * there for screen readers.
   */
  async connectionStatus(ctx: VerbContext): Promise<{ status: string; connected: boolean }> {
    const isOnline = await online(ctx, "Status turns to connected");
    const status =
      (
        await read<{ text: string }>(
          ctx,
          `${SHELL} header [role="status"]`,
          '(element) => ({ text: (element.textContent ?? "").replace(/\\s+/g, " ").trim() })',
          "Read the connection status",
        )
      )?.text ?? "";
    return { status, connected: isOnline && status === "Connected" };
  },

  /** Opens Settings on one of its pages (Notifications, Machines, Connection, ...). */
  async openSettings(ctx: VerbContext, body: { panel: string }): Promise<{ opened: boolean }> {
    await openSettings(ctx, body.panel);
    return { opened: true };
  },
};

export const verbsMeta = {
  openConnected: { title: "Open Workspace, already connected to the machine" },
  connectionStatus: { title: "Read the connection status in the top bar" },
  openSettings: { title: "Open a Settings page" },
};
