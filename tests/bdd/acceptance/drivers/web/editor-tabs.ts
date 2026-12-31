import type { VerbContext } from "@sageox/attest";
import { read, textContaining } from "./page.js";
import { typeIntoFile } from "./editor.js";
import { openFileFromTree, selectWorktree, tabView } from "./shell.js";

// Several files open in the editor (apps/desktop/src/features/editor): how
// tabs are named when files come from several worktrees of the repository,
// what the editor's header says about where a file lives, and what a tab
// says when its worktree is gone.

/** The editor tab in front. */
const FRONT = tabView("Editor");

export const verbs = {
  /** Opens a file of a repository's main worktree in the editor. */
  async openFromRepository(
    ctx: VerbContext,
    body: { repo: string; file: string },
  ): Promise<{ opened: boolean }> {
    await selectWorktree(ctx, body.repo, "main");
    await openFileFromTree(ctx, body.file);
    return { opened: true };
  },

  /** Opens a file of one worktree of a repository in the editor. */
  async openFromWorktree(
    ctx: VerbContext,
    body: { repo: string; branch: string; file: string },
  ): Promise<{ opened: boolean }> {
    await selectWorktree(ctx, body.repo, body.branch);
    await openFileFromTree(ctx, body.file);
    return { opened: true };
  },

  /** Opens a file of a branch's worktree and types into it without saving. */
  async typeWithoutSaving(
    ctx: VerbContext,
    body: { repo: string; branch: string; file: string; text: string },
  ): Promise<{ unsaved: boolean }> {
    await selectWorktree(ctx, body.repo, body.branch);
    await typeIntoFile(ctx, body.file, body.text);
    return { unsaved: true };
  },

  /** Opens a file of the selected worktree and types into it without saving. */
  async typeWithoutSavingInSelected(
    ctx: VerbContext,
    body: { file: string; text: string },
  ): Promise<{ unsaved: boolean }> {
    await typeIntoFile(ctx, body.file, body.text);
    return { unsaved: true };
  },

  /**
   * Reads the names of the open editor tabs. With `file` opened in the
   * worktree whose folder is `first` and then in the one whose folder is
   * `second` (now the selected one), the tab in front goes by the file's name
   * alone and the other one must also say which worktree it belongs to.
   */
  async toldApart(
    ctx: VerbContext,
    body: { file: string; first: string; second: string },
  ): Promise<{ distinct: boolean; tabs: string[] }> {
    const other = `${body.file} ${body.first}`;
    // A tab's name is the file's, then the worktree's folder when the file is
    // not in the selected worktree.
    const project = `(shell) => ({
      tabs: Array.from(shell.querySelectorAll('.st-tab[data-kind="editor"] .ed-tab')).map((label) => {
        const root = label.querySelector(".ed-tab-root")?.textContent ?? "";
        const name = Array.from(label.childNodes)
          .filter((node) => node.nodeType === Node.TEXT_NODE)
          .map((node) => node.textContent ?? "")
          .join("")
          .trim();
        return root ? name + " " + root.trim() : name;
      }),
    })`;
    const found = await read<{ tabs: string[] }>(
      ctx,
      ".shell",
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

  /** Whether the header of the file in front names the worktree folder the file is in. */
  async listsFilesOf(
    ctx: VerbContext,
    body: { name: string },
  ): Promise<{ named: boolean; header: string }> {
    const found = await read<{ path: string }>(
      ctx,
      `${FRONT} .ed-crumbs`,
      '(crumbs) => ({ path: crumbs.getAttribute("title") ?? "" })',
      "Read where the editor says the file is",
      { done: `(value) => value.path.includes(${JSON.stringify(`/${body.name}/`)})` },
    );
    const header = found?.path ?? "";
    return { named: header.includes(`/${body.name}/`), header };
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
      `${FRONT} [role="alert"]`,
      "no longer exists",
      "Read the notice above the file",
    );
    const content = await textContaining(
      ctx,
      `${FRONT} .cm-content`,
      body.text,
      "Read the text still in the editor",
    );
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
  openFromWorktree: { title: "Open a file of a worktree in the editor" },
  typeWithoutSaving: { title: "Type into a file of a worktree without saving" },
  typeWithoutSavingInSelected: { title: "Type into a file without saving" },
  toldApart: { title: "Read how the open files are named" },
  listsFilesOf: { title: "Read which worktree the editor says the file is in" },
  goneNotice: { title: "Read what the editor says about a file whose worktree is gone" },
};
