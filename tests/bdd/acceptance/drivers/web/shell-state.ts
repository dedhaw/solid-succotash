import type { VerbContext } from "@sageox/attest";
import { repoPath } from "../daemon/api.js";
import { click, open, q, read, see, textContaining, textOf } from "./page.js";
import { repoEntry } from "./worktrees.js";

// What the window itself remembers and shares (apps/desktop/src/app/store.ts):
// the selected worktree and the main tab across a reload, and the selected
// worktree in a panel opened in a window of its own (`?view=<feature>`).

const ONLINE = ".topbar .status.status-online";
/** The single panel of a `?view=` window. */
const OWN_WINDOW = "#root > .single";
const OWN_DOC = `${OWN_WINDOW} .editor-doc:not([hidden]) .cm-content`;

export const verbs = {
  /** Reloads the main window: everything it held in memory is gone. */
  async reloadWindow(ctx: VerbContext): Promise<{ reloaded: boolean }> {
    await open(ctx, "Reload Workspace");
    await see(ctx, ONLINE, "Workspace reaches the daemon again");
    return { reloaded: true };
  },

  /**
   * Whether the main worktree of `repo` is the selected one: the top bar
   * carries its path and shows its folder name, and the sidebar marks it.
   */
  async worktreeSelected(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ selected: boolean; topBar: string; marked: boolean }> {
    const path = repoPath(ctx, body.repo);
    const project = `(label) => ({
      path: label.getAttribute("title") ?? "",
      text: (label.textContent ?? "").trim(),
    })`;
    const label = await read<{ path: string; text: string }>(
      ctx,
      ".topbar-worktree",
      project,
      "Read the selected worktree in the top bar",
      { done: `(value) => value.path === ${JSON.stringify(path)}` },
    );
    const marked = await see(
      ctx,
      `${repoEntry(ctx, body.repo)} .wt-select[aria-current="true"]`,
      "The sidebar marks the worktree as selected",
      { optional: true, timeoutMs: 5_000 },
    );
    const topBar = label?.text ?? "";
    return {
      selected: label?.path === path && topBar.endsWith(body.repo) && marked,
      topBar,
      marked,
    };
  },

  /** Which main tab is in front, and whether it is `tab`. */
  async tabInFront(
    ctx: VerbContext,
    body: { tab: string },
  ): Promise<{ inFront: boolean; tab: string }> {
    const tab =
      (await textOf(
        ctx,
        '.main .tabs [role="tab"][aria-selected="true"]',
        "Read which main tab is in front",
      )) ?? "";
    return { inFront: tab === body.tab, tab };
  },

  /**
   * Opens the Editor as a window of its own: the page the pop-out button
   * loads, in this browser, so it shares what the main window remembered.
   */
  async openEditorWindow(ctx: VerbContext): Promise<{ opened: boolean }> {
    await open(ctx, "Open the Editor in a window of its own", "/?view=editor");
    await see(ctx, `${OWN_WINDOW} .editor`, "The window shows only the Editor");
    return { opened: true };
  },

  /**
   * Opens `file` from the file tree of the Editor's own window and reports
   * whether it contains `text`. With no worktree there is no tree to open it
   * from; `files` then holds what the window shows instead.
   */
  async ownWindowFileShows(
    ctx: VerbContext,
    body: { file: string; text: string },
  ): Promise<{ shown: boolean; content: string; files: string }> {
    const entry = `${OWN_WINDOW} .tree .tree-file[title=${q(body.file)}]`;
    const listed = await see(ctx, entry, `${body.file} is in the window's file tree`, {
      optional: true,
    });
    const files = (await textOf(ctx, `${OWN_WINDOW} .editor-files`, "Read the file list")) ?? "";
    if (!listed) return { shown: false, content: "", files };
    await click(ctx, entry, `Open ${body.file} from the file tree`);
    const content = await textContaining(ctx, OWN_DOC, body.text, `Read ${body.file}`);
    return { shown: content.includes(body.text), content, files };
  },
};

export const verbsMeta = {
  reloadWindow: { title: "Reload the Workspace window" },
  worktreeSelected: { title: "Look for the selected worktree in the top bar and sidebar" },
  tabInFront: { title: "Read which main tab is in front" },
  openEditorWindow: { title: "Open the Editor in a window of its own" },
  ownWindowFileShows: { title: "Read a file in the Editor's own window" },
};
