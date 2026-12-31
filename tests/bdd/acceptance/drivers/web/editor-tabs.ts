import type { VerbContext } from "@sageox/attest";
import { click, q, read, see, textContaining } from "./page.js";
import { typeIntoFile } from "./editor.js";
import { openFileFromTree, selectWorktree, tabView } from "./shell.js";

// Several files open in the editor (apps/desktop/src/features/editor): how
// tabs are named when files come from several worktrees of the repository,
// what the editor's header says about where a file lives, and what a tab
// says when its worktree is gone.

/** The editor tab in front. */
const FRONT = tabView("Editor");
/** The sidebar's button for an editor tab with no file yet. */
const NEW_EDITOR_TAB =
  '.shell nav[aria-label="Workspace"] section[aria-label="Editors"] button[aria-label="New editor tab"]';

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

  /**
   * Opens a file of one worktree of a repository in an editor tab of its own:
   * "New editor tab" in the sidebar has the selected worktree's files beside
   * it. (The Environment tray does not do: it shows the files of the worktree
   * the tab in front works in, which may be another one of the workspace.)
   */
  async openFromWorktree(
    ctx: VerbContext,
    body: { repo: string; branch: string; file: string },
  ): Promise<{ opened: boolean }> {
    const root = await selectWorktree(ctx, body.repo, body.branch);
    await click(ctx, NEW_EDITOR_TAB, "Open a new editor tab");
    const entry = `${FRONT} nav[aria-label="Files"] button[title=${q(body.file)}]`;
    await see(ctx, entry, `The new tab lists ${body.file} of ${body.branch}`);
    await click(ctx, entry, `Open ${body.file}`);
    await see(
      ctx,
      `${FRONT}:has([title=${q(`${root}/${body.file}`)}]) .cm-content`,
      `${body.file} of ${body.branch} opens in the editor`,
    );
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
   * worktrees `first` and `second` of one workspace, each tab goes by the
   * file's name and says which worktree it works in.
   */
  async toldApart(
    ctx: VerbContext,
    body: { file: string; first: string; second: string },
  ): Promise<{ distinct: boolean; tabs: string[] }> {
    const wanted = [body.first, body.second].map((branch) => `${body.file} ${branch}`);
    // The strip marks each tab with its worktree's branch while the workspace
    // holds several.
    const project = `(shell) => ({
      tabs: Array.from(shell.querySelectorAll('.st-tab[data-kind="editor"]'))
        // A workspace that is not selected keeps its tabs in the page, out of reach.
        .filter((tab) => !tab.closest('[inert], [aria-hidden="true"]'))
        .map((tab) =>
          [".ed-tab", ".st-tab-wt"]
            .map((part) => (tab.querySelector(part)?.textContent ?? "").trim())
            .join(" ")
            .trim(),
        ),
    })`;
    const found = await read<{ tabs: string[] }>(
      ctx,
      ".shell",
      project,
      "Read the names of the open files",
      { done: `(value) => ${JSON.stringify(wanted)}.every((name) => value.tabs.includes(name))` },
    );
    const tabs = found?.tabs ?? [];
    return {
      distinct: tabs.length === 2 && wanted.every((name) => tabs.includes(name)),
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
