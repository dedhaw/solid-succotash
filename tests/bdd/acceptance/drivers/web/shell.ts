import type { VerbContext } from "@sageox/attest";
import { daemonFacts, repoPath } from "../daemon/api.js";
import { click, clickText, fill, open, q, read, see } from "./page.js";

// The app shell (apps/desktop/src/app, docs/ui-shell.md): loading Workspace,
// the connection status, opening a repository, the workspaces in the sidebar,
// the tabs of the stage and the Settings dialog. Feature panels have their
// own modules and come here for all of that.
//
// Controls are found by role and name inside `.shell`, so that a control
// moving from one bar to another does not break the suite. The few hooks that
// are not names are the ones docs/ui-shell.md gives as the shell's contract:
// `.shell[data-repo]`, the regions' `aria-label`s, and `.st-view` with the
// tab kind's label as its `aria-label`.

const SHELL = ".shell";
const ONLINE = `${SHELL} [role="status"].status-online`;
const WELCOME = `${SHELL} [aria-label="Welcome"]`;
const SWITCHER = `${SHELL} button[aria-label="Switch repository"]`;
const REPO_MENU = `${SHELL} [role="menu"][aria-label="Repositories"]`;
/** The sidebar's list of the open repository's worktrees. */
const WORKSPACES = `${SHELL} nav[aria-label="Workspace"] section[aria-label="Workspaces"]`;
const SETTINGS = '[role="dialog"][aria-label="Settings"]';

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
}

