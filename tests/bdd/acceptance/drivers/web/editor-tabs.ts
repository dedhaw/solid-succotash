import type { VerbContext } from "@sageox/attest";
import { repoPath } from "../daemon/api.js";
import { click, q, read, see, textContaining, typeKeys } from "./page.js";
import { showMainTab } from "./shell.js";
import { selectWorktree } from "./worktrees.js";

// The Editor tab's open files (apps/desktop/src/features/editor): how tabs are
// named when files come from several worktrees, the Files header, and what a
// tab says when its worktree is gone.

const DOC = ".editor-doc:not([hidden])";
/** CodeMirror's editable area of the file in front. */
const TEXT = `${DOC} .cm-content`;

/**
 * Selects a worktree in the sidebar and opens one of its files from the tree.
 * `folder` is the last segment of the worktree's path, which is how the
 * editor names it.
 */
async function openFileOf(
  ctx: VerbContext,
  target: { repo: string; branch: string; file: string; folder: string },
): Promise<void> {
  await selectWorktree(ctx, target.repo, target.branch);
  await showMainTab(ctx, "Editor");
  // The tree is redrawn for the new worktree; wait until the panel says whose
  // files it lists before choosing one, or the click could land on the old tree.
  await textContaining(ctx, ".editor-files-title", target.folder, "The file list is this worktree's");
  await click(
    ctx,
    `.tree .tree-file[title=${q(target.file)}]`,
    `Open ${target.file} from the file tree`,
  );
  await see(ctx, TEXT, `${target.file} opens in the editor`);
}

/** The folder a branch's worktree lives in: `<repo>-<branch>` beside the repository. */
function folderOf(ctx: VerbContext, repo: string, branch: string): string {
  const name = repoPath(ctx, repo).split("/").pop() ?? repo;
  return branch === "main" ? name : `${name}-${branch}`;
}

export const verbs = {
  /** Opens a file of a repository's main worktree in the editor. */
  async openFromRepository(
    ctx: VerbContext,
    body: { repo: string; file: string },
  ): Promise<{ opened: boolean }> {
    await openFileOf(ctx, { ...body, branch: "main", folder: folderOf(ctx, body.repo, "main") });
    return { opened: true };
  },

  /** Opens a file of a branch's worktree and types into it without saving. */
  async typeWithoutSaving(
    ctx: VerbContext,
    body: { repo: string; branch: string; file: string; text: string },
  ): Promise<{ unsaved: boolean }> {
    await openFileOf(ctx, { ...body, folder: folderOf(ctx, body.repo, body.branch) });
    await click(ctx, TEXT, "Click into the file");
    await typeKeys(ctx, body.text, "Type the text");
    await see(ctx, ".editor-tab.active .editor-dirty", "The tab shows unsaved changes");
    return { unsaved: true };
  },

  /**
   * Reads the names of the open tabs. With `first`'s file opened before
   * switching to `second`, the tab in front is `second`'s and goes by the
   * file's name; the other one must say which worktree it belongs to.
   */
  async toldApart(
    ctx: VerbContext,
    body: { file: string; first: string; second: string },
  ): Promise<{ distinct: boolean; tabs: string[] }> {
    const other = `${body.file} in ${body.first}`;
    const project = `(list) => ({
      tabs: Array.from(list.querySelectorAll('[role="tab"]')).map(
        (tab) => tab.getAttribute("aria-label") ?? (tab.textContent ?? "").trim(),
      ),
    })`;
    const found = await read<{ tabs: string[] }>(
      ctx,
      ".editor-tablist",
      project,
      "Read the names of the open files",
      { done: `(value) => value.tabs.includes(${JSON.stringify(other)})` },
    );
    const tabs = found?.tabs ?? [];
    return {
      distinct: tabs.length === 2 && tabs.includes(other) && tabs.includes(body.file),
      tabs,
    };
  },

  /** Whether the header above the file tree names the worktree it lists. */
  async listsFilesOf(
    ctx: VerbContext,
    body: { name: string },
  ): Promise<{ named: boolean; header: string }> {
    const header = await textContaining(
      ctx,
      ".editor-files-title",
      body.name,
      "Read the header of the file list",
    );
    return { named: header.includes(body.name), header };
  },

  /**
   * What the file in front says once its worktree is gone: a notice that it
   * cannot be saved, a way to copy the text, and the text itself still there.
   */
  async goneNotice(
    ctx: VerbContext,
    body: { file: string; text: string },
  ): Promise<{ offered: boolean; notice: string; content: string }> {
    const notice = await textContaining(
      ctx,
      ".editor-notice",
      "no longer exists",
      "Read the notice above the file",
    );
    const content = await textContaining(ctx, TEXT, body.text, "Read the text still in the editor");
    return {
      offered:
        notice.includes("no longer exists") &&
        notice.includes(body.file) &&
        notice.includes("Copy text") &&
        content.includes(body.text),
      notice,
      content,
    };
  },
};

export const verbsMeta = {
  openFromRepository: { title: "Open a file of a repository in the editor" },
  typeWithoutSaving: { title: "Type into a file of a worktree without saving" },
  toldApart: { title: "Read how the open files are named" },
  listsFilesOf: { title: "Read which worktree the file list is for" },
  goneNotice: { title: "Read what the editor says about a file whose worktree is gone" },
};