const SHELL_STATE = `(shell) => {
  const reachable = (element) => element && !element.closest('[inert], [aria-hidden="true"]');
  const switcher = shell.querySelector('button[aria-label="Switch repository"]');
  const field = shell.querySelector('[aria-label="Welcome"] input');
  return {
    open: shell.dataset.repo === "open",
    name: reachable(switcher) ? (switcher.textContent ?? "").trim() : "",
    asking: !!reachable(field),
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
async function repositoryOpen(ctx: VerbContext, name: string): Promise<void> {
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
 * Opens a repository the machine already knows, the way a person does: from
 * the list under "Open a repository" on the welcome screen, or from the top
 * bar's repository switcher when another repository is open. Does nothing
 * when it is the open one already.
 */
export async function openRepository(ctx: VerbContext, repo: string): Promise<void> {
  const path = repoPath(ctx, repo);
  const name = nameOf(path);
  const state = await shellState(ctx, "See which repository is open");
  if (state.open && state.name === name) return;
  if (state.open) {
    await click(ctx, SWITCHER, "Open the repository switcher");
    await clickText(
      ctx,
      { within: REPO_MENU, candidates: '[role="menuitemradio"]', text: path, endsWith: true },
      `Switch to ${repo}`,
    );
  } else {
    if (!state.asking) {
      await clickText(
        ctx,
        { within: WELCOME, candidates: "button", text: "Open a repository", contains: true },
        "Ask to open a repository",
      );
    }
    await clickText(
      ctx,
      {
        within: `${WELCOME} [aria-label="Repositories"]`,
        candidates: "button",
        text: path,
        endsWith: true,
      },
      `Open ${repo} from the known repositories`,
    );
  }
  await repositoryOpen(ctx, name);
}

/**
 * Opens a repository the machine may not know yet by typing its path on the
 * welcome screen. This is how a repository is added.
 */
export async function openRepositoryByPath(ctx: VerbContext, repo: string): Promise<void> {
  const path = repoPath(ctx, repo);
  const state = await shellState(ctx, "See whether the welcome screen is showing");
  if (state.open) {
    throw new Error("A repository is already open: the welcome screen is not there to type into.");
  }
  if (!state.asking) {
    await clickText(
      ctx,
      { within: WELCOME, candidates: "button", text: "Open a repository", contains: true },
      "Ask to open a repository",
    );
  }
  const field = `${WELCOME} input[aria-label="Path of the repository to open"]`;
  await see(ctx, field, "The path field is ready");
  await fill(ctx, field, path, "Type the repository's path");
  await clickText(
    ctx,
    { within: WELCOME, candidates: 'button[type="submit"]', text: "Open" },
    "Open it",
  );
  await repositoryOpen(ctx, nameOf(path));
}

interface Listed {
  /** Branch names, in the order the sidebar lists them. */
  branches: string[];
  /** The path of the worktree looked for; "" when it is not listed. */
  path: string;
  /** The path of the worktree the sidebar marks as selected; "" for none. */
  selected: string;
}

/**
 * What the sidebar lists under Workspaces. A row is a button whose `title` is
 * the worktree's path and whose first line is its branch.
 */
export async function workspaces(
  ctx: VerbContext,
  branch: string,
  label: string,
  done?: string,
): Promise<Listed> {
  const project = `(list) => {
    const rows = Array.from(list.querySelectorAll("li > button")).map((row) => ({
      branch: (row.querySelector(".sb-branch")?.textContent ?? "").trim(),
      path: row.getAttribute("title") ?? "",
      selected: row.getAttribute("aria-current") === "true",
    }));
    return {
      branches: rows.map((row) => row.branch),
      path: rows.find((row) => row.branch === ${JSON.stringify(branch)})?.path ?? "",
      selected: rows.find((row) => row.selected)?.path ?? "",
    };
  }`;
  const found = await read<Listed>(ctx, WORKSPACES, project, label, done ? { done } : {});
  return found ?? { branches: [], path: "", selected: "" };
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
  const row = `${WORKSPACES} button[title=${q(listed.path)}]`;
  if (listed.selected !== listed.path) {
    await click(ctx, row, `Select the ${branch} worktree of ${repo}`);
  }
  await see(ctx, `${row}[aria-current="true"]`, "The worktree is marked as selected");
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

/**
 * Brings a tab of one kind (Terminal, Editor, Agent, ...) to the front of the
 * stage, opening one if there is none. A repository must be open.
 *
 * Which control does it depends on what is on screen, as it does for a
 * person. A pane with several tabs has a tab strip: the tab itself, or the
 * strip's "New tab" menu. A pane with a single tab has no strip; then the
 * sidebar's "New terminal" opens the terminal, and the Environment tray's
 * Files tab opens the editor.
 */
export async function showTab(ctx: VerbContext, kind: string): Promise<void> {
  const dataKind = KINDS[kind];
  if (!dataKind) throw new Error(`"${kind}" is not a kind of tab.`);
  const view = tabView(kind);
  const project = `(shell) => {
    const strip = shell.querySelector(".st-pane.st-focused .st-strip") ?? shell.querySelector(".st-strip");
    const usable = !!strip && !strip.closest('[inert], [aria-hidden="true"]');
    return {
      front: !!shell.querySelector(${JSON.stringify(`.st-view[aria-label=${q(kind)}][aria-hidden="false"]`)}),
      strip: usable,
      tab: usable && !!strip.querySelector(${JSON.stringify(`[data-kind=${q(dataKind)}] [role="tab"]`)}),
    };
  }`;
  const now = await read<{ front: boolean; strip: boolean; tab: boolean }>(
    ctx,
    SHELL,
    project,
    `See whether the ${kind} tab is in front`,
    { highlight: false },
  );
  if (!now) throw new Error("Workspace's window is not on screen.");
  if (now.front) return;
  if (now.tab) {
    await click(
      ctx,
      `${SHELL} .st-pane.st-focused .st-strip [data-kind=${q(dataKind)}] [role="tab"]`,
      `Switch to the ${kind} tab`,
    );
  } else if (now.strip) {
    await click(
      ctx,
      `${SHELL} .st-pane.st-focused .st-strip button[aria-label="New tab"]`,
      "Open the new-tab menu",
    );
    await clickText(
      ctx,
      {
        within: `${SHELL} .st-pane.st-focused .st-strip [role="menu"]`,
        candidates: '[role="menuitem"]',
        text: kind,
      },
      `Open a ${kind} tab`,
    );
  } else if (kind === "Terminal") {
    // The sidebar's own button, not the Terminal panel's of the same name.
    await click(
      ctx,
      `${SHELL} nav[aria-label="Workspace"] section[aria-label="Terminals"] button[aria-label="New terminal"]`,
      "Open the terminal from the sidebar",
    );
  } else if (kind === "Editor") {
    const tray = `${SHELL} [aria-label="Environment"]`;
    await clickText(
      ctx,
      { within: `${tray}[role="tablist"]`, candidates: '[role="tab"]', text: "Files" },
      "Show the Files tab of the Environment tray",
    );
    await clickText(
      ctx,
      { within: `${tray} [role="tabpanel"]`, candidates: "button", text: "Open the editor" },
      "Open the editor",
    );
  } else {
    throw new Error(`Nothing on screen opens a ${kind} tab from a pane with a single tab.`);
  }
  await see(ctx, view, `The ${kind} tab is in front`);
}

/** Which kind of tab is in front of the focused pane ("Editor", "Terminal", ...); "" for none. */
export async function tabInFront(ctx: VerbContext): Promise<string> {
  const project = `(shell) => {
    const pane = shell.querySelector(".st-pane.st-focused") ?? shell.querySelector(".st-pane");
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
  await see(ctx, ONLINE, label);
}

export const verbs = {
  /**
   * The shared starting point of almost every scenario: Workspace is open in
   * this browser and already talking to the machine.
   *
   * It seeds the connection the way the app itself remembers one (the
   * `workspace.daemon` entry in localStorage, see apps/desktop/src/lib/daemon.ts)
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
    const online = await see(ctx, ONLINE, "Status turns to connected", { optional: true });
    const status =
      (
        await read<{ text: string }>(
          ctx,
          `${SHELL} header [role="status"]`,
          '(element) => ({ text: (element.textContent ?? "").replace(/\\s+/g, " ").trim() })',
          "Read the connection status",
        )
      )?.text ?? "";
    return { status, connected: online && status === "Connected" };
  },

  /** Brings a tab of one kind (Terminal, Editor, ...) to the front of the stage. */
  async showMainTab(ctx: VerbContext, body: { tab: string }): Promise<{ shown: boolean }> {
    await showTab(ctx, body.tab);
    return { shown: true };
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
  showMainTab: { title: "Bring a kind of tab to the front" },
  openSettings: { title: "Open a Settings page" },
};
